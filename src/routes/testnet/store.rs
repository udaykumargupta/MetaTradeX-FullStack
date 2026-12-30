//! Ports `exchange/ExchangeKey.java` and `exchange/ExchangeKeyRepository.java`: a user's connected exchange
//! testnet API key, one row per user in `exchange_key` (identity `id`, unique `user_id`). The secret is stored
//! only encrypted (see `cipher`).

use chrono::{DateTime, Utc};
use sqlx::PgPool;

use crate::error::AppResult;

/// `exchange_key.permissions` is `varchar(512)`.
pub const PERMISSIONS_MAX_CHARS: usize = 512;

/// One `exchange_key` row. `Debug` leaves the key and the encrypted secret out.
#[derive(Clone, sqlx::FromRow)]
pub struct ExchangeKeyRow {
    pub id: i64,
    pub user_id: i64,
    pub api_key: String,
    pub secret_encrypted: String,
    /// What the key may do, as the exchange reported it when connected (e.g. "ContractTrade: Order, Position").
    pub permissions: Option<String>,
    pub connected_at: Option<DateTime<Utc>>,
}

impl std::fmt::Debug for ExchangeKeyRow {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ExchangeKeyRow")
            .field("id", &self.id)
            .field("user_id", &self.user_id)
            .field("api_key", &super::mask(&self.api_key))
            .field("permissions", &self.permissions)
            .field("connected_at", &self.connected_at)
            .finish()
    }
}

const COLUMNS: &str = "id, user_id, api_key, secret_encrypted, permissions, connected_at";

/// `findByUserId`.
pub async fn find_by_user(pool: &PgPool, user_id: i64) -> AppResult<Option<ExchangeKeyRow>> {
    let sql = format!("SELECT {COLUMNS} FROM exchange_key WHERE user_id = $1");
    let row: Option<ExchangeKeyRow> = sqlx::query_as::<_, ExchangeKeyRow>(&sql)
        .bind(user_id)
        .fetch_optional(pool)
        .await?;
    Ok(row)
}

/// Saves the user's key, replacing any earlier one (one statement, so two connects at once cannot both insert).
pub async fn save(
    pool: &PgPool,
    user_id: i64,
    api_key: &str,
    secret_encrypted: &str,
    permissions: &str,
    connected_at: DateTime<Utc>,
) -> AppResult<ExchangeKeyRow> {
    let sql = format!(
        "INSERT INTO exchange_key (user_id, api_key, secret_encrypted, permissions, connected_at) \
         VALUES ($1, $2, $3, $4, $5) \
         ON CONFLICT (user_id) DO UPDATE SET api_key = EXCLUDED.api_key, \
         secret_encrypted = EXCLUDED.secret_encrypted, permissions = EXCLUDED.permissions, \
         connected_at = EXCLUDED.connected_at \
         RETURNING {COLUMNS}"
    );
    let row: ExchangeKeyRow = sqlx::query_as::<_, ExchangeKeyRow>(&sql)
        .bind(user_id)
        .bind(api_key)
        .bind(secret_encrypted)
        .bind(truncate_chars(permissions, PERMISSIONS_MAX_CHARS))
        .bind(connected_at)
        .fetch_one(pool)
        .await?;
    Ok(row)
}

/// Deletes the user's key (if any).
pub async fn delete_by_user(pool: &PgPool, user_id: i64) -> AppResult<()> {
    sqlx::query("DELETE FROM exchange_key WHERE user_id = $1")
        .bind(user_id)
        .execute(pool)
        .await?;
    Ok(())
}

/// At most `max` characters of `s` (never splits a character).
pub fn truncate_chars(s: &str, max: usize) -> String {
    match s.char_indices().nth(max) {
        Some((byte_index, _)) => s[..byte_index].to_string(),
        None => s.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn truncates_by_characters() {
        assert_eq!(truncate_chars("abc", 5), "abc");
        assert_eq!(truncate_chars("abcdef", 3), "abc");
        assert_eq!(truncate_chars("ééé", 2), "éé");
        assert_eq!(truncate_chars("", 2), "");
    }

    #[test]
    fn debug_hides_the_key_and_secret() {
        let row = ExchangeKeyRow {
            id: 1,
            user_id: 7,
            api_key: "AbCdEfGh12345678".to_string(),
            secret_encrypted: "v1:secretstuff".to_string(),
            permissions: None,
            connected_at: None,
        };
        let d = format!("{row:?}");
        assert!(!d.contains("AbCdEfGh12345678"));
        assert!(!d.contains("secretstuff"));
        assert!(d.contains("AbCd…5678"));
    }
}
