//! MetaTradeX backend in Rust: the same HTTP API as the Spring Boot backend (`Backend/`), served by the local
//! server (`src/bin/server.rs`) and by the Vercel function (`api/main.rs`).
//!
//! The shared API the route modules use is described in `docs/rust-backend.md`.

pub mod auth;
pub mod cache;
pub mod config;
pub mod db;
pub mod error;
pub mod extract;
pub mod format;
pub mod mail;
pub mod market;
pub mod models;
pub mod routes;
pub mod state;

use axum::routing::get;
use axum::Router;
use serde_json::json;
use tower_http::trace::TraceLayer;

pub use crate::config::Config;
pub use crate::error::{AppError, AppResult};
pub use crate::state::AppState;

/// The whole application: every module's routes, `GET /healthz`, a JSON 404 fallback and request tracing.
pub fn app(state: AppState) -> Router {
    Router::new()
        .route("/healthz", get(health))
        .merge(routes::router())
        .fallback(not_found)
        .layer(TraceLayer::new_for_http())
        .with_state(state)
}

/// Liveness: answers without touching the database or the exchange.
async fn health() -> axum::Json<serde_json::Value> {
    axum::Json(json!({ "status": "ok" }))
}

async fn not_found() -> AppError {
    AppError::not_found("Not Found")
}

/// Logging to stdout. `RUST_LOG` overrides the default filter (info; sqlx at warn). Call once per process.
pub fn init_tracing(ansi: bool) {
    let filter = tracing_subscriber::EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info,sqlx=warn,tower_http=info"));
    let _ = tracing_subscriber::fmt()
        .with_env_filter(filter)
        .with_ansi(ansi)
        .with_target(false)
        .try_init();
}

/// Makes ring rustls's process-wide crypto provider (every TLS client here uses rustls with ring). Call once at
/// start-up, before any TLS connection; calling it again is harmless.
#[allow(deprecated)] // ring has no post-quantum key exchange; aws-lc-rs would need a C toolchain on Vercel.
pub fn install_crypto_provider() {
    let _ = rustls::crypto::ring::default_provider().install_default();
}

/// Paths as the Vercel function sees them.
pub mod vercel {
    /// The prefix the frontend uses for the API on Vercel (`VITE_API_URL=/backend`).
    pub const PREFIX: &str = "/backend";
    /// The function's own path (`api/main.rs`), in case a request arrives under it.
    pub const FUNCTION_PATH: &str = "/api/main";

    /// The app path for a request path: "/backend/api/coins" -> "/api/coins", "/backend" -> "/". Paths without
    /// the prefix are returned unchanged. `None` when nothing changes.
    pub fn strip_prefix(path: &str) -> Option<String> {
        for prefix in [PREFIX, FUNCTION_PATH] {
            if path == prefix {
                return Some("/".to_string());
            }
            if let Some(rest) = path.strip_prefix(prefix) {
                if rest.starts_with('/') {
                    return Some(rest.to_string());
                }
            }
        }
        None
    }

    /// The request URI with the prefix removed from its path (query kept). `None` when nothing changes.
    pub fn rewrite_uri(uri: &axum::http::Uri) -> Option<axum::http::Uri> {
        let path = strip_prefix(uri.path())?;
        let path_and_query = match uri.query() {
            Some(q) => format!("{path}?{q}"),
            None => path,
        };
        let mut parts = uri.clone().into_parts();
        parts.path_and_query = Some(path_and_query.parse().ok()?);
        axum::http::Uri::from_parts(parts).ok()
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn strips_the_backend_prefix() {
            assert_eq!(
                strip_prefix("/backend/api/coins"),
                Some("/api/coins".to_string())
            );
            assert_eq!(strip_prefix("/backend"), Some("/".to_string()));
            assert_eq!(strip_prefix("/backend/"), Some("/".to_string()));
            assert_eq!(
                strip_prefix("/api/main/auth/signin"),
                Some("/auth/signin".to_string())
            );
            assert_eq!(strip_prefix("/backendx/api"), None);
            assert_eq!(strip_prefix("/api/coins"), None);
        }

        #[test]
        fn keeps_the_query() {
            let uri: axum::http::Uri = "/backend/coins?page=2".parse().unwrap();
            let out = rewrite_uri(&uri).unwrap();
            assert_eq!(out.path(), "/coins");
            assert_eq!(out.query(), Some("page=2"));
            let full: axum::http::Uri = "https://example.vercel.app/backend/api/users/profile"
                .parse()
                .unwrap();
            assert_eq!(rewrite_uri(&full).unwrap().path(), "/api/users/profile");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use axum::http::{Request, StatusCode};
    use tower::ServiceExt;

    #[tokio::test]
    async fn health_and_not_found() {
        let state = AppState::with_market(
            Config::for_tests(),
            std::sync::Arc::new(market::mock::MockMarket::new()),
        );
        let app = app(state);
        let res = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/healthz")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        let res = app
            .oneshot(Request::builder().uri("/nope").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::NOT_FOUND);
        let bytes = axum::body::to_bytes(res.into_body(), 1 << 20)
            .await
            .unwrap();
        let v: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(v, json!({ "message": "Not Found" }));
    }
}
