//! A market with fixed, settable prices: for tests and CI (GitHub's runners can't reach Bybit), and for
//! running the server offline with `MARKET_PROVIDER=mock`.
//!
//! `MockMarket::new()` lists BTCUSDT, ETHUSDT and SOLUSDT as both perpetual (linear) and spot markets with
//! quotes; `MockMarket::empty()` lists nothing. Unknown markets are `NotFound` (400); a listed market without a
//! quote, or one marked unavailable, is `Unavailable` (503). Quotes it hands out have `at: None` (treated as
//! fresh) unless set with `set_quote_value`.

use std::collections::{HashMap, HashSet};
use std::str::FromStr;
use std::sync::Mutex;

use async_trait::async_trait;
use rust_decimal::Decimal;

use super::{
    market_key, no_live_price_message, no_market_message, Instrument, MarketData, MarketError,
    Quote, Ticker, LINEAR, SPOT, UNAVAILABLE_MESSAGE,
};

#[derive(Default)]
struct MockState {
    instruments: HashMap<String, Instrument>,
    quotes: HashMap<String, Quote>,
    last_good: HashMap<String, Quote>,
    unavailable: HashSet<String>,
}

/// Fixed, settable market data.
#[derive(Default)]
pub struct MockMarket {
    state: Mutex<MockState>,
}

fn d(s: &str) -> Decimal {
    Decimal::from_str(s).expect("a valid decimal literal")
}

/// An instrument from literals: `instrument("linear", "BTCUSDT", "BTC", "0.10", 3)`.
pub fn instrument(
    category: &str,
    symbol: &str,
    base: &str,
    tick: &str,
    size_decimals: u32,
) -> Instrument {
    Instrument {
        category: category.to_string(),
        symbol: symbol.to_string(),
        base: base.to_string(),
        quote: "USDT".to_string(),
        tick_size: d(tick),
        price_decimals: super::decimals_of(tick),
        size_decimals,
    }
}

impl MockMarket {
    /// BTCUSDT, ETHUSDT and SOLUSDT, perpetual and spot, with quotes.
    pub fn new() -> MockMarket {
        let m = MockMarket::empty();
        m.set_instrument(instrument(LINEAR, "BTCUSDT", "BTC", "0.10", 3));
        m.set_instrument(instrument(SPOT, "BTCUSDT", "BTC", "0.01", 6));
        m.set_instrument(instrument(LINEAR, "ETHUSDT", "ETH", "0.01", 2));
        m.set_instrument(instrument(SPOT, "ETHUSDT", "ETH", "0.01", 5));
        m.set_instrument(instrument(LINEAR, "SOLUSDT", "SOL", "0.010", 1));
        m.set_instrument(instrument(SPOT, "SOLUSDT", "SOL", "0.01", 3));
        for category in [LINEAR, SPOT] {
            m.set_quote(category, "BTCUSDT", d("59999.9"), d("60000.1"), d("60000"));
            m.set_quote(category, "ETHUSDT", d("2999.99"), d("3000.01"), d("3000"));
            m.set_quote(category, "SOLUSDT", d("149.99"), d("150.01"), d("150"));
        }
        m
    }

    /// No markets at all.
    pub fn empty() -> MockMarket {
        MockMarket {
            state: Mutex::new(MockState::default()),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, MockState> {
        self.state.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// Lists (or replaces) a market.
    pub fn set_instrument(&self, inst: Instrument) {
        let key = market_key(&inst.category, &inst.symbol);
        self.lock().instruments.insert(key, inst);
    }

    /// Sets the market's quote (with `at: None`, treated as fresh).
    pub fn set_quote(
        &self,
        category: &str,
        symbol: &str,
        bid: Decimal,
        ask: Decimal,
        last: Decimal,
    ) {
        self.set_quote_value(category, symbol, Quote::new(bid, ask, last));
    }

    /// Sets the market's quote as given (e.g. with a read time).
    pub fn set_quote_value(&self, category: &str, symbol: &str, quote: Quote) {
        self.lock()
            .quotes
            .insert(market_key(category, symbol), quote);
    }

    /// Removes the market's quote: `quote()` answers 503 (the last good quote stays).
    pub fn clear_quote(&self, category: &str, symbol: &str) {
        self.lock().quotes.remove(&market_key(category, symbol));
    }

    /// Sets (or clears) what `last_good` answers.
    pub fn set_last_good(&self, category: &str, symbol: &str, quote: Option<Quote>) {
        let key = market_key(category, symbol);
        let mut s = self.lock();
        match quote {
            Some(q) => {
                s.last_good.insert(key, q);
            }
            None => {
                s.last_good.remove(&key);
            }
        }
    }

    /// Makes the market's quote and instrument answer 503 (as in an exchange outage), or ends that.
    pub fn set_unavailable(&self, category: &str, symbol: &str, unavailable: bool) {
        let key = market_key(category, symbol);
        let mut s = self.lock();
        if unavailable {
            s.unavailable.insert(key);
        } else {
            s.unavailable.remove(&key);
        }
    }
}

#[async_trait]
impl MarketData for MockMarket {
    async fn instrument(&self, category: &str, symbol: &str) -> Result<Instrument, MarketError> {
        let key = market_key(category, symbol);
        let s = self.lock();
        if s.unavailable.contains(&key) {
            return Err(MarketError::Unavailable(UNAVAILABLE_MESSAGE.to_string()));
        }
        match s.instruments.get(&key) {
            Some(i) => Ok(i.clone()),
            None => Err(MarketError::NotFound(no_market_message(symbol))),
        }
    }

    async fn quote(&self, category: &str, symbol: &str) -> Result<Quote, MarketError> {
        let key = market_key(category, symbol);
        let mut s = self.lock();
        if s.unavailable.contains(&key) {
            return Err(MarketError::Unavailable(UNAVAILABLE_MESSAGE.to_string()));
        }
        if !s.instruments.contains_key(&key) {
            return Err(MarketError::NotFound(no_market_message(symbol)));
        }
        match s.quotes.get(&key).cloned() {
            Some(q) => {
                s.last_good.insert(key, q.clone());
                Ok(q)
            }
            None => Err(MarketError::Unavailable(no_live_price_message(symbol))),
        }
    }

    fn last_good(&self, category: &str, symbol: &str) -> Option<Quote> {
        self.lock()
            .last_good
            .get(&market_key(category, symbol))
            .cloned()
    }

    async fn ticker(&self, category: &str, symbol: &str) -> Result<Ticker, MarketError> {
        let q = self.quote(category, symbol).await?;
        Ok(Ticker {
            category: category.to_string(),
            symbol: symbol.to_string(),
            last_price: Some(q.last),
            bid: Some(q.bid),
            ask: Some(q.ask),
            mark_price: if category == LINEAR {
                Some(q.last)
            } else {
                None
            },
            index_price: if category == LINEAR {
                Some(q.last)
            } else {
                None
            },
            prev_price_24h: None,
            price_24h_pcnt: None,
            high_price_24h: None,
            low_price_24h: None,
            volume_24h: None,
            turnover_24h: None,
            funding_rate: None,
            next_funding_time: None,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn seeded_markets_answer() {
        let m = MockMarket::new();
        let i = m.instrument(LINEAR, "BTCUSDT").await.unwrap();
        assert_eq!(i.tick_size, d("0.10"));
        assert_eq!(i.price_decimals, 1);
        let q = m.quote(SPOT, "ETHUSDT").await.unwrap();
        assert_eq!(q.ask, d("3000.01"));
        assert_eq!(m.last_good(SPOT, "ETHUSDT"), Some(q));
    }

    #[tokio::test]
    async fn unknown_and_unpriced_markets() {
        let m = MockMarket::new();
        assert!(m
            .quote(LINEAR, "NOPEUSDT")
            .await
            .unwrap_err()
            .is_not_found());
        m.clear_quote(LINEAR, "BTCUSDT");
        let e = m.quote(LINEAR, "BTCUSDT").await.unwrap_err();
        assert_eq!(e.status(), axum::http::StatusCode::SERVICE_UNAVAILABLE);
        m.set_unavailable(LINEAR, "ETHUSDT", true);
        assert!(!m
            .instrument(LINEAR, "ETHUSDT")
            .await
            .unwrap_err()
            .is_not_found());
    }
}
