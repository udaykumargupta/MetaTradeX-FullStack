//! The chatbot (ports `ChatbotServiceImpl`): Gemini over its REST API.
//!
//! `coin_answer` is the Java two-step flow: (1) ask Gemini with a `getCoinDetails(currencyName)` function
//! declaration, (2) look the coin up on CoinGecko, (3) send the prompt, Gemini's own function-call turn and the
//! coin figures back, and answer with Gemini's text. `simple_chat` forwards a prompt and returns Gemini's raw
//! JSON answer.
//!
//! Differences from Java, all deliberate:
//! * The API key goes in the `x-goog-api-key` header, never in the URL.
//! * The model is `GEMINI_MODEL` (default `gemini-flash-latest`): Java's `gemini-2.0-flash` has been shut down.
//! * Gemini's function-call turn is sent back exactly as it came (newer models attach thought signatures that
//!   must be returned), the function response uses the `user` role, and the tools are declared on both calls
//!   (the second one with function calling turned off, so the model has to answer in text).
//! * The function call and the answer text are looked for in every part, not only the first (thinking models
//!   may put other parts first); thought parts are left out of the answer.

use std::time::Duration;

use serde_json::{json, Value};

use super::gecko;
use crate::config::Config;
use crate::error::{AppError, AppResult};
use crate::state::AppState;

const GEMINI_BASE: &str = "https://generativelanguage.googleapis.com/v1beta";
const DEFAULT_MODEL: &str = "gemini-flash-latest";
const FUNCTION_NAME: &str = "getCoinDetails";
const CHAT_TIMEOUT: Duration = Duration::from_secs(30);
const CHAT_UNAVAILABLE: &str =
    "The chatbot is unavailable right now. Please try again in a minute.";
const NO_ANSWER: &str = "The chatbot didn't answer. Please try again.";
const NO_CALL_TEXT: &str = "The model did not return a valid function call or text response.";

/// The Gemini model: `GEMINI_MODEL` when it is a plausible model name, else `DEFAULT_MODEL`.
pub(super) fn model() -> String {
    match std::env::var("GEMINI_MODEL") {
        Ok(m) if valid_model(m.trim()) => m.trim().to_string(),
        _ => DEFAULT_MODEL.to_string(),
    }
}

/// A model name that is safe in the URL path ("gemini-3.6-flash").
pub(super) fn valid_model(m: &str) -> bool {
    !m.is_empty()
        && m.len() <= 80
        && m.chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '.' || c == '_')
}

/// The `getCoinDetails` function declaration (Java's `tools` JSON).
fn tools() -> Value {
    json!([{
        "functionDeclarations": [{
            "name": FUNCTION_NAME,
            "description": "Gets all available real-time market data for a specific cryptocurrency, such as Bitcoin or Ethereum.",
            "parameters": {
                "type": "OBJECT",
                "properties": {
                    "currencyName": {
                        "type": "STRING",
                        "description": "The name or symbol of the cryptocurrency, for example 'bitcoin' or 'BTC'."
                    }
                },
                "required": ["currencyName"]
            }
        }]
    }])
}

/// The first request: the prompt with the function declaration.
pub(super) fn function_call_request(prompt: &str) -> Value {
    json!({
        "contents": [{ "role": "user", "parts": [{ "text": prompt }] }],
        "tools": tools()
    })
}

/// `simpleChat`'s request: just the prompt.
pub(super) fn simple_request(prompt: &str) -> Value {
    json!({ "contents": [{ "parts": [{ "text": prompt }] }] })
}

/// A function call Gemini asked for.
#[derive(Debug, Clone, PartialEq)]
pub(super) struct FunctionCall {
    pub name: String,
    pub currency: String,
    /// The call's id, when Gemini gave one (echoed in the function response).
    pub id: Option<Value>,
}

/// `candidates[0].content` of a Gemini answer.
pub(super) fn first_content(resp: &Value) -> Option<Value> {
    resp.get("candidates")?.get(0)?.get("content").cloned()
}

/// The first `functionCall` part with a non-empty `args.currencyName`.
pub(super) fn find_function_call(content: &Value) -> Option<FunctionCall> {
    let parts = content.get("parts")?.as_array()?;
    for part in parts {
        let call = match part.get("functionCall") {
            Some(c) => c,
            None => continue,
        };
        let currency = call
            .get("args")
            .and_then(|a| a.get("currencyName"))
            .and_then(Value::as_str)
            .map(|s| s.trim().to_string())
            .unwrap_or_default();
        if currency.is_empty() {
            continue;
        }
        let name = call
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or(FUNCTION_NAME)
            .to_string();
        return Some(FunctionCall {
            name,
            currency,
            id: call.get("id").cloned(),
        });
    }
    None
}

/// The text parts of a Gemini content (thought parts left out), joined.
pub(super) fn text_of(content: &Value) -> String {
    let parts = match content.get("parts").and_then(Value::as_array) {
        Some(p) => p,
        None => return String::new(),
    };
    let mut out = String::new();
    for part in parts {
        if part.get("thought").and_then(Value::as_bool) == Some(true) {
            continue;
        }
        if let Some(t) = part.get("text").and_then(Value::as_str) {
            out.push_str(t);
        }
    }
    out.trim().to_string()
}

/// The second request: the prompt, Gemini's own function-call turn (as it came, role "model"), and the coin
/// figures as the function response (Java: `{ "content": apiResponseJson }`).
pub(super) fn follow_up_request(
    prompt: &str,
    model_content: &Value,
    call: &FunctionCall,
    coin: &Value,
) -> Value {
    let model_turn = match model_content.as_object() {
        Some(obj) => {
            let mut obj = obj.clone();
            obj.insert("role".to_string(), json!("model"));
            Value::Object(obj)
        }
        None => json!({
            "role": "model",
            "parts": [{ "functionCall": { "name": call.name, "args": { "currencyName": call.currency } } }]
        }),
    };
    let mut response = json!({ "name": call.name, "response": { "content": coin } });
    if let Some(id) = &call.id {
        response["id"] = id.clone();
    }
    json!({
        "contents": [
            { "role": "user", "parts": [{ "text": prompt }] },
            model_turn,
            { "role": "user", "parts": [{ "functionResponse": response }] }
        ],
        "tools": tools(),
        "toolConfig": { "functionCallingConfig": { "mode": "NONE" } }
    })
}

/// Gemini's `error.message`, cut to 200 characters (for logs).
fn gemini_error(body: &str) -> String {
    let msg = serde_json::from_str::<Value>(body)
        .ok()
        .and_then(|v| {
            v.get("error")
                .and_then(|e| e.get("message"))
                .and_then(Value::as_str)
                .map(|s| s.to_string())
        })
        .unwrap_or_default();
    msg.chars().take(200).collect()
}

/// POSTs `body` to `generateContent` and returns Gemini's raw answer.
async fn generate_raw(state: &AppState, key: &str, body: &Value) -> AppResult<String> {
    let url = format!("{GEMINI_BASE}/models/{}:generateContent", model());
    let res = match state
        .http
        .post(url.as_str())
        .header("x-goog-api-key", key)
        .timeout(CHAT_TIMEOUT)
        .json(body)
        .send()
        .await
    {
        Ok(res) => res,
        Err(e) => {
            tracing::warn!(error = %e, "Gemini could not be reached");
            return Err(AppError::server_error(CHAT_UNAVAILABLE));
        }
    };
    let status = res.status();
    let text = match res.text().await {
        Ok(t) => t,
        Err(e) => {
            tracing::warn!(error = %e, "Gemini's answer could not be read");
            return Err(AppError::server_error(CHAT_UNAVAILABLE));
        }
    };
    if !status.is_success() {
        tracing::warn!(status = %status, detail = %gemini_error(&text), "Gemini refused the request");
        return Err(AppError::server_error(CHAT_UNAVAILABLE));
    }
    Ok(text)
}

/// `generate_raw`, parsed.
async fn generate(state: &AppState, key: &str, body: &Value) -> AppResult<Value> {
    let text = generate_raw(state, key, body).await?;
    match serde_json::from_str::<Value>(&text) {
        Ok(v) => Ok(v),
        Err(e) => {
            tracing::warn!(error = %e, "Gemini answered something that is not JSON");
            Err(AppError::server_error(CHAT_UNAVAILABLE))
        }
    }
}

/// `ChatbotServiceImpl.getCoinDetails(prompt)`: Gemini's answer about the coin the prompt asks for.
pub(super) async fn coin_answer(state: &AppState, prompt: &str) -> AppResult<String> {
    let key = Config::require(&state.cfg.gemini_api_key, "The chatbot")?;
    let first = generate(state, key, &function_call_request(prompt)).await?;
    let content = first_content(&first).unwrap_or(Value::Null);
    let call = match find_function_call(&content) {
        Some(c) => c,
        None => {
            let said = text_of(&content);
            let said = if said.is_empty() {
                NO_CALL_TEXT.to_string()
            } else {
                said
            };
            return Err(AppError::server_error(format!(
                "Please rephrase your query to ask for specific coin data. The model responded with: {said}"
            )));
        }
    };
    let coin = gecko::coin_summary(state, &call.currency.to_lowercase()).await?;
    let second = generate(
        state,
        key,
        &follow_up_request(prompt, &content, &call, &coin),
    )
    .await?;
    let answer = match first_content(&second) {
        Some(c) => text_of(&c),
        None => String::new(),
    };
    if answer.is_empty() {
        return Err(AppError::server_error(NO_ANSWER));
    }
    Ok(answer)
}

/// `ChatbotServiceImpl.simpleChat(prompt)`: Gemini's raw JSON answer.
pub(super) async fn simple_chat(state: &AppState, prompt: &str) -> AppResult<String> {
    let key = Config::require(&state.cfg.gemini_api_key, "The chatbot")?;
    generate_raw(state, key, &simple_request(prompt)).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_first_request_declares_the_function() {
        let v = function_call_request("price of btc?");
        assert_eq!(v["contents"][0]["parts"][0]["text"], json!("price of btc?"));
        let decl = &v["tools"][0]["functionDeclarations"][0];
        assert_eq!(decl["name"], json!("getCoinDetails"));
        assert_eq!(decl["parameters"]["required"], json!(["currencyName"]));
        assert_eq!(
            decl["parameters"]["properties"]["currencyName"]["type"],
            json!("STRING")
        );
    }

    #[test]
    fn the_function_call_is_found_after_other_parts() {
        let content = json!({
            "role": "model",
            "parts": [
                { "text": "thinking...", "thought": true },
                { "functionCall": { "name": "getCoinDetails", "args": { "currencyName": " Bitcoin " }, "id": "c1" },
                  "thoughtSignature": "sig" }
            ]
        });
        let call = find_function_call(&content).unwrap();
        assert_eq!(call.name, "getCoinDetails");
        assert_eq!(call.currency, "Bitcoin");
        assert_eq!(call.id, Some(json!("c1")));
    }

    #[test]
    fn a_text_answer_is_not_a_function_call() {
        let content = json!({ "parts": [{ "text": "Hello! Ask me about a coin." }] });
        assert_eq!(find_function_call(&content), None);
        assert_eq!(text_of(&content), "Hello! Ask me about a coin.");
        let empty_args =
            json!({ "parts": [{ "functionCall": { "name": "getCoinDetails", "args": {} } }] });
        assert_eq!(find_function_call(&empty_args), None);
    }

    #[test]
    fn answer_text_skips_thoughts() {
        let content = json!({ "parts": [
            { "text": "secret plan", "thought": true },
            { "text": "Bitcoin trades at " },
            { "text": "$60,000.\n" }
        ]});
        assert_eq!(text_of(&content), "Bitcoin trades at $60,000.");
        assert_eq!(text_of(&Value::Null), "");
    }

    #[test]
    fn the_follow_up_replays_the_model_turn() {
        let content = json!({
            "parts": [{ "functionCall": { "name": "getCoinDetails", "args": { "currencyName": "btc" }, "id": "c1" },
                        "thoughtSignature": "sig" }]
        });
        let call = find_function_call(&content).unwrap();
        let coin = json!({ "id": "bitcoin", "currentPrice": 1.5 });
        let v = follow_up_request("price?", &content, &call, &coin);
        let turns = v["contents"].as_array().unwrap();
        assert_eq!(turns.len(), 3);
        assert_eq!(turns[0]["role"], json!("user"));
        assert_eq!(turns[1]["role"], json!("model"));
        assert_eq!(turns[1]["parts"][0]["thoughtSignature"], json!("sig"));
        let fr = &turns[2]["parts"][0]["functionResponse"];
        assert_eq!(turns[2]["role"], json!("user"));
        assert_eq!(fr["name"], json!("getCoinDetails"));
        assert_eq!(fr["id"], json!("c1"));
        assert_eq!(fr["response"]["content"], coin);
        assert!(v["tools"].is_array());
        assert_eq!(
            v["toolConfig"]["functionCallingConfig"]["mode"],
            json!("NONE")
        );
    }

    #[test]
    fn candidates_are_read() {
        let resp = json!({ "candidates": [{ "content": { "parts": [{ "text": "hi" }] } }] });
        assert_eq!(text_of(&first_content(&resp).unwrap()), "hi");
        assert_eq!(first_content(&json!({ "candidates": [] })), None);
    }

    #[test]
    fn model_names_are_checked() {
        assert!(valid_model("gemini-flash-latest"));
        assert!(valid_model("gemini-3.6-flash"));
        assert!(!valid_model(""));
        assert!(!valid_model("x/../y"));
        assert!(!valid_model("a:generateContent?key=1"));
    }

    #[test]
    fn gemini_errors_are_shortened() {
        let long = "x".repeat(500);
        let body = json!({ "error": { "code": 429, "message": long } }).to_string();
        assert_eq!(gemini_error(&body).len(), 200);
        assert_eq!(gemini_error("not json"), "");
    }

    #[test]
    fn the_simple_request_is_just_the_prompt() {
        assert_eq!(
            simple_request("hi"),
            json!({ "contents": [{ "parts": [{ "text": "hi" }] }] })
        );
    }
}
