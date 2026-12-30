//! Watchlists: ports `WatchlistController` and `WatchlistServiceImpl`.
//!
//! One watch list per user (`watch_list`, unique `user_id`) with its coins in `watch_list_coins`. Java created
//! the list at sign-up and answered 500 "watchlist not found" without one; here the caller's list is created on
//! first use, so it works whether or not sign-up made it.
//!
//! Safety beyond the Java code: `GET /api/watchlist/{watchlistId}` answered any user's list (with that user's
//! email); here another user's list reads as not found.

use axum::extract::{Path, State};
use axum::response::Response;
use serde::Serialize;
use sqlx::postgres::PgConnection;

use super::common::{find_coin, load_coins, parse_id};
use crate::auth::CurrentUser;
use crate::error::{ok, AppError, AppResult};
use crate::models::{Coin, User};
use crate::state::AppState;

/// `com.Uday.model.WatchList`: `{ "id", "user", "coins" }`.
#[derive(Clone, Debug, Serialize)]
pub(crate) struct WatchListJson {
    pub id: i64,
    pub user: Option<User>,
    pub coins: Vec<Coin>,
}

/// The id of the user's watch list, created when missing (safe against a concurrent create).
async fn ensure_watchlist(conn: &mut PgConnection, user_id: i64) -> AppResult<i64> {
    sqlx::query(
        "INSERT INTO watch_list (id, user_id) \
         SELECT nextval('watch_list_seq'), $1 \
         WHERE NOT EXISTS (SELECT 1 FROM watch_list WHERE user_id = $1) \
         ON CONFLICT (user_id) DO NOTHING",
    )
    .bind(user_id)
    .execute(&mut *conn)
    .await?;
    let id: i64 = sqlx::query_scalar::<_, i64>("SELECT id FROM watch_list WHERE user_id = $1")
        .bind(user_id)
        .fetch_one(&mut *conn)
        .await?;
    Ok(id)
}

/// The coins of a watch list, in the order they are stored.
async fn watchlist_coins(conn: &mut PgConnection, watchlist_id: i64) -> AppResult<Vec<Coin>> {
    let ids: Vec<String> = sqlx::query_scalar::<_, String>(
        "SELECT coins_id FROM watch_list_coins WHERE watch_list_id = $1",
    )
    .bind(watchlist_id)
    .fetch_all(&mut *conn)
    .await?;
    let coins = load_coins(conn, &ids).await?;
    Ok(ids.iter().filter_map(|id| coins.get(id).cloned()).collect())
}

/// `GET /api/watchlist/user`: the caller's watch list.
pub(super) async fn user_watchlist(
    CurrentUser(user): CurrentUser,
    State(state): State<AppState>,
) -> AppResult<Response> {
    let pool = state.db.pool().await?;
    let mut conn = pool.acquire().await?;
    let id = ensure_watchlist(&mut conn, user.id).await?;
    let coins = watchlist_coins(&mut conn, id).await?;
    Ok(ok(WatchListJson {
        id,
        user: Some(user),
        coins,
    }))
}

/// `GET /api/watchlist/{watchlistId}`: the caller's watch list by id (500 "watchlist not found" otherwise,
/// the Java status).
pub(super) async fn watchlist_by_id(
    CurrentUser(user): CurrentUser,
    State(state): State<AppState>,
    Path(raw_id): Path<String>,
) -> AppResult<Response> {
    let id = parse_id(&raw_id, "watchlist id")?;
    let pool = state.db.pool().await?;
    let mut conn = pool.acquire().await?;
    let owner: Option<Option<i64>> =
        sqlx::query_scalar::<_, Option<i64>>("SELECT user_id FROM watch_list WHERE id = $1")
            .bind(id)
            .fetch_optional(&mut *conn)
            .await?;
    if owner != Some(Some(user.id)) {
        return Err(AppError::server_error("watchlist not found"));
    }
    let coins = watchlist_coins(&mut conn, id).await?;
    Ok(ok(WatchListJson {
        id,
        user: Some(user),
        coins,
    }))
}

/// `PATCH /api/watchlist/add/coin/{coinId}`: adds the coin to the caller's list, or removes it when it is
/// already there. 200 with the coin (the frontend toggles it locally).
pub(super) async fn toggle_coin(
    CurrentUser(user): CurrentUser,
    State(state): State<AppState>,
    Path(coin_id): Path<String>,
) -> AppResult<Response> {
    let mut tx = state.db.begin().await?;
    let coin: Coin = find_coin(&mut tx, &coin_id).await?;
    let watchlist_id = ensure_watchlist(&mut tx, user.id).await?;
    // Lock the list so two toggles of the same coin can't both add it.
    sqlx::query("SELECT id FROM watch_list WHERE id = $1 FOR UPDATE")
        .bind(watchlist_id)
        .execute(&mut *tx)
        .await?;
    let present: bool = sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS (SELECT 1 FROM watch_list_coins WHERE watch_list_id = $1 AND coins_id = $2)",
    )
    .bind(watchlist_id)
    .bind(&coin.id)
    .fetch_one(&mut *tx)
    .await?;
    if present {
        sqlx::query("DELETE FROM watch_list_coins WHERE watch_list_id = $1 AND coins_id = $2")
            .bind(watchlist_id)
            .bind(&coin.id)
            .execute(&mut *tx)
            .await?;
    } else {
        sqlx::query("INSERT INTO watch_list_coins (watch_list_id, coins_id) VALUES ($1, $2)")
            .bind(watchlist_id)
            .bind(&coin.id)
            .execute(&mut *tx)
            .await?;
    }
    tx.commit().await?;
    Ok(ok(coin))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn watchlist_json_matches_jackson() {
        let w = WatchListJson {
            id: 4,
            user: None,
            coins: vec![],
        };
        assert_eq!(
            serde_json::to_value(&w).unwrap(),
            serde_json::json!({ "id": 4, "user": null, "coins": [] })
        );
    }
}
