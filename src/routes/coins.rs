//! Module: coins. Ports `CoinController` + `CoinServiceImp` (CoinGecko proxy, coin table writes),
//! `ChatbotController` + `ChatbotServiceImpl` (Gemini) and `HomeController`.
//!
//! Endpoints (all public, like Spring: none is under `/api/`):
//!
//! | Method | Path                     | Status | Body                                              |
//! |--------|--------------------------|--------|---------------------------------------------------|
//! | GET    | `/`                      | 200    | text "welcome to trading platform"                |
//! | GET    | `/coins?page=N`          | 202    | `[Coin]`, 100 per page, sparklines thinned to 42  |
//! | GET    | `/coins/{coinId}/chart?days=N` | 202 | CoinGecko market chart                         |
//! | GET    | `/coins/search?q=..`     | 200    | CoinGecko search                                  |
//! | GET    | `/coins/top50`           | 200    | CoinGecko markets, 50 coins                       |
//! | GET    | `/coins/trading`         | 200    | CoinGecko trending                                |
//! | GET    | `/coins/details/{coinId}`| 200    | CoinGecko coin (also upserts the `coin` row)      |
//! | POST   | `/ai/chat`               | 200    | `ApiResponse { message, status: false }`          |
//! | POST   | `/ai/chat/simple`        | 200    | Gemini's raw JSON answer                          |
//!
//! CoinGecko answers are cached per process (5 min, with a 1 h fallback when CoinGecko fails; see `gecko`) and
//! public reads carry `Cache-Control: public, s-maxage=60, stale-while-revalidate=300` for Vercel's CDN.
//! (Vercel's CDN does not cache 202 answers, nor requests with an `Authorization` header; the per-process cache
//! still covers those.)
//!
//! Differences from Java, all deliberate: a missing `page` reads as 1 (Spring answered 500), `page` must be
//! 1..=1000 and `days` 1..=3650 (bounded cache keys), coin ids are checked before they go into a CoinGecko
//! URL (400), the search keyword is URL-encoded, a missing or empty prompt is a 400, and upstream failures are
//! 404/502/503 with a `{ "message" }` instead of Spring's bare 500. A prompt that is not a JSON string (e.g.
//! `{"prompt": 123}`) is a 400 (Jackson turned it into "123"; the frontend always sends a string).
//!
//! The chatbot is open to anyone (as in Java) but every question costs Gemini and CoinGecko calls, so each
//! client (first `x-forwarded-for` hop) may ask at most 10 questions a minute per process; more get 429
//! `{ "message" }`. `/ai/chat/simple` is not used by the frontend and shares that limit.

mod chat;
mod gecko;

use axum::extract::{Path, State};
use std::time::Duration;

use axum::http::header::{CACHE_CONTROL, CONTENT_TYPE};
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::Router;
use serde::Deserialize;

use crate::error::{ok, text, ApiResponse, AppError, AppResult};
use crate::extract::{JsonBody, QueryParams};
use crate::state::AppState;

/// The CDN policy of public reads.
const CDN_CACHE: &str = "public, s-maxage=60, stale-while-revalidate=300";
/// The highest markets-list page accepted (CoinGecko lists well under 100,000 coins).
const MAX_PAGE: i64 = 1_000;
/// The longest chart accepted, in days.
const MAX_DAYS: i64 = 3_650;
/// The longest search keyword accepted.
const MAX_QUERY_CHARS: usize = 100;
/// The longest chatbot prompt accepted.
const MAX_PROMPT_CHARS: usize = 4_000;
/// Chatbot questions allowed per client per `CHAT_WINDOW` (per process).
const CHAT_PER_WINDOW: u32 = 10;
/// The chatbot rate-limit window.
const CHAT_WINDOW: Duration = Duration::from_secs(60);
const CHAT_TOO_MANY: &str = "Too many questions, try again in a minute";

/// This module's routes.
pub fn router() -> Router<AppState> {
    Router::new()
        .route("/", get(home))
        .route("/coins", get(coin_list))
        .route("/coins/search", get(search_coin))
        .route("/coins/top50", get(top50))
        .route("/coins/trading", get(trending))
        .route("/coins/details/{coinId}", get(coin_details))
        .route("/coins/{coinId}/chart", get(market_chart))
        .route("/ai/chat", post(chat_coin_details))
        .route("/ai/chat/simple", post(simple_chat))
}

/// A JSON body (already serialised) with `status`.
fn json_text(status: StatusCode, body: String) -> Response {
    let mut res = (status, body).into_response();
    res.headers_mut()
        .insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    res
}

/// A JSON body (already serialised) with `status`, cacheable by the CDN.
fn public_json(status: StatusCode, body: String) -> Response {
    let mut res = json_text(status, body);
    res.headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static(CDN_CACHE));
    res
}

/// A checked CoinGecko coin id from the path.
fn coin_id(raw: &str) -> AppResult<&str> {
    if gecko::valid_coin_id(raw) {
        Ok(raw)
    } else {
        Err(AppError::bad_request("Invalid coin id"))
    }
}

// ---------------------------------------------------------------------------------------------------------------
// HomeController
// ---------------------------------------------------------------------------------------------------------------

/// `GET /`.
async fn home() -> Response {
    text(StatusCode::OK, "welcome to trading platform")
}

// ---------------------------------------------------------------------------------------------------------------
// CoinController
// ---------------------------------------------------------------------------------------------------------------

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct PageQuery {
    page: Option<i64>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct ChartQuery {
    days: Option<i64>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct SearchQuery {
    q: Option<String>,
}

/// `GET /coins?page=N` -> 202 `[Coin]`.
async fn coin_list(
    State(state): State<AppState>,
    QueryParams(query): QueryParams<PageQuery>,
) -> AppResult<Response> {
    let page = query.page.unwrap_or(1);
    if !(1..=MAX_PAGE).contains(&page) {
        return Err(AppError::bad_request(format!(
            "page must be between 1 and {MAX_PAGE}"
        )));
    }
    let body = gecko::coin_list(&state, page).await?;
    Ok(public_json(StatusCode::ACCEPTED, body))
}

/// `GET /coins/{coinId}/chart?days=N` -> 202, CoinGecko's market chart.
async fn market_chart(
    State(state): State<AppState>,
    Path(raw_id): Path<String>,
    QueryParams(query): QueryParams<ChartQuery>,
) -> AppResult<Response> {
    let id = coin_id(&raw_id)?;
    let days = match query.days {
        Some(d) => d,
        None => {
            return Err(AppError::bad_request(
                "Required parameter 'days' is not present",
            ))
        }
    };
    if !(1..=MAX_DAYS).contains(&days) {
        return Err(AppError::bad_request(format!(
            "days must be between 1 and {MAX_DAYS}"
        )));
    }
    let body = gecko::market_chart(&state, id, days).await?;
    Ok(public_json(StatusCode::ACCEPTED, body))
}

/// `GET /coins/search?q=..` -> 200, CoinGecko's search answer.
async fn search_coin(
    State(state): State<AppState>,
    QueryParams(query): QueryParams<SearchQuery>,
) -> AppResult<Response> {
    let keyword = match query.q {
        Some(q) => q.trim().to_string(),
        None => {
            return Err(AppError::bad_request(
                "Required parameter 'q' is not present",
            ))
        }
    };
    if keyword.chars().count() > MAX_QUERY_CHARS {
        return Err(AppError::bad_request(format!(
            "The search text can be at most {MAX_QUERY_CHARS} characters"
        )));
    }
    let body = gecko::search(&state, &keyword).await?;
    Ok(public_json(StatusCode::OK, body))
}

/// `GET /coins/top50` -> 200.
async fn top50(State(state): State<AppState>) -> AppResult<Response> {
    let body = gecko::top50(&state).await?;
    Ok(public_json(StatusCode::OK, body))
}

/// `GET /coins/trading` -> 200, CoinGecko's trending coins.
async fn trending(State(state): State<AppState>) -> AppResult<Response> {
    let body = gecko::trending(&state).await?;
    Ok(public_json(StatusCode::OK, body))
}

/// `GET /coins/details/{coinId}` -> 200, CoinGecko's coin JSON (and the `coin` row is updated).
async fn coin_details(
    State(state): State<AppState>,
    Path(raw_id): Path<String>,
) -> AppResult<Response> {
    let id = coin_id(&raw_id)?;
    let body = gecko::coin_details(&state, id).await?;
    Ok(public_json(StatusCode::OK, body))
}

// ---------------------------------------------------------------------------------------------------------------
// ChatbotController
// ---------------------------------------------------------------------------------------------------------------

/// `PromptBody { prompt }`.
#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct PromptBody {
    prompt: Option<String>,
}

impl PromptBody {
    /// The prompt, trimmed; 400 when it is missing, empty or too long.
    fn checked(self) -> AppResult<String> {
        let prompt = self.prompt.unwrap_or_default().trim().to_string();
        if prompt.is_empty() {
            return Err(AppError::bad_request("Please type a question"));
        }
        if prompt.chars().count() > MAX_PROMPT_CHARS {
            return Err(AppError::bad_request(format!(
                "The question can be at most {MAX_PROMPT_CHARS} characters"
            )));
        }
        Ok(prompt)
    }
}

/// The client a chatbot request counts against: the first `x-forwarded-for` hop (Vercel sets it to the
/// caller's address), else `x-real-ip`, else "unknown". At most 64 characters.
fn client_of(headers: &HeaderMap) -> String {
    let forwarded = headers
        .get("x-forwarded-for")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(',').next())
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty());
    let real = headers
        .get("x-real-ip")
        .and_then(|v| v.to_str().ok())
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty());
    let client = forwarded.or(real).unwrap_or_else(|| "unknown".to_string());
    client.chars().take(64).collect()
}

/// Counts a chatbot question for `client`; 429 once it has asked `CHAT_PER_WINDOW` in the current window.
/// Entries are "window_start_ms|count" in `caches.text`.
fn count_question(state: &AppState, client: &str) -> AppResult<()> {
    let key = format!("coins:chatrate:{client}");
    let now = gecko::now_ms();
    let window = CHAT_WINDOW.as_millis() as u64;
    let current: Option<(u64, u32)> = state.caches.text.get(&key).and_then(|v| {
        let (start, count) = v.split_once('|')?;
        Some((start.parse::<u64>().ok()?, count.parse::<u32>().ok()?))
    });
    let (start, count) = match current {
        Some((start, count)) if now.saturating_sub(start) < window => (start, count),
        _ => (now, 0),
    };
    if count >= CHAT_PER_WINDOW {
        return Err(AppError::status(
            StatusCode::TOO_MANY_REQUESTS,
            CHAT_TOO_MANY,
        ));
    }
    let left = window.saturating_sub(now.saturating_sub(start)).max(1);
    state.caches.text.insert(
        key,
        format!("{start}|{}", count + 1),
        Duration::from_millis(left),
    );
    Ok(())
}

/// `res` with `Cache-Control: no-store`.
fn no_store(mut res: Response) -> Response {
    res.headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    res
}

/// `POST /ai/chat` -> 200 `ApiResponse { message: <Gemini's answer>, status: false }`.
async fn chat_coin_details(
    State(state): State<AppState>,
    headers: HeaderMap,
    JsonBody(body): JsonBody<PromptBody>,
) -> AppResult<Response> {
    let prompt = body.checked()?;
    count_question(&state, &client_of(&headers))?;
    let answer = chat::coin_answer(&state, &prompt).await?;
    Ok(no_store(ok(ApiResponse::new(answer, false))))
}

/// `POST /ai/chat/simple` -> 200, Gemini's raw JSON answer.
async fn simple_chat(
    State(state): State<AppState>,
    headers: HeaderMap,
    JsonBody(body): JsonBody<PromptBody>,
) -> AppResult<Response> {
    let prompt = body.checked()?;
    count_question(&state, &client_of(&headers))?;
    let raw = chat::simple_chat(&state, &prompt).await?;
    Ok(no_store(json_text(StatusCode::OK, raw)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    use axum::body::Body;
    use axum::http::Request;
    use serde_json::{json, Value};
    use tower::ServiceExt;

    use crate::config::Config;
    use crate::market::mock::MockMarket;

    fn state() -> AppState {
        AppState::with_market(Config::for_tests(), Arc::new(MockMarket::new()))
    }

    async fn call(
        state: AppState,
        req: Request<Body>,
    ) -> (StatusCode, axum::http::HeaderMap, Vec<u8>) {
        let res = crate::app(state).oneshot(req).await.unwrap();
        let status = res.status();
        let headers = res.headers().clone();
        let bytes = axum::body::to_bytes(res.into_body(), 1 << 20)
            .await
            .unwrap();
        (status, headers, bytes.to_vec())
    }

    fn get_req(uri: &str) -> Request<Body> {
        Request::builder().uri(uri).body(Body::empty()).unwrap()
    }

    fn post_json(uri: &str, body: &str) -> Request<Body> {
        Request::builder()
            .method("POST")
            .uri(uri)
            .header("content-type", "application/json")
            .body(Body::from(body.to_string()))
            .unwrap()
    }

    fn message(bytes: &[u8]) -> String {
        let v: Value = serde_json::from_slice(bytes).unwrap();
        v["message"].as_str().unwrap_or("").to_string()
    }

    #[tokio::test]
    async fn home_says_welcome() {
        let (status, _, body) = call(state(), get_req("/")).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body, b"welcome to trading platform".to_vec());
    }

    #[tokio::test]
    async fn the_coin_list_is_served_from_the_cache_with_202() {
        let state = state();
        let now = gecko::now_ms();
        let cached = r#"[{"id":"bitcoin","current_price":1.5}]"#;
        state.caches.text.insert(
            gecko::list_key(2),
            gecko::entry(now, now + 60_000, cached),
            gecko::KEEP_FOR,
        );
        let (status, headers, body) = call(state, get_req("/coins?page=2")).await;
        assert_eq!(status, StatusCode::ACCEPTED);
        assert_eq!(headers.get(CACHE_CONTROL).unwrap(), CDN_CACHE);
        assert_eq!(headers.get(CONTENT_TYPE).unwrap(), "application/json");
        assert_eq!(body, cached.as_bytes().to_vec());
    }

    #[tokio::test]
    async fn a_missing_page_reads_as_page_one() {
        let state = state();
        let now = gecko::now_ms();
        state.caches.text.insert(
            gecko::list_key(1),
            gecko::entry(now, now + 60_000, "[]"),
            gecko::KEEP_FOR,
        );
        let (status, _, body) = call(state, get_req("/coins")).await;
        assert_eq!(status, StatusCode::ACCEPTED);
        assert_eq!(body, b"[]".to_vec());
    }

    #[tokio::test]
    async fn bad_pages_are_refused() {
        for uri in ["/coins?page=0", "/coins?page=1001", "/coins?page=abc"] {
            let (status, _, body) = call(state(), get_req(uri)).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{uri}");
            assert!(!message(&body).is_empty(), "{uri}");
        }
    }

    #[tokio::test]
    async fn the_chart_needs_days_and_a_valid_id() {
        let (status, _, body) = call(state(), get_req("/coins/bitcoin/chart")).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(message(&body), "Required parameter 'days' is not present");

        let (status, _, _) = call(state(), get_req("/coins/bitcoin/chart?days=0")).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);

        let (status, _, body) = call(state(), get_req("/coins/a%20b/chart?days=7")).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(message(&body), "Invalid coin id");
    }

    #[tokio::test]
    async fn the_chart_is_served_from_the_cache() {
        let state = state();
        let now = gecko::now_ms();
        state.caches.text.insert(
            "coins:chart:bitcoin:7".to_string(),
            gecko::entry(now, now + 60_000, r#"{"prices":[[1,2]]}"#),
            gecko::KEEP_FOR,
        );
        let (status, _, body) = call(state, get_req("/coins/bitcoin/chart?days=7")).await;
        assert_eq!(status, StatusCode::ACCEPTED);
        let v: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(v, json!({ "prices": [[1, 2]] }));
    }

    #[tokio::test]
    async fn search_needs_q() {
        let (status, _, body) = call(state(), get_req("/coins/search")).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(message(&body), "Required parameter 'q' is not present");

        let long = "a".repeat(101);
        let (status, _, _) = call(state(), get_req(&format!("/coins/search?q={long}"))).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn search_is_cached_by_lowercase_keyword() {
        let state = state();
        let now = gecko::now_ms();
        state.caches.text.insert(
            "coins:search:btc".to_string(),
            gecko::entry(now, now + 60_000, r#"{"coins":[]}"#),
            gecko::KEEP_FOR,
        );
        let (status, headers, body) = call(state, get_req("/coins/search?q=%20BTC%20")).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(headers.get(CACHE_CONTROL).unwrap(), CDN_CACHE);
        assert_eq!(body, br#"{"coins":[]}"#.to_vec());
    }

    #[tokio::test]
    async fn top50_and_trending_are_served_from_the_cache() {
        let state = state();
        let now = gecko::now_ms();
        state.caches.text.insert(
            "coins:top50".to_string(),
            gecko::entry(now, now + 60_000, "[{\"id\":\"bitcoin\"}]"),
            gecko::KEEP_FOR,
        );
        state.caches.text.insert(
            "coins:trending".to_string(),
            gecko::entry(now, now + 60_000, "{\"coins\":[]}"),
            gecko::KEEP_FOR,
        );
        let (status, _, body) = call(state.clone(), get_req("/coins/top50")).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body, b"[{\"id\":\"bitcoin\"}]".to_vec());
        let (status, _, body) = call(state, get_req("/coins/trading")).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body, b"{\"coins\":[]}".to_vec());
    }

    #[tokio::test]
    async fn details_refuse_bad_ids() {
        let (status, _, body) = call(state(), get_req("/coins/details/a%2Fb")).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(message(&body), "Invalid coin id");
    }

    #[tokio::test]
    async fn details_are_served_from_the_cache() {
        let state = state();
        let now = gecko::now_ms();
        state.caches.text.insert(
            "coins:details:bitcoin".to_string(),
            gecko::entry(now, now + 60_000, r#"{"id":"bitcoin"}"#),
            gecko::KEEP_FOR,
        );
        let (status, _, body) = call(state, get_req("/coins/details/bitcoin")).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body, br#"{"id":"bitcoin"}"#.to_vec());
    }

    #[tokio::test]
    async fn chat_needs_a_prompt() {
        for body in [r#"{}"#, r#"{"prompt":"   "}"#, r#"{"prompt":null}"#] {
            let (status, _, res) = call(state(), post_json("/ai/chat", body)).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
            assert_eq!(message(&res), "Please type a question");
        }
        let (status, _, _) = call(state(), post_json("/ai/chat", "not json")).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn chat_without_a_gemini_key_is_503() {
        let (status, _, res) =
            call(state(), post_json("/ai/chat", r#"{"prompt":"btc price?"}"#)).await;
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(
            message(&res),
            "The chatbot is not configured on this server"
        );

        let (status, _, _) = call(
            state(),
            post_json("/ai/chat/simple", r#"{"prompt":"hello"}"#),
        )
        .await;
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    }

    #[tokio::test]
    async fn chat_questions_are_limited_per_client() {
        let state = state();
        let ask = |ip: &str| {
            Request::builder()
                .method("POST")
                .uri("/ai/chat")
                .header("content-type", "application/json")
                .header("x-forwarded-for", format!("{ip}, 10.0.0.1"))
                .body(Body::from(r#"{"prompt":"btc price?"}"#))
                .unwrap()
        };
        for _ in 0..CHAT_PER_WINDOW {
            // No Gemini key in tests: 503, but the question still counts.
            let (status, _, _) = call(state.clone(), ask("203.0.113.7")).await;
            assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
        }
        let (status, _, res) = call(state.clone(), ask("203.0.113.7")).await;
        assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(message(&res), CHAT_TOO_MANY);
        // Another client is not affected.
        let (status, _, _) = call(state, ask("203.0.113.8")).await;
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    }

    #[test]
    fn the_client_is_the_first_forwarded_hop() {
        let mut headers = HeaderMap::new();
        assert_eq!(client_of(&headers), "unknown");
        headers.insert("x-real-ip", HeaderValue::from_static("198.51.100.2"));
        assert_eq!(client_of(&headers), "198.51.100.2");
        headers.insert(
            "x-forwarded-for",
            HeaderValue::from_static(" 198.51.100.1 , 10.0.0.1"),
        );
        assert_eq!(client_of(&headers), "198.51.100.1");
    }

    #[test]
    fn prompts_are_trimmed_and_bounded() {
        let ok_prompt = PromptBody {
            prompt: Some("  hi  ".to_string()),
        };
        assert_eq!(ok_prompt.checked().unwrap(), "hi");
        let long = PromptBody {
            prompt: Some("x".repeat(MAX_PROMPT_CHARS + 1)),
        };
        assert_eq!(
            long.checked().unwrap_err().status_code(),
            StatusCode::BAD_REQUEST
        );
    }
}
