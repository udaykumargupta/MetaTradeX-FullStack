//! Module: money. Ports the paper-money side of the Java backend:
//!
//! * `WalletController`, `WalletServiceImpl`, `TransactionController`, `TransactionServiceImpl` → `wallet.rs`
//!   (the deposit endpoint lives in `payment.rs`)
//! * `OrderController`, `OrderServiceImpl`, `MarketPriceServiceImpl` (via `MarketData::fill_price`) → `orders.rs`
//! * `AssetController`, `AssetServiceImpl` → `assets.rs`
//! * `WatchlistController`, `WatchlistServiceImpl` → `watchlist.rs`
//! * `WithdrawalController`, `WithdrawalServiceImpl` (+ admin review) → `withdrawal.rs`
//! * `PaymentController`, `PaymentServiceImpl` (Razorpay + Stripe REST), `PaymentDetailsController`,
//!   `PaymentDetailsServiceImpl` → `payment.rs`
//! * the entities `Wallet`, `WalletTransaction`, `Order`, `OrderItem`, `Asset`, `WatchList`, `Withdrawal`,
//!   `PaymentOrder`, `PaymentDetails` and the enums in `com.Uday.domain` → `common.rs` and the files above
//!
//! Paths, methods, JSON and status codes are the Java ones (e.g. 202 for the wallet endpoints, 201 for payment
//! details and payment links). Every handler is under `/api/` and needs a signed-in user.
//!
//! Money safety: every balance change runs in one database transaction that locks the rows it changes first
//! (`SELECT ... FOR UPDATE`, the wallet before anything else), so concurrent requests can't spend the same money
//! twice. The checks of the Java code are kept (amounts above zero, no transfer to your own wallet, nothing above
//! the balance, admins only for withdrawal review, a withdrawal reviewed once, a decline refunded once), and a few
//! holes are closed; each file's header lists what differs from Java and why.

mod assets;
mod common;
mod orders;
mod payment;
mod wallet;
mod watchlist;
mod withdrawal;

use axum::routing::{get, patch, post, put};
use axum::Router;

use crate::state::AppState;

/// This module's routes.
pub fn router() -> Router<AppState> {
    Router::new()
        // Wallet and transactions
        .route("/api/wallet", get(wallet::get_wallet))
        .route("/api/wallet/{walletId}/transfer", put(wallet::transfer))
        .route("/api/wallet/order/{orderId}/pay", put(wallet::pay_order))
        .route("/api/wallet/deposit", put(payment::deposit))
        .route("/api/transactions", get(wallet::transactions))
        // Paper orders
        .route("/api/orders", get(orders::list_orders))
        .route("/api/orders/pay", post(orders::place_order))
        .route("/api/orders/{orderId}", get(orders::get_order))
        // Holdings
        .route("/api/asset", get(assets::list_assets))
        .route("/api/asset/{assetId}", get(assets::get_asset))
        .route(
            "/api/asset/coin/{coinId}/user",
            get(assets::get_asset_for_coin),
        )
        // Watchlist
        .route("/api/watchlist/user", get(watchlist::user_watchlist))
        .route(
            "/api/watchlist/{watchlistId}",
            get(watchlist::watchlist_by_id),
        )
        .route(
            "/api/watchlist/add/coin/{coinId}",
            patch(watchlist::toggle_coin),
        )
        // Withdrawals
        .route("/api/withdrawal", get(withdrawal::withdrawal_history))
        .route(
            "/api/withdrawal/{amount}",
            post(withdrawal::request_withdrawal),
        )
        .route("/api/admin/withdrawal", get(withdrawal::all_withdrawals))
        .route(
            "/api/admin/withdrawal/{id}/proceed/{accept}",
            post(withdrawal::proceed_withdrawal),
        )
        // Payments
        .route(
            "/api/payment-details",
            get(payment::get_payment_details).post(payment::add_payment_details),
        )
        .route(
            "/api/payment/{paymentMethod}/amount/{amount}",
            post(payment::create_payment),
        )
}

#[cfg(test)]
mod tests {
    //! End-to-end checks through the router against Postgres (skipped without `DATABASE_URL`) with the mock
    //! market (BTCUSDT bid 59999.9 / ask 60000.1).

    use std::str::FromStr;
    use std::sync::Arc;

    use axum::body::Body;
    use axum::http::{Method, Request, StatusCode};
    use rust_decimal::Decimal;
    use serde_json::{json, Value};
    use tower::ServiceExt;

    use crate::auth::{hash_password, issue_token};
    use crate::config::Config;
    use crate::market::mock::MockMarket;
    use crate::models::{Coin, User, UserRole};
    use crate::state::AppState;

    fn db_configured() -> bool {
        if std::env::var("DATABASE_URL").is_err() {
            eprintln!("skipped: DATABASE_URL not set");
            return false;
        }
        true
    }

    fn state() -> AppState {
        AppState::with_market(Config::for_tests(), Arc::new(MockMarket::new()))
    }

    /// A new user and a token for them.
    async fn sign_up(state: &AppState, role: UserRole) -> (User, String) {
        let pool = state.db.pool().await.expect("database");
        let email = format!("money-{}@example.com", uuid::Uuid::new_v4());
        let user = User::insert(
            pool,
            Some("Money Test"),
            &email,
            &hash_password("pw-123456").unwrap(),
            role,
        )
        .await
        .unwrap();
        let token = issue_token(&state.cfg, &email, "").unwrap();
        (user, token)
    }

    async fn call(
        state: &AppState,
        method: Method,
        uri: &str,
        token: Option<&str>,
        body: Option<Value>,
    ) -> (StatusCode, Value) {
        let mut req = Request::builder().method(method).uri(uri);
        if let Some(t) = token {
            req = req.header("Authorization", format!("Bearer {t}"));
        }
        let req = match body {
            Some(b) => req
                .header("Content-Type", "application/json")
                .body(Body::from(b.to_string()))
                .unwrap(),
            None => req.body(Body::empty()).unwrap(),
        };
        let res = crate::app(state.clone()).oneshot(req).await.unwrap();
        let status = res.status();
        let bytes = axum::body::to_bytes(res.into_body(), 1 << 20)
            .await
            .unwrap();
        let value: Value = if bytes.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&bytes).unwrap_or(Value::Null)
        };
        (status, value)
    }

    async fn set_balance(state: &AppState, user_id: i64, balance: &str) {
        let pool = state.db.pool().await.unwrap();
        let balance: Decimal = Decimal::from_str(balance).unwrap();
        sqlx::query(
            "INSERT INTO wallet (id, balance, user_id) VALUES (nextval('wallet_seq'), $1, $2) \
             ON CONFLICT (user_id) DO UPDATE SET balance = EXCLUDED.balance",
        )
        .bind(balance)
        .bind(user_id)
        .execute(pool)
        .await
        .unwrap();
    }

    async fn ensure_btc(state: &AppState) {
        let pool = state.db.pool().await.unwrap();
        if Coin::find_by_id(pool, "bitcoin").await.unwrap().is_none() {
            let coin = Coin {
                id: "bitcoin".to_string(),
                symbol: Some("btc".to_string()),
                name: Some("Bitcoin".to_string()),
                current_price: 50000.0,
                ..Coin::default()
            };
            Coin::upsert(pool, &coin).await.unwrap();
        }
    }

    #[tokio::test]
    async fn money_routes_need_a_token() {
        let state = state();
        let (status, _) = call(&state, Method::GET, "/api/wallet", None, None).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn wallet_orders_and_withdrawals() {
        if !db_configured() {
            return;
        }
        let state = state();
        ensure_btc(&state).await;
        let (user, token) = sign_up(&state, UserRole::Customer).await;
        let t = Some(token.as_str());

        // A new wallet starts at zero (202 like Java).
        let (status, wallet) = call(&state, Method::GET, "/api/wallet", t, None).await;
        assert_eq!(status, StatusCode::ACCEPTED);
        assert_eq!(wallet["balance"], json!(0));
        assert_eq!(wallet["user"]["id"], json!(user.id));
        assert!(wallet["user"].get("password").is_none());

        // No money: the buy is refused and nothing is stored.
        let buy = json!({ "coinId": "bitcoin", "quantity": 0.001, "orderType": "BUY" });
        let (status, _) = call(
            &state,
            Method::POST,
            "/api/orders/pay",
            t,
            Some(buy.clone()),
        )
        .await;
        assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR);

        // Buy at the live ask: 60000.1 * 0.001 = 60.0001, rounded up to 60.01.
        set_balance(&state, user.id, "1000.00").await;
        let (status, order) = call(&state, Method::POST, "/api/orders/pay", t, Some(buy)).await;
        assert_eq!(status, StatusCode::OK, "{order}");
        assert_eq!(order["orderType"], "BUY");
        assert_eq!(order["status"], "SUCCESS");
        assert_eq!(order["price"], json!(60.01));
        assert_eq!(order["orderItem"]["buyPrice"], json!(60000.1));
        assert_eq!(order["orderItem"]["coin"]["id"], "bitcoin");
        let (_, wallet) = call(&state, Method::GET, "/api/wallet", t, None).await;
        assert_eq!(wallet["balance"], json!(939.99));

        // The holding exists; selling more than held is refused.
        let (status, asset) =
            call(&state, Method::GET, "/api/asset/coin/bitcoin/user", t, None).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(asset["quantity"], json!(0.001));
        let too_much = json!({ "coinId": "bitcoin", "quantity": 1.0, "orderType": "SELL" });
        let (status, _) = call(&state, Method::POST, "/api/orders/pay", t, Some(too_much)).await;
        assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR);

        // Sell it all at the live bid: 59999.9 * 0.001 = 59.9999, rounded down to 59.99; the holding goes.
        let sell = json!({ "coinId": "bitcoin", "quantity": 0.001, "orderType": "SELL" });
        let (status, order) = call(&state, Method::POST, "/api/orders/pay", t, Some(sell)).await;
        assert_eq!(status, StatusCode::OK, "{order}");
        assert_eq!(order["price"], json!(59.99));
        assert_eq!(order["orderItem"]["sellPrice"], json!(59999.9));
        let (_, wallet) = call(&state, Method::GET, "/api/wallet", t, None).await;
        assert_eq!(wallet["balance"], json!(999.98));
        let (status, none) =
            call(&state, Method::GET, "/api/asset/coin/bitcoin/user", t, None).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(none, Value::Null);

        let (status, orders) = call(&state, Method::GET, "/api/orders", t, None).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(orders.as_array().map(|a| a.len()), Some(2));

        // Withdrawals: refused at zero and above the balance; a good one takes the money at once.
        let (status, _) = call(&state, Method::POST, "/api/withdrawal/0", t, None).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        let (status, _) = call(&state, Method::POST, "/api/withdrawal/5000", t, None).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        let (status, w) = call(&state, Method::POST, "/api/withdrawal/100", t, None).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(w["status"], "PENDING");
        assert_eq!(w["amount"], json!(100));
        let (_, wallet) = call(&state, Method::GET, "/api/wallet", t, None).await;
        assert_eq!(wallet["balance"], json!(899.98));

        // Only admins review; a decline refunds once.
        let id = w["id"].as_i64().unwrap();
        let path = format!("/api/admin/withdrawal/{id}/proceed/false");
        let (status, _) = call(&state, Method::POST, &path, t, None).await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        let (_, admin_token) = sign_up(&state, UserRole::Admin).await;
        let a = Some(admin_token.as_str());
        let (status, reviewed) = call(&state, Method::POST, &path, a, None).await;
        assert_eq!(status, StatusCode::OK, "{reviewed}");
        assert_eq!(reviewed["status"], "DECLINE");
        assert_eq!(reviewed["user"]["id"], json!(user.id));
        let (status, _) = call(&state, Method::POST, &path, a, None).await;
        assert_eq!(status, StatusCode::CONFLICT);
        let (_, wallet) = call(&state, Method::GET, "/api/wallet", t, None).await;
        assert_eq!(wallet["balance"], json!(999.98));

        // Transactions: the withdrawal and its refund.
        let (status, txs) = call(&state, Method::GET, "/api/transactions", t, None).await;
        assert_eq!(status, StatusCode::ACCEPTED);
        let kinds: Vec<&str> = txs
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|t| t["type"].as_str())
            .collect();
        assert_eq!(kinds, vec!["WITHDRAWAL", "ADD_MONEY"]);
    }

    #[tokio::test]
    async fn transfers() {
        if !db_configured() {
            return;
        }
        let state = state();
        let (alice, alice_token) = sign_up(&state, UserRole::Customer).await;
        let (bob, bob_token) = sign_up(&state, UserRole::Customer).await;
        set_balance(&state, alice.id, "50.00").await;
        let t = Some(alice_token.as_str());
        let (_, bob_wallet) = call(
            &state,
            Method::GET,
            "/api/wallet",
            Some(bob_token.as_str()),
            None,
        )
        .await;
        let bob_wallet_id = bob_wallet["id"].as_i64().unwrap();
        let (_, own) = call(&state, Method::GET, "/api/wallet", t, None).await;
        let own_id = own["id"].as_i64().unwrap();

        let to_bob = format!("/api/wallet/{bob_wallet_id}/transfer");
        let (status, _) = call(
            &state,
            Method::PUT,
            &to_bob,
            t,
            Some(json!({ "amount": 0 })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        let to_self = format!("/api/wallet/{own_id}/transfer");
        let (status, _) = call(
            &state,
            Method::PUT,
            &to_self,
            t,
            Some(json!({ "amount": 5 })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        let (status, _) = call(
            &state,
            Method::PUT,
            &to_bob,
            t,
            Some(json!({ "amount": 51 })),
        )
        .await;
        assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR);

        let body = json!({ "amount": 20, "purpose": "lunch" });
        let (status, sender) = call(&state, Method::PUT, &to_bob, t, Some(body)).await;
        assert_eq!(status, StatusCode::ACCEPTED);
        assert_eq!(sender["balance"], json!(30));
        let (_, bob_wallet) = call(
            &state,
            Method::GET,
            "/api/wallet",
            Some(bob_token.as_str()),
            None,
        )
        .await;
        assert_eq!(bob_wallet["balance"], json!(20));
        assert_eq!(bob_wallet["user"]["id"], json!(bob.id));

        let (_, txs) = call(&state, Method::GET, "/api/transactions", t, None).await;
        assert_eq!(txs[0]["type"], "WALLET_TRANSFER");
        assert_eq!(txs[0]["description"], "lunch");
        assert_eq!(txs[0]["referenceId"], json!(bob_wallet_id));
    }

    #[tokio::test]
    async fn watchlist_and_payment_details() {
        if !db_configured() {
            return;
        }
        let state = state();
        ensure_btc(&state).await;
        let (_, token) = sign_up(&state, UserRole::Customer).await;
        let t = Some(token.as_str());

        let (status, list) = call(&state, Method::GET, "/api/watchlist/user", t, None).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(list["coins"], json!([]));
        let (status, coin) = call(
            &state,
            Method::PATCH,
            "/api/watchlist/add/coin/bitcoin",
            t,
            Some(json!({})),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(coin["id"], "bitcoin");
        let (_, list) = call(&state, Method::GET, "/api/watchlist/user", t, None).await;
        assert_eq!(list["coins"][0]["id"], "bitcoin");
        call(
            &state,
            Method::PATCH,
            "/api/watchlist/add/coin/bitcoin",
            t,
            Some(json!({})),
        )
        .await;
        let (_, list) = call(&state, Method::GET, "/api/watchlist/user", t, None).await;
        assert_eq!(list["coins"], json!([]));

        let (status, none) = call(&state, Method::GET, "/api/payment-details", t, None).await;
        assert_eq!(status, StatusCode::CREATED);
        assert_eq!(none, Value::Null);
        let details = json!({ "accountNumber": "1234", "accountHolderName": "A", "ifsc": "X0001", "bankName": "B" });
        let (status, saved) = call(
            &state,
            Method::POST,
            "/api/payment-details",
            t,
            Some(details),
        )
        .await;
        assert_eq!(status, StatusCode::CREATED);
        assert_eq!(saved["accountNumber"], "1234");
        assert!(saved.get("user").is_none());
        let again = json!({ "accountNumber": "5678", "accountHolderName": "A", "ifsc": "X0001", "bankName": "B" });
        let (_, updated) = call(&state, Method::POST, "/api/payment-details", t, Some(again)).await;
        assert_eq!(updated["id"], saved["id"]);
        assert_eq!(updated["accountNumber"], "5678");

        // Payment links need the provider keys (not set in tests): 503, and bad amounts 400.
        let (status, _) = call(
            &state,
            Method::POST,
            "/api/payment/RAZORPAY/amount/0",
            t,
            None,
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        let (status, _) = call(
            &state,
            Method::POST,
            "/api/payment/STRIPE/amount/10",
            t,
            None,
        )
        .await;
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    }
}
