//! Request extractors whose rejections use the app's error shape.
//!
//! axum's own `Json<T>` / `Query<T>` reject with a plain-text body (and 415/422 statuses). These wrappers answer
//! 400 `{ "message": "..." }` instead, like the Spring controllers did:
//!
//! ```ignore
//! async fn place(user: AuthUser, State(state): State<AppState>, JsonBody(req): JsonBody<PlaceOrder>) -> AppResult<Response>
//! ```

use axum::extract::{FromRequest, FromRequestParts, Query, Request};
use axum::http::request::Parts;
use axum::Json;
use serde::de::DeserializeOwned;

use crate::error::AppError;

/// The message the demo controller answered for a body it could not read.
pub const INVALID_JSON_MESSAGE: &str = "The request isn't valid JSON for this endpoint";

/// A JSON request body; anything unreadable is a 400 `{ "message": INVALID_JSON_MESSAGE }`.
#[derive(Debug, Clone, Copy, Default)]
pub struct JsonBody<T>(pub T);

impl<T, S> FromRequest<S> for JsonBody<T>
where
    T: DeserializeOwned + Send,
    S: Send + Sync,
{
    type Rejection = AppError;

    async fn from_request(req: Request, state: &S) -> Result<Self, Self::Rejection> {
        match Json::<T>::from_request(req, state).await {
            Ok(Json(value)) => Ok(JsonBody(value)),
            Err(rejection) => {
                tracing::debug!(reason = %rejection.body_text(), "unreadable JSON body");
                Err(AppError::bad_request(INVALID_JSON_MESSAGE))
            }
        }
    }
}

/// Query-string parameters; anything unreadable is a 400 `{ "message": "Invalid query parameters" }`.
#[derive(Debug, Clone, Copy, Default)]
pub struct QueryParams<T>(pub T);

impl<T, S> FromRequestParts<S> for QueryParams<T>
where
    T: DeserializeOwned + Send,
    S: Send + Sync,
{
    type Rejection = AppError;

    async fn from_request_parts(parts: &mut Parts, state: &S) -> Result<Self, Self::Rejection> {
        match Query::<T>::from_request_parts(parts, state).await {
            Ok(Query(value)) => Ok(QueryParams(value)),
            Err(rejection) => {
                tracing::debug!(reason = %rejection.body_text(), "unreadable query string");
                Err(AppError::bad_request("Invalid query parameters"))
            }
        }
    }
}
