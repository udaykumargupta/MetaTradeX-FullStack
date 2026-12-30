//! Outgoing email (replaces Spring's `JavaMailSender`, used by `service/EmailServiceImpl.java`).
//!
//! With `SMTP_USERNAME` and `SMTP_PASSWORD` set, mail goes out over SMTP (`SMTP_HOST`, `SMTP_PORT`: STARTTLS on
//! 587, implicit TLS on 465). Without them the mailer only logs that a message would have been sent (recipient
//! and subject, never the body: it carries one-time codes), so the app runs without an SMTP account.
//!
//! Send inline (`.await` it before answering): on Vercel, work left running after the response may be frozen.

use std::sync::Arc;
use std::time::Duration;

use lettre::message::header::ContentType;
use lettre::message::Mailbox;
use lettre::transport::smtp::authentication::Credentials;
use lettre::{AsyncSmtpTransport, AsyncTransport, Message, Tokio1Executor};

use crate::config::Config;
use crate::error::{AppError, AppResult};

// One Mailer per process, so the size gap between the variants costs nothing.
#[allow(clippy::large_enum_variant)]
enum Transport {
    Smtp {
        transport: AsyncSmtpTransport<Tokio1Executor>,
        from: Mailbox,
    },
    Log,
}

/// Sends mail, or logs it when SMTP is not configured. Cheap to clone.
#[derive(Clone)]
pub struct Mailer {
    inner: Arc<Transport>,
}

impl Mailer {
    /// SMTP when `SMTP_USERNAME` and `SMTP_PASSWORD` are set (and valid), else the logging mailer.
    pub fn from_config(cfg: &Config) -> Mailer {
        match (&cfg.smtp_username, &cfg.smtp_password) {
            (Some(user), Some(pass)) => match smtp(cfg, user, pass) {
                Ok(t) => Mailer { inner: Arc::new(t) },
                Err(reason) => {
                    tracing::error!(%reason, "SMTP is misconfigured; mail will only be logged");
                    Mailer::log_only()
                }
            },
            _ => {
                tracing::info!("SMTP_USERNAME/SMTP_PASSWORD not set; mail will only be logged");
                Mailer::log_only()
            }
        }
    }

    /// A mailer that only logs (tests, local runs without SMTP).
    pub fn log_only() -> Mailer {
        Mailer {
            inner: Arc::new(Transport::Log),
        }
    }

    /// True when mail really goes out.
    pub fn is_configured(&self) -> bool {
        matches!(*self.inner, Transport::Smtp { .. })
    }

    /// Sends an HTML email. 400 when `to` is not an email address, 503 when the SMTP server refuses or can't be
    /// reached (the detail is logged).
    pub async fn send_html(&self, to: &str, subject: &str, html: &str) -> AppResult<()> {
        let recipient: Mailbox = to
            .trim()
            .parse::<Mailbox>()
            .map_err(|_| AppError::bad_request("Invalid email address"))?;
        match &*self.inner {
            Transport::Log => {
                tracing::info!(to = %mask(to), subject, "mail not sent (SMTP is not configured)");
                Ok(())
            }
            Transport::Smtp { transport, from } => {
                let message = Message::builder()
                    .from(from.clone())
                    .to(recipient)
                    .subject(subject)
                    .header(ContentType::TEXT_HTML)
                    .body(html.to_string())
                    .map_err(|e| AppError::internal(format!("could not build the email: {e}")))?;
                match transport.send(message).await {
                    Ok(_) => Ok(()),
                    Err(e) => {
                        tracing::error!(to = %mask(to), error = %e, "could not send email");
                        Err(AppError::unavailable(
                            "Couldn't send the email right now. Try again in a moment.",
                        ))
                    }
                }
            }
        }
    }
}

fn smtp(cfg: &Config, user: &str, pass: &str) -> Result<Transport, String> {
    let from_text = cfg.mail_from.clone().unwrap_or_else(|| user.to_string());
    let from: Mailbox = from_text
        .parse::<Mailbox>()
        .map_err(|e| format!("MAIL_FROM/SMTP_USERNAME is not an email address: {e}"))?;
    let builder = if cfg.smtp_port == 465 {
        AsyncSmtpTransport::<Tokio1Executor>::relay(&cfg.smtp_host)
    } else {
        AsyncSmtpTransport::<Tokio1Executor>::starttls_relay(&cfg.smtp_host)
    }
    .map_err(|e| format!("SMTP_HOST: {e}"))?;
    let transport = builder
        .port(cfg.smtp_port)
        .credentials(Credentials::new(user.to_string(), pass.to_string()))
        .timeout(Some(Duration::from_secs(10)))
        .build();
    Ok(Transport::Smtp { transport, from })
}

/// "ada@example.com" -> "a***@example.com", for logs.
pub fn mask(email: &str) -> String {
    match email.split_once('@') {
        Some((local, domain)) => {
            let first: String = local.chars().take(1).collect();
            format!("{first}***@{domain}")
        }
        None => "***".to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn masks_addresses() {
        assert_eq!(mask("ada@example.com"), "a***@example.com");
        assert_eq!(mask("nope"), "***");
    }

    #[tokio::test]
    async fn the_log_mailer_accepts_valid_addresses() {
        let m = Mailer::log_only();
        assert!(!m.is_configured());
        assert!(m
            .send_html("ada@example.com", "hi", "<p>x</p>")
            .await
            .is_ok());
        assert!(m.send_html("not an address", "hi", "x").await.is_err());
    }
}
