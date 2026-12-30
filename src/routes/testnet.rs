//! Module: testnet. Ports the `com.Uday.exchange` package: `TestnetTradingController`, `TestnetTradingService`,
//! `BybitClient` + `BybitException` (`testnet/client.rs`), `ExchangeKey` + `ExchangeKeyRepository`
//! (`testnet/store.rs`), `KeyCipher` (`testnet/cipher.rs`) and `ExchangeKeys` (`mask`).
//!
//! Trading on the exchange's testnet with the user's own API key: the server signs and forwards their market
//! orders and reads back their balance, positions and orders. Test funds only; the secret never leaves the server
//! and is stored only encrypted (`EXCHANGE_KEY_SECRET`; unset → 503 for the endpoints that need it).
//!
//! ```text
//! GET/PUT/DELETE /api/exchange/testnet        the connected key (masked), connect, disconnect
//! GET  /api/exchange/testnet/balance          wallet balance
//! GET  /api/exchange/testnet/positions        open perpetual positions (?symbol=)
//! GET  /api/exchange/testnet/orders           order history (?category=linear|spot&symbol=)
//! POST /api/exchange/testnet/orders           a market order
//! ```
//!
//! Errors answer `{ "message": "..." }` (the controller's `@ExceptionHandler`), with the Java statuses: 400 for
//! a bad request or an exchange refusal, 409 when no (readable) key is connected, 502 when the exchange did not
//! answer.

mod cipher;
mod client;
mod store;

use std::fmt;

use axum::extract::State;
use axum::response::Response;
use axum::routing::get;
use axum::Router;
use chrono::{DateTime, SecondsFormat, Utc};
use rust_decimal::Decimal;
use serde::de::{Deserializer, IgnoredAny, MapAccess, SeqAccess, Visitor};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::auth::CurrentUser;
use crate::config::Config;
use crate::error::{ok, AppError, AppResult};
use crate::extract::{JsonBody, QueryParams};
use crate::state::AppState;

use self::cipher::KeyCipher;
use self::client::{BybitClient, Credentials};
use self::store::ExchangeKeyRow;

const FEATURE: &str = "Bybit testnet trading";

/// This module's routes.
pub fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/api/exchange/testnet",
            get(status).put(connect).delete(disconnect),
        )
        .route("/api/exchange/testnet/balance", get(balance))
        .route("/api/exchange/testnet/positions", get(positions))
        .route(
            "/api/exchange/testnet/orders",
            get(orders).post(place_order),
        )
}

// ---- requests -----------------------------------------------------------------------------------------------

/// What the connect form submits. No `Debug`: it carries the secret.
#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct ConnectRequest {
    #[serde(default, deserialize_with = "lenient_string")]
    api_key: Option<String>,
    #[serde(default, deserialize_with = "lenient_string")]
    api_secret: Option<String>,
}

/// A market order: qty in the base coin (e.g. BTC), side Buy or Sell.
#[derive(Deserialize, Default, Debug, Clone)]
#[serde(rename_all = "camelCase")]
struct OrderRequest {
    #[serde(default, deserialize_with = "lenient_string")]
    category: Option<String>,
    #[serde(default, deserialize_with = "lenient_string")]
    symbol: Option<String>,
    #[serde(default, deserialize_with = "lenient_string")]
    side: Option<String>,
    #[serde(default, deserialize_with = "lenient_string")]
    qty: Option<String>,
}

#[derive(Deserialize, Default, Debug)]
struct PositionsQuery {
    #[serde(default)]
    symbol: Option<String>,
}

#[derive(Deserialize, Default, Debug)]
struct OrdersQuery {
    #[serde(default)]
    category: Option<String>,
    #[serde(default)]
    symbol: Option<String>,
}

/// A `String` field the way Jackson read one: a JSON string, or a number/boolean as its text; `null` → None.
fn lenient_string<'de, D>(deserializer: D) -> Result<Option<String>, D::Error>
where
    D: Deserializer<'de>,
{
    let v: Value = Value::deserialize(deserializer)?;
    match v {
        Value::Null => Ok(None),
        Value::String(s) => Ok(Some(s)),
        Value::Number(n) => Ok(Some(n.to_string())),
        Value::Bool(b) => Ok(Some(b.to_string())),
        _ => Err(serde::de::Error::custom("expected a string")),
    }
}

// ---- responses ----------------------------------------------------------------------------------------------

/// The connected key, masked (`describe`).
#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct KeyStatus {
    connected: bool,
    api_key: String,
    permissions: Option<String>,
    connected_at: Option<String>,
}

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct CoinBalance {
    coin: String,
    wallet_balance: String,
    equity: String,
    usd_value: String,
    locked: String,
}

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct Balance {
    total_equity: String,
    total_wallet_balance: String,
    total_available_balance: String,
    coins: Vec<CoinBalance>,
}

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct Position {
    symbol: String,
    side: String,
    size: String,
    avg_price: String,
    mark_price: String,
    unrealised_pnl: String,
    leverage: String,
    liq_price: String,
    position_value: String,
}

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct OrderView {
    order_id: String,
    symbol: String,
    side: String,
    order_type: String,
    qty: String,
    cum_exec_qty: String,
    avg_price: String,
    cum_exec_value: String,
    order_status: String,
    reject_reason: String,
    created_time: String,
}

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct PlacedOrder {
    order_id: String,
    order_link_id: String,
}

/// The `/v5/order/create` body, in the Java map's key order.
#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct OrderCreate {
    category: String,
    symbol: String,
    side: String,
    order_type: &'static str,
    qty: String,
    /// Spot market buys default to a quote-coin amount; the qty here is in the base coin.
    #[serde(skip_serializing_if = "Option::is_none")]
    market_unit: Option<&'static str>,
    order_link_id: String,
}

// ---- handlers -----------------------------------------------------------------------------------------------

async fn status(
    CurrentUser(user): CurrentUser,
    State(state): State<AppState>,
) -> AppResult<Response> {
    let pool = state.db.pool().await?;
    match store::find_by_user(pool, user.id).await? {
        Some(row) => Ok(ok(describe(&row))),
        None => Ok(ok(json!({ "connected": false }))),
    }
}

/// Checks the key with the testnet, then saves it (replacing any earlier one).
async fn connect(
    CurrentUser(user): CurrentUser,
    State(state): State<AppState>,
    JsonBody(req): JsonBody<Option<ConnectRequest>>,
) -> AppResult<Response> {
    let (api_key, api_secret) = check_connect_input(req.as_ref())?;
    let key_cipher = key_cipher(&state.cfg)?;
    let pool = state.db.pool().await?;

    let creds = Credentials {
        api_key: api_key.clone(),
        api_secret: api_secret.clone(),
    };
    let raw = bybit(&state)
        .get_raw("/v5/user/query-api", &[], &creds)
        .await?;
    let info = parse_query_api(&raw);
    let permissions = review_key(&info)?;

    let encrypted = key_cipher
        .encrypt(&api_secret, &cipher::context(user.id))
        .map_err(AppError::internal)?;
    let row = store::save(
        pool,
        user.id,
        &api_key,
        &encrypted,
        &permissions,
        Utc::now(),
    )
    .await?;
    tracing::info!(user_id = user.id, api_key = %mask(&api_key), "exchange testnet key connected");
    Ok(ok(describe(&row)))
}

async fn disconnect(
    CurrentUser(user): CurrentUser,
    State(state): State<AppState>,
) -> AppResult<Response> {
    let pool = state.db.pool().await?;
    store::delete_by_user(pool, user.id).await?;
    Ok(ok(json!({ "connected": false })))
}

async fn balance(
    CurrentUser(user): CurrentUser,
    State(state): State<AppState>,
) -> AppResult<Response> {
    let creds = credentials(&state, user.id).await?;
    let result = bybit(&state)
        .get(
            "/v5/account/wallet-balance",
            &[("accountType", "UNIFIED".to_string())],
            &creds,
        )
        .await?;
    Ok(ok(shape_balance(&result)))
}

async fn positions(
    CurrentUser(user): CurrentUser,
    State(state): State<AppState>,
    QueryParams(q): QueryParams<PositionsQuery>,
) -> AppResult<Response> {
    let mut params: Vec<(&str, String)> = vec![("category", "linear".to_string())];
    match q.symbol.as_deref() {
        Some(s) if !java_blank(s) => params.push(("symbol", check_symbol(Some(s))?)),
        _ => params.push(("settleCoin", "USDT".to_string())),
    }
    let creds = credentials(&state, user.id).await?;
    let result = bybit(&state)
        .get("/v5/position/list", &params, &creds)
        .await?;
    Ok(ok(shape_positions(&result)))
}

async fn orders(
    CurrentUser(user): CurrentUser,
    State(state): State<AppState>,
    QueryParams(q): QueryParams<OrdersQuery>,
) -> AppResult<Response> {
    // @RequestParam(defaultValue = "linear"): a missing or empty value is "linear"
    let category = match q.category.as_deref() {
        None | Some("") => "linear",
        Some(c) => check_category(Some(c))?,
    };
    let mut params: Vec<(&str, String)> = vec![("category", category.to_string())];
    if let Some(s) = q.symbol.as_deref() {
        if !java_blank(s) {
            params.push(("symbol", check_symbol(Some(s))?));
        }
    }
    params.push(("limit", "20".to_string()));
    let creds = credentials(&state, user.id).await?;
    let result = bybit(&state)
        .get("/v5/order/history", &params, &creds)
        .await?;
    Ok(ok(shape_orders(&result)))
}

async fn place_order(
    CurrentUser(user): CurrentUser,
    State(state): State<AppState>,
    JsonBody(req): JsonBody<Option<OrderRequest>>,
) -> AppResult<Response> {
    let body = validate_order(req.as_ref())?;
    let creds = credentials(&state, user.id).await?;
    let result = bybit(&state)
        .post("/v5/order/create", &body, &creds)
        .await?;
    Ok(ok(PlacedOrder {
        order_id: json::as_text(result.get("orderId")),
        order_link_id: json::as_text(result.get("orderLinkId")),
    }))
}

// ---- service helpers ----------------------------------------------------------------------------------------

fn bybit(state: &AppState) -> BybitClient {
    BybitClient::new(state.http.clone(), &state.cfg.bybit_testnet_api_url)
}

/// The cipher over `EXCHANGE_KEY_SECRET`; 503 when it is unset or not a base64 32-byte key.
fn key_cipher(cfg: &Config) -> AppResult<KeyCipher> {
    let secret = Config::require(&cfg.exchange_key_secret, FEATURE)?;
    KeyCipher::from_base64(secret).map_err(|reason| {
        tracing::error!(%reason, "EXCHANGE_KEY_SECRET is not usable");
        AppError::unavailable(format!(
            "{FEATURE} is not configured correctly on this server"
        ))
    })
}

/// The user's key pair, decrypted: 409 when none is connected or it can no longer be read.
async fn credentials(state: &AppState, user_id: i64) -> AppResult<Credentials> {
    let pool = state.db.pool().await?;
    let row: ExchangeKeyRow = match store::find_by_user(pool, user_id).await? {
        Some(r) => r,
        None => {
            return Err(AppError::conflict(
                "Connect your Bybit testnet API key first",
            ))
        }
    };
    let key_cipher = key_cipher(&state.cfg)?;
    match key_cipher.decrypt(&row.secret_encrypted, &cipher::context(user_id)) {
        Ok(secret) => Ok(Credentials {
            api_key: row.api_key,
            api_secret: secret,
        }),
        Err(_) => Err(AppError::conflict(
            "The saved key can no longer be read. Connect it again.",
        )),
    }
}

/// `ExchangeKeys.mask`: "AbCd…WxYz", enough to recognise a key, not to use it.
fn mask(key: &str) -> String {
    let chars: Vec<char> = key.chars().collect();
    if chars.len() < 10 {
        return "••••".to_string();
    }
    let head: String = chars[..4].iter().collect();
    let tail: String = chars[chars.len() - 4..].iter().collect();
    format!("{head}…{tail}")
}

/// Java's `Instant.toString()`: UTC with 'Z', and as many fraction digits (0, 3, 6 or 9) as needed.
fn instant_string(at: DateTime<Utc>) -> String {
    at.to_rfc3339_opts(SecondsFormat::AutoSi, true)
}

fn describe(row: &ExchangeKeyRow) -> KeyStatus {
    KeyStatus {
        connected: true,
        api_key: mask(&row.api_key),
        permissions: row.permissions.clone(),
        connected_at: row.connected_at.map(instant_string),
    }
}

fn bad(why: &str) -> AppError {
    AppError::bad_request(why)
}

/// Java's `String.trim()`: strips characters up to and including U+0020 at both ends.
fn java_trim(s: &str) -> &str {
    s.trim_matches(|c: char| c <= ' ')
}

/// `[A-Za-z0-9]{min,max}`.
fn is_alnum(s: &str, min: usize, max: usize) -> bool {
    let n = s.len();
    n >= min && n <= max && s.bytes().all(|b| b.is_ascii_alphanumeric())
}

/// The trimmed key and secret, or 400 before anything is sent to the exchange.
fn check_connect_input(req: Option<&ConnectRequest>) -> AppResult<(String, String)> {
    let api_key: String = req
        .and_then(|r| r.api_key.as_deref())
        .map(java_trim)
        .unwrap_or("")
        .to_string();
    let secret: String = req
        .and_then(|r| r.api_secret.as_deref())
        .map(java_trim)
        .unwrap_or("")
        .to_string();
    if !is_alnum(&api_key, 8, 64) || !is_alnum(&secret, 8, 128) {
        return Err(bad(
            "That doesn't look like an API key and secret. Copy both from the testnet's API management page.",
        ));
    }
    Ok((api_key, secret))
}

/// `/v5/user/query-api`'s result: what the key may do. The permissions keep the exchange's key order.
#[derive(Deserialize, Default, Debug)]
struct QueryApiResult {
    #[serde(rename = "readOnly", default)]
    read_only: Value,
    #[serde(default)]
    permissions: OrderedPermissions,
}

#[derive(Deserialize, Default, Debug)]
struct QueryApiReply {
    #[serde(default)]
    result: Option<QueryApiResult>,
}

/// The reply's result; anything unexpected reads as "no permissions" (like Jackson's `path()`).
fn parse_query_api(raw: &str) -> QueryApiResult {
    match serde_json::from_str::<QueryApiReply>(raw) {
        Ok(reply) => reply.result.unwrap_or_default(),
        Err(_) => QueryApiResult::default(),
    }
}

/// A JSON object's entries in document order, each name once (an empty list for anything that is not an object).
#[derive(Default, Debug, Clone, PartialEq)]
struct OrderedPermissions(Vec<(String, serde_json::Value)>);

impl<'de> Deserialize<'de> for OrderedPermissions {
    fn deserialize<D>(deserializer: D) -> Result<OrderedPermissions, D::Error>
    where
        D: Deserializer<'de>,
    {
        deserializer.deserialize_any(PermissionsVisitor)
    }
}

struct PermissionsVisitor;

impl<'de> Visitor<'de> for PermissionsVisitor {
    type Value = OrderedPermissions;

    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("the key's permissions")
    }

    fn visit_map<A>(self, mut map: A) -> Result<OrderedPermissions, A::Error>
    where
        A: MapAccess<'de>,
    {
        let mut entries: Vec<(String, serde_json::Value)> = Vec::new();
        while let Some((k, v)) = map.next_entry::<String, serde_json::Value>()? {
            // Like Jackson's ObjectNode (a LinkedHashMap): a repeated name keeps its first position and takes
            // the last value.
            if let Some(slot) = entries.iter_mut().find(|(name, _)| *name == k) {
                slot.1 = v;
            } else {
                entries.push((k, v));
            }
        }
        Ok(OrderedPermissions(entries))
    }

    fn visit_seq<A>(self, mut seq: A) -> Result<OrderedPermissions, A::Error>
    where
        A: SeqAccess<'de>,
    {
        while seq.next_element::<IgnoredAny>()?.is_some() {}
        Ok(OrderedPermissions::default())
    }

    fn visit_unit<E>(self) -> Result<OrderedPermissions, E>
    where
        E: serde::de::Error,
    {
        Ok(OrderedPermissions::default())
    }

    fn visit_none<E>(self) -> Result<OrderedPermissions, E>
    where
        E: serde::de::Error,
    {
        Ok(OrderedPermissions::default())
    }

    fn visit_bool<E>(self, _v: bool) -> Result<OrderedPermissions, E>
    where
        E: serde::de::Error,
    {
        Ok(OrderedPermissions::default())
    }

    fn visit_i64<E>(self, _v: i64) -> Result<OrderedPermissions, E>
    where
        E: serde::de::Error,
    {
        Ok(OrderedPermissions::default())
    }

    fn visit_u64<E>(self, _v: u64) -> Result<OrderedPermissions, E>
    where
        E: serde::de::Error,
    {
        Ok(OrderedPermissions::default())
    }

    fn visit_f64<E>(self, _v: f64) -> Result<OrderedPermissions, E>
    where
        E: serde::de::Error,
    {
        Ok(OrderedPermissions::default())
    }

    fn visit_str<E>(self, _v: &str) -> Result<OrderedPermissions, E>
    where
        E: serde::de::Error,
    {
        Ok(OrderedPermissions::default())
    }
}

/// Refuses read-only, withdraw-capable and non-trading keys; answers the permissions text to store
/// ("ContractTrade: Order, Position; Spot: SpotTrade").
fn review_key(info: &QueryApiResult) -> AppResult<String> {
    if json::as_int(Some(&info.read_only), 0) == 1 {
        return Err(bad(
            "This key is read-only. Create it with Read-Write access so it can place orders.",
        ));
    }
    let mut groups: Vec<String> = Vec::new();
    let mut withdraw = false;
    for (name, value) in &info.permissions.0 {
        let values: Vec<String> = json::elements(Some(value))
            .into_iter()
            .map(|v| json::as_text(Some(v)))
            .collect();
        if values.iter().any(|v| v.to_lowercase().contains("withdraw")) {
            withdraw = true;
        }
        if !values.is_empty() {
            groups.push(format!("{}: {}", name, values.join(", ")));
        }
    }
    if withdraw {
        return Err(bad(
            "This key can withdraw funds. Make one without the Withdraw permission: MetaTradeX only needs to trade.",
        ));
    }
    let trades = has_group(&info.permissions, "ContractTrade")
        || has_group(&info.permissions, "Spot")
        || has_group(&info.permissions, "Derivatives");
    if !trades {
        return Err(bad(
            "This key can't trade. Give it the Contract (Orders, Positions) or Spot trade permission.",
        ));
    }
    Ok(groups.join("; "))
}

/// A permission group that is a non-empty array.
fn has_group(perms: &OrderedPermissions, group: &str) -> bool {
    match perms.0.iter().find(|(k, _)| k == group) {
        Some((_, Value::Array(items))) => !items.is_empty(),
        _ => false,
    }
}

/// Java's `String.isBlank()`: every char is `Character.isWhitespace`, which leaves out the no-break spaces
/// U+00A0, U+2007, U+202F and NEL U+0085 (Rust's `trim` counts them as white space).
fn java_blank(s: &str) -> bool {
    s.chars().all(|c| {
        matches!(c, '\t'..='\r' | '\u{1c}'..='\u{1f}' | ' ')
            || (c.is_whitespace() && !matches!(c, '\u{85}' | '\u{a0}' | '\u{2007}' | '\u{202f}'))
    })
}

fn check_category(category: Option<&str>) -> AppResult<&'static str> {
    match category {
        Some("linear") => Ok("linear"),
        Some("spot") => Ok("spot"),
        _ => Err(bad("Category must be linear or spot")),
    }
}

/// Trimmed and upper-cased, `[A-Z0-9]{2,30}`.
fn check_symbol(symbol: Option<&str>) -> AppResult<String> {
    let s: String = java_trim(symbol.unwrap_or("")).to_uppercase();
    let n = s.len();
    if (2..=30).contains(&n)
        && s.bytes()
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
    {
        Ok(s)
    } else {
        Err(bad("Unknown symbol"))
    }
}

/// `new BigDecimal(text)`: plain or scientific notation.
fn parse_java_decimal(text: &str) -> Option<Decimal> {
    if text.is_empty() || text.contains('_') || text.chars().any(|c| c.is_whitespace()) {
        return None;
    }
    match text.parse::<Decimal>() {
        Ok(d) => Some(d),
        Err(_) => Decimal::from_scientific(text).ok(),
    }
}

/// Checks a market order (400 before anything is sent) and builds the exchange's order body.
fn validate_order(req: Option<&OrderRequest>) -> AppResult<OrderCreate> {
    let req = match req {
        Some(r) => r,
        None => return Err(bad("Missing order")),
    };
    let category = check_category(req.category.as_deref())?;
    let symbol = check_symbol(req.symbol.as_deref())?;
    let side: &'static str = match req.side.as_deref() {
        Some("Buy") => "Buy",
        Some("Sell") => "Sell",
        _ => return Err(bad("Side must be Buy or Sell")),
    };
    let qty: Decimal = match parse_java_decimal(java_trim(req.qty.as_deref().unwrap_or(""))) {
        Some(q) => q,
        None => return Err(bad("Enter a quantity")),
    };
    if qty <= Decimal::ZERO {
        return Err(bad("The quantity must be more than zero"));
    }
    let link: String = uuid::Uuid::new_v4().simple().to_string();
    Ok(OrderCreate {
        category: category.to_string(),
        symbol,
        side: side.to_string(),
        order_type: "Market",
        qty: crate::format::plain(qty),
        market_unit: if category == "spot" {
            Some("baseCoin")
        } else {
            None
        },
        order_link_id: format!("mtx-{}", &link[..24]),
    })
}

/// `num(n, field).signum() != 0`: a field's value read as a decimal (unreadable → zero).
fn non_zero(node: &Value, field: &str) -> bool {
    let text = json::as_text_or(node.get(field), "0");
    let text = if text.is_empty() {
        "0".to_string()
    } else {
        text
    };
    match parse_java_decimal(&text) {
        Some(d) => !d.is_zero(),
        None => false,
    }
}

fn shape_balance(result: &Value) -> Balance {
    let acct: Option<&Value> = result.get("list").and_then(|l| l.get(0));
    let mut coins: Vec<CoinBalance> = Vec::new();
    for c in json::elements(acct.and_then(|a| a.get("coin"))) {
        if non_zero(c, "walletBalance") || non_zero(c, "equity") {
            coins.push(CoinBalance {
                coin: json::as_text(c.get("coin")),
                wallet_balance: json::as_text(c.get("walletBalance")),
                equity: json::as_text(c.get("equity")),
                usd_value: json::as_text(c.get("usdValue")),
                locked: json::as_text(c.get("locked")),
            });
        }
    }
    Balance {
        total_equity: json::as_text(acct.and_then(|a| a.get("totalEquity"))),
        total_wallet_balance: json::as_text(acct.and_then(|a| a.get("totalWalletBalance"))),
        total_available_balance: json::as_text(acct.and_then(|a| a.get("totalAvailableBalance"))),
        coins,
    }
}

/// `pick(n, f)`: a field as text, "" when missing or null.
fn pick(node: &Value, field: &str) -> String {
    json::as_text_or(node.get(field), "")
}

fn shape_positions(result: &Value) -> Vec<Position> {
    json::elements(result.get("list"))
        .into_iter()
        .filter(|p| non_zero(p, "size"))
        .map(|p| Position {
            symbol: pick(p, "symbol"),
            side: pick(p, "side"),
            size: pick(p, "size"),
            avg_price: pick(p, "avgPrice"),
            mark_price: pick(p, "markPrice"),
            unrealised_pnl: pick(p, "unrealisedPnl"),
            leverage: pick(p, "leverage"),
            liq_price: pick(p, "liqPrice"),
            position_value: pick(p, "positionValue"),
        })
        .collect()
}

fn shape_orders(result: &Value) -> Vec<OrderView> {
    json::elements(result.get("list"))
        .into_iter()
        .map(|o| OrderView {
            order_id: pick(o, "orderId"),
            symbol: pick(o, "symbol"),
            side: pick(o, "side"),
            order_type: pick(o, "orderType"),
            qty: pick(o, "qty"),
            cum_exec_qty: pick(o, "cumExecQty"),
            avg_price: pick(o, "avgPrice"),
            cum_exec_value: pick(o, "cumExecValue"),
            order_status: pick(o, "orderStatus"),
            reject_reason: pick(o, "rejectReason"),
            created_time: pick(o, "createdTime"),
        })
        .collect()
}

/// Jackson `JsonNode` reading rules over `serde_json::Value` (`None` = a missing node).
mod json {
    use serde_json::Value;

    /// `asText()`: missing → "", null → "null", containers → "".
    pub fn as_text(v: Option<&Value>) -> String {
        match v {
            None => String::new(),
            Some(Value::Null) => "null".to_string(),
            Some(Value::String(s)) => s.clone(),
            Some(Value::Number(n)) => n.to_string(),
            Some(Value::Bool(b)) => b.to_string(),
            Some(Value::Array(_)) | Some(Value::Object(_)) => String::new(),
        }
    }

    /// `asText(default)`: missing or null → `default`.
    pub fn as_text_or(v: Option<&Value>, default: &str) -> String {
        match v {
            None | Some(Value::Null) => default.to_string(),
            other => as_text(other),
        }
    }

    /// `asInt(default)`: numbers truncated, numeric text parsed, booleans 1/0, anything else `default`.
    pub fn as_int(v: Option<&Value>, default: i64) -> i64 {
        match v {
            Some(Value::Number(n)) => {
                if let Some(i) = n.as_i64() {
                    i
                } else if let Some(f) = n.as_f64() {
                    f as i64
                } else {
                    default
                }
            }
            Some(Value::String(s)) => {
                let t = s.trim();
                if let Ok(i) = t.parse::<i64>() {
                    i
                } else if let Ok(f) = t.parse::<f64>() {
                    f as i64
                } else {
                    default
                }
            }
            Some(Value::Bool(b)) => i64::from(*b),
            _ => default,
        }
    }

    /// What `forEach` visits: an array's elements, an object's values, nothing for anything else.
    pub fn elements(v: Option<&Value>) -> Vec<&Value> {
        match v {
            Some(Value::Array(items)) => items.iter().collect(),
            Some(Value::Object(map)) => map.values().collect(),
            _ => Vec::new(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::StatusCode;

    const KEY: &str = "AbCdEfGh12345678";
    const SECRET: &str = "SeCrEt1234567890abcdef";

    fn connect_req(key: &str, secret: &str) -> ConnectRequest {
        ConnectRequest {
            api_key: Some(key.to_string()),
            api_secret: Some(secret.to_string()),
        }
    }

    fn order(category: &str, symbol: &str, side: &str, qty: &str) -> OrderRequest {
        OrderRequest {
            category: Some(category.to_string()),
            symbol: Some(symbol.to_string()),
            side: Some(side.to_string()),
            qty: Some(qty.to_string()),
        }
    }

    fn info(result: &str) -> QueryApiResult {
        parse_query_api(&format!(
            r#"{{"retCode":0,"retMsg":"OK","result":{result}}}"#
        ))
    }

    #[test]
    fn masks_keys_like_exchange_keys() {
        assert_eq!(mask(KEY), "AbCd…5678");
        assert_eq!(mask("short"), "••••");
        assert_eq!(mask("123456789"), "••••");
        assert_eq!(mask("1234567890"), "1234…7890");
    }

    #[test]
    fn connect_input_is_trimmed_and_checked_before_anything_is_sent() {
        let (k, s) = check_connect_input(Some(&connect_req(&format!(" {KEY} "), SECRET))).unwrap();
        assert_eq!(k, KEY, "trimmed");
        assert_eq!(s, SECRET);

        for bad_req in [
            connect_req("short", SECRET),
            connect_req(KEY, "has spaces 123"),
            connect_req("ключключключ", SECRET),
            connect_req(&"a".repeat(65), SECRET),
            connect_req(KEY, &"b".repeat(129)),
        ] {
            let e = check_connect_input(Some(&bad_req)).unwrap_err();
            assert_eq!(e.status_code(), StatusCode::BAD_REQUEST);
        }
        assert!(check_connect_input(None).is_err());
        assert!(check_connect_input(Some(&ConnectRequest::default())).is_err());
    }

    #[test]
    fn a_trading_key_is_accepted_with_its_permissions_in_the_exchanges_order() {
        let i = info(
            r#"{"readOnly":0,"permissions":{"Wallet":["AccountTransfer"],"ContractTrade":["Order","Position"],"Spot":["SpotTrade"],"Options":[]}}"#,
        );
        assert_eq!(
            review_key(&i).unwrap(),
            "Wallet: AccountTransfer; ContractTrade: Order, Position; Spot: SpotTrade"
        );
        let d = info(r#"{"readOnly":"0","permissions":{"Derivatives":["DerivativesTrade"]}}"#);
        assert_eq!(review_key(&d).unwrap(), "Derivatives: DerivativesTrade");
    }

    #[test]
    fn withdraw_read_only_and_non_trading_keys_are_refused() {
        let withdraw = info(
            r#"{"readOnly":0,"permissions":{"ContractTrade":["Order"],"Wallet":["AccountTransfer","Withdraw"]}}"#,
        );
        let e = review_key(&withdraw).unwrap_err();
        assert_eq!(e.status_code(), StatusCode::BAD_REQUEST);
        assert!(e.message().contains("withdraw funds"));

        let read_only = info(r#"{"readOnly":1,"permissions":{"ContractTrade":["Order"]}}"#);
        assert!(review_key(&read_only)
            .unwrap_err()
            .message()
            .contains("read-only"));

        let no_trade = info(
            r#"{"readOnly":0,"permissions":{"Wallet":["AccountTransfer"],"ContractTrade":[]}}"#,
        );
        assert!(review_key(&no_trade)
            .unwrap_err()
            .message()
            .contains("can't trade"));

        // no result / odd shapes read as "no permissions"
        assert!(review_key(&parse_query_api(r#"{"retCode":0}"#)).is_err());
        assert!(review_key(&info(r#""text""#)).is_err());
        assert!(review_key(&info(r#"{"permissions":["Spot"]}"#)).is_err());
        assert!(review_key(&info(r#"{"permissions":null}"#)).is_err());
    }

    #[test]
    fn blank_symbols_follow_java_is_blank() {
        assert!(java_blank(""));
        assert!(java_blank(" \t\n\u{1f}\u{2003}\u{3000}"));
        assert!(!java_blank("\u{a0}"));
        assert!(!java_blank("\u{2007}"));
        assert!(!java_blank("\u{202f}"));
        assert!(!java_blank("\u{85}"));
        assert!(!java_blank(" BTCUSDT "));
        // a no-break space is a symbol to check, not "no symbol"
        assert_eq!(
            check_symbol(Some("\u{a0}")).unwrap_err().message(),
            "Unknown symbol"
        );
    }

    #[test]
    fn a_repeated_permission_group_keeps_its_first_place_and_last_value_like_jackson() {
        let i = info(
            r#"{"readOnly":0,"permissions":{"Spot":["Withdraw"],"Wallet":["AccountTransfer"],"Spot":["SpotTrade"]}}"#,
        );
        assert_eq!(
            review_key(&i).unwrap(),
            "Spot: SpotTrade; Wallet: AccountTransfer"
        );
        let later_withdraw =
            info(r#"{"readOnly":0,"permissions":{"Spot":["SpotTrade"],"Spot":["Withdraw"]}}"#);
        assert!(review_key(&later_withdraw)
            .unwrap_err()
            .message()
            .contains("withdraw funds"));
    }

    #[test]
    fn bad_market_orders_are_400s() {
        let cases = [
            order("option", "BTCUSDT", "Buy", "1"),
            order("linear", "BTC/USDT", "Buy", "1"),
            order("linear", "BTCUSDT", "Long", "1"),
            order("linear", "BTCUSDT", "buy", "1"),
            order("linear", "BTCUSDT", "Buy", "0"),
            order("linear", "BTCUSDT", "Buy", "-1"),
            order("linear", "BTCUSDT", "Buy", "abc"),
            order("linear", "BTCUSDT", "Buy", ""),
            order("linear", "B", "Buy", "1"),
            order("Linear", "BTCUSDT", "Buy", "1"),
        ];
        for c in cases.iter() {
            let e = validate_order(Some(c)).unwrap_err();
            assert_eq!(e.status_code(), StatusCode::BAD_REQUEST, "{c:?}");
        }
        assert_eq!(validate_order(None).unwrap_err().message(), "Missing order");
        assert_eq!(
            validate_order(Some(&OrderRequest::default()))
                .unwrap_err()
                .message(),
            "Category must be linear or spot"
        );
        assert_eq!(
            validate_order(Some(&order("linear", "BTCUSDT", "Buy", "x")))
                .unwrap_err()
                .message(),
            "Enter a quantity"
        );
        assert_eq!(
            validate_order(Some(&order("linear", "BTCUSDT", "Buy", "0.000")))
                .unwrap_err()
                .message(),
            "The quantity must be more than zero"
        );
    }

    #[test]
    fn a_spot_order_is_sent_in_the_base_coin() {
        let body = validate_order(Some(&order("spot", " ethusdt ", "Sell", " 0.0100 "))).unwrap();
        assert_eq!(body.symbol, "ETHUSDT");
        assert_eq!(body.order_type, "Market");
        assert_eq!(body.qty, "0.01");
        assert_eq!(body.market_unit, Some("baseCoin"));
        assert!(body.order_link_id.starts_with("mtx-"));
        assert_eq!(body.order_link_id.len(), 28);
        let text = serde_json::to_string(&body).unwrap();
        let expected = format!(
            r#"{{"category":"spot","symbol":"ETHUSDT","side":"Sell","orderType":"Market","qty":"0.01","marketUnit":"baseCoin","orderLinkId":"{}"}}"#,
            body.order_link_id
        );
        assert_eq!(text, expected);
    }

    #[test]
    fn a_linear_order_has_no_market_unit() {
        let body = validate_order(Some(&order("linear", "BTCUSDT", "Buy", "1e-3"))).unwrap();
        assert_eq!(body.qty, "0.001");
        assert_eq!(body.market_unit, None);
        let v = serde_json::to_value(&body).unwrap();
        assert!(v.get("marketUnit").is_none());
        let big = validate_order(Some(&order("linear", "BTCUSDT", "Buy", "100"))).unwrap();
        assert_eq!(big.qty, "100");
    }

    #[test]
    fn order_bodies_read_numbers_as_text_like_jackson() {
        let r: OrderRequest = serde_json::from_str(
            r#"{"category":"linear","symbol":"BTCUSDT","side":"Buy","qty":0.5,"extra":1}"#,
        )
        .unwrap();
        assert_eq!(r.qty.as_deref(), Some("0.5"));
        let n: Option<OrderRequest> = serde_json::from_str("null").unwrap();
        assert!(n.is_none());
        assert!(serde_json::from_str::<OrderRequest>(r#"{"qty":{"a":1}}"#).is_err());
    }

    #[test]
    fn the_balance_keeps_only_coins_with_funds() {
        let result: Value = serde_json::from_str(
            r#"{"list":[{"totalEquity":"1000.5","totalWalletBalance":"1000","totalAvailableBalance":"900",
                "coin":[{"coin":"USDT","walletBalance":"1000","equity":"1000.5","usdValue":"1000.4","locked":"0"},
                        {"coin":"BTC","walletBalance":"0","equity":"0","usdValue":"0","locked":"0"},
                        {"coin":"ETH","walletBalance":"","equity":"0.1","usdValue":"300","locked":"0"}]}]}"#,
        )
        .unwrap();
        let b = shape_balance(&result);
        assert_eq!(b.total_equity, "1000.5");
        assert_eq!(b.total_available_balance, "900");
        assert_eq!(b.coins.len(), 2);
        assert_eq!(b.coins[0].coin, "USDT");
        assert_eq!(b.coins[1].coin, "ETH");
        let v = serde_json::to_value(&b).unwrap();
        assert_eq!(v["coins"][0]["walletBalance"], "1000");
        assert_eq!(v["coins"][0]["usdValue"], "1000.4");
        assert_eq!(v["totalWalletBalance"], "1000");

        let empty = shape_balance(&json!({ "list": [] }));
        assert_eq!(empty.total_equity, "");
        assert!(empty.coins.is_empty());
    }

    #[test]
    fn positions_skip_empty_ones_and_orders_pick_their_fields() {
        let positions: Value = serde_json::from_str(
            r#"{"list":[{"symbol":"BTCUSDT","side":"Buy","size":"0.01","avgPrice":"60000","markPrice":"60100",
                "unrealisedPnl":"1","leverage":"10","liqPrice":"54000","positionValue":"600","extra":"x"},
                {"symbol":"ETHUSDT","side":"","size":"0"}]}"#,
        )
        .unwrap();
        let p = shape_positions(&positions);
        assert_eq!(p.len(), 1);
        let v = serde_json::to_value(&p[0]).unwrap();
        assert_eq!(
            v,
            json!({"symbol":"BTCUSDT","side":"Buy","size":"0.01","avgPrice":"60000","markPrice":"60100",
                   "unrealisedPnl":"1","leverage":"10","liqPrice":"54000","positionValue":"600"})
        );

        let orders: Value = serde_json::from_str(
            r#"{"list":[{"orderId":"o-1","symbol":"BTCUSDT","side":"Buy","orderType":"Market","qty":"0.01",
                "cumExecQty":"0.01","avgPrice":"60000","cumExecValue":"600","orderStatus":"Filled","rejectReason":"EC_NoError",
                "createdTime":"1700000000000"},{"orderId":"o-2","rejectReason":null}]}"#,
        )
        .unwrap();
        let o = shape_orders(&orders);
        assert_eq!(o.len(), 2);
        assert_eq!(o[0].order_status, "Filled");
        assert_eq!(o[1].symbol, "", "missing fields are empty strings");
        assert_eq!(o[1].reject_reason, "", "null fields are empty strings");
        let v = serde_json::to_value(&o[0]).unwrap();
        assert_eq!(v["cumExecQty"], "0.01");
        assert_eq!(v["createdTime"], "1700000000000");
        assert!(shape_orders(&Value::Null).is_empty());
    }

    #[test]
    fn the_key_status_matches_describe() {
        use chrono::TimeZone;
        let at = Utc.with_ymd_and_hms(2025, 1, 31, 10, 20, 30).unwrap();
        let row = ExchangeKeyRow {
            id: 1,
            user_id: 7,
            api_key: KEY.to_string(),
            secret_encrypted: "v1:x".to_string(),
            permissions: Some("Spot: SpotTrade".to_string()),
            connected_at: Some(at + chrono::Duration::microseconds(123_456)),
        };
        let v = serde_json::to_value(describe(&row)).unwrap();
        assert_eq!(
            v,
            json!({"connected":true,"apiKey":"AbCd…5678","permissions":"Spot: SpotTrade",
                   "connectedAt":"2025-01-31T10:20:30.123456Z"})
        );
        let bare = ExchangeKeyRow {
            permissions: None,
            connected_at: None,
            ..row
        };
        let v = serde_json::to_value(describe(&bare)).unwrap();
        assert_eq!(v["permissions"], Value::Null);
        assert_eq!(v["connectedAt"], Value::Null);

        assert_eq!(instant_string(at), "2025-01-31T10:20:30Z");
        assert_eq!(
            instant_string(at + chrono::Duration::milliseconds(120)),
            "2025-01-31T10:20:30.120Z"
        );
    }

    #[test]
    fn jackson_reading_rules() {
        assert_eq!(json::as_int(Some(&json!(1)), 0), 1);
        assert_eq!(json::as_int(Some(&json!("1")), 0), 1);
        assert_eq!(json::as_int(Some(&json!(1.9)), 0), 1);
        assert_eq!(json::as_int(Some(&json!(true)), 0), 1);
        assert_eq!(json::as_int(Some(&json!("x")), 7), 7);
        assert_eq!(json::as_int(None, -1), -1);
        assert_eq!(json::as_text(None), "");
        assert_eq!(json::as_text(Some(&Value::Null)), "null");
        assert_eq!(json::as_text(Some(&json!(5))), "5");
        assert_eq!(json::as_text_or(Some(&Value::Null), "d"), "d");
        assert_eq!(json::as_text_or(Some(&json!([1])), "d"), "");
        assert_eq!(json::elements(Some(&json!({"a":1,"b":2}))).len(), 2);
        assert!(json::elements(Some(&json!("x"))).is_empty());
        assert!(non_zero(&json!({"n":"1E-8"}), "n"));
        assert!(!non_zero(&json!({"n":""}), "n"));
        assert!(!non_zero(&json!({"n":"abc"}), "n"));
        assert!(!non_zero(&json!({}), "n"));
    }

    #[test]
    fn categories_and_symbols() {
        assert_eq!(check_category(Some("spot")).unwrap(), "spot");
        assert!(check_category(None).is_err());
        assert!(
            check_category(Some(" linear")).is_err(),
            "not trimmed, like Java"
        );
        assert_eq!(check_symbol(Some(" btcusdt\t")).unwrap(), "BTCUSDT");
        assert!(check_symbol(Some("BTC-USDT")).is_err());
        assert!(check_symbol(Some(&"A".repeat(31))).is_err());
        assert!(check_symbol(None).is_err());
    }

    // ---- through the router ---------------------------------------------------------------------------------

    use std::sync::Arc;

    use axum::body::Body;
    use axum::http::Request;
    use tower::ServiceExt;

    use crate::auth::{hash_password, issue_token};
    use crate::market::mock::MockMarket;
    use crate::models::{User, UserRole};

    use super::client::fake::Fake;

    async fn call(
        state: &AppState,
        method: &str,
        uri: &str,
        token: Option<&str>,
        body: Option<Value>,
    ) -> (StatusCode, Value) {
        let mut builder = Request::builder().method(method).uri(uri);
        if let Some(t) = token {
            builder = builder.header("Authorization", format!("Bearer {t}"));
        }
        let req = match body {
            Some(b) => builder
                .header("Content-Type", "application/json")
                .body(Body::from(b.to_string()))
                .unwrap(),
            None => builder.body(Body::empty()).unwrap(),
        };
        let res = crate::app(state.clone()).oneshot(req).await.unwrap();
        let status = res.status();
        let bytes = axum::body::to_bytes(res.into_body(), 1 << 20)
            .await
            .unwrap();
        let v: Value = if bytes.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&bytes).unwrap_or(Value::Null)
        };
        (status, v)
    }

    #[tokio::test]
    async fn every_endpoint_needs_a_token() {
        let state = AppState::with_market(Config::for_tests(), Arc::new(MockMarket::new()));
        for (method, uri) in [
            ("GET", "/api/exchange/testnet"),
            ("PUT", "/api/exchange/testnet"),
            ("DELETE", "/api/exchange/testnet"),
            ("GET", "/api/exchange/testnet/balance"),
            ("GET", "/api/exchange/testnet/positions"),
            ("GET", "/api/exchange/testnet/orders"),
            ("POST", "/api/exchange/testnet/orders"),
        ] {
            let (status, body) = call(&state, method, uri, None, None).await;
            assert_eq!(status, StatusCode::UNAUTHORIZED, "{method} {uri}");
            assert!(body.get("message").is_some());
        }
    }

    #[tokio::test]
    async fn connect_trade_and_disconnect_against_a_fake_exchange() {
        if std::env::var("DATABASE_URL").is_err() {
            eprintln!("skipped: DATABASE_URL not set");
            return;
        }
        crate::install_crypto_provider();
        let fake = Fake::new();
        let base = fake.start().await;

        let mut cfg = Config::for_tests();
        cfg.bybit_testnet_api_url = base.trim_end_matches('/').to_string();
        {
            use base64::Engine;
            cfg.exchange_key_secret =
                Some(base64::engine::general_purpose::STANDARD.encode([7u8; 32]));
        }
        let state = AppState::with_market(cfg.clone(), Arc::new(MockMarket::new()));
        let pool = state.db.pool().await.unwrap();

        let email = format!("testnet-{}@example.com", uuid::Uuid::new_v4().simple());
        let user = User::insert(
            pool,
            Some("Testnet Tester"),
            &email,
            &hash_password("pw-123456").unwrap(),
            UserRole::Customer,
        )
        .await
        .unwrap();
        let token = issue_token(&state.cfg, &email, "").unwrap();
        let t = Some(token.as_str());

        let (s, v) = call(&state, "GET", "/api/exchange/testnet", t, None).await;
        assert_eq!((s, v), (StatusCode::OK, json!({ "connected": false })));

        let order_body = json!({"category":"spot","symbol":"ethusdt","side":"Sell","qty":"0.0100"});
        let (s, v) = call(
            &state,
            "POST",
            "/api/exchange/testnet/orders",
            t,
            Some(order_body.clone()),
        )
        .await;
        assert_eq!(s, StatusCode::CONFLICT);
        assert_eq!(v["message"], "Connect your Bybit testnet API key first");

        // a key that can withdraw is refused and not saved
        fake.reply(
            "/v5/user/query-api",
            200,
            r#"{"retCode":0,"result":{"readOnly":0,"permissions":{"ContractTrade":["Order"],"Wallet":["Withdraw"]}}}"#,
        );
        let connect_body = json!({ "apiKey": format!(" {KEY} "), "apiSecret": SECRET });
        let (s, _) = call(
            &state,
            "PUT",
            "/api/exchange/testnet",
            t,
            Some(connect_body.clone()),
        )
        .await;
        assert_eq!(s, StatusCode::BAD_REQUEST);
        assert!(store::find_by_user(pool, user.id).await.unwrap().is_none());

        // the exchange refusing the key is a 400 with its reason
        fake.reply(
            "/v5/user/query-api",
            200,
            r#"{"retCode":10003,"retMsg":"API key is invalid."}"#,
        );
        let (s, v) = call(
            &state,
            "PUT",
            "/api/exchange/testnet",
            t,
            Some(connect_body.clone()),
        )
        .await;
        assert_eq!(s, StatusCode::BAD_REQUEST);
        assert_eq!(v["message"], "Bybit testnet: API key is invalid.");

        // a trading key is saved, the secret only encrypted
        fake.reply(
            "/v5/user/query-api",
            200,
            r#"{"retCode":0,"result":{"readOnly":0,"permissions":{"ContractTrade":["Order","Position"],"Spot":["SpotTrade"]}}}"#,
        );
        let (s, v) = call(
            &state,
            "PUT",
            "/api/exchange/testnet",
            t,
            Some(connect_body.clone()),
        )
        .await;
        assert_eq!(s, StatusCode::OK, "{v}");
        assert_eq!(v["connected"], true);
        assert_eq!(v["apiKey"], "AbCd…5678");
        assert_eq!(
            v["permissions"],
            "ContractTrade: Order, Position; Spot: SpotTrade"
        );
        assert!(v["connectedAt"].as_str().unwrap().ends_with('Z'));
        assert!(!v.to_string().contains(SECRET));
        let row = store::find_by_user(pool, user.id).await.unwrap().unwrap();
        assert_eq!(row.api_key, KEY, "trimmed");
        assert_ne!(row.secret_encrypted, SECRET);
        let c = key_cipher(&cfg).unwrap();
        assert_eq!(
            c.decrypt(&row.secret_encrypted, &cipher::context(user.id))
                .unwrap(),
            SECRET
        );

        let (s, v) = call(&state, "GET", "/api/exchange/testnet", t, None).await;
        assert_eq!(s, StatusCode::OK);
        assert_eq!(v["apiKey"], "AbCd…5678");

        // connecting again replaces the row
        let (s, _) = call(
            &state,
            "PUT",
            "/api/exchange/testnet",
            t,
            Some(connect_body),
        )
        .await;
        assert_eq!(s, StatusCode::OK);
        let count: i64 =
            sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM exchange_key WHERE user_id = $1")
                .bind(user.id)
                .fetch_one(pool)
                .await
                .unwrap();
        assert_eq!(count, 1);

        // a market order, signed with the user's own key
        fake.reply(
            "/v5/order/create",
            200,
            r#"{"retCode":0,"result":{"orderId":"o-1","orderLinkId":"mtx-x"}}"#,
        );
        let (s, v) = call(
            &state,
            "POST",
            "/api/exchange/testnet/orders",
            t,
            Some(order_body),
        )
        .await;
        assert_eq!(s, StatusCode::OK, "{v}");
        assert_eq!(v, json!({ "orderId": "o-1", "orderLinkId": "mtx-x" }));
        let sent = fake
            .seen()
            .into_iter()
            .rev()
            .find(|r| r.target == "/v5/order/create")
            .unwrap();
        assert_eq!(sent.headers["x-bapi-api-key"], KEY);
        let sent_body: Value = serde_json::from_str(&sent.body).unwrap();
        assert_eq!(sent_body["symbol"], "ETHUSDT");
        assert_eq!(sent_body["qty"], "0.01");
        assert_eq!(sent_body["marketUnit"], "baseCoin");

        // a bad order is refused before anything is sent
        let before = fake.seen().len();
        let (s, _) = call(
            &state,
            "POST",
            "/api/exchange/testnet/orders",
            t,
            Some(json!({"category":"linear","symbol":"BTCUSDT","side":"Long","qty":"1"})),
        )
        .await;
        assert_eq!(s, StatusCode::BAD_REQUEST);
        assert_eq!(fake.seen().len(), before);

        // reading the account
        fake.reply(
            "/v5/account/wallet-balance",
            200,
            r#"{"retCode":0,"result":{"list":[{"totalEquity":"10","totalWalletBalance":"10","totalAvailableBalance":"9",
                "coin":[{"coin":"USDT","walletBalance":"10","equity":"10","usdValue":"10","locked":"0"}]}]}}"#,
        );
        let (s, v) = call(&state, "GET", "/api/exchange/testnet/balance", t, None).await;
        assert_eq!(s, StatusCode::OK);
        assert_eq!(v["totalAvailableBalance"], "9");
        assert_eq!(v["coins"][0]["coin"], "USDT");
        let sent = fake
            .seen()
            .into_iter()
            .rev()
            .find(|r| r.target.starts_with("/v5/account/wallet-balance"))
            .unwrap();
        assert_eq!(
            sent.target,
            "/v5/account/wallet-balance?accountType=UNIFIED"
        );

        fake.reply(
            "/v5/position/list",
            200,
            r#"{"retCode":0,"result":{"list":[]}}"#,
        );
        let (s, v) = call(
            &state,
            "GET",
            "/api/exchange/testnet/positions?symbol=btcusdt",
            t,
            None,
        )
        .await;
        assert_eq!((s, v), (StatusCode::OK, json!([])));
        let sent = fake
            .seen()
            .into_iter()
            .rev()
            .find(|r| r.target.starts_with("/v5/position/list"))
            .unwrap();
        assert_eq!(
            sent.target,
            "/v5/position/list?category=linear&symbol=BTCUSDT"
        );
        let (s, _) = call(&state, "GET", "/api/exchange/testnet/positions", t, None).await;
        assert_eq!(s, StatusCode::OK);
        let sent = fake
            .seen()
            .into_iter()
            .rev()
            .find(|r| r.target.starts_with("/v5/position/list"))
            .unwrap();
        assert_eq!(
            sent.target,
            "/v5/position/list?category=linear&settleCoin=USDT"
        );

        fake.reply(
            "/v5/order/history",
            200,
            r#"{"retCode":0,"result":{"list":[{"orderId":"o-1"}]}}"#,
        );
        let (s, v) = call(&state, "GET", "/api/exchange/testnet/orders", t, None).await;
        assert_eq!(s, StatusCode::OK);
        assert_eq!(v[0]["orderId"], "o-1");
        assert_eq!(v[0]["symbol"], "");
        let sent = fake
            .seen()
            .into_iter()
            .rev()
            .find(|r| r.target.starts_with("/v5/order/history"))
            .unwrap();
        assert_eq!(sent.target, "/v5/order/history?category=linear&limit=20");
        let (s, _) = call(
            &state,
            "GET",
            "/api/exchange/testnet/orders?category=option",
            t,
            None,
        )
        .await;
        assert_eq!(s, StatusCode::BAD_REQUEST);

        // without EXCHANGE_KEY_SECRET the key can't be used: 503
        let mut no_secret = cfg.clone();
        no_secret.exchange_key_secret = None;
        let plain_state = AppState::with_market(no_secret, Arc::new(MockMarket::new()));
        let (s, v) = call(
            &plain_state,
            "GET",
            "/api/exchange/testnet/balance",
            t,
            None,
        )
        .await;
        assert_eq!(s, StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(
            v["message"],
            "Bybit testnet trading is not configured on this server"
        );

        // a secret written under another key can no longer be read: 409
        let mut other_key = cfg.clone();
        {
            use base64::Engine;
            other_key.exchange_key_secret =
                Some(base64::engine::general_purpose::STANDARD.encode([8u8; 32]));
        }
        let other_state = AppState::with_market(other_key, Arc::new(MockMarket::new()));
        let (s, v) = call(
            &other_state,
            "GET",
            "/api/exchange/testnet/balance",
            t,
            None,
        )
        .await;
        assert_eq!(s, StatusCode::CONFLICT);
        assert_eq!(
            v["message"],
            "The saved key can no longer be read. Connect it again."
        );

        let (s, v) = call(&state, "DELETE", "/api/exchange/testnet", t, None).await;
        assert_eq!((s, v), (StatusCode::OK, json!({ "connected": false })));
        let (_, v) = call(&state, "GET", "/api/exchange/testnet", t, None).await;
        assert_eq!(v, json!({ "connected": false }));

        sqlx::query("DELETE FROM exchange_key WHERE user_id = $1")
            .bind(user.id)
            .execute(pool)
            .await
            .unwrap();
        sqlx::query("DELETE FROM \"user\" WHERE id = $1")
            .bind(user.id)
            .execute(pool)
            .await
            .unwrap();
    }
}
