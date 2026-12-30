//! End-to-end tests through the whole router (`metatradex_api::app`), with the mock market and the Postgres
//! database in `DATABASE_URL` (the `postgres:16` service in CI). Tests that need the database skip themselves,
//! with a note, when `DATABASE_URL` is unset.
//!
//! Covered: sign up -> sign in -> profile; demo trading (market buy, limit order -> open orders -> cancel,
//! TP/SL that fires on the next read, `/state`, reset); a paper buy and sell through the wallet; 401 without a
//! token. Every test makes its own user (a random `@example.com` address), so tests can run side by side on
//! one database.

use std::str::FromStr;
use std::sync::Arc;

use axum::body::Body;
use axum::http::{Method, Request, StatusCode};
use rust_decimal::Decimal;
use serde_json::{json, Value};
use tower::ServiceExt;

use metatradex_api::market::mock::MockMarket;
use metatradex_api::market::LINEAR;
use metatradex_api::models::Coin;
use metatradex_api::{app, vercel, AppState, Config};

/// The mock market's BTCUSDT quote (linear and spot): bid 59999.9, ask 60000.1, last 60000.
const BTC_ASK: &str = "60000.1";

fn db_configured() -> bool {
    if std::env::var("DATABASE_URL").is_err() {
        eprintln!("skipped: DATABASE_URL not set");
        return false;
    }
    true
}

/// A fresh state over the mock market. Keep the `Arc<MockMarket>` to move prices.
fn state() -> (AppState, Arc<MockMarket>) {
    let mock = Arc::new(MockMarket::new());
    let state = AppState::with_market(Config::for_tests(), mock.clone());
    (state, mock)
}

fn d(s: &str) -> Decimal {
    Decimal::from_str(s).unwrap_or_else(|_| panic!("not a decimal: {s}"))
}

/// Asserts a JSON value (a string like "2.7500" or a number) equals `want` as a number.
fn same(want: &str, got: &Value) {
    let text: String = match got {
        Value::String(s) => s.clone(),
        Value::Number(n) => n.to_string(),
        other => panic!("want {want}, got {other}"),
    };
    assert_eq!(d(want), d(&text), "want {want}, got {text}");
}

/// Calls the app once. Answers the status and the body as JSON (`Null` when empty or not JSON).
async fn call(
    state: &AppState,
    method: Method,
    uri: &str,
    token: Option<&str>,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let mut builder = Request::builder().method(method).uri(uri);
    if let Some(t) = token {
        builder = builder.header("Authorization", format!("Bearer {t}"));
    }
    let req: Request<Body> = match body {
        Some(b) => builder
            .header("Content-Type", "application/json")
            .body(Body::from(b.to_string()))
            .unwrap(),
        None => builder.body(Body::empty()).unwrap(),
    };
    let res = app(state.clone()).oneshot(req).await.unwrap();
    let status = res.status();
    let bytes = axum::body::to_bytes(res.into_body(), 4 << 20)
        .await
        .unwrap();
    let value: Value = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes).unwrap_or(Value::Null)
    };
    (status, value)
}

/// Signs a new user up through `POST /auth/signup` and answers (email, token).
async fn sign_up(state: &AppState, prefix: &str) -> (String, String) {
    let email = format!("{prefix}-{}@example.com", uuid::Uuid::new_v4().simple());
    let (status, body) = call(
        state,
        Method::POST,
        "/auth/signup",
        None,
        Some(json!({ "fullName": "Api Test", "email": email, "password": "pw-123456" })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    let token = body["jwt"].as_str().expect("a jwt").to_string();
    (email, token)
}

// ---------------------------------------------------------------------------------------------------------------
// Without a database
// ---------------------------------------------------------------------------------------------------------------

#[tokio::test]
async fn protected_routes_need_a_token() {
    let (state, _) = state();
    for uri in [
        "/api/users/profile",
        "/api/wallet",
        "/api/orders",
        "/api/exchange/demo/balance",
        "/api/exchange/demo/state?symbol=BTCUSDT",
        "/api/exchange/testnet",
    ] {
        let (status, body) = call(&state, Method::GET, uri, None, None).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{uri}: {body}");
        assert!(body["message"].is_string(), "{uri}: {body}");

        let (status, _) = call(&state, Method::GET, uri, Some("not.a.jwt"), None).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{uri} with a bad token");
    }

    // The cron endpoint wants CRON_SECRET, not a user token.
    let (status, _) = call(
        &state,
        Method::GET,
        "/api/exchange/demo/cron/match",
        Some("wrong"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn health_home_and_not_found() {
    let (state, _) = state();
    let (status, body) = call(&state, Method::GET, "/healthz", None, None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, json!({ "status": "ok" }));

    let (status, body) = call(&state, Method::GET, "/no/such/path", None, None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(body, json!({ "message": "Not Found" }));

    // HomeController answered plain text.
    let res = app(state.clone())
        .oneshot(Request::builder().uri("/").body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);
}

/// What the Vercel function does before routing: "/backend/healthz" reaches "/healthz".
#[tokio::test]
async fn the_vercel_prefix_is_stripped() {
    let (state, _) = state();
    let original: axum::http::Uri = "/backend/healthz".parse().unwrap();
    let uri = vercel::rewrite_uri(&original).expect("the prefix is stripped");
    let res = app(state)
        .oneshot(Request::builder().uri(uri).body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);
}

// ---------------------------------------------------------------------------------------------------------------
// With the database
// ---------------------------------------------------------------------------------------------------------------

#[tokio::test]
async fn sign_up_sign_in_and_profile() {
    if !db_configured() {
        return;
    }
    let (state, _) = state();
    let (email, signup_token) = sign_up(&state, "api-auth").await;

    // The same address again is refused (Java answered 500 with this message).
    let (status, body) = call(
        &state,
        Method::POST,
        "/auth/signup",
        None,
        Some(json!({ "fullName": "Again", "email": email, "password": "other-pw" })),
    )
    .await;
    assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR, "{body}");

    // A wrong password is refused; the right one signs in.
    let (status, _) = call(
        &state,
        Method::POST,
        "/auth/signin",
        None,
        Some(json!({ "email": email, "password": "wrong-pw" })),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (status, body) = call(
        &state,
        Method::POST,
        "/auth/signin",
        None,
        Some(json!({ "email": email, "password": "pw-123456" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["status"], json!(true));
    assert_eq!(body["twoFactorAuthEnabled"], json!(false));
    let token = body["jwt"].as_str().expect("a jwt").to_string();

    for t in [signup_token.as_str(), token.as_str()] {
        let (status, profile) =
            call(&state, Method::GET, "/api/users/profile", Some(t), None).await;
        assert_eq!(status, StatusCode::OK, "{profile}");
        assert_eq!(profile["email"], json!(email));
        assert_eq!(profile["fullName"], json!("Api Test"));
        assert_eq!(profile["role"], json!("ROLE_CUSTOMER"));
        assert_eq!(profile["twoFactorAuth"]["enabled"], json!(false));
        assert!(profile["id"].is_i64());
        assert!(profile.get("password").is_none(), "{profile}");
    }
}

#[tokio::test]
async fn demo_trading_flow() {
    if !db_configured() {
        return;
    }
    let (state, mock) = state();
    let (_, token) = sign_up(&state, "api-demo").await;
    let t = Some(token.as_str());

    // A new account starts with 10,000 USDT.
    let (status, balance) = call(&state, Method::GET, "/api/exchange/demo/balance", t, None).await;
    assert_eq!(status, StatusCode::OK, "{balance}");
    same("10000", &balance["totalWalletBalance"]);

    // A market buy fills at once at the best ask.
    let (status, order) = call(
        &state,
        Method::POST,
        "/api/exchange/demo/orders",
        t,
        Some(json!({
            "category": "linear", "symbol": "BTCUSDT", "side": "Buy", "qty": "0.01",
            "leverage": 10, "orderType": "Market"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{order}");
    assert_eq!(order["orderStatus"], json!("Filled"));
    same(BTC_ASK, &order["avgPrice"]);

    // A limit buy below the price rests, shows in open orders, and cancels.
    let (status, resting) = call(
        &state,
        Method::POST,
        "/api/exchange/demo/orders",
        t,
        Some(json!({
            "category": "linear", "symbol": "BTCUSDT", "side": "Buy", "qty": "0.01",
            "orderType": "Limit", "price": "59000"
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{resting}");
    assert_eq!(resting["orderStatus"], json!("New"));
    let order_id = resting["orderId"]
        .as_str()
        .expect("an order id")
        .to_string();

    let open_uri = "/api/exchange/demo/open-orders?category=linear&symbol=BTCUSDT";
    let (status, open) = call(&state, Method::GET, open_uri, t, None).await;
    assert_eq!(status, StatusCode::OK, "{open}");
    let open = open.as_array().expect("a list").clone();
    assert_eq!(open.len(), 1);
    assert_eq!(open[0]["orderId"], json!(order_id));

    let cancel_uri = format!("/api/exchange/demo/orders/{order_id}/cancel");
    let (status, cancelled) = call(&state, Method::POST, &cancel_uri, t, None).await;
    assert_eq!(status, StatusCode::OK, "{cancelled}");
    assert_eq!(cancelled["orderStatus"], json!("Cancelled"));
    let (_, open) = call(&state, Method::GET, open_uri, t, None).await;
    assert_eq!(open.as_array().map(|a| a.len()), Some(0));

    // Unknown orders are 404.
    let (status, _) = call(
        &state,
        Method::POST,
        "/api/exchange/demo/orders/demo-nope/cancel",
        t,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // TP/SL on the open long.
    let (status, position) = call(
        &state,
        Method::POST,
        "/api/exchange/demo/positions/tpsl",
        t,
        Some(json!({ "symbol": "BTCUSDT", "takeProfit": "65000", "stopLoss": "58000" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{position}");
    same("65000", &position["takeProfit"]);
    same("58000", &position["stopLoss"]);

    // /state in one read.
    let state_uri = "/api/exchange/demo/state?category=linear&symbol=BTCUSDT";
    let (status, view) = call(&state, Method::GET, state_uri, t, None).await;
    assert_eq!(status, StatusCode::OK, "{view}");
    assert!(view["balance"]["totalWalletBalance"].is_string(), "{view}");
    assert_eq!(view["positions"].as_array().map(|a| a.len()), Some(1));
    same("0.01", &view["positions"][0]["size"]);
    assert!(view["openOrders"].is_array());
    assert!(view["orders"].is_array());

    // The price crosses the take profit: the next read closes the position.
    mock.set_quote(LINEAR, "BTCUSDT", d("66000"), d("66000.1"), d("66000"));
    let (status, view) = call(&state, Method::GET, state_uri, t, None).await;
    assert_eq!(status, StatusCode::OK, "{view}");
    assert_eq!(
        view["positions"].as_array().map(|a| a.len()),
        Some(0),
        "{view}"
    );
    let fired = view["orders"]
        .as_array()
        .expect("a list")
        .iter()
        .any(|o| o["stopOrderType"] == json!("TakeProfit"));
    assert!(fired, "no TakeProfit order in {view}");

    // Bad input is a 400 with a message.
    let (status, body) = call(
        &state,
        Method::POST,
        "/api/exchange/demo/orders",
        t,
        Some(json!({ "category": "linear", "reduceOnly": "yes" })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(body["message"].is_string(), "{body}");

    // Reset: back to 10,000 USDT and no history.
    let (status, after) = call(&state, Method::POST, "/api/exchange/demo/reset", t, None).await;
    assert_eq!(status, StatusCode::OK, "{after}");
    same("10000", &after["totalWalletBalance"]);
    let (_, history) = call(
        &state,
        Method::GET,
        "/api/exchange/demo/orders?category=linear",
        t,
        None,
    )
    .await;
    assert_eq!(history.as_array().map(|a| a.len()), Some(0), "{history}");
}

#[tokio::test]
async fn wallet_and_paper_orders() {
    if !db_configured() {
        return;
    }
    let (state, _) = state();
    let (email, token) = sign_up(&state, "api-money").await;
    let t = Some(token.as_str());
    let pool = state.db.pool().await.expect("database").clone();

    // The coin row the paper orders refer to (the coins module writes it from CoinGecko in production).
    if Coin::find_by_id(&pool, "bitcoin")
        .await
        .expect("coin read")
        .is_none()
    {
        let coin = Coin {
            id: "bitcoin".to_string(),
            symbol: Some("btc".to_string()),
            name: Some("Bitcoin".to_string()),
            current_price: 50000.0,
            ..Coin::default()
        };
        Coin::upsert(&pool, &coin).await.expect("coin upsert");
    }

    // A new wallet starts empty (202, like Spring).
    let (status, wallet) = call(&state, Method::GET, "/api/wallet", t, None).await;
    assert_eq!(status, StatusCode::ACCEPTED, "{wallet}");
    same("0", &wallet["balance"]);

    // Deposits need a payment provider, so put money in directly.
    let user_id: i64 = sqlx::query_scalar::<_, i64>("SELECT id FROM \"user\" WHERE email = $1")
        .bind(&email)
        .fetch_one(&pool)
        .await
        .expect("the user row");
    sqlx::query("UPDATE wallet SET balance = $1 WHERE user_id = $2")
        .bind(d("1000.00"))
        .bind(user_id)
        .execute(&pool)
        .await
        .expect("balance update");

    // Buy at the live ask: 60000.1 * 0.001 = 60.0001, rounded up to 60.01.
    let buy = json!({ "coinId": "bitcoin", "quantity": 0.001, "orderType": "BUY" });
    let (status, order) = call(&state, Method::POST, "/api/orders/pay", t, Some(buy)).await;
    assert_eq!(status, StatusCode::OK, "{order}");
    assert_eq!(order["orderType"], json!("BUY"));
    same("60.01", &order["price"]);
    let (_, wallet) = call(&state, Method::GET, "/api/wallet", t, None).await;
    same("939.99", &wallet["balance"]);

    let (status, assets) = call(&state, Method::GET, "/api/asset", t, None).await;
    assert_eq!(status, StatusCode::OK, "{assets}");
    assert_eq!(assets.as_array().map(|a| a.len()), Some(1), "{assets}");

    // Sell it at the live bid: 59999.9 * 0.001 = 59.9999, rounded down to 59.99.
    let sell = json!({ "coinId": "bitcoin", "quantity": 0.001, "orderType": "SELL" });
    let (status, order) = call(&state, Method::POST, "/api/orders/pay", t, Some(sell)).await;
    assert_eq!(status, StatusCode::OK, "{order}");
    same("59.99", &order["price"]);
    let (_, wallet) = call(&state, Method::GET, "/api/wallet", t, None).await;
    same("999.98", &wallet["balance"]);

    let (status, orders) = call(&state, Method::GET, "/api/orders", t, None).await;
    assert_eq!(status, StatusCode::OK, "{orders}");
    assert_eq!(orders.as_array().map(|a| a.len()), Some(2), "{orders}");

    let (status, txs) = call(&state, Method::GET, "/api/transactions", t, None).await;
    assert_eq!(status, StatusCode::ACCEPTED, "{txs}");
    assert!(txs.is_array(), "{txs}");
}
