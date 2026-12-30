//! Configuration, read once from the environment (spec section 3).
//!
//! `Config::from_env()` loads `./.env` first when one exists (it is never required, and a variable already set
//! in the environment wins). Every secret comes from an environment variable; nothing is hardcoded. An optional
//! key that is missing turns its feature off: the feature answers 503 with a clear message (see
//! `Config::require`).

use std::env;
use std::fmt;

use crate::error::AppError;

/// Which market-data provider serves quotes and instruments.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MarketProvider {
    /// Bybit's public REST API (`BYBIT_API_URL`).
    Bybit,
    /// Fixed, settable prices (tests and CI, where Bybit can't be reached).
    Mock,
}

/// The whole configuration. Cheap to clone (it lives in an `Arc` inside `AppState`).
#[derive(Clone)]
pub struct Config {
    /// `DATABASE_URL_UNPOOLED` when set (the direct URL Vercel's Neon integration adds next to its pooled
    /// `DATABASE_URL`), else `DATABASE_URL`. Required to serve anything that touches the database; when it is
    /// missing those requests answer 503 "The database is not configured" (and the local server refuses to start).
    pub database_url: Option<String>,
    /// `DATABASE_MAX_CONNECTIONS` (default 5).
    pub database_max_connections: u32,
    /// `DATABASE_MIGRATE` (default true): run the embedded migrations on first database use.
    pub database_migrate: bool,
    /// `JWT_SECRET` (required, at least 32 bytes).
    pub jwt_secret: String,
    /// `PORT` (default 5454; local server only).
    pub port: u16,
    /// `CORS_ORIGINS` (comma list; default http://localhost:5173; local server only).
    pub cors_origins: Vec<String>,
    /// `FRONTEND_URL` (default http://localhost:5173): payment return links and links in emails.
    pub frontend_url: String,
    /// `SMTP_HOST` (default smtp.gmail.com).
    pub smtp_host: String,
    /// `SMTP_PORT` (default 587, STARTTLS).
    pub smtp_port: u16,
    /// `SMTP_USERNAME`; with `SMTP_PASSWORD` unset too, mail is only logged (see `mail.rs`).
    pub smtp_username: Option<String>,
    /// `SMTP_PASSWORD`.
    pub smtp_password: Option<String>,
    /// `MAIL_FROM` (default: `SMTP_USERNAME`).
    pub mail_from: Option<String>,
    /// `GEMINI_API_KEY` (chatbot).
    pub gemini_api_key: Option<String>,
    /// `STRIPE_API_KEY`.
    pub stripe_api_key: Option<String>,
    /// `RAZORPAY_API_KEY`.
    pub razorpay_api_key: Option<String>,
    /// `RAZORPAY_API_SECRET`.
    pub razorpay_api_secret: Option<String>,
    /// `COINGECKO_API_KEY` (optional demo key; sent as `x-cg-demo-api-key` when set).
    pub coingecko_api_key: Option<String>,
    /// `BYBIT_API_URL` (default https://api.bybit.com), no trailing slash.
    pub bybit_api_url: String,
    /// `BYBIT_TESTNET_API_URL` (default https://api-testnet.bybit.com), no trailing slash.
    pub bybit_testnet_api_url: String,
    /// `MARKET_PROVIDER` (`bybit` | `mock`, default bybit).
    pub market_provider: MarketProvider,
    /// `EXCHANGE_KEY_SECRET`: base64 of 32 bytes, the AES-256-GCM key for stored testnet API secrets.
    pub exchange_key_secret: Option<String>,
    /// `CRON_SECRET`: the bearer token the demo cron endpoint requires.
    pub cron_secret: Option<String>,
    /// `DEMO_MATCHER_ENABLED` (default true; local server only).
    pub demo_matcher_enabled: bool,
    /// `DEMO_MATCHER_DELAY_MS` (default 1000; local server only).
    pub demo_matcher_delay_ms: u64,
}

/// Why the configuration could not be read.
#[derive(Debug)]
pub struct ConfigError(pub String);

impl fmt::Display for ConfigError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "configuration error: {}", self.0)
    }
}

impl std::error::Error for ConfigError {}

impl fmt::Debug for Config {
    /// Never prints secrets: only whether each one is set.
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Config")
            .field("database_url", &self.database_url.as_ref().map(|_| "<set>"))
            .field("database_max_connections", &self.database_max_connections)
            .field("database_migrate", &self.database_migrate)
            .field("jwt_secret", &"<set>")
            .field("port", &self.port)
            .field("cors_origins", &self.cors_origins)
            .field("frontend_url", &self.frontend_url)
            .field("smtp_host", &self.smtp_host)
            .field("smtp_port", &self.smtp_port)
            .field("smtp_configured", &self.smtp_configured())
            .field("gemini_api_key", &self.gemini_api_key.is_some())
            .field("stripe_api_key", &self.stripe_api_key.is_some())
            .field("razorpay_api_key", &self.razorpay_api_key.is_some())
            .field("coingecko_api_key", &self.coingecko_api_key.is_some())
            .field("bybit_api_url", &self.bybit_api_url)
            .field("bybit_testnet_api_url", &self.bybit_testnet_api_url)
            .field("market_provider", &self.market_provider)
            .field("exchange_key_secret", &self.exchange_key_secret.is_some())
            .field("cron_secret", &self.cron_secret.is_some())
            .field("demo_matcher_enabled", &self.demo_matcher_enabled)
            .field("demo_matcher_delay_ms", &self.demo_matcher_delay_ms)
            .finish()
    }
}

/// The variable's value, trimmed; `None` when unset or blank.
fn var(name: &str) -> Option<String> {
    match env::var(name) {
        Ok(v) => {
            let t = v.trim();
            if t.is_empty() {
                None
            } else {
                Some(t.to_string())
            }
        }
        Err(_) => None,
    }
}

fn var_or(name: &str, default: &str) -> String {
    var(name).unwrap_or_else(|| default.to_string())
}

fn parse_or<T: std::str::FromStr>(name: &str, default: T) -> Result<T, ConfigError> {
    match var(name) {
        None => Ok(default),
        Some(v) => v
            .parse::<T>()
            .map_err(|_| ConfigError(format!("{name} has an invalid value"))),
    }
}

fn bool_or(name: &str, default: bool) -> Result<bool, ConfigError> {
    match var(name) {
        None => Ok(default),
        Some(v) => match v.to_ascii_lowercase().as_str() {
            "1" | "true" | "yes" | "on" => Ok(true),
            "0" | "false" | "no" | "off" => Ok(false),
            _ => Err(ConfigError(format!("{name} must be true or false"))),
        },
    }
}

fn trim_slash(s: String) -> String {
    s.trim_end_matches('/').to_string()
}

impl Config {
    /// Reads the configuration from the environment (after loading `./.env` when present).
    pub fn from_env() -> Result<Config, ConfigError> {
        // A missing .env file is normal (Vercel, CI); a variable already set wins over the file.
        let _ = dotenvy::dotenv();

        let jwt_secret = var("JWT_SECRET")
            .ok_or_else(|| ConfigError("JWT_SECRET is required (at least 32 bytes)".to_string()))?;
        if jwt_secret.len() < 32 {
            return Err(ConfigError(
                "JWT_SECRET must be at least 32 bytes long".to_string(),
            ));
        }

        let market_provider = match var_or("MARKET_PROVIDER", "bybit")
            .to_ascii_lowercase()
            .as_str()
        {
            "bybit" => MarketProvider::Bybit,
            "mock" => MarketProvider::Mock,
            _ => {
                return Err(ConfigError(
                    "MARKET_PROVIDER must be bybit or mock".to_string(),
                ))
            }
        };

        let cors_origins: Vec<String> = var_or("CORS_ORIGINS", "http://localhost:5173")
            .split(',')
            .map(|s| s.trim().trim_end_matches('/').to_string())
            .filter(|s| !s.is_empty())
            .collect();

        Ok(Config {
            // The direct URL first: migrations take a session-level advisory lock, which a transaction-mode
            // pooler does not keep.
            database_url: var("DATABASE_URL_UNPOOLED").or_else(|| var("DATABASE_URL")),
            database_max_connections: parse_or("DATABASE_MAX_CONNECTIONS", 5u32)?.max(1),
            database_migrate: bool_or("DATABASE_MIGRATE", true)?,
            jwt_secret,
            port: parse_or("PORT", 5454u16)?,
            cors_origins,
            frontend_url: trim_slash(var_or("FRONTEND_URL", "http://localhost:5173")),
            smtp_host: var_or("SMTP_HOST", "smtp.gmail.com"),
            smtp_port: parse_or("SMTP_PORT", 587u16)?,
            smtp_username: var("SMTP_USERNAME"),
            smtp_password: var("SMTP_PASSWORD"),
            mail_from: var("MAIL_FROM"),
            gemini_api_key: var("GEMINI_API_KEY"),
            stripe_api_key: var("STRIPE_API_KEY"),
            razorpay_api_key: var("RAZORPAY_API_KEY"),
            razorpay_api_secret: var("RAZORPAY_API_SECRET"),
            coingecko_api_key: var("COINGECKO_API_KEY"),
            bybit_api_url: trim_slash(var_or("BYBIT_API_URL", "https://api.bybit.com")),
            bybit_testnet_api_url: trim_slash(var_or(
                "BYBIT_TESTNET_API_URL",
                "https://api-testnet.bybit.com",
            )),
            market_provider,
            exchange_key_secret: var("EXCHANGE_KEY_SECRET"),
            cron_secret: var("CRON_SECRET"),
            demo_matcher_enabled: bool_or("DEMO_MATCHER_ENABLED", true)?,
            demo_matcher_delay_ms: parse_or("DEMO_MATCHER_DELAY_MS", 1000u64)?.max(100),
        })
    }

    /// A configuration for unit and integration tests: the mock market, a fixed test JWT secret, no SMTP, and
    /// `DATABASE_URL` taken from the environment when set (tests that need a database skip themselves without it).
    pub fn for_tests() -> Config {
        Config {
            database_url: var("DATABASE_URL"),
            database_max_connections: 5,
            database_migrate: true,
            jwt_secret: "test-only-secret-test-only-secret-0123456789".to_string(),
            port: 5454,
            cors_origins: vec!["http://localhost:5173".to_string()],
            frontend_url: "http://localhost:5173".to_string(),
            smtp_host: "smtp.example.com".to_string(),
            smtp_port: 587,
            smtp_username: None,
            smtp_password: None,
            mail_from: None,
            gemini_api_key: None,
            stripe_api_key: None,
            razorpay_api_key: None,
            razorpay_api_secret: None,
            coingecko_api_key: None,
            bybit_api_url: "https://api.bybit.com".to_string(),
            bybit_testnet_api_url: "https://api-testnet.bybit.com".to_string(),
            market_provider: MarketProvider::Mock,
            exchange_key_secret: None,
            cron_secret: Some("test-cron-secret".to_string()),
            demo_matcher_enabled: false,
            demo_matcher_delay_ms: 1000,
        }
    }

    /// True when SMTP credentials are set (otherwise the mailer only logs).
    pub fn smtp_configured(&self) -> bool {
        self.smtp_username.is_some() && self.smtp_password.is_some()
    }

    /// The value of an optional key, or a 503 naming the feature that needs it.
    ///
    /// ```ignore
    /// let key = Config::require(&state.cfg.gemini_api_key, "The chatbot")?;
    /// ```
    pub fn require<'a>(value: &'a Option<String>, feature: &str) -> Result<&'a str, AppError> {
        match value {
            Some(v) => Ok(v.as_str()),
            None => Err(AppError::unavailable(format!(
                "{feature} is not configured on this server"
            ))),
        }
    }
}
