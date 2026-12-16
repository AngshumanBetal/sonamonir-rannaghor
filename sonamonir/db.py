import logging
import os
import re
import shutil
import sqlite3
from contextlib import contextmanager
from datetime import datetime
from pathlib import Path

from werkzeug.security import generate_password_hash

from sonamonir.utils import IST, now_ist_str

logger = logging.getLogger(__name__)

SCHEMA_VERSION = 2

DEFAULT_CATEGORY_MAP = {
    "সবজি ভাত": ("Lunch / Noon", 45.0),
    "ডিম ভাত": ("Lunch / Noon", 55.0),
    "মাংস ভাত": ("Lunch / Noon", 80.0),
    "মাছ ভাত": ("Lunch / Noon", 80.0),
    "রুটি মাংস": ("Dinner / Night", 65.0),
    "রুটি আলুরদম": ("Dinner / Night", 49.0),
}


def _translate_sql_for_postgres(sql: str) -> str:
    """Translate SQLite-style SQL queries cleanly for PostgreSQL execution."""
    pg_sql = sql.replace("?", "%s")
    pg_sql = re.sub(r"\bAUTOINCREMENT\b", "", pg_sql, flags=re.IGNORECASE)
    pg_sql = re.sub(
        r"INTEGER\s+PRIMARY\s+KEY\s*",
        "SERIAL PRIMARY KEY ",
        pg_sql,
        flags=re.IGNORECASE,
    )
    if "INSERT OR IGNORE INTO" in pg_sql.upper():
        pg_sql = re.sub(
            r"INSERT\s+OR\s+IGNORE\s+INTO",
            "INSERT INTO",
            pg_sql,
            flags=re.IGNORECASE,
        )
        if "ON CONFLICT" not in pg_sql.upper():
            pg_sql = pg_sql.rstrip().rstrip(";") + " ON CONFLICT DO NOTHING"
    return pg_sql


class PostgresCursorWrapper:
    def __init__(self, cur):
        self._cur = cur

    @property
    def rowcount(self) -> int:
        return self._cur.rowcount

    @property
    def lastrowid(self) -> int | None:
        try:
            row = self._cur.fetchone()
            if isinstance(row, dict) and "id" in row:
                return row["id"]
        except Exception:
            pass
        return None

    def fetchone(self):
        return self._cur.fetchone()

    def fetchall(self):
        return self._cur.fetchall()


class DatabaseConnection:
    """Unified DB wrapper supporting SQLite (local) and PostgreSQL (production)."""

    def __init__(self, dsn_or_path: str):
        self.raw_dsn = dsn_or_path
        self.is_postgres = dsn_or_path.startswith(("postgres://", "postgresql://"))
        if self.is_postgres:
            import psycopg
            from psycopg.rows import dict_row

            dsn = dsn_or_path
            if dsn.startswith("postgres://"):
                dsn = "postgresql://" + dsn[len("postgres://") :]
            self._conn = psycopg.connect(dsn, row_factory=dict_row)
        else:
            self._conn = sqlite3.connect(
                dsn_or_path,
                detect_types=sqlite3.PARSE_DECLTYPES,
                timeout=30.0,
            )
            self._conn.row_factory = sqlite3.Row
            self._conn.execute("PRAGMA foreign_keys = ON")

    def execute(self, sql: str, params=()):
        if not self.is_postgres:
            return self._conn.execute(sql, params)

        pg_sql = _translate_sql_for_postgres(sql)
        is_insert = pg_sql.lstrip().upper().startswith("INSERT")
        if is_insert and "RETURNING" not in pg_sql.upper() and "ON CONFLICT" not in pg_sql.upper():
            pg_sql = pg_sql.rstrip().rstrip(";") + " RETURNING id"
        cur = self._conn.execute(pg_sql, params)
        return PostgresCursorWrapper(cur)

    def executemany(self, sql: str, seq_of_params):
        if not self.is_postgres:
            return self._conn.executemany(sql, seq_of_params)
        pg_sql = _translate_sql_for_postgres(sql)
        cur = self._conn.cursor()
        cur.executemany(pg_sql, seq_of_params)
        return cur

    def commit(self) -> None:
        self._conn.commit()

    def rollback(self) -> None:
        self._conn.rollback()

    def close(self) -> None:
        self._conn.close()

    @contextmanager
    def transaction(self):
        try:
            yield self
            self.commit()
        except Exception:
            self.rollback()
            raise


def get_database_dsn(configured_db: str) -> str:
    env_url = (os.environ.get("DATABASE_URL") or "").strip()
    if env_url and not configured_db.endswith(".db"):
        return env_url
    if env_url and "sonamonir_rannaghor.db" in configured_db and "pytest" not in configured_db:
        return env_url
    return configured_db


def backup_sqlite_db(db_path: Path, backup_dir: Path, prefix: str = "auto") -> Path | None:
    """Create a safe SQLite online backup before migrations or on manual backup."""
    if not db_path.exists() or db_path.stat().st_size == 0:
        return None
    backup_dir.mkdir(parents=True, exist_ok=True)
    ts = datetime.now(IST).strftime("%Y%m%d_%H%M%S")
    dest = backup_dir / f"sonamonir_{prefix}_{ts}.db"
    src_conn = sqlite3.connect(str(db_path), timeout=30.0)
    dst_conn = sqlite3.connect(str(dest), timeout=30.0)
    try:
        src_conn.backup(dst_conn)
    finally:
        dst_conn.close()
        src_conn.close()
    return dest


def list_backups(backup_dir: Path) -> list[dict]:
    if not backup_dir.exists():
        return []
    items = []
    for p in sorted(backup_dir.glob("*.db"), key=lambda x: x.stat().st_mtime, reverse=True):
        st = p.stat()
        items.append(
            {
                "filename": p.name,
                "size_kb": round(st.st_size / 1024, 1),
                "modified": datetime.fromtimestamp(st.st_mtime, IST).strftime("%d-%b-%Y %H:%M"),
            }
        )
    return items


def restore_sqlite_backup(backup_file: Path, target_db_path: Path) -> None:
    if not backup_file.exists():
        raise FileNotFoundError("Backup file not found.")
    src_conn = sqlite3.connect(str(backup_file), timeout=30.0)
    dst_conn = sqlite3.connect(str(target_db_path), timeout=30.0)
    try:
        src_conn.backup(dst_conn)
    finally:
        dst_conn.close()
        src_conn.close()


def _ensure_sqlite_columns(db: DatabaseConnection, table: str, columns: dict[str, str]) -> None:
    if db.is_postgres:
        for col, col_def in columns.items():
            db.execute(f"ALTER TABLE {table} ADD COLUMN IF NOT EXISTS {col} {col_def}")
        return
    existing = {row["name"] for row in db.execute(f"PRAGMA table_info({table})").fetchall()}
    for col, col_def in columns.items():
        if col not in existing:
            db.execute(f"ALTER TABLE {table} ADD COLUMN {col} {col_def}")


def run_migrations(db: DatabaseConnection, backup_dir: Path | None = None) -> None:
    """Create and safely migrate all application tables and indexes."""
    if not db.is_postgres:
        db.execute("PRAGMA journal_mode=WAL")
        db_file = Path(db.raw_dsn)
        # Create pre-migration backup if upgrading an existing non-test DB
        if backup_dir and db_file.exists() and "pytest" not in str(db_file):
            has_mig = db.execute(
                "SELECT name FROM sqlite_master WHERE type='table' AND name='schema_migrations'"
            ).fetchone()
            if has_mig is None:
                backup_sqlite_db(db_file, backup_dir, prefix="pre_v2_migration")

    db.execute(
        """
        CREATE TABLE IF NOT EXISTS schema_migrations (
            version INTEGER PRIMARY KEY,
            applied_at TEXT NOT NULL
        )
        """
    )

    db.execute(
        """
        CREATE TABLE IF NOT EXISTS users (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            username TEXT UNIQUE NOT NULL,
            full_name TEXT NOT NULL,
            password_hash TEXT NOT NULL,
            role TEXT NOT NULL CHECK(role IN ('customer', 'manager')),
            email TEXT DEFAULT '',
            phone TEXT DEFAULT '',
            notes TEXT DEFAULT '',
            opening_due REAL NOT NULL DEFAULT 0.0,
            opening_advance REAL NOT NULL DEFAULT 0.0,
            is_active INTEGER NOT NULL DEFAULT 1,
            avatar_path TEXT DEFAULT '',
            language TEXT NOT NULL DEFAULT 'en',
            theme TEXT NOT NULL DEFAULT 'light',
            session_version INTEGER NOT NULL DEFAULT 1,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
        """
    )
    _ensure_sqlite_columns(
        db,
        "users",
        {
            "email": "TEXT DEFAULT ''",
            "phone": "TEXT DEFAULT ''",
            "notes": "TEXT DEFAULT ''",
            "opening_due": "REAL NOT NULL DEFAULT 0.0",
            "opening_advance": "REAL NOT NULL DEFAULT 0.0",
            "is_active": "INTEGER NOT NULL DEFAULT 1",
            "avatar_path": "TEXT DEFAULT ''",
            "language": "TEXT NOT NULL DEFAULT 'en'",
            "theme": "TEXT NOT NULL DEFAULT 'light'",
            "session_version": "INTEGER NOT NULL DEFAULT 1",
        },
    )
    if not db.is_postgres:
        db.execute(
            """
            CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email_nonempty
            ON users(lower(email)) WHERE email IS NOT NULL AND email != ''
            """
        )

    db.execute(
        """
        CREATE TABLE IF NOT EXISTS password_reset_tokens (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id INTEGER NOT NULL,
            token_hash TEXT NOT NULL,
            expires_at INTEGER NOT NULL,
            used INTEGER NOT NULL DEFAULT 0,
            created_at INTEGER NOT NULL
        )
        """
    )

    db.execute(
        """
        CREATE TABLE IF NOT EXISTS otp_codes (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id INTEGER NOT NULL,
            email TEXT NOT NULL,
            expected_role TEXT NOT NULL CHECK(expected_role IN ('customer', 'manager')),
            otp_hash TEXT NOT NULL,
            expires_at INTEGER NOT NULL,
            attempts INTEGER NOT NULL DEFAULT 0,
            used INTEGER NOT NULL DEFAULT 0,
            created_at INTEGER NOT NULL
        )
        """
    )

    db.execute(
        """
        CREATE TABLE IF NOT EXISTS menu_categories (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT UNIQUE NOT NULL,
            sort_order INTEGER NOT NULL DEFAULT 0
        )
        """
    )

    db.execute(
        """
        CREATE TABLE IF NOT EXISTS menu_items (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT UNIQUE NOT NULL,
            category TEXT NOT NULL DEFAULT 'Lunch / Noon',
            price REAL NOT NULL DEFAULT 50.0,
            image_url TEXT DEFAULT '',
            is_available INTEGER NOT NULL DEFAULT 1,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
        """
    )
    _ensure_sqlite_columns(
        db,
        "menu_items",
        {
            "category": "TEXT NOT NULL DEFAULT 'Lunch / Noon'",
            "price": "REAL NOT NULL DEFAULT 50.0",
            "image_url": "TEXT DEFAULT ''",
            "is_available": "INTEGER NOT NULL DEFAULT 1",
        },
    )

    db.execute(
        """
        CREATE TABLE IF NOT EXISTS meal_entries (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            meal_date TEXT NOT NULL,
            customer_name TEXT NOT NULL,
            slot TEXT NOT NULL CHECK(slot IN ('morning', 'noon', 'night')),
            amount REAL NOT NULL DEFAULT 0.0,
            item_name TEXT NOT NULL DEFAULT '',
            quantity INTEGER NOT NULL DEFAULT 1,
            unit_price REAL NOT NULL DEFAULT 0.0,
            idempotency_key TEXT DEFAULT '',
            is_cancelled INTEGER NOT NULL DEFAULT 0,
            cancelled_reason TEXT DEFAULT '',
            cancelled_by TEXT DEFAULT '',
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            UNIQUE(meal_date, customer_name, slot)
        )
        """
    )
    _ensure_sqlite_columns(
        db,
        "meal_entries",
        {
            "quantity": "INTEGER NOT NULL DEFAULT 1",
            "unit_price": "REAL NOT NULL DEFAULT 0.0",
            "idempotency_key": "TEXT DEFAULT ''",
            "is_cancelled": "INTEGER NOT NULL DEFAULT 0",
            "cancelled_reason": "TEXT DEFAULT ''",
            "cancelled_by": "TEXT DEFAULT ''",
        },
    )
    db.execute("CREATE INDEX IF NOT EXISTS idx_meal_entries_date ON meal_entries(meal_date)")
    db.execute("CREATE INDEX IF NOT EXISTS idx_meal_entries_cust ON meal_entries(customer_name)")

    db.execute(
        """
        CREATE TABLE IF NOT EXISTS meal_entry_items (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            meal_entry_id INTEGER NOT NULL,
            item_name TEXT NOT NULL,
            quantity INTEGER NOT NULL DEFAULT 1,
            unit_price REAL NOT NULL DEFAULT 0.0,
            line_total REAL NOT NULL DEFAULT 0.0
        )
        """
    )

    db.execute(
        """
        CREATE TABLE IF NOT EXISTS meal_orders (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            customer_username TEXT NOT NULL,
            customer_name TEXT NOT NULL,
            order_date TEXT NOT NULL,
            slot TEXT NOT NULL CHECK(slot IN ('morning', 'noon', 'night')),
            item_name TEXT NOT NULL,
            quantity INTEGER NOT NULL DEFAULT 1,
            unit_price REAL NOT NULL DEFAULT 0.0,
            total_amount REAL NOT NULL DEFAULT 0.0,
            notes TEXT NOT NULL DEFAULT '',
            status TEXT NOT NULL DEFAULT 'pending',
            billed INTEGER NOT NULL DEFAULT 0,
            idempotency_key TEXT DEFAULT '',
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
        """
    )
    _ensure_sqlite_columns(
        db,
        "meal_orders",
        {
            "unit_price": "REAL NOT NULL DEFAULT 0.0",
            "total_amount": "REAL NOT NULL DEFAULT 0.0",
            "billed": "INTEGER NOT NULL DEFAULT 0",
            "idempotency_key": "TEXT DEFAULT ''",
            "updated_at": "TEXT DEFAULT ''",
        },
    )
    db.execute("CREATE INDEX IF NOT EXISTS idx_meal_orders_cust ON meal_orders(customer_username)")

    db.execute(
        """
        CREATE TABLE IF NOT EXISTS payments (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            receipt_no TEXT DEFAULT '',
            customer_name TEXT NOT NULL,
            amount REAL NOT NULL,
            payment_date TEXT NOT NULL,
            method TEXT NOT NULL DEFAULT 'UPI',
            reference_no TEXT DEFAULT '',
            screenshot_path TEXT DEFAULT '',
            status TEXT NOT NULL DEFAULT 'verified',
            is_advance INTEGER NOT NULL DEFAULT 0,
            note TEXT NOT NULL DEFAULT '',
            verified_by TEXT DEFAULT '',
            idempotency_key TEXT DEFAULT '',
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
        """
    )
    _ensure_sqlite_columns(
        db,
        "payments",
        {
            "receipt_no": "TEXT DEFAULT ''",
            "reference_no": "TEXT DEFAULT ''",
            "screenshot_path": "TEXT DEFAULT ''",
            "status": "TEXT NOT NULL DEFAULT 'verified'",
            "is_advance": "INTEGER NOT NULL DEFAULT 0",
            "verified_by": "TEXT DEFAULT ''",
            "idempotency_key": "TEXT DEFAULT ''",
        },
    )
    db.execute("CREATE INDEX IF NOT EXISTS idx_payments_cust ON payments(customer_name)")
    if not db.is_postgres:
        db.execute(
            """
            CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_ref_nonempty
            ON payments(reference_no) WHERE reference_no IS NOT NULL AND reference_no != '' AND status != 'rejected'
            """
        )
        db.execute(
            """
            CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_idem_nonempty
            ON payments(idempotency_key) WHERE idempotency_key IS NOT NULL AND idempotency_key != ''
            """
        )

    db.execute(
        """
        CREATE TABLE IF NOT EXISTS monthly_bills (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            invoice_no TEXT UNIQUE NOT NULL,
            customer_name TEXT NOT NULL,
            billing_month TEXT NOT NULL,
            opening_balance REAL NOT NULL DEFAULT 0.0,
            meal_charges REAL NOT NULL DEFAULT 0.0,
            payments_applied REAL NOT NULL DEFAULT 0.0,
            closing_balance REAL NOT NULL DEFAULT 0.0,
            generated_at TEXT NOT NULL,
            UNIQUE(customer_name, billing_month)
        )
        """
    )

    db.execute(
        """
        CREATE TABLE IF NOT EXISTS expenses (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            expense_date TEXT NOT NULL,
            category TEXT NOT NULL,
            amount REAL NOT NULL,
            paid_by TEXT NOT NULL DEFAULT 'Business',
            payment_method TEXT NOT NULL DEFAULT 'Cash',
            description TEXT DEFAULT '',
            receipt_path TEXT DEFAULT '',
            is_recurring INTEGER NOT NULL DEFAULT 0,
            recurrence_day INTEGER DEFAULT NULL,
            is_deleted INTEGER NOT NULL DEFAULT 0,
            updated_at TEXT NOT NULL
        )
        """
    )
    db.execute("CREATE INDEX IF NOT EXISTS idx_expenses_date ON expenses(expense_date)")

    db.execute(
        """
        CREATE TABLE IF NOT EXISTS partnership_rules (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            partner1_name TEXT NOT NULL DEFAULT 'Angshuman',
            partner1_pct REAL NOT NULL DEFAULT 15.0,
            partner2_name TEXT NOT NULL DEFAULT 'Business Partner',
            partner2_pct REAL NOT NULL DEFAULT 85.0,
            gas_split_p1_pct REAL NOT NULL DEFAULT 50.0,
            veg_payer TEXT NOT NULL DEFAULT 'partner1',
            grocery_payer TEXT NOT NULL DEFAULT 'partner2',
            effective_from TEXT NOT NULL DEFAULT '2026-10-01',
            created_at TEXT NOT NULL
        )
        """
    )

    db.execute(
        """
        CREATE TABLE IF NOT EXISTS partner_ledger (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            entry_date TEXT NOT NULL,
            partner_name TEXT NOT NULL,
            entry_type TEXT NOT NULL CHECK(entry_type IN ('investment', 'withdrawal', 'settlement', 'reimbursement')),
            amount REAL NOT NULL,
            note TEXT DEFAULT '',
            created_at TEXT NOT NULL
        )
        """
    )

    db.execute(
        """
        CREATE TABLE IF NOT EXISTS sheets_retry_queue (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            op_type TEXT NOT NULL,
            payload_json TEXT NOT NULL,
            attempts INTEGER NOT NULL DEFAULT 0,
            last_error TEXT DEFAULT '',
            status TEXT NOT NULL DEFAULT 'pending',
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        )
        """
    )

    db.execute(
        """
        CREATE TABLE IF NOT EXISTS sheets_sync_log (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            direction TEXT NOT NULL,
            status TEXT NOT NULL,
            summary TEXT NOT NULL,
            error_detail TEXT DEFAULT '',
            created_at TEXT NOT NULL
        )
        """
    )

    db.execute(
        """
        CREATE TABLE IF NOT EXISTS email_logs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            recipient TEXT NOT NULL,
            subject TEXT NOT NULL,
            template_type TEXT NOT NULL,
            status TEXT NOT NULL,
            idempotency_key TEXT DEFAULT '',
            error_detail TEXT DEFAULT '',
            created_at TEXT NOT NULL
        )
        """
    )

    db.execute(
        """
        CREATE TABLE IF NOT EXISTS notifications (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            target_username TEXT NOT NULL,
            title TEXT NOT NULL,
            message TEXT NOT NULL,
            link TEXT DEFAULT '',
            is_read INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL
        )
        """
    )

    db.execute(
        """
        CREATE TABLE IF NOT EXISTS food_reviews (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            customer_username TEXT NOT NULL,
            customer_name TEXT NOT NULL,
            item_name TEXT NOT NULL,
            rating INTEGER NOT NULL CHECK(rating BETWEEN 1 AND 5),
            comment TEXT DEFAULT '',
            created_at TEXT NOT NULL
        )
        """
    )

    db.execute(
        """
        CREATE TABLE IF NOT EXISTS audit_logs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            actor_username TEXT NOT NULL,
            actor_role TEXT NOT NULL,
            action TEXT NOT NULL,
            entity_type TEXT NOT NULL,
            entity_id TEXT DEFAULT '',
            details_json TEXT DEFAULT '{}',
            created_at TEXT NOT NULL
        )
        """
    )

    db.execute(
        """
        CREATE TABLE IF NOT EXISTS sync_metadata (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        )
        """
    )

    # Seed default categories
    for idx, cat in enumerate(
        ("Breakfast / Morning", "Lunch / Noon", "Dinner / Night", "Specials & Extras"), start=1
    ):
        db.execute(
            "INSERT OR IGNORE INTO menu_categories (name, sort_order) VALUES (?, ?)",
            (cat, idx),
        )

    # Seed default partnership rule if empty
    has_rule = db.execute("SELECT 1 FROM partnership_rules LIMIT 1").fetchone()
    if has_rule is None:
        db.execute(
            """
            INSERT INTO partnership_rules
            (partner1_name, partner1_pct, partner2_name, partner2_pct, gas_split_p1_pct, veg_payer, grocery_payer, effective_from, created_at)
            VALUES ('Angshuman', 15.0, 'Business Partner', 85.0, 50.0, 'partner1', 'partner2', '2026-10-01', ?)
            """,
            (now_ist_str(),),
        )

    # Seed default demo users (preserving existing accounts & passwords)
    demo_users = [
        ("customer", "Asha Rahman", "customer123", "customer"),
        ("manager", "Karim Uddin", "manager123", "manager"),
    ]
    for username, full_name, raw_password, role in demo_users:
        existing = db.execute(
            "SELECT id FROM users WHERE username = ?", (username,)
        ).fetchone()
        if existing is None:
            db.execute(
                """
                INSERT INTO users (username, full_name, password_hash, role)
                VALUES (?, ?, ?, ?)
                """,
                (username, full_name, generate_password_hash(raw_password), role),
            )

    # Populate default prices/categories on existing menu_items rows if still at defaults
    for item_name, (cat, price) in DEFAULT_CATEGORY_MAP.items():
        db.execute(
            """
            UPDATE menu_items
            SET category = ?, price = ?
            WHERE name = ? AND price = 50.0 AND category = 'Lunch / Noon'
            """,
            (cat, price, item_name),
        )

    # Record migration version
    db.execute(
        "INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (?, ?)",
        (SCHEMA_VERSION, now_ist_str()),
    )
    db.commit()
