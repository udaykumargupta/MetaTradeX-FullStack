//! Every module's routes, merged into one router.
//!
//! Each module owns one file (or folder) under `src/routes/` and exposes `pub fn router() -> Router<AppState>`.
//! Rules for module routers (axum panics at start-up otherwise): no two modules may register the same path and
//! method, and module routers must not set a `fallback` (the app sets one in `crate::app`). Paths use axum
//! 0.8 syntax: `/api/orders/{orderId}`.

pub mod auth;
pub mod coins;
pub mod demo;
pub mod money;
pub mod testnet;

use axum::Router;

use crate::state::AppState;

/// All module routes.
pub fn router() -> Router<AppState> {
    Router::new()
        .merge(auth::router())
        .merge(coins::router())
        .merge(money::router())
        .merge(demo::router())
        .merge(testnet::router())
}
