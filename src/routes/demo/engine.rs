//! The demo account's rules, free of storage and I/O: placing an order, filling at a price (perpetual and
//! spot), and `process` (resting orders, take profit / stop loss and liquidation along the price path). A port
//! of the private methods of `DemoTradingService.java`; see the header comment of `mod.rs` for the rules.
//!
//! Everything works on an `AccountState` loaded under the account lock. Instead of saving rows as it goes (as
//! the JPA code did), the engine marks what changed (`dirty`, `deleted`) and the service writes it afterwards
//! in one go (deletes first, so a position closed and reopened in one run never clashes with the unique
//! user/category/symbol constraint). Orders live in one arena (`orders`); `open` lists the indexes of the open
//! ones, in the order Java's list kept them.

use std::cmp::Ordering;
use std::collections::{BTreeMap, BTreeSet, HashMap};

use chrono::{DateTime, Duration, Utc};
use rust_decimal::Decimal;

use super::model::{liq_price, margin, pnl, Account, Order, Position};
use super::rules::{
    self, divide, scaled, BUY, CANCELLED, FILLED, NEW, POST_ONLY, REJECTED, SELL, SIDES,
};
use crate::market::{market_key, Instrument, MarketData, Quote, LINEAR};

/// The quotes (and market rules) read before the lock, by market key ("linear:BTCUSDT"). A market missing
/// here had no live price this time.
#[derive(Clone, Debug, Default)]
pub struct Prices {
    pub quotes: HashMap<String, Quote>,
    pub markets: HashMap<String, Instrument>,
}

impl Prices {
    pub fn quote(&self, category: &str, symbol: &str) -> Option<&Quote> {
        self.quotes.get(&market_key(category, symbol))
    }

    pub fn insert(&mut self, inst: Instrument, quote: Quote) {
        let key = market_key(&inst.category, &inst.symbol);
        self.quotes.insert(key.clone(), quote);
        self.markets.insert(key, inst);
    }

    /// The market's base coin (BTC for BTCUSDT).
    fn base(&self, category: &str, symbol: &str) -> String {
        match self.markets.get(&market_key(category, symbol)) {
            Some(m) => m.base.clone(),
            None => symbol
                .strip_suffix("USDT")
                .filter(|b| !b.is_empty())
                .unwrap_or(symbol)
                .to_string(),
        }
    }
}

/// A checked order request (`Ticket`).
#[derive(Clone, Debug)]
pub struct Ticket {
    pub category: String,
    pub symbol: String,
    pub side: String,
    pub qty: Decimal,
    pub leverage: i32,
    pub limit: bool,
    pub price: Option<Decimal>,
    pub time_in_force: Option<String>,
    pub reduce_only: bool,
    pub take_profit: Option<Decimal>,
    pub stop_loss: Option<Decimal>,
    pub market: Instrument,
}

/// An account as `process` leaves it: positions, open orders and the last prices read.
pub struct AccountState {
    pub account: Account,
    orig_balance: Decimal,
    pub positions: Vec<Position>,
    /// Ids of positions removed this run (to delete).
    pub deleted: Vec<i64>,
    /// Every order this run looked at or made.
    pub orders: Vec<Order>,
    /// Indexes into `orders` of the open (New) ones.
    pub open: Vec<usize>,
    /// The last price per market key (live, else last good).
    pub marks: HashMap<String, Decimal>,
    /// Perpetual positions' symbols with no price at all this run: nothing that takes funds fills or is placed.
    pub unpriced: BTreeSet<String>,
    pub now: DateTime<Utc>,
    changes: i64,
}

impl AccountState {
    /// The state of a locked account with its positions (by id) and open orders (by id), loaded at `now`.
    pub fn new(
        account: Account,
        positions: Vec<Position>,
        open_orders: Vec<Order>,
        now: DateTime<Utc>,
    ) -> AccountState {
        let orig_balance = account.balance;
        let mut orders = Vec::with_capacity(open_orders.len());
        let mut open = Vec::with_capacity(open_orders.len());
        for mut o in open_orders {
            o.dirty = false;
            o.saved = true;
            open.push(orders.len());
            orders.push(o);
        }
        let positions = positions
            .into_iter()
            .map(|mut p| {
                p.dirty = false;
                p.touched = false;
                p
            })
            .collect();
        AccountState {
            account,
            orig_balance,
            positions,
            deleted: Vec::new(),
            orders,
            open,
            marks: HashMap::new(),
            unpriced: BTreeSet::new(),
            now,
            changes: 0,
        }
    }

    /// True when the balance changed since it was loaded (or last written).
    pub fn balance_changed(&self) -> bool {
        self.account.balance != self.orig_balance
    }

    /// The balance was written.
    pub fn mark_balance_written(&mut self) {
        self.orig_balance = self.account.balance;
    }

    /// The index of the position in a market.
    pub fn position_idx(&self, category: &str, symbol: &str) -> Option<usize> {
        self.positions
            .iter()
            .position(|p| p.category == category && p.symbol == symbol)
    }

    pub fn position(&self, category: &str, symbol: &str) -> Option<&Position> {
        self.position_idx(category, symbol)
            .map(|i| &self.positions[i])
    }

    /// The open orders of a market (arena indexes), in list order.
    pub fn open_of(&self, category: &str, symbol: &str) -> Vec<usize> {
        self.open
            .iter()
            .copied()
            .filter(|&i| self.orders[i].category == category && self.orders[i].symbol == symbol)
            .collect()
    }

    /// The position's last price this run, else its entry price.
    pub fn mark(&self, p: &Position) -> Decimal {
        match self.marks.get(&market_key(&p.category, &p.symbol)) {
            Some(m) => *m,
            None => p.avg_price,
        }
    }

    /// The time of the next order change in this run: now plus one microsecond per change.
    pub fn stamp(&mut self) -> DateTime<Utc> {
        self.changes += 1;
        self.now + Duration::microseconds(self.changes)
    }
}

/// A position's side, size and leverage (what `orderIM` needs; also the throwaway result of `afterFill`).
#[derive(Clone, Debug)]
pub struct Held {
    pub side: String,
    pub size: Decimal,
    pub leverage: i32,
}

impl Held {
    fn of(p: &Position) -> Held {
        Held {
            side: p.side.clone(),
            size: p.size,
            leverage: p.leverage,
        }
    }
}

/// Something the price has crossed: a resting order (rank 0), a take profit / stop loss (1), a liquidation (2).
#[derive(Clone, Debug)]
struct Event {
    rank: i32,
    price: Decimal,
    order: Option<usize>,
    kind: &'static str,
}

fn linear(category: &str) -> bool {
    category == LINEAR
}

// ---- reading the account -----------------------------------------------------------------------------------

/// Wallet balance plus unrealised profit and loss, minus the margin of open perpetual positions and the margin
/// held for open orders.
pub fn available(s: &AccountState) -> Decimal {
    let mut v = s.account.balance;
    for p in &s.positions {
        if p.is_linear() {
            v = v + pnl(p, s.mark(p), p.size) - margin(p, p.size);
        }
    }
    v.saturating_sub(total_order_im(s))
}

/// The margin held for all open orders, market by market.
pub fn total_order_im(s: &AccountState) -> Decimal {
    let mut markets: Vec<(String, Vec<usize>)> = Vec::new();
    for &i in &s.open {
        let o = &s.orders[i];
        let key = market_key(&o.category, &o.symbol);
        match markets.iter_mut().find(|(k, _)| *k == key) {
            Some((_, list)) => list.push(i),
            None => markets.push((key, vec![i])),
        }
    }
    let mut total = Decimal::ZERO;
    for (_, list) in markets {
        let first = &s.orders[list[0]];
        let held = s.position(&first.category, &first.symbol).map(Held::of);
        let refs: Vec<&Order> = list.iter().map(|&i| &s.orders[i]).collect();
        total = total.saturating_add(order_im(&first.category, held.as_ref(), &refs).0);
    }
    total
}

/// The margin held for one market's open orders, and each order's opening part (aligned with `list`).
/// Spot: the buy orders' value plus fee. Perpetual: per side, initial margin of the part of each order that
/// would open a position plus a taker fee on all of it; on the side opposite the position the orders close it
/// first (in fill priority; the position less what reduce-only orders already close). Both sides can't open at
/// once, so the larger side counts. Sums that pass `Decimal::MAX` stop there (Java's BigDecimal never overflowed;
/// such a cost is still bigger than any balance, so every funds check decides the same).
pub fn order_im(category: &str, held: Option<&Held>, list: &[&Order]) -> (Decimal, Vec<Decimal>) {
    let mut parts = vec![Decimal::ZERO; list.len()];
    if !linear(category) {
        let mut v = Decimal::ZERO;
        for (i, o) in list.iter().enumerate() {
            if o.side == BUY {
                let cost = o
                    .qty
                    .saturating_mul(o.price.unwrap_or(Decimal::ZERO))
                    .saturating_mul(Decimal::ONE + rules::spot_fee());
                v = v.saturating_add(cost);
            }
            parts[i] = o.qty;
        }
        return (scaled(v), parts);
    }
    let closing_orders: Decimal = list
        .iter()
        .filter(|o| o.is_reduce_only())
        .map(|o| o.qty)
        .sum();
    let mut worst = Decimal::ZERO;
    for side in SIDES {
        let netted = held.map(|h| h.side != side).unwrap_or(false);
        let mut credit = match held {
            Some(h) if netted => (h.size - closing_orders).max(Decimal::ZERO),
            _ => Decimal::ZERO,
        };
        let mut cost = Decimal::ZERO;
        let mut mine: Vec<usize> = (0..list.len())
            .filter(|&i| !list[i].is_reduce_only() && list[i].side == side)
            .collect();
        mine.sort_by(|&a, &b| fill_priority(list[a], list[b]));
        for i in mine {
            let o = list[i];
            let lev = match held {
                Some(h) if !netted => h.leverage,
                _ => o.lev(),
            };
            let price = o.price.unwrap_or(Decimal::ZERO);
            let value = o.qty.saturating_mul(price);
            let open = (o.qty - credit).max(Decimal::ZERO);
            credit = (credit - o.qty).max(Decimal::ZERO);
            cost = cost
                .saturating_add(divide(open.saturating_mul(price), lev))
                .saturating_add(value.saturating_mul(rules::perp_fee()));
            parts[i] = open;
        }
        worst = worst.max(cost);
    }
    (scaled(worst), parts)
}

/// Coins held in the spot market less those locked in open sell orders.
pub fn free_coins(s: &AccountState, category: &str, symbol: &str) -> Decimal {
    let held = s
        .position(category, symbol)
        .map(|p| p.size)
        .unwrap_or(Decimal::ZERO);
    held - locked_coins(s, category, symbol)
}

pub fn locked_coins(s: &AccountState, category: &str, symbol: &str) -> Decimal {
    s.open_of(category, symbol)
        .into_iter()
        .filter(|&i| s.orders[i].side == SELL)
        .map(|i| s.orders[i].qty)
        .sum()
}

/// Ids compare with "no id yet" last (`Comparator.nullsLast`).
fn cmp_ids(a: Option<i64>, b: Option<i64>) -> Ordering {
    match (a, b) {
        (Some(x), Some(y)) => x.cmp(&y),
        (Some(_), None) => Ordering::Less,
        (None, Some(_)) => Ordering::Greater,
        (None, None) => Ordering::Equal,
    }
}

/// Sells by price low to high, buys high to low; then the oldest first.
pub fn fill_priority(x: &Order, y: &Order) -> Ordering {
    if x.side == y.side {
        let c = x
            .price
            .unwrap_or(Decimal::ZERO)
            .cmp(&y.price.unwrap_or(Decimal::ZERO));
        if c != Ordering::Equal {
            return if x.side == BUY { c.reverse() } else { c };
        }
    }
    let c = x.created_at.cmp(&y.created_at);
    if c != Ordering::Equal {
        return c;
    }
    cmp_ids(x.id, y.id)
}

/// Newest first: by creation time, then id (no id yet counting as the newest).
pub fn newest_first(x: &Order, y: &Order) -> Ordering {
    x.created_at
        .cmp(&y.created_at)
        .then_with(|| cmp_ids(x.id, y.id))
        .reverse()
}

/// Whether filling an order would take funds: a spot buy, or a perpetual order that is not reduce-only and
/// goes beyond closing the position held.
pub fn takes_funds(
    s: &AccountState,
    category: &str,
    symbol: &str,
    side: &str,
    qty: Decimal,
    reduce_only: bool,
) -> bool {
    if !linear(category) {
        return side == BUY;
    }
    if reduce_only {
        return false;
    }
    match s.position(category, symbol) {
        None => true,
        Some(h) => h.side == side || qty > h.size,
    }
}

// ---- changing the account ----------------------------------------------------------------------------------

/// A new order row of this run (not saved yet).
fn new_order(
    s: &mut AccountState,
    category: &str,
    symbol: &str,
    side: &str,
    order_type: &str,
    qty: Decimal,
) -> usize {
    let created = s.stamp();
    let o = Order {
        id: None,
        user_id: s.account.user_id,
        order_id: format!("demo-{}", uuid::Uuid::new_v4().simple()),
        category: category.to_string(),
        symbol: symbol.to_string(),
        side: side.to_string(),
        order_type: order_type.to_string(),
        qty,
        filled_qty: Decimal::ZERO,
        avg_price: None,
        value: Decimal::ZERO,
        fee: Decimal::ZERO,
        realised_pnl: Decimal::ZERO,
        status: NEW.to_string(),
        reject_reason: None,
        created_at: created,
        updated_at: None,
        price: None,
        time_in_force: None,
        reduce_only: None,
        leverage: None,
        take_profit: None,
        stop_loss: None,
        stop_order_type: None,
        trigger_price: None,
        dirty: false,
        saved: false,
    };
    s.orders.push(o);
    s.orders.len() - 1
}

fn save_order(s: &mut AccountState, oi: usize) {
    let o = &mut s.orders[oi];
    o.dirty = true;
    o.saved = true;
}

fn save_position(s: &mut AccountState, pi: usize) {
    s.positions[pi].dirty = true;
}

/// A position changed by this run: updatedAt is the run's time, and the run's quotes still apply to it.
fn touch(s: &mut AccountState, pi: usize) {
    let now = s.now;
    let p = &mut s.positions[pi];
    p.updated_at = Some(now);
    p.touched = true;
}

fn remove_position(s: &mut AccountState, pi: usize) {
    let p = s.positions.remove(pi);
    if let Some(id) = p.id {
        s.deleted.push(id);
    }
}

/// A status change; a row made in this run (not saved yet) keeps updatedAt = createdAt.
fn finish(s: &mut AccountState, oi: usize, status: &str, why: Option<&str>) {
    let stamp = if s.orders[oi].saved {
        s.stamp()
    } else {
        s.orders[oi].created_at
    };
    let o = &mut s.orders[oi];
    o.status = status.to_string();
    o.reject_reason = why.map(|w| w.to_string());
    o.updated_at = Some(stamp);
}

fn fill(
    s: &mut AccountState,
    oi: usize,
    price: Decimal,
    value: Decimal,
    fee: Decimal,
    realised: Decimal,
) {
    {
        let o = &mut s.orders[oi];
        o.filled_qty = o.qty;
        o.avg_price = Some(price);
        o.value = scaled(value);
        o.fee = fee;
        o.realised_pnl = realised;
    }
    finish(s, oi, FILLED, None);
}

fn reject(s: &mut AccountState, oi: usize, why: &str) {
    finish(s, oi, REJECTED, Some(why));
}

/// Cancels an order (`why` may be none) and takes it off the open list.
pub fn cancel(s: &mut AccountState, oi: usize, why: Option<&str>) {
    finish(s, oi, CANCELLED, why);
    save_order(s, oi);
    s.open.retain(|&i| i != oi);
}

fn cancel_reduce_only(s: &mut AccountState, category: &str, symbol: &str, why: &str) {
    for oi in s.open_of(category, symbol) {
        if s.orders[oi].is_reduce_only() {
            cancel(s, oi, Some(why));
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn new_position(
    user_id: i64,
    category: &str,
    symbol: &str,
    base: &str,
    side: &str,
    qty: Decimal,
    price: Decimal,
    leverage: i32,
) -> Position {
    Position {
        id: None,
        user_id,
        category: category.to_string(),
        symbol: symbol.to_string(),
        base: base.to_string(),
        side: side.to_string(),
        size: qty,
        avg_price: price,
        leverage,
        take_profit: None,
        stop_loss: None,
        tpsl_updated_at: None,
        updated_at: None,
        dirty: false,
        touched: false,
    }
}

/// `(size × avg + value) / (size + qty)`, 10 decimals HALF_UP.
fn averaged(size: Decimal, avg: Decimal, value: Decimal, new_size: Decimal) -> Decimal {
    if new_size.is_zero() {
        return avg;
    }
    scaled((size * avg + value) / new_size)
}

/// Fills order `oi` in full at `price` on its perpetual market (fee rate `fee_rate`), opening a new position
/// with `leverage`; answers why not (short of funds: the order is left untouched) or `None` once filled.
/// Applies the order's TP/SL to the position it leaves and cancels the reduce-only orders of a position it
/// closes or flips.
#[allow(clippy::too_many_arguments)]
fn perp(
    s: &mut AccountState,
    base: &str,
    oi: usize,
    price: Decimal,
    fee_rate: Decimal,
    leverage: i32,
    available: Decimal,
    short_of_funds: &str,
) -> Option<String> {
    let (category, symbol, side, qty, o_tp, o_sl) = {
        let o = &s.orders[oi];
        (
            o.category.clone(),
            o.symbol.clone(),
            o.side.clone(),
            o.qty,
            o.take_profit,
            o.stop_loss,
        )
    };
    let held = s.position_idx(&category, &symbol);
    let value = match qty.checked_mul(price) {
        Some(v) => v,
        None => return Some(short_of_funds.to_string()), // far beyond any balance
    };
    let fee = scaled(value * fee_rate);
    let adding = held.map(|h| s.positions[h].side == side).unwrap_or(false);
    let closing = match held {
        Some(h) if !adding => qty.min(s.positions[h].size),
        _ => Decimal::ZERO,
    };
    let opening = qty - closing;
    let lev = match held {
        Some(h) if adding => s.positions[h].leverage,
        _ => leverage,
    };

    if opening > Decimal::ZERO {
        let need = divide(opening * price, lev).saturating_add(fee);
        let freed = match held {
            Some(h) if closing > Decimal::ZERO => margin(&s.positions[h], closing),
            _ => Decimal::ZERO,
        };
        if need > available + freed {
            return Some(short_of_funds.to_string());
        }
    }
    let realised = match held {
        Some(h) if closing > Decimal::ZERO => pnl(&s.positions[h], price, closing),
        _ => Decimal::ZERO,
    };
    s.account.balance = s.account.balance + realised - fee;

    let mut left: Option<usize> = None; // the position on the order's side it leaves, if any
    let mut ended = false; // the old position closed in full or flipped
    match held {
        None => {
            let p = new_position(
                s.account.user_id,
                &category,
                &symbol,
                base,
                &side,
                qty,
                price,
                lev,
            );
            s.positions.push(p);
            let pi = s.positions.len() - 1;
            touch(s, pi);
            save_position(s, pi);
            left = Some(pi);
        }
        Some(h) if adding => {
            let size = s.positions[h].size + qty;
            let avg = averaged(s.positions[h].size, s.positions[h].avg_price, value, size);
            s.positions[h].avg_price = avg;
            s.positions[h].size = size;
            touch(s, h);
            save_position(s, h);
            left = Some(h);
        }
        Some(h) if closing < s.positions[h].size => {
            s.positions[h].size -= closing;
            touch(s, h);
            save_position(s, h);
        }
        Some(h) if opening > Decimal::ZERO => {
            let now = s.now;
            {
                let p = &mut s.positions[h];
                p.side = side.clone();
                p.size = opening;
                p.avg_price = price;
                p.leverage = leverage;
            }
            touch(s, h);
            {
                let p = &mut s.positions[h];
                if p.take_profit.is_some() || p.stop_loss.is_some() {
                    p.take_profit = None;
                    p.stop_loss = None;
                    p.tpsl_updated_at = Some(now);
                }
            }
            save_position(s, h);
            left = Some(h);
            ended = true;
        }
        Some(h) => {
            remove_position(s, h);
            ended = true;
        }
    }
    if let Some(pi) = left {
        if o_tp.is_some() || o_sl.is_some() {
            let now = s.now;
            let p = &mut s.positions[pi];
            if o_tp.is_some() {
                p.take_profit = o_tp;
            }
            if o_sl.is_some() {
                p.stop_loss = o_sl;
            }
            p.tpsl_updated_at = Some(now);
            p.dirty = true;
        }
    }
    fill(s, oi, price, value, fee, realised);
    if ended {
        cancel_reduce_only(s, &category, &symbol, "Position closed");
    }
    None
}

/// Fills order `oi` at `price` on its spot market, or answers why not: USDT short (buy) or coins not free (sell).
#[allow(clippy::too_many_arguments)]
fn spot(
    s: &mut AccountState,
    base: &str,
    oi: usize,
    price: Decimal,
    fee_rate: Decimal,
    available: Decimal,
    free: Decimal,
    short_of_usdt: &str,
) -> Option<String> {
    let (category, symbol, side, qty) = {
        let o = &s.orders[oi];
        (o.category.clone(), o.symbol.clone(), o.side.clone(), o.qty)
    };
    let held = s.position_idx(&category, &symbol);
    let value = match qty.checked_mul(price) {
        Some(v) => v,
        // far beyond any balance or holding
        None if side == BUY => return Some(short_of_usdt.to_string()),
        None => return Some(format!("Insufficient {base}")),
    };
    let fee = scaled(value * fee_rate);
    if side == BUY {
        if value.saturating_add(fee) > available {
            return Some(short_of_usdt.to_string());
        }
        s.account.balance = s.account.balance - value - fee;
        match held {
            None => {
                let p = new_position(
                    s.account.user_id,
                    &category,
                    &symbol,
                    base,
                    BUY,
                    qty,
                    price,
                    1,
                );
                s.positions.push(p);
                let pi = s.positions.len() - 1;
                touch(s, pi);
                save_position(s, pi);
            }
            Some(h) => {
                let size = s.positions[h].size + qty;
                let avg = averaged(s.positions[h].size, s.positions[h].avg_price, value, size);
                s.positions[h].avg_price = avg;
                s.positions[h].size = size;
                touch(s, h);
                save_position(s, h);
            }
        }
        fill(s, oi, price, value, fee, Decimal::ZERO);
        return None;
    }
    let h = match held {
        Some(h) if free >= qty => h,
        _ => return Some(format!("Insufficient {base}")),
    };
    let realised = scaled((price - s.positions[h].avg_price) * qty);
    s.account.balance = s.account.balance + value - fee;
    s.positions[h].size -= qty;
    if s.positions[h].size.is_zero() {
        remove_position(s, h);
    } else {
        touch(s, h);
        save_position(s, h);
    }
    fill(s, oi, price, value, fee, realised);
    None
}

/// Places a checked order against the live quote `q` (`place`): answers the order's arena index. The order is
/// Filled, New (resting, on the open list), Cancelled (post-only) or Rejected, and always saved.
pub fn place(s: &mut AccountState, t: &Ticket, q: &Quote) -> usize {
    let perp_market = linear(&t.category);
    let oi = new_order(
        s,
        &t.category,
        &t.symbol,
        &t.side,
        if t.limit { "Limit" } else { "Market" },
        t.qty,
    );
    {
        let o = &mut s.orders[oi];
        if perp_market {
            o.reduce_only = Some(t.reduce_only);
            o.leverage = if t.reduce_only {
                None
            } else {
                Some(t.leverage)
            };
            o.take_profit = t.take_profit;
            o.stop_loss = t.stop_loss;
        }
        if t.limit {
            o.price = t.price;
            o.time_in_force = t.time_in_force.clone();
        }
    }
    let held = s.position_idx(&t.category, &t.symbol);
    let held_size = held.map(|h| s.positions[h].size);
    if t.reduce_only && held.map(|h| s.positions[h].side == t.side).unwrap_or(true) {
        reject(s, oi, "Reduce-only: no position to reduce");
        save_order(s, oi);
        return oi;
    }
    let buy = t.side == BUY;
    let limit_price = t.price.unwrap_or(Decimal::ZERO);
    let marketable = !t.limit
        || if buy {
            limit_price >= q.ask
        } else {
            limit_price <= q.bid
        };
    if marketable && t.time_in_force.as_deref() == Some(POST_ONLY) {
        finish(
            s,
            oi,
            CANCELLED,
            Some("Post-only order would have filled immediately"),
        );
        save_order(s, oi);
        return oi;
    }
    if marketable {
        if t.reduce_only {
            if let Some(size) = held_size {
                let o = &mut s.orders[oi];
                o.qty = o.qty.min(size);
            }
        }
        let price = q.fill(&t.side);
        let refused = if perp_market {
            let avail = available(s);
            perp(
                s,
                &t.market.base,
                oi,
                price,
                rules::perp_fee(),
                t.leverage,
                avail,
                "Insufficient available balance",
            )
        } else {
            let avail = available(s);
            let free = free_coins(s, &t.category, &t.symbol);
            spot(
                s,
                &t.market.base,
                oi,
                price,
                rules::spot_fee(),
                avail,
                free,
                "Insufficient balance",
            )
        };
        if let Some(why) = refused {
            reject(s, oi, &why);
        }
        save_order(s, oi);
        return oi;
    }
    let mut refused: Option<String> = None;
    if t.reduce_only {
        let closing: Decimal = s
            .open_of(&t.category, &t.symbol)
            .into_iter()
            .filter(|&i| s.orders[i].is_reduce_only())
            .map(|i| s.orders[i].qty)
            .sum();
        let room = held_size.unwrap_or(Decimal::ZERO) - closing;
        if room <= Decimal::ZERO {
            refused = Some("Reduce-only: no position to reduce".to_string());
        } else {
            let o = &mut s.orders[oi];
            o.qty = o.qty.min(room);
        }
    } else if perp_market {
        let before = s.open_of(&t.category, &t.symbol);
        let held_view = held.map(|h| Held::of(&s.positions[h]));
        let before_refs: Vec<&Order> = before.iter().map(|&i| &s.orders[i]).collect();
        let mut after_refs = before_refs.clone();
        after_refs.push(&s.orders[oi]);
        let (im_after, parts) = order_im(&t.category, held_view.as_ref(), &after_refs);
        let (im_before, _) = order_im(&t.category, held_view.as_ref(), &before_refs);
        let extra = im_after - im_before;
        let opening = parts.last().copied().unwrap_or(Decimal::ZERO);
        if opening > Decimal::ZERO && extra > available(s) {
            refused = Some("Insufficient available balance".to_string());
        }
    } else if buy {
        let cost = t
            .qty
            .saturating_mul(limit_price)
            .saturating_mul(Decimal::ONE + rules::spot_fee());
        if cost > available(s) {
            refused = Some("Insufficient available balance".to_string());
        }
    } else if t.qty > free_coins(s, &t.category, &t.symbol) {
        refused = Some(format!("Insufficient {}", t.market.base));
    }
    if let Some(why) = refused {
        reject(s, oi, &why);
        save_order(s, oi);
        return oi;
    }
    finish(s, oi, NEW, None);
    save_order(s, oi);
    s.open.push(oi);
    oi
}

// ---- process: resting orders, TP/SL and liquidation ----------------------------------------------------------

/// Brings the account up to date with the quotes: fills the resting orders the price has reached, closes
/// positions at their take profit / stop loss, liquidates. Per market (by category, then symbol; a market
/// without a live quote is skipped) the crossed event farthest from the last price goes first (ties: orders in
/// fill priority, then TP/SL, then liquidation), then the state is looked at again, until nothing is crossed.
/// Markets without a live quote are valued at their last good price (`market.last_good`); nothing fills,
/// closes or is liquidated at it.
pub fn process(s: &mut AccountState, prices: &Prices, market: &dyn MarketData) {
    let mut markets: BTreeMap<String, (String, String)> = BTreeMap::new();
    for p in &s.positions {
        markets.insert(
            format!("{}\u{0}{}", p.category, p.symbol),
            (p.category.clone(), p.symbol.clone()),
        );
    }
    for &i in &s.open {
        let o = &s.orders[i];
        markets.insert(
            format!("{}\u{0}{}", o.category, o.symbol),
            (o.category.clone(), o.symbol.clone()),
        );
    }
    // every mark first: a fill's funds check values the later markets too
    for (category, symbol) in markets.values() {
        let q: Option<Quote> = match prices.quote(category, symbol) {
            Some(q) => Some(q.clone()),
            None => market.last_good(category, symbol),
        };
        match q {
            Some(q) => {
                s.marks.insert(market_key(category, symbol), q.last);
            }
            None => {
                if linear(category) && s.position(category, symbol).is_some() {
                    s.unpriced.insert(symbol.clone());
                }
            }
        }
    }
    for (category, symbol) in markets.values() {
        let q = match prices.quote(category, symbol) {
            Some(q) => q.clone(),
            None => continue,
        };
        while let Some(e) = next_event(s, category, symbol, &q) {
            match e.kind {
                "Limit" => {
                    if let Some(oi) = e.order {
                        fill_resting(s, oi, prices);
                    }
                }
                "Liquidation" => {
                    if let Some(pi) = s.position_idx(category, symbol) {
                        liquidate(s, pi, e.price);
                    }
                }
                kind => {
                    if let Some(pi) = s.position_idx(category, symbol) {
                        close_at(s, pi, e.price, kind);
                    }
                }
            }
        }
    }
}

/// The crossed event the price reached first in the market, or `None` when nothing is crossed.
fn next_event(s: &AccountState, category: &str, symbol: &str, q: &Quote) -> Option<Event> {
    let last = q.last;
    let mut crossed: Vec<Event> = Vec::new();
    if let Some(p) = s.position(category, symbol) {
        // a position whose side, size or entry changed after this price was read is neither liquidated nor
        // closed by it, unless this very run changed it: the run works through the price path that quote shows
        let fresh_enough = match (q.at, p.updated_at) {
            (None, _) | (_, None) => true,
            (Some(at), Some(updated)) => p.touched || updated <= at,
        };
        if p.is_linear() && fresh_enough {
            let long = p.is_long();
            let liq = liq_price(p);
            if (long && last <= liq) || (!long && last >= liq) {
                crossed.push(Event {
                    rank: 2,
                    price: liq,
                    order: None,
                    kind: "Liquidation",
                });
            }
            let tpsl_fresh = match (q.at, p.tpsl_updated_at) {
                (None, _) | (_, None) => true,
                (Some(at), Some(updated)) => updated <= at,
            };
            if tpsl_fresh {
                if let Some(tp) = p.take_profit {
                    if (long && last >= tp) || (!long && last <= tp) {
                        crossed.push(Event {
                            rank: 1,
                            price: tp,
                            order: None,
                            kind: "TakeProfit",
                        });
                    }
                }
                if let Some(sl) = p.stop_loss {
                    if (long && last <= sl) || (!long && last >= sl) {
                        crossed.push(Event {
                            rank: 1,
                            price: sl,
                            order: None,
                            kind: "StopLoss",
                        });
                    }
                }
            }
        }
    }
    for oi in s.open_of(category, symbol) {
        let o = &s.orders[oi];
        if let Some(at) = q.at {
            if o.created_at > at {
                continue; // placed after this price was read
            }
        }
        if !s.unpriced.is_empty()
            && takes_funds(
                s,
                &o.category,
                &o.symbol,
                &o.side,
                o.qty,
                o.is_reduce_only(),
            )
        {
            continue; // a position has no price, so the funds check can't be trusted: it stays New
        }
        let price = match o.price {
            Some(p) => p,
            None => continue,
        };
        let hit = if o.side == BUY {
            q.ask <= price || last < price
        } else {
            q.bid >= price || last > price
        };
        if hit {
            crossed.push(Event {
                rank: 0,
                price,
                order: Some(oi),
                kind: "Limit",
            });
        }
    }
    let compare = |x: &Event, y: &Event| -> Ordering {
        let c = (x.price - last).abs().cmp(&(y.price - last).abs());
        if c != Ordering::Equal {
            return c.reverse();
        }
        let c = x.rank.cmp(&y.rank);
        match (c, x.order, y.order) {
            (Ordering::Equal, Some(a), Some(b)) => fill_priority(&s.orders[a], &s.orders[b]),
            _ => c,
        }
    };
    let mut best: Option<Event> = None;
    for e in crossed {
        best = match best {
            None => Some(e),
            Some(b) => {
                if compare(&b, &e) == Ordering::Greater {
                    Some(e)
                } else {
                    Some(b)
                }
            }
        };
    }
    best
}

/// The side, size and leverage the perpetual position would have once order `o` filled in full (`None`: no
/// position), for `order_im`.
fn after_fill(held: Option<&Held>, o: &Order) -> Option<Held> {
    let mut side = o.side.clone();
    let mut size = o.qty;
    let mut lev = o.lev();
    if let Some(h) = held {
        if h.side == side {
            size = h.size + size;
            lev = h.leverage;
        } else {
            match h.size.cmp(&size) {
                Ordering::Equal => return None,
                Ordering::Greater => {
                    side = h.side.clone();
                    size = h.size - size;
                    lev = h.leverage;
                }
                Ordering::Less => {
                    size -= h.size;
                }
            }
        }
    }
    Some(Held {
        side,
        size,
        leverage: lev,
    })
}

/// A resting order the price reached: fills in full at its price as a maker, or is cancelled.
fn fill_resting(s: &mut AccountState, oi: usize, prices: &Prices) {
    s.open.retain(|&i| i != oi); // the funds check counts the other orders only
    let (category, symbol, side) = {
        let o = &s.orders[oi];
        (o.category.clone(), o.symbol.clone(), o.side.clone())
    };
    let base = prices.base(&category, &symbol);
    let price = s.orders[oi].price.unwrap_or(Decimal::ZERO);
    let refused = if linear(&category) {
        let held = s.position_idx(&category, &symbol);
        if s.orders[oi].is_reduce_only() {
            match held {
                Some(h) if s.positions[h].side != side => {
                    let size = s.positions[h].size;
                    let o = &mut s.orders[oi];
                    o.qty = o.qty.min(size);
                }
                _ => {
                    cancel(s, oi, Some("Position closed"));
                    return;
                }
            }
        }
        let mut avail = available(s);
        if !s.orders[oi].is_reduce_only() {
            // the market's other orders are held against the position this fill leaves, not the one before it:
            // a bracket's other side may only close the position once this side has filled
            let others = s.open_of(&category, &symbol);
            let refs: Vec<&Order> = others.iter().map(|&i| &s.orders[i]).collect();
            let held_view = held.map(|h| Held::of(&s.positions[h]));
            let after = after_fill(held_view.as_ref(), &s.orders[oi]);
            avail = avail
                .saturating_add(order_im(&category, held_view.as_ref(), &refs).0)
                .saturating_sub(order_im(&category, after.as_ref(), &refs).0);
        }
        let lev = s.orders[oi].lev();
        perp(
            s,
            &base,
            oi,
            price,
            rules::perp_maker_fee(),
            lev,
            avail,
            "Insufficient available balance",
        )
    } else {
        let avail = available(s);
        let free = free_coins(s, &category, &symbol);
        spot(
            s,
            &base,
            oi,
            price,
            rules::spot_fee(),
            avail,
            free,
            "Insufficient available balance",
        )
    };
    match refused {
        Some(why) => cancel(s, oi, Some(why.as_str())),
        None => save_order(s, oi),
    }
}

/// Closes the whole position at its take profit / stop loss price, as a taker.
fn close_at(s: &mut AccountState, pi: usize, trigger: Decimal, kind: &str) {
    let p = s.positions[pi].clone();
    let qty = p.size;
    let value = qty * trigger;
    let fee = scaled(value * rules::perp_fee());
    let realised = pnl(&p, trigger, qty);
    s.account.balance = s.account.balance + realised - fee;
    let side = if p.is_long() { SELL } else { BUY };
    let oi = new_order(s, &p.category, &p.symbol, side, "Market", qty);
    {
        let o = &mut s.orders[oi];
        o.reduce_only = Some(true);
        o.stop_order_type = Some(kind.to_string());
        o.trigger_price = Some(trigger);
    }
    fill(s, oi, trigger, value, fee, realised);
    save_order(s, oi);
    remove_position(s, pi);
    cancel_reduce_only(s, &p.category, &p.symbol, "Position closed");
}

/// Closes the position at its liquidation price with the loss, no fee; cancels its reduce-only orders and the
/// orders that would add to it.
fn liquidate(s: &mut AccountState, pi: usize, liq: Decimal) {
    let p = s.positions[pi].clone();
    let realised = pnl(&p, liq, p.size);
    s.account.balance += realised;
    let side = if p.is_long() { SELL } else { BUY };
    let oi = new_order(s, &p.category, &p.symbol, side, "Liquidation", p.size);
    fill(s, oi, liq, p.size * liq, Decimal::ZERO, realised);
    save_order(s, oi);
    remove_position(s, pi);
    for other in s.open_of(&p.category, &p.symbol) {
        if s.orders[other].is_reduce_only() || s.orders[other].side == p.side {
            cancel(s, other, Some("Liquidation"));
        }
    }
}
