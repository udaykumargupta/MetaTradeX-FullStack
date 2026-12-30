//! Shared row types: `User` (`com.Uday.model.User` + `TwoFactorAuth`) and `Coin` (`com.Uday.model.Coin`), with
//! the queries several modules need. Every other table's types live in the module that owns it.
//!
//! JSON matches what Jackson produced:
//! * User: `{ "id", "fullName", "email", "twoFactorAuth": { "sendTo", "enabled" }, "role" }`; the password is
//!   write-only (never serialised). Note Lombok's boolean naming: a field `isEnabled` became the JSON property
//!   `enabled` (and `isTwoFactorAuthEnabled` in AuthResponse became `twoFactorAuthEnabled`).
//! * Coin: CoinGecko's snake_case names (`current_price`, `high_24h`, ...); `roi` is never serialised;
//!   `sparkline_in_7d` and `price_change_percentage_7d_in_currency` are not stored and are `null` unless set.
//!
//! Enums are stored as ordinals (smallint) like Hibernate's default `@Enumerated(ORDINAL)`.

use serde::{Deserialize, Serialize};
use sqlx::postgres::PgRow;
use sqlx::{FromRow, Postgres, Row};

use crate::error::AppResult;
use crate::format::{lenient_f64, lenient_i32, lenient_i64};

/// `USER_ROLE`: stored as its ordinal (0 = ROLE_ADMIN, 1 = ROLE_CUSTOMER).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Default)]
pub enum UserRole {
    #[serde(rename = "ROLE_ADMIN")]
    Admin,
    #[serde(rename = "ROLE_CUSTOMER")]
    #[default]
    Customer,
}

impl UserRole {
    pub fn ordinal(self) -> i16 {
        match self {
            UserRole::Admin => 0,
            UserRole::Customer => 1,
        }
    }

    /// Unknown or null ordinals read as `Customer` (the Java default).
    pub fn from_ordinal(v: Option<i16>) -> UserRole {
        match v {
            Some(0) => UserRole::Admin,
            _ => UserRole::Customer,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            UserRole::Admin => "ROLE_ADMIN",
            UserRole::Customer => "ROLE_CUSTOMER",
        }
    }
}

/// `VerificationType`: stored as its ordinal (0 = MOBILE, 1 = EMAIL).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum VerificationType {
    #[serde(rename = "MOBILE")]
    Mobile,
    #[serde(rename = "EMAIL")]
    Email,
}

impl VerificationType {
    pub fn ordinal(self) -> i16 {
        match self {
            VerificationType::Mobile => 0,
            VerificationType::Email => 1,
        }
    }

    pub fn from_ordinal(v: Option<i16>) -> Option<VerificationType> {
        match v {
            Some(0) => Some(VerificationType::Mobile),
            Some(1) => Some(VerificationType::Email),
            _ => None,
        }
    }
}

/// The embedded `TwoFactorAuth` (columns `is_enabled`, `send_to` of "user").
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Default)]
pub struct TwoFactorAuth {
    #[serde(rename = "sendTo")]
    pub send_to: Option<VerificationType>,
    /// JSON `enabled` (Lombok's `isEnabled()` getter).
    #[serde(rename = "enabled", default)]
    pub is_enabled: bool,
}

/// A row of the "user" table (quote the name in SQL: `"user"`).
#[derive(Clone, PartialEq, Eq, Serialize)]
pub struct User {
    pub id: i64,
    #[serde(rename = "fullName")]
    pub full_name: Option<String>,
    pub email: Option<String>,
    /// An Argon2 hash, or a legacy plain-text password from the Java app (see `auth::check_password`).
    /// Never serialised.
    #[serde(skip_serializing)]
    pub password: Option<String>,
    #[serde(rename = "twoFactorAuth")]
    pub two_factor_auth: TwoFactorAuth,
    pub role: UserRole,
}

impl std::fmt::Debug for User {
    /// Leaves the password out.
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("User")
            .field("id", &self.id)
            .field("full_name", &self.full_name)
            .field("email", &self.email)
            .field("two_factor_auth", &self.two_factor_auth)
            .field("role", &self.role)
            .finish()
    }
}

impl<'r> FromRow<'r, PgRow> for User {
    fn from_row(row: &'r PgRow) -> Result<Self, sqlx::Error> {
        let role: Option<i16> = row.try_get("role")?;
        let is_enabled: Option<bool> = row.try_get("is_enabled")?;
        let send_to: Option<i16> = row.try_get("send_to")?;
        Ok(User {
            id: row.try_get("id")?,
            full_name: row.try_get("full_name")?,
            email: row.try_get("email")?,
            password: row.try_get("password")?,
            two_factor_auth: TwoFactorAuth {
                send_to: VerificationType::from_ordinal(send_to),
                is_enabled: is_enabled.unwrap_or(false),
            },
            role: UserRole::from_ordinal(role),
        })
    }
}

/// The columns `User::from_row` reads, for `SELECT {USER_COLUMNS} FROM "user" ...`.
pub const USER_COLUMNS: &str = "id, email, full_name, password, role, is_enabled, send_to";

impl User {
    /// True for `ROLE_ADMIN`.
    pub fn is_admin(&self) -> bool {
        self.role == UserRole::Admin
    }

    /// The email, or "" when the row has none.
    pub fn email_str(&self) -> &str {
        self.email.as_deref().unwrap_or("")
    }

    /// `UserRepository.findByEmail` (exact match; the lowest id if there were ever duplicates).
    pub async fn find_by_email<'e, E>(executor: E, email: &str) -> AppResult<Option<User>>
    where
        E: sqlx::Executor<'e, Database = Postgres>,
    {
        let user = sqlx::query_as::<_, User>(
            "SELECT id, email, full_name, password, role, is_enabled, send_to \
             FROM \"user\" WHERE email = $1 ORDER BY id LIMIT 1",
        )
        .bind(email)
        .fetch_optional(executor)
        .await?;
        Ok(user)
    }

    /// `UserRepository.findById`.
    pub async fn find_by_id<'e, E>(executor: E, id: i64) -> AppResult<Option<User>>
    where
        E: sqlx::Executor<'e, Database = Postgres>,
    {
        let user = sqlx::query_as::<_, User>(
            "SELECT id, email, full_name, password, role, is_enabled, send_to \
             FROM \"user\" WHERE id = $1",
        )
        .bind(id)
        .fetch_optional(executor)
        .await?;
        Ok(user)
    }

    /// Inserts a user (id from `user_seq`, two-factor off) and returns the stored row. `password` must already
    /// be a hash (`auth::hash_password`).
    pub async fn insert<'e, E>(
        executor: E,
        full_name: Option<&str>,
        email: &str,
        password_hash: &str,
        role: UserRole,
    ) -> AppResult<User>
    where
        E: sqlx::Executor<'e, Database = Postgres>,
    {
        let user = sqlx::query_as::<_, User>(
            "INSERT INTO \"user\" (id, email, full_name, password, role, is_enabled, send_to) \
             VALUES (nextval('user_seq'), $1, $2, $3, $4, false, NULL) \
             RETURNING id, email, full_name, password, role, is_enabled, send_to",
        )
        .bind(email)
        .bind(full_name)
        .bind(password_hash)
        .bind(role.ordinal())
        .fetch_one(executor)
        .await?;
        Ok(user)
    }

    /// Replaces the stored password (a hash).
    pub async fn set_password<'e, E>(executor: E, id: i64, password_hash: &str) -> AppResult<()>
    where
        E: sqlx::Executor<'e, Database = Postgres>,
    {
        sqlx::query("UPDATE \"user\" SET password = $1 WHERE id = $2")
            .bind(password_hash)
            .bind(id)
            .execute(executor)
            .await?;
        Ok(())
    }

    /// Turns two-factor authentication on or off and sets where codes go.
    pub async fn set_two_factor<'e, E>(
        executor: E,
        id: i64,
        enabled: bool,
        send_to: Option<VerificationType>,
    ) -> AppResult<()>
    where
        E: sqlx::Executor<'e, Database = Postgres>,
    {
        sqlx::query("UPDATE \"user\" SET is_enabled = $1, send_to = $2 WHERE id = $3")
            .bind(enabled)
            .bind(send_to.map(|v| v.ordinal()))
            .bind(id)
            .execute(executor)
            .await?;
        Ok(())
    }
}

/// CoinGecko's sparkline: prices, oldest first (`Coin.Sparkline`).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Default)]
pub struct Sparkline {
    #[serde(default)]
    pub price: Vec<Option<f64>>,
}

/// A row of the `coin` table, and CoinGecko's coin JSON (`com.Uday.model.Coin`).
///
/// Deserialising is lenient like Jackson: missing or null numbers are 0, floats truncate into integer fields,
/// unknown fields are ignored, `roi` is ignored.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Default, FromRow)]
#[serde(default)]
pub struct Coin {
    pub id: String,
    pub symbol: Option<String>,
    pub name: Option<String>,
    pub image: Option<String>,
    #[serde(deserialize_with = "lenient_f64")]
    pub current_price: f64,
    #[serde(deserialize_with = "lenient_f64")]
    pub market_cap: f64,
    #[serde(deserialize_with = "lenient_i32")]
    pub market_cap_rank: i32,
    #[serde(deserialize_with = "lenient_i64")]
    pub fully_diluted_valuation: i64,
    #[serde(deserialize_with = "lenient_f64")]
    pub total_volume: f64,
    #[serde(deserialize_with = "lenient_f64")]
    #[sqlx(rename = "high24h")]
    pub high_24h: f64,
    #[serde(deserialize_with = "lenient_f64")]
    #[sqlx(rename = "low24h")]
    pub low_24h: f64,
    #[serde(deserialize_with = "lenient_f64")]
    #[sqlx(rename = "price_change24h")]
    pub price_change_24h: f64,
    #[serde(deserialize_with = "lenient_f64")]
    #[sqlx(rename = "price_change_percentage24h")]
    pub price_change_percentage_24h: f64,
    #[serde(deserialize_with = "lenient_f64")]
    #[sqlx(rename = "market_cap_change24h")]
    pub market_cap_change_24h: f64,
    #[serde(deserialize_with = "lenient_f64")]
    #[sqlx(rename = "market_cap_change_percentage24h")]
    pub market_cap_change_percentage_24h: f64,
    /// The last 7 days of prices (markets list only). Not stored.
    #[sqlx(skip)]
    pub sparkline_in_7d: Option<Sparkline>,
    /// The 7-day change in % (markets list only). Not stored.
    #[sqlx(skip)]
    pub price_change_percentage_7d_in_currency: Option<f64>,
    #[serde(deserialize_with = "lenient_i64")]
    pub circulating_supply: i64,
    #[serde(deserialize_with = "lenient_f64")]
    pub total_supply: f64,
    #[serde(deserialize_with = "lenient_i64")]
    pub max_supply: i64,
    #[serde(deserialize_with = "lenient_f64")]
    pub ath: f64,
    #[serde(deserialize_with = "lenient_f64")]
    pub ath_change_percentage: f64,
    pub ath_date: Option<String>,
    #[serde(deserialize_with = "lenient_f64")]
    pub atl: f64,
    #[serde(deserialize_with = "lenient_f64")]
    pub atl_change_percentage: f64,
    pub atl_date: Option<String>,
    /// `@JsonIgnore`: never read from or written to JSON (the column exists and stays null).
    #[serde(skip)]
    pub roi: Option<String>,
    pub last_updated: Option<String>,
}

/// The `coin` columns, for `SELECT {COIN_COLUMNS} FROM coin ...` into `Coin`.
pub const COIN_COLUMNS: &str = "id, symbol, name, image, current_price, market_cap, market_cap_rank, \
    fully_diluted_valuation, total_volume, high24h, low24h, price_change24h, price_change_percentage24h, \
    market_cap_change24h, market_cap_change_percentage24h, circulating_supply, total_supply, max_supply, \
    ath, ath_change_percentage, ath_date, atl, atl_change_percentage, atl_date, roi, last_updated";

impl Coin {
    /// `CoinRepository.findById`.
    pub async fn find_by_id<'e, E>(executor: E, id: &str) -> AppResult<Option<Coin>>
    where
        E: sqlx::Executor<'e, Database = Postgres>,
    {
        let coin = sqlx::query_as::<_, Coin>(
            "SELECT id, symbol, name, image, current_price, market_cap, market_cap_rank, \
             fully_diluted_valuation, total_volume, high24h, low24h, price_change24h, \
             price_change_percentage24h, market_cap_change24h, market_cap_change_percentage24h, \
             circulating_supply, total_supply, max_supply, ath, ath_change_percentage, ath_date, \
             atl, atl_change_percentage, atl_date, roi, last_updated \
             FROM coin WHERE id = $1",
        )
        .bind(id)
        .fetch_optional(executor)
        .await?;
        Ok(coin)
    }

    /// `CoinRepository.save`: inserts the coin or overwrites every stored column of the existing row.
    pub async fn upsert<'e, E>(executor: E, coin: &Coin) -> AppResult<()>
    where
        E: sqlx::Executor<'e, Database = Postgres>,
    {
        sqlx::query(
            "INSERT INTO coin (id, symbol, name, image, current_price, market_cap, market_cap_rank, \
             fully_diluted_valuation, total_volume, high24h, low24h, price_change24h, \
             price_change_percentage24h, market_cap_change24h, market_cap_change_percentage24h, \
             circulating_supply, total_supply, max_supply, ath, ath_change_percentage, ath_date, \
             atl, atl_change_percentage, atl_date, roi, last_updated) \
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, \
             $19, $20, $21, $22, $23, $24, $25, $26) \
             ON CONFLICT (id) DO UPDATE SET symbol = EXCLUDED.symbol, name = EXCLUDED.name, \
             image = EXCLUDED.image, current_price = EXCLUDED.current_price, \
             market_cap = EXCLUDED.market_cap, market_cap_rank = EXCLUDED.market_cap_rank, \
             fully_diluted_valuation = EXCLUDED.fully_diluted_valuation, \
             total_volume = EXCLUDED.total_volume, high24h = EXCLUDED.high24h, \
             low24h = EXCLUDED.low24h, price_change24h = EXCLUDED.price_change24h, \
             price_change_percentage24h = EXCLUDED.price_change_percentage24h, \
             market_cap_change24h = EXCLUDED.market_cap_change24h, \
             market_cap_change_percentage24h = EXCLUDED.market_cap_change_percentage24h, \
             circulating_supply = EXCLUDED.circulating_supply, total_supply = EXCLUDED.total_supply, \
             max_supply = EXCLUDED.max_supply, ath = EXCLUDED.ath, \
             ath_change_percentage = EXCLUDED.ath_change_percentage, ath_date = EXCLUDED.ath_date, \
             atl = EXCLUDED.atl, atl_change_percentage = EXCLUDED.atl_change_percentage, \
             atl_date = EXCLUDED.atl_date, roi = EXCLUDED.roi, last_updated = EXCLUDED.last_updated",
        )
        .bind(&coin.id)
        .bind(&coin.symbol)
        .bind(&coin.name)
        .bind(&coin.image)
        .bind(coin.current_price)
        .bind(coin.market_cap)
        .bind(coin.market_cap_rank)
        .bind(coin.fully_diluted_valuation)
        .bind(coin.total_volume)
        .bind(coin.high_24h)
        .bind(coin.low_24h)
        .bind(coin.price_change_24h)
        .bind(coin.price_change_percentage_24h)
        .bind(coin.market_cap_change_24h)
        .bind(coin.market_cap_change_percentage_24h)
        .bind(coin.circulating_supply)
        .bind(coin.total_supply)
        .bind(coin.max_supply)
        .bind(coin.ath)
        .bind(coin.ath_change_percentage)
        .bind(&coin.ath_date)
        .bind(coin.atl)
        .bind(coin.atl_change_percentage)
        .bind(&coin.atl_date)
        .bind(&coin.roi)
        .bind(&coin.last_updated)
        .execute(executor)
        .await?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn user_json_matches_jackson() {
        let u = User {
            id: 51,
            full_name: Some("Ada".to_string()),
            email: Some("ada@example.com".to_string()),
            password: Some("secret".to_string()),
            two_factor_auth: TwoFactorAuth {
                send_to: Some(VerificationType::Email),
                is_enabled: true,
            },
            role: UserRole::Customer,
        };
        let v = serde_json::to_value(&u).unwrap();
        assert_eq!(
            v,
            json!({
                "id": 51,
                "fullName": "Ada",
                "email": "ada@example.com",
                "twoFactorAuth": { "sendTo": "EMAIL", "enabled": true },
                "role": "ROLE_CUSTOMER"
            })
        );
        assert!(!format!("{u:?}").contains("secret"));
    }

    #[test]
    fn coin_reads_coingecko_leniently() {
        let raw = r#"{"id":"bitcoin","symbol":"btc","name":"Bitcoin","current_price":60000.5,
            "market_cap_rank":1,"fully_diluted_valuation":null,"max_supply":21000000.0,
            "high_24h":61000,"roi":{"times":1.0},"sparkline_in_7d":{"price":[1.0,2.5]},"extra":true}"#;
        let c: Coin = serde_json::from_str(raw).unwrap();
        assert_eq!(c.id, "bitcoin");
        assert_eq!(c.current_price, 60000.5);
        assert_eq!(c.fully_diluted_valuation, 0);
        assert_eq!(c.max_supply, 21_000_000);
        assert_eq!(c.high_24h, 61000.0);
        assert_eq!(c.roi, None);
        assert_eq!(c.sparkline_in_7d.unwrap().price, vec![Some(1.0), Some(2.5)]);
    }

    #[test]
    fn coin_json_has_the_coingecko_names() {
        let v = serde_json::to_value(Coin {
            id: "bitcoin".to_string(),
            ..Coin::default()
        })
        .unwrap();
        assert!(v.get("high_24h").is_some());
        assert!(v
            .get("price_change_percentage_7d_in_currency")
            .unwrap()
            .is_null());
        assert!(v.get("sparkline_in_7d").unwrap().is_null());
        assert!(v.get("roi").is_none());
    }
}
