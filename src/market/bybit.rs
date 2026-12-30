//! Bybit public REST market data (ports `DemoQuotes.java` and the REST half of
//! `MarketData/internal/bybit/rest.go`).
//!
//! * Instruments: `/v5/market/instruments-info`, cached 10 minutes (a missing market for 1 minute; a network
//!   failure is not cached).
//! * Quotes: `/v5/market/tickers` (bid1Price, ask1Price, lastPrice in one call), cached 750 ms. Callers asking
//!   for the same market at the same moment wait for one fetch together (single flight per market).
//! * After a failure a market answers 503 for 5 s without asking again (instrument and quote share the
//!   back-off). The first failure of an outage is logged at WARN and the recovery at INFO.
//! * The last good quote of each market is kept for `last_good`.
//!
//! Bybit refuses some regions (US included) with HTTP 403: deploy the Vercel function in a region Bybit
//! serves (`vercel.json` uses bom1).

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use rust_decimal::Decimal;
use serde_json::Value;

use super::{
    decimals_of, market_key, no_live_price_message, no_market_message, parse_positive,
    valid_category, valid_symbol, Instrument, MarketData, MarketError, Quote, Ticker,
    UNAVAILABLE_MESSAGE,
};

/// A quote is served from the cache while younger than this.
pub const FRESH: Duration = Duration::from_millis(750);
/// After a failure, the market answers 503 without asking for this long.
pub const DOWN: Duration = Duration::from_secs(5);
/// How long a found instrument is cached.
pub const INSTRUMENT_TTL: Duration = Duration::from_secs(600);
/// How long "no such market" is cached.
pub const MISSING_TTL: Duration = Duration::from_secs(60);
/// One HTTP call to Bybit gives up after this.
pub const REQUEST_TIMEOUT: Duration = Duration::from_secs(4);

/// Bybit's "params error: symbol invalid".
const RET_CODE_SYMBOL_INVALID: i64 = 10001;

struct Failure {
    at: Instant,
    reason: String,
}

#[derive(Default)]
struct Caches {
    /// Instruments (or "missing") by market key, with when they were read.
    instruments: HashMap<String, (Instant, Result<Instrument, MarketError>)>,
    /// The last good quote of each market, with when it was read.
    recent: HashMap<String, (Instant, Quote)>,
    /// The last failure of each market that is backing off.
    down: HashMap<String, Failure>,
    /// Markets in an outage (logged once).
    outage: HashSet<String>,
}

/// Market data from Bybit's public REST API.
pub struct BybitMarket {
    base_url: String,
    http: reqwest::Client,
    caches: Mutex<Caches>,
    /// One async lock per fetch key: whoever asks while a fetch is under way waits for it.
    flights: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
}

impl BybitMarket {
    /// A client for `base_url` (e.g. https://api.bybit.com) using the shared HTTP client.
    pub fn new(base_url: String, http: reqwest::Client) -> BybitMarket {
        BybitMarket {
            base_url: base_url.trim_end_matches('/').to_string(),
            http,
            caches: Mutex::new(Caches::default()),
            flights: Mutex::new(HashMap::new()),
        }
    }

    fn caches(&self) -> std::sync::MutexGuard<'_, Caches> {
        self.caches.lock().unwrap_or_else(|p| p.into_inner())
    }

    fn flight(&self, key: &str) -> Arc<tokio::sync::Mutex<()>> {
        let mut map = self.flights.lock().unwrap_or_else(|p| p.into_inner());
        map.entry(key.to_string())
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
            .clone()
    }

    fn cached_instrument(&self, key: &str) -> Option<Result<Instrument, MarketError>> {
        let caches = self.caches();
        match caches.instruments.get(key) {
            Some((at, result)) => {
                let ttl = if result.is_ok() {
                    INSTRUMENT_TTL
                } else {
                    MISSING_TTL
                };
                if at.elapsed() < ttl {
                    Some(result.clone())
                } else {
                    None
                }
            }
            None => None,
        }
    }

    fn fresh_quote(&self, key: &str) -> Option<Quote> {
        let caches = self.caches();
        match caches.recent.get(key) {
            Some((at, q)) if at.elapsed() < FRESH => Some(q.clone()),
            _ => None,
        }
    }

    /// 503 without asking while the market's last failure is under 5 s old.
    fn backing_off(&self, key: &str) -> Result<(), MarketError> {
        let caches = self.caches();
        if let Some(f) = caches.down.get(key) {
            if f.at.elapsed() < DOWN {
                return Err(MarketError::Unavailable(f.reason.clone()));
            }
        }
        Ok(())
    }

    /// Notes a 503 for the back-off; the first of an outage is logged.
    fn failed(&self, key: &str, err: &MarketError, detail: Option<&str>) {
        if let MarketError::Unavailable(reason) = err {
            let mut caches = self.caches();
            caches.down.insert(
                key.to_string(),
                Failure {
                    at: Instant::now(),
                    reason: reason.clone(),
                },
            );
            if caches.outage.insert(key.to_string()) {
                tracing::warn!(
                    market = key,
                    reason = reason.as_str(),
                    detail = detail.unwrap_or(""),
                    "no live market data (asking again every {} s)",
                    DOWN.as_secs()
                );
            }
        }
    }

    fn recovered(&self, key: &str) {
        let mut caches = self.caches();
        caches.down.remove(key);
        if caches.outage.remove(key) {
            tracing::info!(market = key, "live market data is back");
        }
    }

    /// GET `path` with category and symbol; the envelope's `result` when retCode is 0.
    async fn get_result(
        &self,
        path: &str,
        category: &str,
        symbol: &str,
    ) -> Result<Value, (MarketError, String)> {
        let url = format!("{}{}", self.base_url, path);
        let response = self
            .http
            .get(url)
            .query(&[("category", category), ("symbol", symbol)])
            .timeout(REQUEST_TIMEOUT)
            .send()
            .await
            .map_err(|e| {
                (
                    MarketError::Unavailable(UNAVAILABLE_MESSAGE.to_string()),
                    format!("request failed: {}", e.without_url()),
                )
            })?;
        let status = response.status();
        if !status.is_success() {
            return Err((
                MarketError::Unavailable(UNAVAILABLE_MESSAGE.to_string()),
                format!("{path} answered HTTP {}", status.as_u16()),
            ));
        }
        let body: Value = response.json::<Value>().await.map_err(|e| {
            (
                MarketError::Unavailable(UNAVAILABLE_MESSAGE.to_string()),
                format!("unreadable answer: {}", e.without_url()),
            )
        })?;
        envelope_result(path, symbol, body)
    }

    async fn fetch_instrument(
        &self,
        category: &str,
        symbol: &str,
    ) -> Result<Instrument, MarketError> {
        let key = market_key(category, symbol);
        match self
            .get_result("/v5/market/instruments-info", category, symbol)
            .await
        {
            Ok(result) => parse_instrument(category, symbol, &result),
            Err((err, detail)) => {
                self.failed(&key, &err, Some(detail.as_str()));
                Err(err)
            }
        }
    }
}

/// The `result` of a Bybit answer, or the error its retCode means.
fn envelope_result(path: &str, symbol: &str, body: Value) -> Result<Value, (MarketError, String)> {
    let ret_code = body.get("retCode").and_then(|v| v.as_i64()).unwrap_or(-1);
    if ret_code == RET_CODE_SYMBOL_INVALID {
        return Err((
            MarketError::NotFound(no_market_message(symbol)),
            format!("{path}: symbol invalid"),
        ));
    }
    if ret_code != 0 {
        let msg = body
            .get("retMsg")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        return Err((
            MarketError::Unavailable(UNAVAILABLE_MESSAGE.to_string()),
            format!("{path}: retCode {ret_code} {msg}"),
        ));
    }
    Ok(body.get("result").cloned().unwrap_or(Value::Null))
}

fn str_field<'a>(v: &'a Value, name: &str) -> &'a str {
    v.get(name).and_then(|x| x.as_str()).unwrap_or("")
}

fn first_of_list(result: &Value) -> Option<&Value> {
    result
        .get("list")
        .and_then(|l| l.as_array())
        .and_then(|a| a.first())
}

/// An instrument from the `result` of `/v5/market/instruments-info` (Go's `fetchInstrument`): only a market
/// with status "Trading" and exactly this symbol counts. The size step is lotSizeFilter.qtyStep (linear) or
/// lotSizeFilter.basePrecision (spot).
pub fn parse_instrument(
    category: &str,
    symbol: &str,
    result: &Value,
) -> Result<Instrument, MarketError> {
    let item = match first_of_list(result) {
        Some(i) => i,
        None => return Err(MarketError::NotFound(no_market_message(symbol))),
    };
    if str_field(item, "status") != "Trading" || str_field(item, "symbol") != symbol {
        return Err(MarketError::NotFound(no_market_message(symbol)));
    }
    let price_filter = item.get("priceFilter").cloned().unwrap_or(Value::Null);
    let lot = item.get("lotSizeFilter").cloned().unwrap_or(Value::Null);
    let tick_str = str_field(&price_filter, "tickSize");
    let tick_size = match parse_positive(tick_str) {
        Some(t) => t,
        None => {
            return Err(MarketError::Unavailable(UNAVAILABLE_MESSAGE.to_string()));
        }
    };
    let mut step = str_field(&lot, "qtyStep");
    if step.is_empty() {
        step = str_field(&lot, "basePrecision");
    }
    let base = str_field(item, "baseCoin");
    Ok(Instrument {
        category: category.to_string(),
        symbol: symbol.to_string(),
        base: if base.is_empty() {
            symbol.to_string()
        } else {
            base.to_string()
        },
        quote: str_field(item, "quoteCoin").to_string(),
        tick_size,
        price_decimals: decimals_of(tick_str),
        size_decimals: decimals_of(step),
    })
}

/// A quote from the `result` of `/v5/market/tickers`: no bid or ask is a 503; a missing last price is the
/// mid price (like `DemoQuotes.fetch`).
pub fn parse_quote(symbol: &str, result: &Value, at: DateTime<Utc>) -> Result<Quote, MarketError> {
    let item = match first_of_list(result) {
        Some(i) => i,
        None => return Err(MarketError::Unavailable(no_live_price_message(symbol))),
    };
    let bid = parse_positive(str_field(item, "bid1Price"));
    let ask = parse_positive(str_field(item, "ask1Price"));
    let (bid, ask) = match (bid, ask) {
        (Some(b), Some(a)) => (b, a),
        _ => return Err(MarketError::Unavailable(no_live_price_message(symbol))),
    };
    let last = match parse_positive(str_field(item, "lastPrice")) {
        Some(l) => l,
        None => (bid + ask) / Decimal::from(2),
    };
    Ok(Quote {
        bid,
        ask,
        last,
        at: Some(at),
    })
}

/// A ticker from the `result` of `/v5/market/tickers`.
pub fn parse_ticker(category: &str, symbol: &str, result: &Value) -> Result<Ticker, MarketError> {
    let item = match first_of_list(result) {
        Some(i) => i,
        None => return Err(MarketError::Unavailable(no_live_price_message(symbol))),
    };
    let dec = |name: &str| -> Option<Decimal> {
        let s = str_field(item, name).trim();
        if s.is_empty() {
            None
        } else {
            s.parse::<Decimal>().ok()
        }
    };
    let next_funding_time = str_field(item, "nextFundingTime")
        .trim()
        .parse::<i64>()
        .ok()
        .filter(|t| *t > 0);
    Ok(Ticker {
        category: category.to_string(),
        symbol: symbol.to_string(),
        last_price: dec("lastPrice"),
        bid: dec("bid1Price"),
        ask: dec("ask1Price"),
        mark_price: dec("markPrice"),
        index_price: dec("indexPrice"),
        prev_price_24h: dec("prevPrice24h"),
        price_24h_pcnt: dec("price24hPcnt"),
        high_price_24h: dec("highPrice24h"),
        low_price_24h: dec("lowPrice24h"),
        volume_24h: dec("volume24h"),
        turnover_24h: dec("turnover24h"),
        funding_rate: dec("fundingRate"),
        next_funding_time,
    })
}

#[async_trait]
impl MarketData for BybitMarket {
    async fn instrument(&self, category: &str, symbol: &str) -> Result<Instrument, MarketError> {
        if !valid_category(category) || !valid_symbol(symbol) {
            return Err(MarketError::NotFound(no_market_message(symbol)));
        }
        let key = market_key(category, symbol);
        if let Some(cached) = self.cached_instrument(&key) {
            return cached;
        }
        self.backing_off(&key)?;

        let flight = self.flight(&format!("instrument:{key}"));
        let _guard = flight.lock().await;
        // Someone who held the lock before us may have just filled the cache (or failed).
        if let Some(cached) = self.cached_instrument(&key) {
            return cached;
        }
        self.backing_off(&key)?;

        let result = self.fetch_instrument(category, symbol).await;
        match &result {
            Ok(_) | Err(MarketError::NotFound(_)) => {
                let mut caches = self.caches();
                caches
                    .instruments
                    .insert(key.clone(), (Instant::now(), result.clone()));
            }
            Err(MarketError::Unavailable(_)) => {}
        }
        result
    }

    async fn quote(&self, category: &str, symbol: &str) -> Result<Quote, MarketError> {
        let key = market_key(category, symbol);
        if let Some(q) = self.fresh_quote(&key) {
            return Ok(q);
        }

        let flight = self.flight(&format!("quote:{key}"));
        let _guard = flight.lock().await;
        // The fetch we waited for may have left a fresh quote (or a failure to back off from).
        if let Some(q) = self.fresh_quote(&key) {
            return Ok(q);
        }
        self.backing_off(&key)?;

        // Like the Go service: the market must exist before its ticker is read (400 otherwise).
        self.instrument(category, symbol).await?;

        let now = Utc::now();
        let result = match self
            .get_result("/v5/market/tickers", category, symbol)
            .await
        {
            Ok(r) => parse_quote(symbol, &r, now),
            Err((err, detail)) => {
                self.failed(&key, &err, Some(detail.as_str()));
                return Err(err);
            }
        };
        match result {
            Ok(q) => {
                self.recovered(&key);
                let mut caches = self.caches();
                caches
                    .recent
                    .insert(key.clone(), (Instant::now(), q.clone()));
                Ok(q)
            }
            Err(err) => {
                self.failed(&key, &err, None);
                Err(err)
            }
        }
    }

    fn last_good(&self, category: &str, symbol: &str) -> Option<Quote> {
        let caches = self.caches();
        caches
            .recent
            .get(&market_key(category, symbol))
            .map(|(_, q)| q.clone())
    }

    async fn ticker(&self, category: &str, symbol: &str) -> Result<Ticker, MarketError> {
        self.instrument(category, symbol).await?;
        match self
            .get_result("/v5/market/tickers", category, symbol)
            .await
        {
            Ok(r) => parse_ticker(category, symbol, &r),
            Err((err, detail)) => {
                tracing::warn!(
                    category,
                    symbol,
                    detail = detail.as_str(),
                    "ticker unavailable"
                );
                Err(err)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const INSTRUMENTS_LINEAR: &str = r#"{"retCode":0,"retMsg":"OK","result":{"category":"linear","list":[
        {"symbol":"BTCUSDT","contractType":"LinearPerpetual","status":"Trading","baseCoin":"BTC","quoteCoin":"USDT",
         "priceFilter":{"minPrice":"0.10","maxPrice":"199999.80","tickSize":"0.10"},
         "lotSizeFilter":{"maxOrderQty":"1190.000","minOrderQty":"0.001","qtyStep":"0.001"}}]}}"#;

    const INSTRUMENTS_SPOT: &str = r#"{"retCode":0,"retMsg":"OK","result":{"category":"spot","list":[
        {"symbol":"ETHUSDT","status":"Trading","baseCoin":"ETH","quoteCoin":"USDT",
         "priceFilter":{"tickSize":"0.01"},
         "lotSizeFilter":{"basePrecision":"0.00001","quotePrecision":"0.0000001"}}]}}"#;

    const TICKERS: &str = r#"{"retCode":0,"retMsg":"OK","result":{"category":"linear","list":[
        {"symbol":"BTCUSDT","lastPrice":"60000.50","bid1Price":"60000.40","ask1Price":"60000.60",
         "markPrice":"60000.45","indexPrice":"60001.00","price24hPcnt":"0.0123","fundingRate":"0.0001",
         "nextFundingTime":"1700000000000","volume24h":"1000.5"}]}}"#;

    fn result_of(raw: &str) -> Value {
        let body: Value = serde_json::from_str(raw).unwrap();
        envelope_result("/x", "BTCUSDT", body).unwrap()
    }

    #[test]
    fn parses_a_linear_instrument() {
        let i = parse_instrument("linear", "BTCUSDT", &result_of(INSTRUMENTS_LINEAR)).unwrap();
        assert_eq!(i.base, "BTC");
        assert_eq!(i.quote, "USDT");
        assert_eq!(i.tick_size, Decimal::new(1, 1));
        assert_eq!(i.price_decimals, 1);
        assert_eq!(i.size_decimals, 3);
    }

    #[test]
    fn spot_size_step_is_the_base_precision() {
        let i = parse_instrument("spot", "ETHUSDT", &result_of(INSTRUMENTS_SPOT)).unwrap();
        assert_eq!(i.size_decimals, 5);
        assert_eq!(i.price_decimals, 2);
    }

    #[test]
    fn another_symbol_is_not_found() {
        let e = parse_instrument("linear", "ETHUSDT", &result_of(INSTRUMENTS_LINEAR)).unwrap_err();
        assert!(e.is_not_found());
        assert_eq!(e.message(), "There is no ETHUSDT market");
    }

    #[test]
    fn symbol_invalid_is_not_found() {
        let body: Value = serde_json::from_str(
            r#"{"retCode":10001,"retMsg":"params error: symbol invalid","result":{}}"#,
        )
        .unwrap();
        let (e, _) = envelope_result("/x", "NOPEUSDT", body).unwrap_err();
        assert!(e.is_not_found());
    }

    #[test]
    fn other_ret_codes_are_unavailable() {
        let body: Value =
            serde_json::from_str(r#"{"retCode":10006,"retMsg":"Too many visits","result":{}}"#)
                .unwrap();
        let (e, _) = envelope_result("/x", "BTCUSDT", body).unwrap_err();
        assert_eq!(e, MarketError::Unavailable(UNAVAILABLE_MESSAGE.to_string()));
    }

    #[test]
    fn parses_a_quote() {
        let at = Utc::now();
        let q = parse_quote("BTCUSDT", &result_of(TICKERS), at).unwrap();
        assert_eq!(q.bid, "60000.40".parse::<Decimal>().unwrap());
        assert_eq!(q.ask, "60000.60".parse::<Decimal>().unwrap());
        assert_eq!(q.last, "60000.50".parse::<Decimal>().unwrap());
        assert_eq!(q.at, Some(at));
    }

    #[test]
    fn an_empty_book_has_no_price() {
        let r: Value =
            serde_json::from_str(r#"{"list":[{"bid1Price":"","ask1Price":"1","lastPrice":"1"}]}"#)
                .unwrap();
        let e = parse_quote("BTCUSDT", &r, Utc::now()).unwrap_err();
        assert_eq!(
            e,
            MarketError::Unavailable(
                "No live price for BTCUSDT right now. Try again in a moment.".to_string()
            )
        );
    }

    #[test]
    fn a_missing_last_price_is_the_mid() {
        let r: Value = serde_json::from_str(
            r#"{"list":[{"bid1Price":"99","ask1Price":"101","lastPrice":""}]}"#,
        )
        .unwrap();
        let q = parse_quote("BTCUSDT", &r, Utc::now()).unwrap();
        assert_eq!(q.last, Decimal::new(100, 0));
    }

    #[test]
    fn parses_a_ticker() {
        let t = parse_ticker("linear", "BTCUSDT", &result_of(TICKERS)).unwrap();
        assert_eq!(t.mark_price, Some("60000.45".parse::<Decimal>().unwrap()));
        assert_eq!(t.next_funding_time, Some(1_700_000_000_000));
        assert_eq!(t.high_price_24h, None);
    }

    #[tokio::test]
    async fn invalid_markets_are_refused_without_a_call() {
        let m = BybitMarket::new("http://127.0.0.1:9".to_string(), reqwest::Client::new());
        let e = m.instrument("inverse", "BTCUSD").await.unwrap_err();
        assert!(e.is_not_found());
        let e = m.instrument("linear", "btc").await.unwrap_err();
        assert!(e.is_not_found());
    }

    #[tokio::test]
    async fn a_failure_backs_off() {
        // Nothing listens on port 9 here: the first call fails, the second answers from the back-off.
        let m = BybitMarket::new("http://127.0.0.1:9".to_string(), reqwest::Client::new());
        let first = m.quote("linear", "BTCUSDT").await.unwrap_err();
        assert_eq!(first.status(), axum::http::StatusCode::SERVICE_UNAVAILABLE);
        let started = Instant::now();
        let second = m.quote("linear", "BTCUSDT").await.unwrap_err();
        assert_eq!(second, first);
        assert!(started.elapsed() < Duration::from_millis(500));
        assert!(m.last_good("linear", "BTCUSDT").is_none());
    }
}
