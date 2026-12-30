//! Paper orders: ports `OrderController`, `OrderServiceImpl` and the use of `MarketPriceServiceImpl`.
//!
//! A market order fills at once at the live best ask (buy) or best bid (sell) of the coin's USDT market
//! (`MarketData::fill_price`), or at the coin's stored CoinGecko price when there is no live one. A buy takes
//! the cost from the wallet (refused above the balance) and adds to the holding; a sell needs enough of the
//! holding, adds the proceeds to the wallet, and drops the holding once what is left is worth $1 or less.
//!
//! Each order runs in one transaction that locks the caller's wallet first, then the holding, so concurrent
//! orders can't spend the same balance or sell the same coins twice.
//!
//! Safety beyond the Java code:
//! * A coin without a usable price (zero, from a coin row never refreshed, and no live quote) is refused (503)
//!   instead of trading at $0.
//! * The wallet column keeps cents. Java took the unrounded cost from the balance and the database rounded the
//!   result, so tiny buys could cost nothing. Here a buy costs the value rounded UP to the cent and a sell pays
//!   it rounded DOWN; the order's `price` is that amount.
//! * Buying or selling stores the live price on the coin row only when there was a live price, as the Java code
//!   did implicitly (it changed the managed coin entity inside the order transaction).

use axum::extract::{Path, State};
use axum::response::Response;
use chrono::NaiveDateTime;
use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};
use sqlx::postgres::PgConnection;

use super::assets;
use super::common::{
    cents_down, cents_up, find_coin, load_coins, lock_user_wallet, notional, now_local,
    order_status, order_type, parse_id, set_balance, usable_price, WalletRow,
};
use crate::auth::CurrentUser;
use crate::error::{ok, AppError, AppResult};
use crate::models::{Coin, User};
use crate::state::AppState;

/// An `orders` row.
#[derive(Clone, Debug, PartialEq, sqlx::FromRow)]
pub(crate) struct OrderRow {
    pub id: i64,
    pub order_type: i16,
    pub price: Decimal,
    pub status: i16,
    pub timestamp: Option<NaiveDateTime>,
    pub user_id: Option<i64>,
}

/// An `order_item` row.
#[derive(Clone, Debug, PartialEq, sqlx::FromRow)]
pub(crate) struct OrderItemRow {
    pub id: i64,
    pub buy_price: f64,
    pub quantity: f64,
    pub sell_price: f64,
    pub coin_id: Option<String>,
    pub order_id: Option<i64>,
}

/// `com.Uday.model.Order`.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OrderJson {
    pub id: i64,
    pub user: Option<User>,
    pub order_type: Option<&'static str>,
    #[serde(with = "crate::format::decimal_number")]
    pub price: Decimal,
    pub timestamp: Option<NaiveDateTime>,
    pub status: Option<&'static str>,
    pub order_item: Option<OrderItemJson>,
}

/// `com.Uday.model.OrderItem` (its `order` is `@JsonIgnore`).
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OrderItemJson {
    pub id: i64,
    pub quantity: f64,
    pub coin: Option<Coin>,
    pub buy_price: f64,
    pub sell_price: f64,
}

impl OrderJson {
    fn new(row: OrderRow, user: Option<User>, item: Option<OrderItemJson>) -> OrderJson {
        OrderJson {
            id: row.id,
            user,
            order_type: order_type::name(row.order_type),
            price: row.price,
            timestamp: row.timestamp,
            status: order_status::name(row.status),
            order_item: item,
        }
    }
}

impl OrderItemJson {
    fn new(row: OrderItemRow, coin: Option<Coin>) -> OrderItemJson {
        OrderItemJson {
            id: row.id,
            quantity: row.quantity,
            coin,
            buy_price: row.buy_price,
            sell_price: row.sell_price,
        }
    }
}

/// `OrderType` in a request body: "BUY" or "SELL" (anything else is unreadable JSON, a 400, like Jackson).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
pub(super) enum Side {
    #[serde(rename = "BUY")]
    Buy,
    #[serde(rename = "SELL")]
    Sell,
}

/// `CreateOrderRequest`: `{ "coinId", "quantity", "orderType" }`.
#[derive(Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(super) struct CreateOrderRequest {
    pub coin_id: Option<String>,
    #[serde(deserialize_with = "crate::format::lenient_f64")]
    pub quantity: f64,
    pub order_type: Option<Side>,
}

/// `POST /api/orders/pay`: places a paper market order and answers 200 with the order.
pub(super) async fn place_order(
    CurrentUser(user): CurrentUser,
    State(state): State<AppState>,
    crate::extract::JsonBody(req): crate::extract::JsonBody<CreateOrderRequest>,
) -> AppResult<Response> {
    let coin_id: String = req.coin_id.clone().unwrap_or_default();
    let mut coin: Coin = {
        let pool = state.db.pool().await?;
        let mut conn = pool.acquire().await?;
        find_coin(&mut conn, &coin_id).await?
    };

    // MarketPriceService.fillPrice (no database connection is held while the exchange answers).
    let mut live = false;
    if let Some(side) = req.order_type {
        let symbol: String = coin.symbol.clone().unwrap_or_default();
        if !symbol.trim().is_empty() {
            if let Some(price) = state.market.fill_price(&symbol, side == Side::Buy).await {
                coin.current_price = price;
                live = true;
            }
        }
    }

    let side: Side = match req.order_type {
        Some(s) => s,
        None => return Err(AppError::server_error("Invalid order type")),
    };
    check_order(req.quantity, coin.current_price)?;

    let order = match side {
        Side::Buy => buy(&state, user, coin, req.quantity, live).await?,
        Side::Sell => sell(&state, user, coin, req.quantity, live).await?,
    };
    Ok(ok(order))
}

/// The quantity must be above zero (Java: "quantity should be >0", a 500) and the coin must have a usable price.
fn check_order(quantity: f64, unit_price: f64) -> AppResult<()> {
    if !quantity.is_finite() || quantity <= 0.0 {
        return Err(AppError::server_error("quantity should be >0"));
    }
    if !usable_price(unit_price) {
        return Err(AppError::unavailable(
            "No live price for this coin right now. Try again in a moment.",
        ));
    }
    Ok(())
}

/// What a buy of `quantity` at `unit_price` costs: the value rounded up to the cent.
fn buy_cost(unit_price: f64, quantity: f64) -> AppResult<Decimal> {
    match notional(unit_price, quantity) {
        Some(v) => Ok(cents_up(v)),
        None => Err(AppError::bad_request("The quantity is too large")),
    }
}

/// What a sell of `quantity` at `unit_price` pays: the value rounded down to the cent.
fn sell_proceeds(unit_price: f64, quantity: f64) -> AppResult<Decimal> {
    match notional(unit_price, quantity) {
        Some(v) => Ok(cents_down(v)),
        None => Err(AppError::bad_request("The quantity is too large")),
    }
}

/// True when what is left of a holding after a sell is worth $1 or less (it is then removed).
fn is_dust(remaining_quantity: f64, unit_price: f64) -> bool {
    remaining_quantity * unit_price <= 1.0
}

async fn insert_order(
    conn: &mut PgConnection,
    kind: i16,
    price: Decimal,
    user_id: i64,
) -> AppResult<OrderRow> {
    let now: NaiveDateTime = now_local();
    let row: OrderRow = sqlx::query_as::<_, OrderRow>(
        "INSERT INTO orders (id, order_type, price, status, \"timestamp\", user_id) \
         VALUES (nextval('orders_seq'), $1, $2, $3, $4, $5) \
         RETURNING id, order_type, price, status, \"timestamp\", user_id",
    )
    .bind(kind)
    .bind(price)
    .bind(order_status::SUCCESS)
    .bind(now)
    .bind(user_id)
    .fetch_one(&mut *conn)
    .await?;
    Ok(row)
}

async fn insert_item(
    conn: &mut PgConnection,
    buy_price: f64,
    quantity: f64,
    sell_price: f64,
    coin_id: &str,
    order_id: i64,
) -> AppResult<OrderItemRow> {
    let row: OrderItemRow = sqlx::query_as::<_, OrderItemRow>(
        "INSERT INTO order_item (id, buy_price, quantity, sell_price, coin_id, order_id) \
         VALUES (nextval('order_item_seq'), $1, $2, $3, $4, $5) \
         RETURNING id, buy_price, quantity, sell_price, coin_id, order_id",
    )
    .bind(buy_price)
    .bind(quantity)
    .bind(sell_price)
    .bind(coin_id)
    .bind(order_id)
    .fetch_one(&mut *conn)
    .await?;
    Ok(row)
}

/// Stores the live price on the coin row (what Hibernate flushed for the Java order transaction).
async fn store_live_price(conn: &mut PgConnection, coin: &Coin) -> AppResult<()> {
    sqlx::query("UPDATE coin SET current_price = $1 WHERE id = $2")
        .bind(coin.current_price)
        .bind(&coin.id)
        .execute(&mut *conn)
        .await?;
    Ok(())
}

/// `OrderServiceImpl.buyAsset`.
async fn buy(
    state: &AppState,
    user: User,
    coin: Coin,
    quantity: f64,
    live: bool,
) -> AppResult<OrderJson> {
    let unit_price = coin.current_price;
    let cost = buy_cost(unit_price, quantity)?;

    let mut tx = state.db.begin().await?;
    let wallet: WalletRow = lock_user_wallet(&mut tx, user.id).await?;
    let balance = wallet.balance_or_zero();
    if balance < cost {
        return Err(AppError::server_error(
            "Insufficient funds for this transaction.",
        ));
    }

    let order = insert_order(&mut tx, order_type::BUY, cost, user.id).await?;
    let item = insert_item(&mut tx, unit_price, quantity, 0.0, &coin.id, order.id).await?;
    set_balance(&mut tx, wallet.id, balance - cost).await?;

    match assets::find_for_update(&mut tx, user.id, &coin.id).await? {
        Some(held) => {
            assets::set_quantity(&mut tx, held.id, held.quantity + quantity).await?;
        }
        None => {
            assets::insert(&mut tx, user.id, &coin.id, quantity, unit_price).await?;
        }
    }
    if live {
        store_live_price(&mut tx, &coin).await?;
    }
    tx.commit().await?;

    let item_json = OrderItemJson::new(item, Some(coin));
    Ok(OrderJson::new(order, Some(user), Some(item_json)))
}

/// `OrderServiceImpl.sellAsset`.
async fn sell(
    state: &AppState,
    user: User,
    coin: Coin,
    quantity: f64,
    live: bool,
) -> AppResult<OrderJson> {
    let unit_price = coin.current_price;

    let mut tx = state.db.begin().await?;
    let wallet: WalletRow = lock_user_wallet(&mut tx, user.id).await?;
    let held = match assets::find_for_update(&mut tx, user.id, &coin.id).await? {
        Some(a) => a,
        None => return Err(AppError::server_error("asset not found")),
    };
    if quantity.is_nan() || held.quantity.is_nan() || held.quantity < quantity {
        return Err(AppError::server_error("Insufficient quantity to sell"));
    }
    let proceeds = sell_proceeds(unit_price, quantity)?;

    let order = insert_order(&mut tx, order_type::SELL, proceeds, user.id).await?;
    let item = insert_item(
        &mut tx,
        held.buy_price,
        quantity,
        unit_price,
        &coin.id,
        order.id,
    )
    .await?;
    set_balance(&mut tx, wallet.id, wallet.balance_or_zero() + proceeds).await?;

    let remaining = held.quantity - quantity;
    if is_dust(remaining, unit_price) {
        assets::delete(&mut tx, held.id).await?;
    } else {
        assets::set_quantity(&mut tx, held.id, remaining).await?;
    }
    if live {
        store_live_price(&mut tx, &coin).await?;
    }
    tx.commit().await?;

    let item_json = OrderItemJson::new(item, Some(coin));
    Ok(OrderJson::new(order, Some(user), Some(item_json)))
}

/// Builds the JSON of the caller's orders: each with its item and the item's coin.
async fn to_json(
    conn: &mut PgConnection,
    rows: Vec<OrderRow>,
    user: &User,
) -> AppResult<Vec<OrderJson>> {
    let order_ids: Vec<i64> = rows.iter().map(|r| r.id).collect();
    let items: Vec<OrderItemRow> = if order_ids.is_empty() {
        Vec::new()
    } else {
        sqlx::query_as::<_, OrderItemRow>(
            "SELECT id, buy_price, quantity, sell_price, coin_id, order_id \
             FROM order_item WHERE order_id = ANY($1) ORDER BY id",
        )
        .bind(order_ids)
        .fetch_all(&mut *conn)
        .await?
    };
    let coin_ids: Vec<String> = items.iter().filter_map(|i| i.coin_id.clone()).collect();
    let coins = load_coins(conn, &coin_ids).await?;

    let mut by_order: std::collections::HashMap<i64, OrderItemRow> =
        std::collections::HashMap::new();
    for item in items {
        if let Some(order_id) = item.order_id {
            by_order.entry(order_id).or_insert(item);
        }
    }

    Ok(rows
        .into_iter()
        .map(|r| {
            let item = by_order.remove(&r.id).map(|i| {
                let coin = i.coin_id.as_ref().and_then(|id| coins.get(id).cloned());
                OrderItemJson::new(i, coin)
            });
            OrderJson::new(r, Some(user.clone()), item)
        })
        .collect())
}

/// `GET /api/orders/{orderId}`: one of the caller's orders (500 "order not found" / "you dont have access"
/// like the Java controller).
pub(super) async fn get_order(
    CurrentUser(user): CurrentUser,
    State(state): State<AppState>,
    Path(raw_order_id): Path<String>,
) -> AppResult<Response> {
    let order_id = parse_id(&raw_order_id, "order id")?;
    let pool = state.db.pool().await?;
    let mut conn = pool.acquire().await?;
    let row: Option<OrderRow> = sqlx::query_as::<_, OrderRow>(
        "SELECT id, order_type, price, status, \"timestamp\", user_id FROM orders WHERE id = $1",
    )
    .bind(order_id)
    .fetch_optional(&mut *conn)
    .await?;
    let row: OrderRow = match row {
        Some(r) => r,
        None => return Err(AppError::server_error("order not found")),
    };
    if row.user_id != Some(user.id) {
        return Err(AppError::server_error("you dont have access"));
    }
    let mut list = to_json(&mut conn, vec![row], &user).await?;
    match list.pop() {
        Some(o) => Ok(ok(o)),
        None => Err(AppError::server_error("order not found")),
    }
}

/// `GET /api/orders`: all of the caller's orders. The `order_type` and `asset_symbol` parameters are accepted
/// and ignored, as the Java service ignored them.
pub(super) async fn list_orders(
    CurrentUser(user): CurrentUser,
    State(state): State<AppState>,
) -> AppResult<Response> {
    let pool = state.db.pool().await?;
    let mut conn = pool.acquire().await?;
    let rows: Vec<OrderRow> = sqlx::query_as::<_, OrderRow>(
        "SELECT id, order_type, price, status, \"timestamp\", user_id \
         FROM orders WHERE user_id = $1 ORDER BY id",
    )
    .bind(user.id)
    .fetch_all(&mut *conn)
    .await?;
    let list = to_json(&mut conn, rows, &user).await?;
    Ok(ok(list))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::StatusCode;
    use std::str::FromStr;

    fn d(s: &str) -> Decimal {
        Decimal::from_str(s).unwrap()
    }

    #[test]
    fn orders_need_a_quantity_and_a_price() {
        assert!(check_order(0.5, 100.0).is_ok());
        let e = check_order(0.0, 100.0).unwrap_err();
        assert_eq!(e.message(), "quantity should be >0");
        assert!(check_order(-1.0, 100.0).is_err());
        assert!(check_order(f64::NAN, 100.0).is_err());
        let e = check_order(1.0, 0.0).unwrap_err();
        assert_eq!(e.status_code(), StatusCode::SERVICE_UNAVAILABLE);
    }

    #[test]
    fn a_buy_never_costs_less_than_its_value() {
        assert_eq!(buy_cost(60000.1, 0.001).unwrap(), d("60.01"));
        assert_eq!(buy_cost(1.0, 0.0001).unwrap(), d("0.01"));
        assert_eq!(buy_cost(100.0, 2.0).unwrap(), d("200.00"));
        assert!(buy_cost(1e20, 1e20).is_err());
    }

    #[test]
    fn a_sell_never_pays_more_than_its_value() {
        assert_eq!(sell_proceeds(59999.9, 0.001).unwrap(), d("59.99"));
        assert_eq!(sell_proceeds(1.0, 0.0001).unwrap(), d("0.00"));
        assert_eq!(sell_proceeds(100.0, 2.0).unwrap(), d("200.00"));
    }

    #[test]
    fn dust_is_worth_a_dollar_or_less() {
        assert!(is_dust(0.0, 60000.0));
        assert!(is_dust(0.00001, 60000.0));
        assert!(!is_dust(0.0001, 60000.0));
    }

    #[test]
    fn order_request_reads_like_jackson() {
        let r: CreateOrderRequest =
            serde_json::from_str(r#"{"coinId":"bitcoin","quantity":0.25,"orderType":"SELL"}"#)
                .unwrap();
        assert_eq!(r.coin_id.as_deref(), Some("bitcoin"));
        assert_eq!(r.quantity, 0.25);
        assert_eq!(r.order_type, Some(Side::Sell));
        let r: CreateOrderRequest = serde_json::from_str(r#"{"coinId":"bitcoin"}"#).unwrap();
        assert_eq!(r.quantity, 0.0);
        assert_eq!(r.order_type, None);
        assert!(serde_json::from_str::<CreateOrderRequest>(r#"{"orderType":"HOLD"}"#).is_err());
    }

    #[test]
    fn order_json_matches_jackson() {
        let o = OrderJson::new(
            OrderRow {
                id: 9,
                order_type: order_type::BUY,
                price: d("60.01"),
                status: order_status::SUCCESS,
                timestamp: None,
                user_id: Some(1),
            },
            None,
            Some(OrderItemJson::new(
                OrderItemRow {
                    id: 10,
                    buy_price: 60000.1,
                    quantity: 0.001,
                    sell_price: 0.0,
                    coin_id: None,
                    order_id: Some(9),
                },
                None,
            )),
        );
        let v = serde_json::to_value(&o).unwrap();
        assert_eq!(
            v,
            serde_json::json!({
                "id": 9, "user": null, "orderType": "BUY", "price": 60.01, "timestamp": null,
                "status": "SUCCESS",
                "orderItem": { "id": 10, "quantity": 0.001, "coin": null, "buyPrice": 60000.1, "sellPrice": 0.0 }
            })
        );
    }
}
