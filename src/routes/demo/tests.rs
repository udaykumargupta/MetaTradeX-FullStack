//! The demo account's rules, ported from `DemoTradingServiceTest.java` and `DemoMatcherTest.java`: the
//! service over the in-memory store, a settable clock and the mock market (wrapped to count, delay or
//! synchronise quote calls). `postgres_and_http` runs the main flows against Postgres and through the router
//! when `DATABASE_URL` is set (CI).

use std::collections::{HashMap, HashSet};
use std::str::FromStr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use chrono::{DateTime, TimeZone, Utc};
use rust_decimal::Decimal;
use tokio::sync::Barrier;

use super::engine::Prices;
use super::model::{BalanceView, CoinView, MarketRef, OrderView, PositionView};
use super::service::{CancelAllRequest, Clock, Demo, OrderRequest, TpslRequest, QUOTE_FETCHES};
use super::store::{MemStore, Store};
use crate::error::{AppError, AppResult};
use crate::market::mock::{instrument, MockMarket};
use crate::market::{market_key, Instrument, MarketData, MarketError, Quote, Ticker, LINEAR, SPOT};

const USER: i64 = 7;

fn d(s: &str) -> Decimal {
    Decimal::from_str(s).unwrap()
}

/// Asserts two amounts are equal as numbers ("2.75" == "2.7500").
fn same(want: &str, got: &str) {
    assert_eq!(d(want), d(got), "want {want}, got {got}");
}

/// The message of a 400.
fn refusal<T: std::fmt::Debug>(r: AppResult<T>) -> String {
    let e = r.expect_err("expected a refusal");
    assert_eq!(
        e.status_code(),
        axum::http::StatusCode::BAD_REQUEST,
        "{e:?}"
    );
    e.message()
}

/// The mock market, counting quote calls per market, optionally slow for some markets, optionally making the
/// quote calls of some markets wait for each other.
struct TestMarket {
    inner: Arc<MockMarket>,
    calls: Mutex<HashMap<String, usize>>,
    slow: Mutex<HashMap<String, Duration>>,
    barrier: Mutex<Option<(Arc<Barrier>, HashSet<String>)>>,
    together: AtomicBool,
}

impl TestMarket {
    fn new(inner: Arc<MockMarket>) -> TestMarket {
        TestMarket {
            inner,
            calls: Mutex::new(HashMap::new()),
            slow: Mutex::new(HashMap::new()),
            barrier: Mutex::new(None),
            together: AtomicBool::new(true),
        }
    }

    fn calls(&self, category: &str, symbol: &str) -> usize {
        let calls = self.calls.lock().unwrap();
        calls
            .get(&market_key(category, symbol))
            .copied()
            .unwrap_or(0)
    }

    fn clear_calls(&self) {
        self.calls.lock().unwrap().clear();
    }
}

#[async_trait]
impl MarketData for TestMarket {
    async fn instrument(&self, category: &str, symbol: &str) -> Result<Instrument, MarketError> {
        self.inner.instrument(category, symbol).await
    }

    async fn quote(&self, category: &str, symbol: &str) -> Result<Quote, MarketError> {
        let key = market_key(category, symbol);
        {
            let mut calls = self.calls.lock().unwrap();
            *calls.entry(key.clone()).or_insert(0) += 1;
        }
        let delay: Option<Duration> = self.slow.lock().unwrap().get(&key).copied();
        if let Some(wait) = delay {
            tokio::time::sleep(wait).await;
        }
        let barrier: Option<Arc<Barrier>> = {
            let b = self.barrier.lock().unwrap();
            match b.as_ref() {
                Some((barrier, keys)) if keys.contains(&key) => Some(barrier.clone()),
                _ => None,
            }
        };
        if let Some(b) = barrier {
            if tokio::time::timeout(Duration::from_secs(2), b.wait())
                .await
                .is_err()
            {
                self.together.store(false, Ordering::SeqCst);
            }
        }
        self.inner.quote(category, symbol).await
    }

    fn last_good(&self, category: &str, symbol: &str) -> Option<Quote> {
        self.inner.last_good(category, symbol)
    }

    async fn ticker(&self, category: &str, symbol: &str) -> Result<Ticker, MarketError> {
        self.inner.ticker(category, symbol).await
    }
}

/// The service with user 7, in-memory rows, a clock the test moves and set prices.
struct H {
    demo: Demo,
    store: Arc<MemStore>,
    mock: Arc<MockMarket>,
    market: Arc<TestMarket>,
    now: Arc<Mutex<DateTime<Utc>>>,
}

impl H {
    fn new() -> H {
        let mock = Arc::new(MockMarket::empty());
        mock.set_instrument(instrument(LINEAR, "BTCUSDT", "BTC", "0.01", 3));
        mock.set_instrument(instrument(SPOT, "BTCUSDT", "BTC", "0.01", 6));
        mock.set_instrument(instrument(LINEAR, "ETHUSDT", "ETH", "0.01", 2));
        let market = Arc::new(TestMarket::new(mock.clone()));
        let store = Arc::new(MemStore::new());
        let now = Arc::new(Mutex::new(
            Utc.with_ymd_and_hms(2026, 12, 29, 10, 0, 0).unwrap(),
        ));
        let clock_now = now.clone();
        let demo = Demo::new(store.clone(), market.clone())
            .with_quote_slots(QUOTE_FETCHES)
            .with_clock(Clock::from_fn(move || *clock_now.lock().unwrap()));
        let h = H {
            demo,
            store,
            mock,
            market,
            now,
        };
        h.price("50000", "50000");
        h.eth_price("3000");
        h
    }

    fn now(&self) -> DateTime<Utc> {
        *self.now.lock().unwrap()
    }

    /// The clock moves on a second.
    fn tick(&self) {
        let mut n = self.now.lock().unwrap();
        *n += chrono::Duration::seconds(1);
    }

    /// BTCUSDT's live quote from now on (both categories): bid, ask, and the last price at the bid.
    fn price(&self, bid: &str, ask: &str) {
        self.quote(bid, ask, bid, None);
    }

    /// BTCUSDT's live quote from now on, with its own last price and read time (`None`: never stale).
    fn quote(&self, bid: &str, ask: &str, last: &str, at: Option<DateTime<Utc>>) {
        for category in [LINEAR, SPOT] {
            self.mock.set_quote_value(
                category,
                "BTCUSDT",
                Quote {
                    bid: d(bid),
                    ask: d(ask),
                    last: d(last),
                    at,
                },
            );
        }
    }

    /// ETHUSDT's live quote from now on: bid, ask and last all at `p`.
    fn eth_price(&self, p: &str) {
        self.mock.set_quote(LINEAR, "ETHUSDT", d(p), d(p), d(p));
    }

    /// ETHUSDT has no live price from now on.
    fn eth_down(&self) {
        self.mock.clear_quote(LINEAR, "ETHUSDT");
    }

    #[allow(clippy::too_many_arguments)]
    async fn place(
        &self,
        category: &str,
        side: &str,
        qty: &str,
        leverage: Option<i32>,
        order_type: Option<&str>,
        price: Option<&str>,
        tif: Option<&str>,
        reduce_only: Option<bool>,
        tp: Option<&str>,
        sl: Option<&str>,
    ) -> AppResult<OrderView> {
        let req = OrderRequest {
            category: Some(category.to_string()),
            symbol: Some("BTCUSDT".to_string()),
            side: Some(side.to_string()),
            qty: Some(qty.to_string()),
            leverage,
            order_type: order_type.map(|s| s.to_string()),
            price: price.map(|s| s.to_string()),
            time_in_force: tif.map(|s| s.to_string()),
            reduce_only,
            take_profit: tp.map(|s| s.to_string()),
            stop_loss: sl.map(|s| s.to_string()),
        };
        self.demo.place_order(USER, Some(req)).await
    }

    async fn try_order(
        &self,
        category: &str,
        side: &str,
        qty: &str,
        leverage: Option<i32>,
    ) -> AppResult<OrderView> {
        self.demo
            .place_order(
                USER,
                Some(OrderRequest::market(
                    category, "BTCUSDT", side, qty, leverage,
                )),
            )
            .await
    }

    async fn order(
        &self,
        category: &str,
        side: &str,
        qty: &str,
        leverage: Option<i32>,
    ) -> OrderView {
        self.try_order(category, side, qty, leverage).await.unwrap()
    }

    async fn eth_order(&self, qty: &str, leverage: Option<i32>) -> OrderView {
        self.demo
            .place_order(
                USER,
                Some(OrderRequest::market(
                    LINEAR, "ETHUSDT", "Buy", qty, leverage,
                )),
            )
            .await
            .unwrap()
    }

    /// A GTC limit order on the perpetual, 10x.
    async fn limit(&self, side: &str, qty: &str, price: &str) -> OrderView {
        self.try_limit(side, qty, price).await.unwrap()
    }

    async fn try_limit(&self, side: &str, qty: &str, price: &str) -> AppResult<OrderView> {
        self.place(
            LINEAR,
            side,
            qty,
            Some(10),
            Some("Limit"),
            Some(price),
            None,
            None,
            None,
            None,
        )
        .await
    }

    async fn reduce_only_limit(&self, side: &str, qty: &str, price: &str) -> OrderView {
        self.place(
            LINEAR,
            side,
            qty,
            None,
            Some("Limit"),
            Some(price),
            None,
            Some(true),
            None,
            None,
        )
        .await
        .unwrap()
    }

    async fn tpsl(&self, tp: Option<&str>, sl: Option<&str>) -> AppResult<PositionView> {
        self.tpsl_of("BTCUSDT", tp, sl).await
    }

    async fn tpsl_of(
        &self,
        symbol: &str,
        tp: Option<&str>,
        sl: Option<&str>,
    ) -> AppResult<PositionView> {
        self.demo
            .set_tpsl(
                USER,
                Some(TpslRequest {
                    symbol: Some(symbol.to_string()),
                    take_profit: tp.map(|s| s.to_string()),
                    stop_loss: sl.map(|s| s.to_string()),
                }),
            )
            .await
    }

    async fn open_orders(&self) -> Vec<OrderView> {
        self.demo
            .open_orders(USER, Some(LINEAR), &Some("BTCUSDT".to_string()))
            .await
            .unwrap()
    }

    async fn history(&self) -> Vec<OrderView> {
        self.demo
            .orders(USER, Some(LINEAR), &Some("BTCUSDT".to_string()))
            .await
            .unwrap()
    }

    async fn positions(&self, symbol: Option<&str>) -> Vec<PositionView> {
        self.demo
            .positions(USER, &symbol.map(|s| s.to_string()))
            .await
            .unwrap()
    }

    async fn position(&self) -> Option<PositionView> {
        self.positions(Some("BTCUSDT")).await.into_iter().next()
    }

    async fn bal(&self) -> BalanceView {
        self.demo.balance(USER).await.unwrap()
    }

    async fn coin(&self, name: &str) -> CoinView {
        self.bal()
            .await
            .coins
            .into_iter()
            .find(|c| c.coin == name)
            .expect("the coin is listed")
    }
}

fn find(list: &[OrderView], f: impl Fn(&OrderView) -> bool) -> &OrderView {
    list.iter().find(|o| f(o)).expect("a matching order")
}

#[tokio::test]
async fn a_new_account_starts_with_ten_thousand_usdt() {
    let h = H::new();
    let b = h.bal().await;
    same("10000", &b.total_wallet_balance);
    same("10000", &b.total_available_balance);
    assert!(b.demo);
    assert!(h.positions(None).await.is_empty());
}

#[tokio::test]
async fn a_long_opens_at_the_ask_and_closes_at_the_bid_with_the_profit_and_fees() {
    let h = H::new();
    let open = h.order(LINEAR, "Buy", "0.1", Some(10)).await;
    assert_eq!(open.order_status, "Filled");
    assert!(open.order_id.len() <= 40, "fits demo_order.order_id");
    same("50000", &open.avg_price);
    same("2.75", &open.cum_exec_fee); // 5,000 × 0.055%
    let b = h.bal().await;
    same("9997.25", &b.total_wallet_balance);
    same("9497.25", &b.total_available_balance); // less 500 initial margin

    let pos = h.positions(Some("BTCUSDT")).await.remove(0);
    assert_eq!(pos.side, "Buy");
    same("0.1", &pos.size);
    same("45250", &pos.liq_price); // 50,000 × (1 − 1/10 + 0.5%)

    h.price("51000", "51010");
    same("100", &h.position().await.unwrap().unrealised_pnl);
    let close = h.order(LINEAR, "Sell", "0.1", None).await;
    same("51000", &close.avg_price);
    same("100", &close.realised_pnl);
    same("10094.445", &h.bal().await.total_wallet_balance); // 9,997.25 + 100 − 2.805
    assert!(h.position().await.is_none());
}

#[tokio::test]
async fn an_order_bigger_than_the_position_closes_it_and_opens_the_other_side() {
    let h = H::new();
    h.order(LINEAR, "Buy", "0.1", Some(10)).await;
    h.order(LINEAR, "Sell", "0.3", Some(5)).await;
    let open = h.positions(None).await;
    assert_eq!(open.len(), 1);
    assert_eq!(open[0].side, "Sell");
    same("0.2", &open[0].size);
    assert_eq!(open[0].leverage, "5");
}

#[tokio::test]
async fn adding_to_a_position_averages_the_entry_and_keeps_its_leverage() {
    let h = H::new();
    h.order(LINEAR, "Buy", "0.1", Some(10)).await;
    h.price("52000", "52000");
    h.order(LINEAR, "Buy", "0.1", Some(25)).await;
    let pos = h.positions(None).await.remove(0);
    same("0.2", &pos.size);
    same("51000", &pos.avg_price);
    assert_eq!(pos.leverage, "10");
}

#[tokio::test]
async fn an_order_without_the_margin_is_rejected_and_kept_in_the_history() {
    let h = H::new();
    let o = h.order(LINEAR, "Buy", "1", Some(1)).await; // needs 50,000 + fee
    assert_eq!(o.order_status, "Rejected");
    assert_eq!(o.reject_reason, "Insufficient available balance");
    same("10000", &h.bal().await.total_wallet_balance);
    assert!(h.positions(None).await.is_empty());
    assert_eq!(h.history().await[0].order_status, "Rejected");
}

#[tokio::test]
async fn a_sell_limit_worth_more_than_a_decimal_holds_is_rejected_not_a_500() {
    let h = H::new();
    // 1e9 × 99,999,999,999,999,999,999 ≈ 1e29 is past Decimal::MAX (≈ 7.9e28); Java refused it for funds
    let o = h.limit("Sell", "1000000000", "99999999999999999999").await;
    assert_eq!(o.order_status, "Rejected");
    assert_eq!(o.reject_reason, "Insufficient available balance");
    assert!(h.open_orders().await.is_empty());
    assert_eq!(h.history().await[0].order_status, "Rejected");
    same("10000", &h.bal().await.total_wallet_balance);
}

#[tokio::test]
async fn a_position_the_price_crosses_the_liquidation_price_of_is_liquidated() {
    let h = H::new();
    h.order(LINEAR, "Buy", "0.1", Some(10)).await;
    h.price("45000", "45010");
    assert!(h.positions(None).await.is_empty());
    same("9522.25", &h.bal().await.total_wallet_balance); // 9,997.25 − 0.1 × (50,000 − 45,250)
    let list = h.demo.orders(USER, Some(LINEAR), &None).await.unwrap();
    let liq = &list[0];
    assert_eq!(liq.order_type, "Liquidation");
    assert_eq!(liq.side, "Sell");
    same("45250", &liq.avg_price);
}

#[tokio::test]
async fn spot_buys_coins_and_sells_only_what_is_held() {
    let h = H::new();
    let buy = h.order(SPOT, "Buy", "0.01", None).await;
    assert_eq!(buy.order_status, "Filled");
    same("0.5", &buy.cum_exec_fee); // 500 × 0.1%
    let b = h.bal().await;
    same("9499.5", &b.coins[0].wallet_balance);
    assert_eq!(b.coins[1].coin, "BTC");
    same("0.01", &b.coins[1].wallet_balance);
    assert!(h.positions(None).await.is_empty()); // spot holdings are not positions

    let too_much = h.order(SPOT, "Sell", "0.02", None).await;
    assert_eq!(too_much.order_status, "Rejected");
    assert_eq!(too_much.reject_reason, "Insufficient BTC");

    h.price("51000", "51010");
    let sell = h.order(SPOT, "Sell", "0.01", None).await;
    same("10", &sell.realised_pnl);
    same("10008.99", &h.bal().await.total_wallet_balance); // 9,499.5 + 510 − 0.51
}

#[tokio::test]
async fn bad_orders_are_refused_without_touching_the_account() {
    let h = H::new();
    for r in [
        h.try_order(LINEAR, "Buy", "0.0001", Some(10)).await,
        h.try_order(LINEAR, "Buy", "0.1", Some(0)).await,
        h.try_order(LINEAR, "Buy", "0.1", Some(51)).await,
        h.try_order(LINEAR, "Hold", "0.1", Some(10)).await,
        h.try_order("inverse", "Buy", "0.1", Some(10)).await,
        h.try_order(LINEAR, "Buy", "-1", Some(10)).await,
    ] {
        refusal(r);
    }
    assert_eq!(
        refusal(h.try_order(LINEAR, "Buy", "0.0001", Some(10)).await),
        "BTCUSDT trades in steps of 0.001"
    );
    assert_eq!(
        refusal(h.try_order(LINEAR, "Buy", "0.1", Some(51)).await),
        "Leverage must be 1x to 50x"
    );
    assert_eq!(
        refusal(h.try_order(LINEAR, "Buy", "abc", Some(10)).await),
        "Enter a quantity"
    );
    assert_eq!(
        refusal(h.demo.place_order(USER, None).await),
        "Missing order"
    );
    assert!(h.store.rows().await.orders.is_empty());
}

#[tokio::test]
async fn reset_goes_back_to_the_starting_balance() {
    let h = H::new();
    h.order(LINEAR, "Buy", "0.1", Some(10)).await;
    let after = h.demo.reset(USER).await.unwrap();
    same("10000", &after.total_wallet_balance);
    let rows = h.store.rows().await;
    assert!(rows.positions.is_empty());
    assert!(rows.orders.is_empty());
    assert!(rows.accounts[0].reset_at.is_some());
}

// ---- limit orders ----

#[tokio::test]
async fn a_resting_limit_buy_holds_its_cost_and_later_fills_as_a_maker_at_its_price() {
    let h = H::new();
    let o = h.limit("Buy", "0.1", "49000").await;
    assert_eq!(o.order_status, "New");
    same("49000", &o.price);
    assert_eq!(o.time_in_force, "GTC");
    same("0.1", &o.leaves_qty);
    let b = h.bal().await;
    same("492.695", &b.total_order_im); // 4,900 / 10 + 4,900 × 0.055%
    same("9507.305", &b.total_available_balance);
    same("10000", &b.total_wallet_balance);
    assert_eq!(h.open_orders().await.len(), 1);
    assert!(h.history().await.is_empty(), "open orders are not history");

    h.quote("48990", "49000", "49000", None);
    assert!(h.open_orders().await.is_empty());
    let filled = h.history().await.remove(0);
    assert_eq!(filled.order_status, "Filled");
    assert_eq!(filled.order_type, "Limit");
    same("49000", &filled.avg_price);
    same("0.98", &filled.cum_exec_fee); // 4,900 × 0.02% maker
    same("0", &filled.leaves_qty);
    let b = h.bal().await;
    same("9999.02", &b.total_wallet_balance);
    same("0", &b.total_order_im);
    let pos = h.position().await.unwrap();
    assert_eq!(pos.side, "Buy");
    same("49000", &pos.avg_price);
    assert_eq!(pos.leverage, "10");
}

#[tokio::test]
async fn a_marketable_gtc_limit_fills_at_the_ask_as_a_taker() {
    let h = H::new();
    h.price("50000", "50010");
    let o = h.limit("Buy", "0.1", "50100").await;
    assert_eq!(o.order_status, "Filled");
    assert_eq!(o.order_type, "Limit");
    same("50100", &o.price);
    same("50010", &o.avg_price);
    same("2.75055", &o.cum_exec_fee); // 5,001 × 0.055%
    assert_eq!(o.created_time, o.updated_time);
    same("50010", &h.position().await.unwrap().avg_price);
}

#[tokio::test]
async fn a_marketable_post_only_order_is_cancelled() {
    let h = H::new();
    h.price("50000", "50010");
    let o = h
        .place(
            LINEAR,
            "Buy",
            "0.1",
            Some(10),
            Some("Limit"),
            Some("50010"),
            Some("PostOnly"),
            None,
            None,
            None,
        )
        .await
        .unwrap();
    assert_eq!(o.order_status, "Cancelled");
    assert_eq!(
        o.reject_reason,
        "Post-only order would have filled immediately"
    );
    assert_eq!(o.time_in_force, "PostOnly");
    assert!(h.position().await.is_none());
    assert!(h.open_orders().await.is_empty());
    same("10000", &h.bal().await.total_wallet_balance);

    let resting = h
        .place(
            LINEAR,
            "Buy",
            "0.1",
            Some(10),
            Some("Limit"),
            Some("49000"),
            Some("PostOnly"),
            None,
            None,
            None,
        )
        .await
        .unwrap();
    assert_eq!(resting.order_status, "New");
}

#[tokio::test]
async fn bracket_orders_without_a_position_hold_only_the_larger_side() {
    let h = H::new();
    h.limit("Buy", "0.1", "49000").await; // 490 + 2.695
    h.limit("Sell", "0.05", "51000").await; // 255 + 1.4025
    same("492.695", &h.bal().await.total_order_im);
    same("492.695", &h.coin("USDT").await.locked);
}

#[tokio::test]
async fn a_pure_closing_limit_is_accepted_even_with_nothing_available() {
    let h = H::new();
    h.order(LINEAR, "Buy", "0.19", Some(1)).await; // 9,500 margin + 5.225 fee
    h.price("47000", "47000"); // −570 unrealised
    assert!(d(&h.bal().await.total_available_balance).is_zero());

    let close = h.limit("Sell", "0.19", "48000").await;
    assert_eq!(close.order_status, "New");
    let more = h.limit("Buy", "0.01", "46000").await;
    assert_eq!(more.order_status, "Rejected");
    assert_eq!(more.reject_reason, "Insufficient available balance");
}

#[tokio::test]
async fn cancelling_releases_the_reservation_and_only_open_orders_can_be_cancelled() {
    let h = H::new();
    let o = h.limit("Buy", "0.1", "49000").await;
    let id = o.order_id.clone();
    same("9507.305", &h.bal().await.total_available_balance);

    let cancelled = h.demo.cancel(USER, &id).await.unwrap();
    assert_eq!(cancelled.order_status, "Cancelled");
    assert_eq!(cancelled.reject_reason, "");
    same("10000", &h.bal().await.total_available_balance);
    assert!(h.open_orders().await.is_empty());
    assert_eq!(h.history().await[0].order_status, "Cancelled");

    assert_eq!(
        refusal(h.demo.cancel(USER, &id).await),
        "This order is no longer open"
    );
    let filled = h.order(LINEAR, "Buy", "0.01", Some(10)).await.order_id;
    assert_eq!(
        refusal(h.demo.cancel(USER, &filled).await),
        "This order is no longer open"
    );
    let missing = h.demo.cancel(USER, "demo-nope").await.unwrap_err();
    assert_eq!(missing.status_code(), axum::http::StatusCode::NOT_FOUND);
    assert_eq!(missing.message(), "No such order");
}

#[tokio::test]
async fn cancel_all_cancels_the_categorys_open_orders() {
    let h = H::new();
    h.limit("Buy", "0.1", "49000").await;
    h.limit("Buy", "0.1", "48000").await;
    h.place(
        SPOT,
        "Buy",
        "0.01",
        None,
        Some("Limit"),
        Some("49000"),
        None,
        None,
        None,
        None,
    )
    .await
    .unwrap();

    let cancelled = h
        .demo
        .cancel_all(
            USER,
            Some(CancelAllRequest {
                category: Some(LINEAR.to_string()),
                symbol: Some("BTCUSDT".to_string()),
            }),
        )
        .await
        .unwrap();
    assert_eq!(cancelled.len(), 2);
    assert!(cancelled.iter().all(|o| o.order_status == "Cancelled"));
    assert!(h.open_orders().await.is_empty());
    assert_eq!(
        h.demo
            .open_orders(USER, Some(SPOT), &None)
            .await
            .unwrap()
            .len(),
        1
    );
    let spot = h
        .demo
        .cancel_all(
            USER,
            Some(CancelAllRequest {
                category: Some(SPOT.to_string()),
                symbol: None,
            }),
        )
        .await
        .unwrap();
    assert_eq!(spot.len(), 1);
    same("0", &h.bal().await.total_order_im);
    assert_eq!(
        refusal(h.demo.cancel_all(USER, None).await),
        "Category must be linear or spot"
    );
}

// ---- reduce-only ----

#[tokio::test]
async fn reduce_only_is_rejected_without_a_position_to_reduce() {
    let h = H::new();
    let market = h
        .place(
            LINEAR,
            "Sell",
            "0.1",
            None,
            None,
            None,
            None,
            Some(true),
            None,
            None,
        )
        .await
        .unwrap();
    assert_eq!(market.order_status, "Rejected");
    assert_eq!(market.reject_reason, "Reduce-only: no position to reduce");
    h.order(LINEAR, "Buy", "0.1", Some(10)).await;
    let same_side = h.reduce_only_limit("Buy", "0.1", "49000").await;
    assert_eq!(same_side.order_status, "Rejected");
    assert_eq!(
        same_side.reject_reason,
        "Reduce-only: no position to reduce"
    );
}

#[tokio::test]
async fn reduce_only_is_trimmed_when_placed_and_capped_when_filled() {
    let h = H::new();
    h.order(LINEAR, "Buy", "0.1", Some(10)).await;
    assert_eq!(
        h.reduce_only_limit("Sell", "0.06", "51000").await.qty,
        "0.06"
    );
    let trimmed = h.reduce_only_limit("Sell", "0.1", "52000").await;
    assert_eq!(trimmed.order_status, "New");
    assert_eq!(trimmed.qty, "0.04");
    assert!(trimmed.reduce_only);
    assert_eq!(trimmed.leverage, "");
    let none = h.reduce_only_limit("Sell", "0.01", "53000").await;
    assert_eq!(none.order_status, "Rejected");
    same("0", &h.bal().await.total_order_im); // reduce-only orders hold no margin

    h.order(LINEAR, "Sell", "0.07", None).await; // the position is now 0.03
    h.price("51000", "51010");
    let list = h.history().await;
    let filled = find(&list, |o| {
        o.order_type == "Limit" && o.order_status == "Filled"
    });
    assert_eq!(filled.qty, "0.03");
    assert_eq!(filled.cum_exec_qty, "0.03");
    same("51000", &filled.avg_price);
    assert!(h.position().await.is_none());
    assert!(h.open_orders().await.is_empty()); // the other reduce-only order went with the position
    let other = find(&list, |o| o.order_status == "Cancelled");
    assert_eq!(other.reject_reason, "Position closed");
}

#[tokio::test]
async fn a_reduce_only_market_order_is_capped_at_the_position() {
    let h = H::new();
    h.order(LINEAR, "Buy", "0.1", Some(10)).await;
    let close = h
        .place(
            LINEAR,
            "Sell",
            "0.5",
            None,
            Some("Market"),
            None,
            None,
            Some(true),
            None,
            None,
        )
        .await
        .unwrap();
    assert_eq!(close.order_status, "Filled");
    assert_eq!(close.qty, "0.1");
    assert!(h.position().await.is_none());
}

#[tokio::test]
async fn reduce_only_orders_are_cancelled_when_the_position_flips() {
    let h = H::new();
    h.order(LINEAR, "Buy", "0.1", Some(10)).await;
    h.reduce_only_limit("Sell", "0.1", "52000").await;
    h.order(LINEAR, "Sell", "0.3", Some(10)).await;
    assert_eq!(h.position().await.unwrap().side, "Sell");
    assert!(h.open_orders().await.is_empty());
    let list = h.history().await;
    assert_eq!(
        find(&list, |o| o.order_status == "Cancelled").reject_reason,
        "Position closed"
    );
}

// ---- TP/SL ----

#[tokio::test]
async fn take_profit_and_stop_loss_are_checked_against_the_last_and_liquidation_prices() {
    let h = H::new();
    assert_eq!(
        refusal(h.tpsl(Some("52000"), None).await),
        "No open position in BTCUSDT"
    );
    h.order(LINEAR, "Buy", "0.1", Some(10)).await; // liq 45,250
    assert_eq!(
        refusal(h.tpsl(Some("49000"), None).await),
        "Take profit must be above the last price (50,000)"
    );
    assert_eq!(
        refusal(h.tpsl(None, Some("51000")).await),
        "Stop loss must be below the last price (50,000)"
    );
    assert_eq!(
        refusal(h.tpsl(None, Some("45000")).await),
        "Stop loss must be above the liquidation price (45,250)"
    );
    assert_eq!(
        refusal(h.tpsl(Some("52000.005"), None).await),
        "Take profit must be in steps of 0.01"
    );
    let set = h.tpsl(Some("52000"), Some("48000")).await.unwrap();
    same("52000", &set.take_profit);
    same("48000", &set.stop_loss);
    let kept = h.tpsl(None, Some("")).await.unwrap();
    same("52000", &kept.take_profit);
    assert_eq!(kept.stop_loss, "0");
    assert_eq!(h.tpsl(Some("0"), None).await.unwrap().take_profit, "0");
    assert!(h.store.rows().await.positions[0].tpsl_updated_at.is_some());

    h.order(LINEAR, "Sell", "0.2", Some(10)).await; // now short 0.1 at 50,000, liq 54,750
    assert_eq!(
        refusal(h.tpsl(Some("51000"), None).await),
        "Take profit must be below the last price (50,000)"
    );
    assert_eq!(
        refusal(h.tpsl(None, Some("49000")).await),
        "Stop loss must be above the last price (50,000)"
    );
    assert_eq!(
        refusal(h.tpsl(None, Some("55000")).await),
        "Stop loss must be below the liquidation price (54,750)"
    );
    same(
        "45000",
        &h.tpsl(Some("45000"), Some("54000"))
            .await
            .unwrap()
            .take_profit,
    );
    assert_eq!(
        refusal(h.demo.set_tpsl(USER, None).await),
        "Missing take profit / stop loss"
    );
}

#[tokio::test]
async fn take_profit_and_stop_loss_on_an_order_must_be_on_the_right_side_of_its_price() {
    let h = H::new();
    h.price("50000", "50010");
    assert_eq!(
        refusal(
            h.place(
                LINEAR,
                "Buy",
                "0.1",
                Some(10),
                Some("Market"),
                None,
                None,
                None,
                Some("50005"),
                None
            )
            .await
        ),
        "TP must be above the price for Buy/Long"
    );
    assert_eq!(
        refusal(
            h.place(
                LINEAR,
                "Buy",
                "0.1",
                Some(10),
                Some("Limit"),
                Some("50100"),
                None,
                None,
                None,
                Some("50050")
            )
            .await
        ),
        "SL must be below the price for Buy/Long"
    );
    assert_eq!(
        refusal(
            h.place(
                LINEAR,
                "Sell",
                "0.1",
                Some(10),
                Some("Limit"),
                Some("51000"),
                None,
                None,
                None,
                Some("50500")
            )
            .await
        ),
        "SL must be above the price for Sell/Short"
    );
    assert_eq!(
        refusal(
            h.place(
                LINEAR,
                "Sell",
                "0.1",
                Some(10),
                Some("Market"),
                None,
                None,
                None,
                Some("50000"),
                None
            )
            .await
        ),
        "TP must be below the price for Sell/Short"
    );
    assert_eq!(
        refusal(
            h.place(
                LINEAR,
                "Sell",
                "0.1",
                None,
                Some("Market"),
                None,
                None,
                Some(true),
                Some("45000"),
                None
            )
            .await
        ),
        "TP/SL can't be combined with reduce-only"
    );
    assert!(refusal(
        h.place(
            SPOT,
            "Buy",
            "0.1",
            None,
            Some("Market"),
            None,
            None,
            None,
            Some("60000"),
            None
        )
        .await
    )
    .contains("perpetuals"));
    assert!(refusal(
        h.place(
            SPOT,
            "Buy",
            "0.1",
            Some(5),
            Some("Market"),
            None,
            None,
            None,
            None,
            None
        )
        .await
    )
    .contains("perpetuals"));
    assert!(h.store.rows().await.orders.is_empty());
}

#[tokio::test]
async fn a_take_profit_closes_the_whole_position_at_its_price_with_the_taker_fee() {
    let h = H::new();
    h.order(LINEAR, "Buy", "0.1", Some(10)).await;
    h.tpsl(Some("51000"), Some("48000")).await.unwrap();
    h.price("51500", "51510");

    assert!(h.position().await.is_none());
    let tp = h.history().await.remove(0);
    assert_eq!(tp.order_type, "Market");
    assert_eq!(tp.stop_order_type, "TakeProfit");
    same("51000", &tp.trigger_price);
    same("51000", &tp.avg_price);
    assert!(tp.reduce_only);
    assert_eq!(tp.side, "Sell");
    same("100", &tp.realised_pnl);
    same("2.805", &tp.cum_exec_fee);
    same("10094.445", &h.bal().await.total_wallet_balance);
}

#[tokio::test]
async fn a_gap_past_the_stop_loss_and_the_liquidation_price_closes_at_the_stop_loss() {
    let h = H::new();
    h.order(LINEAR, "Buy", "0.1", Some(10)).await; // liq 45,250
    h.tpsl(None, Some("46000")).await.unwrap();
    h.price("44000", "44010");

    assert!(h.position().await.is_none());
    let list = h.history().await;
    assert_eq!(list[0].stop_order_type, "StopLoss");
    same("46000", &list[0].avg_price);
    assert!(list.iter().all(|o| o.order_type != "Liquidation"));
    same("9594.72", &h.bal().await.total_wallet_balance); // 9,997.25 − 400 − 2.53
}

#[tokio::test]
async fn a_liquidation_cancels_reduce_only_orders_and_orders_that_would_add_to_the_position() {
    let h = H::new();
    h.order(LINEAR, "Buy", "0.1", Some(10)).await; // liq 45,250
    h.limit("Buy", "0.01", "44000").await;
    h.reduce_only_limit("Sell", "0.1", "55000").await;
    h.limit("Sell", "0.01", "54000").await;
    h.price("45000", "45010");

    assert!(h.position().await.is_none());
    let list = h.history().await;
    assert_eq!(
        find(&list, |o| o.order_status == "Filled").order_type,
        "Liquidation"
    );
    let open = h.open_orders().await;
    assert_eq!(open.len(), 1);
    same("54000", &open[0].price);
    assert_eq!(
        list.iter()
            .filter(|o| o.reject_reason == "Liquidation")
            .count(),
        2
    );
}

#[tokio::test]
async fn an_orders_take_profit_and_stop_loss_apply_when_it_fills_and_a_flip_clears_the_old() {
    let h = H::new();
    let o = h
        .place(
            LINEAR,
            "Buy",
            "0.1",
            Some(10),
            Some("Limit"),
            Some("49000"),
            None,
            None,
            Some("52000"),
            Some("47000"),
        )
        .await
        .unwrap();
    assert_eq!(o.order_status, "New");
    same("52000", &o.take_profit);
    h.price("49000", "49000");
    let pos = h.position().await.unwrap();
    same("52000", &pos.take_profit);
    same("47000", &pos.stop_loss);

    h.place(
        LINEAR,
        "Sell",
        "0.3",
        Some(10),
        Some("Market"),
        None,
        None,
        None,
        Some("45000"),
        None,
    )
    .await
    .unwrap();
    let pos = h.position().await.unwrap();
    assert_eq!(pos.side, "Sell");
    same("45000", &pos.take_profit);
    assert_eq!(pos.stop_loss, "0");
}

// ---- spot ----

#[tokio::test]
async fn spot_limit_buys_hold_usdt_and_spot_sells_lock_coins() {
    let h = H::new();
    let buy = h
        .place(
            SPOT,
            "Buy",
            "0.01",
            None,
            Some("Limit"),
            Some("49000"),
            None,
            None,
            None,
            None,
        )
        .await
        .unwrap();
    assert_eq!(buy.order_status, "New");
    let b = h.bal().await;
    same("490.49", &b.total_order_im); // 490 × 1.001
    same("9509.51", &b.total_available_balance);

    h.order(SPOT, "Buy", "0.02", None).await;
    let sell = h
        .place(
            SPOT,
            "Sell",
            "0.015",
            None,
            Some("Limit"),
            Some("51000"),
            None,
            None,
            None,
            None,
        )
        .await
        .unwrap();
    assert_eq!(sell.order_status, "New");
    let btc = h.coin("BTC").await;
    same("0.015", &btc.locked);
    same("0.005", btc.free.as_deref().unwrap());
    let too_much = h.order(SPOT, "Sell", "0.01", None).await;
    assert_eq!(too_much.order_status, "Rejected");
    assert_eq!(too_much.reject_reason, "Insufficient BTC");
    assert_eq!(
        h.place(
            SPOT,
            "Sell",
            "0.01",
            None,
            Some("Limit"),
            Some("52000"),
            None,
            None,
            None,
            None
        )
        .await
        .unwrap()
        .reject_reason,
        "Insufficient BTC"
    );
    assert_eq!(
        h.order(SPOT, "Sell", "0.005", None).await.order_status,
        "Filled"
    );

    h.tick();
    h.price("51000", "51010"); // the sell fills at its price
    let spot_symbol = Some("BTCUSDT".to_string());
    assert_eq!(
        h.demo
            .open_orders(USER, Some(SPOT), &spot_symbol)
            .await
            .unwrap()
            .len(),
        1
    ); // the buy at 49,000 still rests
    let filled = h
        .demo
        .orders(USER, Some(SPOT), &spot_symbol)
        .await
        .unwrap()
        .remove(0);
    assert_eq!(filled.order_type, "Limit");
    same("51000", &filled.avg_price);
    same("0.765", &filled.cum_exec_fee); // 765 × 0.1%
}

// ---- history, timing, process ----

#[tokio::test]
async fn the_history_leaves_out_open_orders_and_lists_the_latest_change_first() {
    let h = H::new();
    let first = h.limit("Buy", "0.1", "49000").await.order_id;
    h.tick();
    let second = h.order(LINEAR, "Buy", "0.01", Some(10)).await.order_id;
    h.tick();
    h.limit("Buy", "0.1", "40000").await;
    h.tick();
    h.price("49000", "49000"); // fills the first, a second after the market order

    let list = h.history().await;
    assert_eq!(list.len(), 2);
    assert_eq!(list[0].order_id, first);
    assert_eq!(list[1].order_id, second);
    assert_ne!(list[0].created_time, list[0].updated_time);
}

#[tokio::test]
async fn an_order_placed_after_the_quote_was_read_is_not_filled_by_it() {
    let h = H::new();
    h.limit("Buy", "0.1", "49000").await;
    h.quote(
        "48900",
        "48910",
        "48900",
        Some(h.now() - chrono::Duration::seconds(1)),
    );
    assert_eq!(h.open_orders().await.len(), 1);
    h.quote(
        "48900",
        "48910",
        "48900",
        Some(h.now() + chrono::Duration::seconds(1)),
    );
    assert!(h.open_orders().await.is_empty());
    same("49000", &h.position().await.unwrap().avg_price);
}

#[tokio::test]
async fn a_take_profit_set_after_the_quote_was_read_does_not_fire_on_it() {
    let h = H::new();
    h.order(LINEAR, "Buy", "0.1", Some(10)).await;
    h.tpsl(Some("51000"), None).await.unwrap();
    h.quote(
        "51500",
        "51510",
        "51500",
        Some(h.now() - chrono::Duration::seconds(1)),
    );
    assert!(h.position().await.is_some());
    h.quote(
        "51500",
        "51510",
        "51500",
        Some(h.now() + chrono::Duration::seconds(1)),
    );
    assert!(h.position().await.is_none());
}

#[tokio::test]
async fn a_position_can_close_and_reopen_in_one_run() {
    let h = H::new();
    h.order(LINEAR, "Buy", "0.1", Some(10)).await;
    h.tpsl(Some("52000"), None).await.unwrap();
    assert_eq!(h.limit("Sell", "0.1", "52100").await.order_status, "New"); // a pure close for now
    let before = h.store.rows().await.positions[0].id;
    // the price went through 52,000 (TP) and then 52,100 (the sell); the store refuses a second row for the
    // market, so this also checks the old row goes before the new one comes in
    h.quote("52500", "52510", "52500", None);

    let pos = h.position().await.unwrap();
    assert_eq!(pos.side, "Sell");
    same("0.1", &pos.size);
    same("52100", &pos.avg_price);
    let rows = h.store.rows().await;
    assert_eq!(rows.positions.len(), 1);
    assert_ne!(before, rows.positions[0].id);
    let list = h.history().await; // latest change first: the sell filled after the TP closed the long
    assert_eq!(list[0].order_type, "Limit");
    assert_eq!(list[0].order_status, "Filled");
    assert_eq!(list[1].stop_order_type, "TakeProfit");
}

#[tokio::test]
async fn the_changes_of_one_run_are_stamped_a_microsecond_apart_in_the_order_they_happened() {
    let h = H::new();
    h.order(LINEAR, "Buy", "0.1", Some(10)).await;
    h.tpsl(Some("52000"), None).await.unwrap();
    h.limit("Sell", "0.1", "52100").await;
    h.reduce_only_limit("Sell", "0.05", "53000").await; // cancelled when the TP closes the long
    h.tick();
    h.quote("52500", "52510", "52500", None);
    h.history().await;

    let rows = h.store.rows().await;
    let tp = rows
        .orders
        .iter()
        .find(|o| o.stop_order_type.as_deref() == Some("TakeProfit"))
        .unwrap();
    let cancelled = rows
        .orders
        .iter()
        .find(|o| o.status == "Cancelled")
        .unwrap();
    let sell = rows
        .orders
        .iter()
        .find(|o| o.order_type == "Limit" && o.status == "Filled")
        .unwrap();
    let now = h.now();
    assert_eq!(Some(tp.created_at), tp.updated_at);
    assert_eq!(tp.updated_at, Some(now + chrono::Duration::microseconds(1)));
    assert_eq!(
        cancelled.updated_at,
        Some(now + chrono::Duration::microseconds(2))
    );
    assert_eq!(
        sell.updated_at,
        Some(now + chrono::Duration::microseconds(3))
    );
    let ids: Vec<String> = h
        .history()
        .await
        .into_iter()
        .take(3)
        .map(|o| o.order_id)
        .collect();
    assert_eq!(
        ids,
        vec![
            sell.order_id.clone(),
            cancelled.order_id.clone(),
            tp.order_id.clone()
        ]
    );
}

// ---- a fill earlier in the same run (quotes read before the run) ----

#[tokio::test]
async fn a_fill_earlier_in_the_run_does_not_stop_the_positions_take_profit() {
    let h = H::new();
    h.order(LINEAR, "Buy", "0.1", Some(10)).await;
    h.tpsl(Some("52000"), None).await.unwrap();
    h.reduce_only_limit("Sell", "0.05", "51000").await;
    h.tick();
    h.quote(
        "52500",
        "52510",
        "52500",
        Some(h.now() - chrono::Duration::milliseconds(500)),
    );

    assert!(h.position().await.is_none()); // the sell filled at 51,000, then the TP closed the rest at 52,000
    let list = h.history().await;
    let tp = find(&list, |o| o.stop_order_type == "TakeProfit");
    same("0.05", &tp.qty);
    same("52000", &tp.avg_price);
    let sell = find(&list, |o| o.order_type == "Limit");
    assert_eq!(sell.order_status, "Filled");
    same("51000", &sell.avg_price);
}

#[tokio::test]
async fn a_fill_earlier_in_the_run_does_not_stop_the_liquidation_it_leads_to() {
    let h = H::new();
    h.order(LINEAR, "Buy", "0.1", Some(10)).await; // liq 45,250
    h.limit("Buy", "0.05", "46000").await;
    h.limit("Buy", "0.05", "44000").await;
    h.tick();
    h.quote(
        "43000",
        "43010",
        "43000",
        Some(h.now() - chrono::Duration::milliseconds(500)),
    );

    // the 46,000 buy fills (0.15 at 48,666.67, liq 44,043.33), the liquidation comes before the 44,000 buy
    assert!(h.position().await.is_none());
    let list = h.history().await;
    let liq = find(&list, |o| o.order_type == "Liquidation");
    same("0.15", &liq.qty);
    assert!((d(&liq.avg_price) - d("44043.3333")).abs() < d("0.001"));
    let last = find(&list, |o| o.order_status == "Cancelled");
    same("44000", &last.price);
    assert_eq!(last.reject_reason, "Liquidation");
    assert!(h.open_orders().await.is_empty());
    same("9303.29", &h.bal().await.total_wallet_balance); // 9,997.25 − 0.46 − 693.50
}

// ---- funds at fill time ----

#[tokio::test]
async fn the_first_side_of_a_bracket_to_fill_is_not_cancelled_for_the_other_sides_margin() {
    let h = H::new();
    assert_eq!(h.limit("Buy", "1", "49000").await.order_status, "New"); // 4,900 + 26.95
    assert_eq!(h.limit("Sell", "1", "51000").await.order_status, "New"); // 5,100 + 28.05: the larger side
    let b = h.bal().await;
    same("5128.05", &b.total_order_im);
    same("4871.95", &b.total_available_balance);

    h.quote("48990", "49000", "49000", None); // the buy fills; the sell now only closes the long
    let filled = h.history().await.remove(0);
    assert_eq!(filled.order_status, "Filled");
    same("49000", &filled.avg_price);
    same("1", &h.position().await.unwrap().size);
    let open = h.open_orders().await;
    assert_eq!(open.len(), 1);
    assert_eq!(open[0].side, "Sell");
    let b = h.bal().await;
    same("28.05", &b.total_order_im); // the closing sell holds its fee only
    same("5062.15", &b.total_available_balance); // 9,990.2 − 4,900 − 28.05
}

// ---- input size ----

#[tokio::test]
async fn values_too_large_for_the_order_columns_are_refused() {
    let h = H::new();
    assert_eq!(
        refusal(
            h.try_order(LINEAR, "Buy", "100000000000000000000000", Some(10))
                .await
        ),
        "The quantity is too large"
    );
    assert_eq!(
        refusal(h.try_limit("Sell", "0.1", "100000000000000000000000").await),
        "The price is too large"
    );
    assert_eq!(
        refusal(
            h.place(
                LINEAR,
                "Buy",
                "0.1",
                Some(10),
                Some("Market"),
                None,
                None,
                None,
                Some("1E+23"),
                None
            )
            .await
        ),
        "Take profit is too large"
    );
    assert_eq!(
        refusal(
            h.place(
                LINEAR,
                "Sell",
                "0.1",
                Some(10),
                Some("Market"),
                None,
                None,
                None,
                None,
                Some("1E+23")
            )
            .await
        ),
        "Stop loss is too large"
    );
    assert_eq!(
        refusal(h.tpsl(Some("100000000000000000000000"), None).await),
        "Take profit is too large"
    );
    assert!(h.store.rows().await.orders.is_empty());
    assert_eq!(
        h.limit("Sell", "0.1", "99999999999999999999")
            .await
            .order_status,
        "Rejected"
    ); // 20 digits fit (and no funds)
}

// ---- a market without a live price ----

#[tokio::test]
async fn a_market_without_a_live_price_is_valued_at_its_last_good_price_for_a_fills_funds_check() {
    let h = H::new();
    h.eth_order("3", Some(1)).await; // 9,000 margin + 4.95 fee
    assert_eq!(h.limit("Buy", "0.1", "49000").await.order_status, "New"); // holds 492.695 of 995.05
    h.eth_down();
    h.mock.set_last_good(
        LINEAR,
        "ETHUSDT",
        Some(Quote::new(d("2800"), d("2800"), d("2800"))),
    );
    h.quote("48990", "49000", "49000", None);

    let o = h.history().await.remove(0);
    assert_eq!(o.order_status, "Cancelled"); // ETH's −600 still counts: 395.05 available, it needs 490.98
    assert_eq!(o.reject_reason, "Insufficient available balance");
}

#[tokio::test]
async fn nothing_closes_at_a_last_good_price() {
    let h = H::new();
    h.eth_order("1", Some(10)).await; // liq 2,715
    h.tpsl_of("ETHUSDT", Some("3100"), None).await.unwrap();
    h.eth_down();
    h.mock.set_last_good(
        LINEAR,
        "ETHUSDT",
        Some(Quote::new(d("3200"), d("3200"), d("3200"))),
    );

    same("200", &h.bal().await.unrealised_pnl);
    let open = h.positions(Some("ETHUSDT")).await;
    assert_eq!(open.len(), 1); // its TP at 3,100 stays until a live price crosses it
    same("3200", &open[0].mark_price);

    h.mock.set_last_good(
        LINEAR,
        "ETHUSDT",
        Some(Quote::new(d("2000"), d("2000"), d("2000"))),
    );
    assert_eq!(h.positions(Some("ETHUSDT")).await.len(), 1); // nor is it liquidated at it
}

#[tokio::test]
async fn with_a_position_that_has_no_price_at_all_nothing_that_takes_funds_fills_or_is_placed() {
    let h = H::new();
    h.eth_order("3", Some(1)).await; // 9,000 margin + 4.95 fee
    assert_eq!(h.limit("Buy", "0.1", "49000").await.order_status, "New");
    h.order(LINEAR, "Buy", "0.01", Some(10)).await; // a BTC position to close later
                                                    // ETH loses its price and has no last good one (as right after a restart): its loss can't be counted
    h.eth_down();
    h.mock.set_last_good(LINEAR, "ETHUSDT", None);
    h.quote("48990", "49000", "49000", None); // crosses the BTC buy

    let open = h.open_orders().await;
    assert_eq!(open.len(), 1);
    assert_eq!(open[0].order_status, "New"); // neither filled nor cancelled: it waits for ETH's price
    let e = h
        .try_order(LINEAR, "Buy", "0.01", Some(10))
        .await
        .unwrap_err();
    assert_eq!(e.status_code(), axum::http::StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(e.message(), "No live price for ETHUSDT right now");
    let e = h.try_order(SPOT, "Buy", "0.01", None).await.unwrap_err();
    assert_eq!(e.status_code(), axum::http::StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(
        h.order(LINEAR, "Sell", "0.01", Some(10)).await.order_status,
        "Filled"
    ); // closing is still allowed

    h.eth_price("3000"); // back: the resting buy fills on the next run
    assert!(h.open_orders().await.is_empty());
    same("0.1", &h.position().await.unwrap().size);
}

// ---- waiting for quotes ----

#[tokio::test]
async fn a_slow_market_is_left_out_after_the_wait_but_the_orders_own_market_is_waited_for() {
    let mut h = H::new();
    h.order(LINEAR, "Buy", "0.01", Some(10)).await;
    h.eth_order("0.1", Some(10)).await;
    // the price ETH was bought at is its last good one (without any, nothing that takes funds is placed)
    h.mock.set_last_good(
        LINEAR,
        "ETHUSDT",
        Some(Quote::new(d("3000"), d("3000"), d("3000"))),
    );
    h.eth_price("2000");
    h.market
        .slow
        .lock()
        .unwrap()
        .insert(market_key(LINEAR, "ETHUSDT"), Duration::from_secs(3));
    h.demo.quote_wait = Duration::from_millis(200);

    let started = std::time::Instant::now();
    let got: Prices = h
        .demo
        .fetch_quotes(&[
            MarketRef::new(USER, LINEAR, "BTCUSDT"),
            MarketRef::new(USER, LINEAR, "ETHUSDT"),
        ])
        .await;
    assert!(
        started.elapsed() < Duration::from_secs(2),
        "didn't wait for ETHUSDT"
    );
    let keys: HashSet<String> = got.quotes.keys().cloned().collect();
    assert_eq!(keys, HashSet::from([market_key(LINEAR, "BTCUSDT")]));
    let started = std::time::Instant::now();
    assert_eq!(h.positions(Some("ETHUSDT")).await.len(), 1); // processed without ETHUSDT's price
    assert_eq!(
        h.order(LINEAR, "Buy", "0.01", Some(10)).await.order_status,
        "Filled"
    );
    assert!(started.elapsed() < Duration::from_secs(2));
}

#[tokio::test]
async fn the_orders_own_market_must_have_a_price() {
    let h = H::new();
    h.mock.clear_quote(LINEAR, "BTCUSDT");
    let e = h
        .try_order(LINEAR, "Buy", "0.01", Some(10))
        .await
        .unwrap_err();
    assert_eq!(e.status_code(), axum::http::StatusCode::SERVICE_UNAVAILABLE);
    assert!(h.store.rows().await.orders.is_empty());
}

// ---- first visit ----

#[tokio::test]
async fn requests_that_all_make_the_account_on_a_first_visit_dont_fail() {
    let h = H::new();
    let (a, b, c) = tokio::join!(
        h.demo.balance(USER),
        h.demo.balance(USER),
        h.demo.balance(USER)
    );
    for r in [a, b, c] {
        same("10000", &r.unwrap().total_wallet_balance);
    }
    assert_eq!(h.store.rows().await.accounts.len(), 1);
    assert_eq!(
        h.order(LINEAR, "Buy", "0.01", Some(10)).await.order_status,
        "Filled"
    );
}

// ---- the screen's state at once ----

#[tokio::test]
async fn the_state_answers_balance_positions_open_orders_and_history_from_one_processing() {
    let h = H::new();
    h.order(LINEAR, "Buy", "0.1", Some(10)).await;
    h.limit("Buy", "0.1", "49000").await;
    h.limit("Buy", "0.1", "48000").await;
    h.market.clear_calls();
    let loads_before = h.store.position_loads.load(Ordering::SeqCst);
    h.quote("48990", "49000", "49000", None); // the 49,000 buy fills in the state's own processing

    let sym = Some("BTCUSDT".to_string());
    let state = h.demo.state(USER, Some(LINEAR), &sym).await.unwrap();

    assert_eq!(
        h.store.position_loads.load(Ordering::SeqCst),
        loads_before + 1
    ); // one processing run
    assert_eq!(h.market.calls(LINEAR, "BTCUSDT"), 1); // one prefetch
    same("0.2", &state.positions[0].size);
    assert_eq!(state.open_orders.len(), 1);
    same("48000", &state.open_orders[0].price);
    assert_eq!(state.orders[0].order_status, "Filled");
    same("49000", &state.orders[0].avg_price);
    same("482.64", &state.balance.total_order_im); // the 48,000 buy only: 480 + 2.64

    // exactly what the four reads answer
    assert_eq!(h.bal().await, state.balance);
    assert_eq!(h.positions(Some("BTCUSDT")).await, state.positions);
    assert_eq!(h.open_orders().await, state.open_orders);
    assert_eq!(h.history().await, state.orders);
    let keys: Vec<String> = match serde_json::to_value(&state).unwrap() {
        serde_json::Value::Object(m) => m.keys().cloned().collect(),
        _ => Vec::new(),
    };
    for k in ["balance", "positions", "openOrders", "orders"] {
        assert!(keys.contains(&k.to_string()), "{k} in {keys:?}");
    }

    let spot = h.demo.state(USER, Some(SPOT), &sym).await.unwrap();
    assert!(spot.positions.is_empty());
    assert!(spot.open_orders.is_empty());
    assert_eq!(h.bal().await, spot.balance);
    assert_eq!(
        refusal(
            h.demo
                .state(USER, Some(LINEAR), &Some(" ".to_string()))
                .await
        ),
        "A symbol is required"
    );
    assert_eq!(
        refusal(h.demo.state(USER, Some("inverse"), &sym).await),
        "Category must be linear or spot"
    );
}

#[tokio::test]
async fn the_matcher_entry_processes_an_account_with_the_quotes_given() {
    let h = H::new();
    h.limit("Buy", "0.1", "49000").await;
    assert_eq!(
        h.demo.watch_list().await.unwrap(),
        vec![MarketRef::new(USER, LINEAR, "BTCUSDT")]
    );
    let mut prices = Prices::default();
    prices.insert(
        instrument(LINEAR, "BTCUSDT", "BTC", "0.01", 3),
        Quote::new(d("48900"), d("48910"), d("48900")),
    );
    h.demo.match_user(USER, &prices).await.unwrap();
    assert_eq!(h.store.rows().await.orders[0].status, "Filled");
    h.demo.match_user(8, &Prices::default()).await.unwrap(); // no account: nothing
}

#[tokio::test]
async fn limit_prices_must_be_on_the_tick_and_inside_the_band() {
    let h = H::new();
    h.mock
        .set_instrument(instrument(LINEAR, "BTCUSDT", "BTC", "0.10", 3));
    h.quote("48160.5", "48160.6", "48160.55", None);
    assert_eq!(
        refusal(h.try_limit("Buy", "0.001", "52976.7").await),
        "Buy price can be at most 52,976.6"
    );
    assert_eq!(
        refusal(h.try_limit("Sell", "0.001", "43344.4").await),
        "Sell price must be at least 43,344.5"
    );
    assert_eq!(
        refusal(h.try_limit("Buy", "0.001", "48000.05").await),
        "Price must be in steps of 0.10"
    );
    assert_eq!(
        refusal(h.try_limit("Buy", "0.001", "0").await),
        "The price must be more than zero"
    );
    assert!(h.store.rows().await.orders.is_empty());
    assert_eq!(
        h.limit("Buy", "0.001", "52976.6").await.order_status,
        "Filled"
    );
    assert_eq!(
        h.limit("Sell", "0.001", "52976.6").await.order_status,
        "New"
    ); // no upper band on sells
}

#[tokio::test]
async fn a_fill_is_checked_with_every_market_at_its_live_price() {
    let h = H::new();
    h.eth_order("3", Some(1)).await; // 9,000 margin + 4.95 fee
    assert_eq!(h.limit("Buy", "0.1", "49000").await.order_status, "New"); // holds 492.695 of 995.05
    h.eth_price("2800"); // −600 unrealised on ETH: 395.05 available without the order
    h.quote("48990", "49000", "49000", None); // BTCUSDT is processed before ETHUSDT

    let o = h.history().await.remove(0);
    assert_eq!(o.order_status, "Cancelled"); // it needs 490 + 0.98
    assert_eq!(o.reject_reason, "Insufficient available balance");
    assert!(h.position().await.is_none());
}

#[tokio::test]
async fn a_position_changed_after_the_quote_was_read_is_not_liquidated_by_it() {
    let h = H::new();
    h.order(LINEAR, "Buy", "0.1", Some(10)).await; // liq 45,250
    h.quote(
        "45000",
        "45010",
        "45000",
        Some(h.now() - chrono::Duration::seconds(1)),
    );
    assert!(h.position().await.is_some());
    h.quote(
        "45000",
        "45010",
        "45000",
        Some(h.now() + chrono::Duration::seconds(1)),
    );
    assert!(h.position().await.is_none());
    assert_eq!(h.history().await[0].order_type, "Liquidation");
}

#[tokio::test]
async fn a_refused_cancel_or_tpsl_keeps_what_its_first_transaction_filled() {
    let h = H::new();
    let id = h.limit("Buy", "0.1", "49000").await.order_id;
    h.quote("48990", "49000", "49000", None); // fills it

    let before = h.store.transactions.load(Ordering::SeqCst);
    assert_eq!(
        refusal(h.demo.cancel(USER, &id).await),
        "This order is no longer open"
    );
    assert_eq!(h.store.transactions.load(Ordering::SeqCst), before + 2);
    let rows = h.store.rows().await;
    assert_eq!(
        rows.orders
            .iter()
            .find(|o| o.order_id == id)
            .unwrap()
            .status,
        "Filled"
    );
    same("0.1", &rows.positions[0].size.to_string());

    assert_eq!(h.limit("Buy", "0.1", "48500").await.order_status, "New");
    h.quote("48490", "48500", "48500", None); // fills the second
    assert_eq!(
        refusal(h.tpsl(Some("48000"), None).await),
        "Take profit must be above the last price (48,500)"
    );
    let rows = h.store.rows().await;
    same("0.2", &rows.positions[0].size.to_string());
    assert!(rows.orders.iter().all(|o| o.status != "New"));

    // and a transaction dropped without commit does roll back
    let balance = rows.accounts[0].balance;
    {
        let mut tx = h.store.begin().await.unwrap();
        let mut a = tx.lock_account(USER).await.unwrap().unwrap();
        a.balance = Decimal::ZERO;
        tx.save_account(&a).await.unwrap();
    }
    assert_eq!(h.store.rows().await.accounts[0].balance, balance);
}

#[tokio::test]
async fn only_the_balance_asks_for_the_price_of_spot_coins_held() {
    let h = H::new();
    assert_eq!(
        h.order(SPOT, "Buy", "0.01", None).await.order_status,
        "Filled"
    );
    h.market.clear_calls();

    h.positions(None).await;
    h.demo.open_orders(USER, Some(SPOT), &None).await.unwrap();
    h.demo.orders(USER, Some(SPOT), &None).await.unwrap();
    assert_eq!(h.market.calls(SPOT, "BTCUSDT"), 0); // nothing can happen to coins held without an order

    h.bal().await;
    assert_eq!(h.market.calls(SPOT, "BTCUSDT"), 1); // the balance values them
}

#[tokio::test]
async fn several_markets_quotes_are_fetched_at_the_same_time() {
    let h = H::new();
    h.order(LINEAR, "Buy", "0.01", Some(10)).await;
    h.order(SPOT, "Buy", "0.01", None).await;
    {
        let mut b = h.market.barrier.lock().unwrap();
        *b = Some((
            Arc::new(Barrier::new(2)),
            HashSet::from([market_key(LINEAR, "BTCUSDT"), market_key(SPOT, "BTCUSDT")]),
        ));
    }
    h.market.clear_calls();

    h.bal().await;

    assert!(
        h.market.together.load(Ordering::SeqCst),
        "the two markets' quotes were fetched side by side"
    );
    assert_eq!(h.market.calls(LINEAR, "BTCUSDT"), 1);
    assert_eq!(h.market.calls(SPOT, "BTCUSDT"), 1);
}

// ---- the matcher (DemoMatcherTest) ----

#[tokio::test]
async fn each_account_is_processed_with_the_quotes_and_one_failure_doesnt_stop_the_others() {
    let h = H::new();
    let limit = |user: i64, category: &str, symbol: &str, price: &str| {
        let req = OrderRequest {
            category: Some(category.to_string()),
            symbol: Some(symbol.to_string()),
            side: Some("Buy".to_string()),
            qty: Some("0.01".to_string()),
            order_type: Some("Limit".to_string()),
            price: Some(price.to_string()),
            ..OrderRequest::default()
        };
        let demo = h.demo.clone();
        async move { demo.place_order(user, Some(req)).await.unwrap() }
    };
    limit(1, LINEAR, "BTCUSDT", "49000").await;
    limit(2, LINEAR, "ETHUSDT", "2900").await;
    limit(3, LINEAR, "BTCUSDT", "49000").await;
    limit(3, SPOT, "BTCUSDT", "49000").await;
    h.quote("48900", "48910", "48900", None);
    h.eth_down(); // no price for ETHUSDT this time
    *h.store.fail_user.lock().unwrap() = Some(1);

    let down = AtomicBool::new(false);
    let report = h.demo.run_matcher(&down).await;

    assert_eq!(report.failed, 1); // user 1
    assert_eq!(report.accounts, 1); // user 3; user 2 has no price for its market
    let rows = h.store.rows().await;
    let status = |user: i64, category: &str| -> String {
        rows.orders
            .iter()
            .find(|o| o.user_id == user && o.category == category)
            .map(|o| o.status.clone())
            .unwrap_or_default()
    };
    assert_eq!(status(1, LINEAR), "New");
    assert_eq!(status(2, LINEAR), "New");
    assert_eq!(status(3, LINEAR), "Filled");
    assert_eq!(status(3, SPOT), "Filled");
}

#[tokio::test]
async fn a_run_that_cant_list_the_accounts_is_skipped_and_the_next_one_works_again() {
    let h = H::new();
    h.limit("Buy", "0.1", "49000").await;
    h.quote("48900", "48910", "48900", None);
    h.store.fail_watch.store(2, Ordering::SeqCst);
    let down = AtomicBool::new(false);

    let skipped = h.demo.run_matcher(&down).await; // logged at WARN, not thrown
    assert_eq!(skipped.accounts, 0);
    assert!(skipped.listing_failed);
    assert!(down.load(Ordering::SeqCst));
    assert_eq!(h.demo.run_matcher(&down).await.accounts, 0); // not logged again
    assert_eq!(h.store.rows().await.orders[0].status, "New");
    let report = h.demo.run_matcher(&down).await;
    assert_eq!(report.accounts, 1);
    assert!(!report.listing_failed);
    assert!(!down.load(Ordering::SeqCst));
    assert_eq!(h.store.rows().await.orders[0].status, "Filled");
}

// ---- JSON ----

#[tokio::test]
async fn the_json_has_the_java_field_names() {
    let h = H::new();
    let o = h.limit("Buy", "0.1", "49000").await;
    let v = serde_json::to_value(&o).unwrap();
    for k in [
        "orderId",
        "symbol",
        "side",
        "orderType",
        "qty",
        "cumExecQty",
        "avgPrice",
        "cumExecValue",
        "cumExecFee",
        "realisedPnl",
        "orderStatus",
        "rejectReason",
        "createdTime",
        "price",
        "timeInForce",
        "reduceOnly",
        "leverage",
        "takeProfit",
        "stopLoss",
        "triggerPrice",
        "stopOrderType",
        "leavesQty",
        "updatedTime",
    ] {
        assert!(v.get(k).is_some(), "order has {k}");
    }
    assert_eq!(v["reduceOnly"], serde_json::json!(false));
    assert_eq!(v["avgPrice"], serde_json::json!("0"));
    assert_eq!(v["cumExecValue"], serde_json::json!("0.0000"));
    assert_eq!(v["leverage"], serde_json::json!("10"));

    h.order(SPOT, "Buy", "0.01", None).await;
    let b = serde_json::to_value(h.bal().await).unwrap();
    assert_eq!(b["demo"], serde_json::json!(true));
    assert_eq!(b["startingBalance"], serde_json::json!("10000.0000"));
    assert!(b.get("totalOrderIM").is_some());
    assert!(b["coins"][0].get("avgPrice").is_none()); // USDT has no avgPrice / free
    assert!(b["coins"][0].get("free").is_none());
    assert!(b["coins"][1].get("free").is_some());

    h.order(LINEAR, "Buy", "0.01", Some(10)).await;
    let p = serde_json::to_value(h.position().await.unwrap()).unwrap();
    for k in [
        "symbol",
        "side",
        "size",
        "avgPrice",
        "markPrice",
        "unrealisedPnl",
        "leverage",
        "liqPrice",
        "positionValue",
        "positionIM",
        "takeProfit",
        "stopLoss",
    ] {
        assert!(p.get(k).is_some(), "position has {k}");
    }
}

#[test]
fn request_bodies_are_read_as_leniently_as_jackson_did() {
    let r: OrderRequest = serde_json::from_str(
        r#"{"category":"linear","symbol":"BTCUSDT","side":"Buy","qty":0.1,"leverage":"10",
            "reduceOnly":"true","takeProfit":52000,"unknown":1}"#,
    )
    .unwrap();
    assert_eq!(r.qty.as_deref(), Some("0.1"));
    assert_eq!(r.leverage, Some(10));
    assert_eq!(r.reduce_only, Some(true));
    assert_eq!(r.take_profit.as_deref(), Some("52000"));
    assert_eq!(r.stop_loss, None);
    let r: OrderRequest = serde_json::from_str(r#"{"leverage":10.7,"reduceOnly":null}"#).unwrap();
    assert_eq!(r.leverage, Some(10));
    assert_eq!(r.reduce_only, None);
    assert!(serde_json::from_str::<OrderRequest>(r#"{"reduceOnly":"yes"}"#).is_err());
    assert!(serde_json::from_str::<OrderRequest>(r#"{"qty":{"a":1}}"#).is_err());
    assert!(serde_json::from_str::<OrderRequest>(r#"{"leverage":"ten"}"#).is_err());
    let t: TpslRequest = serde_json::from_str(r#"{"symbol":"BTCUSDT","takeProfit":""}"#).unwrap();
    assert_eq!(t.take_profit.as_deref(), Some(""));
    assert_eq!(t.stop_loss, None);
    let none: Option<OrderRequest> = serde_json::from_str("null").unwrap();
    assert!(none.is_none());
}

// ---- Postgres and HTTP (CI) ----

#[tokio::test]
async fn postgres_and_http() {
    use tower::ServiceExt;

    if std::env::var("DATABASE_URL").is_err() {
        eprintln!("skipped: DATABASE_URL not set");
        return;
    }
    let cfg = crate::config::Config::for_tests();
    let mock = Arc::new(MockMarket::new()); // BTCUSDT 59,999.9 / 60,000.1, tick 0.10
    let state = crate::state::AppState::with_market(cfg, mock.clone());
    let pool = state.db.pool().await.expect("database").clone();
    let email = format!("demo-test-{}@example.com", uuid::Uuid::new_v4().simple());
    let user = crate::models::User::insert(
        &pool,
        Some("Demo Test"),
        &email,
        "not-a-real-hash",
        crate::models::UserRole::Customer,
    )
    .await
    .expect("user");
    let demo = Demo::new(
        Arc::new(super::store::PgStore::new(state.db.clone())),
        mock.clone(),
    );

    // the service against Postgres
    same(
        "10000",
        &demo.balance(user.id).await.unwrap().total_wallet_balance,
    );
    let filled = demo
        .place_order(
            user.id,
            Some(OrderRequest::market(
                LINEAR,
                "BTCUSDT",
                "Buy",
                "0.01",
                Some(10),
            )),
        )
        .await
        .unwrap();
    assert_eq!(filled.order_status, "Filled");
    same("60000.1", &filled.avg_price);
    let resting = demo
        .place_order(
            user.id,
            Some(OrderRequest {
                category: Some(LINEAR.to_string()),
                symbol: Some("BTCUSDT".to_string()),
                side: Some("Buy".to_string()),
                qty: Some("0.01".to_string()),
                order_type: Some("Limit".to_string()),
                price: Some("59000".to_string()),
                ..OrderRequest::default()
            }),
        )
        .await
        .unwrap();
    assert_eq!(resting.order_status, "New");
    let sym = Some("BTCUSDT".to_string());
    assert_eq!(
        demo.open_orders(user.id, Some(LINEAR), &sym)
            .await
            .unwrap()
            .len(),
        1
    );
    let cancelled = demo.cancel(user.id, &resting.order_id).await.unwrap();
    assert_eq!(cancelled.order_status, "Cancelled");
    let pos = demo
        .set_tpsl(
            user.id,
            Some(TpslRequest {
                symbol: sym.clone(),
                take_profit: Some("65000".to_string()),
                stop_loss: Some("58000".to_string()),
            }),
        )
        .await
        .unwrap();
    same("65000", &pos.take_profit);
    // a resting buy the matcher fills, and a TP that closes the position afterwards
    let resting = demo
        .place_order(
            user.id,
            Some(OrderRequest {
                category: Some(LINEAR.to_string()),
                symbol: Some("BTCUSDT".to_string()),
                side: Some("Buy".to_string()),
                qty: Some("0.01".to_string()),
                order_type: Some("Limit".to_string()),
                price: Some("59500".to_string()),
                ..OrderRequest::default()
            }),
        )
        .await
        .unwrap();
    mock.set_quote(LINEAR, "BTCUSDT", d("59400"), d("59400.1"), d("59400"));
    // the matcher's queries, for this user only (a full pass would also touch other tests' accounts)
    let mine: Vec<MarketRef> = demo
        .watch_list()
        .await
        .unwrap()
        .into_iter()
        .filter(|r| r.user_id == user.id)
        .collect();
    assert!(mine.contains(&MarketRef::new(user.id, LINEAR, "BTCUSDT")));
    let prices = demo.fetch_quotes(&mine).await;
    demo.match_user(user.id, &prices).await.unwrap();
    let state_view = demo.state(user.id, Some(LINEAR), &sym).await.unwrap();
    assert!(state_view.open_orders.is_empty());
    assert!(state_view
        .orders
        .iter()
        .any(|o| o.order_id == resting.order_id && o.order_status == "Filled"));
    same("0.02", &state_view.positions[0].size);
    mock.set_quote(LINEAR, "BTCUSDT", d("66000"), d("66000.1"), d("66000"));
    assert!(demo.positions(user.id, &sym).await.unwrap().is_empty());
    let history = demo.orders(user.id, Some(LINEAR), &sym).await.unwrap();
    assert_eq!(history[0].stop_order_type, "TakeProfit");

    // the HTTP routes
    mock.set_quote(LINEAR, "BTCUSDT", d("59999.9"), d("60000.1"), d("60000"));
    let token = crate::auth::issue_token(&state.cfg, &email, "").unwrap();
    let app = crate::app(state.clone());
    let body = r#"{"category":"linear","symbol":"BTCUSDT","side":"Sell","qty":"0.01","leverage":5,
                   "orderType":"Market"}"#;
    let res = app
        .clone()
        .oneshot(
            axum::http::Request::builder()
                .method("POST")
                .uri("/api/exchange/demo/orders")
                .header("Authorization", format!("Bearer {token}"))
                .header("Content-Type", "application/json")
                .body(axum::body::Body::from(body))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(res.status(), axum::http::StatusCode::OK);
    let bytes = axum::body::to_bytes(res.into_body(), 1 << 20)
        .await
        .unwrap();
    let v: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(v["orderStatus"], serde_json::json!("Filled"));

    let res = app
        .clone()
        .oneshot(
            axum::http::Request::builder()
                .uri("/api/exchange/demo/state?symbol=BTCUSDT")
                .header("Authorization", format!("Bearer {token}"))
                .body(axum::body::Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(res.status(), axum::http::StatusCode::OK);
    let bytes = axum::body::to_bytes(res.into_body(), 1 << 20)
        .await
        .unwrap();
    let v: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
    assert!(v["balance"]["totalWalletBalance"].is_string());
    assert!(v["openOrders"].is_array());

    let res = app
        .clone()
        .oneshot(
            axum::http::Request::builder()
                .method("POST")
                .uri("/api/exchange/demo/orders")
                .header("Authorization", format!("Bearer {token}"))
                .header("Content-Type", "application/json")
                .body(axum::body::Body::from(
                    r#"{"category":"linear","reduceOnly":"yes"}"#,
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(res.status(), axum::http::StatusCode::BAD_REQUEST);

    let res = app
        .clone()
        .oneshot(
            axum::http::Request::builder()
                .method("POST")
                .uri("/api/exchange/demo/orders/demo-nope/cancel")
                .header("Authorization", format!("Bearer {token}"))
                .body(axum::body::Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(res.status(), axum::http::StatusCode::NOT_FOUND);

    let res = app
        .clone()
        .oneshot(
            axum::http::Request::builder()
                .uri("/api/exchange/demo/balance")
                .body(axum::body::Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(res.status(), axum::http::StatusCode::UNAUTHORIZED);

    let res = app
        .oneshot(
            axum::http::Request::builder()
                .uri("/api/exchange/demo/cron/match")
                .header("Authorization", "Bearer wrong")
                .body(axum::body::Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(res.status(), axum::http::StatusCode::UNAUTHORIZED);

    let after = demo.reset(user.id).await.unwrap();
    same("10000", &after.total_wallet_balance);
    assert!(demo
        .orders(user.id, Some(LINEAR), &None)
        .await
        .unwrap()
        .is_empty());
}

#[test]
fn errors_are_app_errors() {
    // the type the handlers return for a refusal
    let e: AppError = AppError::bad_request("x");
    assert_eq!(e.message(), "x");
}
