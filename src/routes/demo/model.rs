//! The demo rows (`DemoAccount`, `DemoPosition`, `DemoOrder`, `DemoMarketRef`) and the JSON the endpoints
//! answer (`describe(...)` and `balance(...)` of `DemoTradingService.java`, field for field and in the same
//! order). Amounts are strings the service formats itself (`str` / `money`), exactly like the Java maps.

use chrono::{DateTime, Utc};
use rust_decimal::Decimal;
use serde::Serialize;

use super::rules::{self, money, or_zero, str_of, BUY, GTC};
use crate::market::{market_key, LINEAR};

/// `demo_account`: a user's play-USDT wallet.
#[derive(Clone, Debug, PartialEq)]
pub struct Account {
    pub id: i64,
    pub user_id: i64,
    /// The USDT wallet balance: realised profit and loss and fees are settled here.
    pub balance: Decimal,
    pub created_at: Option<DateTime<Utc>>,
    pub reset_at: Option<DateTime<Utc>>,
}

/// `demo_position`: a perpetual long (Buy) / short (Sell), or spot coins held (always Buy, leverage 1).
#[derive(Clone, Debug, PartialEq)]
pub struct Position {
    /// `None` until the row is inserted.
    pub id: Option<i64>,
    pub user_id: i64,
    pub category: String,
    pub symbol: String,
    pub base: String,
    pub side: String,
    pub size: Decimal,
    pub avg_price: Decimal,
    pub leverage: i32,
    pub take_profit: Option<Decimal>,
    pub stop_loss: Option<Decimal>,
    pub tpsl_updated_at: Option<DateTime<Utc>>,
    pub updated_at: Option<DateTime<Utc>>,
    /// Bookkeeping (not stored): changed since loaded, so it must be written.
    pub dirty: bool,
    /// Bookkeeping (not stored): changed by this processing run (`AccountState.touched`).
    pub touched: bool,
}

impl Position {
    pub fn is_linear(&self) -> bool {
        self.category == LINEAR
    }

    pub fn is_long(&self) -> bool {
        self.side == BUY
    }
}

/// `demo_order`: a market order as filled or rejected, a limit order (New while resting), a TP/SL close or a
/// liquidation.
#[derive(Clone, Debug, PartialEq)]
pub struct Order {
    /// `None` until the row is inserted.
    pub id: Option<i64>,
    pub user_id: i64,
    pub order_id: String,
    pub category: String,
    pub symbol: String,
    pub side: String,
    /// Market, Limit or Liquidation.
    pub order_type: String,
    pub qty: Decimal,
    pub filled_qty: Decimal,
    pub avg_price: Option<Decimal>,
    pub value: Decimal,
    pub fee: Decimal,
    pub realised_pnl: Decimal,
    /// New, Filled, Cancelled or Rejected.
    pub status: String,
    pub reject_reason: Option<String>,
    pub created_at: DateTime<Utc>,
    pub updated_at: Option<DateTime<Utc>>,
    pub price: Option<Decimal>,
    pub time_in_force: Option<String>,
    pub reduce_only: Option<bool>,
    pub leverage: Option<i32>,
    pub take_profit: Option<Decimal>,
    pub stop_loss: Option<Decimal>,
    pub stop_order_type: Option<String>,
    pub trigger_price: Option<Decimal>,
    /// Bookkeeping (not stored): must be written.
    pub dirty: bool,
    /// Bookkeeping (not stored): has a row, or was saved earlier in this run (Java: `getId() != null`).
    pub saved: bool,
}

impl Order {
    pub fn is_reduce_only(&self) -> bool {
        self.reduce_only == Some(true)
    }

    /// The leverage the order opens with (10 when none was given).
    pub fn lev(&self) -> i32 {
        self.leverage.unwrap_or(rules::DEFAULT_LEVERAGE)
    }
}

/// A market a user has an open order or a position in (`DemoMarketRef`).
#[derive(Clone, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct MarketRef {
    pub user_id: i64,
    pub category: String,
    pub symbol: String,
}

impl MarketRef {
    pub fn new(user_id: i64, category: &str, symbol: &str) -> MarketRef {
        MarketRef {
            user_id,
            category: category.to_string(),
            symbol: symbol.to_string(),
        }
    }

    /// "linear:BTCUSDT".
    pub fn key(&self) -> String {
        market_key(&self.category, &self.symbol)
    }
}

// ---- the JSON -----------------------------------------------------------------------------------------------

/// An order as the endpoints answer it (Bybit-like field names; the testnet account answers the same shape).
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OrderView {
    pub order_id: String,
    pub symbol: String,
    pub side: String,
    pub order_type: String,
    pub qty: String,
    pub cum_exec_qty: String,
    pub avg_price: String,
    pub cum_exec_value: String,
    pub cum_exec_fee: String,
    pub realised_pnl: String,
    pub order_status: String,
    pub reject_reason: String,
    pub created_time: String,
    pub price: String,
    pub time_in_force: String,
    pub reduce_only: bool,
    pub leverage: String,
    pub take_profit: String,
    pub stop_loss: String,
    pub trigger_price: String,
    pub stop_order_type: String,
    pub leaves_qty: String,
    pub updated_time: String,
}

/// `describe(DemoOrder)`.
pub fn describe_order(o: &Order) -> OrderView {
    let market = o.order_type != "Limit";
    let updated = o.updated_at.unwrap_or(o.created_at);
    OrderView {
        order_id: o.order_id.clone(),
        symbol: o.symbol.clone(),
        side: o.side.clone(),
        order_type: o.order_type.clone(),
        qty: str_of(o.qty),
        cum_exec_qty: str_of(o.filled_qty),
        avg_price: or_zero(o.avg_price),
        cum_exec_value: money(o.value),
        cum_exec_fee: str_of(o.fee),
        realised_pnl: money(o.realised_pnl),
        order_status: o.status.clone(),
        reject_reason: o.reject_reason.clone().unwrap_or_default(),
        created_time: o.created_at.timestamp_millis().to_string(),
        price: if market {
            "0".to_string()
        } else {
            or_zero(o.price)
        },
        time_in_force: if market {
            "IOC".to_string()
        } else {
            o.time_in_force.clone().unwrap_or_else(|| GTC.to_string())
        },
        reduce_only: o.is_reduce_only(),
        leverage: match o.leverage {
            Some(l) => l.to_string(),
            None => String::new(),
        },
        take_profit: or_zero(o.take_profit),
        stop_loss: or_zero(o.stop_loss),
        trigger_price: or_zero(o.trigger_price),
        stop_order_type: o.stop_order_type.clone().unwrap_or_default(),
        leaves_qty: str_of(o.qty - o.filled_qty),
        updated_time: updated.timestamp_millis().to_string(),
    }
}

/// An open perpetual position as the endpoints answer it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PositionView {
    pub symbol: String,
    pub side: String,
    pub size: String,
    pub avg_price: String,
    pub mark_price: String,
    pub unrealised_pnl: String,
    pub leverage: String,
    pub liq_price: String,
    pub position_value: String,
    #[serde(rename = "positionIM")]
    pub position_im: String,
    pub take_profit: String,
    pub stop_loss: String,
}

/// `describe(DemoPosition, mark)`.
pub fn describe_position(p: &Position, mark: Decimal) -> PositionView {
    PositionView {
        symbol: p.symbol.clone(),
        side: p.side.clone(),
        size: str_of(p.size),
        avg_price: str_of(p.avg_price),
        mark_price: str_of(mark),
        unrealised_pnl: money(pnl(p, mark, p.size)),
        leverage: p.leverage.to_string(),
        liq_price: str_of(liq_price(p)),
        position_value: money(p.size * mark),
        position_im: money(margin(p, p.size)),
        take_profit: or_zero(p.take_profit),
        stop_loss: or_zero(p.stop_loss),
    }
}

/// One coin of the balance: USDT (no avgPrice / free) or a spot coin held.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CoinView {
    pub coin: String,
    pub wallet_balance: String,
    pub equity: String,
    pub usd_value: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub avg_price: Option<String>,
    pub locked: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub free: Option<String>,
}

/// The account's balance (`balance(AccountState)`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BalanceView {
    pub demo: bool,
    pub starting_balance: String,
    pub total_equity: String,
    pub total_wallet_balance: String,
    pub total_available_balance: String,
    #[serde(rename = "totalOrderIM")]
    pub total_order_im: String,
    pub unrealised_pnl: String,
    pub coins: Vec<CoinView>,
}

/// One market's screen at once (`GET /state`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StateView {
    pub balance: BalanceView,
    pub positions: Vec<PositionView>,
    pub open_orders: Vec<OrderView>,
    pub orders: Vec<OrderView>,
}

// ---- position maths -------------------------------------------------------------------------------------------

/// The price at which the position's margin is gone but for the maintenance margin.
pub fn liq_price(p: &Position) -> Decimal {
    let f = if p.leverage == 0 {
        Decimal::ZERO
    } else {
        rules::scaled(Decimal::ONE / Decimal::from(p.leverage))
    };
    let factor = if p.is_long() {
        Decimal::ONE - f + rules::maintenance()
    } else {
        Decimal::ONE + f - rules::maintenance()
    };
    rules::scaled((p.avg_price * factor).max(Decimal::ZERO))
}

/// Profit or loss of closing `qty` of the position at `price`.
pub fn pnl(p: &Position, price: Decimal, qty: Decimal) -> Decimal {
    let mv = price - p.avg_price;
    let signed = if p.is_long() { mv } else { -mv };
    rules::scaled(signed * qty)
}

/// The initial margin of `qty` of the position.
pub fn margin(p: &Position, qty: Decimal) -> Decimal {
    rules::divide(qty * p.avg_price, p.leverage)
}
