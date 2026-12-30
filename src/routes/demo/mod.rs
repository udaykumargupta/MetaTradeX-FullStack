//! Module: demo. Ports the whole `com.Uday.demo` package: `DemoTradingController`, `DemoTradingService`,
//! `DemoMatcher` (+ `DemoMatcherConfig`), `DemoQuotes` (now `crate::market`), the entities `DemoAccount`,
//! `DemoPosition`, `DemoOrder`, `DemoMarketRef` and their repositories. Adds `GET /api/exchange/demo/cron/match`
//! (Bearer `CRON_SECRET`) for a scheduler on Vercel, where there is no background loop.
//!
//! Demo trading: market and limit orders on perpetuals (long and short, with leverage) and spot, at live
//! prices, with play USDT. Nothing is sent to an exchange. The rules, close to a USDT perpetual account in
//! one-way mode:
//! - a buy adds to a long or reduces a short (a sell the other way); an order bigger than the position closes
//!   it and opens the other side with the rest;
//! - a market order fills at once at the best ask (buy) / best bid (sell); so does a GTC limit order that is
//!   marketable when placed, as a taker. A post-only one is cancelled instead. Any other limit order rests
//!   (status New) until the price reaches it, then fills in full at its own price as a maker. Taker fees
//!   0.055% (perpetuals) and 0.1% (spot); maker 0.02% and 0.1%;
//! - the available balance is the wallet balance plus unrealised profit and loss, minus the margin of open
//!   positions and the margin held for open orders (per perpetual market the larger of the buy and the sell
//!   side's cost; spot buys hold their value plus fee, spot sells lock their coins);
//! - reduce-only orders only ever close: refused with no position to reduce, trimmed to the position, and
//!   cancelled once the position is closed or flipped;
//! - a perpetual position may have a take profit and a stop loss on the last price; when one is crossed the
//!   whole position closes at that price as a taker. Orders may carry TP/SL for the position they leave;
//! - a perpetual position is liquidated at its liquidation price (isolated-margin estimate, 0.5% maintenance
//!   margin) once the last price has crossed it; its reduce-only orders and the orders that would add to it
//!   are cancelled;
//! - processing works through all of that whenever the account is read or traded, and every second for every
//!   account with open orders or positions (the matcher): per market, the crossed events in the order the
//!   price reached them (farthest from the last price first). While a perpetual position has no price at all,
//!   nothing that takes funds fills or is placed (503); closing and reduce-only orders go on as usual;
//! - a rejected order is kept in the history; malformed input is a 400 with no row.
//!
//! Layout: `rules` (constants and number helpers), `model` (rows and JSON), `engine` (the rules over an
//! in-memory account state, no I/O), `store` (`Store` trait, `PgStore`, `MemStore`), `service` (checks,
//! quotes, transactions, matcher). Errors answer `{ "message": "..." }` (400 / 404 / 503).

pub mod engine;
pub mod model;
pub mod rules;
pub mod service;
pub mod store;

#[cfg(test)]
mod tests;

use std::future::Future;
use std::panic::AssertUnwindSafe;
use std::sync::atomic::AtomicBool;
use std::sync::Arc;

use axum::extract::{Path, State};
use axum::http::HeaderMap;
use axum::response::Response;
use axum::routing::{get, post};
use axum::Router;
use futures::FutureExt;
use serde::Deserialize;
use serde_json::json;

use crate::auth::{require_cron_secret, CurrentUser};
use crate::error::{ok, AppError, AppResult};
use crate::extract::{JsonBody, QueryParams};
use crate::market::LINEAR;
use crate::state::AppState;

use self::service::{CancelAllRequest, Demo, MatchReport, OrderRequest, TpslRequest};
use self::store::PgStore;

/// This module's routes.
pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/exchange/demo/balance", get(balance))
        .route("/api/exchange/demo/positions", get(positions))
        .route("/api/exchange/demo/orders", get(orders).post(place_order))
        .route("/api/exchange/demo/open-orders", get(open_orders))
        .route("/api/exchange/demo/state", get(state_of))
        .route("/api/exchange/demo/orders/{orderId}/cancel", post(cancel))
        .route("/api/exchange/demo/orders/cancel-all", post(cancel_all))
        .route("/api/exchange/demo/positions/tpsl", post(set_tpsl))
        .route("/api/exchange/demo/reset", post(reset))
        .route("/api/exchange/demo/cron/match", get(cron_match))
}

/// Remembers between matcher passes that the accounts could not be listed (logged once per outage).
static MATCHER_DOWN: AtomicBool = AtomicBool::new(false);

/// One pass of the demo matcher over every account with open orders or positions: fills resting limit
/// orders, fires TP/SL and liquidates. Errors are logged, never returned (the caller just runs it again).
pub async fn run_matcher_once(state: &AppState) {
    let _ = run_matcher(state).await;
}

async fn run_matcher(state: &AppState) -> MatchReport {
    if !state.db.is_configured() {
        return MatchReport::default();
    }
    service(state).run_matcher(&MATCHER_DOWN).await
}

/// The service over the Postgres store and the app's market data.
fn service(state: &AppState) -> Demo {
    Demo::new(
        Arc::new(PgStore::new(state.db.clone())),
        state.market.clone(),
    )
}

/// Runs `fut`, turning a panic (e.g. a Decimal overflow on absurd input) into a 500 instead of a dropped
/// connection. The transaction it held is rolled back when dropped.
pub(crate) async fn guard<T, F>(fut: F) -> AppResult<T>
where
    F: Future<Output = AppResult<T>>,
{
    match AssertUnwindSafe(fut).catch_unwind().await {
        Ok(result) => result,
        Err(_) => Err(AppError::internal("demo trading panicked")),
    }
}

/// `?category=&symbol=` (category defaults to linear, also when empty, like Spring's `defaultValue`).
#[derive(Debug, Default, Deserialize)]
struct MarketQuery {
    #[serde(default)]
    category: Option<String>,
    #[serde(default)]
    symbol: Option<String>,
}

impl MarketQuery {
    fn category(&self) -> String {
        match self.category.as_deref() {
            Some(c) if !c.is_empty() => c.to_string(),
            _ => LINEAR.to_string(),
        }
    }
}

/// GET /api/exchange/demo/balance: balances (the account is made with 10,000 USDT on first use).
async fn balance(
    CurrentUser(user): CurrentUser,
    State(state): State<AppState>,
) -> AppResult<Response> {
    let demo = service(&state);
    Ok(ok(guard(demo.balance(user.id)).await?))
}

/// GET /api/exchange/demo/positions?symbol=: open perpetual positions.
async fn positions(
    CurrentUser(user): CurrentUser,
    State(state): State<AppState>,
    QueryParams(q): QueryParams<MarketQuery>,
) -> AppResult<Response> {
    let demo = service(&state);
    Ok(ok(guard(demo.positions(user.id, &q.symbol)).await?))
}

/// GET /api/exchange/demo/orders?category=&symbol=: the order history, latest change first.
async fn orders(
    CurrentUser(user): CurrentUser,
    State(state): State<AppState>,
    QueryParams(q): QueryParams<MarketQuery>,
) -> AppResult<Response> {
    let demo = service(&state);
    let category = q.category();
    Ok(ok(guard(demo.orders(
        user.id,
        Some(category.as_str()),
        &q.symbol,
    ))
    .await?))
}

/// GET /api/exchange/demo/open-orders?category=&symbol=: resting limit orders, newest first.
async fn open_orders(
    CurrentUser(user): CurrentUser,
    State(state): State<AppState>,
    QueryParams(q): QueryParams<MarketQuery>,
) -> AppResult<Response> {
    let demo = service(&state);
    let category = q.category();
    Ok(ok(guard(demo.open_orders(
        user.id,
        Some(category.as_str()),
        &q.symbol,
    ))
    .await?))
}

/// GET /api/exchange/demo/state?category=&symbol= (symbol required): `{ balance, positions, openOrders,
/// orders }` from one processing of the account.
async fn state_of(
    CurrentUser(user): CurrentUser,
    State(state): State<AppState>,
    QueryParams(q): QueryParams<MarketQuery>,
) -> AppResult<Response> {
    let demo = service(&state);
    let category = q.category();
    Ok(ok(guard(demo.state(
        user.id,
        Some(category.as_str()),
        &q.symbol,
    ))
    .await?))
}

/// POST /api/exchange/demo/orders: a market or limit order, answered with the order (Filled, New, Cancelled
/// or Rejected).
async fn place_order(
    CurrentUser(user): CurrentUser,
    State(state): State<AppState>,
    JsonBody(req): JsonBody<Option<OrderRequest>>,
) -> AppResult<Response> {
    let demo = service(&state);
    Ok(ok(guard(demo.place_order(user.id, req)).await?))
}

/// POST /api/exchange/demo/orders/{orderId}/cancel: cancels an open order.
async fn cancel(
    CurrentUser(user): CurrentUser,
    State(state): State<AppState>,
    Path(order_id): Path<String>,
) -> AppResult<Response> {
    let demo = service(&state);
    Ok(ok(guard(demo.cancel(user.id, &order_id)).await?))
}

/// POST /api/exchange/demo/orders/cancel-all: cancels every open order in `{ category, symbol? }`.
async fn cancel_all(
    CurrentUser(user): CurrentUser,
    State(state): State<AppState>,
    JsonBody(req): JsonBody<Option<CancelAllRequest>>,
) -> AppResult<Response> {
    let demo = service(&state);
    Ok(ok(guard(demo.cancel_all(user.id, req)).await?))
}

/// POST /api/exchange/demo/positions/tpsl: sets a position's `{ symbol, takeProfit, stopLoss }` ("" clears).
async fn set_tpsl(
    CurrentUser(user): CurrentUser,
    State(state): State<AppState>,
    JsonBody(req): JsonBody<Option<TpslRequest>>,
) -> AppResult<Response> {
    let demo = service(&state);
    Ok(ok(guard(demo.set_tpsl(user.id, req)).await?))
}

/// POST /api/exchange/demo/reset: back to the starting balance.
async fn reset(
    CurrentUser(user): CurrentUser,
    State(state): State<AppState>,
) -> AppResult<Response> {
    let demo = service(&state);
    Ok(ok(guard(demo.reset(user.id)).await?))
}

/// GET /api/exchange/demo/cron/match (Authorization: Bearer $CRON_SECRET): one matcher pass, for a scheduler
/// (Vercel cron) where no background loop runs. 503 when CRON_SECRET is unset, 401 when the secret is wrong,
/// 503 when the database is unreachable or the accounts to process could not be listed (the pass did nothing).
async fn cron_match(State(state): State<AppState>, headers: HeaderMap) -> AppResult<Response> {
    require_cron_secret(&state.cfg, &headers)?;
    state.db.pool().await?; // 503 when the database is unreachable, rather than an empty pass
    let report = run_matcher(&state).await;
    if report.listing_failed {
        // a scheduler must see a skipped pass, not an empty success
        return Err(AppError::unavailable(
            "The demo accounts could not be listed",
        ));
    }
    Ok(ok(json!({
        "status": "ok",
        "markets": report.markets,
        "accounts": report.accounts,
        "failed": report.failed,
    })))
}
