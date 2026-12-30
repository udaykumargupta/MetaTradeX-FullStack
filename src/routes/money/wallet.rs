//! Wallets: ports `WalletController` (minus the deposit, see `payment.rs`), `WalletServiceImpl`,
//! `TransactionController` and `TransactionServiceImpl`.
//!
//! Every balance change runs in one transaction that locks the wallet rows first (`FOR UPDATE`), so two requests
//! can't spend the same balance twice. The Java checks are kept: positive amounts only, no transfer to your own
//! wallet, no transfer or payment above the balance.

use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::Response;
use chrono::{NaiveDate, NaiveDateTime};
use rust_decimal::Decimal;
use serde::Deserialize;

use super::common::{
    insert_transaction, lock_user_wallet, order_status, order_type, parse_id, set_balance, tx_type,
    user_wallet, NewTransaction, WalletJson, WalletRow, WalletTransactionJson,
};
use crate::auth::CurrentUser;
use crate::error::{with_status, AppError, AppResult};
use crate::extract::JsonBody;
use crate::state::AppState;

/// `GET /api/wallet`: the caller's wallet (created with a zero balance if they have none). 202 like Java.
pub(super) async fn get_wallet(
    CurrentUser(user): CurrentUser,
    State(state): State<AppState>,
) -> AppResult<Response> {
    let pool = state.db.pool().await?;
    let mut conn = pool.acquire().await?;
    let wallet: WalletRow = user_wallet(&mut conn, user.id).await?;
    Ok(with_status(
        StatusCode::ACCEPTED,
        WalletJson::new(wallet, Some(user)),
    ))
}

/// The body of a transfer (`WalletTransaction`: only `amount` and `purpose` are read).
#[derive(Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(super) struct TransferRequest {
    /// Java `Long`: a missing or null amount is refused like zero; decimals are truncated (Jackson's default).
    #[serde(deserialize_with = "crate::format::lenient_i64")]
    pub amount: i64,
    pub purpose: Option<String>,
}

/// `PUT /api/wallet/{walletId}/transfer`: moves whole dollars from the caller's wallet to another one. 202 with
/// the sender's wallet; the sender gets a WALLET_TRANSFER transaction whose description is the purpose.
pub(super) async fn transfer(
    CurrentUser(user): CurrentUser,
    State(state): State<AppState>,
    Path(raw_wallet_id): Path<String>,
    JsonBody(req): JsonBody<TransferRequest>,
) -> AppResult<Response> {
    let receiver_id = parse_id(&raw_wallet_id, "wallet id")?;
    let mut tx = state.db.begin().await?;

    // walletService.findWalletById: the receiver must exist (checked first, like the controller).
    let receiver_exists: Option<i64> =
        sqlx::query_scalar::<_, i64>("SELECT id FROM wallet WHERE id = $1")
            .bind(receiver_id)
            .fetch_optional(&mut *tx)
            .await?;
    if receiver_exists.is_none() {
        return Err(AppError::server_error(format!(
            "Wallet not found with id: {receiver_id}"
        )));
    }

    check_transfer_amount(req.amount)?;
    let sender: WalletRow = user_wallet(&mut tx, user.id).await?;
    if sender.id == receiver_id {
        return Err(AppError::bad_request(
            "You can't transfer to your own wallet",
        ));
    }

    // Lock both wallets in id order (a fixed order, so two opposite transfers can't deadlock).
    let locked: Vec<WalletRow> = sqlx::query_as::<_, WalletRow>(
        "SELECT id, balance, user_id FROM wallet WHERE id = ANY($1) ORDER BY id FOR UPDATE",
    )
    .bind(vec![sender.id, receiver_id])
    .fetch_all(&mut *tx)
    .await?;
    let sender_row: WalletRow = match locked.iter().find(|w| w.id == sender.id) {
        Some(w) => w.clone(),
        None => {
            return Err(AppError::internal(
                "sender wallet vanished during a transfer",
            ))
        }
    };
    let receiver_row: WalletRow = match locked.iter().find(|w| w.id == receiver_id) {
        Some(w) => w.clone(),
        None => {
            return Err(AppError::server_error(format!(
                "Wallet not found with id: {receiver_id}"
            )))
        }
    };

    let amount = Decimal::from(req.amount);
    let (sender_balance, receiver_balance) = transfer_balances(
        sender_row.balance_or_zero(),
        receiver_row.balance_or_zero(),
        amount,
    )?;
    let saved_sender: WalletRow = set_balance(&mut tx, sender_row.id, sender_balance).await?;
    set_balance(&mut tx, receiver_row.id, receiver_balance).await?;

    insert_transaction(
        &mut tx,
        NewTransaction {
            wallet_id: saved_sender.id,
            kind: tx_type::WALLET_TRANSFER,
            reference_id: Some(receiver_id),
            description: req.purpose.as_deref(),
            amount: Some(req.amount),
            transfer_id: None,
        },
    )
    .await?;
    tx.commit().await?;

    Ok(with_status(
        StatusCode::ACCEPTED,
        WalletJson::new(saved_sender, Some(user)),
    ))
}

/// The transfer amount must be above zero (`WalletServiceImpl.walletToWalletTransfer`).
fn check_transfer_amount(amount: i64) -> AppResult<()> {
    if amount <= 0 {
        return Err(AppError::bad_request("The amount must be more than zero"));
    }
    Ok(())
}

/// The sender's and receiver's balances after a transfer; refused when the sender can't cover it.
fn transfer_balances(
    sender: Decimal,
    receiver: Decimal,
    amount: Decimal,
) -> AppResult<(Decimal, Decimal)> {
    if sender < amount {
        return Err(AppError::server_error(
            "Insufficient balance for this transfer.",
        ));
    }
    Ok((sender - amount, receiver + amount))
}

/// The order columns `pay_order` reads.
#[derive(Debug, sqlx::FromRow)]
struct OrderToPay {
    user_id: Option<i64>,
    order_type: i16,
    price: Decimal,
    status: i16,
}

/// `PUT /api/wallet/order/{orderId}/pay` (`WalletServiceImpl.payOrderPayment`): a BUY takes the order's price
/// from the wallet (refused above the balance), a SELL adds it. 202 with the wallet.
///
/// Safety beyond the Java code: Java let anyone pay any order any number of times (paying a SELL order again
/// added its price again). Here the order must be the caller's and still PENDING, and paying it marks it
/// SUCCESS. Orders placed through `/api/orders/pay` are paid as they are placed, so they can't be paid twice.
pub(super) async fn pay_order(
    CurrentUser(user): CurrentUser,
    State(state): State<AppState>,
    Path(raw_order_id): Path<String>,
) -> AppResult<Response> {
    let order_id = parse_id(&raw_order_id, "order id")?;
    let mut tx = state.db.begin().await?;
    let wallet: WalletRow = lock_user_wallet(&mut tx, user.id).await?;

    let order: Option<OrderToPay> = sqlx::query_as::<_, OrderToPay>(
        "SELECT user_id, order_type, price, status FROM orders WHERE id = $1 FOR UPDATE",
    )
    .bind(order_id)
    .fetch_optional(&mut *tx)
    .await?;
    let order: OrderToPay = match order {
        Some(o) => o,
        None => return Err(AppError::server_error("order not found")),
    };
    if order.user_id != Some(user.id) {
        return Err(AppError::server_error("you dont have access"));
    }
    if order.status != order_status::PENDING {
        return Err(AppError::conflict("This order was already paid"));
    }

    let new_balance =
        balance_after_payment(wallet.balance_or_zero(), order.order_type, order.price)?;
    let saved: WalletRow = set_balance(&mut tx, wallet.id, new_balance).await?;
    sqlx::query("UPDATE orders SET status = $1 WHERE id = $2")
        .bind(order_status::SUCCESS)
        .bind(order_id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;

    Ok(with_status(
        StatusCode::ACCEPTED,
        WalletJson::new(saved, Some(user)),
    ))
}

/// The balance after paying an order: a BUY subtracts its price (refused above the balance), a SELL adds it.
fn balance_after_payment(balance: Decimal, kind: i16, price: Decimal) -> AppResult<Decimal> {
    if kind == order_type::BUY {
        if balance < price {
            return Err(AppError::server_error(
                "Insufficient funds for this transaction.",
            ));
        }
        Ok(balance - price)
    } else {
        Ok(balance + price)
    }
}

/// A `wallet_transaction` row.
#[derive(Debug, sqlx::FromRow)]
struct TransactionRow {
    id: i64,
    amount: Option<i64>,
    date: Option<NaiveDate>,
    description: Option<String>,
    purpose: Option<String>,
    reference_id: Option<i64>,
    timestamp: Option<NaiveDateTime>,
    transfer_id: Option<String>,
    #[sqlx(rename = "type")]
    kind: Option<i16>,
}

/// `GET /api/transactions`: the caller's wallet transactions, each with its wallet. 202 like Java.
pub(super) async fn transactions(
    CurrentUser(user): CurrentUser,
    State(state): State<AppState>,
) -> AppResult<Response> {
    let pool = state.db.pool().await?;
    let mut conn = pool.acquire().await?;
    let wallet: WalletRow = user_wallet(&mut conn, user.id).await?;
    let rows: Vec<TransactionRow> = sqlx::query_as::<_, TransactionRow>(
        "SELECT id, amount, date, description, purpose, reference_id, \"timestamp\", transfer_id, type \
         FROM wallet_transaction WHERE wallet_id = $1 ORDER BY id",
    )
    .bind(wallet.id)
    .fetch_all(&mut *conn)
    .await?;

    let wallet_json = WalletJson::new(wallet, Some(user));
    let list: Vec<WalletTransactionJson> = rows
        .into_iter()
        .map(|r| WalletTransactionJson {
            id: r.id,
            wallet: Some(wallet_json.clone()),
            kind: r.kind.and_then(tx_type::name),
            date: r.date,
            transfer_id: r.transfer_id,
            purpose: r.purpose,
            amount: r.amount,
            timestamp: r.timestamp,
            reference_id: r.reference_id,
            description: r.description,
        })
        .collect();
    Ok(with_status(StatusCode::ACCEPTED, list))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::str::FromStr;

    fn d(s: &str) -> Decimal {
        Decimal::from_str(s).unwrap()
    }

    #[test]
    fn transfers_need_a_positive_amount() {
        assert!(check_transfer_amount(1).is_ok());
        let e = check_transfer_amount(0).unwrap_err();
        assert_eq!(e.status_code(), StatusCode::BAD_REQUEST);
        assert_eq!(e.message(), "The amount must be more than zero");
        assert!(check_transfer_amount(-5).is_err());
    }

    #[test]
    fn transfers_never_overdraw() {
        let (s, r) = transfer_balances(d("100.00"), d("5.00"), d("100")).unwrap();
        assert_eq!(s, d("0"));
        assert_eq!(r, d("105"));
        let e = transfer_balances(d("99.99"), d("0"), d("100")).unwrap_err();
        assert_eq!(e.message(), "Insufficient balance for this transfer.");
    }

    #[test]
    fn paying_an_order() {
        assert_eq!(
            balance_after_payment(d("100"), order_type::BUY, d("40.50")).unwrap(),
            d("59.50")
        );
        assert!(balance_after_payment(d("40.49"), order_type::BUY, d("40.50")).is_err());
        assert_eq!(
            balance_after_payment(d("1"), order_type::SELL, d("2.25")).unwrap(),
            d("3.25")
        );
    }

    #[test]
    fn transfer_body_reads_like_jackson() {
        let r: TransferRequest =
            serde_json::from_str(r#"{"amount":12.9,"purpose":"rent"}"#).unwrap();
        assert_eq!(r.amount, 12);
        assert_eq!(r.purpose.as_deref(), Some("rent"));
        let r: TransferRequest = serde_json::from_str(r#"{"amount":null}"#).unwrap();
        assert_eq!(r.amount, 0);
        let r: TransferRequest = serde_json::from_str(r#"{"amount":"7","extra":1}"#).unwrap();
        assert_eq!(r.amount, 7);
    }
}
