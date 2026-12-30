//! The Vercel function (Vercel's Rust runtime, `vercel_runtime` 2.x with its axum adapter).
//!
//! `vercel.json` rewrites `/backend/:path*` to this function. The request still carries the original path
//! (`/backend/api/coins`), so the prefix is stripped before routing (a path under `/api/main` is accepted too).
//! The database pool is created and migrated lazily on the first request that needs it, and kept for the
//! lifetime of the instance. The demo matcher does not run in the background here: demo accounts are
//! processed on every read, and an optional cron can call `GET /backend/api/exchange/demo/cron/match`.

use axum::body::Body;
use axum::http::Request;
use tower::ServiceBuilder;
use vercel_runtime::axum::VercelLayer;
use vercel_runtime::Error;

use metatradex_api::{app, vercel, AppState, Config};

#[tokio::main]
async fn main() -> Result<(), Error> {
    metatradex_api::install_crypto_provider();
    metatradex_api::init_tracing(false);

    let cfg = match Config::from_env() {
        Ok(c) => c,
        Err(e) => {
            tracing::error!("{e}");
            return Err(e.to_string().into());
        }
    };
    let state = AppState::new(cfg);
    let router = app(state);

    let service = ServiceBuilder::new()
        .layer(VercelLayer::new())
        .map_request(strip_prefix)
        .service(router);
    vercel_runtime::run(service).await
}

/// "/backend/api/coins?page=1" -> "/api/coins?page=1".
fn strip_prefix(mut req: Request<Body>) -> Request<Body> {
    if let Some(uri) = vercel::rewrite_uri(req.uri()) {
        *req.uri_mut() = uri;
    }
    req
}
