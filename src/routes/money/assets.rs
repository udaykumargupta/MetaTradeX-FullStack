//! Holdings: ports `AssetController` and `AssetServiceImpl`.
//!
//! One `asset` row per user and coin: the quantity held and the price of the first buy (`buyPrice`; later buys
//! add quantity without changing it, like the Java service). The order flow in `orders.rs` uses the row helpers
//! below inside its own transaction.
//!
//! Safety beyond the Java code: `GET /api/asset/{assetId}` answered any user's holding (with that user's email);
//! here another user's asset reads as not found.

use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::Response;
use serde::Serialize;
use sqlx::postgres::PgConnection;

use super::common::{empty, load_coins, parse_id};
use crate::auth::CurrentUser;
use crate::error::{ok, AppError, AppResult};
use crate::models::{Coin, User};
use crate::state::AppState;

/// An `asset` row.
#[derive(Clone, Debug, PartialEq, sqlx::FromRow)]
pub(crate) struct AssetRow {
    pub id: i64,
    pub buy_price: f64,
    pub quantity: f64,
    pub coin_id: Option<String>,
    pub user_id: Option<i64>,
}

/// `com.Uday.model.Asset`: `{ "id", "quantity", "buyPrice", "coin", "user" }`.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AssetJson {
    pub id: i64,
    pub quantity: f64,
    pub buy_price: f64,
    pub coin: Option<Coin>,
    pub user: Option<User>,
}

impl AssetJson {
    pub fn new(row: AssetRow, coin: Option<Coin>, user: Option<User>) -> AssetJson {
        AssetJson {
            id: row.id,
            quantity: row.quantity,
            buy_price: row.buy_price,
            coin,
            user,
        }
    }
}

/// `AssetRepository.findByUserIdAndCoinId`, locked until the transaction ends (the lowest id if there were
/// ever two).
pub(crate) async fn find_for_update(
    conn: &mut PgConnection,
    user_id: i64,
    coin_id: &str,
) -> AppResult<Option<AssetRow>> {
    let row: Option<AssetRow> = sqlx::query_as::<_, AssetRow>(
        "SELECT id, buy_price, quantity, coin_id, user_id FROM asset \
         WHERE user_id = $1 AND coin_id = $2 ORDER BY id LIMIT 1 FOR UPDATE",
    )
    .bind(user_id)
    .bind(coin_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(row)
}

/// `AssetServiceImpl.creatAsset`: a new holding bought at `buy_price`.
pub(crate) async fn insert(
    conn: &mut PgConnection,
    user_id: i64,
    coin_id: &str,
    quantity: f64,
    buy_price: f64,
) -> AppResult<AssetRow> {
    let row: AssetRow = sqlx::query_as::<_, AssetRow>(
        "INSERT INTO asset (id, buy_price, quantity, coin_id, user_id) \
         VALUES (nextval('asset_seq'), $1, $2, $3, $4) \
         RETURNING id, buy_price, quantity, coin_id, user_id",
    )
    .bind(buy_price)
    .bind(quantity)
    .bind(coin_id)
    .bind(user_id)
    .fetch_one(&mut *conn)
    .await?;
    Ok(row)
}

/// Sets a holding's quantity (`AssetServiceImpl.updateAsset` adds a delta; the caller passes the new total).
pub(crate) async fn set_quantity(
    conn: &mut PgConnection,
    asset_id: i64,
    quantity: f64,
) -> AppResult<()> {
    sqlx::query("UPDATE asset SET quantity = $1 WHERE id = $2")
        .bind(quantity)
        .bind(asset_id)
        .execute(&mut *conn)
        .await?;
    Ok(())
}

/// `AssetServiceImpl.deleteAsset`.
pub(crate) async fn delete(conn: &mut PgConnection, asset_id: i64) -> AppResult<()> {
    sqlx::query("DELETE FROM asset WHERE id = $1")
        .bind(asset_id)
        .execute(&mut *conn)
        .await?;
    Ok(())
}

/// Builds the JSON of the caller's assets (nested coin and user).
async fn to_json(
    conn: &mut PgConnection,
    rows: Vec<AssetRow>,
    user: &User,
) -> AppResult<Vec<AssetJson>> {
    let coin_ids: Vec<String> = rows.iter().filter_map(|r| r.coin_id.clone()).collect();
    let coins = load_coins(conn, &coin_ids).await?;
    Ok(rows
        .into_iter()
        .map(|r| {
            let coin = r.coin_id.as_ref().and_then(|id| coins.get(id).cloned());
            AssetJson::new(r, coin, Some(user.clone()))
        })
        .collect())
}

/// `GET /api/asset/{assetId}`: one of the caller's holdings; 500 "Asset not found" otherwise (the Java status).
pub(super) async fn get_asset(
    CurrentUser(user): CurrentUser,
    State(state): State<AppState>,
    Path(raw_asset_id): Path<String>,
) -> AppResult<Response> {
    let asset_id = parse_id(&raw_asset_id, "asset id")?;
    let pool = state.db.pool().await?;
    let mut conn = pool.acquire().await?;
    let row: Option<AssetRow> = sqlx::query_as::<_, AssetRow>(
        "SELECT id, buy_price, quantity, coin_id, user_id FROM asset WHERE id = $1",
    )
    .bind(asset_id)
    .fetch_optional(&mut *conn)
    .await?;
    let row: AssetRow = match row {
        Some(r) if r.user_id == Some(user.id) => r,
        _ => return Err(AppError::server_error("Asset not found")),
    };
    let mut list = to_json(&mut conn, vec![row], &user).await?;
    match list.pop() {
        Some(a) => Ok(ok(a)),
        None => Err(AppError::server_error("Asset not found")),
    }
}

/// `GET /api/asset/coin/{coinId}/user`: the caller's holding of a coin, or 200 with an empty body (Spring's
/// answer for a null body) when they hold none.
pub(super) async fn get_asset_for_coin(
    CurrentUser(user): CurrentUser,
    State(state): State<AppState>,
    Path(coin_id): Path<String>,
) -> AppResult<Response> {
    let pool = state.db.pool().await?;
    let mut conn = pool.acquire().await?;
    let row: Option<AssetRow> = sqlx::query_as::<_, AssetRow>(
        "SELECT id, buy_price, quantity, coin_id, user_id FROM asset \
         WHERE user_id = $1 AND coin_id = $2 ORDER BY id LIMIT 1",
    )
    .bind(user.id)
    .bind(&coin_id)
    .fetch_optional(&mut *conn)
    .await?;
    let row: AssetRow = match row {
        Some(r) => r,
        None => return Ok(empty(StatusCode::OK)),
    };
    let mut list = to_json(&mut conn, vec![row], &user).await?;
    match list.pop() {
        Some(a) => Ok(ok(a)),
        None => Ok(empty(StatusCode::OK)),
    }
}

/// `GET /api/asset`: all of the caller's holdings.
pub(super) async fn list_assets(
    CurrentUser(user): CurrentUser,
    State(state): State<AppState>,
) -> AppResult<Response> {
    let pool = state.db.pool().await?;
    let mut conn = pool.acquire().await?;
    let rows: Vec<AssetRow> = sqlx::query_as::<_, AssetRow>(
        "SELECT id, buy_price, quantity, coin_id, user_id FROM asset WHERE user_id = $1 ORDER BY id",
    )
    .bind(user.id)
    .fetch_all(&mut *conn)
    .await?;
    let list = to_json(&mut conn, rows, &user).await?;
    Ok(ok(list))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn asset_json_matches_jackson() {
        let a = AssetJson::new(
            AssetRow {
                id: 1,
                buy_price: 60000.1,
                quantity: 0.5,
                coin_id: Some("bitcoin".to_string()),
                user_id: Some(2),
            },
            None,
            None,
        );
        let v = serde_json::to_value(&a).unwrap();
        assert_eq!(
            v,
            serde_json::json!({ "id": 1, "quantity": 0.5, "buyPrice": 60000.1, "coin": null, "user": null })
        );
    }
}
