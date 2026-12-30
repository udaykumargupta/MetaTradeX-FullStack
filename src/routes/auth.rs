//! Module: auth. Ports `controller/AuthController.java`, `controller/PasswordController.java`,
//! `controller/UserController.java` and the services behind them: `TwoFactorOtpServiceImpl`,
//! `VerificationCodeServiceImpl`, `ForgotPasswordImpl`, `UserServiceImpl` (the parts these controllers use),
//! `EmailServiceImpl` (through `crate::mail`) and `utils/OtpUtils.java`. Signing up also does what
//! `WatchlistServiceImpl.createWatchList` did (an empty watch list for the new user).
//!
//! Endpoints (same paths, methods, JSON and success statuses as the Java app):
//!
//! | Method | Path                                                  | Success                              |
//! |--------|-------------------------------------------------------|--------------------------------------|
//! | POST   | /auth/signup                                          | 201 AuthResponse                     |
//! | POST   | /auth/signin                                          | 200 AuthResponse, 202 when 2FA is on |
//! | POST   | /auth/two-factor/otp/{otp}?id=<session>               | 200 AuthResponse                     |
//! | POST   | /auth/password/send-otp                               | 200 ApiResponse                      |
//! | POST   | /auth/password/reset                                  | 200 ApiResponse                      |
//! | POST   | /auth/users/reset-password/send-otp                   | 200 AuthResponse                     |
//! | PATCH  | /auth/users/reset-password/verify-otp?id=<token>      | 202 ApiResponse                      |
//! | GET    | /api/users/profile                                    | 200 User                             |
//! | POST   | /api/users/verification/{verificationType}/send-otp   | 200 text                             |
//! | PATCH  | /api/users/enable-two-factor/verify-otp/{otp}         | 200 User                             |
//! | PATCH  | /api/users/disable-two-factor                         | 200 text                             |
//!
//! Where the Java code threw a plain `Exception` (Spring answered 500), this answers 500 with the Java message.
//! Deliberate differences, all invisible to the frontend's happy paths:
//! * Passwords are stored as Argon2 hashes (`crate::auth`); legacy plain-text passwords still sign in once.
//! * Wrong sign-in credentials are 401 `{ "message": "Invalid email or password" }` (Spring answered 403 with
//!   no message, and said whether the user or the password was wrong).
//! * Codes come from a cryptographic RNG (Java used `java.util.Random`).
//! * Each code can be used once: it is deleted by the request that uses it (the old
//!   `/auth/users/reset-password/verify-otp` kept its token, so the code worked forever).
//! * Guessing is limited (per process: on Vercel each instance counts on its own). Every try is counted before
//!   the code is compared, in one atomic step, so parallel requests can't get extra tries:
//!   - a sign-in session (`2fa:<session>`) or a user's verification code (`verify:<user id>`) gets 5 tries per
//!     15 minutes; the 5th wrong try deletes the code, later tries answer 429 until the window ends;
//!   - reset tokens get 5 tries per user (`reset-user:<user id>`) per 15 minutes on
//!     `/auth/users/reset-password/verify-otp`, then 429; the token is NOT deleted, so the code the user got
//!     still works on `/auth/password/reset`. The counter is cleared only by a successful reset;
//!   - both reset endpoints share 10 wrong codes per client address and 100 per instance per 15 minutes (then
//!     429). The client address comes from Vercel's proxy headers on Vercel (`VERCEL` set), else from the
//!     socket address when the server provides `ConnectInfo<SocketAddr>`, else one shared "unknown" bucket.
//!     Password reset codes are picked under a global lock and are unique across users.
//! * `/auth/password/send-otp` answers the generic 200 for an unknown email, as its Java comment intended (the
//!   Java service threw first, so it answered 500).
//! * `/auth/users/reset-password/send-otp` answers the same 200 (with a random, useless `session`) for an
//!   unknown email, so it doesn't reveal who is registered (Java: 500 "user not found"), and answers 400
//!   "verificationType is required" when the body has no `verificationType` (Java threw a
//!   NullPointerException after creating the token: 500). The frontend doesn't call this endpoint.
//! * Sign-in runs the same password check for an unknown email as for a known one (against a dummy hash), so
//!   the timing doesn't reveal who is registered; Argon2 work runs off the async workers.
//! * Empty emails/passwords are refused with 400 instead of being stored.
//! * On Vercel, email goes out before the response, with a 4-second limit (Java sent it `@Async`); on the local
//!   server it is sent in the background. A failed or slow send is logged and the request still succeeds.

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};

use axum::extract::{ConnectInfo, Path, State};
use axum::http::header::AUTHORIZATION;
use axum::http::{Extensions, HeaderMap, StatusCode};
use axum::response::Response;
use axum::routing::{get, patch, post};
use axum::Router;
use once_cell::sync::Lazy;
use rand::Rng;
use serde::{Deserialize, Serialize};

use crate::auth::{
    constant_time_eq, hash_password, issue_token, verify_password, AuthUser, CurrentUser,
    PasswordCheck,
};
use crate::db::Tx;
use crate::error::{accepted, api_response, created, ok, text, ApiResponse, AppError, AppResult};
use crate::extract::{JsonBody, QueryParams};
use crate::mail::mask;
use crate::models::{TwoFactorAuth, User, UserRole, VerificationType};
use crate::state::AppState;

/// This module's routes.
pub fn router() -> Router<AppState> {
    Router::new()
        // AuthController
        .route("/auth/signup", post(signup))
        .route("/auth/signin", post(signin))
        .route("/auth/two-factor/otp/{otp}", post(verify_sign_in_otp))
        // PasswordController
        .route("/auth/password/send-otp", post(password_send_otp))
        .route("/auth/password/reset", post(password_reset))
        // UserController
        .route(
            "/auth/users/reset-password/send-otp",
            post(reset_token_send_otp),
        )
        .route(
            "/auth/users/reset-password/verify-otp",
            patch(reset_token_verify_otp),
        )
        .route("/api/users/profile", get(profile))
        .route(
            "/api/users/verification/{verificationType}/send-otp",
            post(send_verification_otp),
        )
        .route(
            "/api/users/enable-two-factor/verify-otp/{otp}",
            patch(enable_two_factor),
        )
        .route("/api/users/disable-two-factor", patch(disable_two_factor))
}

// ---------------------------------------------------------------------------------------------------------------
// Request and response bodies
// ---------------------------------------------------------------------------------------------------------------

/// The sign-up / sign-in body (Java bound it to `User`; only these fields were read). No `Debug`: it holds a
/// password.
#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct UserBody {
    full_name: Option<String>,
    email: Option<String>,
    password: Option<String>,
}

/// `request/ForgotPasswordTokenRequest.java`.
#[derive(Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct ForgotPasswordTokenRequest {
    verification_type: Option<VerificationType>,
    send_to: Option<String>,
}

/// `request/ResetPasswordRequest.java`. No `Debug`: it holds a password.
#[derive(Default, Deserialize)]
#[serde(default)]
struct ResetPasswordRequest {
    otp: Option<String>,
    password: Option<String>,
}

/// `?id=...` (a two-factor session or a reset token id).
#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct IdQuery {
    id: Option<String>,
}

/// `response/AuthResponse.java`. Lombok's getter for `isTwoFactorAuthEnabled` made Jackson write
/// `twoFactorAuthEnabled`. Null fields are written, like Jackson. No `Debug`: it holds a token.
#[derive(Default, Serialize)]
struct AuthResponse {
    jwt: Option<String>,
    status: bool,
    message: Option<String>,
    #[serde(rename = "twoFactorAuthEnabled")]
    two_factor_auth_enabled: bool,
    session: Option<String>,
}

// ---------------------------------------------------------------------------------------------------------------
// Messages and limits
// ---------------------------------------------------------------------------------------------------------------

const OTP_LENGTH: usize = 6;
/// Tries per sign-in session, per user's verification code and per user's reset token in one window.
const MAX_CODE_ATTEMPTS: u32 = 5;
/// Wrong reset codes per client address (both reset endpoints) in one window before they answer 429.
const MAX_RESET_FAILURES_PER_CLIENT: u32 = 10;
/// Wrong reset codes per instance (both reset endpoints) in one window before they answer 429.
const MAX_RESET_FAILURES_GLOBAL: u32 = 100;
const RESET_GLOBAL_KEY: &str = "reset-global";
/// How long tries are remembered (renewed by each new try).
const FAILURE_WINDOW: Duration = Duration::from_secs(15 * 60);
/// Longest wait for the SMTP server before the request goes on without the email.
const EMAIL_TIMEOUT: Duration = Duration::from_secs(4);

const MSG_TWO_FACTOR_PENDING: &str = "Two Factor Auth is enabled. Please complete verification.";
const MSG_RESET_GENERIC: &str = "If your email is registered, you will receive an OTP.";
const MSG_RESET_SENT: &str = "Password reset OTP sent successfully.";
const MSG_RESET_SEND_FAILED: &str = "Failed to send OTP. Please try again later.";
const MSG_RESET_INVALID: &str = "The OTP is invalid or has expired.";
const MSG_RESET_DONE: &str = "Password has been updated successfully.";
const MSG_RESET_FAILED: &str = "An unexpected error occurred. Please try again.";
const MSG_RESET_EMPTY_PASSWORD: &str = "The new password can't be empty.";
const MSG_TOO_MANY: &str = "Too many attempts. Please try again later.";

fn bad_credentials() -> AppError {
    AppError::unauthorized("Invalid email or password")
}

/// 429 `{ message }` once a code's tries are used up.
fn too_many() -> AppError {
    AppError::status(StatusCode::TOO_MANY_REQUESTS, MSG_TOO_MANY)
}

/// True on Vercel (it sets `VERCEL=1` in every function).
fn on_vercel() -> bool {
    std::env::var("VERCEL").is_ok()
}

/// AuthController's "Invalid OTP" (a plain `Exception`: 500).
fn invalid_otp() -> AppError {
    AppError::server_error("Invalid OTP")
}

/// UserController's "wrong otp" (a plain `Exception`: 500).
fn wrong_otp() -> AppError {
    AppError::server_error("wrong otp")
}

/// Spring's 400 for a missing `@RequestParam String id`.
fn required_id(id: Option<String>) -> AppResult<String> {
    match id {
        Some(v) if !v.trim().is_empty() => Ok(v),
        _ => Err(AppError::bad_request(
            "Required parameter 'id' is not present.",
        )),
    }
}

/// A `{verificationType}` path value: exactly `EMAIL` or `MOBILE` (Spring's enum conversion); else 400.
fn parse_verification_type(raw: &str) -> AppResult<VerificationType> {
    match raw.trim() {
        "EMAIL" => Ok(VerificationType::Email),
        "MOBILE" => Ok(VerificationType::Mobile),
        _ => Err(AppError::bad_request(format!(
            "Invalid verification type: {}",
            raw.trim()
        ))),
    }
}

// ---------------------------------------------------------------------------------------------------------------
// Codes, email, guessing limits
// ---------------------------------------------------------------------------------------------------------------

/// `OtpUtils.generateOTP`: six random digits (from the OS-seeded CSPRNG).
fn generate_otp() -> String {
    let mut rng = rand::thread_rng();
    (0..OTP_LENGTH)
        .map(|_| char::from(b'0' + rng.gen_range(0..10u8)))
        .collect()
}

/// Compares a submitted code with the stored one; an empty stored code never matches.
fn code_matches(stored: &str, submitted: &str) -> bool {
    !stored.is_empty() && constant_time_eq(stored.as_bytes(), submitted.as_bytes())
}

const OTP_EMAIL_SUBJECT: &str = "verify your identity";

/// `EmailServiceImpl.sendVerificationOtpEmail`'s HTML (the code is digits only, so nothing needs escaping).
fn otp_email_html(otp: &str) -> String {
    format!(
        "<html>\
         <body style='font-family: sans-serif;'>\
         <h2>Hello!</h2>\
         <p>You've requested a one-time code to <strong>{OTP_EMAIL_SUBJECT}</strong>.</p>\
         <p style='font-size: 24px; font-weight: bold; background-color: #f2f2f2; padding: 10px; \
         border-radius: 5px; text-align: center;'>{otp}</p>\
         <p>This code is valid for <strong>10 minutes</strong>.</p>\
         <p>For your security, please <strong>do not share this code with anyone</strong>.</p>\
         <p>If you did not request this, you can safely ignore this email.</p>\
         <br>\
         <p>Thank you,</p>\
         <p>MetaTradeX-Uday</p>\
         </body>\
         </html>"
    )
}

/// Sends the code email, waiting at most `EMAIL_TIMEOUT`. A failure is logged and never fails the request.
async fn deliver_otp_email(state: &AppState, to: &str, html: &str) {
    match tokio::time::timeout(
        EMAIL_TIMEOUT,
        state.mailer.send_html(to, OTP_EMAIL_SUBJECT, html),
    )
    .await
    {
        Ok(Ok(())) => {}
        Ok(Err(e)) => {
            tracing::warn!(to = %mask(to), reason = %e.message(), "otp email not sent");
        }
        Err(_elapsed) => {
            tracing::warn!(to = %mask(to), "otp email not sent: the mail server took too long");
        }
    }
}

/// Emails a code. Like the Java `@Async` send, a failure is logged and never fails the request. On the local
/// server the send runs in the background (the response doesn't wait for SMTP); on Vercel it runs before the
/// response, because a function may be frozen once it has answered.
async fn send_otp_email(state: &AppState, to: &str, otp: &str) {
    if to.trim().is_empty() {
        tracing::warn!("otp email not sent: the user has no email address");
        return;
    }
    let html: String = otp_email_html(otp);
    if on_vercel() {
        deliver_otp_email(state, to, &html).await;
    } else {
        let state: AppState = state.clone();
        let to: String = to.to_string();
        tokio::spawn(async move {
            deliver_otp_email(&state, &to, &html).await;
        });
    }
}

/// Tries per key ("2fa:<session>", "verify:<user id>", "reset-user:<user id>", "reset-ip:<addr>",
/// "reset-global"): (window end, count). Per process: on Vercel each instance counts on its own.
struct Attempts {
    map: HashMap<String, (Instant, u32)>,
    next_sweep: Instant,
}

static ATTEMPTS: Lazy<Mutex<Attempts>> = Lazy::new(|| {
    Mutex::new(Attempts {
        map: HashMap::new(),
        next_sweep: Instant::now(),
    })
});

/// How often expired keys are dropped (one pass over the map).
const ATTEMPTS_SWEEP_EVERY: Duration = Duration::from_secs(60);

fn attempts_lock() -> MutexGuard<'static, Attempts> {
    ATTEMPTS.lock().unwrap_or_else(|p| p.into_inner())
}

/// Counts one more try for `key` and returns the new count, in one step under the lock (so parallel requests
/// each get their own number). Call it before comparing the code, with no `.await` in between.
fn take_attempt(key: &str) -> u32 {
    let mut guard = attempts_lock();
    let now = Instant::now();
    if now >= guard.next_sweep {
        guard.map.retain(|_, entry| entry.0 > now);
        guard.next_sweep = now + ATTEMPTS_SWEEP_EVERY;
    }
    let entry: &mut (Instant, u32) = guard.map.entry(key.to_string()).or_insert((now, 0));
    if entry.0 <= now {
        // The old window ended: start again.
        entry.1 = 0;
    }
    entry.1 = entry.1.saturating_add(1);
    entry.0 = now + FAILURE_WINDOW;
    entry.1
}

/// Takes back one try (the request turned out not to be a wrong guess).
fn give_back_attempt(key: &str) {
    let mut guard = attempts_lock();
    let now = Instant::now();
    let remove = match guard.map.get_mut(key) {
        Some(entry) if entry.0 > now && entry.1 > 1 => {
            entry.1 -= 1;
            false
        }
        Some(_) => true,
        None => false,
    };
    if remove {
        guard.map.remove(key);
    }
}

/// The current count for `key` (0 when unknown or expired).
#[cfg(test)]
fn attempts(key: &str) -> u32 {
    let guard = attempts_lock();
    match guard.map.get(key) {
        Some(entry) if entry.0 > Instant::now() => entry.1,
        _ => 0,
    }
}

fn clear_attempts(key: &str) {
    attempts_lock().map.remove(key);
}

/// Takes one try from the reset budgets (per client address and per instance). False, with nothing taken,
/// when either is used up.
fn take_reset_budget(client_key: &str) -> bool {
    let client_n = take_attempt(client_key);
    let global_n = take_attempt(RESET_GLOBAL_KEY);
    if client_n > MAX_RESET_FAILURES_PER_CLIENT || global_n > MAX_RESET_FAILURES_GLOBAL {
        give_back_reset_budget(client_key);
        return false;
    }
    true
}

/// Returns a reset try that was not a wrong code.
fn give_back_reset_budget(client_key: &str) {
    give_back_attempt(client_key);
    give_back_attempt(RESET_GLOBAL_KEY);
}

/// The caller's address: on Vercel from its proxy headers (Vercel overwrites them), elsewhere from the socket
/// (when the server provides `ConnectInfo<SocketAddr>`); "unknown" when neither is available.
fn client_ip(headers: &HeaderMap, extensions: &Extensions) -> String {
    let socket: Option<SocketAddr> = extensions
        .get::<ConnectInfo<SocketAddr>>()
        .map(|info| info.0);
    client_ip_from(headers, socket, on_vercel())
}

fn client_ip_from(headers: &HeaderMap, socket: Option<SocketAddr>, trust_proxy: bool) -> String {
    if trust_proxy {
        if let Some(v) = headers.get("x-real-ip").and_then(|v| v.to_str().ok()) {
            let v = v.trim();
            if !v.is_empty() {
                return v.to_string();
            }
        }
        if let Some(v) = headers.get("x-forwarded-for").and_then(|v| v.to_str().ok()) {
            if let Some(first) = v.split(',').next() {
                let first = first.trim();
                if !first.is_empty() {
                    return first.to_string();
                }
            }
        }
    }
    match socket {
        Some(addr) => addr.ip().to_string(),
        None => "unknown".to_string(),
    }
}

/// A hash of a throwaway password, checked when the email is unknown so sign-in timing reveals nothing.
static DUMMY_HASH: Lazy<String> =
    Lazy::new(|| hash_password("dummy-password-for-timing").unwrap_or_default());

/// Argon2 is CPU-heavy: hash off the async workers.
async fn hash_blocking(plain: String) -> AppResult<String> {
    match tokio::task::spawn_blocking(move || hash_password(&plain)).await {
        Ok(result) => result,
        Err(e) => Err(AppError::internal(format!("password hash task: {e}"))),
    }
}

/// Locks the user's row for the rest of the transaction, so one user's code changes run one at a time.
/// `FOR NO KEY UPDATE` does not block rows elsewhere that reference the user.
async fn lock_user(tx: &mut Tx, user_id: i64) -> AppResult<()> {
    sqlx::query("SELECT id FROM \"user\" WHERE id = $1 FOR NO KEY UPDATE")
        .bind(user_id)
        .execute(&mut **tx)
        .await?;
    Ok(())
}

// ---------------------------------------------------------------------------------------------------------------
// AuthController
// ---------------------------------------------------------------------------------------------------------------

/// `POST /auth/signup` → 201 `{ jwt, status: true, message: "Registration success", ... }`.
async fn signup(
    State(state): State<AppState>,
    JsonBody(body): JsonBody<UserBody>,
) -> AppResult<Response> {
    let email: String = body.email.unwrap_or_default();
    let password: String = body.password.unwrap_or_default();
    let full_name: Option<String> = body.full_name;
    if email.trim().is_empty() || password.is_empty() {
        return Err(AppError::bad_request("Email and password are required"));
    }

    let hash = hash_blocking(password).await?;

    let mut tx = state.db.begin().await?;
    // There is no unique index on "user".email: serialise sign-ups for the same address instead.
    sqlx::query("SELECT 1 FROM pg_advisory_xact_lock(hashtext($1))")
        .bind(&email)
        .execute(&mut *tx)
        .await?;
    if User::find_by_email(&mut *tx, &email).await?.is_some() {
        return Err(AppError::server_error(
            "Email is already used with another account",
        ));
    }
    let user = User::insert(
        &mut *tx,
        full_name.as_deref(),
        &email,
        &hash,
        UserRole::Customer,
    )
    .await?;
    // WatchlistServiceImpl.createWatchList
    sqlx::query("INSERT INTO watch_list (id, user_id) VALUES (nextval('watch_list_seq'), $1)")
        .bind(user.id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;

    let jwt = issue_token(&state.cfg, user.email_str(), "")?;
    tracing::info!(user_id = user.id, "user signed up");
    Ok(created(AuthResponse {
        jwt: Some(jwt),
        status: true,
        message: Some("Registration success".to_string()),
        two_factor_auth_enabled: false,
        session: None,
    }))
}

/// `POST /auth/signin` → 200 `{ jwt, status: true, message: "Login success" }`, or, with two-factor
/// authentication on, 202 `{ jwt: null, twoFactorAuthEnabled: true, session }` and a code by email.
async fn signin(
    State(state): State<AppState>,
    JsonBody(body): JsonBody<UserBody>,
) -> AppResult<Response> {
    let email: String = body.email.unwrap_or_default();
    let password: String = body.password.unwrap_or_default();
    if email.is_empty() || password.is_empty() {
        return Err(bad_credentials());
    }

    let found: Option<User> = {
        let pool = state.db.pool().await?;
        User::find_by_email(pool, &email).await?
    };
    // The stored value to check against; an unknown email (or a user without a password) is checked against a
    // dummy hash, so the answer takes as long as for a registered email.
    let stored: Option<String> = found
        .as_ref()
        .and_then(|u| u.password.clone())
        .filter(|p| !p.is_empty());
    let check: PasswordCheck = {
        let stored = stored.clone();
        let plain: String = password.clone();
        tokio::task::spawn_blocking(move || match stored {
            Some(s) => verify_password(&s, &plain),
            None => {
                let _ = verify_password(DUMMY_HASH.as_str(), &plain);
                PasswordCheck::Mismatch
            }
        })
        .await
        .map_err(|e| AppError::internal(format!("password check task: {e}")))?
    };
    let user: User = match (found, stored) {
        (Some(u), Some(stored)) => match check {
            PasswordCheck::Match => u,
            PasswordCheck::MatchLegacy => {
                // A legacy plain-text password: replace it with its hash (only if the row still holds it).
                let hash = hash_blocking(password.clone()).await?;
                let pool = state.db.pool().await?;
                sqlx::query("UPDATE \"user\" SET password = $1 WHERE id = $2 AND password = $3")
                    .bind(&hash)
                    .bind(u.id)
                    .bind(&stored)
                    .execute(pool)
                    .await?;
                tracing::info!(user_id = u.id, "upgraded a legacy password to a hash");
                u
            }
            PasswordCheck::Mismatch => return Err(bad_credentials()),
        },
        _ => return Err(bad_credentials()),
    };

    let jwt = issue_token(&state.cfg, user.email_str(), "")?;

    if user.two_factor_auth.is_enabled {
        let otp = generate_otp();
        let session = uuid::Uuid::new_v4().to_string();
        // TwoFactorOtpService: drop the user's old code, store the new one with the token it unlocks.
        let mut tx = state.db.begin().await?;
        lock_user(&mut tx, user.id).await?;
        sqlx::query("DELETE FROM two_factor_otp WHERE user_id = $1")
            .bind(user.id)
            .execute(&mut *tx)
            .await?;
        sqlx::query("INSERT INTO two_factor_otp (id, jwt, otp, user_id) VALUES ($1, $2, $3, $4)")
            .bind(&session)
            .bind(&jwt)
            .bind(&otp)
            .bind(user.id)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;

        // Java mailed the address the user signed in with (the same as the stored one).
        send_otp_email(&state, &email, &otp).await;

        return Ok(accepted(AuthResponse {
            jwt: None,
            status: false,
            message: Some(MSG_TWO_FACTOR_PENDING.to_string()),
            two_factor_auth_enabled: true,
            session: Some(session),
        }));
    }

    Ok(ok(AuthResponse {
        jwt: Some(jwt),
        status: true,
        message: Some("Login success".to_string()),
        two_factor_auth_enabled: false,
        session: None,
    }))
}

/// `POST /auth/two-factor/otp/{otp}?id=<session>` → 200 with the token stored at sign-in; 500 "Invalid OTP".
async fn verify_sign_in_otp(
    State(state): State<AppState>,
    Path(otp): Path<String>,
    QueryParams(query): QueryParams<IdQuery>,
) -> AppResult<Response> {
    let session = required_id(query.id)?;
    let attempts_key = format!("2fa:{session}");
    // Count the try before anything is awaited, so parallel guesses can't all be compared.
    let attempt = take_attempt(&attempts_key);
    if attempt > MAX_CODE_ATTEMPTS {
        return Err(too_many());
    }
    let pool = state.db.pool().await?;

    let row: Option<(String, Option<String>, Option<String>)> =
        sqlx::query_as::<_, (String, Option<String>, Option<String>)>(
            "SELECT id, otp, jwt FROM two_factor_otp WHERE id = $1",
        )
        .bind(&session)
        .fetch_optional(pool)
        .await?;
    let (row_id, stored_otp, jwt) = match row {
        Some(r) => r,
        None => {
            // Nothing to guess; session ids are random and never reused, so don't keep the key around.
            clear_attempts(&attempts_key);
            return Err(invalid_otp());
        }
    };
    let stored_otp: String = stored_otp.unwrap_or_default();

    if !code_matches(&stored_otp, &otp) {
        if attempt >= MAX_CODE_ATTEMPTS {
            // The key stays, so later tries answer 429 until the window ends.
            sqlx::query("DELETE FROM two_factor_otp WHERE id = $1")
                .bind(&row_id)
                .execute(pool)
                .await?;
            tracing::warn!("two-factor code deleted after too many wrong tries");
        }
        return Err(invalid_otp());
    }

    // Use the code once: only the request that deletes it gets the token.
    let deleted = sqlx::query("DELETE FROM two_factor_otp WHERE id = $1 AND otp = $2")
        .bind(&row_id)
        .bind(&stored_otp)
        .execute(pool)
        .await?
        .rows_affected();
    if deleted == 0 {
        return Err(invalid_otp());
    }
    clear_attempts(&attempts_key);

    Ok(ok(AuthResponse {
        jwt,
        status: true,
        message: Some("Two Factor Authentication verified successfully.".to_string()),
        two_factor_auth_enabled: true,
        session: None,
    }))
}

// ---------------------------------------------------------------------------------------------------------------
// Password reset tokens (ForgotPasswordImpl)
// ---------------------------------------------------------------------------------------------------------------

/// A `forgot_password_token` row's id and code.
struct ResetToken {
    id: String,
    otp: String,
}

/// A six-digit code no other user's reset token holds (so `/auth/password/reset`, which finds the token by its
/// code alone, can never match two users).
async fn unique_reset_otp(tx: &mut Tx, user_id: i64) -> AppResult<String> {
    for _ in 0..8 {
        let otp = generate_otp();
        let taken: Option<i32> = sqlx::query_scalar::<_, i32>(
            "SELECT 1 FROM forgot_password_token \
             WHERE otp = $1 AND (user_id IS NULL OR user_id <> $2) LIMIT 1",
        )
        .bind(&otp)
        .bind(user_id)
        .fetch_optional(&mut **tx)
        .await?;
        if taken.is_none() {
            return Ok(otp);
        }
    }
    Err(AppError::internal(
        "could not pick a unique password reset code",
    ))
}

/// The user's reset token (id, code), if any.
async fn find_reset_token(
    tx: &mut Tx,
    user_id: i64,
) -> AppResult<Option<(String, Option<String>)>> {
    let row: Option<(String, Option<String>)> = sqlx::query_as::<_, (String, Option<String>)>(
        "SELECT id, otp FROM forgot_password_token WHERE user_id = $1",
    )
    .bind(user_id)
    .fetch_optional(&mut **tx)
    .await?;
    Ok(row)
}

/// `ForgotPasswordImpl.createToken`: a new code on the user's existing token (its type and address stay), or a
/// new token (random UUID id) with the type and address given. With `reuse_code`, an existing token's code is
/// kept as it is (UserController's send-otp: `findByUser`, `createToken` only when there is none).
async fn issue_reset_token(
    state: &AppState,
    user_id: i64,
    verification_type: Option<VerificationType>,
    send_to: Option<&str>,
    reuse_code: bool,
) -> AppResult<ResetToken> {
    let mut tx = state.db.begin().await?;
    lock_user(&mut tx, user_id).await?;
    // Serialise code picking across users too, so two users can't pick the same free code at once.
    sqlx::query("SELECT 1 FROM pg_advisory_xact_lock(hashtext('forgot_password_token.otp'))")
        .execute(&mut *tx)
        .await?;
    let existing = find_reset_token(&mut tx, user_id).await?;

    let token = match existing {
        Some((id, Some(otp))) if reuse_code && !otp.is_empty() => ResetToken { id, otp },
        Some((id, _)) => {
            let otp = unique_reset_otp(&mut tx, user_id).await?;
            sqlx::query("UPDATE forgot_password_token SET otp = $1 WHERE id = $2")
                .bind(&otp)
                .bind(&id)
                .execute(&mut *tx)
                .await?;
            ResetToken { id, otp }
        }
        None => {
            let otp = unique_reset_otp(&mut tx, user_id).await?;
            let id = uuid::Uuid::new_v4().to_string();
            sqlx::query(
                "INSERT INTO forgot_password_token (id, otp, send_to, verification_type, user_id) \
                 VALUES ($1, $2, $3, $4, $5)",
            )
            .bind(&id)
            .bind(&otp)
            .bind(send_to)
            .bind(verification_type.map(|v| v.ordinal()))
            .bind(user_id)
            .execute(&mut *tx)
            .await?;
            ResetToken { id, otp }
        }
    };
    tx.commit().await?;
    Ok(token)
}

/// Sets a new password and deletes the reset token in one transaction. False when the token was already used
/// (or its code changed) in the meantime.
async fn consume_reset_token(
    state: &AppState,
    token_id: &str,
    otp: &str,
    user_id: i64,
    new_password_hash: &str,
) -> AppResult<bool> {
    let mut tx = state.db.begin().await?;
    let deleted = sqlx::query("DELETE FROM forgot_password_token WHERE id = $1 AND otp = $2")
        .bind(token_id)
        .bind(otp)
        .execute(&mut *tx)
        .await?
        .rows_affected();
    if deleted == 0 {
        return Ok(false);
    }
    User::set_password(&mut *tx, user_id, new_password_hash).await?;
    tx.commit().await?;
    clear_attempts(&format!("reset-user:{user_id}"));
    tracing::info!(user_id, "password reset");
    Ok(true)
}

// ---------------------------------------------------------------------------------------------------------------
// PasswordController
// ---------------------------------------------------------------------------------------------------------------

/// `POST /auth/password/send-otp` `{ sendTo, verificationType }` → 200 ApiResponse; failures → 500
/// `{ message: "Failed to send OTP. Please try again later.", status: false }`.
async fn password_send_otp(
    State(state): State<AppState>,
    JsonBody(req): JsonBody<ForgotPasswordTokenRequest>,
) -> Response {
    match password_send_otp_inner(&state, req).await {
        Ok(res) => res,
        Err(e) => {
            tracing::error!(error = %e, "error sending password reset OTP");
            api_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                MSG_RESET_SEND_FAILED,
                false,
            )
        }
    }
}

async fn password_send_otp_inner(
    state: &AppState,
    req: ForgotPasswordTokenRequest,
) -> AppResult<Response> {
    let send_to: String = req.send_to.unwrap_or_default();
    let user = if send_to.is_empty() {
        None
    } else {
        let pool = state.db.pool().await?;
        User::find_by_email(pool, &send_to).await?
    };
    let user = match user {
        Some(u) => u,
        // The same answer as for a registered address, so the endpoint doesn't reveal who has an account.
        None => return Ok(api_response(StatusCode::OK, MSG_RESET_GENERIC, true)),
    };

    let token = issue_reset_token(
        state,
        user.id,
        req.verification_type,
        Some(send_to.as_str()),
        false,
    )
    .await?;
    send_otp_email(state, user.email_str(), &token.otp).await;
    Ok(api_response(StatusCode::OK, MSG_RESET_SENT, true))
}

/// `POST /auth/password/reset` `{ otp, password }` → 200 ApiResponse; unknown code → 400; failures → 500.
async fn password_reset(
    State(state): State<AppState>,
    headers: HeaderMap,
    extensions: Extensions,
    JsonBody(req): JsonBody<ResetPasswordRequest>,
) -> Response {
    let client_key = format!("reset-ip:{}", client_ip(&headers, &extensions));
    match password_reset_inner(&state, &client_key, req).await {
        Ok(res) => res,
        Err(e) => {
            tracing::error!(error = %e, "error resetting password");
            api_response(StatusCode::INTERNAL_SERVER_ERROR, MSG_RESET_FAILED, false)
        }
    }
}

async fn password_reset_inner(
    state: &AppState,
    client_key: &str,
    req: ResetPasswordRequest,
) -> AppResult<Response> {
    let otp: String = req.otp.unwrap_or_default();
    let password: String = req.password.unwrap_or_default();
    if password.is_empty() {
        return Ok(api_response(
            StatusCode::BAD_REQUEST,
            MSG_RESET_EMPTY_PASSWORD,
            false,
        ));
    }
    if otp.is_empty() {
        return Ok(api_response(
            StatusCode::BAD_REQUEST,
            MSG_RESET_INVALID,
            false,
        ));
    }

    // Count the try before anything is awaited (given back below unless the code was wrong).
    if !take_reset_budget(client_key) {
        return Ok(api_response(
            StatusCode::TOO_MANY_REQUESTS,
            MSG_TOO_MANY,
            false,
        ));
    }

    // ForgotPasswordRepository.findByOtp. Codes are unique across users; if two ever matched, refuse.
    let matches: Vec<(String, Option<i64>)> = {
        let pool = state.db.pool().await?;
        sqlx::query_as::<_, (String, Option<i64>)>(
            "SELECT id, user_id FROM forgot_password_token WHERE otp = $1 LIMIT 2",
        )
        .bind(&otp)
        .fetch_all(pool)
        .await?
    };
    let (token_id, user_id) = match matches.as_slice() {
        [(id, Some(user_id))] => (id.clone(), *user_id),
        // A wrong code: the try stays counted.
        _ => {
            return Ok(api_response(
                StatusCode::BAD_REQUEST,
                MSG_RESET_INVALID,
                false,
            ))
        }
    };
    // The code was right: it was not a wrong guess.
    give_back_reset_budget(client_key);

    let hash = hash_blocking(password).await?;
    if !consume_reset_token(state, &token_id, &otp, user_id, &hash).await? {
        return Ok(api_response(
            StatusCode::BAD_REQUEST,
            MSG_RESET_INVALID,
            false,
        ));
    }
    Ok(api_response(StatusCode::OK, MSG_RESET_DONE, true))
}

// ---------------------------------------------------------------------------------------------------------------
// UserController
// ---------------------------------------------------------------------------------------------------------------

/// `GET /api/users/profile` → the user (no password).
async fn profile(CurrentUser(user): CurrentUser) -> Response {
    ok(user)
}

/// `POST /api/users/verification/{verificationType}/send-otp` → 200 "verification otp sent successfully".
/// Reuses the user's pending code if there is one (whatever its type), like the Java code.
async fn send_verification_otp(
    auth: AuthUser,
    State(state): State<AppState>,
    Path(raw_type): Path<String>,
) -> AppResult<Response> {
    let verification_type = parse_verification_type(&raw_type)?;
    let user = auth.load(&state).await?;

    let mut tx = state.db.begin().await?;
    lock_user(&mut tx, user.id).await?;
    let existing: Option<Option<String>> = sqlx::query_scalar::<_, Option<String>>(
        "SELECT otp FROM verification_code WHERE user_id = $1",
    )
    .bind(user.id)
    .fetch_optional(&mut *tx)
    .await?;
    let otp = match existing.flatten().filter(|o| !o.is_empty()) {
        Some(o) => o,
        None => {
            // VerificationCodeServiceImpl.sendVerificationCode (email/mobile are left null, as in Java).
            let otp = generate_otp();
            sqlx::query("DELETE FROM verification_code WHERE user_id = $1")
                .bind(user.id)
                .execute(&mut *tx)
                .await?;
            sqlx::query(
                "INSERT INTO verification_code (id, email, mobile, otp, verification_type, user_id) \
                 VALUES (nextval('verification_code_seq'), NULL, NULL, $1, $2, $3)",
            )
            .bind(&otp)
            .bind(verification_type.ordinal())
            .bind(user.id)
            .execute(&mut *tx)
            .await?;
            otp
        }
    };
    tx.commit().await?;

    if verification_type == VerificationType::Email {
        send_otp_email(&state, user.email_str(), &otp).await;
    }
    Ok(text(StatusCode::OK, "verification otp sent successfully"))
}

/// `PATCH /api/users/enable-two-factor/verify-otp/{otp}` → 200 the user with two-factor on; 500 "wrong otp".
async fn enable_two_factor(
    auth: AuthUser,
    State(state): State<AppState>,
    Path(otp): Path<String>,
) -> AppResult<Response> {
    let mut user = auth.load(&state).await?;
    let attempts_key = format!("verify:{}", user.id);
    // Count the try before anything else is awaited, so parallel guesses can't all be compared. The key is
    // only cleared by a success: asking for a new code doesn't give more tries within the window.
    let attempt = take_attempt(&attempts_key);
    if attempt > MAX_CODE_ATTEMPTS {
        return Err(too_many());
    }

    let row: Option<(i64, Option<String>, Option<i16>)> = {
        let pool = state.db.pool().await?;
        sqlx::query_as::<_, (i64, Option<String>, Option<i16>)>(
            "SELECT id, otp, verification_type FROM verification_code WHERE user_id = $1",
        )
        .bind(user.id)
        .fetch_optional(pool)
        .await?
    };
    let (code_id, stored_otp, raw_type) = match row {
        Some(r) => r,
        None => return Err(AppError::server_error("verification code not found")),
    };
    let stored_otp: String = stored_otp.unwrap_or_default();

    if !code_matches(&stored_otp, &otp) {
        if attempt >= MAX_CODE_ATTEMPTS {
            let pool = state.db.pool().await?;
            sqlx::query("DELETE FROM verification_code WHERE id = $1")
                .bind(code_id)
                .execute(pool)
                .await?;
            tracing::warn!(
                user_id = user.id,
                "verification code deleted after too many wrong tries"
            );
        }
        return Err(wrong_otp());
    }

    // UserServiceImpl.enableTwoFactorAuthentication: on, codes go to the code's channel.
    let verification_type =
        VerificationType::from_ordinal(raw_type).unwrap_or(VerificationType::Email);
    let mut tx = state.db.begin().await?;
    let deleted = sqlx::query("DELETE FROM verification_code WHERE id = $1 AND otp = $2")
        .bind(code_id)
        .bind(&stored_otp)
        .execute(&mut *tx)
        .await?
        .rows_affected();
    if deleted == 0 {
        return Err(wrong_otp());
    }
    User::set_two_factor(&mut *tx, user.id, true, Some(verification_type)).await?;
    tx.commit().await?;
    clear_attempts(&attempts_key);

    user.two_factor_auth = TwoFactorAuth {
        send_to: Some(verification_type),
        is_enabled: true,
    };
    Ok(ok(user))
}

/// `PATCH /api/users/disable-two-factor` → 200 "Two-Factor Authentication has been disabled." (the channel is
/// kept, like Java).
async fn disable_two_factor(
    CurrentUser(user): CurrentUser,
    State(state): State<AppState>,
) -> AppResult<Response> {
    let pool = state.db.pool().await?;
    User::set_two_factor(pool, user.id, false, user.two_factor_auth.send_to).await?;
    Ok(text(
        StatusCode::OK,
        "Two-Factor Authentication has been disabled.",
    ))
}

/// `POST /auth/users/reset-password/send-otp` `{ sendTo, verificationType }` → 200 AuthResponse with the token
/// id as `session`. An unknown email gets the same 200 with a random `session` that matches no token (Java: 500
/// "user not found"), so the endpoint doesn't reveal who is registered; a missing `verificationType` is 400
/// (Java: a NullPointerException, 500). The frontend uses `/auth/password/send-otp` instead.
async fn reset_token_send_otp(
    State(state): State<AppState>,
    JsonBody(req): JsonBody<ForgotPasswordTokenRequest>,
) -> AppResult<Response> {
    let verification_type: VerificationType = match req.verification_type {
        Some(v) => v,
        None => return Err(AppError::bad_request("verificationType is required")),
    };
    let send_to: String = req.send_to.unwrap_or_default();
    let user = if send_to.is_empty() {
        None
    } else {
        let pool = state.db.pool().await?;
        User::find_by_email(pool, &send_to).await?
    };

    let session: String = match user {
        Some(user) => {
            let token = issue_reset_token(
                &state,
                user.id,
                Some(verification_type),
                Some(send_to.as_str()),
                true,
            )
            .await?;
            if verification_type == VerificationType::Email {
                send_otp_email(&state, user.email_str(), &token.otp).await;
            }
            token.id
        }
        None => uuid::Uuid::new_v4().to_string(),
    };

    Ok(ok(AuthResponse {
        jwt: None,
        status: false,
        message: Some("Password reset otp sent successfully".to_string()),
        two_factor_auth_enabled: false,
        session: Some(session),
    }))
}

/// `PATCH /auth/users/reset-password/verify-otp?id=<token>` `{ otp, password }` (an `Authorization` header must
/// be present, as Java's `@RequestHeader` required; it is not checked) → 202
/// `{ message: "password update successfully", status: false }`; 500 "wrong otp"; 429 once the user's tries
/// or the reset budgets are used up (the token is kept, so `/auth/password/reset` still works).
async fn reset_token_verify_otp(
    State(state): State<AppState>,
    headers: HeaderMap,
    extensions: Extensions,
    QueryParams(query): QueryParams<IdQuery>,
    JsonBody(req): JsonBody<ResetPasswordRequest>,
) -> AppResult<Response> {
    let token_id = required_id(query.id)?;
    if !headers.contains_key(AUTHORIZATION) {
        return Err(AppError::bad_request(
            "Required header 'Authorization' is not present.",
        ));
    }
    let otp: String = req.otp.unwrap_or_default();
    let password: String = req.password.unwrap_or_default();

    // Count the try against the shared reset budgets before anything is awaited.
    let client_key = format!("reset-ip:{}", client_ip(&headers, &extensions));
    if !take_reset_budget(&client_key) {
        return Err(too_many());
    }

    let row: Option<(String, Option<String>, Option<i64>)> = {
        let pool = state.db.pool().await?;
        sqlx::query_as::<_, (String, Option<String>, Option<i64>)>(
            "SELECT id, otp, user_id FROM forgot_password_token WHERE id = $1",
        )
        .bind(&token_id)
        .fetch_optional(pool)
        .await?
    };
    let (row_id, stored_otp, user_id) = match row {
        Some((id, otp, Some(user_id))) => (id, otp.unwrap_or_default(), user_id),
        _ => return Err(wrong_otp()),
    };

    // Count the try against the user before comparing (no `.await` in between). The key is per user, not per
    // token, and only a successful reset clears it, so asking for a new token gives no extra tries.
    let user_key = format!("reset-user:{user_id}");
    if take_attempt(&user_key) > MAX_CODE_ATTEMPTS {
        give_back_reset_budget(&client_key);
        return Err(too_many());
    }
    if !code_matches(&stored_otp, &otp) {
        return Err(wrong_otp());
    }
    // The code was right: it was not a wrong guess.
    give_back_reset_budget(&client_key);
    if password.is_empty() {
        return Err(AppError::bad_request(MSG_RESET_EMPTY_PASSWORD));
    }

    let hash = hash_blocking(password).await?;
    // Clears the user's tries on success.
    if !consume_reset_token(&state, &row_id, &stored_otp, user_id, &hash).await? {
        return Err(wrong_otp());
    }
    Ok(accepted(ApiResponse::new(
        "password update successfully",
        false,
    )))
}

// ---------------------------------------------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    use std::sync::Arc;

    use axum::body::Body;
    use axum::http::header::CONTENT_TYPE;
    use axum::http::{Method, Request};
    use serde_json::{json, Value};
    use tower::ServiceExt;

    use crate::config::Config;
    use crate::market::mock::MockMarket;

    fn test_state() -> AppState {
        AppState::with_market(Config::for_tests(), Arc::new(MockMarket::new()))
    }

    fn test_token(email: &str) -> String {
        issue_token(&Config::for_tests(), email, "").unwrap()
    }

    /// Calls the whole app; returns the status and the body (JSON, or a JSON string for text bodies).
    async fn call(
        app: &Router,
        method: Method,
        uri: &str,
        token: Option<&str>,
        body: Option<Value>,
    ) -> (StatusCode, Value) {
        let mut builder = Request::builder().method(method).uri(uri);
        // Without VERCEL set, every call shares the "unknown" reset bucket (10 wrong codes per 15 minutes per
        // test process): the database tests below use 6 of them.
        if let Some(t) = token {
            builder = builder.header(AUTHORIZATION, format!("Bearer {t}"));
        }
        let request = match body {
            Some(v) => builder
                .header(CONTENT_TYPE, "application/json")
                .body(Body::from(v.to_string()))
                .unwrap(),
            None => builder.body(Body::empty()).unwrap(),
        };
        let res = app.clone().oneshot(request).await.unwrap();
        let status = res.status();
        let bytes = axum::body::to_bytes(res.into_body(), 1 << 20)
            .await
            .unwrap();
        let text = String::from_utf8_lossy(&bytes).to_string();
        let value = serde_json::from_str::<Value>(&text).unwrap_or(Value::String(text));
        (status, value)
    }

    // ---- pure logic -------------------------------------------------------------------------------------------

    #[test]
    fn otps_are_six_digits() {
        for _ in 0..200 {
            let otp = generate_otp();
            assert_eq!(otp.len(), 6);
            assert!(otp.chars().all(|c| c.is_ascii_digit()), "{otp}");
        }
    }

    #[test]
    fn codes_compare_exactly_and_never_match_empty() {
        assert!(code_matches("123456", "123456"));
        assert!(!code_matches("123456", "123457"));
        assert!(!code_matches("123456", "12345"));
        assert!(!code_matches("", ""));
    }

    #[test]
    fn auth_response_json_matches_jackson() {
        let login = serde_json::to_value(AuthResponse {
            jwt: Some("t".to_string()),
            status: true,
            message: Some("Login success".to_string()),
            two_factor_auth_enabled: false,
            session: None,
        })
        .unwrap();
        assert_eq!(
            login,
            json!({
                "jwt": "t",
                "status": true,
                "message": "Login success",
                "twoFactorAuthEnabled": false,
                "session": null
            })
        );

        let pending = serde_json::to_value(AuthResponse {
            jwt: None,
            status: false,
            message: Some(MSG_TWO_FACTOR_PENDING.to_string()),
            two_factor_auth_enabled: true,
            session: Some("abc".to_string()),
        })
        .unwrap();
        assert_eq!(pending["jwt"], Value::Null);
        assert_eq!(pending["twoFactorAuthEnabled"], json!(true));
        assert_eq!(pending["session"], json!("abc"));
    }

    #[test]
    fn request_bodies_read_like_jackson() {
        let r: ForgotPasswordTokenRequest =
            serde_json::from_str(r#"{"sendTo":"ada@example.com","verificationType":"EMAIL"}"#)
                .unwrap();
        assert_eq!(r.send_to.as_deref(), Some("ada@example.com"));
        assert_eq!(r.verification_type, Some(VerificationType::Email));

        let empty: ForgotPasswordTokenRequest = serde_json::from_str("{}").unwrap();
        assert!(empty.send_to.is_none() && empty.verification_type.is_none());

        assert!(serde_json::from_str::<ForgotPasswordTokenRequest>(
            r#"{"verificationType":"SMS"}"#
        )
        .is_err());

        // The sign-up body is Java's User: unknown fields (role, twoFactorAuth, ...) are ignored.
        let u: UserBody = serde_json::from_str(
            r#"{"fullName":"Ada","email":"a@b.c","password":"pw","role":"ROLE_ADMIN"}"#,
        )
        .unwrap();
        assert_eq!(u.full_name.as_deref(), Some("Ada"));
        assert_eq!(u.email.as_deref(), Some("a@b.c"));
        assert_eq!(u.password.as_deref(), Some("pw"));
    }

    #[test]
    fn verification_types_parse_like_spring() {
        assert_eq!(
            parse_verification_type("EMAIL").unwrap(),
            VerificationType::Email
        );
        assert_eq!(
            parse_verification_type("MOBILE").unwrap(),
            VerificationType::Mobile
        );
        assert_eq!(
            parse_verification_type("email").unwrap_err().status_code(),
            StatusCode::BAD_REQUEST
        );
    }

    #[test]
    fn attempts_count_give_back_and_clear() {
        let key = format!("test:{}", uuid::Uuid::new_v4());
        assert_eq!(attempts(&key), 0);
        assert_eq!(take_attempt(&key), 1);
        assert_eq!(take_attempt(&key), 2);
        assert_eq!(attempts(&key), 2);
        give_back_attempt(&key);
        assert_eq!(attempts(&key), 1);
        give_back_attempt(&key);
        assert_eq!(attempts(&key), 0);
        assert_eq!(take_attempt(&key), 1);
        clear_attempts(&key);
        assert_eq!(attempts(&key), 0);
    }

    #[test]
    fn parallel_tries_each_get_their_own_number() {
        let key = format!("test:{}", uuid::Uuid::new_v4());
        let handles: Vec<std::thread::JoinHandle<u32>> = (0..20)
            .map(|_| {
                let key = key.clone();
                std::thread::spawn(move || take_attempt(&key))
            })
            .collect();
        let mut numbers: Vec<u32> = handles.into_iter().map(|h| h.join().unwrap()).collect();
        numbers.sort_unstable();
        assert_eq!(numbers, (1..=20).collect::<Vec<u32>>());
        clear_attempts(&key);
    }

    #[test]
    fn client_address_trusts_proxy_headers_only_on_vercel() {
        let mut h = HeaderMap::new();
        let socket: SocketAddr = "192.0.2.9:51000".parse().unwrap();
        assert_eq!(client_ip_from(&h, None, true), "unknown");
        assert_eq!(client_ip_from(&h, Some(socket), false), "192.0.2.9");
        h.insert("x-forwarded-for", "203.0.113.7, 10.0.0.1".parse().unwrap());
        assert_eq!(client_ip_from(&h, None, true), "203.0.113.7");
        h.insert("x-real-ip", "198.51.100.2".parse().unwrap());
        assert_eq!(client_ip_from(&h, Some(socket), true), "198.51.100.2");
        // Off Vercel the headers are the client's own: ignored.
        assert_eq!(client_ip_from(&h, Some(socket), false), "192.0.2.9");
        assert_eq!(client_ip_from(&h, None, false), "unknown");
    }

    #[test]
    fn the_email_carries_the_code() {
        let html = otp_email_html("042917");
        assert!(html.contains("042917"));
        assert!(html.starts_with("<html>"));
    }

    #[test]
    fn missing_ids_are_400() {
        assert!(required_id(Some("abc".to_string())).is_ok());
        assert_eq!(
            required_id(None).unwrap_err().status_code(),
            StatusCode::BAD_REQUEST
        );
        assert!(required_id(Some(" ".to_string())).is_err());
    }

    // ---- HTTP, without a database -----------------------------------------------------------------------------

    #[tokio::test]
    async fn protected_routes_need_a_token() {
        let app = crate::app(test_state());
        let (status, body) = call(&app, Method::GET, "/api/users/profile", None, None).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
        assert!(body["message"].is_string());

        let (status, _) = call(
            &app,
            Method::PATCH,
            "/api/users/disable-two-factor",
            Some("not-a-jwt"),
            Some(json!({})),
        )
        .await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn bad_input_is_400_before_the_database() {
        let app = crate::app(test_state());

        let res = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri("/auth/signin")
                    .header(CONTENT_TYPE, "application/json")
                    .body(Body::from("{not json"))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::BAD_REQUEST);

        let (status, _) = call(
            &app,
            Method::POST,
            "/auth/signup",
            None,
            Some(json!({ "fullName": "Ada", "password": "pw" })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);

        let (status, body) = call(
            &app,
            Method::POST,
            "/auth/two-factor/otp/123456",
            None,
            None,
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(
            body["message"],
            json!("Required parameter 'id' is not present.")
        );

        let token = test_token("nobody@example.com");
        let (status, _) = call(
            &app,
            Method::POST,
            "/api/users/verification/SMS/send-otp",
            Some(&token),
            Some(json!({})),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);

        let (status, _) = call(
            &app,
            Method::PATCH,
            "/auth/users/reset-password/verify-otp?id=abc",
            None,
            Some(json!({ "otp": "123456", "password": "pw" })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);

        let (status, body) = call(
            &app,
            Method::POST,
            "/auth/password/reset",
            None,
            Some(json!({ "otp": "123456", "password": "" })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(
            body,
            json!({ "message": MSG_RESET_EMPTY_PASSWORD, "status": false })
        );
    }

    // ---- HTTP with Postgres (skipped when DATABASE_URL is unset) ---------------------------------------------

    fn has_database() -> bool {
        if std::env::var("DATABASE_URL").is_err() {
            eprintln!("skipped: DATABASE_URL not set");
            return false;
        }
        true
    }

    fn unique_email() -> String {
        format!("auth-{}@example.com", uuid::Uuid::new_v4().simple())
    }

    async fn sign_up(app: &Router, email: &str, password: &str) -> String {
        let (status, body) = call(
            app,
            Method::POST,
            "/auth/signup",
            None,
            Some(json!({ "fullName": "Ada Tester", "email": email, "password": password })),
        )
        .await;
        assert_eq!(status, StatusCode::CREATED, "{body}");
        assert_eq!(body["status"], json!(true));
        assert_eq!(body["message"], json!("Registration success"));
        assert_eq!(body["twoFactorAuthEnabled"], json!(false));
        body["jwt"].as_str().unwrap().to_string()
    }

    async fn sign_in(app: &Router, email: &str, password: &str) -> (StatusCode, Value) {
        call(
            app,
            Method::POST,
            "/auth/signin",
            None,
            Some(json!({ "email": email, "password": password })),
        )
        .await
    }

    #[tokio::test]
    async fn sign_up_sign_in_profile() {
        if !has_database() {
            return;
        }
        let state = test_state();
        let app = crate::app(state.clone());
        let email = unique_email();

        let jwt = sign_up(&app, &email, "first-pass").await;

        let (status, me) = call(&app, Method::GET, "/api/users/profile", Some(&jwt), None).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(me["email"], json!(email));
        assert_eq!(me["fullName"], json!("Ada Tester"));
        assert_eq!(me["role"], json!("ROLE_CUSTOMER"));
        assert_eq!(me["twoFactorAuth"]["enabled"], json!(false));
        assert!(me.get("password").is_none());

        // The stored password is a hash, and a watch list exists.
        let pool = state.db.pool().await.unwrap();
        let stored: Option<String> = sqlx::query_scalar::<_, Option<String>>(
            "SELECT password FROM \"user\" WHERE email = $1",
        )
        .bind(&email)
        .fetch_one(pool)
        .await
        .unwrap();
        assert!(stored.unwrap().starts_with("$argon2"));
        let lists: i64 = sqlx::query_scalar::<_, i64>(
            "SELECT count(*) FROM watch_list w JOIN \"user\" u ON u.id = w.user_id WHERE u.email = $1",
        )
        .bind(&email)
        .fetch_one(pool)
        .await
        .unwrap();
        assert_eq!(lists, 1);

        let (status, body) = call(
            &app,
            Method::POST,
            "/auth/signup",
            None,
            Some(json!({ "fullName": "Again", "email": email, "password": "x" })),
        )
        .await;
        assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR);
        assert_eq!(
            body["message"],
            json!("Email is already used with another account")
        );

        let (status, _) = sign_in(&app, &email, "wrong-pass").await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
        let (status, _) = sign_in(&app, &unique_email(), "first-pass").await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);

        let (status, body) = sign_in(&app, &email, "first-pass").await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["message"], json!("Login success"));
        assert_eq!(body["status"], json!(true));
        assert_eq!(body["session"], Value::Null);
        assert!(body["jwt"].as_str().is_some());
    }

    #[tokio::test]
    async fn legacy_plain_text_passwords_sign_in_and_get_hashed() {
        if !has_database() {
            return;
        }
        let state = test_state();
        let app = crate::app(state.clone());
        let email = unique_email();
        let pool = state.db.pool().await.unwrap();
        sqlx::query(
            "INSERT INTO \"user\" (id, email, full_name, password, role, is_enabled, send_to) \
             VALUES (nextval('user_seq'), $1, 'Legacy', 'plain-pass', 1, false, NULL)",
        )
        .bind(&email)
        .execute(pool)
        .await
        .unwrap();

        let (status, _) = sign_in(&app, &email, "plain-pass").await;
        assert_eq!(status, StatusCode::OK);
        let stored: Option<String> = sqlx::query_scalar::<_, Option<String>>(
            "SELECT password FROM \"user\" WHERE email = $1",
        )
        .bind(&email)
        .fetch_one(pool)
        .await
        .unwrap();
        assert!(stored.unwrap().starts_with("$argon2"));

        let (status, _) = sign_in(&app, &email, "plain-pass").await;
        assert_eq!(status, StatusCode::OK);
        let (status, _) = sign_in(&app, &email, "other").await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn two_factor_enable_sign_in_verify_disable() {
        if !has_database() {
            return;
        }
        let state = test_state();
        let app = crate::app(state.clone());
        let email = unique_email();
        let jwt = sign_up(&app, &email, "pass-2fa").await;
        let pool = state.db.pool().await.unwrap();

        let (status, body) = call(
            &app,
            Method::POST,
            "/api/users/verification/EMAIL/send-otp",
            Some(&jwt),
            Some(json!({})),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body, json!("verification otp sent successfully"));

        // Asking again keeps the same code.
        let code: Option<String> = sqlx::query_scalar::<_, Option<String>>(
            "SELECT v.otp FROM verification_code v JOIN \"user\" u ON u.id = v.user_id WHERE u.email = $1",
        )
        .bind(&email)
        .fetch_one(pool)
        .await
        .unwrap();
        let code = code.unwrap();
        let (status, _) = call(
            &app,
            Method::POST,
            "/api/users/verification/EMAIL/send-otp",
            Some(&jwt),
            Some(json!({})),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let again: Option<String> = sqlx::query_scalar::<_, Option<String>>(
            "SELECT v.otp FROM verification_code v JOIN \"user\" u ON u.id = v.user_id WHERE u.email = $1",
        )
        .bind(&email)
        .fetch_one(pool)
        .await
        .unwrap();
        assert_eq!(again.unwrap(), code);

        let wrong = if code == "000000" { "111111" } else { "000000" };
        let (status, body) = call(
            &app,
            Method::PATCH,
            &format!("/api/users/enable-two-factor/verify-otp/{wrong}"),
            Some(&jwt),
            Some(json!({})),
        )
        .await;
        assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR);
        assert_eq!(body["message"], json!("wrong otp"));

        let (status, me) = call(
            &app,
            Method::PATCH,
            &format!("/api/users/enable-two-factor/verify-otp/{code}"),
            Some(&jwt),
            Some(json!({})),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{me}");
        assert_eq!(
            me["twoFactorAuth"],
            json!({ "sendTo": "EMAIL", "enabled": true })
        );

        // Signing in now needs the emailed code.
        let (status, pending) = sign_in(&app, &email, "pass-2fa").await;
        assert_eq!(status, StatusCode::ACCEPTED);
        assert_eq!(pending["twoFactorAuthEnabled"], json!(true));
        assert_eq!(pending["jwt"], Value::Null);
        assert_eq!(pending["message"], json!(MSG_TWO_FACTOR_PENDING));
        let session = pending["session"].as_str().unwrap().to_string();

        let otp: Option<String> =
            sqlx::query_scalar::<_, Option<String>>("SELECT otp FROM two_factor_otp WHERE id = $1")
                .bind(&session)
                .fetch_one(pool)
                .await
                .unwrap();
        let otp = otp.unwrap();
        let wrong = if otp == "000000" { "111111" } else { "000000" };

        let (status, body) = call(
            &app,
            Method::POST,
            &format!("/auth/two-factor/otp/{wrong}?id={session}"),
            None,
            None,
        )
        .await;
        assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR);
        assert_eq!(body["message"], json!("Invalid OTP"));

        let (status, done) = call(
            &app,
            Method::POST,
            &format!("/auth/two-factor/otp/{otp}?id={session}"),
            None,
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(done["status"], json!(true));
        assert_eq!(done["twoFactorAuthEnabled"], json!(true));
        let token = done["jwt"].as_str().unwrap().to_string();

        // The code works once.
        let (status, _) = call(
            &app,
            Method::POST,
            &format!("/auth/two-factor/otp/{otp}?id={session}"),
            None,
            None,
        )
        .await;
        assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR);

        let (status, body) = call(
            &app,
            Method::PATCH,
            "/api/users/disable-two-factor",
            Some(&token),
            Some(json!({})),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body, json!("Two-Factor Authentication has been disabled."));

        let (status, me) = call(&app, Method::GET, "/api/users/profile", Some(&token), None).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(me["twoFactorAuth"]["enabled"], json!(false));
        let (status, _) = sign_in(&app, &email, "pass-2fa").await;
        assert_eq!(status, StatusCode::OK);
    }

    #[tokio::test]
    async fn wrong_sign_in_codes_run_out() {
        if !has_database() {
            return;
        }
        let state = test_state();
        let app = crate::app(state.clone());
        let email = unique_email();
        sign_up(&app, &email, "pass").await;
        let pool = state.db.pool().await.unwrap();
        sqlx::query("UPDATE \"user\" SET is_enabled = true, send_to = 1 WHERE email = $1")
            .bind(&email)
            .execute(pool)
            .await
            .unwrap();

        let (status, pending) = sign_in(&app, &email, "pass").await;
        assert_eq!(status, StatusCode::ACCEPTED);
        let session = pending["session"].as_str().unwrap().to_string();
        let otp: Option<String> =
            sqlx::query_scalar::<_, Option<String>>("SELECT otp FROM two_factor_otp WHERE id = $1")
                .bind(&session)
                .fetch_one(pool)
                .await
                .unwrap();
        let otp = otp.unwrap();
        let wrong = if otp == "000000" { "111111" } else { "000000" };
        for _ in 0..MAX_CODE_ATTEMPTS {
            let (status, _) = call(
                &app,
                Method::POST,
                &format!("/auth/two-factor/otp/{wrong}?id={session}"),
                None,
                None,
            )
            .await;
            assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR);
        }
        // The tries are used up (and the code is gone), even for the right one.
        let (status, body) = call(
            &app,
            Method::POST,
            &format!("/auth/two-factor/otp/{otp}?id={session}"),
            None,
            None,
        )
        .await;
        assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(body["message"], json!(MSG_TOO_MANY));
        let left: i64 =
            sqlx::query_scalar::<_, i64>("SELECT count(*) FROM two_factor_otp WHERE id = $1")
                .bind(&session)
                .fetch_one(pool)
                .await
                .unwrap();
        assert_eq!(left, 0);
    }

    #[tokio::test]
    async fn forgot_password_flow() {
        if !has_database() {
            return;
        }
        let state = test_state();
        let app = crate::app(state.clone());
        let email = unique_email();
        sign_up(&app, &email, "old-pass").await;
        let pool = state.db.pool().await.unwrap();

        let (status, body) = call(
            &app,
            Method::POST,
            "/auth/password/send-otp",
            None,
            Some(json!({ "sendTo": unique_email(), "verificationType": "EMAIL" })),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(
            body,
            json!({ "message": MSG_RESET_GENERIC, "status": true })
        );

        let (status, body) = call(
            &app,
            Method::POST,
            "/auth/password/send-otp",
            None,
            Some(json!({ "sendTo": email, "verificationType": "EMAIL" })),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body, json!({ "message": MSG_RESET_SENT, "status": true }));

        let otp: Option<String> = sqlx::query_scalar::<_, Option<String>>(
            "SELECT t.otp FROM forgot_password_token t JOIN \"user\" u ON u.id = t.user_id WHERE u.email = $1",
        )
        .bind(&email)
        .fetch_one(pool)
        .await
        .unwrap();
        let otp = otp.unwrap();

        let (status, body) = call(
            &app,
            Method::POST,
            "/auth/password/reset",
            None,
            Some(json!({ "otp": otp, "password": "new-pass" })),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body, json!({ "message": MSG_RESET_DONE, "status": true }));

        // The code is used up.
        let (status, body) = call(
            &app,
            Method::POST,
            "/auth/password/reset",
            None,
            Some(json!({ "otp": otp, "password": "newer-pass" })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(
            body,
            json!({ "message": MSG_RESET_INVALID, "status": false })
        );

        let (status, _) = sign_in(&app, &email, "old-pass").await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
        let (status, _) = sign_in(&app, &email, "new-pass").await;
        assert_eq!(status, StatusCode::OK);
    }

    #[tokio::test]
    async fn reset_token_endpoints() {
        if !has_database() {
            return;
        }
        let state = test_state();
        let app = crate::app(state.clone());
        let email = unique_email();
        sign_up(&app, &email, "old-pass").await;
        let pool = state.db.pool().await.unwrap();

        // An unknown email looks the same as a registered one.
        let (status, body) = call(
            &app,
            Method::POST,
            "/auth/users/reset-password/send-otp",
            None,
            Some(json!({ "sendTo": unique_email(), "verificationType": "EMAIL" })),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(
            body["message"],
            json!("Password reset otp sent successfully")
        );
        assert!(body["session"].as_str().is_some());

        let (status, body) = call(
            &app,
            Method::POST,
            "/auth/users/reset-password/send-otp",
            None,
            Some(json!({ "sendTo": email })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body["message"], json!("verificationType is required"));

        let (status, body) = call(
            &app,
            Method::POST,
            "/auth/users/reset-password/send-otp",
            None,
            Some(json!({ "sendTo": email, "verificationType": "EMAIL" })),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(
            body["message"],
            json!("Password reset otp sent successfully")
        );
        assert_eq!(body["jwt"], Value::Null);
        let id = body["session"].as_str().unwrap().to_string();

        let otp: Option<String> = sqlx::query_scalar::<_, Option<String>>(
            "SELECT otp FROM forgot_password_token WHERE id = $1",
        )
        .bind(&id)
        .fetch_one(pool)
        .await
        .unwrap();
        let otp = otp.unwrap();
        let wrong = if otp == "000000" { "111111" } else { "000000" };

        for _ in 0..MAX_CODE_ATTEMPTS {
            let (status, body) = call(
                &app,
                Method::PATCH,
                &format!("/auth/users/reset-password/verify-otp?id={id}"),
                Some("anything"),
                Some(json!({ "otp": wrong, "password": "new-pass" })),
            )
            .await;
            assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR);
            assert_eq!(body["message"], json!("wrong otp"));
        }

        // The user's tries are used up, even for the right code, and asking again gives no new ones.
        let (status, body) = call(
            &app,
            Method::PATCH,
            &format!("/auth/users/reset-password/verify-otp?id={id}"),
            Some("anything"),
            Some(json!({ "otp": otp, "password": "new-pass" })),
        )
        .await;
        assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(body["message"], json!(MSG_TOO_MANY));

        // The token was kept, so the code still works on the frontend's path.
        let (status, body) = call(
            &app,
            Method::POST,
            "/auth/password/reset",
            None,
            Some(json!({ "otp": otp, "password": "new-pass" })),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body, json!({ "message": MSG_RESET_DONE, "status": true }));
        let user_id: i64 = sqlx::query_scalar::<_, i64>("SELECT id FROM \"user\" WHERE email = $1")
            .bind(&email)
            .fetch_one(pool)
            .await
            .unwrap();
        assert_eq!(attempts(&format!("reset-user:{user_id}")), 0);

        let (status, _) = sign_in(&app, &email, "new-pass").await;
        assert_eq!(status, StatusCode::OK);

        // A fresh token works on the verify endpoint once the tries are cleared.
        let (status, body) = call(
            &app,
            Method::POST,
            "/auth/users/reset-password/send-otp",
            None,
            Some(json!({ "sendTo": email, "verificationType": "EMAIL" })),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let id = body["session"].as_str().unwrap().to_string();
        let otp: Option<String> = sqlx::query_scalar::<_, Option<String>>(
            "SELECT otp FROM forgot_password_token WHERE id = $1",
        )
        .bind(&id)
        .fetch_one(pool)
        .await
        .unwrap();
        let (status, body) = call(
            &app,
            Method::PATCH,
            &format!("/auth/users/reset-password/verify-otp?id={id}"),
            Some("anything"),
            Some(json!({ "otp": otp.unwrap(), "password": "newer-pass" })),
        )
        .await;
        assert_eq!(status, StatusCode::ACCEPTED);
        assert_eq!(
            body,
            json!({ "message": "password update successfully", "status": false })
        );

        let (status, _) = sign_in(&app, &email, "newer-pass").await;
        assert_eq!(status, StatusCode::OK);
    }
}
