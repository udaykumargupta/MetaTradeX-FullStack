# MetaTradeX backend in Rust

The `rust-backend` branch replaces the Spring Boot backend (`Backend/`) and, for the backend, the Go market-data
service (`MarketData/`) with one Rust crate, `metatradex-api`, that serves **the same HTTP API** (paths, methods,
JSON field names and formats, status codes), so the React frontend keeps working. It runs two ways:

* **Locally**: `cargo run --bin server` (port 5454, like Spring Boot), with the demo matcher in the background.
* **On Vercel**: `api/main.rs` is a Vercel Rust function; `vercel.json` serves the built frontend and sends
  `/backend/*` to the function.

`Backend/` and `MarketData/` stay on the branch for reference only; nothing here uses them.

This file is also **the contract the route modules are written against**. The items listed below are stable:
module code may rely on exactly these names and signatures.

---

## 1. Layout

```
Cargo.toml                 package metatradex-api (edition 2021): the lib + bins `server` and `main`
src/lib.rs                 pub fn app(state) -> Router; init_tracing; install_crypto_provider; vercel path helpers
src/config.rs              Config::from_env(), Config::for_tests(), Config::require()
src/state.rs               AppState { cfg, db, market, mailer, http, caches }
src/db.rs                  Db (lazy PgPool + embedded migrations), Tx, next_id, seq::*
src/error.rs               AppError, AppResult, ApiResponse, ok/created/accepted/with_status/api_response/text
src/extract.rs             JsonBody<T>, QueryParams<T> (400 { message } on bad input)
src/auth.rs                JWT, AuthUser / CurrentUser extractors, Argon2 + legacy-password upgrade, cron secret
src/models.rs              User, UserRole, TwoFactorAuth, VerificationType, Coin, Sparkline (+ shared queries)
src/format.rs              money(), plain(), scale_half_up(), decimal_number serde helpers, lenient_* readers
src/cache.rs               TtlCache<K, V>
src/mail.rs                Mailer (SMTP via lettre, or log-only)
src/market/                MarketData trait, Bybit REST impl, MockMarket
src/routes/mod.rs          merges every module's router()
src/routes/auth.rs         module: auth
src/routes/coins.rs        module: coins
src/routes/money.rs        module: money
src/routes/demo/mod.rs     module: demo (a folder: add private submodules next to mod.rs)
src/routes/testnet.rs      module: testnet
src/bin/server.rs          local server
api/main.rs                Vercel function
migrations/0001_init.sql   the schema (idempotent)
tests/api.rs               end-to-end tests through the router (mock market + Postgres; skip without DATABASE_URL)
vercel.json, .vercelignore, .env.example, .github/workflows/rust.yml
```

Each module owns only its own file (or folder) under `src/routes/`; it may add private submodules there (e.g.
`src/routes/money/` → turn `money.rs` into `money/mod.rs` only if you own it). Shared files (everything else) and
`Cargo.toml` are not edited by module engineers: every crate the modules need is already a dependency (§13).

---

## 2. Registering routes

Every module file exposes exactly:

```rust
pub fn router() -> Router<AppState>
```

`src/routes/mod.rs` merges them; `crate::app()` adds `GET /healthz`, the JSON 404 fallback (`{"message":"Not
Found"}`) and request tracing, then the state. Rules (axum panics at start-up otherwise):

* No two modules register the same path + method. `GET /` belongs to **coins** (HomeController).
* Module routers never call `.fallback(...)` or `.with_state(...)`.
* axum 0.8 path syntax: `/api/orders/{orderId}`, extracted with `Path(order_id): Path<i64>`.
* Start the file with a header comment naming the Java classes it ports.

```rust
//! Module: money. Ports WalletController, WalletServiceImpl, ...

use axum::extract::{Path, State};
use axum::response::Response;
use axum::routing::{get, post, put};
use axum::Router;
use serde::Deserialize;

use crate::auth::AuthUser;
use crate::error::{ok, AppError, AppResult};
use crate::extract::JsonBody;
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/wallet", get(user_wallet))
        .route("/api/wallet/{walletId}/transfer", put(transfer))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TransferRequest {
    amount: i64,
    purpose: Option<String>,
}

async fn transfer(
    user: AuthUser,                       // FromRequestParts extractors first
    State(state): State<AppState>,
    Path(wallet_id): Path<i64>,
    JsonBody(req): JsonBody<TransferRequest>, // the body extractor must be last
) -> AppResult<Response> {
    if req.amount <= 0 {
        return Err(AppError::bad_request("The amount must be more than zero"));
    }
    let me = user.load(&state).await?;    // the "user" row
    // ...
    Ok(ok(serde_json::json!({ "id": wallet_id, "userId": me.id })))
}
```

Auth rule (same as Spring's `/api/**` matcher): every handler under `/api/` takes `AuthUser` or `CurrentUser`;
everything else is public.

---

## 3. AppState

```rust
#[derive(Clone)]
pub struct AppState {
    pub cfg: Arc<Config>,              // configuration (§11)
    pub db: Db,                        // database (§4)
    pub market: Arc<dyn MarketData>,   // live market data (§7)
    pub mailer: Mailer,                // email (§8)
    pub http: reqwest::Client,         // shared client: 3 s connect, 15 s total; override with .timeout(..)
    pub caches: Arc<Caches>,           // per-process caches (§10)
}

impl AppState {
    pub fn new(cfg: Config) -> AppState;                                    // market from MARKET_PROVIDER
    pub fn with_market(cfg: Config, market: Arc<dyn MarketData>) -> AppState; // tests
    pub fn with_db(self, db: Db) -> AppState;                               // tests with their own pool
}
```

Handlers get it with `State(state): State<AppState>`.

---

## 4. Database

```rust
impl Db {
    pub async fn pool(&self) -> AppResult<&PgPool>;   // connects + migrates on first use; 503 if unreachable
    pub async fn begin(&self) -> AppResult<Tx>;       // a transaction
    pub fn from_pool(pool: PgPool) -> Db;             // tests
    pub fn is_configured(&self) -> bool;
}
pub type Tx = sqlx::Transaction<'static, sqlx::Postgres>;
pub async fn next_id<'e, E: sqlx::Executor<'e, Database = Postgres>>(executor: E, sequence: &str) -> AppResult<i64>;
pub mod seq { pub const USER: &str = "user_seq"; pub const WALLET: &str = "wallet_seq"; /* ... one per table */ }
```

**Runtime queries only** (`sqlx::query`, `sqlx::query_as::<_, Row>`, `sqlx::query_scalar`), never the
compile-time `query!` macros (no database at build time). Rows: `#[derive(sqlx::FromRow)]` (use
`#[sqlx(rename = "col")]` / `#[sqlx(skip)]`) or a manual `FromRow` impl like `models::User`.

```rust
// Read with the pool
let pool = state.db.pool().await?;
let row: Option<WalletRow> = sqlx::query_as::<_, WalletRow>(
    "SELECT id, balance, user_id FROM wallet WHERE user_id = $1",
)
.bind(user_id)
.fetch_optional(pool)
.await?;

// A transaction that locks first, then loads (the demo account pattern)
let mut tx = state.db.begin().await?;
let locked: Option<i64> =
    sqlx::query_scalar::<_, i64>("SELECT id FROM demo_account WHERE user_id = $1 FOR UPDATE")
        .bind(user_id)
        .fetch_optional(&mut *tx)
        .await?;
// ... more queries with `&mut *tx` ...
tx.commit().await?; // dropping `tx` without commit rolls back
```

**Ids.** Hibernate tables without a column default take ids from their `*_seq` sequence (INCREMENT BY 50). Write
`nextval('<table>_seq')` into the INSERT and use the value as it is (it is above every id Hibernate handed out;
Hibernate's later blocks start above it):

```sql
INSERT INTO wallet (id, balance, user_id) VALUES (nextval('wallet_seq'), $1, $2) RETURNING id
```

`demo_account`, `demo_order`, `demo_position` and `exchange_key` are identity columns: leave `id` out.

**Types.** bigint → `i64`, integer → `i32`, smallint → `i16`, double → `f64`, numeric → `rust_decimal::Decimal`,
boolean → `bool`, varchar → `String`, `timestamp with time zone` → `chrono::DateTime<Utc>` (Java `Instant`),
`timestamp` → `chrono::NaiveDateTime` (Java `LocalDateTime`), `date` → `chrono::NaiveDate`. Nullable columns →
`Option<_>`. Bind values of exactly the column's type (`i16` for smallint, `i64` for bigint).

**Enums** are stored as ordinals (smallint) like Hibernate's default: keep the Java declaration order. Examples in
`models.rs`: `UserRole` (0 ROLE_ADMIN, 1 ROLE_CUSTOMER), `VerificationType` (0 MOBILE, 1 EMAIL). The demo tables
store their enums as strings (varchar columns).

**LocalDateTime.** The Java app wrote `LocalDateTime.now()` in the JVM's zone. Write
`chrono::Local::now().naive_local()` (on Vercel the zone is UTC).

**Migrations.** `migrations/0001_init.sql` recreates the Hibernate schema idempotently (fresh Neon database or the
existing local one). Never edit it after it has run anywhere; add `0002_*.sql` (idempotent too) for changes. The
only deliberate change from Hibernate's schema: `two_factor_otp.jwt` is `text` (a JWT can exceed 255 chars).

---

## 5. Authentication (`crate::auth`)

```rust
pub struct AuthUser { pub email: String, pub authorities: String, pub token: String }
impl AuthUser {
    pub async fn load(&self, state: &AppState) -> AppResult<User>;  // the "user" row; 401 if gone
    pub fn bearer(&self) -> String;                                  // "Bearer <token>"
}
pub struct CurrentUser(pub User);   // AuthUser + load() in one extractor

pub const TOKEN_LIFETIME_SECS: i64 = 86_400;
pub struct Claims { pub email: String, pub authorities: String, pub iat: i64, pub exp: i64 }
pub fn issue_token(cfg: &Config, email: &str, authorities: &str) -> AppResult<String>; // authorities: "" like Java
pub fn verify_token(cfg: &Config, token: &str) -> AppResult<Claims>;                  // 401 when invalid/expired
pub fn bearer_token(headers: &HeaderMap) -> Option<&str>;

pub fn hash_password(plain: &str) -> AppResult<String>;                 // Argon2id PHC string
pub fn is_password_hash(stored: &str) -> bool;
pub enum PasswordCheck { Match, MatchLegacy, Mismatch }
pub fn verify_password(stored: &str, plain: &str) -> PasswordCheck;
pub async fn check_password(state: &AppState, user: &User, plain: &str) -> AppResult<bool>; // upgrades legacy

pub fn require_cron_secret(cfg: &Config, headers: &HeaderMap) -> AppResult<()>; // 503 unset, 401 wrong
pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool;
```

* Extractor rejections: no/invalid/expired token → **401** `{"message": "..."}` (Spring answered 403 for a missing
  token; the frontend treats both as "signed out").
* Sign-up: `User::insert(pool, full_name, email, &hash_password(pw)?, UserRole::Customer)`.
* Sign-in: `User::find_by_email`, then `check_password(&state, &user, pw)`; a legacy plain-text password that
  matches is replaced with its hash in the same call. Then `issue_token(&state.cfg, user.email_str(), "")`.
* Never log passwords, tokens, OTPs or API secrets (`mail::mask(email)` for addresses in logs).

```rust
async fn profile(CurrentUser(user): CurrentUser) -> AppResult<Response> {
    Ok(ok(user)) // User serialises like Jackson did (password never included)
}
```

---

## 6. Errors and responses (`crate::error`, `crate::extract`)

```rust
pub type AppResult<T> = Result<T, AppError>;
pub enum AppError {
    Status { status: StatusCode, message: String },  // -> status, {"message": message}
    Json { status: StatusCode, body: serde_json::Value }, // -> status, body as is
    Internal(String),                                 // logged; -> 500 {"message": "Something went wrong"}
}
impl AppError {
    pub fn status(status: StatusCode, message: impl Into<String>) -> AppError;
    pub fn bad_request(m) -> AppError;   // 400
    pub fn unauthorized(m) -> AppError;  // 401
    pub fn forbidden(m) -> AppError;     // 403
    pub fn not_found(m) -> AppError;     // 404
    pub fn conflict(m) -> AppError;      // 409
    pub fn server_error(m) -> AppError;  // 500 with a message the user sees
    pub fn bad_gateway(m) -> AppError;   // 502
    pub fn unavailable(m) -> AppError;   // 503
    pub fn internal(detail: impl Display) -> AppError; // 500, detail logged only
    pub fn json(status: StatusCode, body: Value) -> AppError;
    pub fn status_code(&self) -> StatusCode;
    pub fn message(&self) -> String;
}
// `?` converts: sqlx::Error (PoolTimedOut -> 503, else 500), reqwest::Error (500), serde_json::Error (500),
// MarketError (400 / 503 with its message).
```

The JSON of every error is `{"message": "..."}`: the demo/testnet controllers' shape and what the frontend reads
(`err.response?.data?.message`). Where Java threw a plain `Exception` (Spring answered 500), answer
`AppError::server_error("<the Java message>")` if the frontend shows it, else `AppError::internal(..)`.

Response helpers (all return `axum::response::Response`):

```rust
pub fn ok<T: Serialize>(value: T) -> Response;                                 // 200 JSON
pub fn created<T: Serialize>(value: T) -> Response;                            // 201 JSON
pub fn accepted<T: Serialize>(value: T) -> Response;                           // 202 JSON
pub fn with_status<T: Serialize>(status: StatusCode, value: T) -> Response;    // any status, JSON
pub fn api_response(status: StatusCode, message: impl Into<String>, flag: bool) -> Response; // ApiResponse
pub fn text(status: StatusCode, body: impl Into<String>) -> Response;          // text/plain
pub struct ApiResponse { pub message: String, pub status: bool }               // Spring's ApiResponse
impl ApiResponse { pub fn new(message: impl Into<String>, status: bool) -> ApiResponse }
```

Handlers return `AppResult<Response>` (or anything `IntoResponse`). Keep Spring's status codes: e.g.
`Ok(created(body))` where the controller answered `HttpStatus.CREATED`.

Extractors with app-shaped rejections:

```rust
pub struct JsonBody<T>(pub T);     // bad/missing JSON -> 400 {"message": "The request isn't valid JSON for this endpoint"}
pub struct QueryParams<T>(pub T);  // bad query      -> 400 {"message": "Invalid query parameters"}
pub const INVALID_JSON_MESSAGE: &str;
```

---

## 7. Market data (`crate::market`)

```rust
#[async_trait]
pub trait MarketData: Send + Sync {
    async fn instrument(&self, category: &str, symbol: &str) -> Result<Instrument, MarketError>;
    async fn quote(&self, category: &str, symbol: &str) -> Result<Quote, MarketError>;
    fn last_good(&self, category: &str, symbol: &str) -> Option<Quote>;
    async fn ticker(&self, category: &str, symbol: &str) -> Result<Ticker, MarketError>;
    async fn resolve(&self, base: &str) -> Result<Instrument, MarketError>;   // perpetual, else spot
    async fn fill_price(&self, base: &str, buy: bool) -> Option<f64>;          // MarketPriceService.fillPrice
}

pub struct Instrument { pub category: String, pub symbol: String, pub base: String, pub quote: String,
                        pub tick_size: Decimal, pub price_decimals: u32, pub size_decimals: u32 }
pub struct Quote { pub bid: Decimal, pub ask: Decimal, pub last: Decimal, pub at: Option<DateTime<Utc>> }
impl Quote { pub fn new(bid, ask, last) -> Quote /* at: None = treat as fresh */; pub fn fill(&self, side: &str) -> Decimal }
pub struct Ticker { category, symbol, last_price, bid, ask, mark_price, index_price, prev_price_24h, price_24h_pcnt,
                    high_price_24h, low_price_24h, volume_24h, turnover_24h, funding_rate: Option<Decimal>,
                    next_funding_time: Option<i64> }

pub enum MarketError { NotFound(String) /* 400 */, Unavailable(String) /* 503 */ }
impl MarketError { pub fn status(&self) -> StatusCode; pub fn message(&self) -> &str; pub fn is_not_found(&self) -> bool }

pub const LINEAR: &str = "linear";
pub const SPOT: &str = "spot";
pub fn market_key(category: &str, symbol: &str) -> String;   // "linear:BTCUSDT" (DemoMarketRef.key)
pub fn valid_category(c: &str) -> bool;
pub fn valid_symbol(s: &str) -> bool;
pub fn decimals_of(step: &str) -> u32;
pub fn parse_positive(s: &str) -> Option<Decimal>;
pub fn no_market_message(symbol: &str) -> String;            // "There is no BTCUSDT market"
pub const UNAVAILABLE_MESSAGE: &str;                         // "Live prices are unavailable right now. ..."
pub fn no_live_price_message(symbol: &str) -> String;        // "No live price for BTCUSDT right now. ..."
```

`DemoQuotes` maps directly: `quotes.market(c, s)` → `state.market.instrument(c, s).await?` (`base`,
`size_decimals`, `tick_size`), `quotes.quote(c, s)` → `state.market.quote(c, s).await?`, `quotes.lastGood(c, s)` →
`state.market.last_good(c, s)`. The Bybit implementation does what `DemoQuotes` did: quotes cached 750 ms,
instruments 10 min (missing markets 1 min), single flight per market, 5 s back-off after a failure (one WARN per
outage, INFO on recovery), last good quote kept. Several quotes "side by side" (Java's `fetch`): join the futures
with `futures::future::join_all` and bound the wait with `tokio::time::timeout(Duration::from_millis(1500), ..)`.

`market::mock::MockMarket` (tests, CI, `MARKET_PROVIDER=mock`): BTCUSDT / ETHUSDT / SOLUSDT, linear and spot, with
quotes; `MockMarket::empty()`; `set_instrument(mock::instrument("linear", "BTCUSDT", "BTC", "0.10", 3))`,
`set_quote(c, s, bid, ask, last)`, `set_quote_value(c, s, Quote)`, `clear_quote(c, s)`,
`set_last_good(c, s, Option<Quote>)`, `set_unavailable(c, s, bool)`.

---

## 8. Email (`crate::mail`)

```rust
impl Mailer {
    pub async fn send_html(&self, to: &str, subject: &str, html: &str) -> AppResult<()>; // 400 bad address, 503 SMTP failure
    pub fn is_configured(&self) -> bool;
    pub fn log_only() -> Mailer;
}
pub fn mask(email: &str) -> String;
```

Without `SMTP_USERNAME`/`SMTP_PASSWORD` the mailer only logs recipient and subject (never the body). Await the send
before answering (Vercel may freeze work left running after the response). Java sent mail `@Async` and never
failed the request for it; to keep that, log and ignore the error: `if let Err(e) = state.mailer.send_html(..).await
{ tracing::warn!(reason = %e.message(), "otp email not sent"); }`.

---

## 9. JSON formatting (`crate::format`) — match Jackson

```rust
pub fn money(d: Decimal) -> String;                 // 4 decimals HALF_UP, plain ("2" -> "2.0000")
pub fn plain(d: Decimal) -> String;                 // stripTrailingZeros().toPlainString() ("1.500" -> "1.5")
pub fn scale_half_up(d: Decimal, dp: u32) -> Decimal; // setScale(dp, HALF_UP)
pub mod decimal_number;      // #[serde(with = "crate::format::decimal_number")]     Decimal as a JSON number
pub mod decimal_number_opt;  // #[serde(with = "crate::format::decimal_number_opt")] Option<Decimal>, null
pub fn lenient_f64 / lenient_i64 / lenient_i32;  // #[serde(default, deserialize_with = "crate::format::lenient_f64")]
```

Rules for matching the Java JSON:

* Field names: Jackson used the Java field names (camelCase): `#[serde(rename_all = "camelCase")]`, unless the Java
  class had `@JsonProperty`.
* **Lombok booleans**: a field `isEnabled` serialised as `enabled`; `isTwoFactorAuthEnabled` as
  `twoFactorAuthEnabled`. Check each boolean field that starts with `is`.
* `null` fields are written (Jackson's default): do not `skip_serializing_if` unless the Java class did.
* `@JsonProperty(access = WRITE_ONLY)` → `#[serde(skip_serializing)]`; `@JsonIgnore` → `#[serde(skip)]`.
* `BigDecimal` fields serialise as numbers (`decimal_number`) unless the Java code built strings itself (the demo
  module's `money()` / `str()` → `format::money` / `format::plain`). Rust `Decimal`'s default serde writes a string,
  so pick deliberately. `double` → `f64`.
* Enums: by name (`"ROLE_CUSTOMER"`, `"BUY"`): `#[serde(rename = "...")]` per variant or
  `#[serde(rename_all = "SCREAMING_SNAKE_CASE")]`.
* Dates: chrono's serde already matches (`LocalDateTime` → `"2025-01-31T10:20:30.123456"`, `LocalDate` →
  `"2025-01-31"`, `Instant` → `"2025-01-31T10:20:30.123456Z"`).
* Request bodies: Jackson ignored unknown fields and left missing primitives at 0/false: use `#[serde(default)]`
  on request structs (serde ignores unknown fields by default).

`models::User` and `models::Coin` are worked examples (see their tests).

---

## 10. Caches and outside HTTP calls

```rust
pub struct Caches { pub json: TtlCache<String, serde_json::Value>, pub text: TtlCache<String, String> }
impl<K: Eq + Hash + Clone, V: Clone> TtlCache<K, V> {
    pub fn new(max_entries: usize) -> Self;
    pub fn get(&self, key: &K) -> Option<V>;
    pub fn insert(&self, key: K, value: V, ttl: Duration);
    pub fn remove(&self, key: &K);
    pub fn clear(&self);
}
```

Prefix keys with the module (`"coins:markets:1"`). On Vercel each instance has its own cache, so public reads
should also set a CDN header:

```rust
let mut res = ok(value);
res.headers_mut().insert(
    axum::http::header::CACHE_CONTROL,
    axum::http::HeaderValue::from_static("public, s-maxage=60, stale-while-revalidate=300"),
);
```

Use `state.http` for CoinGecko, Gemini, Stripe, Razorpay and the Bybit testnet (it has timeouts and a user agent).
Never put secrets in URLs that get logged; `reqwest::Error` is logged without its URL.

---

## 11. Configuration (`crate::config`)

All from the environment (`.env` loaded when present; see `.env.example`). `database_url` is
`DATABASE_URL_UNPOOLED` when set (Vercel's Neon integration), else `DATABASE_URL`. `GEMINI_MODEL` is read by the
coins module directly (not a `Config` field). `Config` fields: `database_url`,
`database_max_connections`, `database_migrate`, `jwt_secret`, `port`, `cors_origins`, `frontend_url`,
`smtp_host`, `smtp_port`, `smtp_username`, `smtp_password`, `mail_from`, `gemini_api_key`, `stripe_api_key`,
`razorpay_api_key`, `razorpay_api_secret`, `coingecko_api_key`, `bybit_api_url`, `bybit_testnet_api_url`,
`market_provider`, `exchange_key_secret`, `cron_secret`, `demo_matcher_enabled`, `demo_matcher_delay_ms`.

An optional key that is missing disables its feature with a 503:

```rust
let key = Config::require(&state.cfg.gemini_api_key, "The chatbot")?;
// -> 503 {"message": "The chatbot is not configured on this server"}
```

`EXCHANGE_KEY_SECRET` is the base64 of the 32-byte AES-256-GCM key, compatible with the Java `KeyCipher` ("v1:" +
base64(iv ‖ ciphertext+tag), AAD = the context string). There is no key-file fallback in Rust (Vercel has no
writable home directory): unset → testnet answers 503.

---

## 12. Tests

* Unit tests next to the code (`#[cfg(test)] mod tests`), async ones with `#[tokio::test]`.
* State for tests: `AppState::with_market(Config::for_tests(), mock.clone())` where
  `let mock = Arc::new(MockMarket::new());` (keep the `Arc` to change prices). `Config::for_tests()` has a fixed
  test JWT secret, CRON_SECRET `test-cron-secret`, no SMTP, and `DATABASE_URL` from the environment.
* Tests that need Postgres skip themselves when `DATABASE_URL` is unset:
  `if std::env::var("DATABASE_URL").is_err() { eprintln!("skipped: DATABASE_URL not set"); return; }`
* Calling the app in a test:

```rust
use tower::ServiceExt; // oneshot
let res = crate::app(state)
    .oneshot(axum::http::Request::builder().uri("/healthz").body(axum::body::Body::empty()).unwrap())
    .await
    .unwrap();
let bytes = axum::body::to_bytes(res.into_body(), 1 << 20).await.unwrap();
```

* `tests/api.rs` drives the whole router (`metatradex_api::app`) like the frontend does: sign up → sign in →
  profile, the demo flow (market buy, limit → open orders → cancel, TP/SL firing on the next read, `/state`,
  reset), a paper buy and sell through the wallet, and 401s without a token.
* CI (`.github/workflows/rust.yml`) runs `cargo fmt --check`, `cargo build --all-targets`, `cargo test` against a
  `postgres:16` service with `MARKET_PROVIDER=mock`, and clippy (not blocking); a second job runs the frontend's
  `node --test src/lib/bybitStream.test.js` and `npm run build`. Nothing is compiled on the development laptop:
  format with `rustfmt --edition 2021 <files>` locally and let CI build.

---

## 13. Crates available (do not add others)

tokio (full), axum 0.8 (+macros), tower 0.5 (util), tower-http 0.6 (cors, trace), http-body-util, serde, serde_json,
sqlx 0.8 (postgres, runtime-tokio, rustls, macros, migrate, chrono, rust_decimal, uuid, json), rust_decimal 1
(serde-with-float, serde-with-str), chrono 0.4 (serde), uuid 1 (v4, serde), reqwest 0.12 (json, rustls-tls), rustls
0.23 (ring), jsonwebtoken 9, argon2 0.5, rand 0.8, lettre 0.11, thiserror 2, tracing, tracing-subscriber, dotenvy,
once_cell, hmac 0.12, sha2 0.10, hex 0.4, aes-gcm 0.10, base64 0.22, async-trait, futures 0.3, vercel_runtime 2.4.

---

## 14. Running locally

You need Rust (stable, via rustup), Node 20+ and a Postgres database (a local one, or a free Neon project).

```bash
cp .env.example .env          # then fill in at least DATABASE_URL and JWT_SECRET (openssl rand -base64 48)
cargo run --bin server        # http://localhost:5454, the same port as the Spring Boot app
```

In a second terminal:

```bash
cd Frontend
npm ci
VITE_API_URL=http://localhost:5454 npm run dev   # http://localhost:5173
```

* The server connects to the database and applies `migrations/` before it listens. Against the database the
  Java app used, the migrations change nothing (every statement is `IF NOT EXISTS`); existing users, wallets and
  demo accounts keep working.
* The demo matcher runs every `DEMO_MATCHER_DELAY_MS` (1 s) unless `DEMO_MATCHER_ENABLED=false`.
* `MARKET_PROVIDER=mock` serves fixed prices (BTCUSDT, ETHUSDT, SOLUSDT), for working offline or where Bybit
  is blocked. The trade page's live order book and trades come straight from Bybit in the browser either way.
* Without `SMTP_USERNAME`/`SMTP_PASSWORD`, emails (sign-in codes, password resets) are not sent: the server logs
  the recipient and subject only.
* Tests: `cargo test` (the database tests skip themselves unless `DATABASE_URL` is set; point it at a throwaway
  database, they create users). Frontend unit tests: `cd Frontend && node --test src/lib/bybitStream.test.js`.
* Format with `cargo fmt` before pushing: CI runs `cargo fmt --check`.

## 15. Deploying on Vercel

One Vercel project serves both halves: the built frontend as static files and the Rust backend as one
function (`api/main.rs`, Vercel's Rust runtime, in beta). `vercel.json` already holds the build settings, the
rewrites and the region.

1. **Push the branch.** Make sure `rust-backend` is on GitHub, and that the `rust-backend` workflow (Actions tab)
   is green: Vercel's build is the first place the code compiles otherwise.
2. **Import the repository.** In Vercel: Add New → Project → import `MetaTradeX-FullStack` from GitHub.
   * Root Directory: the repository root (leave it as `./`, not `Frontend`).
   * Framework Preset: **Other**. The build settings come from `vercel.json`, so leave Build Command, Output
     Directory and Install Command on their defaults (Vercel shows them as overridden by `vercel.json`):
     install `cd Frontend && npm ci`, build `cd Frontend && npm run build` with `VITE_API_URL=/backend`, output
     `Frontend/dist`. Vercel compiles `api/main.rs` (the `main` binary in `Cargo.toml`) on its own.
   * Production branch: Settings → Git → set it to `rust-backend` after the import if `main` is still the Java
     version (other branches deploy as previews).
3. **Add a database.** Project → Storage → Create Database → **Neon** (Vercel Marketplace, free plan), in a
   region near Mumbai (e.g. AWS ap-south-1 / Singapore), and connect it to the project for all environments.
   The integration adds `DATABASE_URL` (pooled) and `DATABASE_URL_UNPOOLED` (direct); the backend uses
   `DATABASE_URL_UNPOOLED` when it is set, because the migrations need a direct connection. The tables are
   created by the first request that needs the database. (Another Postgres works too: set `DATABASE_URL` to
   its direct connection string, with `sslmode=require`.)
4. **Set the environment variables** (Settings → Environment Variables, for Production and Preview), from
   `.env.example`:
   * Required: `JWT_SECRET` (at least 32 random bytes: `openssl rand -base64 48`).
   * `FRONTEND_URL` = your deployment's address, e.g. `https://<project>.vercel.app` (links in emails, payment
     return pages).
   * `VITE_API_URL` = `/backend` (optional: `vercel.json` defaults to it). It is read at build time.
   * Optional features (each answers 503 with a clear message while unset): `SMTP_USERNAME`, `SMTP_PASSWORD`,
     `MAIL_FROM` (+ `SMTP_HOST`/`SMTP_PORT`), `GEMINI_API_KEY` (+ `GEMINI_MODEL`), `STRIPE_API_KEY`,
     `RAZORPAY_API_KEY` + `RAZORPAY_API_SECRET`, `COINGECKO_API_KEY`, `EXCHANGE_KEY_SECRET` (testnet trading),
     `CRON_SECRET` (the demo cron endpoint).
   * Keep `DATABASE_MAX_CONNECTIONS` small (the default 5 is fine). `PORT`, `CORS_ORIGINS` and `DEMO_MATCHER_*`
     only matter for the local server.
5. **Deploy** (Deployments → Redeploy after changing variables). The first build takes several minutes
   (the Rust crates compile from scratch; later builds use Vercel's cache).
6. **Check it:** `https://<project>.vercel.app/backend/healthz` answers `{"status":"ok"}`, and
   `https://<project>.vercel.app/backend/coins/top50` answers coin JSON. Then open the site, sign up and place a
   demo order. Function logs: Project → Logs (filter by `/backend`).

Notes:

* **Region.** Bybit refuses requests from some regions, including the US, with HTTP 403. `vercel.json` pins the
  function to `bom1` (Mumbai). Pick another region Bybit serves if you prefer, never a US one. The live order
  book on the trade page connects from the visitor's browser to Bybit, so it depends on the visitor's region,
  not the function's.
* **Routing.** `/backend` and `/backend/*` are rewritten to the function, which keeps the original path and
  strips `/backend` before routing (a path under `/api/main` is accepted too). Every other path that is not a
  static file serves `index.html` (the React router handles it).
* **Demo matcher.** There is no background loop on Vercel. Demo accounts are processed on every read (the
  trade page polls every 3 s), so resting orders and TP/SL still fire while the page is open. To process
  accounts nobody is viewing, add a cron calling `GET /backend/api/exchange/demo/cron/match` (Vercel sends
  `Authorization: Bearer $CRON_SECRET` itself when `CRON_SECRET` is set). Vercel Pro allows per-minute crons;
  Hobby only daily ones. Add to `vercel.json`:

  ```json
  "crons": [{ "path": "/backend/api/exchange/demo/cron/match", "schedule": "* * * * *" }]
  ```

* **Payments.** The Stripe/Razorpay return pages are built from `FRONTEND_URL`: Stripe returns to
  `{FRONTEND_URL}/wallet?order_id=..&payment_id={CHECKOUT_SESSION_ID}`, Razorpay to
  `{FRONTEND_URL}/wallet?order_id=..` with its own `razorpay_payment_id`. The deposit is credited only after the
  backend has checked the payment with the provider (Stripe too, unlike the Java app).
* **Testnet keys.** `EXCHANGE_KEY_SECRET` is the base64 of a 32-byte key (`openssl rand -base64 32`). To keep
  testnet keys connected under the Java app readable, use the value the Java app used (the base64 text in its
  key file, `~/.metatradex/exchange-key`, if it generated one); with a new value, users connect their keys again.
* **Existing tokens.** Tokens signed by the Java backend are not valid here (different secret): users sign in
  again. Existing plain-text passwords keep working and are hashed at the next sign-in.

## 16. What differs from the Java backend

The paths, methods, JSON and (almost all) status codes are the Java ones; each module's header comment lists its
deliberate differences. The main ones:

* **Passwords** are stored as Argon2id hashes (Java stored plain text). A legacy plain-text password is
  accepted once at sign-in and replaced with its hash. Wrong credentials answer 401 (Spring effectively 403).
* **Errors** are `{"message": "..."}` everywhere; unexpected failures are 500 `{"message": "Something went
  wrong"}` with the detail only in the log. Unreadable JSON bodies are 400 (Spring: 400/415). Missing or
  invalid tokens are 401.
* **Market data** comes straight from Bybit: the backend calls Bybit's public REST API for quotes and
  instruments (cached per instance: quotes 750 ms, instruments 10 min, a 5 s back-off after a failure, last good
  quote kept), and the trade page's order book, trades and ticker stream from Bybit's public WebSocket in the
  browser (`Frontend/src/lib/bybitStream.js`). The Go `MarketData` service and `VITE_MARKETDATA_URL` are no
  longer used.
* **Demo matcher**: on the local server it runs every second as before; on Vercel accounts are processed on
  every read and by the optional cron endpoint `GET /api/exchange/demo/cron/match` (new, `CRON_SECRET`).
* **Caching**: CoinGecko answers are cached per instance (5 min, with an older copy served when CoinGecko
  fails), and public coin reads send `Cache-Control: public, s-maxage=60, stale-while-revalidate=300` so
  Vercel's CDN caches them.
* **Money**: every balance change runs in one transaction that locks the wallet first; Stripe deposits are
  verified with Stripe and Razorpay deposits are tied to their payment link; a deposit is recorded as an
  `ADD_MONEY` wallet transaction; buys round up and sells round down to the cent.
* **Auth limits**: wrong sign-in codes, verification codes and reset codes are limited (429) per instance.
* **Chatbot**: Gemini's model is `GEMINI_MODEL` (default `gemini-flash-latest`; Java's model has been retired),
  10 questions per client per minute per instance.
* **Health check**: `GET /healthz` (new).

## 17. Current limitations

* **Not compiled on the development laptop.** The code is built and tested by GitHub Actions and by Vercel;
  the first CI run may need small compile fixes. Commit the `Cargo.lock` CI uploads (artifact `Cargo.lock`)
  to pin the crate versions Vercel builds with.
* **Per-instance state on Vercel**: caches, rate limits and code-guessing limits live in each function instance
  and reset on a cold start. CoinGecko's free rate limit can be hit from shared Vercel IPs on cold instances
  (set `COINGECKO_API_KEY` to raise it).
* **Demo accounts on Vercel** are only processed while someone reads them, unless the cron is set up (Pro plan
  for per-minute runs). An order that would have filled in between fills at its own price on the next read;
  TP/SL and liquidations fire at the crossed price, as with the local matcher.
* **Codes never expire** (sign-in, verification and reset codes have no timestamp column, as in the Java app);
  the guessing limits are the only protection.
* **Regions**: the function must run where Bybit serves (bom1 by default), and visitors in regions Bybit blocks
  see "Market data offline" on the trade page (the stream runs in their browser).
* **Vercel's Rust runtime is in beta.**
* **Testnet trading** needs `EXCHANGE_KEY_SECRET`; the testnet is region-blocked from some places too (502).
* Stripe/Razorpay integrations follow the providers' REST docs but have not been run against live keys.
* `/coins/search` in the frontend (`State/Coin/Action.js`) calls a relative URL without the API base, so the
  search box does not reach the backend on Vercel (it was broken locally with the Java app as well).

## 18. Endpoint map (Java → Rust)

Every Spring endpoint has exactly one Rust route (58 of 58), plus `GET /healthz` and
`GET /api/exchange/demo/cron/match`.

| Java controller | Endpoints | Rust module |
| --- | --- | --- |
| AuthController | `POST /auth/signup`, `POST /auth/signin`, `POST /auth/two-factor/otp/{otp}` | `routes/auth.rs` |
| PasswordController | `POST /auth/password/send-otp`, `POST /auth/password/reset` | `routes/auth.rs` |
| UserController | `GET /api/users/profile`, `POST /api/users/verification/{verificationType}/send-otp`, `PATCH /api/users/enable-two-factor/verify-otp/{otp}`, `POST /auth/users/reset-password/send-otp`, `PATCH /auth/users/reset-password/verify-otp`, `PATCH /api/users/disable-two-factor` | `routes/auth.rs` |
| HomeController | `GET /` | `routes/coins.rs` |
| CoinController | `GET /coins`, `GET /coins/{coinId}/chart`, `GET /coins/search`, `GET /coins/top50`, `GET /coins/trading`, `GET /coins/details/{coinId}` | `routes/coins.rs` |
| ChatbotController | `POST /ai/chat`, `POST /ai/chat/simple` | `routes/coins.rs` |
| WalletController | `GET /api/wallet`, `PUT /api/wallet/{walletId}/transfer`, `PUT /api/wallet/order/{orderId}/pay`, `PUT /api/wallet/deposit` | `routes/money.rs` |
| TransactionController | `GET /api/transactions` | `routes/money.rs` |
| OrderController | `GET /api/orders`, `POST /api/orders/pay`, `GET /api/orders/{orderId}` | `routes/money.rs` |
| AssetController | `GET /api/asset`, `GET /api/asset/{assetId}`, `GET /api/asset/coin/{coinId}/user` | `routes/money.rs` |
| WatchlistController | `GET /api/watchlist/user`, `GET /api/watchlist/{watchlistId}`, `PATCH /api/watchlist/add/coin/{coinId}` | `routes/money.rs` |
| WithdrawalController | `GET /api/withdrawal`, `POST /api/withdrawal/{amount}`, `GET /api/admin/withdrawal`, `POST /api/admin/withdrawal/{id}/proceed/{accept}` | `routes/money.rs` |
| PaymentDetailsController | `GET /api/payment-details`, `POST /api/payment-details` | `routes/money.rs` |
| PaymentController | `POST /api/payment/{paymentMethod}/amount/{amount}` | `routes/money.rs` |
| DemoTradingController | `GET /api/exchange/demo/{balance,positions,orders,open-orders,state}`, `POST /api/exchange/demo/orders`, `POST /api/exchange/demo/orders/{orderId}/cancel`, `POST /api/exchange/demo/orders/cancel-all`, `POST /api/exchange/demo/positions/tpsl`, `POST /api/exchange/demo/reset` | `routes/demo/` |
| TestnetTradingController | `GET`/`PUT`/`DELETE /api/exchange/testnet`, `GET /api/exchange/testnet/{balance,positions,orders}`, `POST /api/exchange/testnet/orders` | `routes/testnet.rs` |
