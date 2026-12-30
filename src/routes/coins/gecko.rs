//! CoinGecko access for the coins module (ports the HTTP and caching parts of `CoinServiceImp` and
//! `ChatbotServiceImpl.makeApiRequest`).
//!
//! * Every answer is cached per process for 5 minutes (the Java Caffeine spec `expireAfterWrite=5m`). An answer
//!   is kept for up to an hour after that: when CoinGecko fails (rate limit, outage), the last good answer is
//!   served instead of an error, and CoinGecko is asked again 30 s later at the earliest. With no such answer,
//!   a 502/503 is remembered for those 30 s too, so a cold instance does not keep asking a rate-limited
//!   CoinGecko. Requests for the same key that miss the cache together wait for one CoinGecko call.
//! * Coin documents (`/coins/{id}`) are asked for without tickers, localizations, community or developer data
//!   (deliberate; Java fetched the full document): the frontend reads only id, symbol, name, image and
//!   market_data, and the full document is 100-300 KB per coin.
//! * The coin details' `coin` table write is best effort: a database failure is logged and the CoinGecko answer
//!   is still served and cached (Java failed the request).
//! * `COINGECKO_API_KEY` (optional) is sent as the demo-plan header `x-cg-demo-api-key`, never in the URL.
//! * Upstream failures: 404 -> 404 "Coin not found", 429 -> 503, anything else -> 502. (Java answered 500 for
//!   all of them; the frontend only shows that the request failed.)

use std::collections::HashMap;
use std::future::Future;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use axum::http::StatusCode;
use once_cell::sync::Lazy;
use serde_json::{json, Value};

use crate::error::{AppError, AppResult};
use crate::models::{Coin, Sparkline};
use crate::state::AppState;

/// CoinGecko's public API (the same host the Java service called).
pub(super) const BASE_URL: &str = "https://api.coingecko.com/api/v3";
/// How long an answer is served without asking CoinGecko again.
pub(super) const FRESH_FOR: Duration = Duration::from_secs(5 * 60);
/// How long an answer is kept as a fallback for CoinGecko failures.
pub(super) const KEEP_FOR: Duration = Duration::from_secs(60 * 60);
/// After a failure answered from the fallback, how long before CoinGecko is tried again.
pub(super) const RETRY_AFTER: Duration = Duration::from_secs(30);
/// Points kept of each 7-day sparkline in the markets list (`CoinServiceImp.thin(.., 42)`).
pub(super) const SPARKLINE_POINTS: usize = 42;

const NO_QUERY: &[(&str, &str)] = &[];
/// The slim coin document: everything but tickers, localizations, community and developer data.
const COIN_QUERY: &[(&str, &str)] = &[
    ("localization", "false"),
    ("tickers", "false"),
    ("community_data", "false"),
    ("developer_data", "false"),
    ("sparkline", "false"),
];
const UNREACHABLE: &str = "Coin data is unavailable right now. Please try again in a minute.";
const RATE_LIMITED: &str =
    "Coin data is busy right now (CoinGecko's rate limit was reached). Please try again in a minute.";
const UNREADABLE: &str = "Coin data could not be read right now. Please try again in a minute.";

/// Why a CoinGecko request failed (logged where it happens; the client sees the `AppError` below).
#[derive(Debug)]
pub(super) enum FetchError {
    /// CoinGecko answered with a non-2xx status.
    Status(StatusCode),
    /// CoinGecko could not be reached (connect error, timeout, broken body).
    Transport,
    /// CoinGecko answered something that is not the JSON we expected.
    Unreadable,
}

impl From<FetchError> for AppError {
    fn from(e: FetchError) -> AppError {
        match e {
            FetchError::Status(s) if s == StatusCode::NOT_FOUND => {
                AppError::not_found("Coin not found")
            }
            FetchError::Status(s) if s == StatusCode::TOO_MANY_REQUESTS => {
                AppError::unavailable(RATE_LIMITED)
            }
            FetchError::Status(s) => AppError::bad_gateway(format!(
                "Coin data is unavailable right now (CoinGecko answered {s})"
            )),
            FetchError::Transport => AppError::bad_gateway(UNREACHABLE),
            FetchError::Unreadable => AppError::bad_gateway(UNREADABLE),
        }
    }
}

/// GETs `BASE_URL + path` with `query` and returns the body, which is valid JSON.
pub(super) async fn fetch(
    state: &AppState,
    path: &str,
    query: &[(&str, &str)],
) -> Result<String, FetchError> {
    let url = format!("{BASE_URL}{path}");
    let mut req = state
        .http
        .get(url.as_str())
        .query(query)
        .header(reqwest::header::ACCEPT, "application/json");
    if let Some(key) = state.cfg.coingecko_api_key.as_deref() {
        req = req.header("x-cg-demo-api-key", key);
    }
    let res = match req.send().await {
        Ok(res) => res,
        Err(e) => {
            tracing::warn!(path = %path, error = %e, "CoinGecko could not be reached");
            return Err(FetchError::Transport);
        }
    };
    let status = res.status();
    if !status.is_success() {
        tracing::warn!(path = %path, status = %status, "CoinGecko refused the request");
        return Err(FetchError::Status(status));
    }
    let body = match res.text().await {
        Ok(body) => body,
        Err(e) => {
            tracing::warn!(path = %path, error = %e, "CoinGecko's answer could not be read");
            return Err(FetchError::Transport);
        }
    };
    if let Err(e) = serde_json::from_str::<serde::de::IgnoredAny>(&body) {
        tracing::warn!(path = %path, error = %e, "CoinGecko answered something that is not JSON");
        return Err(FetchError::Unreadable);
    }
    Ok(body)
}

// ---------------------------------------------------------------------------------------------------------------
// Cache: entries in `state.caches.text` are "fetched_at_ms|fresh_until_ms|body".
// ---------------------------------------------------------------------------------------------------------------

pub(super) fn now_ms() -> u64 {
    match SystemTime::now().duration_since(UNIX_EPOCH) {
        Ok(d) => d.as_millis() as u64,
        Err(_) => 0,
    }
}

fn ms(d: Duration) -> u64 {
    d.as_millis() as u64
}

/// A cache entry for `body`, fetched at `fetched_at` and fresh until `fresh_until` (epoch milliseconds).
pub(super) fn entry(fetched_at: u64, fresh_until: u64, body: &str) -> String {
    format!("{fetched_at}|{fresh_until}|{body}")
}

/// `(fetched_at, fresh_until, body)` of a cache entry.
pub(super) fn parse_entry(e: &str) -> Option<(u64, u64, &str)> {
    let mut it = e.splitn(3, '|');
    let fetched_at: u64 = it.next()?.parse().ok()?;
    let fresh_until: u64 = it.next()?.parse().ok()?;
    let body = it.next()?;
    Some((fetched_at, fresh_until, body))
}

/// The cache key that remembers a recent 502/503 for `key` ("status|message"). No data key starts with
/// "coins:fail:", so the two cannot collide.
pub(super) fn fail_key(key: &str) -> String {
    format!("coins:fail:{key}")
}

/// What the cache holds for a key.
enum Lookup {
    /// A fresh body, or a remembered failure: answer with it.
    Done(AppResult<String>),
    /// An older body `(fetched_at, body)`, usable when CoinGecko fails.
    Stale(u64, String),
    /// Nothing.
    Miss,
}

fn lookup(state: &AppState, key: &str) -> Lookup {
    let now = now_ms();
    let mut stale: Option<(u64, String)> = None;
    if let Some(e) = state.caches.text.get(&key.to_string()) {
        if let Some((fetched_at, fresh_until, body)) = parse_entry(&e) {
            if now < fresh_until {
                return Lookup::Done(Ok(body.to_string()));
            }
            stale = Some((fetched_at, body.to_string()));
        }
    }
    if stale.is_none() {
        if let Some(failed) = state.caches.text.get(&fail_key(key)) {
            let mut it = failed.splitn(2, '|');
            let code = it.next().and_then(|c| c.parse::<u16>().ok());
            let message = it.next().unwrap_or(UNREACHABLE).to_string();
            let status = code
                .and_then(|c| StatusCode::from_u16(c).ok())
                .unwrap_or(StatusCode::SERVICE_UNAVAILABLE);
            return Lookup::Done(Err(AppError::status(status, message)));
        }
    }
    match stale {
        Some((fetched_at, body)) => Lookup::Stale(fetched_at, body),
        None => Lookup::Miss,
    }
}

/// Keys being loaded right now, each with the lock its loaders queue on.
static IN_FLIGHT: Lazy<Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));

/// A place in the queue of one key's loaders; forgets the key's lock when the last one leaves (also when the
/// request is cancelled).
struct Flight {
    key: String,
    gate: Arc<tokio::sync::Mutex<()>>,
}

impl Flight {
    fn join(key: &str) -> Flight {
        let mut map = IN_FLIGHT.lock().unwrap_or_else(|p| p.into_inner());
        let gate = map
            .entry(key.to_string())
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
            .clone();
        Flight {
            key: key.to_string(),
            gate,
        }
    }
}

impl Drop for Flight {
    fn drop(&mut self) {
        let mut map = IN_FLIGHT.lock().unwrap_or_else(|p| p.into_inner());
        // Two handles left (the map's and ours): nobody else is queued, and new joiners need the map lock.
        let last = match map.get(&self.key) {
            Some(g) => Arc::ptr_eq(g, &self.gate) && Arc::strong_count(&self.gate) == 2,
            None => false,
        };
        if last {
            map.remove(&self.key);
        }
    }
}

/// The cached body for `key` while it is fresh; otherwise `load()`, cached on success. When `load()` fails and
/// an older body (less than `KEEP_FOR` old) is cached, that body is served instead and `load()` is not tried
/// again for `RETRY_AFTER`; with no such body, a 502/503 is remembered (and answered) for `RETRY_AFTER`.
/// Concurrent misses of one key run `load()` once: the others wait and then read the cache.
pub(super) async fn cached<F, Fut>(state: &AppState, key: String, load: F) -> AppResult<String>
where
    F: FnOnce() -> Fut,
    Fut: Future<Output = AppResult<String>>,
{
    if let Lookup::Done(answer) = lookup(state, &key) {
        return answer;
    }
    let flight = Flight::join(&key);
    let _turn = flight.gate.lock().await;
    // Look again: another request may have loaded the key while this one waited.
    let stale: Option<(u64, String)> = match lookup(state, &key) {
        Lookup::Done(answer) => return answer,
        Lookup::Stale(fetched_at, body) => Some((fetched_at, body)),
        Lookup::Miss => None,
    };
    match load().await {
        Ok(body) => {
            let at = now_ms();
            state.caches.text.remove(&fail_key(&key));
            state
                .caches
                .text
                .insert(key, entry(at, at + ms(FRESH_FOR), &body), KEEP_FOR);
            Ok(body)
        }
        Err(err) => {
            let now = now_ms();
            let keep = ms(KEEP_FOR);
            let usable = match stale {
                Some((fetched_at, body)) if now.saturating_sub(fetched_at) < keep => {
                    Some((fetched_at, body))
                }
                _ => None,
            };
            let (fetched_at, body) = match usable {
                Some(s) => s,
                None => {
                    let status = err.status_code();
                    if status == StatusCode::BAD_GATEWAY
                        || status == StatusCode::SERVICE_UNAVAILABLE
                    {
                        state.caches.text.insert(
                            fail_key(&key),
                            format!("{}|{}", status.as_u16(), err.message()),
                            RETRY_AFTER,
                        );
                    }
                    return Err(err);
                }
            };
            let age = now.saturating_sub(fetched_at);
            tracing::warn!(
                key = %key,
                error = %err,
                age_secs = age / 1000,
                "coin data request failed; serving the last good answer"
            );
            state.caches.text.insert(
                key,
                entry(fetched_at, now + ms(RETRY_AFTER), &body),
                Duration::from_millis(keep - age),
            );
            Ok(body)
        }
    }
}

// ---------------------------------------------------------------------------------------------------------------
// CoinServiceImp
// ---------------------------------------------------------------------------------------------------------------

/// The cache key of a markets-list page.
pub(super) fn list_key(page: i64) -> String {
    format!("coins:markets:{page}")
}

/// `getCoinList(page)`: 100 coins of CoinGecko's markets list with 7-day sparklines (thinned to 42 points) and
/// the 7-day change, as the JSON array of `Coin`.
pub(super) async fn coin_list(state: &AppState, page: i64) -> AppResult<String> {
    cached(state, list_key(page), move || async move {
        let page_text = page.to_string();
        let body = fetch(
            state,
            "/coins/markets",
            &[
                ("vs_currency", "usd"),
                ("per_page", "100"),
                ("sparkline", "true"),
                ("price_change_percentage", "7d"),
                ("page", page_text.as_str()),
            ],
        )
        .await?;
        let coins: Vec<Coin> = match serde_json::from_str::<Vec<Coin>>(&body) {
            Ok(coins) => coins,
            Err(e) => {
                tracing::warn!(error = %e, "CoinGecko's markets list could not be read");
                return Err(AppError::from(FetchError::Unreadable));
            }
        };
        let coins = thin_all(coins);
        let text = serde_json::to_string(&coins)?;
        Ok::<String, AppError>(text)
    })
    .await
}

/// `getMarketChart(coinId, days)`: CoinGecko's market chart, as it answered.
pub(super) async fn market_chart(state: &AppState, coin_id: &str, days: i64) -> AppResult<String> {
    let key = format!("coins:chart:{coin_id}:{days}");
    cached(state, key, move || async move {
        let path = format!("/coins/{coin_id}/market_chart");
        let days_text = days.to_string();
        let body = fetch(
            state,
            &path,
            &[("vs_currency", "usd"), ("days", days_text.as_str())],
        )
        .await?;
        Ok::<String, AppError>(body)
    })
    .await
}

/// `getCoinDetails(coinId)`: CoinGecko's (slim) coin JSON, as it answered. Like Java, a fetch (not a cache hit)
/// also stores the coin's current figures in the `coin` table (orders and watchlists read that row); unlike
/// Java, a database failure there is logged and the answer is still served.
pub(super) async fn coin_details(state: &AppState, coin_id: &str) -> AppResult<String> {
    let key = format!("coins:details:{coin_id}");
    cached(state, key, move || async move {
        let path = format!("/coins/{coin_id}");
        let body = fetch(state, &path, COIN_QUERY).await?;
        let v: Value = serde_json::from_str(&body)?;
        store_coin_row(state, coin_id, &v).await;
        Ok::<String, AppError>(body)
    })
    .await
}

/// Best effort: merges CoinGecko's figures into the `coin` row. Failures are logged, never returned.
async fn store_coin_row(state: &AppState, coin_id: &str, v: &Value) {
    let pool = match state.db.pool().await {
        Ok(pool) => pool,
        Err(e) => {
            tracing::warn!(coin = %coin_id, error = %e, "no database for the coin row");
            return;
        }
    };
    let existing = match Coin::find_by_id(pool, coin_id).await {
        Ok(existing) => existing,
        Err(e) => {
            tracing::warn!(coin = %coin_id, error = %e, "could not read the coin row");
            return;
        }
    };
    let coin = merge_details(existing, v, coin_id);
    if let Err(e) = Coin::upsert(pool, &coin).await {
        tracing::warn!(coin = %coin_id, error = %e, "could not store the coin row");
    }
}

/// `searchCoin(keyword)`: CoinGecko's search answer, as it answered.
pub(super) async fn search(state: &AppState, keyword: &str) -> AppResult<String> {
    let key = format!("coins:search:{}", keyword.to_lowercase());
    cached(state, key, move || async move {
        let body = fetch(state, "/search", &[("query", keyword)]).await?;
        Ok::<String, AppError>(body)
    })
    .await
}

/// `getTop50CoinsByMarketCapRank()`: the first 50 coins of the markets list, as CoinGecko answered.
pub(super) async fn top50(state: &AppState) -> AppResult<String> {
    cached(state, "coins:top50".to_string(), move || async move {
        let body = fetch(
            state,
            "/coins/markets",
            &[("vs_currency", "usd"), ("per_page", "50"), ("page", "1")],
        )
        .await?;
        Ok::<String, AppError>(body)
    })
    .await
}

/// `getTradingCoins()`: CoinGecko's trending search, as it answered.
pub(super) async fn trending(state: &AppState) -> AppResult<String> {
    cached(state, "coins:trending".to_string(), move || async move {
        let body = fetch(state, "/search/trending", NO_QUERY).await?;
        Ok::<String, AppError>(body)
    })
    .await
}

/// `ChatbotServiceImpl.makeApiRequest(name)` reduced to the figures the chatbot sends to Gemini:
/// `{ id, name, symbol, currentPrice, marketCap, marketCapRank, priceChange24h, totalVolume }`.
/// `name` is tried as a CoinGecko id first; when CoinGecko has no such id (or it can't be one, e.g. "bitcoin
/// cash"), the first coin of a search for it is used.
pub(super) async fn coin_summary(state: &AppState, name: &str) -> AppResult<Value> {
    if name.is_empty() || name.chars().count() > 100 {
        return Err(AppError::not_found("Coin not found"));
    }
    let key = format!("coins:chat:{name}");
    let text = cached(state, key, move || async move {
        let body = fetch_coin_by_name(state, name).await?;
        let v: Value = serde_json::from_str(&body)?;
        Ok::<String, AppError>(summary(&v).to_string())
    })
    .await?;
    let v: Value = serde_json::from_str(&text)?;
    Ok(v)
}

async fn fetch_coin_by_name(state: &AppState, name: &str) -> Result<String, FetchError> {
    if valid_coin_id(name) {
        let path = format!("/coins/{name}");
        match fetch(state, &path, COIN_QUERY).await {
            Err(FetchError::Status(s)) if s == StatusCode::NOT_FOUND => {}
            other => return other,
        }
    }
    let found = fetch(state, "/search", &[("query", name)]).await?;
    let v: Value = match serde_json::from_str::<Value>(&found) {
        Ok(v) => v,
        Err(e) => {
            tracing::warn!(error = %e, "CoinGecko's search answer could not be read");
            return Err(FetchError::Unreadable);
        }
    };
    let id = match first_search_id(&v) {
        Some(id) if valid_coin_id(&id) => id,
        _ => return Err(FetchError::Status(StatusCode::NOT_FOUND)),
    };
    let path = format!("/coins/{id}");
    fetch(state, &path, COIN_QUERY).await
}

// ---------------------------------------------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------------------------------------------

/// True for something that can be a CoinGecko coin id ("bitcoin", "usd-coin", "wrapped-steth"): 1 to 100
/// characters of letters, digits, '-', '_' or '.', and not "." or "..". Ids go into URL paths.
pub(super) fn valid_coin_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 100
        && id != "."
        && id != ".."
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.')
}

/// `CoinServiceImp.thin`: at most `max` points of the sparkline, evenly spread, keeping the first and the latest.
pub(super) fn thin(sparkline: Option<Sparkline>, max: usize) -> Option<Sparkline> {
    let s = sparkline?;
    if s.price.len() <= max || max < 2 {
        return Some(s);
    }
    let all = &s.price;
    let last = all.len() - 1;
    let step = last as f64 / (max - 1) as f64;
    let mut price: Vec<Option<f64>> = Vec::with_capacity(max);
    for i in 0..max {
        // Java's Math.round: floor(x + 0.5).
        let idx = ((i as f64) * step + 0.5).floor() as usize;
        price.push(all[idx.min(last)]);
    }
    Some(Sparkline { price })
}

/// Thins every coin's sparkline to `SPARKLINE_POINTS`.
pub(super) fn thin_all(coins: Vec<Coin>) -> Vec<Coin> {
    coins
        .into_iter()
        .map(|mut c| {
            c.sparkline_in_7d = thin(c.sparkline_in_7d.take(), SPARKLINE_POINTS);
            c
        })
        .collect()
}

/// Jackson's `JsonNode.asText()` of `path(..)`: missing -> "", null -> "null", containers -> "".
fn as_text(v: Option<&Value>) -> String {
    match v {
        None => String::new(),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Null) => "null".to_string(),
        Some(Value::Bool(b)) => b.to_string(),
        Some(Value::Number(n)) => n.to_string(),
        Some(_) => String::new(),
    }
}

/// Jackson's `asDouble()`: numbers, numeric text, booleans as 1/0; anything else 0.
fn as_double(v: &Value) -> f64 {
    match v {
        Value::Number(n) => n.as_f64().unwrap_or(0.0),
        Value::String(s) => s.trim().parse::<f64>().unwrap_or(0.0),
        Value::Bool(b) if *b => 1.0,
        _ => 0.0,
    }
}

/// Jackson's `asInt()`: integers (truncated), floats (truncated), numeric text, booleans as 1/0; else 0.
fn as_int(v: &Value) -> i32 {
    match v {
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                i as i32
            } else {
                n.as_f64().unwrap_or(0.0) as i32
            }
        }
        Value::String(s) => {
            let t = s.trim();
            match t.parse::<i32>() {
                Ok(i) => i,
                Err(_) => t.parse::<f64>().map(|f| f as i32).unwrap_or(0),
            }
        }
        Value::Bool(b) if *b => 1,
        _ => 0,
    }
}

/// At most 255 characters (the `coin` text columns are varchar(255)).
fn clip(s: String) -> String {
    if s.chars().count() <= 255 {
        s
    } else {
        s.chars().take(255).collect()
    }
}

fn usd_of(market_data: Option<&Value>, field: &str) -> Option<f64> {
    market_data
        .and_then(|m| m.get(field))
        .and_then(|f| f.get("usd"))
        .map(as_double)
}

fn number_of(market_data: Option<&Value>, field: &str) -> Option<f64> {
    market_data.and_then(|m| m.get(field)).map(as_double)
}

/// The `coin` row `getCoinDetails` stores: the existing row (or a new one) with the id, names, large image and
/// the market figures CoinGecko sent. Like Java, a figure CoinGecko left out keeps its stored value, and a
/// null `total_supply` is not copied.
pub(super) fn merge_details(existing: Option<Coin>, v: &Value, requested_id: &str) -> Coin {
    let mut coin = existing.unwrap_or_default();
    let id = as_text(v.get("id"));
    coin.id = if id.is_empty() || id == "null" {
        requested_id.to_string()
    } else {
        id
    };
    coin.name = Some(clip(as_text(v.get("name"))));
    coin.symbol = Some(clip(as_text(v.get("symbol"))));
    coin.image = Some(clip(as_text(v.get("image").and_then(|i| i.get("large")))));

    let md = v.get("market_data");
    if let Some(x) = usd_of(md, "current_price") {
        coin.current_price = x;
    }
    if let Some(x) = usd_of(md, "market_cap") {
        coin.market_cap = x;
    }
    if let Some(rank) = md.and_then(|m| m.get("market_cap_rank")) {
        coin.market_cap_rank = as_int(rank);
    }
    if let Some(x) = usd_of(md, "total_volume") {
        coin.total_volume = x;
    }
    if let Some(x) = usd_of(md, "high_24h") {
        coin.high_24h = x;
    }
    if let Some(x) = usd_of(md, "low_24h") {
        coin.low_24h = x;
    }
    if let Some(x) = number_of(md, "price_change_24h") {
        coin.price_change_24h = x;
    }
    if let Some(x) = number_of(md, "price_change_percentage_24h") {
        coin.price_change_percentage_24h = x;
    }
    if let Some(x) = number_of(md, "market_cap_change_24h") {
        coin.market_cap_change_24h = x;
    }
    if let Some(x) = number_of(md, "market_cap_change_percentage_24h") {
        coin.market_cap_change_percentage_24h = x;
    }
    if let Some(total) = md.and_then(|m| m.get("total_supply")) {
        if !total.is_null() {
            coin.total_supply = as_double(total);
        }
    }
    coin
}

/// The figures of a CoinGecko coin JSON the chatbot passes to Gemini (Java's `apiResponseJson`).
pub(super) fn summary(v: &Value) -> Value {
    let md = v.get("market_data");
    let text = |field: &str| -> String {
        v.get(field)
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string()
    };
    json!({
        "id": text("id"),
        "name": text("name"),
        "symbol": text("symbol"),
        "currentPrice": usd_of(md, "current_price").unwrap_or(0.0),
        "marketCap": usd_of(md, "market_cap").unwrap_or(0.0),
        "marketCapRank": number_of(md, "market_cap_rank").unwrap_or(0.0),
        "priceChange24h": number_of(md, "price_change_24h").unwrap_or(0.0),
        "totalVolume": usd_of(md, "total_volume").unwrap_or(0.0),
    })
}

/// The id of the first coin in a CoinGecko search answer (`{ "coins": [ { "id": ... } ] }`).
pub(super) fn first_search_id(v: &Value) -> Option<String> {
    v.get("coins")?
        .as_array()?
        .first()?
        .get("id")?
        .as_str()
        .map(|s| s.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;
    use std::time::Duration;

    use crate::config::Config;
    use crate::market::mock::MockMarket;

    fn state() -> AppState {
        AppState::with_market(Config::for_tests(), Arc::new(MockMarket::new()))
    }

    // Ported from CoinSparklineTest.thinningKeepsTheFirstAndLatestPointsAndAtMostMax.
    #[test]
    fn thinning_keeps_the_first_and_latest_points_and_at_most_max() {
        let hourly: Vec<Option<f64>> = (0..168).map(|i| Some(i as f64)).collect();
        let thinned = thin(Some(Sparkline { price: hourly }), 42).unwrap();
        assert_eq!(thinned.price.len(), 42);
        assert_eq!(thinned.price[0], Some(0.0));
        assert_eq!(thinned.price[41], Some(167.0));
        assert_eq!(thin(None, 42), None);
        let few = Sparkline {
            price: vec![Some(1.0), Some(2.0)],
        };
        assert_eq!(thin(Some(few.clone()), 42), Some(few));
    }

    #[test]
    fn thinning_picks_the_same_points_as_java() {
        // 168 points to 42: step = 167/41 = 4.0731...; Java picks round(i * step).
        let hourly: Vec<Option<f64>> = (0..168).map(|i| Some(i as f64)).collect();
        let thinned = thin(Some(Sparkline { price: hourly }), 42).unwrap();
        assert_eq!(thinned.price[1], Some(4.0));
        assert_eq!(thinned.price[2], Some(8.0));
        assert_eq!(thinned.price[3], Some(12.0));
        assert_eq!(thinned.price[20], Some(81.0)); // round(81.46)
        assert_eq!(thinned.price[40], Some(163.0)); // round(162.93)
    }

    // Ported from CoinSparklineTest.theMarketsListKeepsTheSparklineAndSevenDayChange, through thin_all.
    #[test]
    fn the_markets_list_keeps_the_sparkline_and_seven_day_change() {
        let raw = r#"[{"id":"bitcoin","symbol":"btc","sparkline_in_7d":{"price":[1.5,2.5,3.5]},
            "price_change_percentage_7d_in_currency":-2.25,"ath":1}]"#;
        let coins: Vec<Coin> = serde_json::from_str(raw).unwrap();
        let coins = thin_all(coins);
        assert_eq!(coins[0].price_change_percentage_7d_in_currency, Some(-2.25));
        let v = serde_json::to_value(&coins).unwrap();
        assert_eq!(v[0]["sparkline_in_7d"], json!({ "price": [1.5, 2.5, 3.5] }));
        assert_eq!(v[0]["price_change_percentage_7d_in_currency"], json!(-2.25));
        assert_eq!(v[0]["ath"], json!(1.0));
    }

    #[test]
    fn thin_all_shrinks_long_sparklines() {
        let prices: Vec<f64> = (0..168).map(|i| i as f64).collect();
        let raw = json!([{ "id": "bitcoin", "sparkline_in_7d": { "price": prices } }]).to_string();
        let coins = thin_all(serde_json::from_str::<Vec<Coin>>(&raw).unwrap());
        assert_eq!(coins[0].sparkline_in_7d.as_ref().unwrap().price.len(), 42);
    }

    #[test]
    fn cache_entries_round_trip() {
        let e = entry(10, 20, "{\"a\":\"x|y\"}");
        assert_eq!(parse_entry(&e), Some((10, 20, "{\"a\":\"x|y\"}")));
        assert_eq!(parse_entry("nonsense"), None);
        assert_eq!(parse_entry("1|x|{}"), None);
    }

    #[test]
    fn coin_ids_are_checked() {
        assert!(valid_coin_id("bitcoin"));
        assert!(valid_coin_id("usd-coin"));
        assert!(valid_coin_id("wrapped_token.v2"));
        assert!(!valid_coin_id(""));
        assert!(!valid_coin_id(".."));
        assert!(!valid_coin_id("a/b"));
        assert!(!valid_coin_id("bitcoin cash"));
        assert!(!valid_coin_id("a?b=c"));
        assert!(!valid_coin_id(&"a".repeat(101)));
    }

    #[test]
    fn details_merge_like_java() {
        let existing = Coin {
            id: "bitcoin".to_string(),
            total_supply: 21_000_000.0,
            ath: 70_000.0,
            low_24h: 1.0,
            ..Coin::default()
        };
        let v = json!({
            "id": "bitcoin",
            "name": "Bitcoin",
            "symbol": "btc",
            "image": { "large": "https://img.example/btc.png", "small": "x" },
            "market_data": {
                "current_price": { "usd": 60000.5, "eur": 1 },
                "market_cap": { "usd": 1.2e12 },
                "market_cap_rank": 1,
                "total_volume": { "usd": "3000" },
                "high_24h": { "usd": 61000 },
                "price_change_24h": -12.5,
                "price_change_percentage_24h": -0.2,
                "market_cap_change_24h": null,
                "total_supply": null
            }
        });
        let c = merge_details(Some(existing), &v, "bitcoin");
        assert_eq!(c.id, "bitcoin");
        assert_eq!(c.name.as_deref(), Some("Bitcoin"));
        assert_eq!(c.symbol.as_deref(), Some("btc"));
        assert_eq!(c.image.as_deref(), Some("https://img.example/btc.png"));
        assert_eq!(c.current_price, 60000.5);
        assert_eq!(c.market_cap, 1.2e12);
        assert_eq!(c.market_cap_rank, 1);
        assert_eq!(c.total_volume, 3000.0);
        assert_eq!(c.high_24h, 61000.0);
        assert_eq!(c.low_24h, 1.0); // not sent: kept
        assert_eq!(c.price_change_24h, -12.5);
        assert_eq!(c.market_cap_change_24h, 0.0); // null: asDouble() = 0
        assert_eq!(c.total_supply, 21_000_000.0); // null total_supply: kept
        assert_eq!(c.ath, 70_000.0); // never touched
    }

    #[test]
    fn details_without_market_data_or_id() {
        let c = merge_details(None, &json!({ "name": null }), "some-coin");
        assert_eq!(c.id, "some-coin");
        assert_eq!(c.name.as_deref(), Some("null")); // Jackson's NullNode.asText()
        assert_eq!(c.symbol.as_deref(), Some(""));
        assert_eq!(c.image.as_deref(), Some(""));
        assert_eq!(c.current_price, 0.0);
    }

    #[test]
    fn summary_has_the_java_fields() {
        let v = json!({
            "id": "ethereum", "name": "Ethereum", "symbol": "eth",
            "market_data": {
                "current_price": { "usd": 3000.25 },
                "market_cap": { "usd": 4.0e11 },
                "market_cap_rank": 2,
                "price_change_24h": "-5.5",
                "total_volume": { "usd": null },
                "circulating_supply": null
            }
        });
        assert_eq!(
            summary(&v),
            json!({
                "id": "ethereum", "name": "Ethereum", "symbol": "eth",
                "currentPrice": 3000.25, "marketCap": 4.0e11, "marketCapRank": 2.0,
                "priceChange24h": -5.5, "totalVolume": 0.0
            })
        );
    }

    #[test]
    fn the_first_search_hit_is_used() {
        let v =
            json!({ "coins": [ { "id": "bitcoin-cash" }, { "id": "bitcoin" } ], "exchanges": [] });
        assert_eq!(first_search_id(&v).as_deref(), Some("bitcoin-cash"));
        assert_eq!(first_search_id(&json!({ "coins": [] })), None);
    }

    #[test]
    fn upstream_errors_map_to_statuses() {
        let e: AppError = FetchError::Status(StatusCode::NOT_FOUND).into();
        assert_eq!(e.status_code(), StatusCode::NOT_FOUND);
        let e: AppError = FetchError::Status(StatusCode::TOO_MANY_REQUESTS).into();
        assert_eq!(e.status_code(), StatusCode::SERVICE_UNAVAILABLE);
        let e: AppError = FetchError::Status(StatusCode::INTERNAL_SERVER_ERROR).into();
        assert_eq!(e.status_code(), StatusCode::BAD_GATEWAY);
        let e: AppError = FetchError::Transport.into();
        assert_eq!(e.status_code(), StatusCode::BAD_GATEWAY);
    }

    #[tokio::test]
    async fn a_fresh_entry_is_served_without_loading() {
        let state = state();
        let now = now_ms();
        state.caches.text.insert(
            "coins:test:fresh".to_string(),
            entry(now, now + 60_000, "[1]"),
            KEEP_FOR,
        );
        let got = cached(&state, "coins:test:fresh".to_string(), || async {
            Err::<String, AppError>(AppError::internal("must not load"))
        })
        .await
        .unwrap();
        assert_eq!(got, "[1]");
    }

    #[tokio::test]
    async fn a_stale_entry_is_served_when_loading_fails() {
        let state = state();
        let now = now_ms();
        let key = "coins:test:stale".to_string();
        state.caches.text.insert(
            key.clone(),
            entry(now - 400_000, now - 100_000, "[2]"),
            KEEP_FOR,
        );
        let got = cached(&state, key.clone(), || async {
            Err::<String, AppError>(AppError::bad_gateway("down"))
        })
        .await
        .unwrap();
        assert_eq!(got, "[2]");
        // It is now fresh for RETRY_AFTER, so the next request does not load.
        let (_, fresh_until, _) = {
            let e = state.caches.text.get(&key).unwrap();
            let (a, b, c) = parse_entry(&e).unwrap();
            (a, b, c.to_string())
        };
        assert!(fresh_until > now);
    }

    #[tokio::test]
    async fn too_old_or_missing_entries_give_the_error() {
        let state = state();
        let now = now_ms();
        let key = "coins:test:old".to_string();
        state.caches.text.insert(
            key.clone(),
            entry(now - ms(KEEP_FOR) - 1, now - 1, "[3]"),
            KEEP_FOR,
        );
        let err = cached(&state, key, || async {
            Err::<String, AppError>(AppError::bad_gateway("down"))
        })
        .await
        .unwrap_err();
        assert_eq!(err.status_code(), StatusCode::BAD_GATEWAY);

        let err = cached(&state, "coins:test:none".to_string(), || async {
            Err::<String, AppError>(AppError::unavailable("busy"))
        })
        .await
        .unwrap_err();
        assert_eq!(err.status_code(), StatusCode::SERVICE_UNAVAILABLE);
    }

    #[tokio::test]
    async fn a_failure_without_a_fallback_is_remembered_briefly() {
        let state = state();
        let key = "coins:test:cold".to_string();
        let err = cached(&state, key.clone(), || async {
            Err::<String, AppError>(AppError::unavailable("busy"))
        })
        .await
        .unwrap_err();
        assert_eq!(err.status_code(), StatusCode::SERVICE_UNAVAILABLE);
        // The next request does not load: it gets the remembered 503.
        let err = cached(&state, key.clone(), || async {
            Ok::<String, AppError>("must not load".to_string())
        })
        .await
        .unwrap_err();
        assert_eq!(err.status_code(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(err.message(), "busy");

        // A 404 is not remembered.
        let missing = "coins:test:missing".to_string();
        let _ = cached(&state, missing.clone(), || async {
            Err::<String, AppError>(AppError::not_found("Coin not found"))
        })
        .await;
        let got = cached(&state, missing, || async {
            Ok::<String, AppError>("[5]".to_string())
        })
        .await
        .unwrap();
        assert_eq!(got, "[5]");
    }

    #[tokio::test]
    async fn concurrent_misses_load_once() {
        let state = state();
        let key = "coins:test:flight".to_string();
        let loads = Arc::new(AtomicUsize::new(0));
        let first_loads = loads.clone();
        let second_loads = loads.clone();
        let first = cached(&state, key.clone(), move || async move {
            first_loads.fetch_add(1, Ordering::SeqCst);
            tokio::time::sleep(Duration::from_millis(30)).await;
            Ok::<String, AppError>("[7]".to_string())
        });
        let second = cached(&state, key.clone(), move || async move {
            second_loads.fetch_add(1, Ordering::SeqCst);
            tokio::time::sleep(Duration::from_millis(30)).await;
            Ok::<String, AppError>("[7]".to_string())
        });
        let (a, b) = tokio::join!(first, second);
        assert_eq!(a.unwrap(), "[7]");
        assert_eq!(b.unwrap(), "[7]");
        assert_eq!(loads.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn a_successful_load_is_cached() {
        let state = state();
        let key = "coins:test:load".to_string();
        let got = cached(&state, key.clone(), || async {
            Ok::<String, AppError>("{\"ok\":true}".to_string())
        })
        .await
        .unwrap();
        assert_eq!(got, "{\"ok\":true}");
        let again = cached(&state, key, || async {
            Err::<String, AppError>(AppError::internal("must not load"))
        })
        .await
        .unwrap();
        assert_eq!(again, "{\"ok\":true}");
    }
}
