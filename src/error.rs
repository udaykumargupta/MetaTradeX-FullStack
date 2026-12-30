//! The one error type every handler returns, and the response helpers (spec section 2, "Errors").
//!
//! * `AppError::Status` answers `{ "message": "..." }` with its status: the shape the demo and testnet
//!   controllers used, and what the frontend reads (`err.response?.data?.message`) everywhere.
//! * `AppError::Json` answers any JSON body with any status, for the few places that need another shape.
//! * `AppError::Internal` logs its detail and answers 500 `{ "message": "Something went wrong" }`.
//!
//! `sqlx::Error`, `reqwest::Error`, `serde_json::Error` and `MarketError` convert with `?`.

use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::market::MarketError;

/// What every handler and helper returns.
pub type AppResult<T> = Result<T, AppError>;

/// An error that becomes an HTTP response.
#[derive(Debug, thiserror::Error)]
pub enum AppError {
    /// A refusal with a message for the user: `{ "message": message }` with `status`.
    #[error("{status}: {message}")]
    Status { status: StatusCode, message: String },
    /// Any JSON body with any status.
    #[error("{status}: {body}")]
    Json { status: StatusCode, body: Value },
    /// An unexpected failure: the detail is logged, the client gets 500 "Something went wrong".
    #[error("internal error: {0}")]
    Internal(String),
}

impl AppError {
    /// Any status with `{ "message": message }`.
    pub fn status(status: StatusCode, message: impl Into<String>) -> AppError {
        AppError::Status {
            status,
            message: message.into(),
        }
    }

    /// 400 Bad Request.
    pub fn bad_request(message: impl Into<String>) -> AppError {
        AppError::status(StatusCode::BAD_REQUEST, message)
    }

    /// 401 Unauthorized.
    pub fn unauthorized(message: impl Into<String>) -> AppError {
        AppError::status(StatusCode::UNAUTHORIZED, message)
    }

    /// 403 Forbidden.
    pub fn forbidden(message: impl Into<String>) -> AppError {
        AppError::status(StatusCode::FORBIDDEN, message)
    }

    /// 404 Not Found.
    pub fn not_found(message: impl Into<String>) -> AppError {
        AppError::status(StatusCode::NOT_FOUND, message)
    }

    /// 409 Conflict.
    pub fn conflict(message: impl Into<String>) -> AppError {
        AppError::status(StatusCode::CONFLICT, message)
    }

    /// 500 with a message the user may see. (For unexpected failures use `internal`, which hides the detail.)
    pub fn server_error(message: impl Into<String>) -> AppError {
        AppError::status(StatusCode::INTERNAL_SERVER_ERROR, message)
    }

    /// 502 Bad Gateway: an upstream API answered with an error.
    pub fn bad_gateway(message: impl Into<String>) -> AppError {
        AppError::status(StatusCode::BAD_GATEWAY, message)
    }

    /// 503 Service Unavailable (also: a feature whose key is not configured).
    pub fn unavailable(message: impl Into<String>) -> AppError {
        AppError::status(StatusCode::SERVICE_UNAVAILABLE, message)
    }

    /// An unexpected failure: `detail` is logged, never sent to the client.
    pub fn internal(detail: impl std::fmt::Display) -> AppError {
        AppError::Internal(detail.to_string())
    }

    /// Any JSON body with any status.
    pub fn json(status: StatusCode, body: Value) -> AppError {
        AppError::Json { status, body }
    }

    /// The HTTP status this error answers with.
    pub fn status_code(&self) -> StatusCode {
        match self {
            AppError::Status { status, .. } => *status,
            AppError::Json { status, .. } => *status,
            AppError::Internal(_) => StatusCode::INTERNAL_SERVER_ERROR,
        }
    }

    /// The user-facing message (the `message` field of the body; "Something went wrong" for internal errors).
    pub fn message(&self) -> String {
        match self {
            AppError::Status { message, .. } => message.clone(),
            AppError::Json { body, .. } => body
                .get("message")
                .and_then(|m| m.as_str())
                .unwrap_or("Request failed")
                .to_string(),
            AppError::Internal(_) => "Something went wrong".to_string(),
        }
    }
}

impl IntoResponse for AppError {
    fn into_response(self) -> Response {
        match self {
            AppError::Status { status, message } => {
                if status.is_server_error() {
                    tracing::warn!(status = status.as_u16(), %message, "request failed");
                }
                (status, Json(json!({ "message": message }))).into_response()
            }
            AppError::Json { status, body } => (status, Json(body)).into_response(),
            AppError::Internal(detail) => {
                tracing::error!(%detail, "unexpected error");
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(json!({ "message": "Something went wrong" })),
                )
                    .into_response()
            }
        }
    }
}

impl From<sqlx::Error> for AppError {
    fn from(e: sqlx::Error) -> AppError {
        match e {
            sqlx::Error::PoolTimedOut => {
                tracing::warn!("database pool timed out");
                AppError::unavailable("The database is busy right now. Try again in a moment.")
            }
            other => AppError::Internal(format!("database: {other}")),
        }
    }
}

impl From<reqwest::Error> for AppError {
    fn from(e: reqwest::Error) -> AppError {
        // The URL can carry query parameters; reqwest's Display includes it, so strip it before logging.
        AppError::Internal(format!("http client: {}", e.without_url()))
    }
}

impl From<serde_json::Error> for AppError {
    fn from(e: serde_json::Error) -> AppError {
        AppError::Internal(format!("json: {e}"))
    }
}

impl From<MarketError> for AppError {
    fn from(e: MarketError) -> AppError {
        AppError::status(e.status(), e.message().to_string())
    }
}

/// Spring's `ApiResponse` (`com.Uday.response.ApiResponse`): `{ "message": "...", "status": true }`.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct ApiResponse {
    pub message: String,
    pub status: bool,
}

impl ApiResponse {
    pub fn new(message: impl Into<String>, status: bool) -> ApiResponse {
        ApiResponse {
            message: message.into(),
            status,
        }
    }
}

/// 200 with `value` as JSON.
pub fn ok<T: Serialize>(value: T) -> Response {
    (StatusCode::OK, Json(value)).into_response()
}

/// 201 Created with `value` as JSON.
pub fn created<T: Serialize>(value: T) -> Response {
    (StatusCode::CREATED, Json(value)).into_response()
}

/// 202 Accepted with `value` as JSON.
pub fn accepted<T: Serialize>(value: T) -> Response {
    (StatusCode::ACCEPTED, Json(value)).into_response()
}

/// Any status with `value` as JSON.
pub fn with_status<T: Serialize>(status: StatusCode, value: T) -> Response {
    (status, Json(value)).into_response()
}

/// `status` with Spring's `ApiResponse { message, status: flag }`.
pub fn api_response(status: StatusCode, message: impl Into<String>, flag: bool) -> Response {
    (status, Json(ApiResponse::new(message, flag))).into_response()
}

/// A plain-text body with `status` (Spring controllers that returned a `String`).
pub fn text(status: StatusCode, body: impl Into<String>) -> Response {
    (
        status,
        [(axum::http::header::CONTENT_TYPE, "text/plain;charset=UTF-8")],
        body.into(),
    )
        .into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn status_errors_carry_their_message() {
        let e = AppError::bad_request("nope");
        assert_eq!(e.status_code(), StatusCode::BAD_REQUEST);
        assert_eq!(e.message(), "nope");
    }

    #[test]
    fn internal_errors_hide_their_detail() {
        let e = AppError::internal("secret detail");
        assert_eq!(e.status_code(), StatusCode::INTERNAL_SERVER_ERROR);
        assert_eq!(e.message(), "Something went wrong");
    }

    #[test]
    fn api_response_serialises_like_spring() {
        let v = serde_json::to_value(ApiResponse::new("done", true)).unwrap();
        assert_eq!(v, json!({ "message": "done", "status": true }));
    }
}
