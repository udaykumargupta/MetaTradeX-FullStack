//! Shared pieces of the money module: the Hibernate enum ordinals, row types, JSON shapes (as Jackson wrote the
//! entities), batch loaders for the nested `user` / `coin` objects, wallet locking and the wallet-transaction
//! insert, and small parsers.
//!
//! JSON: every entity is written with its Java field names in declaration order, nested `@ManyToOne` /
//! `@OneToOne` objects in full (a `User` never includes its password), `BigDecimal` as a JSON number, enums by
//! name, `LocalDateTime` as ISO text, and nulls written out.

use std::collections::HashMap;
use std::str::FromStr;

use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use chrono::{NaiveDate, NaiveDateTime};
use rust_decimal::prelude::FromPrimitive;
use rust_decimal::{Decimal, RoundingStrategy};
use serde::Serialize;
use sqlx::postgres::PgConnection;

use crate::error::{AppError, AppResult};
use crate::models::{Coin, User};

// ---------------------------------------------------------------------------------------------------------------
// Enums, stored as ordinals (Hibernate's default). Keep the Java declaration order.
// ---------------------------------------------------------------------------------------------------------------

/// `OrderType`: BUY, SELL.
pub(crate) mod order_type {
    pub const BUY: i16 = 0;
    pub const SELL: i16 = 1;

    pub fn name(v: i16) -> Option<&'static str> {
        match v {
            0 => Some("BUY"),
            1 => Some("SELL"),
            _ => None,
        }
    }
}

/// `OrderStatus`: PENDING, FIELD, CANCELLED, PARTIALLY_FILLED, ERROR, SUCCESS.
pub(crate) mod order_status {
    pub const PENDING: i16 = 0;
    pub const SUCCESS: i16 = 5;

    pub fn name(v: i16) -> Option<&'static str> {
        match v {
            0 => Some("PENDING"),
            1 => Some("FIELD"),
            2 => Some("CANCELLED"),
            3 => Some("PARTIALLY_FILLED"),
            4 => Some("ERROR"),
            5 => Some("SUCCESS"),
            _ => None,
        }
    }
}

/// `WalletTransactionType`: WITHDRAWAL, WALLET_TRANSFER, ADD_MONEY, BUY_ASSET, SELL_ASSET.
pub(crate) mod tx_type {
    pub const WITHDRAWAL: i16 = 0;
    pub const WALLET_TRANSFER: i16 = 1;
    pub const ADD_MONEY: i16 = 2;

    pub fn name(v: i16) -> Option<&'static str> {
        match v {
            0 => Some("WITHDRAWAL"),
            1 => Some("WALLET_TRANSFER"),
            2 => Some("ADD_MONEY"),
            3 => Some("BUY_ASSET"),
            4 => Some("SELL_ASSET"),
            _ => None,
        }
    }
}

/// `WithdrawalStatus`: PENDING, SUCCESS, DECLINE.
pub(crate) mod withdrawal_status {
    pub const PENDING: i16 = 0;
    pub const SUCCESS: i16 = 1;
    pub const DECLINE: i16 = 2;

    pub fn name(v: i16) -> Option<&'static str> {
        match v {
            0 => Some("PENDING"),
            1 => Some("SUCCESS"),
            2 => Some("DECLINE"),
            _ => None,
        }
    }
}

/// `PaymentMethod`: RAZORPAY, STRIP (sic: the Java enum constant).
pub(crate) mod payment_method {
    pub const RAZORPAY: i16 = 0;
    pub const STRIP: i16 = 1;

    /// The `{paymentMethod}` path value. Spring accepted the exact constant names (`RAZORPAY`, `STRIP`); the
    /// frontend sends `STRIPE`, which Spring refused, so that spelling is accepted too.
    pub fn parse(s: &str) -> Option<i16> {
        match s.trim().to_ascii_uppercase().as_str() {
            "RAZORPAY" => Some(RAZORPAY),
            "STRIP" | "STRIPE" => Some(STRIP),
            _ => None,
        }
    }
}

/// `PaymentOrderStatus`: PENDING, SUCCESS, FAILED.
pub(crate) mod payment_status {
    pub const PENDING: i16 = 0;
    pub const SUCCESS: i16 = 1;
    pub const FAILED: i16 = 2;
}

// ---------------------------------------------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------------------------------------------

/// A `wallet` row.
#[derive(Clone, Debug, PartialEq, sqlx::FromRow)]
pub(crate) struct WalletRow {
    pub id: i64,
    pub balance: Option<Decimal>,
    pub user_id: Option<i64>,
}

impl WalletRow {
    /// The balance, a null one read as zero (`WalletServiceImpl.addBalance`).
    pub fn balance_or_zero(&self) -> Decimal {
        self.balance.unwrap_or(Decimal::ZERO)
    }
}

// ---------------------------------------------------------------------------------------------------------------
// JSON
// ---------------------------------------------------------------------------------------------------------------

/// `com.Uday.model.Wallet`: `{ "id", "user", "balance" }`.
#[derive(Clone, Debug, Serialize)]
pub(crate) struct WalletJson {
    pub id: i64,
    pub user: Option<User>,
    #[serde(with = "crate::format::decimal_number_opt")]
    pub balance: Option<Decimal>,
}

impl WalletJson {
    pub fn new(row: WalletRow, user: Option<User>) -> WalletJson {
        WalletJson {
            id: row.id,
            user,
            balance: row.balance,
        }
    }
}

/// `com.Uday.model.WalletTransaction`.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WalletTransactionJson {
    pub id: i64,
    pub wallet: Option<WalletJson>,
    #[serde(rename = "type")]
    pub kind: Option<&'static str>,
    pub date: Option<NaiveDate>,
    pub transfer_id: Option<String>,
    pub purpose: Option<String>,
    pub amount: Option<i64>,
    pub timestamp: Option<NaiveDateTime>,
    pub reference_id: Option<i64>,
    pub description: Option<String>,
}

// ---------------------------------------------------------------------------------------------------------------
// Responses and parsing
// ---------------------------------------------------------------------------------------------------------------

/// A response with no body: what Spring sent for `ResponseEntity` with a null body.
pub(crate) fn empty(status: StatusCode) -> Response {
    status.into_response()
}

/// A numeric path variable (`@PathVariable Long`): 400 when it is not a whole number.
pub(crate) fn parse_id(raw: &str, name: &str) -> AppResult<i64> {
    match raw.trim().parse::<i64>() {
        Ok(v) => Ok(v),
        Err(_) => Err(AppError::bad_request(format!(
            "The {name} in the address must be a whole number"
        ))),
    }
}

/// A boolean path variable the way Spring converted it: true/on/yes/1 and false/off/no/0, any case.
pub(crate) fn parse_bool(raw: &str) -> Option<bool> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "true" | "on" | "yes" | "1" => Some(true),
        "false" | "off" | "no" | "0" => Some(false),
        _ => None,
    }
}

/// An `f64` as a `Decimal` the way `BigDecimal.valueOf(double)` reads it (the shortest decimal that round-trips),
/// or `None` when it is not finite or too large for a `Decimal`.
pub(crate) fn dec_from_f64(v: f64) -> Option<Decimal> {
    if !v.is_finite() {
        return None;
    }
    // Rust's `Display` for f64 is the shortest round-trip form and never uses exponent notation.
    let text = format!("{v}");
    match Decimal::from_str(&text) {
        Ok(d) => Some(d),
        Err(_) => Decimal::from_f64(v),
    }
}

/// Rounds money to cents, up (what a buyer pays: never less than the value).
pub(crate) fn cents_up(d: Decimal) -> Decimal {
    let mut r = d.round_dp_with_strategy(2, RoundingStrategy::ToPositiveInfinity);
    r.rescale(2);
    r
}

/// Rounds money to cents, down (what a seller receives: never more than the value).
pub(crate) fn cents_down(d: Decimal) -> Decimal {
    let mut r = d.round_dp_with_strategy(2, RoundingStrategy::ToNegativeInfinity);
    r.rescale(2);
    r
}

/// The value of `quantity` units at `unit_price`, or `None` when either can't be represented.
pub(crate) fn notional(unit_price: f64, quantity: f64) -> Option<Decimal> {
    let p = dec_from_f64(unit_price)?;
    let q = dec_from_f64(quantity)?;
    p.checked_mul(q)
}

/// A price an order may fill at: finite and above zero.
pub(crate) fn usable_price(p: f64) -> bool {
    p.is_finite() && p > 0.0
}

// ---------------------------------------------------------------------------------------------------------------
// Loaders for nested objects
// ---------------------------------------------------------------------------------------------------------------

/// The users with these ids (for the nested `user` objects), by id.
pub(crate) async fn load_users(
    conn: &mut PgConnection,
    ids: &[i64],
) -> AppResult<HashMap<i64, User>> {
    let mut wanted: Vec<i64> = ids.to_vec();
    wanted.sort_unstable();
    wanted.dedup();
    let mut out: HashMap<i64, User> = HashMap::new();
    if wanted.is_empty() {
        return Ok(out);
    }
    let rows: Vec<User> = sqlx::query_as::<_, User>(
        "SELECT id, email, full_name, password, role, is_enabled, send_to \
         FROM \"user\" WHERE id = ANY($1)",
    )
    .bind(wanted)
    .fetch_all(&mut *conn)
    .await?;
    for u in rows {
        out.insert(u.id, u);
    }
    Ok(out)
}

/// The coins with these ids (for the nested `coin` objects), by id.
pub(crate) async fn load_coins(
    conn: &mut PgConnection,
    ids: &[String],
) -> AppResult<HashMap<String, Coin>> {
    let mut wanted: Vec<String> = ids.to_vec();
    wanted.sort();
    wanted.dedup();
    let mut out: HashMap<String, Coin> = HashMap::new();
    if wanted.is_empty() {
        return Ok(out);
    }
    let rows: Vec<Coin> = sqlx::query_as::<_, Coin>(
        "SELECT id, symbol, name, image, current_price, market_cap, market_cap_rank, \
         fully_diluted_valuation, total_volume, high24h, low24h, price_change24h, \
         price_change_percentage24h, market_cap_change24h, market_cap_change_percentage24h, \
         circulating_supply, total_supply, max_supply, ath, ath_change_percentage, ath_date, \
         atl, atl_change_percentage, atl_date, roi, last_updated \
         FROM coin WHERE id = ANY($1)",
    )
    .bind(wanted)
    .fetch_all(&mut *conn)
    .await?;
    for c in rows {
        out.insert(c.id.clone(), c);
    }
    Ok(out)
}

/// `CoinService.findById`: the stored coin, or 500 "coin not found" like the Java service.
pub(crate) async fn find_coin(conn: &mut PgConnection, coin_id: &str) -> AppResult<Coin> {
    match Coin::find_by_id(&mut *conn, coin_id).await? {
        Some(c) => Ok(c),
        None => Err(AppError::server_error("coin not found")),
    }
}

// ---------------------------------------------------------------------------------------------------------------
// Wallets
// ---------------------------------------------------------------------------------------------------------------

/// Creates the user's wallet (balance 0) unless it exists (`WalletServiceImpl.getUserWallet`). Safe against a
/// concurrent create (the `user_id` column is unique) and takes a sequence value only when it inserts.
async fn create_wallet_if_missing(conn: &mut PgConnection, user_id: i64) -> AppResult<()> {
    sqlx::query(
        "INSERT INTO wallet (id, balance, user_id) \
         SELECT nextval('wallet_seq'), 0, $1 \
         WHERE NOT EXISTS (SELECT 1 FROM wallet WHERE user_id = $1) \
         ON CONFLICT (user_id) DO NOTHING",
    )
    .bind(user_id)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

/// The user's wallet, created with a zero balance when they have none (`getUserWallet`).
pub(crate) async fn user_wallet(conn: &mut PgConnection, user_id: i64) -> AppResult<WalletRow> {
    create_wallet_if_missing(conn, user_id).await?;
    let row: WalletRow = sqlx::query_as::<_, WalletRow>(
        "SELECT id, balance, user_id FROM wallet WHERE user_id = $1",
    )
    .bind(user_id)
    .fetch_one(&mut *conn)
    .await?;
    Ok(row)
}

/// The user's wallet, created when missing, locked (`FOR UPDATE`) until the transaction ends. Every balance
/// change locks the wallet first, so concurrent requests can't spend the same money twice.
pub(crate) async fn lock_user_wallet(
    conn: &mut PgConnection,
    user_id: i64,
) -> AppResult<WalletRow> {
    create_wallet_if_missing(conn, user_id).await?;
    let row: WalletRow = sqlx::query_as::<_, WalletRow>(
        "SELECT id, balance, user_id FROM wallet WHERE user_id = $1 FOR UPDATE",
    )
    .bind(user_id)
    .fetch_one(&mut *conn)
    .await?;
    Ok(row)
}

/// Writes a wallet's new balance and returns the stored row.
pub(crate) async fn set_balance(
    conn: &mut PgConnection,
    wallet_id: i64,
    balance: Decimal,
) -> AppResult<WalletRow> {
    let row: WalletRow = sqlx::query_as::<_, WalletRow>(
        "UPDATE wallet SET balance = $1 WHERE id = $2 RETURNING id, balance, user_id",
    )
    .bind(balance)
    .bind(wallet_id)
    .fetch_one(&mut *conn)
    .await?;
    Ok(row)
}

/// A new wallet transaction (`TransactionServiceImpl.createTransaction`): timestamp now, no date or purpose.
pub(crate) struct NewTransaction<'a> {
    pub wallet_id: i64,
    pub kind: i16,
    pub reference_id: Option<i64>,
    pub description: Option<&'a str>,
    pub amount: Option<i64>,
    /// Not set by the Java code; the Rust deposit records the provider's payment id here.
    pub transfer_id: Option<&'a str>,
}

/// "Now" for the money tables' `timestamp` / `date` columns (timestamp without time zone), in the server's local
/// time like Java's `LocalDateTime.now()`. A Vercel function runs in UTC, so a database shared with a local
/// server should run that server with `TZ=UTC`, or the two will mix time zones (and Wallet.jsx sorts the history
/// by this text).
pub(crate) fn now_local() -> NaiveDateTime {
    chrono::Local::now().naive_local()
}

/// Inserts a wallet transaction.
pub(crate) async fn insert_transaction(
    conn: &mut PgConnection,
    t: NewTransaction<'_>,
) -> AppResult<()> {
    let now: NaiveDateTime = now_local();
    sqlx::query(
        "INSERT INTO wallet_transaction \
         (id, amount, date, description, purpose, reference_id, \"timestamp\", transfer_id, type, wallet_id) \
         VALUES (nextval('wallet_transaction_seq'), $1, NULL, $2, NULL, $3, $4, $5, $6, $7)",
    )
    .bind(t.amount)
    .bind(t.description)
    .bind(t.reference_id)
    .bind(now)
    .bind(t.transfer_id)
    .bind(t.kind)
    .bind(t.wallet_id)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::str::FromStr;

    fn d(s: &str) -> Decimal {
        Decimal::from_str(s).unwrap()
    }

    #[test]
    fn enum_names_follow_the_java_order() {
        assert_eq!(order_type::name(order_type::BUY), Some("BUY"));
        assert_eq!(order_type::name(order_type::SELL), Some("SELL"));
        assert_eq!(order_status::name(order_status::SUCCESS), Some("SUCCESS"));
        assert_eq!(order_status::name(order_status::PENDING), Some("PENDING"));
        assert_eq!(order_status::name(9), None);
        assert_eq!(tx_type::name(tx_type::ADD_MONEY), Some("ADD_MONEY"));
        assert_eq!(tx_type::name(4), Some("SELL_ASSET"));
        assert_eq!(
            withdrawal_status::name(withdrawal_status::DECLINE),
            Some("DECLINE")
        );
    }

    #[test]
    fn payment_methods_accept_both_stripe_spellings() {
        assert_eq!(
            payment_method::parse("RAZORPAY"),
            Some(payment_method::RAZORPAY)
        );
        assert_eq!(payment_method::parse("STRIP"), Some(payment_method::STRIP));
        assert_eq!(payment_method::parse("STRIPE"), Some(payment_method::STRIP));
        assert_eq!(payment_method::parse("paypal"), None);
    }

    #[test]
    fn path_values() {
        assert_eq!(parse_id("42", "id").unwrap(), 42);
        assert_eq!(
            parse_id("4x", "id").unwrap_err().status_code(),
            StatusCode::BAD_REQUEST
        );
        assert_eq!(parse_bool("true"), Some(true));
        assert_eq!(parse_bool("FALSE"), Some(false));
        assert_eq!(parse_bool("1"), Some(true));
        assert_eq!(parse_bool("maybe"), None);
    }

    #[test]
    fn doubles_read_like_big_decimal_value_of() {
        assert_eq!(dec_from_f64(0.1), Some(d("0.1")));
        assert_eq!(dec_from_f64(60000.1), Some(d("60000.1")));
        assert_eq!(dec_from_f64(1e-7), Some(d("0.0000001")));
        assert_eq!(dec_from_f64(f64::NAN), None);
        assert_eq!(dec_from_f64(f64::INFINITY), None);
        assert_eq!(dec_from_f64(1e300), None);
    }

    #[test]
    fn money_rounds_against_the_customer_never_for_them() {
        assert_eq!(cents_up(d("0.0001")), d("0.01"));
        assert_eq!(cents_up(d("12.341")), d("12.35"));
        assert_eq!(cents_up(d("12.34")), d("12.34"));
        assert_eq!(cents_down(d("0.0099")), d("0.00"));
        assert_eq!(cents_down(d("12.349")), d("12.34"));
        assert_eq!(cents_up(d("5")).to_string(), "5.00");
    }

    #[test]
    fn notional_is_exact() {
        assert_eq!(notional(60000.1, 0.001), Some(d("60.0001")));
        assert_eq!(notional(0.1, 3.0), Some(d("0.3")));
        assert_eq!(notional(1e20, 1e20), None);
        assert!(usable_price(1.0));
        assert!(!usable_price(0.0));
        assert!(!usable_price(-1.0));
        assert!(!usable_price(f64::NAN));
    }

    #[test]
    fn wallet_json_matches_jackson() {
        let w = WalletJson::new(
            WalletRow {
                id: 7,
                balance: Some(d("100.50")),
                user_id: Some(1),
            },
            None,
        );
        let v = serde_json::to_value(&w).unwrap();
        assert_eq!(
            v,
            serde_json::json!({ "id": 7, "user": null, "balance": 100.5 })
        );
    }

    #[test]
    fn wallet_transaction_json_matches_jackson() {
        let t = WalletTransactionJson {
            id: 3,
            wallet: None,
            kind: tx_type::name(tx_type::WITHDRAWAL),
            date: None,
            transfer_id: None,
            purpose: None,
            amount: Some(10),
            timestamp: None,
            reference_id: None,
            description: Some("bank account withdrawal".to_string()),
        };
        let v = serde_json::to_value(&t).unwrap();
        assert_eq!(
            v,
            serde_json::json!({
                "id": 3, "wallet": null, "type": "WITHDRAWAL", "date": null, "transferId": null,
                "purpose": null, "amount": 10, "timestamp": null, "referenceId": null,
                "description": "bank account withdrawal"
            })
        );
    }

    #[test]
    fn a_null_body_is_empty() {
        let res = empty(StatusCode::CREATED);
        assert_eq!(res.status(), StatusCode::CREATED);
    }
}
