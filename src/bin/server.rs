//! The local server: `cargo run --bin server`.
//!
//! Binds 0.0.0.0:$PORT (default 5454, like the Spring Boot app), allows the browser origins in `CORS_ORIGINS`
//! (plus `FRONTEND_URL`) with credentials, connects to the database and runs the migrations before serving, and
//! runs the demo matcher every `DEMO_MATCHER_DELAY_MS` (fixed delay) unless `DEMO_MATCHER_ENABLED=false`.

use std::net::SocketAddr;
use std::time::Duration;

use axum::http::header::AUTHORIZATION;
use axum::http::HeaderValue;
use tower_http::cors::{AllowHeaders, AllowMethods, AllowOrigin, CorsLayer};

use metatradex_api::{app, routes, AppState, Config};

#[tokio::main]
async fn main() {
    metatradex_api::install_crypto_provider();
    metatradex_api::init_tracing(true);

    let cfg = match Config::from_env() {
        Ok(c) => c,
        Err(e) => {
            tracing::error!("{e}");
            std::process::exit(1);
        }
    };
    if cfg.database_url.is_none() {
        tracing::error!("DATABASE_URL is required (see .env.example)");
        std::process::exit(1);
    }
    tracing::info!(config = ?cfg, "starting");

    let state = AppState::new(cfg.clone());
    if let Err(e) = state.db.pool().await {
        tracing::error!(reason = %e.message(), "the database is not ready");
        std::process::exit(1);
    }

    if cfg.demo_matcher_enabled {
        let matcher_state = state.clone();
        let delay = Duration::from_millis(cfg.demo_matcher_delay_ms);
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(delay).await;
                let pass_state = matcher_state.clone();
                // A pass that panics is logged by the runtime and the loop carries on.
                let pass = tokio::spawn(async move {
                    routes::demo::run_matcher_once(&pass_state).await;
                });
                if let Err(e) = pass.await {
                    tracing::error!(error = %e, "demo matcher pass failed");
                }
            }
        });
        tracing::info!(delay_ms = cfg.demo_matcher_delay_ms, "demo matcher running");
    }

    let router = app(state).layer(cors(&cfg));
    let addr = SocketAddr::from(([0, 0, 0, 0], cfg.port));
    let listener = match tokio::net::TcpListener::bind(addr).await {
        Ok(l) => l,
        Err(e) => {
            tracing::error!(%addr, error = %e, "could not bind");
            std::process::exit(1);
        }
    };
    tracing::info!(%addr, "listening");
    // `ConnectInfo<SocketAddr>` lets handlers see the caller's address (the auth module's per-client limits).
    let service = router.into_make_service_with_connect_info::<SocketAddr>();
    if let Err(e) = axum::serve(listener, service)
        .with_graceful_shutdown(shutdown_signal())
        .await
    {
        tracing::error!(error = %e, "server error");
        std::process::exit(1);
    }
}

/// CORS as Spring configured it: the allowed origins, any method and header, credentials, `Authorization`
/// exposed, one hour max-age.
fn cors(cfg: &Config) -> CorsLayer {
    let mut origins: Vec<String> = cfg.cors_origins.clone();
    if !origins.iter().any(|o| o == &cfg.frontend_url) {
        origins.push(cfg.frontend_url.clone());
    }
    let values: Vec<HeaderValue> = origins
        .iter()
        .filter_map(|o| HeaderValue::from_str(o).ok())
        .collect();
    CorsLayer::new()
        .allow_origin(AllowOrigin::list(values))
        .allow_methods(AllowMethods::mirror_request())
        .allow_headers(AllowHeaders::mirror_request())
        .allow_credentials(true)
        .expose_headers([AUTHORIZATION])
        .max_age(Duration::from_secs(3600))
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let terminate = async {
        match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            Ok(mut s) => {
                s.recv().await;
            }
            Err(_) => std::future::pending::<()>().await,
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();
    tokio::select! {
        _ = ctrl_c => {},
        _ = terminate => {},
    }
    tracing::info!("shutting down");
}
