//! Storage for the demo account (the three JPA repositories): a `Store` trait, the Postgres implementation
//! (`PgStore`) and an in-memory one (`MemStore`, compiled for the unit tests only).
//!
//! Every account operation runs in one `StoreTx` that starts by locking the account row
//! (`SELECT ... FOR UPDATE`) and only then loads its positions and orders, like the Java version. Numeric
//! columns are read as text (`::text`) and parsed, so a numeric(30,10) value with 20 digits before the point
//! (which a Decimal can't hold at 10 decimals) still reads.

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use rust_decimal::Decimal;
use sqlx::postgres::PgRow;
use sqlx::{PgConnection, Row};

use super::model::{Account, MarketRef, Order, Position};
use super::rules::parse_db_decimal;
use crate::db::{Db, Tx};
use crate::error::{AppError, AppResult};

/// Reads that need no account lock, and the start of a transaction.
#[async_trait]
pub trait Store: Send + Sync {
    /// A transaction (rolled back when dropped without `commit`).
    async fn begin(&self) -> AppResult<Box<dyn StoreTx>>;
    /// Whether the user has an account yet (no lock).
    async fn account_exists(&self, user_id: i64) -> AppResult<bool>;
    /// Makes the user's account, unless one exists (a request running at the same time may have made it).
    async fn create_account(
        &self,
        user_id: i64,
        balance: Decimal,
        now: DateTime<Utc>,
    ) -> AppResult<()>;
    /// The markets the user holds positions in.
    async fn markets_of(&self, user_id: i64) -> AppResult<Vec<MarketRef>>;
    /// The markets the user has open orders in.
    async fn open_markets_of(&self, user_id: i64) -> AppResult<Vec<MarketRef>>;
    /// For the matcher: every market with open orders, then every perpetual position's market, with whose.
    async fn watch_list(&self) -> AppResult<Vec<MarketRef>>;
}

/// One transaction.
#[async_trait]
pub trait StoreTx: Send {
    /// The account, locked until the transaction ends.
    async fn lock_account(&mut self, user_id: i64) -> AppResult<Option<Account>>;
    /// Makes the account (if still missing) and answers it locked.
    async fn create_account(
        &mut self,
        user_id: i64,
        balance: Decimal,
        now: DateTime<Utc>,
    ) -> AppResult<Account>;
    /// Writes the balance and reset time.
    async fn save_account(&mut self, account: &Account) -> AppResult<()>;
    /// The user's positions, by id.
    async fn positions(&mut self, user_id: i64) -> AppResult<Vec<Position>>;
    /// The user's open (New) orders, by id.
    async fn open_orders(&mut self, user_id: i64) -> AppResult<Vec<Order>>;
    async fn position(
        &mut self,
        user_id: i64,
        category: &str,
        symbol: &str,
    ) -> AppResult<Option<Position>>;
    async fn order_by_order_id(&mut self, user_id: i64, order_id: &str)
        -> AppResult<Option<Order>>;
    /// The history: everything but open orders, latest change (then id) first, `limit` at most.
    async fn history(
        &mut self,
        user_id: i64,
        category: &str,
        symbol: Option<&str>,
        limit: i64,
    ) -> AppResult<Vec<Order>>;
    async fn delete_position(&mut self, id: i64) -> AppResult<()>;
    /// Inserts a position; answers its id.
    async fn insert_position(&mut self, p: &Position) -> AppResult<i64>;
    async fn update_position(&mut self, p: &Position) -> AppResult<()>;
    /// Inserts an order; answers its id.
    async fn insert_order(&mut self, o: &Order) -> AppResult<i64>;
    async fn update_order(&mut self, o: &Order) -> AppResult<()>;
    /// Deletes all the user's positions and orders.
    async fn delete_all(&mut self, user_id: i64) -> AppResult<()>;
    async fn commit(&mut self) -> AppResult<()>;
}

// ---- Postgres --------------------------------------------------------------------------------------------------

const ACCOUNT_COLS: &str = "id, user_id, balance::text AS balance, created_at, reset_at";

const POSITION_COLS: &str = "id, user_id, category, symbol, base, side, size::text AS size, \
     avg_price::text AS avg_price, leverage, take_profit::text AS take_profit, stop_loss::text AS stop_loss, \
     tpsl_updated_at, updated_at";

const ORDER_COLS: &str = "id, user_id, order_id, category, symbol, side, order_type, qty::text AS qty, \
     filled_qty::text AS filled_qty, avg_price::text AS avg_price, value::text AS value, fee::text AS fee, \
     realised_pnl::text AS realised_pnl, status, reject_reason, created_at, updated_at, price::text AS price, \
     time_in_force, reduce_only, leverage, take_profit::text AS take_profit, stop_loss::text AS stop_loss, \
     stop_order_type, trigger_price::text AS trigger_price";

fn dec(row: &PgRow, col: &str) -> AppResult<Decimal> {
    let raw: String = row.try_get::<String, _>(col)?;
    parse_db_decimal(&raw).ok_or_else(|| AppError::internal(format!("unreadable {col}: {raw}")))
}

fn dec_opt(row: &PgRow, col: &str) -> AppResult<Option<Decimal>> {
    let raw: Option<String> = row.try_get::<Option<String>, _>(col)?;
    match raw {
        None => Ok(None),
        Some(r) => match parse_db_decimal(&r) {
            Some(d) => Ok(Some(d)),
            None => Err(AppError::internal(format!("unreadable {col}: {r}"))),
        },
    }
}

fn account_from_row(row: &PgRow) -> AppResult<Account> {
    Ok(Account {
        id: row.try_get::<i64, _>("id")?,
        user_id: row.try_get::<i64, _>("user_id")?,
        balance: dec(row, "balance")?,
        created_at: row.try_get::<Option<DateTime<Utc>>, _>("created_at")?,
        reset_at: row.try_get::<Option<DateTime<Utc>>, _>("reset_at")?,
    })
}

fn position_from_row(row: &PgRow) -> AppResult<Position> {
    Ok(Position {
        id: Some(row.try_get::<i64, _>("id")?),
        user_id: row.try_get::<i64, _>("user_id")?,
        category: row.try_get::<String, _>("category")?,
        symbol: row.try_get::<String, _>("symbol")?,
        base: row.try_get::<String, _>("base")?,
        side: row.try_get::<String, _>("side")?,
        size: dec(row, "size")?,
        avg_price: dec(row, "avg_price")?,
        leverage: row.try_get::<i32, _>("leverage")?,
        take_profit: dec_opt(row, "take_profit")?,
        stop_loss: dec_opt(row, "stop_loss")?,
        tpsl_updated_at: row.try_get::<Option<DateTime<Utc>>, _>("tpsl_updated_at")?,
        updated_at: row.try_get::<Option<DateTime<Utc>>, _>("updated_at")?,
        dirty: false,
        touched: false,
    })
}

fn order_from_row(row: &PgRow) -> AppResult<Order> {
    Ok(Order {
        id: Some(row.try_get::<i64, _>("id")?),
        user_id: row.try_get::<i64, _>("user_id")?,
        order_id: row.try_get::<String, _>("order_id")?,
        category: row.try_get::<String, _>("category")?,
        symbol: row.try_get::<String, _>("symbol")?,
        side: row.try_get::<String, _>("side")?,
        order_type: row.try_get::<String, _>("order_type")?,
        qty: dec(row, "qty")?,
        filled_qty: dec(row, "filled_qty")?,
        avg_price: dec_opt(row, "avg_price")?,
        value: dec(row, "value")?,
        fee: dec(row, "fee")?,
        realised_pnl: dec(row, "realised_pnl")?,
        status: row.try_get::<String, _>("status")?,
        reject_reason: row.try_get::<Option<String>, _>("reject_reason")?,
        created_at: row.try_get::<DateTime<Utc>, _>("created_at")?,
        updated_at: row.try_get::<Option<DateTime<Utc>>, _>("updated_at")?,
        price: dec_opt(row, "price")?,
        time_in_force: row.try_get::<Option<String>, _>("time_in_force")?,
        reduce_only: row.try_get::<Option<bool>, _>("reduce_only")?,
        leverage: row.try_get::<Option<i32>, _>("leverage")?,
        take_profit: dec_opt(row, "take_profit")?,
        stop_loss: dec_opt(row, "stop_loss")?,
        stop_order_type: row.try_get::<Option<String>, _>("stop_order_type")?,
        trigger_price: dec_opt(row, "trigger_price")?,
        dirty: false,
        saved: true,
    })
}

fn ref_from_row(row: &PgRow) -> AppResult<MarketRef> {
    Ok(MarketRef {
        user_id: row.try_get::<i64, _>("user_id")?,
        category: row.try_get::<String, _>("category")?,
        symbol: row.try_get::<String, _>("symbol")?,
    })
}

fn refs(rows: &[PgRow]) -> AppResult<Vec<MarketRef>> {
    rows.iter().map(ref_from_row).collect()
}

/// The demo tables in Postgres.
#[derive(Clone)]
pub struct PgStore {
    db: Db,
}

impl PgStore {
    pub fn new(db: Db) -> PgStore {
        PgStore { db }
    }
}

#[async_trait]
impl Store for PgStore {
    async fn begin(&self) -> AppResult<Box<dyn StoreTx>> {
        let tx: Tx = self.db.begin().await?;
        Ok(Box::new(PgTx { tx: Some(tx) }))
    }

    async fn account_exists(&self, user_id: i64) -> AppResult<bool> {
        let pool = self.db.pool().await?;
        let exists: bool = sqlx::query_scalar::<_, bool>(
            "SELECT EXISTS (SELECT 1 FROM demo_account WHERE user_id = $1)",
        )
        .bind(user_id)
        .fetch_one(pool)
        .await?;
        Ok(exists)
    }

    async fn create_account(
        &self,
        user_id: i64,
        balance: Decimal,
        now: DateTime<Utc>,
    ) -> AppResult<()> {
        let pool = self.db.pool().await?;
        sqlx::query(
            "INSERT INTO demo_account (balance, created_at, user_id) VALUES ($1, $2, $3) \
             ON CONFLICT (user_id) DO NOTHING",
        )
        .bind(balance)
        .bind(now)
        .bind(user_id)
        .execute(pool)
        .await?;
        Ok(())
    }

    async fn markets_of(&self, user_id: i64) -> AppResult<Vec<MarketRef>> {
        let pool = self.db.pool().await?;
        let rows: Vec<PgRow> = sqlx::query(
            "SELECT DISTINCT user_id, category, symbol FROM demo_position WHERE user_id = $1",
        )
        .bind(user_id)
        .fetch_all(pool)
        .await?;
        refs(&rows)
    }

    async fn open_markets_of(&self, user_id: i64) -> AppResult<Vec<MarketRef>> {
        let pool = self.db.pool().await?;
        let rows: Vec<PgRow> = sqlx::query(
            "SELECT DISTINCT user_id, category, symbol FROM demo_order WHERE user_id = $1 AND status = 'New'",
        )
        .bind(user_id)
        .fetch_all(pool)
        .await?;
        refs(&rows)
    }

    async fn watch_list(&self) -> AppResult<Vec<MarketRef>> {
        let pool = self.db.pool().await?;
        let open: Vec<PgRow> = sqlx::query(
            "SELECT DISTINCT user_id, category, symbol FROM demo_order WHERE status = 'New'",
        )
        .fetch_all(pool)
        .await?;
        let linear: Vec<PgRow> = sqlx::query(
            "SELECT DISTINCT user_id, category, symbol FROM demo_position WHERE category = 'linear'",
        )
        .fetch_all(pool)
        .await?;
        let mut out = refs(&open)?;
        out.extend(refs(&linear)?);
        Ok(out)
    }
}

/// A Postgres transaction.
pub struct PgTx {
    tx: Option<Tx>,
}

impl PgTx {
    fn conn(&mut self) -> AppResult<&mut PgConnection> {
        match self.tx.as_mut() {
            Some(t) => Ok(&mut **t),
            None => Err(AppError::internal("the demo transaction has already ended")),
        }
    }
}

#[async_trait]
impl StoreTx for PgTx {
    async fn lock_account(&mut self, user_id: i64) -> AppResult<Option<Account>> {
        let sql = format!("SELECT {ACCOUNT_COLS} FROM demo_account WHERE user_id = $1 FOR UPDATE");
        let row: Option<PgRow> = sqlx::query(&sql)
            .bind(user_id)
            .fetch_optional(self.conn()?)
            .await?;
        match row {
            Some(r) => Ok(Some(account_from_row(&r)?)),
            None => Ok(None),
        }
    }

    async fn create_account(
        &mut self,
        user_id: i64,
        balance: Decimal,
        now: DateTime<Utc>,
    ) -> AppResult<Account> {
        sqlx::query(
            "INSERT INTO demo_account (balance, created_at, user_id) VALUES ($1, $2, $3) \
             ON CONFLICT (user_id) DO NOTHING",
        )
        .bind(balance)
        .bind(now)
        .bind(user_id)
        .execute(self.conn()?)
        .await?;
        match self.lock_account(user_id).await? {
            Some(a) => Ok(a),
            None => Err(AppError::internal("the demo account could not be made")),
        }
    }

    async fn save_account(&mut self, account: &Account) -> AppResult<()> {
        sqlx::query("UPDATE demo_account SET balance = $1, reset_at = $2 WHERE id = $3")
            .bind(account.balance)
            .bind(account.reset_at)
            .bind(account.id)
            .execute(self.conn()?)
            .await?;
        Ok(())
    }

    async fn positions(&mut self, user_id: i64) -> AppResult<Vec<Position>> {
        let sql =
            format!("SELECT {POSITION_COLS} FROM demo_position WHERE user_id = $1 ORDER BY id");
        let rows: Vec<PgRow> = sqlx::query(&sql)
            .bind(user_id)
            .fetch_all(self.conn()?)
            .await?;
        rows.iter().map(position_from_row).collect()
    }

    async fn open_orders(&mut self, user_id: i64) -> AppResult<Vec<Order>> {
        let sql = format!(
            "SELECT {ORDER_COLS} FROM demo_order WHERE user_id = $1 AND status = 'New' ORDER BY id"
        );
        let rows: Vec<PgRow> = sqlx::query(&sql)
            .bind(user_id)
            .fetch_all(self.conn()?)
            .await?;
        rows.iter().map(order_from_row).collect()
    }

    async fn position(
        &mut self,
        user_id: i64,
        category: &str,
        symbol: &str,
    ) -> AppResult<Option<Position>> {
        let sql = format!(
            "SELECT {POSITION_COLS} FROM demo_position WHERE user_id = $1 AND category = $2 AND symbol = $3"
        );
        let row: Option<PgRow> = sqlx::query(&sql)
            .bind(user_id)
            .bind(category.to_string())
            .bind(symbol.to_string())
            .fetch_optional(self.conn()?)
            .await?;
        match row {
            Some(r) => Ok(Some(position_from_row(&r)?)),
            None => Ok(None),
        }
    }

    async fn order_by_order_id(
        &mut self,
        user_id: i64,
        order_id: &str,
    ) -> AppResult<Option<Order>> {
        let sql =
            format!("SELECT {ORDER_COLS} FROM demo_order WHERE order_id = $1 AND user_id = $2");
        let row: Option<PgRow> = sqlx::query(&sql)
            .bind(order_id.to_string())
            .bind(user_id)
            .fetch_optional(self.conn()?)
            .await?;
        match row {
            Some(r) => Ok(Some(order_from_row(&r)?)),
            None => Ok(None),
        }
    }

    async fn history(
        &mut self,
        user_id: i64,
        category: &str,
        symbol: Option<&str>,
        limit: i64,
    ) -> AppResult<Vec<Order>> {
        let rows: Vec<PgRow> = match symbol {
            None => {
                let sql = format!(
                    "SELECT {ORDER_COLS} FROM demo_order WHERE user_id = $1 AND category = $2 \
                     AND status <> 'New' ORDER BY COALESCE(updated_at, created_at) DESC, id DESC LIMIT $3"
                );
                sqlx::query(&sql)
                    .bind(user_id)
                    .bind(category.to_string())
                    .bind(limit)
                    .fetch_all(self.conn()?)
                    .await?
            }
            Some(sym) => {
                let sql = format!(
                    "SELECT {ORDER_COLS} FROM demo_order WHERE user_id = $1 AND category = $2 \
                     AND symbol = $3 AND status <> 'New' \
                     ORDER BY COALESCE(updated_at, created_at) DESC, id DESC LIMIT $4"
                );
                sqlx::query(&sql)
                    .bind(user_id)
                    .bind(category.to_string())
                    .bind(sym.to_string())
                    .bind(limit)
                    .fetch_all(self.conn()?)
                    .await?
            }
        };
        rows.iter().map(order_from_row).collect()
    }

    async fn delete_position(&mut self, id: i64) -> AppResult<()> {
        sqlx::query("DELETE FROM demo_position WHERE id = $1")
            .bind(id)
            .execute(self.conn()?)
            .await?;
        Ok(())
    }

    async fn insert_position(&mut self, p: &Position) -> AppResult<i64> {
        let id: i64 = sqlx::query_scalar::<_, i64>(
            "INSERT INTO demo_position (user_id, category, symbol, base, side, size, avg_price, leverage, \
             take_profit, stop_loss, tpsl_updated_at, updated_at) \
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING id",
        )
        .bind(p.user_id)
        .bind(p.category.clone())
        .bind(p.symbol.clone())
        .bind(p.base.clone())
        .bind(p.side.clone())
        .bind(p.size)
        .bind(p.avg_price)
        .bind(p.leverage)
        .bind(p.take_profit)
        .bind(p.stop_loss)
        .bind(p.tpsl_updated_at)
        .bind(p.updated_at)
        .fetch_one(self.conn()?)
        .await?;
        Ok(id)
    }

    async fn update_position(&mut self, p: &Position) -> AppResult<()> {
        let id = match p.id {
            Some(id) => id,
            None => return Err(AppError::internal("updating a position that has no row")),
        };
        sqlx::query(
            "UPDATE demo_position SET side = $1, size = $2, avg_price = $3, leverage = $4, take_profit = $5, \
             stop_loss = $6, tpsl_updated_at = $7, updated_at = $8 WHERE id = $9",
        )
        .bind(p.side.clone())
        .bind(p.size)
        .bind(p.avg_price)
        .bind(p.leverage)
        .bind(p.take_profit)
        .bind(p.stop_loss)
        .bind(p.tpsl_updated_at)
        .bind(p.updated_at)
        .bind(id)
        .execute(self.conn()?)
        .await?;
        Ok(())
    }

    async fn insert_order(&mut self, o: &Order) -> AppResult<i64> {
        let id: i64 = sqlx::query_scalar::<_, i64>(
            "INSERT INTO demo_order (user_id, order_id, category, symbol, side, order_type, qty, filled_qty, \
             avg_price, value, fee, realised_pnl, status, reject_reason, created_at, updated_at, price, \
             time_in_force, reduce_only, leverage, take_profit, stop_loss, stop_order_type, trigger_price) \
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, \
             $20, $21, $22, $23, $24) RETURNING id",
        )
        .bind(o.user_id)
        .bind(o.order_id.clone())
        .bind(o.category.clone())
        .bind(o.symbol.clone())
        .bind(o.side.clone())
        .bind(o.order_type.clone())
        .bind(o.qty)
        .bind(o.filled_qty)
        .bind(o.avg_price)
        .bind(o.value)
        .bind(o.fee)
        .bind(o.realised_pnl)
        .bind(o.status.clone())
        .bind(o.reject_reason.clone())
        .bind(o.created_at)
        .bind(o.updated_at)
        .bind(o.price)
        .bind(o.time_in_force.clone())
        .bind(o.reduce_only)
        .bind(o.leverage)
        .bind(o.take_profit)
        .bind(o.stop_loss)
        .bind(o.stop_order_type.clone())
        .bind(o.trigger_price)
        .fetch_one(self.conn()?)
        .await?;
        Ok(id)
    }

    async fn update_order(&mut self, o: &Order) -> AppResult<()> {
        let id = match o.id {
            Some(id) => id,
            None => return Err(AppError::internal("updating an order that has no row")),
        };
        sqlx::query(
            "UPDATE demo_order SET qty = $1, filled_qty = $2, avg_price = $3, value = $4, fee = $5, \
             realised_pnl = $6, status = $7, reject_reason = $8, updated_at = $9, price = $10, \
             time_in_force = $11, reduce_only = $12, leverage = $13, take_profit = $14, stop_loss = $15, \
             stop_order_type = $16, trigger_price = $17 WHERE id = $18",
        )
        .bind(o.qty)
        .bind(o.filled_qty)
        .bind(o.avg_price)
        .bind(o.value)
        .bind(o.fee)
        .bind(o.realised_pnl)
        .bind(o.status.clone())
        .bind(o.reject_reason.clone())
        .bind(o.updated_at)
        .bind(o.price)
        .bind(o.time_in_force.clone())
        .bind(o.reduce_only)
        .bind(o.leverage)
        .bind(o.take_profit)
        .bind(o.stop_loss)
        .bind(o.stop_order_type.clone())
        .bind(o.trigger_price)
        .bind(id)
        .execute(self.conn()?)
        .await?;
        Ok(())
    }

    async fn delete_all(&mut self, user_id: i64) -> AppResult<()> {
        sqlx::query("DELETE FROM demo_position WHERE user_id = $1")
            .bind(user_id)
            .execute(self.conn()?)
            .await?;
        sqlx::query("DELETE FROM demo_order WHERE user_id = $1")
            .bind(user_id)
            .execute(self.conn()?)
            .await?;
        Ok(())
    }

    async fn commit(&mut self) -> AppResult<()> {
        if let Some(tx) = self.tx.take() {
            tx.commit().await?;
        }
        Ok(())
    }
}

// ---- in memory ---------------------------------------------------------------------------------------------------

#[cfg(test)]
pub use self::mem::{MemData, MemStore, MemTx};

/// The in-memory store: test builds only, so it isn't in the server or the Vercel function.
#[cfg(test)]
mod mem {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    use tokio::sync::{Mutex, OwnedMutexGuard};

    use super::super::rules::NEW;
    use super::*;
    use crate::market::LINEAR;

    /// The rows of the in-memory store.
    #[derive(Clone, Debug, Default)]
    pub struct MemData {
        pub accounts: Vec<Account>,
        pub positions: Vec<Position>,
        pub orders: Vec<Order>,
        next_id: i64,
    }

    impl MemData {
        fn next(&mut self) -> i64 {
            self.next_id += 1;
            self.next_id
        }
    }

    /// An in-memory store for tests. A transaction holds the whole store (like the account lock, only coarser)
    /// and restores the rows it found when dropped without `commit`. Enforces the unique user/category/symbol of
    /// positions. Test hooks: `fail_user` makes that user's account lock fail, `fail_watch` makes the next N
    /// `watch_list` calls fail.
    pub struct MemStore {
        data: Arc<Mutex<MemData>>,
        /// Transactions begun so far.
        pub transactions: AtomicUsize,
        /// Position loads (`positions`) so far: one per processing run.
        pub position_loads: Arc<AtomicUsize>,
        pub fail_user: std::sync::Mutex<Option<i64>>,
        pub fail_watch: AtomicUsize,
    }

    impl Default for MemStore {
        fn default() -> MemStore {
            MemStore::new()
        }
    }

    impl MemStore {
        pub fn new() -> MemStore {
            MemStore {
                data: Arc::new(Mutex::new(MemData::default())),
                transactions: AtomicUsize::new(0),
                position_loads: Arc::new(AtomicUsize::new(0)),
                fail_user: std::sync::Mutex::new(None),
                fail_watch: AtomicUsize::new(0),
            }
        }

        /// A copy of the rows.
        pub async fn rows(&self) -> MemData {
            self.data.lock().await.clone()
        }

        /// Changes the rows directly (tests).
        pub async fn edit<F: FnOnce(&mut MemData)>(&self, f: F) {
            let mut guard = self.data.lock().await;
            f(&mut guard);
        }
    }

    fn distinct(mut list: Vec<MarketRef>) -> Vec<MarketRef> {
        let mut seen: Vec<MarketRef> = Vec::new();
        list.retain(|r| {
            if seen.contains(r) {
                false
            } else {
                seen.push(r.clone());
                true
            }
        });
        list
    }

    #[async_trait]
    impl Store for MemStore {
        async fn begin(&self) -> AppResult<Box<dyn StoreTx>> {
            self.transactions.fetch_add(1, Ordering::SeqCst);
            let guard: OwnedMutexGuard<MemData> = self.data.clone().lock_owned().await;
            let snapshot = guard.clone();
            let fail_user = *self.fail_user.lock().unwrap_or_else(|p| p.into_inner());
            Ok(Box::new(MemTx {
                guard,
                snapshot: Some(snapshot),
                fail_user,
                position_loads: self.position_loads.clone(),
            }))
        }

        async fn account_exists(&self, user_id: i64) -> AppResult<bool> {
            let d = self.data.lock().await;
            Ok(d.accounts.iter().any(|a| a.user_id == user_id))
        }

        async fn create_account(
            &self,
            user_id: i64,
            balance: Decimal,
            now: DateTime<Utc>,
        ) -> AppResult<()> {
            let mut d = self.data.lock().await;
            if !d.accounts.iter().any(|a| a.user_id == user_id) {
                let id = d.next();
                d.accounts.push(Account {
                    id,
                    user_id,
                    balance,
                    created_at: Some(now),
                    reset_at: None,
                });
            }
            Ok(())
        }

        async fn markets_of(&self, user_id: i64) -> AppResult<Vec<MarketRef>> {
            let d = self.data.lock().await;
            Ok(distinct(
                d.positions
                    .iter()
                    .filter(|p| p.user_id == user_id)
                    .map(|p| MarketRef::new(p.user_id, &p.category, &p.symbol))
                    .collect(),
            ))
        }

        async fn open_markets_of(&self, user_id: i64) -> AppResult<Vec<MarketRef>> {
            let d = self.data.lock().await;
            Ok(distinct(
                d.orders
                    .iter()
                    .filter(|o| o.user_id == user_id && o.status == NEW)
                    .map(|o| MarketRef::new(o.user_id, &o.category, &o.symbol))
                    .collect(),
            ))
        }

        async fn watch_list(&self) -> AppResult<Vec<MarketRef>> {
            let failing = self.fail_watch.load(Ordering::SeqCst);
            if failing > 0 {
                self.fail_watch.store(failing - 1, Ordering::SeqCst);
                return Err(AppError::unavailable("database down"));
            }
            let d = self.data.lock().await;
            let mut out = distinct(
                d.orders
                    .iter()
                    .filter(|o| o.status == NEW)
                    .map(|o| MarketRef::new(o.user_id, &o.category, &o.symbol))
                    .collect(),
            );
            out.extend(distinct(
                d.positions
                    .iter()
                    .filter(|p| p.category == LINEAR)
                    .map(|p| MarketRef::new(p.user_id, &p.category, &p.symbol))
                    .collect(),
            ));
            Ok(out)
        }
    }

    /// An in-memory transaction.
    pub struct MemTx {
        guard: OwnedMutexGuard<MemData>,
        /// The rows as found: put back when dropped without commit.
        snapshot: Option<MemData>,
        fail_user: Option<i64>,
        position_loads: Arc<AtomicUsize>,
    }

    impl Drop for MemTx {
        fn drop(&mut self) {
            if let Some(saved) = self.snapshot.take() {
                *self.guard = saved;
            }
        }
    }

    fn clean_position(p: &Position) -> Position {
        let mut c = p.clone();
        c.dirty = false;
        c.touched = false;
        c
    }

    fn clean_order(o: &Order) -> Order {
        let mut c = o.clone();
        c.dirty = false;
        c.saved = true;
        c
    }

    #[async_trait]
    impl StoreTx for MemTx {
        async fn lock_account(&mut self, user_id: i64) -> AppResult<Option<Account>> {
            if self.fail_user == Some(user_id) {
                return Err(AppError::internal("boom"));
            }
            Ok(self
                .guard
                .accounts
                .iter()
                .find(|a| a.user_id == user_id)
                .cloned())
        }

        async fn create_account(
            &mut self,
            user_id: i64,
            balance: Decimal,
            now: DateTime<Utc>,
        ) -> AppResult<Account> {
            if let Some(a) = self.guard.accounts.iter().find(|a| a.user_id == user_id) {
                return Ok(a.clone());
            }
            let id = self.guard.next();
            let a = Account {
                id,
                user_id,
                balance,
                created_at: Some(now),
                reset_at: None,
            };
            self.guard.accounts.push(a.clone());
            Ok(a)
        }

        async fn save_account(&mut self, account: &Account) -> AppResult<()> {
            if let Some(a) = self.guard.accounts.iter_mut().find(|a| a.id == account.id) {
                a.balance = account.balance;
                a.reset_at = account.reset_at;
            }
            Ok(())
        }

        async fn positions(&mut self, user_id: i64) -> AppResult<Vec<Position>> {
            self.position_loads.fetch_add(1, Ordering::SeqCst);
            let mut out: Vec<Position> = self
                .guard
                .positions
                .iter()
                .filter(|p| p.user_id == user_id)
                .map(clean_position)
                .collect();
            out.sort_by_key(|p| p.id);
            Ok(out)
        }

        async fn open_orders(&mut self, user_id: i64) -> AppResult<Vec<Order>> {
            let mut out: Vec<Order> = self
                .guard
                .orders
                .iter()
                .filter(|o| o.user_id == user_id && o.status == NEW)
                .map(clean_order)
                .collect();
            out.sort_by_key(|o| o.id);
            Ok(out)
        }

        async fn position(
            &mut self,
            user_id: i64,
            category: &str,
            symbol: &str,
        ) -> AppResult<Option<Position>> {
            Ok(self
                .guard
                .positions
                .iter()
                .find(|p| p.user_id == user_id && p.category == category && p.symbol == symbol)
                .map(clean_position))
        }

        async fn order_by_order_id(
            &mut self,
            user_id: i64,
            order_id: &str,
        ) -> AppResult<Option<Order>> {
            Ok(self
                .guard
                .orders
                .iter()
                .find(|o| o.user_id == user_id && o.order_id == order_id)
                .map(clean_order))
        }

        async fn history(
            &mut self,
            user_id: i64,
            category: &str,
            symbol: Option<&str>,
            limit: i64,
        ) -> AppResult<Vec<Order>> {
            let mut out: Vec<Order> = self
                .guard
                .orders
                .iter()
                .filter(|o| {
                    o.user_id == user_id
                        && o.category == category
                        && o.status != NEW
                        && symbol.map(|s| o.symbol == s).unwrap_or(true)
                })
                .map(clean_order)
                .collect();
            out.sort_by(|x, y| {
                let tx = x.updated_at.unwrap_or(x.created_at);
                let ty = y.updated_at.unwrap_or(y.created_at);
                ty.cmp(&tx).then_with(|| y.id.cmp(&x.id))
            });
            out.truncate(limit.max(0) as usize);
            Ok(out)
        }

        async fn delete_position(&mut self, id: i64) -> AppResult<()> {
            self.guard.positions.retain(|p| p.id != Some(id));
            Ok(())
        }

        async fn insert_position(&mut self, p: &Position) -> AppResult<i64> {
            let clash = self.guard.positions.iter().any(|q| {
                q.user_id == p.user_id && q.category == p.category && q.symbol == p.symbol
            });
            if clash {
                return Err(AppError::internal(
                    "duplicate key value violates unique constraint (user_id, category, symbol)",
                ));
            }
            let id = self.guard.next();
            let mut row = clean_position(p);
            row.id = Some(id);
            self.guard.positions.push(row);
            Ok(id)
        }

        async fn update_position(&mut self, p: &Position) -> AppResult<()> {
            let row = clean_position(p);
            match self
                .guard
                .positions
                .iter_mut()
                .find(|q| q.id.is_some() && q.id == p.id)
            {
                Some(q) => {
                    *q = row;
                    Ok(())
                }
                None => Err(AppError::internal("updating a position that has no row")),
            }
        }

        async fn insert_order(&mut self, o: &Order) -> AppResult<i64> {
            let id = self.guard.next();
            let mut row = clean_order(o);
            row.id = Some(id);
            self.guard.orders.push(row);
            Ok(id)
        }

        async fn update_order(&mut self, o: &Order) -> AppResult<()> {
            let row = clean_order(o);
            match self
                .guard
                .orders
                .iter_mut()
                .find(|q| q.id.is_some() && q.id == o.id)
            {
                Some(q) => {
                    *q = row;
                    Ok(())
                }
                None => Err(AppError::internal("updating an order that has no row")),
            }
        }

        async fn delete_all(&mut self, user_id: i64) -> AppResult<()> {
            self.guard.positions.retain(|p| p.user_id != user_id);
            self.guard.orders.retain(|o| o.user_id != user_id);
            Ok(())
        }

        async fn commit(&mut self) -> AppResult<()> {
            self.snapshot = None;
            Ok(())
        }
    }
}
