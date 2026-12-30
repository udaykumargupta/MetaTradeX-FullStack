//! Market data (spec section 4): instrument rules and live quotes, replacing the Go MarketData service for the
//! backend.
//!
//! Ports `Backend/src/main/java/com/Uday/demo/DemoQuotes.java` (750 ms quote cache, single flight per market,
//! 5 s back-off after a failure with one log line per outage, the last good quote),
//! `Backend/src/main/java/com/Uday/service/MarketPriceServiceImpl.java` (`fill_price`) and the REST half of
//! `MarketData/internal/bybit/rest.go` (instruments-info and tickers parsing, `resolve`).
//!
//! * `bybit::BybitMarket`: Bybit's public REST API (`BYBIT_API_URL`).
//! * `mock::MockMarket`: fixed, settable prices (tests and CI).
//!
//! Errors: `MarketError::NotFound` answers 400 ("There is no X market"), `MarketError::Unavailable` 503, with
//! the same messages the Java code used. `AppError: From<MarketError>`, so `?` works in handlers.

pub mod bybit;
pub mod mock;

use std::sync::Arc;

use async_trait::async_trait;
use axum::http::StatusCode;
use chrono::{DateTime, Utc};
use rust_decimal::prelude::ToPrimitive;
use rust_decimal::Decimal;
use serde::Serialize;

use crate::config::{Config, MarketProvider};

/// USDT perpetuals.
pub const LINEAR: &str = "linear";
/// Spot.
pub const SPOT: &str = "spot";

/// The message for a market that does not exist (400).
pub fn no_market_message(symbol: &str) -> String {
    format!("There is no {symbol} market")
}

/// The message when the exchange can't be reached (503).
pub const UNAVAILABLE_MESSAGE: &str =
    "Live prices are unavailable right now. Try again in a moment.";

/// The message when the market has no bid or ask right now (503).
pub fn no_live_price_message(symbol: &str) -> String {
    format!("No live price for {symbol} right now. Try again in a moment.")
}

/// Why market data could not be had.
#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
pub enum MarketError {
    /// No such trading market: 400 with the message.
    #[error("{0}")]
    NotFound(String),
    /// No live data right now (exchange unreachable, empty book, backing off): 503 with the message.
    #[error("{0}")]
    Unavailable(String),
}

impl MarketError {
    /// 400 for `NotFound`, 503 for `Unavailable` (what `DemoQuotes` threw).
    pub fn status(&self) -> StatusCode {
        match self {
            MarketError::NotFound(_) => StatusCode::BAD_REQUEST,
            MarketError::Unavailable(_) => StatusCode::SERVICE_UNAVAILABLE,
        }
    }

    /// The message for the user.
    pub fn message(&self) -> &str {
        match self {
            MarketError::NotFound(m) => m.as_str(),
            MarketError::Unavailable(m) => m.as_str(),
        }
    }

    pub fn is_not_found(&self) -> bool {
        matches!(self, MarketError::NotFound(_))
    }
}

/// One tradable market and the rules its prices and sizes follow (`DemoQuotes.Market` + Go's `Instrument`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Instrument {
    /// "linear" or "spot".
    pub category: String,
    /// e.g. "BTCUSDT".
    pub symbol: String,
    /// The base coin, e.g. "BTC".
    pub base: String,
    /// The quote coin, e.g. "USDT".
    pub quote: String,
    /// The price step, e.g. 0.10 (serialised as a string).
    pub tick_size: Decimal,
    /// Decimals of the tick (0.10 -> 1).
    pub price_decimals: u32,
    /// Decimals of the size step (linear qtyStep, spot basePrecision; 0.001 -> 3).
    pub size_decimals: u32,
}

/// The top of the book and the last price (`DemoQuotes.Quote`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Quote {
    pub bid: Decimal,
    pub ask: Decimal,
    pub last: Decimal,
    /// When it was read; `None` means "treat as fresh" (quotes made by hand in tests).
    pub at: Option<DateTime<Utc>>,
}

impl Quote {
    /// A quote with no read time (treated as fresh).
    pub fn new(bid: Decimal, ask: Decimal, last: Decimal) -> Quote {
        Quote {
            bid,
            ask,
            last,
            at: None,
        }
    }

    /// The price a market order fills at: the best ask for "Buy", the best bid otherwise.
    pub fn fill(&self, side: &str) -> Decimal {
        if side == "Buy" {
            self.ask
        } else {
            self.bid
        }
    }
}

/// The 24 h ticker of a market (Bybit /v5/market/tickers). Fields the exchange leaves empty are `None`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Ticker {
    pub category: String,
    pub symbol: String,
    pub last_price: Option<Decimal>,
    pub bid: Option<Decimal>,
    pub ask: Option<Decimal>,
    /// Perpetuals only.
    pub mark_price: Option<Decimal>,
    /// Perpetuals only.
    pub index_price: Option<Decimal>,
    pub prev_price_24h: Option<Decimal>,
    /// The 24 h change as a fraction (0.0123 = +1.23 %).
    pub price_24h_pcnt: Option<Decimal>,
    pub high_price_24h: Option<Decimal>,
    pub low_price_24h: Option<Decimal>,
    pub volume_24h: Option<Decimal>,
    pub turnover_24h: Option<Decimal>,
    /// Perpetuals only.
    pub funding_rate: Option<Decimal>,
    /// Perpetuals only, epoch milliseconds.
    pub next_funding_time: Option<i64>,
}

/// Where prices come from. Implementations are shared by every request (`Arc<dyn MarketData>` in `AppState`).
#[async_trait]
pub trait MarketData: Send + Sync {
    /// The market's rules (cached). `NotFound` (400) when there is no such trading market, `Unavailable` (503)
    /// when the listing can't be read.
    async fn instrument(&self, category: &str, symbol: &str) -> Result<Instrument, MarketError>;

    /// The live quote (at most 750 ms old for Bybit). `Unavailable` when there is none right now. Concurrent
    /// callers for the same market share one fetch.
    async fn quote(&self, category: &str, symbol: &str) -> Result<Quote, MarketError>;

    /// The last good quote of the market, however old, or `None` when it never had one. Only for valuing what
    /// is held while the live price is missing: nothing should fill or close at it.
    fn last_good(&self, category: &str, symbol: &str) -> Option<Quote>;

    /// The 24 h ticker (not cached).
    async fn ticker(&self, category: &str, symbol: &str) -> Result<Ticker, MarketError>;

    /// The USDT market of a coin: the perpetual if there is one, else spot (Go's `Resolve`).
    async fn resolve(&self, base: &str) -> Result<Instrument, MarketError> {
        let base = base.trim().to_ascii_uppercase();
        let symbol = format!("{base}USDT");
        if base.is_empty() || !valid_symbol(&symbol) {
            return Err(MarketError::NotFound(no_market_message(&symbol)));
        }
        let mut last_err = MarketError::NotFound(no_market_message(&symbol));
        for category in [LINEAR, SPOT] {
            match self.instrument(category, &symbol).await {
                Ok(inst) => return Ok(inst),
                Err(MarketError::NotFound(_)) => {}
                Err(e) => last_err = e,
            }
        }
        Err(last_err)
    }

    /// `MarketPriceService.fillPrice`: the best ask for a buy or the best bid for a sell on the coin's USDT
    /// market, or `None` when there is no market for the coin or no live price (the caller then keeps the
    /// coin's CoinGecko price). `base` is the coin's symbol, e.g. "btc".
    async fn fill_price(&self, base: &str, buy: bool) -> Option<f64> {
        if base.trim().is_empty() {
            return None;
        }
        let inst = match self.resolve(base).await {
            Ok(i) => i,
            Err(e) => {
                tracing::warn!(base, reason = e.message(), "no live price");
                return None;
            }
        };
        let quote = match self.quote(&inst.category, &inst.symbol).await {
            Ok(q) => q,
            Err(e) => {
                tracing::warn!(base, reason = e.message(), "no live price");
                return None;
            }
        };
        let price = if buy { quote.ask } else { quote.bid };
        match price.to_f64() {
            Some(p) if p > 0.0 && p.is_finite() => Some(p),
            _ => None,
        }
    }
}

/// The market-data provider the configuration asks for.
pub fn from_config(cfg: &Config, http: reqwest::Client) -> Arc<dyn MarketData> {
    match cfg.market_provider {
        MarketProvider::Bybit => Arc::new(bybit::BybitMarket::new(cfg.bybit_api_url.clone(), http)),
        MarketProvider::Mock => Arc::new(mock::MockMarket::new()),
    }
}

/// How a market is named in maps of quotes: "linear:BTCUSDT" (`DemoMarketRef.key`).
pub fn market_key(category: &str, symbol: &str) -> String {
    format!("{category}:{symbol}")
}

/// True for the categories served: "linear" and "spot".
pub fn valid_category(category: &str) -> bool {
    category == LINEAR || category == SPOT
}

/// True when `symbol` looks like an exchange symbol: 2 to 30 of A-Z and 0-9 (BTCUSDT, 1000PEPEUSDT).
pub fn valid_symbol(symbol: &str) -> bool {
    let len = symbol.len();
    (2..=30).contains(&len)
        && symbol
            .bytes()
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
}

/// Decimals of a step written as a decimal string, ignoring trailing zeros: "0.010" -> 2, "1" -> 0.
pub fn decimals_of(step: &str) -> u32 {
    match step.trim().split_once('.') {
        None => 0,
        Some((_, frac)) => frac.trim_end_matches('0').len() as u32,
    }
}

/// A strictly positive decimal from a string, else `None` (empty, unparsable, zero or negative).
pub fn parse_positive(s: &str) -> Option<Decimal> {
    let t = s.trim();
    if t.is_empty() {
        return None;
    }
    match t.parse::<Decimal>() {
        Ok(d) if d > Decimal::ZERO => Some(d),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn symbols_and_categories() {
        assert!(valid_symbol("BTCUSDT"));
        assert!(valid_symbol("1000PEPEUSDT"));
        assert!(!valid_symbol("btcusdt"));
        assert!(!valid_symbol("B"));
        assert!(!valid_symbol("BTC-USDT"));
        assert!(valid_category("linear"));
        assert!(valid_category("spot"));
        assert!(!valid_category("inverse"));
    }

    #[test]
    fn decimals_ignore_trailing_zeros() {
        assert_eq!(decimals_of("0.10"), 1);
        assert_eq!(decimals_of("0.001"), 3);
        assert_eq!(decimals_of("1"), 0);
        assert_eq!(decimals_of("0.000001"), 6);
        assert_eq!(decimals_of("10.0"), 0);
    }

    #[test]
    fn positive_prices_only() {
        assert_eq!(parse_positive("1.5"), Some(Decimal::new(15, 1)));
        assert_eq!(parse_positive("0"), None);
        assert_eq!(parse_positive("-1"), None);
        assert_eq!(parse_positive(""), None);
        assert_eq!(parse_positive("abc"), None);
    }

    #[test]
    fn a_buy_fills_at_the_ask() {
        let q = Quote::new(
            Decimal::new(99, 0),
            Decimal::new(101, 0),
            Decimal::new(100, 0),
        );
        assert_eq!(q.fill("Buy"), Decimal::new(101, 0));
        assert_eq!(q.fill("Sell"), Decimal::new(99, 0));
    }

    #[tokio::test]
    async fn resolve_prefers_the_perpetual() {
        let m = mock::MockMarket::new();
        let inst = m.resolve("btc").await.unwrap();
        assert_eq!(inst.category, LINEAR);
        assert_eq!(inst.symbol, "BTCUSDT");
        assert!(m.resolve("NOPE").await.unwrap_err().is_not_found());
    }

    #[tokio::test]
    async fn fill_price_uses_the_side() {
        let m = mock::MockMarket::new();
        m.set_quote(
            LINEAR,
            "BTCUSDT",
            Decimal::new(100, 0),
            Decimal::new(102, 0),
            Decimal::new(101, 0),
        );
        assert_eq!(m.fill_price("btc", true).await, Some(102.0));
        assert_eq!(m.fill_price("btc", false).await, Some(100.0));
        assert_eq!(m.fill_price("nope", true).await, None);
    }
}
