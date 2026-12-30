//! The database: a lazily created Postgres pool and the embedded migrations (spec section 5).
//!
//! The pool is created, and the migrations run, on the first call to `Db::pool()` / `Db::begin()` in the
//! process: at start-up for the local server, on the first request that needs it for a Vercel function. A
//! failed attempt is retried by the next call.
//!
//! Ids: tables Hibernate created with `GenerationType.AUTO` have no column default; their ids come from the
//! `*_seq` sequences (INCREMENT BY 50, Hibernate's pooled optimizer). Take an id with `nextval('<table>_seq')`
//! (see `seq`) and use the value as it is: it is always above every id Hibernate handed out, and Hibernate's
//! later blocks start above it. The demo tables and `exchange_key` are identity columns: omit `id` on insert.

use std::str::FromStr;
use std::sync::Arc;
use std::time::Duration;

use sqlx::postgres::{PgConnectOptions, PgPool, PgPoolOptions};
use sqlx::{Postgres, Transaction};
use tokio::sync::OnceCell;

use crate::config::Config;
use crate::error::{AppError, AppResult};

/// The migrations in `./migrations`, compiled into the binary.
pub static MIGRATOR: sqlx::migrate::Migrator = sqlx::migrate!("./migrations");

/// The Hibernate sequences, for `nextval(...)`. Prefer writing `nextval('user_seq')` straight into the INSERT.
pub mod seq {
    pub const ASSET: &str = "asset_seq";
    pub const ORDER_ITEM: &str = "order_item_seq";
    pub const ORDERS: &str = "orders_seq";
    pub const PAYMENT_DETAILS: &str = "payment_details_seq";
    pub const PAYMENT_ORDER: &str = "payment_order_seq";
    pub const USER: &str = "user_seq";
    pub const VERIFICATION_CODE: &str = "verification_code_seq";
    pub const WALLET: &str = "wallet_seq";
    pub const WALLET_TRANSACTION: &str = "wallet_transaction_seq";
    pub const WATCH_LIST: &str = "watch_list_seq";
    pub const WITHDRAWAL: &str = "withdrawal_seq";
}

/// A transaction on the pool. Run queries on it with `&mut *tx`; finish with `tx.commit().await?`
/// (dropping it without committing rolls back).
pub type Tx = Transaction<'static, Postgres>;

/// The lazily connected pool. Cheap to clone.
#[derive(Clone)]
pub struct Db {
    inner: Arc<DbInner>,
}

struct DbInner {
    url: Option<String>,
    max_connections: u32,
    migrate: bool,
    pool: OnceCell<PgPool>,
}

impl Db {
    /// A pool for `cfg.database_url`, not connected yet.
    pub fn new(cfg: &Config) -> Db {
        Db {
            inner: Arc::new(DbInner {
                url: cfg.database_url.clone(),
                max_connections: cfg.database_max_connections,
                migrate: cfg.database_migrate,
                pool: OnceCell::new(),
            }),
        }
    }

    /// A `Db` over a pool that is already connected (tests). Migrations are not run again.
    pub fn from_pool(pool: PgPool) -> Db {
        Db {
            inner: Arc::new(DbInner {
                url: None,
                max_connections: 0,
                migrate: false,
                pool: OnceCell::new_with(Some(pool)),
            }),
        }
    }

    /// True when a database URL is configured (or a pool was given).
    pub fn is_configured(&self) -> bool {
        self.inner.url.is_some() || self.inner.pool.initialized()
    }

    /// The pool, connecting and migrating on first use.
    ///
    /// 503 when no database is configured or it can't be reached right now (the detail is logged).
    pub async fn pool(&self) -> AppResult<&PgPool> {
        let inner: &DbInner = &self.inner;
        inner
            .pool
            .get_or_try_init(|| async move {
                let url = match inner.url.as_deref() {
                    Some(u) => u,
                    None => {
                        return Err(AppError::unavailable(
                            "The database is not configured on this server",
                        ))
                    }
                };
                connect(url, inner.max_connections, inner.migrate).await
            })
            .await
    }

    /// Starts a transaction on the pool.
    pub async fn begin(&self) -> AppResult<Tx> {
        let pool = self.pool().await?;
        let tx = pool.begin().await?;
        Ok(tx)
    }
}

async fn connect(url: &str, max_connections: u32, migrate: bool) -> AppResult<PgPool> {
    let options = PgConnectOptions::from_str(url)
        .map_err(|e| {
            tracing::error!(error = %e, "DATABASE_URL is not a valid Postgres URL");
            AppError::unavailable("The database is not configured correctly on this server")
        })?
        .application_name("metatradex-api");

    let pool = PgPoolOptions::new()
        .max_connections(max_connections)
        .min_connections(0)
        .acquire_timeout(Duration::from_secs(5))
        .idle_timeout(Duration::from_secs(60))
        .connect_with(options)
        .await
        .map_err(|e| {
            tracing::error!(error = %e, "could not connect to the database");
            AppError::unavailable("The database is unavailable right now. Try again in a moment.")
        })?;

    if migrate {
        MIGRATOR.run(&pool).await.map_err(|e| {
            tracing::error!(error = %e, "database migrations failed");
            AppError::unavailable("The database is unavailable right now. Try again in a moment.")
        })?;
        tracing::info!("database ready (migrations applied)");
    } else {
        tracing::info!("database ready (migrations skipped: DATABASE_MIGRATE=false)");
    }
    Ok(pool)
}

/// The next value of a Hibernate sequence (see `seq`), on a pool or a transaction (`&mut *tx`).
pub async fn next_id<'e, E>(executor: E, sequence: &str) -> AppResult<i64>
where
    E: sqlx::Executor<'e, Database = Postgres>,
{
    let id: i64 = sqlx::query_scalar::<_, i64>("SELECT nextval($1::regclass)")
        .bind(sequence)
        .fetch_one(executor)
        .await?;
    Ok(id)
}
