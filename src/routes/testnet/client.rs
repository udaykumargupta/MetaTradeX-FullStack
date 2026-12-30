//! Ports `exchange/BybitClient.java` and `exchange/BybitException.java`: the exchange's private V5 REST API,
//! signed with a user's API key.
//!
//! Signature: hex(HMAC-SHA256(secret, timestamp + apiKey + recvWindow + queryOrBody)), sent in the
//! `X-BAPI-*` headers, over the exact query string (GET) or JSON body (POST) that goes on the wire.
//!
//! * A reply with `retCode != 0` is a 400 `"Bybit testnet: <retMsg>"` (BybitException).
//! * No answer, an HTTP error status or a body that is not JSON is a 502 "The exchange testnet did not answer";
//!   an empty body a 502 "The exchange testnet sent an empty reply" (RestTemplate's behaviour). A JSON `null`
//!   body is a refusal like any reply without `retCode` (Jackson reads it as a NullNode, not Java null).
//! * Neither the secret nor the signature is ever logged or put into an error.

use hmac::{Hmac, Mac};
use reqwest::header::CONTENT_TYPE;
use serde::Serialize;
use serde_json::Value;
use sha2::Sha256;

use crate::error::{AppError, AppResult};

/// The receive window sent with every request (ms).
pub const RECV_WINDOW: &str = "5000";

const NO_ANSWER: &str = "The exchange testnet did not answer";
const EMPTY_REPLY: &str = "The exchange testnet sent an empty reply";

type HmacSha256 = Hmac<Sha256>;

/// A user's API key pair. `Debug` shows only the masked key, never the secret.
#[derive(Clone, PartialEq, Eq)]
pub struct Credentials {
    pub api_key: String,
    pub api_secret: String,
}

impl std::fmt::Debug for Credentials {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Credentials[apiKey={}]", super::mask(&self.api_key))
    }
}

/// "Now" in epoch milliseconds (replaceable in tests).
pub type Clock = fn() -> i64;

fn system_clock() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

/// The signed client for one base URL (`BYBIT_TESTNET_API_URL`).
#[derive(Clone)]
pub struct BybitClient {
    http: reqwest::Client,
    base_url: String,
    clock: Clock,
}

impl BybitClient {
    pub fn new(http: reqwest::Client, base_url: &str) -> BybitClient {
        BybitClient::with_clock(http, base_url, system_clock)
    }

    pub fn with_clock(http: reqwest::Client, base_url: &str, clock: Clock) -> BybitClient {
        BybitClient {
            http,
            base_url: base_url.trim_end_matches('/').to_string(),
            clock,
        }
    }

    /// GET `path?params`, signed over the exact query string sent. Parameters with an empty value are left out
    /// (of the query and the signature). Answers the reply's `result`.
    pub async fn get(
        &self,
        path: &str,
        params: &[(&str, String)],
        creds: &Credentials,
    ) -> AppResult<Value> {
        let query = build_query(params);
        let request = self.get_request(path, &query);
        let (_, reply) = self.send(request, &query, creds).await?;
        Ok(result_from(reply))
    }

    /// Like `get`, but answers the whole reply body as sent (for callers that need the JSON's key order).
    pub async fn get_raw(
        &self,
        path: &str,
        params: &[(&str, String)],
        creds: &Credentials,
    ) -> AppResult<String> {
        let query = build_query(params);
        let request = self.get_request(path, &query);
        let (body, _) = self.send(request, &query, creds).await?;
        Ok(body)
    }

    /// The GET request for `path?query` (`query` as `build_query` wrote it; empty for none).
    fn get_request(&self, path: &str, query: &str) -> reqwest::RequestBuilder {
        let url = if query.is_empty() {
            format!("{}{}", self.base_url, path)
        } else {
            format!("{}{}?{}", self.base_url, path, query)
        };
        self.http.get(url)
    }

    /// POST `path` with `body` as JSON, signed over the exact body sent. Answers the reply's `result`.
    pub async fn post<T: Serialize>(
        &self,
        path: &str,
        body: &T,
        creds: &Credentials,
    ) -> AppResult<Value> {
        let payload: String = serde_json::to_string(body)
            .map_err(|e| AppError::internal(format!("unserializable order: {e}")))?;
        let url = format!("{}{}", self.base_url, path);
        let request = self
            .http
            .post(url)
            .header(CONTENT_TYPE, "application/json")
            .body(payload.clone());
        let (_, reply) = self.send(request, &payload, creds).await?;
        Ok(result_from(reply))
    }

    /// Adds the signature headers, sends, and checks the reply; answers the raw body of a `retCode == 0` reply
    /// and its parsed JSON.
    async fn send(
        &self,
        request: reqwest::RequestBuilder,
        signed: &str,
        creds: &Credentials,
    ) -> AppResult<(String, Value)> {
        let ts: String = (self.clock)().to_string();
        let payload = format!("{}{}{}{}", ts, creds.api_key, RECV_WINDOW, signed);
        let signature = sign(&creds.api_secret, &payload)?;
        let response = request
            .header("X-BAPI-API-KEY", creds.api_key.as_str())
            .header("X-BAPI-TIMESTAMP", ts.as_str())
            .header("X-BAPI-RECV-WINDOW", RECV_WINDOW)
            .header("X-BAPI-SIGN", signature.as_str())
            .send()
            .await;
        let response = match response {
            Ok(r) => r,
            Err(e) => {
                tracing::warn!(error = %e.without_url(), "exchange testnet request failed");
                return Err(AppError::bad_gateway(NO_ANSWER));
            }
        };
        let status = response.status();
        if !status.is_success() {
            tracing::warn!(
                status = status.as_u16(),
                "exchange testnet answered an HTTP error"
            );
            return Err(AppError::bad_gateway(NO_ANSWER));
        }
        let body: String = match response.text().await {
            Ok(t) => t,
            Err(e) => {
                tracing::warn!(error = %e.without_url(), "exchange testnet reply could not be read");
                return Err(AppError::bad_gateway(NO_ANSWER));
            }
        };
        let reply: Value = check_reply(&body)?;
        Ok((body, reply))
    }
}

/// Checks a reply body: empty → 502 (empty reply), not JSON → 502, `retCode != 0` (or none, as for a JSON
/// `null`) → 400.
pub fn check_reply(body: &str) -> AppResult<Value> {
    if body.trim().is_empty() {
        return Err(AppError::bad_gateway(EMPTY_REPLY));
    }
    let reply: Value = match serde_json::from_str::<Value>(body) {
        Ok(v) => v,
        Err(_) => {
            tracing::warn!("exchange testnet sent a reply that is not JSON");
            return Err(AppError::bad_gateway(NO_ANSWER));
        }
    };
    let code: i64 = super::json::as_int(reply.get("retCode"), -1);
    if code != 0 {
        let msg = super::json::as_text_or(reply.get("retMsg"), "unknown error");
        return Err(bybit_refusal(code, &msg));
    }
    Ok(reply)
}

/// BybitException: the exchange refused (retCode != 0); a 400 with the exchange's reason.
pub fn bybit_refusal(ret_code: i64, ret_msg: &str) -> AppError {
    tracing::info!(ret_code, "exchange testnet refused a request");
    AppError::bad_request(format!("Bybit testnet: {ret_msg}"))
}

/// The `result` of a checked reply (`null` when it has none).
fn result_from(reply: Value) -> Value {
    match reply {
        Value::Object(mut map) => map.remove("result").unwrap_or(Value::Null),
        _ => Value::Null,
    }
}

/// hex(HMAC-SHA256(secret, payload)).
pub fn sign(secret: &str, payload: &str) -> AppResult<String> {
    let mut mac = <HmacSha256 as Mac>::new_from_slice(secret.as_bytes())
        .map_err(|_| AppError::internal("HmacSHA256 unavailable"))?;
    mac.update(payload.as_bytes());
    let bytes = mac.finalize().into_bytes();
    Ok(hex::encode(bytes))
}

/// `k=v&k=v` in the given order, form-encoded like Java's `URLEncoder`; empty values left out.
pub fn build_query(params: &[(&str, String)]) -> String {
    let mut parts: Vec<String> = Vec::new();
    for (k, v) in params {
        if !v.is_empty() {
            parts.push(format!("{}={}", form_encode(k), form_encode(v)));
        }
    }
    parts.join("&")
}

/// `java.net.URLEncoder.encode(s, UTF_8)`: letters, digits and `.-*_` stay, space is `+`, every other byte
/// `%XX` (upper-case hex).
pub fn form_encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        match b {
            b'a'..=b'z' | b'A'..=b'Z' | b'0'..=b'9' | b'.' | b'-' | b'*' | b'_' => {
                out.push(b as char)
            }
            b' ' => out.push('+'),
            other => out.push_str(&format!("%{:02X}", other)),
        }
    }
    out
}

/// A fake exchange for tests: records every request and answers a canned status + body.
#[cfg(test)]
pub(crate) mod fake {
    use std::collections::HashMap;
    use std::sync::{Arc, Mutex};

    use axum::extract::{Request, State};
    use axum::http::StatusCode;
    use axum::response::{IntoResponse, Response};
    use axum::Router;

    /// One request the fake received.
    #[derive(Clone, Debug)]
    pub struct Seen {
        pub method: String,
        /// Path and query, e.g. "/v5/account/wallet-balance?accountType=UNIFIED".
        pub target: String,
        /// Header names in lower case.
        pub headers: HashMap<String, String>,
        pub body: String,
    }

    #[derive(Clone)]
    pub struct Fake {
        pub seen: Arc<Mutex<Vec<Seen>>>,
        /// path (without query) -> (status, body); `default` when the path has no entry.
        pub replies: Arc<Mutex<HashMap<String, (u16, String)>>>,
        pub default: Arc<Mutex<(u16, String)>>,
    }

    impl Fake {
        pub fn new() -> Fake {
            Fake {
                seen: Arc::new(Mutex::new(Vec::new())),
                replies: Arc::new(Mutex::new(HashMap::new())),
                default: Arc::new(Mutex::new((
                    200,
                    r#"{"retCode":0,"retMsg":"OK","result":{}}"#.to_string(),
                ))),
            }
        }

        pub fn reply(&self, path: &str, status: u16, body: &str) {
            self.replies
                .lock()
                .unwrap()
                .insert(path.to_string(), (status, body.to_string()));
        }

        pub fn seen(&self) -> Vec<Seen> {
            self.seen.lock().unwrap().clone()
        }

        /// Starts the fake on 127.0.0.1 (a free port) and answers its base URL.
        pub async fn start(&self) -> String {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let addr = listener.local_addr().unwrap();
            let app: Router = Router::new().fallback(handle).with_state(self.clone());
            tokio::spawn(async move {
                let _ = axum::serve(listener, app).await;
            });
            format!("http://{addr}/")
        }
    }

    async fn handle(State(fake): State<Fake>, req: Request) -> Response {
        let (parts, body) = req.into_parts();
        let bytes = axum::body::to_bytes(body, 1 << 20)
            .await
            .unwrap_or_default();
        let mut headers: HashMap<String, String> = HashMap::new();
        for (name, value) in parts.headers.iter() {
            headers.insert(
                name.as_str().to_ascii_lowercase(),
                value.to_str().unwrap_or("").to_string(),
            );
        }
        let target = match parts.uri.path_and_query() {
            Some(pq) => pq.as_str().to_string(),
            None => parts.uri.path().to_string(),
        };
        fake.seen.lock().unwrap().push(Seen {
            method: parts.method.as_str().to_string(),
            target,
            headers,
            body: String::from_utf8_lossy(&bytes).to_string(),
        });
        let (status, text) = {
            let replies = fake.replies.lock().unwrap();
            match replies.get(parts.uri.path()) {
                Some(r) => r.clone(),
                None => fake.default.lock().unwrap().clone(),
            }
        };
        (
            StatusCode::from_u16(status).unwrap_or(StatusCode::OK),
            [(axum::http::header::CONTENT_TYPE, "application/json")],
            text,
        )
            .into_response()
    }
}

#[cfg(test)]
mod tests {
    use super::fake::Fake;
    use super::*;
    use axum::http::StatusCode;

    fn fixed_clock() -> i64 {
        1_700_000_000_000
    }

    fn key() -> Credentials {
        Credentials {
            api_key: "testkey".to_string(),
            api_secret: "testsecret".to_string(),
        }
    }

    async fn client(fake: &Fake) -> BybitClient {
        crate::install_crypto_provider();
        let base = fake.start().await; // ends with "/": trailing slashes are trimmed
        BybitClient::with_clock(test_http(), &base, fixed_clock)
    }

    /// A client with bounded waits, so a runner that drops packets fails the test instead of hanging it.
    fn test_http() -> reqwest::Client {
        reqwest::Client::builder()
            .connect_timeout(std::time::Duration::from_secs(3))
            .timeout(std::time::Duration::from_secs(5))
            .build()
            .unwrap()
    }

    // Expected signatures computed outside the code under test (the Java test's vectors):
    //   printf '%s' '<ts><key><recv><payload>' | openssl dgst -sha256 -hmac testsecret

    #[test]
    fn signs_like_the_exchange_documents() {
        assert_eq!(
            sign(
                "testsecret",
                "1700000000000testkey5000accountType=UNIFIED&coin=USDT"
            )
            .unwrap(),
            "3d0f63498fa25097a1d185b1ea2e9607a319ea6eb6f8518b96124c56c7e10c41"
        );
        assert_eq!(
            sign(
                "testsecret",
                r#"1700000000000testkey5000{"category":"linear","symbol":"BTCUSDT"}"#
            )
            .unwrap(),
            "f42da2d9c4b8c2d6d28353a1599894049533ee04291205fdda32dd85ed4de04b"
        );
    }

    #[test]
    fn queries_are_form_encoded_in_order_without_empty_values() {
        let q = build_query(&[
            ("accountType", "UNIFIED".to_string()),
            ("coin", "USDT".to_string()),
            ("empty", String::new()),
        ]);
        assert_eq!(q, "accountType=UNIFIED&coin=USDT");
        assert_eq!(form_encode("a b&c=d/é*._-~"), "a+b%26c%3Dd%2F%C3%A9*._-%7E");
        assert_eq!(build_query(&[]), "");
    }

    #[tokio::test]
    async fn get_signs_the_exact_query_string() {
        let fake = Fake::new();
        fake.reply(
            "/v5/account/wallet-balance",
            200,
            r#"{"retCode":0,"retMsg":"OK","result":{"list":[]}}"#,
        );
        let c = client(&fake).await;
        let params = [
            ("accountType", "UNIFIED".to_string()),
            ("coin", "USDT".to_string()),
            ("empty", String::new()),
        ];
        let result = c
            .get("/v5/account/wallet-balance", &params, &key())
            .await
            .unwrap();
        assert!(result.get("list").map(|l| l.is_array()).unwrap_or(false));

        let seen = fake.seen();
        assert_eq!(seen.len(), 1);
        let r = &seen[0];
        assert_eq!(r.method, "GET");
        assert_eq!(
            r.target,
            "/v5/account/wallet-balance?accountType=UNIFIED&coin=USDT"
        );
        assert_eq!(r.headers["x-bapi-api-key"], "testkey");
        assert_eq!(r.headers["x-bapi-timestamp"], "1700000000000");
        assert_eq!(r.headers["x-bapi-recv-window"], "5000");
        assert_eq!(
            r.headers["x-bapi-sign"],
            "3d0f63498fa25097a1d185b1ea2e9607a319ea6eb6f8518b96124c56c7e10c41"
        );
        assert!(!r.headers.values().any(|v| v.contains("testsecret")));
    }

    #[derive(Serialize)]
    struct Body {
        category: &'static str,
        symbol: &'static str,
    }

    #[tokio::test]
    async fn post_signs_the_exact_body() {
        let fake = Fake::new();
        fake.reply(
            "/v5/order/create",
            200,
            r#"{"retCode":0,"result":{"orderId":"abc"}}"#,
        );
        let c = client(&fake).await;
        let body = Body {
            category: "linear",
            symbol: "BTCUSDT",
        };
        let result = c.post("/v5/order/create", &body, &key()).await.unwrap();
        assert_eq!(result["orderId"], "abc");

        let seen = fake.seen();
        let r = &seen[0];
        assert_eq!(r.method, "POST");
        assert_eq!(r.target, "/v5/order/create");
        assert_eq!(r.body, r#"{"category":"linear","symbol":"BTCUSDT"}"#);
        assert!(r.headers["content-type"].starts_with("application/json"));
        assert_eq!(
            r.headers["x-bapi-sign"],
            "f42da2d9c4b8c2d6d28353a1599894049533ee04291205fdda32dd85ed4de04b"
        );
    }

    #[tokio::test]
    async fn refusals_and_outages_become_errors_without_the_secret() {
        let fake = Fake::new();
        fake.reply(
            "/v5/user/query-api",
            200,
            r#"{"retCode":10003,"retMsg":"API key is invalid."}"#,
        );
        let c = client(&fake).await;
        let refused = c.get("/v5/user/query-api", &[], &key()).await.unwrap_err();
        assert_eq!(refused.status_code(), StatusCode::BAD_REQUEST);
        assert_eq!(refused.message(), "Bybit testnet: API key is invalid.");

        fake.reply("/v5/user/query-api", 500, "oops");
        let down = c.get("/v5/user/query-api", &[], &key()).await.unwrap_err();
        assert_eq!(down.status_code(), StatusCode::BAD_GATEWAY);
        assert_eq!(down.message(), NO_ANSWER);

        fake.reply("/v5/user/query-api", 403, "<html>blocked</html>");
        let blocked = c.get("/v5/user/query-api", &[], &key()).await.unwrap_err();
        assert_eq!(blocked.status_code(), StatusCode::BAD_GATEWAY);

        fake.reply("/v5/user/query-api", 200, "");
        let empty = c.get("/v5/user/query-api", &[], &key()).await.unwrap_err();
        assert_eq!(empty.status_code(), StatusCode::BAD_GATEWAY);
        assert_eq!(empty.message(), EMPTY_REPLY);

        assert!(!format!("{:?}", key()).contains("testsecret"));
        assert!(!refused.message().contains("testsecret"));
    }

    #[tokio::test]
    async fn an_unreachable_exchange_is_a_502() {
        crate::install_crypto_provider();
        // Nothing listens on port 9 (discard) on the test machines.
        let c = BybitClient::with_clock(test_http(), "http://127.0.0.1:9", fixed_clock);
        let e = c.get("/v5/user/query-api", &[], &key()).await.unwrap_err();
        assert_eq!(e.status_code(), StatusCode::BAD_GATEWAY);
        assert_eq!(e.message(), NO_ANSWER);
    }

    #[test]
    fn reply_checks_follow_the_java_client() {
        assert!(check_reply(r#"{"retCode":0,"result":{}}"#).is_ok());
        assert_eq!(
            check_reply(r#"{"retCode":"10001","retMsg":"bad"}"#)
                .unwrap_err()
                .message(),
            "Bybit testnet: bad"
        );
        // no retCode at all counts as a refusal (-1), without a message as "unknown error"
        assert_eq!(
            check_reply(r#"{"result":{}}"#).unwrap_err().message(),
            "Bybit testnet: unknown error"
        );
        // Jackson reads a `null` body as a NullNode (no retCode), not as an empty reply
        let null_reply = check_reply("null").unwrap_err();
        assert_eq!(null_reply.status_code(), StatusCode::BAD_REQUEST);
        assert_eq!(null_reply.message(), "Bybit testnet: unknown error");
        assert_eq!(
            check_reply("not json").unwrap_err().status_code(),
            StatusCode::BAD_GATEWAY
        );
        assert_eq!(
            result_from(check_reply(r#"{"retCode":0}"#).unwrap()),
            Value::Null,
            "no result"
        );
    }
}
