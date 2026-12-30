//! Authentication (ports `config/JwtProvider.java`, `config/JwtTokenValidator.java` and the password check of
//! `controller/AuthController.java`).
//!
//! * JWT: HS256 signed with `JWT_SECRET`; claims `email`, `authorities` (a comma string, "" like the Java app),
//!   `iat`, `exp` (24 h). The header is `{"alg":"HS256"}` like jjwt's, which keeps tokens short (the
//!   `two_factor_otp.jwt` column stores one).
//! * `AuthUser`: the extractor for protected (`/api/**`) handlers. A missing, malformed or expired
//!   `Authorization: Bearer <jwt>` is 401 `{ "message": ... }`.
//! * `CurrentUser`: the same, plus the user's row loaded from the database (401 when the user no longer exists).
//! * Passwords: stored as Argon2id hashes. The Java app stored plain text; `check_password` accepts such a legacy
//!   value once and replaces it with a hash. Passwords and tokens are never logged.

use axum::extract::FromRequestParts;
use axum::http::header::AUTHORIZATION;
use axum::http::request::Parts;
use axum::http::HeaderMap;
use jsonwebtoken::{decode, encode, Algorithm, DecodingKey, EncodingKey, Header, Validation};
use serde::{Deserialize, Serialize};

use argon2::password_hash::{PasswordHash, PasswordHasher, PasswordVerifier, SaltString};
use argon2::Argon2;

use crate::config::Config;
use crate::error::{AppError, AppResult};
use crate::models::User;
use crate::state::AppState;

/// How long a token is valid: 24 h, like the Java app (86400000 ms).
pub const TOKEN_LIFETIME_SECS: i64 = 86_400;

/// The JWT claims, the same names the Java app used.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct Claims {
    pub email: String,
    /// Comma-separated authorities ("" for every user today, like the Java app).
    #[serde(default)]
    pub authorities: String,
    pub iat: i64,
    pub exp: i64,
}

/// Signs a token for `email` valid for `TOKEN_LIFETIME_SECS`.
pub fn issue_token(cfg: &Config, email: &str, authorities: &str) -> AppResult<String> {
    let now = chrono::Utc::now().timestamp();
    let claims = Claims {
        email: email.to_string(),
        authorities: authorities.to_string(),
        iat: now,
        exp: now + TOKEN_LIFETIME_SECS,
    };
    let mut header = Header::new(Algorithm::HS256);
    header.typ = None;
    encode(
        &header,
        &claims,
        &EncodingKey::from_secret(cfg.jwt_secret.as_bytes()),
    )
    .map_err(|e| AppError::internal(format!("could not sign a token: {e}")))
}

/// Checks a token's signature and expiry; 401 when it is not valid.
pub fn verify_token(cfg: &Config, token: &str) -> AppResult<Claims> {
    let mut validation = Validation::new(Algorithm::HS256);
    validation.leeway = 0;
    validation.validate_exp = true;
    validation.set_required_spec_claims(&["exp"]);
    match decode::<Claims>(
        token,
        &DecodingKey::from_secret(cfg.jwt_secret.as_bytes()),
        &validation,
    ) {
        Ok(data) => Ok(data.claims),
        Err(_) => Err(AppError::unauthorized("Invalid or expired token")),
    }
}

/// The token of an `Authorization: Bearer <jwt>` header.
pub fn bearer_token(headers: &HeaderMap) -> Option<&str> {
    let value = headers.get(AUTHORIZATION)?.to_str().ok()?;
    let token = value.strip_prefix("Bearer ")?.trim();
    if token.is_empty() {
        None
    } else {
        Some(token)
    }
}

/// The signed-in caller of a protected handler (from the JWT only; no database call).
///
/// ```ignore
/// async fn balance(user: AuthUser, State(state): State<AppState>) -> AppResult<Response> {
///     let row = user.load(&state).await?; // the "user" row, when needed
///     ...
/// }
/// ```
#[derive(Clone, Debug)]
pub struct AuthUser {
    /// The `email` claim.
    pub email: String,
    /// The `authorities` claim.
    pub authorities: String,
    /// The raw token (without "Bearer "), e.g. to store with a two-factor OTP. Never log it.
    pub token: String,
}

impl AuthUser {
    /// The caller's "user" row; 401 when it no longer exists.
    pub async fn load(&self, state: &AppState) -> AppResult<User> {
        let pool = state.db.pool().await?;
        match User::find_by_email(pool, &self.email).await? {
            Some(u) => Ok(u),
            None => Err(AppError::unauthorized("user not found")),
        }
    }

    /// "Bearer <token>", the header value the Java services passed around.
    pub fn bearer(&self) -> String {
        format!("Bearer {}", self.token)
    }
}

impl FromRequestParts<AppState> for AuthUser {
    type Rejection = AppError;

    async fn from_request_parts(
        parts: &mut Parts,
        state: &AppState,
    ) -> Result<Self, Self::Rejection> {
        let token = match bearer_token(&parts.headers) {
            Some(t) => t.to_string(),
            None => return Err(AppError::unauthorized("Missing authorization token")),
        };
        let claims = verify_token(&state.cfg, &token)?;
        Ok(AuthUser {
            email: claims.email,
            authorities: claims.authorities,
            token,
        })
    }
}

/// The signed-in caller with their "user" row loaded (`userService.findUserProfileByJwt`).
///
/// ```ignore
/// async fn profile(CurrentUser(user): CurrentUser) -> Response { ok(user) }
/// ```
#[derive(Clone, Debug)]
pub struct CurrentUser(pub User);

impl FromRequestParts<AppState> for CurrentUser {
    type Rejection = AppError;

    async fn from_request_parts(
        parts: &mut Parts,
        state: &AppState,
    ) -> Result<Self, Self::Rejection> {
        let auth = AuthUser::from_request_parts(parts, state).await?;
        let user = auth.load(state).await?;
        Ok(CurrentUser(user))
    }
}

/// Checks `Authorization: Bearer $CRON_SECRET` (the demo cron endpoint). 503 when `CRON_SECRET` is unset, 401
/// when the header is missing or wrong.
pub fn require_cron_secret(cfg: &Config, headers: &HeaderMap) -> AppResult<()> {
    let secret = Config::require(&cfg.cron_secret, "The cron endpoint")?;
    match bearer_token(headers) {
        Some(token) if constant_time_eq(token.as_bytes(), secret.as_bytes()) => Ok(()),
        _ => Err(AppError::unauthorized("Invalid cron secret")),
    }
}

/// Compares two byte strings in time that depends only on their lengths.
pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff: u8 = 0;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// An Argon2id hash of `plain` (PHC string, "$argon2id$...").
pub fn hash_password(plain: &str) -> AppResult<String> {
    let salt_bytes: [u8; 16] = rand::random::<[u8; 16]>();
    let salt = SaltString::encode_b64(&salt_bytes)
        .map_err(|e| AppError::internal(format!("password salt: {e}")))?;
    let hash = Argon2::default()
        .hash_password(plain.as_bytes(), &salt)
        .map_err(|e| AppError::internal(format!("password hash: {e}")))?;
    Ok(hash.to_string())
}

/// True when a stored password is an Argon2 hash (else it is a legacy plain-text value).
pub fn is_password_hash(stored: &str) -> bool {
    stored.starts_with("$argon2")
}

/// The outcome of comparing a password with the stored value.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PasswordCheck {
    /// It matches a hash.
    Match,
    /// It matches a legacy plain-text value: store `hash_password(plain)` now.
    MatchLegacy,
    /// It does not match.
    Mismatch,
}

/// Compares `plain` with a stored value (hash or legacy plain text) without touching the database.
pub fn verify_password(stored: &str, plain: &str) -> PasswordCheck {
    if is_password_hash(stored) {
        match PasswordHash::new(stored) {
            Ok(parsed) => {
                if Argon2::default()
                    .verify_password(plain.as_bytes(), &parsed)
                    .is_ok()
                {
                    PasswordCheck::Match
                } else {
                    PasswordCheck::Mismatch
                }
            }
            Err(_) => PasswordCheck::Mismatch,
        }
    } else if !stored.is_empty() && constant_time_eq(stored.as_bytes(), plain.as_bytes()) {
        PasswordCheck::MatchLegacy
    } else {
        PasswordCheck::Mismatch
    }
}

/// The sign-in check: true when `plain` is the user's password. A matching legacy plain-text password is
/// replaced with its hash (only if the row still holds that same value).
pub async fn check_password(state: &AppState, user: &User, plain: &str) -> AppResult<bool> {
    let stored = match user.password.as_deref() {
        Some(s) => s,
        None => return Ok(false),
    };
    match verify_password(stored, plain) {
        PasswordCheck::Match => Ok(true),
        PasswordCheck::Mismatch => Ok(false),
        PasswordCheck::MatchLegacy => {
            let hash = hash_password(plain)?;
            let pool = state.db.pool().await?;
            sqlx::query("UPDATE \"user\" SET password = $1 WHERE id = $2 AND password = $3")
                .bind(&hash)
                .bind(user.id)
                .bind(stored)
                .execute(pool)
                .await?;
            tracing::info!(user_id = user.id, "upgraded a legacy password to a hash");
            Ok(true)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tokens_round_trip() {
        let cfg = Config::for_tests();
        let token = issue_token(&cfg, "ada@example.com", "").unwrap();
        let claims = verify_token(&cfg, &token).unwrap();
        assert_eq!(claims.email, "ada@example.com");
        assert_eq!(claims.authorities, "");
        assert_eq!(claims.exp - claims.iat, TOKEN_LIFETIME_SECS);
        // No "typ" in the header, like jjwt: the token stays short.
        let header = token.split('.').next().unwrap();
        assert_eq!(header, "eyJhbGciOiJIUzI1NiJ9");
    }

    #[test]
    fn a_token_signed_with_another_secret_is_refused() {
        let cfg = Config::for_tests();
        let mut other = Config::for_tests();
        other.jwt_secret = "another-secret-another-secret-0123456789".to_string();
        let token = issue_token(&other, "ada@example.com", "").unwrap();
        let err = verify_token(&cfg, &token).unwrap_err();
        assert_eq!(err.status_code(), axum::http::StatusCode::UNAUTHORIZED);
    }

    #[test]
    fn an_expired_token_is_refused() {
        let cfg = Config::for_tests();
        let now = chrono::Utc::now().timestamp();
        let claims = Claims {
            email: "ada@example.com".to_string(),
            authorities: String::new(),
            iat: now - 200_000,
            exp: now - 100_000,
        };
        let token = encode(
            &Header::new(Algorithm::HS256),
            &claims,
            &EncodingKey::from_secret(cfg.jwt_secret.as_bytes()),
        )
        .unwrap();
        assert!(verify_token(&cfg, &token).is_err());
    }

    #[test]
    fn bearer_header_parsing() {
        let mut h = HeaderMap::new();
        assert_eq!(bearer_token(&h), None);
        h.insert(AUTHORIZATION, "Bearer abc.def".parse().unwrap());
        assert_eq!(bearer_token(&h), Some("abc.def"));
        h.insert(AUTHORIZATION, "Basic xyz".parse().unwrap());
        assert_eq!(bearer_token(&h), None);
    }

    #[test]
    fn hashes_verify() {
        let h = hash_password("hunter22").unwrap();
        assert!(is_password_hash(&h));
        assert_eq!(verify_password(&h, "hunter22"), PasswordCheck::Match);
        assert_eq!(verify_password(&h, "hunter23"), PasswordCheck::Mismatch);
    }

    #[test]
    fn legacy_plain_text_matches_once() {
        assert_eq!(
            verify_password("hunter22", "hunter22"),
            PasswordCheck::MatchLegacy
        );
        assert_eq!(
            verify_password("hunter22", "hunter2"),
            PasswordCheck::Mismatch
        );
        assert_eq!(verify_password("", ""), PasswordCheck::Mismatch);
    }

    #[test]
    fn cron_secret() {
        let cfg = Config::for_tests();
        let mut h = HeaderMap::new();
        assert!(require_cron_secret(&cfg, &h).is_err());
        h.insert(AUTHORIZATION, "Bearer test-cron-secret".parse().unwrap());
        assert!(require_cron_secret(&cfg, &h).is_ok());
        let mut off = Config::for_tests();
        off.cron_secret = None;
        assert_eq!(
            require_cron_secret(&off, &h).unwrap_err().status_code(),
            axum::http::StatusCode::SERVICE_UNAVAILABLE
        );
    }
}
