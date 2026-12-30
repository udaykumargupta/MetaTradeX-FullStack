//! The demo account's operations (the public methods of `DemoTradingService.java` and `DemoMatcher.java`):
//! checks, the quote pre-fetch, the transactions (lock the account first, then load), and the matcher pass.
//!
//! Transactions: every step locks the account first and only then loads its positions and orders; quotes are
//! read before the lock. A step that can refuse after processing (cancel, TP/SL, placing while a position has
//! no price) commits the processing first.

use std::collections::{BTreeSet, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use chrono::{DateTime, Timelike, Utc};
use once_cell::sync::Lazy;
use rust_decimal::Decimal;
use serde::{Deserialize, Deserializer};
use serde_json::Value;
use tokio::sync::Semaphore;

use super::engine::{self, AccountState, Prices, Ticket};
use super::model::{
    describe_order, describe_position, liq_price, Account, BalanceView, CoinView, MarketRef,
    OrderView, PositionView, StateView,
};
use super::rules::{
    self, fmt, int_digits, money, parse_number, step_text, str_of, stripped_scale, Num, BUY,
    CANCELLED, DEFAULT_LEVERAGE, GTC, MAX_LEVERAGE, NEW, POST_ONLY, SIDES,
};
use super::store::{Store, StoreTx};
use crate::error::{AppError, AppResult};
use crate::market::{market_key, Instrument, MarketData, Quote, LINEAR, SPOT};

// ---- requests -----------------------------------------------------------------------------------------------

/// An order: qty in the base coin; leverage (1-50, default 10) for a new perpetual position; orderType Market
/// (default) or Limit with a price and timeInForce GTC (default) or PostOnly; on perpetuals reduceOnly, and
/// takeProfit / stopLoss for the position it leaves. Fields are read as leniently as Jackson read the Java
/// record (a number where a string is expected is taken as its text, "10" for an Integer, "true" for a Boolean).
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrderRequest {
    #[serde(default, deserialize_with = "opt_string")]
    pub category: Option<String>,
    #[serde(default, deserialize_with = "opt_string")]
    pub symbol: Option<String>,
    #[serde(default, deserialize_with = "opt_string")]
    pub side: Option<String>,
    #[serde(default, deserialize_with = "opt_string")]
    pub qty: Option<String>,
    #[serde(default, deserialize_with = "opt_int")]
    pub leverage: Option<i32>,
    #[serde(default, deserialize_with = "opt_string")]
    pub order_type: Option<String>,
    #[serde(default, deserialize_with = "opt_string")]
    pub price: Option<String>,
    #[serde(default, deserialize_with = "opt_string")]
    pub time_in_force: Option<String>,
    #[serde(default, deserialize_with = "opt_bool")]
    pub reduce_only: Option<bool>,
    #[serde(default, deserialize_with = "opt_string")]
    pub take_profit: Option<String>,
    #[serde(default, deserialize_with = "opt_string")]
    pub stop_loss: Option<String>,
}

impl OrderRequest {
    /// A market order (the short constructor of the Java record).
    pub fn market(
        category: &str,
        symbol: &str,
        side: &str,
        qty: &str,
        leverage: Option<i32>,
    ) -> Self {
        OrderRequest {
            category: Some(category.to_string()),
            symbol: Some(symbol.to_string()),
            side: Some(side.to_string()),
            qty: Some(qty.to_string()),
            leverage,
            ..OrderRequest::default()
        }
    }
}

/// Cancel every open order in a category, or one symbol's.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CancelAllRequest {
    #[serde(default, deserialize_with = "opt_string")]
    pub category: Option<String>,
    #[serde(default, deserialize_with = "opt_string")]
    pub symbol: Option<String>,
}

/// A position's take profit and stop loss: null leaves one as it is, "" or "0" clears it.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TpslRequest {
    #[serde(default, deserialize_with = "opt_string")]
    pub symbol: Option<String>,
    #[serde(default, deserialize_with = "opt_string")]
    pub take_profit: Option<String>,
    #[serde(default, deserialize_with = "opt_string")]
    pub stop_loss: Option<String>,
}

/// A Java `String` field: null stays null, numbers and booleans become their text, objects and arrays fail.
fn opt_string<'de, D: Deserializer<'de>>(d: D) -> Result<Option<String>, D::Error> {
    let v: Value = Value::deserialize(d)?;
    match v {
        Value::Null => Ok(None),
        Value::String(s) => Ok(Some(s)),
        Value::Number(n) => Ok(Some(n.to_string())),
        Value::Bool(b) => Ok(Some(b.to_string())),
        _ => Err(serde::de::Error::custom("expected a string")),
    }
}

/// A Java `Integer` field: null or "" stays null, whole numbers (or their text) are read, fractions truncate.
fn opt_int<'de, D: Deserializer<'de>>(d: D) -> Result<Option<i32>, D::Error> {
    let v: Value = Value::deserialize(d)?;
    let whole: Option<i64> = match v {
        Value::Null => return Ok(None),
        Value::Number(n) => match n.as_i64() {
            Some(i) => Some(i),
            None => n
                .as_f64()
                .filter(|f| f.is_finite())
                .map(|f| f.trunc() as i64),
        },
        Value::String(s) => {
            let t = s.trim();
            if t.is_empty() {
                return Ok(None);
            }
            t.parse::<i64>().ok()
        }
        _ => None,
    };
    match whole {
        Some(i) if i >= i64::from(i32::MIN) && i <= i64::from(i32::MAX) => Ok(Some(i as i32)),
        _ => Err(serde::de::Error::custom("expected a whole number")),
    }
}

/// A Java `Boolean` field: null or "" stays null, true/false (or their text, or 0/1) are read.
fn opt_bool<'de, D: Deserializer<'de>>(d: D) -> Result<Option<bool>, D::Error> {
    let v: Value = Value::deserialize(d)?;
    match v {
        Value::Null => Ok(None),
        Value::Bool(b) => Ok(Some(b)),
        Value::String(s) => {
            let t = s.trim();
            if t.is_empty() {
                Ok(None)
            } else if t.eq_ignore_ascii_case("true") {
                Ok(Some(true))
            } else if t.eq_ignore_ascii_case("false") {
                Ok(Some(false))
            } else {
                Err(serde::de::Error::custom("expected true or false"))
            }
        }
        Value::Number(n) => match n.as_i64() {
            Some(i) => Ok(Some(i != 0)),
            None => Err(serde::de::Error::custom("expected true or false")),
        },
        _ => Err(serde::de::Error::custom("expected true or false")),
    }
}

// ---- the clock ----------------------------------------------------------------------------------------------

/// Where "now" comes from (system time to the microsecond, as Postgres keeps it; tests set it).
#[derive(Clone)]
pub struct Clock(Arc<dyn Fn() -> DateTime<Utc> + Send + Sync>);

impl Clock {
    /// The system clock, truncated to microseconds.
    pub fn system() -> Clock {
        Clock(Arc::new(|| {
            let now = Utc::now();
            let extra_nanos = i64::from(now.nanosecond() % 1_000);
            now - chrono::Duration::nanoseconds(extra_nanos)
        }))
    }

    /// A clock from a function (tests).
    pub fn from_fn<F: Fn() -> DateTime<Utc> + Send + Sync + 'static>(f: F) -> Clock {
        Clock(Arc::new(f))
    }

    pub fn now(&self) -> DateTime<Utc> {
        (self.0)()
    }
}

// ---- checks ----------------------------------------------------------------------------------------------------

fn bad(why: impl Into<String>) -> AppError {
    AppError::bad_request(why)
}

fn blank(s: &Option<String>) -> bool {
    match s {
        None => true,
        Some(v) => v.trim().is_empty(),
    }
}

fn check_category(category: Option<&str>) -> AppResult<String> {
    match category {
        Some(c) if c == LINEAR || c == SPOT => Ok(c.to_string()),
        _ => Err(bad("Category must be linear or spot")),
    }
}

fn check_symbol(symbol: Option<&str>) -> AppResult<String> {
    let s = symbol.unwrap_or("").trim().to_uppercase();
    if crate::market::valid_symbol(&s) {
        Ok(s)
    } else {
        Err(bad("Unknown symbol"))
    }
}

/// `null` / blank -> none, else a checked symbol.
fn optional_symbol(symbol: &Option<String>) -> AppResult<Option<String>> {
    if blank(symbol) {
        Ok(None)
    } else {
        check_symbol(symbol.as_deref()).map(Some)
    }
}

/// The order columns hold at most 20 digits before the decimal point (numeric(30,10)).
fn fits(v: Decimal, what: &str) -> AppResult<()> {
    if int_digits(v) > 20 {
        return Err(bad(format!("{what} is too large")));
    }
    Ok(())
}

fn on_tick(v: Decimal, what: &str, market: &Instrument) -> AppResult<()> {
    let tick = market.tick_size;
    if tick > Decimal::ZERO && !(v % tick).is_zero() {
        return Err(bad(format!("{what} must be in steps of {tick}")));
    }
    Ok(())
}

/// A positive amount typed by the user: `None` when it isn't a number (the caller's message), the value, or
/// the refusal (zero/negative, too large).
fn amount(
    raw: &Option<String>,
    not_a_number: &str,
    not_positive: &str,
    what: &str,
) -> AppResult<Decimal> {
    let text = raw.as_deref().unwrap_or("").trim().to_string();
    match parse_number(&text) {
        None => Err(bad(not_a_number)),
        Some(Num::TooLarge { negative: true }) => Err(bad(not_positive)),
        Some(Num::TooLarge { negative: false }) => Err(bad(format!("{what} is too large"))),
        Some(Num::Value(v)) => {
            if v <= Decimal::ZERO {
                return Err(bad(not_positive));
            }
            fits(v, what)?;
            Ok(v)
        }
    }
}

/// One TP/SL field: untouched (`None`), cleared (`Some(None)`) or set (`Some(Some(price))`).
fn change(
    raw: &Option<String>,
    what: &str,
    market: &Instrument,
) -> AppResult<Option<Option<Decimal>>> {
    let text = match raw {
        None => return Ok(None),
        Some(t) => t,
    };
    if text.trim().is_empty() {
        return Ok(Some(None));
    }
    match parse_number(text.trim()) {
        None => Err(bad(format!("{what} must be a price"))),
        Some(Num::TooLarge { negative: true }) => {
            Err(bad(format!("{what} must be more than zero")))
        }
        Some(Num::TooLarge { negative: false }) => Err(bad(format!("{what} is too large"))),
        Some(Num::Value(v)) => {
            if v.is_zero() {
                return Ok(Some(None));
            }
            if v < Decimal::ZERO {
                return Err(bad(format!("{what} must be more than zero")));
            }
            fits(v, what)?;
            on_tick(v, what, market)?;
            Ok(Some(Some(v)))
        }
    }
}

fn value_of(c: &Option<Option<Decimal>>) -> Option<Decimal> {
    match c {
        Some(Some(v)) => Some(*v),
        _ => None,
    }
}

/// The checks against the live quote: the limit price band, and TP/SL on the right side of the price.
pub fn check_prices(t: &Ticket, q: &Quote) -> AppResult<()> {
    let buy = t.side == BUY;
    let price = t.price.unwrap_or(Decimal::ZERO);
    if t.limit {
        let tick = t.market.tick_size;
        if tick > Decimal::ZERO {
            if buy {
                let max = ((q.last * rules::band_up()) / tick).floor() * tick;
                if price > max {
                    return Err(bad(format!("Buy price can be at most {}", fmt(max))));
                }
            } else {
                let min = ((q.last * rules::band_down()) / tick).ceil() * tick;
                if price < min {
                    return Err(bad(format!("Sell price must be at least {}", fmt(min))));
                }
            }
        }
    }
    let reference = if !t.limit {
        q.fill(&t.side)
    } else if buy {
        price.min(q.ask)
    } else {
        price.max(q.bid)
    };
    if let Some(tp) = t.take_profit {
        if buy && tp <= reference {
            return Err(bad("TP must be above the price for Buy/Long"));
        }
    }
    if let Some(sl) = t.stop_loss {
        if buy && sl >= reference {
            return Err(bad("SL must be below the price for Buy/Long"));
        }
    }
    if let Some(tp) = t.take_profit {
        if !buy && tp >= reference {
            return Err(bad("TP must be below the price for Sell/Short"));
        }
    }
    if let Some(sl) = t.stop_loss {
        if !buy && sl <= reference {
            return Err(bad("SL must be above the price for Sell/Short"));
        }
    }
    Ok(())
}

// ---- the service -------------------------------------------------------------------------------------------------

/// How many side quotes are fetched at once across the process (Java used a fixed pool of 4 threads): a
/// matcher pass over many markets must not fire them all at the exchange together.
pub const QUOTE_FETCHES: usize = 4;

/// The permits for side quote fetches, shared by every `Demo` built with `Demo::new`.
static QUOTE_SLOTS: Lazy<Arc<Semaphore>> = Lazy::new(|| Arc::new(Semaphore::new(QUOTE_FETCHES)));

/// The demo trading service over a store and a market.
#[derive(Clone)]
pub struct Demo {
    store: Arc<dyn Store>,
    market: Arc<dyn MarketData>,
    clock: Clock,
    /// How long a request or the matcher waits for the quotes of markets other than the request's own.
    pub quote_wait: Duration,
    /// Bounds the side quote fetches running at once (`QUOTE_FETCHES`).
    quote_slots: Arc<Semaphore>,
}

/// The result of one matcher pass.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct MatchReport {
    /// Markets watched.
    pub markets: usize,
    /// Accounts processed without error.
    pub accounts: usize,
    /// Accounts whose processing failed.
    pub failed: usize,
    /// The accounts to process could not be listed: the pass did nothing.
    pub listing_failed: bool,
}

impl Demo {
    pub fn new(store: Arc<dyn Store>, market: Arc<dyn MarketData>) -> Demo {
        Demo {
            store,
            market,
            clock: Clock::system(),
            quote_wait: Duration::from_millis(1500),
            quote_slots: QUOTE_SLOTS.clone(),
        }
    }

    /// Uses its own `slots` permits for side quote fetches instead of the process-wide ones (tests).
    pub fn with_quote_slots(mut self, slots: usize) -> Demo {
        self.quote_slots = Arc::new(Semaphore::new(slots));
        self
    }

    pub fn with_clock(mut self, clock: Clock) -> Demo {
        self.clock = clock;
        self
    }

    // ---- reading the account ----

    pub async fn balance(&self, user_id: i64) -> AppResult<BalanceView> {
        self.created(user_id).await?;
        let prices = self.prefetch(user_id, None, true).await?;
        let mut tx = self.store.begin().await?;
        let s = self.process_locked(&mut *tx, user_id, &prices).await?;
        let out = balance_of(&s);
        tx.commit().await?;
        Ok(out)
    }

    /// Everything the trade screen shows for one market, from one processing of the account.
    pub async fn state(
        &self,
        user_id: i64,
        category: Option<&str>,
        symbol: &Option<String>,
    ) -> AppResult<StateView> {
        let cat = check_category(category)?;
        if blank(symbol) {
            return Err(bad("A symbol is required"));
        }
        let only = check_symbol(symbol.as_deref())?;
        self.created(user_id).await?;
        let prices = self.prefetch(user_id, None, true).await?;
        let mut tx = self.store.begin().await?;
        let s = self.process_locked(&mut *tx, user_id, &prices).await?;
        let balance = balance_of(&s);
        let positions = if cat == LINEAR {
            positions_of(&s, Some(only.as_str()))
        } else {
            Vec::new()
        };
        let open_orders = open_orders_of(&s, &cat, Some(only.as_str()));
        let orders = self
            .history(&mut *tx, user_id, &cat, Some(only.as_str()))
            .await?;
        tx.commit().await?;
        Ok(StateView {
            balance,
            positions,
            open_orders,
            orders,
        })
    }

    /// Open perpetual positions, all or one symbol's.
    pub async fn positions(
        &self,
        user_id: i64,
        symbol: &Option<String>,
    ) -> AppResult<Vec<PositionView>> {
        let only = optional_symbol(symbol)?;
        self.created(user_id).await?;
        let prices = self.prefetch(user_id, None, false).await?;
        let mut tx = self.store.begin().await?;
        let s = self.process_locked(&mut *tx, user_id, &prices).await?;
        let out = positions_of(&s, only.as_deref());
        tx.commit().await?;
        Ok(out)
    }

    /// The order history in a category (everything but open orders), latest change first.
    pub async fn orders(
        &self,
        user_id: i64,
        category: Option<&str>,
        symbol: &Option<String>,
    ) -> AppResult<Vec<OrderView>> {
        let cat = check_category(category)?;
        let only = optional_symbol(symbol)?;
        self.created(user_id).await?;
        let prices = self.prefetch(user_id, None, false).await?;
        let mut tx = self.store.begin().await?;
        self.process_locked(&mut *tx, user_id, &prices).await?; // fills, TP/SL and liquidations show up
        let out = self
            .history(&mut *tx, user_id, &cat, only.as_deref())
            .await?;
        tx.commit().await?;
        Ok(out)
    }

    /// The open (resting) orders in a category, newest first.
    pub async fn open_orders(
        &self,
        user_id: i64,
        category: Option<&str>,
        symbol: &Option<String>,
    ) -> AppResult<Vec<OrderView>> {
        let cat = check_category(category)?;
        let only = optional_symbol(symbol)?;
        self.created(user_id).await?;
        let prices = self.prefetch(user_id, None, false).await?;
        let mut tx = self.store.begin().await?;
        let s = self.process_locked(&mut *tx, user_id, &prices).await?;
        let out = open_orders_of(&s, &cat, only.as_deref());
        tx.commit().await?;
        Ok(out)
    }

    // ---- trading ----

    pub async fn place_order(
        &self,
        user_id: i64,
        req: Option<OrderRequest>,
    ) -> AppResult<OrderView> {
        let t = self.check(req).await?;
        self.created(user_id).await?;
        let prices = self.prefetch(user_id, Some(&t.market), false).await?;
        let q = match prices.quote(&t.category, &t.symbol) {
            Some(q) => q.clone(),
            None => return Err(AppError::internal("the order's own quote is missing")),
        };
        check_prices(&t, &q)?;
        let mut tx = self.store.begin().await?;
        let mut s = self.process_locked(&mut *tx, user_id, &prices).await?;
        if !s.unpriced.is_empty()
            && engine::takes_funds(&s, &t.category, &t.symbol, &t.side, t.qty, t.reduce_only)
        {
            // a position has no price at all, so the available balance can't be trusted: only closing is
            // allowed. The processing is kept.
            let symbol = s.unpriced.iter().next().cloned().unwrap_or_default();
            tx.commit().await?;
            return Err(AppError::unavailable(format!(
                "No live price for {symbol} right now"
            )));
        }
        let oi = engine::place(&mut s, &t, &q);
        flush(&mut *tx, &mut s).await?;
        tx.commit().await?;
        Ok(describe_order(&s.orders[oi]))
    }

    /// Cancels an open order: 404 when there is no such order of the user's, 400 when it is no longer open.
    pub async fn cancel(&self, user_id: i64, order_id: &str) -> AppResult<OrderView> {
        let id = order_id.trim().to_string();
        self.created(user_id).await?;
        let prices = self.prefetch(user_id, None, false).await?;
        {
            // it may have filled meanwhile: that stays even if this refuses
            let mut tx = self.store.begin().await?;
            self.process_locked(&mut *tx, user_id, &prices).await?;
            tx.commit().await?;
        }
        let mut tx = self.store.begin().await?;
        self.account(&mut *tx, user_id).await?;
        let mut o = match tx.order_by_order_id(user_id, &id).await? {
            Some(o) => o,
            None => return Err(AppError::not_found("No such order")),
        };
        if o.status != NEW {
            return Err(bad("This order is no longer open"));
        }
        o.status = CANCELLED.to_string();
        o.reject_reason = None;
        o.updated_at = Some(self.clock.now());
        tx.update_order(&o).await?;
        tx.commit().await?;
        Ok(describe_order(&o))
    }

    /// Cancels every open order in a category (or one symbol's); answers the orders cancelled.
    pub async fn cancel_all(
        &self,
        user_id: i64,
        req: Option<CancelAllRequest>,
    ) -> AppResult<Vec<OrderView>> {
        let req = match req {
            Some(r) => r,
            None => return Err(bad("Category must be linear or spot")),
        };
        let cat = check_category(req.category.as_deref())?;
        let only = optional_symbol(&req.symbol)?;
        self.created(user_id).await?;
        let prices = self.prefetch(user_id, None, false).await?;
        let mut tx = self.store.begin().await?;
        let mut s = self.process_locked_keep(&mut *tx, user_id, &prices).await?;
        let mine: Vec<usize> = s
            .open
            .iter()
            .copied()
            .filter(|&i| {
                s.orders[i].category == cat
                    && only
                        .as_deref()
                        .map(|o| s.orders[i].symbol == o)
                        .unwrap_or(true)
            })
            .collect();
        for &oi in &mine {
            engine::cancel(&mut s, oi, None);
        }
        flush(&mut *tx, &mut s).await?;
        tx.commit().await?;
        Ok(mine.iter().map(|&i| describe_order(&s.orders[i])).collect())
    }

    /// Sets, changes or clears a perpetual position's take profit and stop loss; answers the position.
    pub async fn set_tpsl(
        &self,
        user_id: i64,
        req: Option<TpslRequest>,
    ) -> AppResult<PositionView> {
        let req = match req {
            Some(r) => r,
            None => return Err(bad("Missing take profit / stop loss")),
        };
        let symbol = check_symbol(req.symbol.as_deref())?;
        let market = self.market.instrument(LINEAR, &symbol).await?;
        let tp = change(&req.take_profit, "Take profit", &market)?;
        let sl = change(&req.stop_loss, "Stop loss", &market)?;
        self.created(user_id).await?;
        let prices = self.prefetch(user_id, Some(&market), false).await?;
        let last = match prices.quote(LINEAR, &symbol) {
            Some(q) => q.last,
            None => return Err(AppError::internal("the position's own quote is missing")),
        };
        {
            // fills and liquidations stay even if this refuses
            let mut tx = self.store.begin().await?;
            self.process_locked(&mut *tx, user_id, &prices).await?;
            tx.commit().await?;
        }
        let mut tx = self.store.begin().await?;
        self.account(&mut *tx, user_id).await?;
        let mut p = match tx.position(user_id, LINEAR, &symbol).await? {
            Some(p) => p,
            None => return Err(bad(format!("No open position in {symbol}"))),
        };
        let liq = liq_price(&p);
        let long = p.is_long();
        if let Some(Some(v)) = tp {
            if long && v <= last {
                return Err(bad(format!(
                    "Take profit must be above the last price ({})",
                    fmt(last)
                )));
            }
            if !long && v >= last {
                return Err(bad(format!(
                    "Take profit must be below the last price ({})",
                    fmt(last)
                )));
            }
        }
        if let Some(Some(v)) = sl {
            if long && v >= last {
                return Err(bad(format!(
                    "Stop loss must be below the last price ({})",
                    fmt(last)
                )));
            }
            if long && v <= liq {
                return Err(bad(format!(
                    "Stop loss must be above the liquidation price ({})",
                    fmt(liq)
                )));
            }
            if !long && v <= last {
                return Err(bad(format!(
                    "Stop loss must be above the last price ({})",
                    fmt(last)
                )));
            }
            if !long && v >= liq {
                return Err(bad(format!(
                    "Stop loss must be below the liquidation price ({})",
                    fmt(liq)
                )));
            }
        }
        if let Some(v) = tp {
            p.take_profit = v;
        }
        if let Some(v) = sl {
            p.stop_loss = v;
        }
        if tp.is_some() || sl.is_some() {
            p.tpsl_updated_at = Some(self.clock.now());
            tx.update_position(&p).await?;
        }
        tx.commit().await?;
        Ok(describe_position(&p, last))
    }

    /// Back to the starting balance, with no positions, no orders and an empty history.
    pub async fn reset(&self, user_id: i64) -> AppResult<BalanceView> {
        self.created(user_id).await?;
        {
            let mut tx = self.store.begin().await?;
            let mut a = self.account(&mut *tx, user_id).await?;
            tx.delete_all(user_id).await?;
            a.balance = rules::starting_balance();
            a.reset_at = Some(self.clock.now());
            tx.save_account(&a).await?;
            tx.commit().await?;
        }
        self.balance(user_id).await
    }

    // ---- the matcher's side ----

    /// The markets to watch, with whose they are: those with open orders, and perpetual positions.
    pub async fn watch_list(&self) -> AppResult<Vec<MarketRef>> {
        self.store.watch_list().await
    }

    /// Processes one account with the quotes read (in its own transaction); nothing when it has no account.
    pub async fn match_user(&self, user_id: i64, prices: &Prices) -> AppResult<()> {
        let mut tx = self.store.begin().await?;
        let account = match tx.lock_account(user_id).await? {
            Some(a) => a,
            None => return Ok(()),
        };
        let mut s = self.load(&mut *tx, account).await?;
        engine::process(&mut s, prices, &*self.market);
        flush(&mut *tx, &mut s).await?;
        tx.commit().await?;
        Ok(())
    }

    /// The live quotes of the markets (each fetched once, side by side): a market with no price right now, or
    /// none within the wait, is left out.
    pub async fn fetch_quotes(&self, refs: &[MarketRef]) -> Prices {
        self.fetch(refs, None).await.unwrap_or_default()
    }

    /// One matcher pass (`DemoMatcher.run`): reads the quote of every market with open orders or perpetual
    /// positions once, then processes each account involved in its own transaction. One account's failure is
    /// logged and doesn't stop the others. When the accounts can't be listed the first failure is logged at
    /// WARN and the recovery at INFO (`down` remembers it between passes).
    pub async fn run_matcher(&self, down: &AtomicBool) -> MatchReport {
        let mut report = MatchReport::default();
        let watch = match self.watch_list().await {
            Ok(w) => {
                if down.swap(false, Ordering::SeqCst) {
                    tracing::info!("Demo matcher: listing the accounts to process works again");
                }
                w
            }
            Err(e) => {
                if !down.swap(true, Ordering::SeqCst) {
                    tracing::warn!(
                        reason = %e.message(),
                        "Demo matcher: can't list the accounts to process (trying again every run)"
                    );
                }
                report.listing_failed = true;
                return report;
            }
        };
        if watch.is_empty() {
            return report;
        }
        let prices = self.fetch_quotes(&watch).await; // a market without a price is left out
        let mut markets: HashSet<String> = HashSet::new();
        let mut users: BTreeSet<i64> = BTreeSet::new();
        for r in &watch {
            markets.insert(r.key());
            if prices.quotes.contains_key(&r.key()) {
                users.insert(r.user_id);
            }
        }
        report.markets = markets.len();
        for user_id in users {
            match super::guard(self.match_user(user_id, &prices)).await {
                Ok(()) => report.accounts += 1,
                Err(e) => {
                    report.failed += 1;
                    tracing::warn!(user_id, reason = %e, "Demo matcher: processing a user failed");
                }
            }
        }
        report
    }

    // ---- helpers ----

    /// The order's own fields, checked before any quote or lock (400 when malformed).
    async fn check(&self, req: Option<OrderRequest>) -> AppResult<Ticket> {
        let req = match req {
            Some(r) => r,
            None => return Err(bad("Missing order")),
        };
        let category = check_category(req.category.as_deref())?;
        let symbol = check_symbol(req.symbol.as_deref())?;
        let side = match req.side.as_deref() {
            Some(s) if SIDES.contains(&s) => s.to_string(),
            _ => return Err(bad("Side must be Buy or Sell")),
        };
        let qty = amount(
            &req.qty,
            "Enter a quantity",
            "The quantity must be more than zero",
            "The quantity",
        )?;
        let perp = category == LINEAR;
        if !perp && req.leverage.is_some() {
            return Err(bad("Leverage is for perpetuals only"));
        }
        let leverage = req.leverage.unwrap_or(DEFAULT_LEVERAGE);
        if !(1..=MAX_LEVERAGE).contains(&leverage) {
            return Err(bad(format!("Leverage must be 1x to {MAX_LEVERAGE}x")));
        }
        let order_type = if blank(&req.order_type) {
            "Market".to_string()
        } else {
            req.order_type.as_deref().unwrap_or("").trim().to_string()
        };
        if order_type != "Market" && order_type != "Limit" {
            return Err(bad("Order type must be Market or Limit"));
        }
        let limit = order_type == "Limit";
        let mut tif: Option<String> = None;
        let mut price: Option<Decimal> = None;
        if limit {
            let t = if blank(&req.time_in_force) {
                GTC.to_string()
            } else {
                req.time_in_force
                    .as_deref()
                    .unwrap_or("")
                    .trim()
                    .to_string()
            };
            if t != GTC && t != POST_ONLY {
                return Err(bad("Time in force must be GTC or PostOnly"));
            }
            tif = Some(t);
            price = Some(amount(
                &req.price,
                "Enter a price",
                "The price must be more than zero",
                "The price",
            )?);
        } else if !blank(&req.time_in_force) {
            return Err(bad("Time in force is for limit orders only"));
        } else if !blank(&req.price) {
            return Err(bad("A price is for limit orders only"));
        }
        let reduce_only = req.reduce_only == Some(true);
        if !perp && reduce_only {
            return Err(bad("Reduce-only is for perpetuals only"));
        }
        if !perp && (!blank(&req.take_profit) || !blank(&req.stop_loss)) {
            return Err(bad("TP/SL is for perpetuals only"));
        }
        let market = self.market.instrument(&category, &symbol).await?;
        let tp = change(&req.take_profit, "Take profit", &market)?;
        let sl = change(&req.stop_loss, "Stop loss", &market)?;
        let take_profit = value_of(&tp);
        let stop_loss = value_of(&sl);
        if reduce_only && (take_profit.is_some() || stop_loss.is_some()) {
            return Err(bad("TP/SL can't be combined with reduce-only"));
        }
        let qty = qty.normalize();
        if stripped_scale(qty) > market.size_decimals {
            return Err(bad(format!(
                "{symbol} trades in steps of {}",
                step_text(market.size_decimals)
            )));
        }
        if let Some(p) = price {
            on_tick(p, "Price", &market)?;
        }
        Ok(Ticket {
            category,
            symbol,
            side,
            qty,
            leverage,
            limit,
            price,
            time_in_force: tif,
            reduce_only,
            take_profit,
            stop_loss,
            market,
        })
    }

    /// Makes the user's account on first use, before the usual lock-first transaction (with no row there is
    /// nothing to lock). Requests racing on a first visit are fine: the insert ignores an existing row.
    async fn created(&self, user_id: i64) -> AppResult<()> {
        if self.store.account_exists(user_id).await? {
            return Ok(());
        }
        self.store
            .create_account(user_id, rules::starting_balance(), self.clock.now())
            .await
    }

    /// The account, locked until the transaction ends (made here too if it is missing).
    async fn account(&self, tx: &mut dyn StoreTx, user_id: i64) -> AppResult<Account> {
        match tx.lock_account(user_id).await? {
            Some(a) => Ok(a),
            None => {
                tx.create_account(user_id, rules::starting_balance(), self.clock.now())
                    .await
            }
        }
    }

    /// Loads the locked account's positions and open orders.
    async fn load(&self, tx: &mut dyn StoreTx, account: Account) -> AppResult<AccountState> {
        let positions = tx.positions(account.user_id).await?;
        let open = tx.open_orders(account.user_id).await?;
        Ok(AccountState::new(
            account,
            positions,
            open,
            self.clock.now(),
        ))
    }

    /// Locks, loads, processes and writes the account (the transaction stays open).
    async fn process_locked(
        &self,
        tx: &mut dyn StoreTx,
        user_id: i64,
        prices: &Prices,
    ) -> AppResult<AccountState> {
        let mut s = self.process_locked_keep(tx, user_id, prices).await?;
        flush(tx, &mut s).await?;
        Ok(s)
    }

    /// Locks, loads and processes the account; the caller writes it.
    async fn process_locked_keep(
        &self,
        tx: &mut dyn StoreTx,
        user_id: i64,
        prices: &Prices,
    ) -> AppResult<AccountState> {
        let account = self.account(tx, user_id).await?;
        let mut s = self.load(tx, account).await?;
        engine::process(&mut s, prices, &*self.market);
        Ok(s)
    }

    /// The history as stored (after processing, in the same transaction).
    async fn history(
        &self,
        tx: &mut dyn StoreTx,
        user_id: i64,
        category: &str,
        only: Option<&str>,
    ) -> AppResult<Vec<OrderView>> {
        let list = tx.history(user_id, category, only, rules::HISTORY).await?;
        Ok(list.iter().map(describe_order).collect())
    }

    /// The quotes a request needs, read before the lock: the order's own market (which must have one), every
    /// market something can happen in (perpetual positions and open orders), and with `holdings` also the spot
    /// coins held, which only the balance values.
    async fn prefetch(
        &self,
        user_id: i64,
        own: Option<&Instrument>,
        holdings: bool,
    ) -> AppResult<Prices> {
        let mut refs: Vec<MarketRef> = Vec::new();
        for r in self.store.markets_of(user_id).await? {
            if holdings || r.category == LINEAR {
                refs.push(r);
            }
        }
        refs.extend(self.store.open_markets_of(user_id).await?);
        self.fetch(&refs, own).await
    }

    /// Fetches the markets' quotes side by side, waiting `quote_wait` at most for them: a slow exchange must
    /// not keep a request (and its database connection) waiting. The own market is fetched meanwhile, as long
    /// as it takes; with no price for it the request fails. The answer is a copy: a late quote doesn't change
    /// it afterwards.
    async fn fetch(&self, refs: &[MarketRef], own: Option<&Instrument>) -> AppResult<Prices> {
        let started = tokio::time::Instant::now();
        let found: Arc<Mutex<Vec<(Instrument, Quote)>>> = Arc::new(Mutex::new(Vec::new()));
        let mut asked: HashSet<String> = HashSet::new();
        if let Some(inst) = own {
            asked.insert(market_key(&inst.category, &inst.symbol));
        }
        let mut jobs = Vec::new();
        for r in refs {
            if !asked.insert(r.key()) {
                continue;
            }
            let market = self.market.clone();
            let found = found.clone();
            let slots = self.quote_slots.clone();
            let category = r.category.clone();
            let symbol = r.symbol.clone();
            jobs.push(tokio::spawn(async move {
                // at most QUOTE_FETCHES at once; the semaphore is never closed, so this only waits
                let _permit = match slots.acquire_owned().await {
                    Ok(p) => p,
                    Err(_) => return,
                };
                // no price for it right now: left out (the market data logs outages once)
                if let Ok(inst) = market.instrument(&category, &symbol).await {
                    if let Ok(q) = market.quote(&category, &symbol).await {
                        let mut list = found.lock().unwrap_or_else(|p| p.into_inner());
                        list.push((inst, q));
                    }
                }
            }));
        }
        let own_quote: Option<(Instrument, Quote)> = match own {
            Some(inst) => {
                let q = self.market.quote(&inst.category, &inst.symbol).await?;
                Some((inst.clone(), q))
            }
            None => None,
        };
        if !jobs.is_empty() {
            let deadline = started + self.quote_wait;
            let _ = tokio::time::timeout_at(deadline, futures::future::join_all(jobs)).await;
        }
        let mut prices = Prices::default();
        {
            let list = found.lock().unwrap_or_else(|p| p.into_inner());
            for (inst, q) in list.iter() {
                prices.insert(inst.clone(), q.clone());
            }
        }
        if let Some((inst, q)) = own_quote {
            prices.insert(inst, q);
        }
        Ok(prices)
    }
}

/// Writes what a run changed: removed positions first (a new position in the same market must not clash with
/// the unique user/category/symbol), then changed and new positions, then orders, then the balance.
pub async fn flush(tx: &mut dyn StoreTx, s: &mut AccountState) -> AppResult<()> {
    let deleted: Vec<i64> = std::mem::take(&mut s.deleted);
    for id in deleted {
        tx.delete_position(id).await?;
    }
    for p in s.positions.iter_mut() {
        if p.dirty && p.id.is_some() {
            tx.update_position(&*p).await?;
            p.dirty = false;
        }
    }
    for p in s.positions.iter_mut() {
        if p.dirty && p.id.is_none() {
            let id = tx.insert_position(&*p).await?;
            p.id = Some(id);
            p.dirty = false;
        }
    }
    for o in s.orders.iter_mut() {
        if !o.dirty {
            continue;
        }
        match o.id {
            Some(_) => tx.update_order(&*o).await?,
            None => {
                let id = tx.insert_order(&*o).await?;
                o.id = Some(id);
            }
        }
        o.dirty = false;
    }
    if s.balance_changed() {
        tx.save_account(&s.account).await?;
        s.mark_balance_written();
    }
    Ok(())
}

// ---- views of a processed account -------------------------------------------------------------------------------

/// The balance (`balance(AccountState)`).
pub fn balance_of(s: &AccountState) -> BalanceView {
    let a = &s.account;
    let mut upnl = Decimal::ZERO;
    let mut spot_value = Decimal::ZERO;
    let order_im = engine::total_order_im(s);
    let mut coins: Vec<CoinView> = Vec::new();
    for p in &s.positions {
        let mark = s.mark(p);
        if p.is_linear() {
            upnl += super::model::pnl(p, mark, p.size);
        } else {
            let value = p.size * mark;
            let locked = engine::locked_coins(s, &p.category, &p.symbol);
            spot_value += value;
            coins.push(CoinView {
                coin: p.base.clone(),
                wallet_balance: str_of(p.size),
                equity: str_of(p.size),
                usd_value: money(value),
                avg_price: Some(str_of(p.avg_price)),
                locked: str_of(locked),
                free: Some(str_of((p.size - locked).max(Decimal::ZERO))),
            });
        }
    }
    let usdt = CoinView {
        coin: "USDT".to_string(),
        wallet_balance: money(a.balance),
        equity: money(a.balance + upnl),
        usd_value: money(a.balance + upnl),
        avg_price: None,
        locked: money(order_im),
        free: None,
    };
    coins.insert(0, usdt);
    BalanceView {
        demo: true,
        starting_balance: money(rules::starting_balance()),
        total_equity: money(a.balance + spot_value + upnl),
        total_wallet_balance: money(a.balance + spot_value),
        total_available_balance: money(engine::available(s).max(Decimal::ZERO)),
        total_order_im: money(order_im),
        unrealised_pnl: money(upnl),
        coins,
    }
}

/// Open perpetual positions, all or one symbol's.
pub fn positions_of(s: &AccountState, only: Option<&str>) -> Vec<PositionView> {
    s.positions
        .iter()
        .filter(|p| p.is_linear() && only.map(|o| p.symbol == o).unwrap_or(true))
        .map(|p| describe_position(p, s.mark(p)))
        .collect()
}

/// The open orders in a category, all or one symbol's, newest first, 50 at most.
pub fn open_orders_of(s: &AccountState, category: &str, only: Option<&str>) -> Vec<OrderView> {
    let mut list: Vec<usize> = s
        .open
        .iter()
        .copied()
        .filter(|&i| {
            s.orders[i].category == category
                && only.map(|o| s.orders[i].symbol == o).unwrap_or(true)
        })
        .collect();
    list.sort_by(|&a, &b| engine::newest_first(&s.orders[a], &s.orders[b]));
    list.into_iter()
        .take(rules::OPEN_LIST)
        .map(|i| describe_order(&s.orders[i]))
        .collect()
}
