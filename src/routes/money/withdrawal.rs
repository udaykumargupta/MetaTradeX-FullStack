//! Withdrawals: ports `WithdrawalController` and `WithdrawalServiceImpl`.
//!
//! A request takes the amount from the wallet at once (refused when not above zero or above the balance) and
//! records a WITHDRAWAL transaction. An admin approves or declines it once; a decline refunds the requester and
//! records an ADD_MONEY transaction. Both run in one transaction with the rows locked first.

use axum::extract::{Path, State};
use axum::response::Response;
use chrono::NaiveDateTime;
use rust_decimal::Decimal;
use serde::Serialize;

use super::common::{
    insert_transaction, load_users, lock_user_wallet, now_local, parse_bool, parse_id, set_balance,
    tx_type, withdrawal_status, NewTransaction, WalletRow,
};
use crate::auth::CurrentUser;
use crate::error::{ok, AppError, AppResult};
use crate::models::User;
use crate::state::AppState;

/// A `withdrawal` row.
#[derive(Clone, Debug, PartialEq, sqlx::FromRow)]
struct WithdrawalRow {
    id: i64,
    amount: Option<i64>,
    date: Option<NaiveDateTime>,
    status: Option<i16>,
    user_id: Option<i64>,
}

/// `com.Uday.model.Withdrawal`: `{ "id", "status", "amount", "user", "date" }`.
#[derive(Clone, Debug, Serialize)]
pub(crate) struct WithdrawalJson {
    pub id: i64,
    pub status: Option<&'static str>,
    pub amount: Option<i64>,
    pub user: Option<User>,
    pub date: Option<NaiveDateTime>,
}

impl WithdrawalJson {
    fn new(row: WithdrawalRow, user: Option<User>) -> WithdrawalJson {
        WithdrawalJson {
            id: row.id,
            status: row.status.and_then(withdrawal_status::name),
            amount: row.amount,
            user,
            date: row.date,
        }
    }
}

const WITHDRAWAL_COLUMNS_SQL: &str = "id, amount, date, status, user_id";

/// The request checks: the amount must be above zero and within the balance.
fn check_withdrawal(amount: i64, balance: Decimal) -> AppResult<()> {
    if amount <= 0 {
        return Err(AppError::bad_request("The amount must be more than zero"));
    }
    if balance < Decimal::from(amount) {
        return Err(AppError::bad_request("Insufficient balance"));
    }
    Ok(())
}

/// 403 "Admins only" unless the caller is an admin (`WithdrawalController.requireAdmin`).
fn require_admin(user: &User) -> AppResult<()> {
    if user.is_admin() {
        Ok(())
    } else {
        Err(AppError::forbidden("Admins only"))
    }
}

/// `POST /api/withdrawal/{amount}`: asks for a withdrawal of whole dollars. 200 with the withdrawal.
pub(super) async fn request_withdrawal(
    CurrentUser(user): CurrentUser,
    State(state): State<AppState>,
    Path(raw_amount): Path<String>,
) -> AppResult<Response> {
    let amount = parse_id(&raw_amount, "amount")?;
    let mut tx = state.db.begin().await?;
    let wallet: WalletRow = lock_user_wallet(&mut tx, user.id).await?;
    let balance = wallet.balance_or_zero();
    check_withdrawal(amount, balance)?;

    let now: NaiveDateTime = now_local();
    let sql = format!(
        "INSERT INTO withdrawal (id, amount, date, status, user_id) \
         VALUES (nextval('withdrawal_seq'), $1, $2, $3, $4) RETURNING {WITHDRAWAL_COLUMNS_SQL}"
    );
    let row: WithdrawalRow = sqlx::query_as::<_, WithdrawalRow>(&sql)
        .bind(amount)
        .bind(now)
        .bind(withdrawal_status::PENDING)
        .bind(user.id)
        .fetch_one(&mut *tx)
        .await?;
    set_balance(&mut tx, wallet.id, balance - Decimal::from(amount)).await?;
    insert_transaction(
        &mut tx,
        NewTransaction {
            wallet_id: wallet.id,
            kind: tx_type::WITHDRAWAL,
            reference_id: None,
            description: Some("bank account withdrawal"),
            amount: Some(amount),
            transfer_id: None,
        },
    )
    .await?;
    tx.commit().await?;

    Ok(ok(WithdrawalJson::new(row, Some(user))))
}

/// `POST /api/admin/withdrawal/{id}/proceed/{accept}`: an admin approves (`true`) or declines (`false`) a
/// pending withdrawal, once (404 unknown, 409 already processed). A decline refunds the requester. 200 with the
/// withdrawal.
pub(super) async fn proceed_withdrawal(
    CurrentUser(admin): CurrentUser,
    State(state): State<AppState>,
    Path((raw_id, raw_accept)): Path<(String, String)>,
) -> AppResult<Response> {
    let id = parse_id(&raw_id, "withdrawal id")?;
    let accept = match parse_bool(&raw_accept) {
        Some(b) => b,
        None => {
            return Err(AppError::bad_request(
                "The decision in the address must be true or false",
            ))
        }
    };
    require_admin(&admin)?;

    let mut tx = state.db.begin().await?;
    let select =
        format!("SELECT {WITHDRAWAL_COLUMNS_SQL} FROM withdrawal WHERE id = $1 FOR UPDATE");
    let row: Option<WithdrawalRow> = sqlx::query_as::<_, WithdrawalRow>(&select)
        .bind(id)
        .fetch_optional(&mut *tx)
        .await?;
    let row: WithdrawalRow = match row {
        Some(r) => r,
        None => return Err(AppError::not_found("Withdrawal not found")),
    };
    if row.status != Some(withdrawal_status::PENDING) {
        return Err(AppError::conflict("This withdrawal was already processed"));
    }

    let now: NaiveDateTime = now_local();
    let new_status = if accept {
        withdrawal_status::SUCCESS
    } else {
        withdrawal_status::DECLINE
    };
    let update = format!(
        "UPDATE withdrawal SET date = $1, status = $2 WHERE id = $3 RETURNING {WITHDRAWAL_COLUMNS_SQL}"
    );
    let saved: WithdrawalRow = sqlx::query_as::<_, WithdrawalRow>(&update)
        .bind(now)
        .bind(new_status)
        .bind(id)
        .fetch_one(&mut *tx)
        .await?;

    if !accept {
        let requester = match row.user_id {
            Some(u) => u,
            None => {
                return Err(AppError::internal(format!(
                    "withdrawal {id} has no user to refund"
                )))
            }
        };
        let amount: i64 = row.amount.unwrap_or(0);
        let wallet: WalletRow = lock_user_wallet(&mut tx, requester).await?;
        set_balance(
            &mut tx,
            wallet.id,
            wallet.balance_or_zero() + Decimal::from(amount),
        )
        .await?;
        insert_transaction(
            &mut tx,
            NewTransaction {
                wallet_id: wallet.id,
                kind: tx_type::ADD_MONEY,
                reference_id: Some(id),
                description: Some("withdrawal declined: refund"),
                amount: Some(amount),
                transfer_id: None,
            },
        )
        .await?;
    }

    let user_ids: Vec<i64> = saved.user_id.into_iter().collect();
    let mut users = load_users(&mut tx, &user_ids).await?;
    tx.commit().await?;

    let user = saved.user_id.and_then(|u| users.remove(&u));
    Ok(ok(WithdrawalJson::new(saved, user)))
}

/// `GET /api/withdrawal`: the caller's withdrawals.
pub(super) async fn withdrawal_history(
    CurrentUser(user): CurrentUser,
    State(state): State<AppState>,
) -> AppResult<Response> {
    let pool = state.db.pool().await?;
    let sql =
        format!("SELECT {WITHDRAWAL_COLUMNS_SQL} FROM withdrawal WHERE user_id = $1 ORDER BY id");
    let rows: Vec<WithdrawalRow> = sqlx::query_as::<_, WithdrawalRow>(&sql)
        .bind(user.id)
        .fetch_all(pool)
        .await?;
    let list: Vec<WithdrawalJson> = rows
        .into_iter()
        .map(|r| WithdrawalJson::new(r, Some(user.clone())))
        .collect();
    Ok(ok(list))
}

/// `GET /api/admin/withdrawal`: every withdrawal (admins only).
pub(super) async fn all_withdrawals(
    CurrentUser(admin): CurrentUser,
    State(state): State<AppState>,
) -> AppResult<Response> {
    require_admin(&admin)?;
    let pool = state.db.pool().await?;
    let mut conn = pool.acquire().await?;
    let sql = format!("SELECT {WITHDRAWAL_COLUMNS_SQL} FROM withdrawal ORDER BY id");
    let rows: Vec<WithdrawalRow> = sqlx::query_as::<_, WithdrawalRow>(&sql)
        .fetch_all(&mut *conn)
        .await?;
    let user_ids: Vec<i64> = rows.iter().filter_map(|r| r.user_id).collect();
    let users = load_users(&mut conn, &user_ids).await?;
    let list: Vec<WithdrawalJson> = rows
        .into_iter()
        .map(|r| {
            let user = r.user_id.and_then(|u| users.get(&u).cloned());
            WithdrawalJson::new(r, user)
        })
        .collect();
    Ok(ok(list))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{TwoFactorAuth, UserRole};
    use axum::http::StatusCode;

    fn user(role: UserRole) -> User {
        User {
            id: 1,
            full_name: None,
            email: Some("a@example.com".to_string()),
            password: None,
            two_factor_auth: TwoFactorAuth::default(),
            role,
        }
    }

    #[test]
    fn withdrawals_need_a_positive_amount_within_the_balance() {
        assert!(check_withdrawal(10, Decimal::from(10)).is_ok());
        let e = check_withdrawal(0, Decimal::from(10)).unwrap_err();
        assert_eq!(e.status_code(), StatusCode::BAD_REQUEST);
        assert_eq!(e.message(), "The amount must be more than zero");
        let e = check_withdrawal(11, Decimal::from(10)).unwrap_err();
        assert_eq!(e.message(), "Insufficient balance");
    }

    #[test]
    fn only_admins_review_withdrawals() {
        assert!(require_admin(&user(UserRole::Admin)).is_ok());
        let e = require_admin(&user(UserRole::Customer)).unwrap_err();
        assert_eq!(e.status_code(), StatusCode::FORBIDDEN);
        assert_eq!(e.message(), "Admins only");
    }

    #[test]
    fn withdrawal_json_matches_jackson() {
        let w = WithdrawalJson::new(
            WithdrawalRow {
                id: 5,
                amount: Some(20),
                date: None,
                status: Some(withdrawal_status::PENDING),
                user_id: None,
            },
            None,
        );
        assert_eq!(
            serde_json::to_value(&w).unwrap(),
            serde_json::json!({ "id": 5, "status": "PENDING", "amount": 20, "user": null, "date": null })
        );
    }
}
