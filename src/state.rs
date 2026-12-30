//! The shared application state every handler receives (`State<AppState>`).

use std::sync::Arc;
use std::time::Duration;

use serde_json::Value;

use crate::cache::TtlCache;
use crate::config::Config;
use crate::db::Db;
use crate::mail::Mailer;
use crate::market::{self, MarketData};

/// Per-process caches shared by the modules. Key them with a module prefix ("coins:list:1", "demo:...").
pub struct Caches {
    /// JSON values (e.g. CoinGecko answers), up to 2,000 entries.
    pub json: TtlCache<String, Value>,
    /// Text values, up to 2,000 entries.
    pub text: TtlCache<String, String>,
}

impl Caches {
    pub fn new() -> Caches {
        Caches {
            json: TtlCache::new(2_000),
            text: TtlCache::new(2_000),
        }
    }
}

impl Default for Caches {
    fn default() -> Caches {
        Caches::new()
    }
}

/// Everything a handler needs. Cheap to clone (every field is a handle).
#[derive(Clone)]
pub struct AppState {
    /// The configuration.
    pub cfg: Arc<Config>,
    /// The database: `state.db.pool().await?` for a `&PgPool`, `state.db.begin().await?` for a transaction.
    pub db: Db,
    /// Live market data (Bybit, or the mock in tests).
    pub market: Arc<dyn MarketData>,
    /// Outgoing email.
    pub mailer: Mailer,
    /// The shared HTTP client for outside APIs (CoinGecko, Gemini, Stripe, Razorpay, Bybit testnet):
    /// 3 s connect timeout, 15 s total timeout (override per request with `.timeout(...)`).
    pub http: reqwest::Client,
    /// Per-process caches.
    pub caches: Arc<Caches>,
}

/// The shared HTTP client.
pub fn http_client() -> reqwest::Client {
    match reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(3))
        .timeout(Duration::from_secs(15))
        .user_agent(concat!("metatradex-api/", env!("CARGO_PKG_VERSION")))
        .build()
    {
        Ok(c) => c,
        Err(e) => {
            tracing::error!(error = %e, "could not build the HTTP client; using the default one");
            reqwest::Client::new()
        }
    }
}

impl AppState {
    /// The state for `cfg`, with the market provider it names (`MARKET_PROVIDER`).
    pub fn new(cfg: Config) -> AppState {
        let http = http_client();
        let market = market::from_config(&cfg, http.clone());
        AppState::build(cfg, market, http)
    }

    /// The state for `cfg` with a given market (tests: keep an `Arc<MockMarket>` to change prices).
    ///
    /// ```ignore
    /// let mock = Arc::new(MockMarket::new());
    /// let state = AppState::with_market(Config::for_tests(), mock.clone());
    /// ```
    pub fn with_market(cfg: Config, market: Arc<dyn MarketData>) -> AppState {
        AppState::build(cfg, market, http_client())
    }

    fn build(cfg: Config, market: Arc<dyn MarketData>, http: reqwest::Client) -> AppState {
        let mailer = Mailer::from_config(&cfg);
        let db = Db::new(&cfg);
        AppState {
            cfg: Arc::new(cfg),
            db,
            market,
            mailer,
            http,
            caches: Arc::new(Caches::new()),
        }
    }

    /// Replaces the database handle (tests that bring their own pool: `Db::from_pool(pool)`).
    pub fn with_db(mut self, db: Db) -> AppState {
        self.db = db;
        self
    }
}
