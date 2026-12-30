//! Payments: ports `PaymentController`, `PaymentServiceImpl` (Razorpay and Stripe over their REST APIs instead of
//! their Java SDKs), the deposit endpoint of `WalletController`, and `PaymentDetailsController` /
//! `PaymentDetailsServiceImpl`.
//!
//! Top-up flow: `POST /api/payment/{method}/amount/{amount}` stores a PENDING payment order and answers the
//! provider's payment page (`payment_url`). The provider sends the user back to
//! `FRONTEND_URL/wallet?order_id=..&...`, and the wallet page calls `PUT /api/wallet/deposit`, which checks the
//! payment with the provider and credits the wallet once.
//!
//! Safety beyond the Java code (which credited any PENDING Stripe order without asking Stripe, and any captured
//! Razorpay payment whatever its amount):
//! * The payment order must belong to the caller.
//! * Razorpay: each payment link carries the order id as its `reference_id`. The deposit looks up the link the
//!   payment belongs to (`GET /payment_links?payment_id=..`) and requires that link to be this order's, `paid`,
//!   for the order's amount in paise; the payment itself must be `captured` for that amount. So an old captured
//!   payment (or someone else's) can't be replayed against a new order of the same amount. Pending Razorpay
//!   orders created by the Java app have no `reference_id` and can no longer be credited (as for Stripe below).
//! * Stripe: the success URL carries the Checkout Session id (`payment_id={CHECKOUT_SESSION_ID}`, which the
//!   wallet page already forwards); the session must be `paid`, for this order (`client_reference_id`), for the
//!   order's amount in cents. Pending Stripe orders created by the Java app have no session id in their return
//!   URL and can no longer be credited.
//! * A payment that is not complete yet (Razorpay `created`/`authorized`, a Stripe session still `open` or not
//!   yet `paid`) answers 409 and leaves the order PENDING, so the user can retry; only a payment the provider
//!   reports as failed (Razorpay `failed`/`refunded`, an `expired` Stripe session) marks the order FAILED.
//! * One provider payment credits one top-up: the deposit records the payment id in the ADD_MONEY wallet
//!   transaction's `transfer_id` and refuses a payment id that was already used.
//! * The order is re-checked as PENDING under a row lock, so two calls can't both credit it.
//! * Amounts must be above zero.
//!
//! Secrets come from `STRIPE_API_KEY`, `RAZORPAY_API_KEY`, `RAZORPAY_API_SECRET`; a missing key answers 503. They
//! are sent only in auth headers, never in URLs or logs.

use std::fmt::Write as _;

use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::Response;
use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

use super::common::{
    empty, insert_transaction, lock_user_wallet, parse_id, payment_method, payment_status,
    set_balance, tx_type, user_wallet, NewTransaction, WalletJson, WalletRow,
};
use crate::auth::CurrentUser;
use crate::config::Config;
use crate::error::{created, with_status, AppError, AppResult};
use crate::extract::{JsonBody, QueryParams};
use crate::models::User;
use crate::state::AppState;

const RAZORPAY_API: &str = "https://api.razorpay.com/v1";
const STRIPE_API: &str = "https://api.stripe.com/v1";

// ---------------------------------------------------------------------------------------------------------------
// Payment details
// ---------------------------------------------------------------------------------------------------------------

/// `com.Uday.model.PaymentDetails` (its `user` is write-only, never written out).
#[derive(Clone, Debug, PartialEq, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PaymentDetailsJson {
    pub id: i64,
    pub account_number: Option<String>,
    pub account_holder_name: Option<String>,
    pub ifsc: Option<String>,
    pub bank_name: Option<String>,
}

/// The body of `POST /api/payment-details`.
#[derive(Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(super) struct PaymentDetailsRequest {
    pub account_number: Option<String>,
    pub account_holder_name: Option<String>,
    pub ifsc: Option<String>,
    pub bank_name: Option<String>,
}

/// `POST /api/payment-details`: saves the caller's bank details (one row per user, updated in place). 201.
pub(super) async fn add_payment_details(
    CurrentUser(user): CurrentUser,
    State(state): State<AppState>,
    JsonBody(req): JsonBody<PaymentDetailsRequest>,
) -> AppResult<Response> {
    let pool = state.db.pool().await?;
    // Update in place first (like Java), so a plain update doesn't use up a sequence value: Postgres evaluates
    // `nextval` in VALUES before ON CONFLICT.
    let updated: Option<PaymentDetailsJson> = sqlx::query_as::<_, PaymentDetailsJson>(
        "UPDATE payment_details SET account_holder_name = $1, account_number = $2, bank_name = $3, ifsc = $4 \
         WHERE user_id = $5 RETURNING id, account_number, account_holder_name, ifsc, bank_name",
    )
    .bind(req.account_holder_name.as_deref())
    .bind(req.account_number.as_deref())
    .bind(req.bank_name.as_deref())
    .bind(req.ifsc.as_deref())
    .bind(user.id)
    .fetch_optional(pool)
    .await?;
    if let Some(row) = updated {
        return Ok(created(row));
    }
    // No row yet: insert (still safe against a concurrent first insert).
    let row: PaymentDetailsJson = sqlx::query_as::<_, PaymentDetailsJson>(
        "INSERT INTO payment_details (id, account_holder_name, account_number, bank_name, ifsc, user_id) \
         VALUES (nextval('payment_details_seq'), $1, $2, $3, $4, $5) \
         ON CONFLICT (user_id) DO UPDATE SET account_holder_name = EXCLUDED.account_holder_name, \
         account_number = EXCLUDED.account_number, bank_name = EXCLUDED.bank_name, ifsc = EXCLUDED.ifsc \
         RETURNING id, account_number, account_holder_name, ifsc, bank_name",
    )
    .bind(req.account_holder_name)
    .bind(req.account_number)
    .bind(req.bank_name)
    .bind(req.ifsc)
    .bind(user.id)
    .fetch_one(pool)
    .await?;
    Ok(created(row))
}

/// `GET /api/payment-details`: the caller's bank details, 201 like Java; an empty body when there are none.
pub(super) async fn get_payment_details(
    CurrentUser(user): CurrentUser,
    State(state): State<AppState>,
) -> AppResult<Response> {
    let pool = state.db.pool().await?;
    let row: Option<PaymentDetailsJson> = sqlx::query_as::<_, PaymentDetailsJson>(
        "SELECT id, account_number, account_holder_name, ifsc, bank_name \
         FROM payment_details WHERE user_id = $1 ORDER BY id LIMIT 1",
    )
    .bind(user.id)
    .fetch_optional(pool)
    .await?;
    match row {
        Some(r) => Ok(created(r)),
        None => Ok(empty(StatusCode::CREATED)),
    }
}

// ---------------------------------------------------------------------------------------------------------------
// Payment links
// ---------------------------------------------------------------------------------------------------------------

/// `PaymentResponse`: `{ "payment_url": "..." }`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub(crate) struct PaymentResponse {
    pub payment_url: String,
}

/// `POST /api/payment/{paymentMethod}/amount/{amount}`: a PENDING payment order and the provider's payment page.
/// 201 with `{ payment_url }`.
pub(super) async fn create_payment(
    CurrentUser(user): CurrentUser,
    State(state): State<AppState>,
    Path((raw_method, raw_amount)): Path<(String, String)>,
) -> AppResult<Response> {
    let method = match payment_method::parse(&raw_method) {
        Some(m) => m,
        None => return Err(AppError::bad_request("Unknown payment method")),
    };
    let amount = parse_id(&raw_amount, "amount")?;
    let minor = minor_units(amount)?;

    // Check the provider is configured before storing an order for it.
    let cfg: &Config = &state.cfg;
    if method == payment_method::RAZORPAY {
        Config::require(&cfg.razorpay_api_key, "Razorpay payments")?;
        Config::require(&cfg.razorpay_api_secret, "Razorpay payments")?;
    } else {
        Config::require(&cfg.stripe_api_key, "Stripe payments")?;
    }

    let pool = state.db.pool().await?;
    let order_id: i64 = sqlx::query_scalar::<_, i64>(
        "INSERT INTO payment_order (id, amount, payment_method, status, user_id) \
         VALUES (nextval('payment_order_seq'), $1, $2, $3, $4) RETURNING id",
    )
    .bind(amount)
    .bind(method)
    .bind(payment_status::PENDING)
    .bind(user.id)
    .fetch_one(pool)
    .await?;

    let payment_url = if method == payment_method::RAZORPAY {
        razorpay_payment_link(&state, &user, minor, order_id).await?
    } else {
        stripe_checkout_session(&state, minor, order_id).await?
    };
    Ok(created(PaymentResponse { payment_url }))
}

/// The amount in the provider's minor units (paise or cents); refused unless above zero.
fn minor_units(amount: i64) -> AppResult<i64> {
    if amount <= 0 {
        return Err(AppError::bad_request("The amount must be more than zero"));
    }
    match amount.checked_mul(100) {
        Some(m) => Ok(m),
        None => Err(AppError::bad_request("The amount is too large")),
    }
}

/// `FRONTEND_URL` without a trailing slash.
fn frontend_base(cfg: &Config) -> String {
    cfg.frontend_url.trim_end_matches('/').to_string()
}

/// Where Razorpay sends the user after paying (it appends `razorpay_payment_id` and friends).
fn razorpay_callback_url(base: &str, order_id: i64) -> String {
    format!("{base}/wallet?order_id={order_id}")
}

/// Where Stripe sends the user after paying; Stripe fills in the Checkout Session id.
fn stripe_success_url(base: &str, order_id: i64) -> String {
    format!("{base}/wallet?order_id={order_id}&payment_id={{CHECKOUT_SESSION_ID}}")
}

/// The 502 for a provider that could not be reached (the error is logged without its URL).
fn provider_unreachable(provider: &str, e: reqwest::Error) -> AppError {
    let e = e.without_url();
    tracing::warn!(provider, error = %e, "payment provider unreachable");
    AppError::bad_gateway("The payment provider can't be reached right now. Try again in a moment.")
}

/// Reads a provider's JSON answer (any status). An unreadable body is a 502.
async fn provider_json(provider: &str, res: reqwest::Response) -> AppResult<(StatusCode, Value)> {
    let status = StatusCode::from_u16(res.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
    match res.json::<Value>().await {
        Ok(v) => Ok((status, v)),
        Err(e) => Err(provider_unreachable(provider, e)),
    }
}

/// The error text a provider put in its answer (Stripe `error.message`, Razorpay `error.description`).
fn provider_error_text(v: &Value) -> String {
    let err = v.get("error");
    let text = err
        .and_then(|e| e.get("message").or_else(|| e.get("description")))
        .and_then(|m| m.as_str())
        .unwrap_or("");
    text.chars().take(300).collect()
}

/// `PaymentServiceImpl.createRazorpayPaymentLink`: a Razorpay payment link for `minor` paise.
async fn razorpay_payment_link(
    state: &AppState,
    user: &User,
    minor: i64,
    order_id: i64,
) -> AppResult<String> {
    let key = Config::require(&state.cfg.razorpay_api_key, "Razorpay payments")?;
    let secret = Config::require(&state.cfg.razorpay_api_secret, "Razorpay payments")?;
    let body = razorpay_link_body(user, minor, &frontend_base(&state.cfg), order_id);

    let res = state
        .http
        .post(format!("{RAZORPAY_API}/payment_links"))
        .basic_auth(key, Some(secret))
        .json(&body)
        .send()
        .await
        .map_err(|e| provider_unreachable("razorpay", e))?;
    let (status, value) = provider_json("razorpay", res).await?;
    if !status.is_success() {
        tracing::warn!(status = status.as_u16(), reason = %provider_error_text(&value), "razorpay refused a payment link");
        return Err(AppError::bad_gateway("Could not create the payment link"));
    }
    match value.get("short_url").and_then(|u| u.as_str()) {
        Some(url) if !url.is_empty() => Ok(url.to_string()),
        _ => Err(AppError::bad_gateway("Could not create the payment link")),
    }
}

/// The JSON body of a Razorpay payment link (null customer fields are left out, like `JSONObject.put(k, null)`).
fn razorpay_link_body(user: &User, minor: i64, base: &str, order_id: i64) -> Value {
    let mut customer = Map::new();
    if let Some(name) = user.full_name.as_ref() {
        customer.insert("name".to_string(), Value::String(name.clone()));
    }
    if let Some(email) = user.email.as_ref() {
        customer.insert("email".to_string(), Value::String(email.clone()));
    }
    json!({
        "amount": minor,
        "currency": "INR",
        "customer": Value::Object(customer),
        "notify": { "email": true },
        "reminder_enable": true,
        "callback_url": razorpay_callback_url(base, order_id),
        "callback_method": "get",
        "reference_id": order_id.to_string(),
    })
}

/// `PaymentServiceImpl.createStripPaymentLink`: a Stripe Checkout Session for `minor` cents.
async fn stripe_checkout_session(state: &AppState, minor: i64, order_id: i64) -> AppResult<String> {
    let key = Config::require(&state.cfg.stripe_api_key, "Stripe payments")?;
    let base = frontend_base(&state.cfg);
    let order_ref = order_id.to_string();
    let amount = minor.to_string();
    let success = stripe_success_url(&base, order_id);
    let cancel = format!("{base}/payment/cancel");
    let form = form_encode(&[
        ("mode", "payment"),
        ("payment_method_types[0]", "card"),
        ("success_url", success.as_str()),
        ("cancel_url", cancel.as_str()),
        ("client_reference_id", order_ref.as_str()),
        ("line_items[0][quantity]", "1"),
        ("line_items[0][price_data][currency]", "usd"),
        ("line_items[0][price_data][unit_amount]", amount.as_str()),
        (
            "line_items[0][price_data][product_data][name]",
            "Top up wallet",
        ),
    ]);

    let res = state
        .http
        .post(format!("{STRIPE_API}/checkout/sessions"))
        .bearer_auth(key)
        .header(
            reqwest::header::CONTENT_TYPE,
            "application/x-www-form-urlencoded",
        )
        .body(form)
        .send()
        .await
        .map_err(|e| provider_unreachable("stripe", e))?;
    let (status, value) = provider_json("stripe", res).await?;
    if !status.is_success() {
        tracing::warn!(status = status.as_u16(), reason = %provider_error_text(&value), "stripe refused a checkout session");
        return Err(AppError::bad_gateway("Could not create the payment link"));
    }
    match value.get("url").and_then(|u| u.as_str()) {
        Some(url) if !url.is_empty() => Ok(url.to_string()),
        _ => Err(AppError::bad_gateway("Could not create the payment link")),
    }
}

/// `application/x-www-form-urlencoded` (Stripe's request format): every byte but A-Z a-z 0-9 - _ . ~ is
/// percent-encoded.
fn form_encode(pairs: &[(&str, &str)]) -> String {
    let mut out = String::new();
    for (i, (k, v)) in pairs.iter().enumerate() {
        if i > 0 {
            out.push('&');
        }
        percent_encode_into(&mut out, k);
        out.push('=');
        percent_encode_into(&mut out, v);
    }
    out
}

fn percent_encode_into(out: &mut String, s: &str) {
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b == b'-' || b == b'_' || b == b'.' || b == b'~' {
            out.push(b as char);
        } else {
            let _ = write!(out, "%{b:02X}");
        }
    }
}

// ---------------------------------------------------------------------------------------------------------------
// Deposit
// ---------------------------------------------------------------------------------------------------------------

/// The query of `PUT /api/wallet/deposit`.
#[derive(Debug, Default, Deserialize)]
#[serde(default)]
pub(super) struct DepositParams {
    pub order_id: Option<String>,
    pub payment_id: Option<String>,
}

/// A `payment_order` row.
#[derive(Clone, Debug, PartialEq, sqlx::FromRow)]
struct PaymentOrderRow {
    id: i64,
    amount: Option<i64>,
    payment_method: Option<i16>,
    status: Option<i16>,
    user_id: Option<i64>,
}

/// What the provider says about a payment.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Verdict {
    /// Paid in full, for this order.
    Paid,
    /// Not complete yet (e.g. authorized but not captured): 409, the order stays PENDING so the user can retry.
    NotYet,
    /// The provider reports the payment as failed: the order is marked FAILED.
    Failed,
}

/// A null status is PENDING (`ProceedPaymentOrder`).
fn is_pending(status: Option<i16>) -> bool {
    matches!(status, None | Some(payment_status::PENDING))
}

/// Provider ids are letters, digits and underscores (`pay_29QQoUBi66xm2f`, `cs_test_a1B2c3`): anything else is
/// refused before it goes into a provider URL.
fn valid_provider_id(s: &str) -> bool {
    !s.is_empty() && s.len() <= 255 && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

/// Razorpay's verdict on a payment (`payments.fetch`): captured for exactly `expected_minor` paise.
fn razorpay_verdict(payment: &Value, expected_minor: i64) -> AppResult<Verdict> {
    let status = payment.get("status").and_then(|s| s.as_str()).unwrap_or("");
    match status {
        "captured" => {}
        "failed" | "refunded" => return Ok(Verdict::Failed),
        // `created`, `authorized` (the short window before auto-capture), or anything new.
        _ => return Ok(Verdict::NotYet),
    }
    let amount = payment.get("amount").and_then(|a| a.as_i64());
    if amount != Some(expected_minor) {
        return Err(AppError::bad_request(
            "This payment does not match the order",
        ));
    }
    Ok(Verdict::Paid)
}

/// Razorpay's verdict on the payment link a payment belongs to (`GET /payment_links?payment_id=..`): the link
/// must be this order's (`reference_id`), and `paid` for exactly `expected_minor` paise. A link that is not
/// `paid` yet is `NotYet`. No link, or another order's link, is a 400.
fn razorpay_link_verdict(links: &Value, order_id: i64, expected_minor: i64) -> AppResult<Verdict> {
    let link: &Value = match links
        .get("payment_links")
        .and_then(|l| l.as_array())
        .and_then(|a| a.first())
    {
        Some(l) => l,
        None => {
            return Err(AppError::bad_request(
                "This payment does not match the order",
            ))
        }
    };
    let reference = link
        .get("reference_id")
        .and_then(|r| r.as_str())
        .unwrap_or("");
    if reference != order_id.to_string() {
        return Err(AppError::bad_request(
            "This payment does not match the order",
        ));
    }
    if link.get("status").and_then(|s| s.as_str()) != Some("paid") {
        return Ok(Verdict::NotYet);
    }
    let paid = link.get("amount_paid").and_then(|a| a.as_i64());
    if paid != Some(expected_minor) {
        return Err(AppError::bad_request(
            "This payment does not match the order",
        ));
    }
    Ok(Verdict::Paid)
}

/// Combines the link and payment verdicts: a failed payment fails the order; otherwise both must be `Paid`.
fn combine_razorpay(link: Verdict, payment: Verdict) -> Verdict {
    match (link, payment) {
        (_, Verdict::Failed) => Verdict::Failed,
        (Verdict::Paid, Verdict::Paid) => Verdict::Paid,
        _ => Verdict::NotYet,
    }
}

/// Stripe's verdict on a Checkout Session: paid, for this order, for exactly `expected_minor` cents.
fn stripe_verdict(session: &Value, order_id: i64, expected_minor: i64) -> AppResult<Verdict> {
    let reference = session
        .get("client_reference_id")
        .and_then(|r| r.as_str())
        .unwrap_or("");
    if reference != order_id.to_string() {
        return Err(AppError::bad_request(
            "This payment does not match the order",
        ));
    }
    if session.get("status").and_then(|s| s.as_str()) == Some("expired") {
        return Ok(Verdict::Failed);
    }
    let paid = session.get("payment_status").and_then(|s| s.as_str()) == Some("paid");
    if !paid {
        // `open`, or `complete` with the payment not settled yet.
        return Ok(Verdict::NotYet);
    }
    let amount = session.get("amount_total").and_then(|a| a.as_i64());
    if amount != Some(expected_minor) {
        return Err(AppError::bad_request(
            "This payment does not match the order",
        ));
    }
    Ok(Verdict::Paid)
}

/// Asks the provider about `payment_id`.
async fn verify_payment(
    state: &AppState,
    order: &PaymentOrderRow,
    payment_id: &str,
    expected_minor: i64,
) -> AppResult<Verdict> {
    match order.payment_method {
        Some(payment_method::RAZORPAY) => {
            let key = Config::require(&state.cfg.razorpay_api_key, "Razorpay payments")?;
            let secret = Config::require(&state.cfg.razorpay_api_secret, "Razorpay payments")?;

            // 1) The payment link this payment belongs to must be this order's (its reference_id).
            //    `payment_id` passed `valid_provider_id`, so it is safe in the query string.
            let res = state
                .http
                .get(format!(
                    "{RAZORPAY_API}/payment_links?payment_id={payment_id}"
                ))
                .basic_auth(key, Some(secret))
                .send()
                .await
                .map_err(|e| provider_unreachable("razorpay", e))?;
            let (status, links) = provider_json("razorpay", res).await?;
            check_lookup_status("razorpay", status, &links)?;
            let link_verdict: Verdict = razorpay_link_verdict(&links, order.id, expected_minor)?;

            // 2) The payment itself: captured, failed, or not yet.
            let res = state
                .http
                .get(format!("{RAZORPAY_API}/payments/{payment_id}"))
                .basic_auth(key, Some(secret))
                .send()
                .await
                .map_err(|e| provider_unreachable("razorpay", e))?;
            let (status, payment) = provider_json("razorpay", res).await?;
            check_lookup_status("razorpay", status, &payment)?;
            let payment_verdict: Verdict = razorpay_verdict(&payment, expected_minor)?;

            Ok(combine_razorpay(link_verdict, payment_verdict))
        }
        Some(payment_method::STRIP) => {
            let key = Config::require(&state.cfg.stripe_api_key, "Stripe payments")?;
            let res = state
                .http
                .get(format!("{STRIPE_API}/checkout/sessions/{payment_id}"))
                .bearer_auth(key)
                .send()
                .await
                .map_err(|e| provider_unreachable("stripe", e))?;
            let (status, value) = provider_json("stripe", res).await?;
            check_lookup_status("stripe", status, &value)?;
            stripe_verdict(&value, order.id, expected_minor)
        }
        _ => Err(AppError::server_error("Unknown payment method")),
    }
}

/// A provider lookup that failed: 400 when the provider doesn't know the payment, 502 otherwise.
fn check_lookup_status(provider: &str, status: StatusCode, value: &Value) -> AppResult<()> {
    if status.is_success() {
        return Ok(());
    }
    tracing::warn!(provider, status = status.as_u16(), reason = %provider_error_text(value), "payment lookup failed");
    if status.is_client_error() {
        Err(AppError::bad_request("The payment could not be found"))
    } else {
        Err(AppError::bad_gateway(
            "The payment provider can't be reached right now. Try again in a moment.",
        ))
    }
}

/// `PUT /api/wallet/deposit?order_id=..&payment_id=..`: completes a top-up. When the provider confirms the
/// payment, the order becomes SUCCESS and its amount is added to the wallet (once); when the provider reports it
/// failed, the order becomes FAILED; when it is not complete yet, 409 and the order stays PENDING. An order that
/// is no longer PENDING changes nothing. 202 with the wallet, like Java.
pub(super) async fn deposit(
    CurrentUser(user): CurrentUser,
    State(state): State<AppState>,
    QueryParams(params): QueryParams<DepositParams>,
) -> AppResult<Response> {
    let order_id = match params.order_id.as_deref().map(str::trim) {
        Some(s) if !s.is_empty() => parse_id(s, "order_id")?,
        _ => {
            return Err(AppError::bad_request(
                "Required parameter 'order_id' is not present.",
            ))
        }
    };
    // Spring's `@RequestParam(name = "payment_id")` is required: missing is a 400 whatever the order's state.
    let payment_id: String = match params.payment_id.as_deref().map(str::trim) {
        Some(s) if !s.is_empty() => s.to_string(),
        _ => {
            return Err(AppError::bad_request(
                "Required parameter 'payment_id' is not present.",
            ))
        }
    };

    let pool = state.db.pool().await?;
    let (wallet, order): (WalletRow, Option<PaymentOrderRow>) = {
        let mut conn = pool.acquire().await?;
        let wallet = user_wallet(&mut conn, user.id).await?;
        let order: Option<PaymentOrderRow> = sqlx::query_as::<_, PaymentOrderRow>(
            "SELECT id, amount, payment_method, status, user_id FROM payment_order WHERE id = $1",
        )
        .bind(order_id)
        .fetch_optional(&mut *conn)
        .await?;
        (wallet, order)
    };
    let order: PaymentOrderRow = match order {
        Some(o) if o.user_id == Some(user.id) => o,
        _ => return Err(AppError::server_error("payment order not found")),
    };
    if !is_pending(order.status) {
        return Ok(with_status(
            StatusCode::ACCEPTED,
            WalletJson::new(wallet, Some(user)),
        ));
    }

    if !valid_provider_id(&payment_id) {
        return Err(AppError::bad_request("The payment id is not valid"));
    }
    let amount: i64 = match order.amount {
        Some(a) if a > 0 => a,
        _ => return Err(AppError::server_error("This payment order has no amount")),
    };
    let expected_minor = minor_units(amount)?;

    // Ask the provider with no database connection held.
    let verdict = verify_payment(&state, &order, &payment_id, expected_minor).await?;

    let mut tx = state.db.begin().await?;
    let status: Option<Option<i16>> = sqlx::query_scalar::<_, Option<i16>>(
        "SELECT status FROM payment_order WHERE id = $1 FOR UPDATE",
    )
    .bind(order_id)
    .fetch_optional(&mut *tx)
    .await?;
    let still_pending = match status {
        Some(s) => is_pending(s),
        None => false,
    };
    if !still_pending {
        // Another request finished this order meanwhile.
        let current: WalletRow = user_wallet(&mut tx, user.id).await?;
        tx.commit().await?;
        return Ok(with_status(
            StatusCode::ACCEPTED,
            WalletJson::new(current, Some(user)),
        ));
    }

    let result: WalletRow = match verdict {
        Verdict::Paid => {
            // One provider payment credits one top-up (serialised per payment id).
            sqlx::query("SELECT pg_advisory_xact_lock(hashtext($1)::bigint)")
                .bind(&payment_id)
                .execute(&mut *tx)
                .await?;
            let used: bool = sqlx::query_scalar::<_, bool>(
                "SELECT EXISTS (SELECT 1 FROM wallet_transaction WHERE transfer_id = $1 AND type = $2)",
            )
            .bind(&payment_id)
            .bind(tx_type::ADD_MONEY)
            .fetch_one(&mut *tx)
            .await?;
            if used {
                return Err(AppError::conflict(
                    "This payment was already used for a top-up",
                ));
            }
            sqlx::query("UPDATE payment_order SET status = $1 WHERE id = $2")
                .bind(payment_status::SUCCESS)
                .bind(order_id)
                .execute(&mut *tx)
                .await?;
            let locked: WalletRow = lock_user_wallet(&mut tx, user.id).await?;
            let saved: WalletRow = set_balance(
                &mut tx,
                locked.id,
                locked.balance_or_zero() + Decimal::from(amount),
            )
            .await?;
            let description = if order.payment_method == Some(payment_method::RAZORPAY) {
                "wallet top-up (Razorpay)"
            } else {
                "wallet top-up (Stripe)"
            };
            insert_transaction(
                &mut tx,
                NewTransaction {
                    wallet_id: saved.id,
                    kind: tx_type::ADD_MONEY,
                    reference_id: Some(order_id),
                    description: Some(description),
                    amount: Some(amount),
                    transfer_id: Some(payment_id.as_str()),
                },
            )
            .await?;
            saved
        }
        Verdict::NotYet => {
            // Leave the order PENDING (the transaction rolls back when dropped) so the user can retry.
            drop(tx);
            return Err(AppError::conflict(
                "The payment is not complete yet. Try again in a moment.",
            ));
        }
        Verdict::Failed => {
            sqlx::query("UPDATE payment_order SET status = $1 WHERE id = $2")
                .bind(payment_status::FAILED)
                .bind(order_id)
                .execute(&mut *tx)
                .await?;
            user_wallet(&mut tx, user.id).await?
        }
    };
    tx.commit().await?;

    Ok(with_status(
        StatusCode::ACCEPTED,
        WalletJson::new(result, Some(user)),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{TwoFactorAuth, UserRole};

    #[test]
    fn amounts_must_be_positive() {
        assert_eq!(minor_units(5).unwrap(), 500);
        assert_eq!(
            minor_units(0).unwrap_err().status_code(),
            StatusCode::BAD_REQUEST
        );
        assert!(minor_units(-3).is_err());
        assert!(minor_units(i64::MAX).is_err());
    }

    #[test]
    fn return_urls() {
        assert_eq!(
            razorpay_callback_url("https://app.example", 51),
            "https://app.example/wallet?order_id=51"
        );
        assert_eq!(
            stripe_success_url("https://app.example", 51),
            "https://app.example/wallet?order_id=51&payment_id={CHECKOUT_SESSION_ID}"
        );
        let mut cfg = Config::for_tests();
        cfg.frontend_url = "https://app.example/".to_string();
        assert_eq!(frontend_base(&cfg), "https://app.example");
    }

    #[test]
    fn form_encoding() {
        assert_eq!(
            form_encode(&[("a[0][b]", "x y"), ("url", "https://h/p?q=1&r={ID}")]),
            "a%5B0%5D%5Bb%5D=x%20y&url=https%3A%2F%2Fh%2Fp%3Fq%3D1%26r%3D%7BID%7D"
        );
        assert_eq!(form_encode(&[("mode", "payment")]), "mode=payment");
    }

    #[test]
    fn provider_ids_are_plain() {
        assert!(valid_provider_id("pay_29QQoUBi66xm2f"));
        assert!(valid_provider_id("cs_test_a1B2c3"));
        assert!(!valid_provider_id(""));
        assert!(!valid_provider_id("../payments"));
        assert!(!valid_provider_id("pay_1?expand=x"));
    }

    #[test]
    fn pending_includes_null() {
        assert!(is_pending(None));
        assert!(is_pending(Some(payment_status::PENDING)));
        assert!(!is_pending(Some(payment_status::SUCCESS)));
        assert!(!is_pending(Some(payment_status::FAILED)));
    }

    #[test]
    fn razorpay_needs_a_captured_payment_of_the_right_amount() {
        let ok = json!({ "status": "captured", "amount": 50000 });
        assert_eq!(razorpay_verdict(&ok, 50000).unwrap(), Verdict::Paid);
        let short = json!({ "status": "captured", "amount": 100 });
        assert_eq!(
            razorpay_verdict(&short, 50000).unwrap_err().status_code(),
            StatusCode::BAD_REQUEST
        );
        let authorized = json!({ "status": "authorized", "amount": 50000 });
        assert_eq!(
            razorpay_verdict(&authorized, 50000).unwrap(),
            Verdict::NotYet
        );
        let created_payment = json!({ "status": "created", "amount": 50000 });
        assert_eq!(
            razorpay_verdict(&created_payment, 50000).unwrap(),
            Verdict::NotYet
        );
        let failed = json!({ "status": "failed", "amount": 50000 });
        assert_eq!(razorpay_verdict(&failed, 50000).unwrap(), Verdict::Failed);
        let refunded = json!({ "status": "refunded", "amount": 50000 });
        assert_eq!(razorpay_verdict(&refunded, 50000).unwrap(), Verdict::Failed);
    }

    #[test]
    fn razorpay_link_must_be_this_orders_and_paid() {
        let ok = json!({ "payment_links": [
            { "reference_id": "51", "status": "paid", "amount_paid": 50000 }
        ] });
        assert_eq!(
            razorpay_link_verdict(&ok, 51, 50000).unwrap(),
            Verdict::Paid
        );
        // Another order's link (a replayed or someone else's payment).
        assert_eq!(
            razorpay_link_verdict(&ok, 52, 50000)
                .unwrap_err()
                .status_code(),
            StatusCode::BAD_REQUEST
        );
        // Wrong amount.
        assert!(razorpay_link_verdict(&ok, 51, 60000).is_err());
        // No link at all (e.g. a link made by the Java app has no reference_id, or no link for the payment).
        let none = json!({ "payment_links": [] });
        assert!(razorpay_link_verdict(&none, 51, 50000).is_err());
        let missing_ref =
            json!({ "payment_links": [ { "status": "paid", "amount_paid": 50000 } ] });
        assert!(razorpay_link_verdict(&missing_ref, 51, 50000).is_err());
        // Not paid yet.
        let pending = json!({ "payment_links": [
            { "reference_id": "51", "status": "created", "amount_paid": 0 }
        ] });
        assert_eq!(
            razorpay_link_verdict(&pending, 51, 50000).unwrap(),
            Verdict::NotYet
        );
    }

    #[test]
    fn razorpay_verdicts_combine() {
        assert_eq!(
            combine_razorpay(Verdict::Paid, Verdict::Paid),
            Verdict::Paid
        );
        assert_eq!(
            combine_razorpay(Verdict::NotYet, Verdict::Paid),
            Verdict::NotYet
        );
        assert_eq!(
            combine_razorpay(Verdict::Paid, Verdict::NotYet),
            Verdict::NotYet
        );
        assert_eq!(
            combine_razorpay(Verdict::NotYet, Verdict::Failed),
            Verdict::Failed
        );
    }

    #[test]
    fn stripe_needs_a_paid_session_for_this_order() {
        let paid =
            json!({ "client_reference_id": "51", "payment_status": "paid", "amount_total": 2000 });
        assert_eq!(stripe_verdict(&paid, 51, 2000).unwrap(), Verdict::Paid);
        assert!(stripe_verdict(&paid, 52, 2000).is_err());
        assert!(stripe_verdict(&paid, 51, 3000).is_err());
        let unpaid = json!({ "client_reference_id": "51", "status": "open", "payment_status": "unpaid", "amount_total": 2000 });
        assert_eq!(stripe_verdict(&unpaid, 51, 2000).unwrap(), Verdict::NotYet);
        let settling = json!({ "client_reference_id": "51", "status": "complete", "payment_status": "unpaid", "amount_total": 2000 });
        assert_eq!(
            stripe_verdict(&settling, 51, 2000).unwrap(),
            Verdict::NotYet
        );
        let expired = json!({ "client_reference_id": "51", "status": "expired", "payment_status": "unpaid", "amount_total": 2000 });
        assert_eq!(stripe_verdict(&expired, 51, 2000).unwrap(), Verdict::Failed);
        // Another order's session is refused even when expired.
        assert!(stripe_verdict(&expired, 52, 2000).is_err());
    }

    #[test]
    fn razorpay_link_leaves_out_missing_customer_fields() {
        let user = User {
            id: 1,
            full_name: None,
            email: Some("a@example.com".to_string()),
            password: None,
            two_factor_auth: TwoFactorAuth::default(),
            role: UserRole::Customer,
        };
        let body = razorpay_link_body(&user, 1000, "https://app.example", 7);
        assert_eq!(body["amount"], 1000);
        assert_eq!(body["currency"], "INR");
        assert_eq!(body["customer"], json!({ "email": "a@example.com" }));
        assert_eq!(
            body["callback_url"],
            "https://app.example/wallet?order_id=7"
        );
        assert_eq!(body["callback_method"], "get");
        assert_eq!(body["reference_id"], "7");
    }

    #[test]
    fn payment_json_shapes() {
        assert_eq!(
            serde_json::to_value(PaymentResponse {
                payment_url: "https://pay".to_string()
            })
            .unwrap(),
            json!({ "payment_url": "https://pay" })
        );
        let d = PaymentDetailsJson {
            id: 1,
            account_number: Some("123".to_string()),
            account_holder_name: Some("A".to_string()),
            ifsc: Some("X0001".to_string()),
            bank_name: Some("B".to_string()),
        };
        assert_eq!(
            serde_json::to_value(&d).unwrap(),
            json!({ "id": 1, "accountNumber": "123", "accountHolderName": "A", "ifsc": "X0001", "bankName": "B" })
        );
    }

    #[test]
    fn deposit_query_reads_optional_params() {
        let p: DepositParams = serde_json::from_str(r#"{"order_id":"51"}"#).unwrap();
        assert_eq!(p.order_id.as_deref(), Some("51"));
        assert_eq!(p.payment_id, None);
    }
}
