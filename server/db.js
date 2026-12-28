import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import pg from 'pg';
import { BACKUPS_DIR, DEFAULT_DB_PATH } from './config.js';
import { nowIstStr } from './utils/helpers.js';
import { hashPassword } from './utils/password.js';

const { Pool } = pg;

export function isPostgresDsn(target) {
  return typeof target === 'string' && /^postgres(ql)?:\/\//i.test(target.trim());
}

/** Convert SQLite `?` placeholders to PostgreSQL `$1, $2...` placeholders safely outside strings. */
function toPgPlaceholders(sql) {
  let idx = 0;
  let out = '';
  let inSingle = false;
  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i];
    if (ch === "'") {
      out += ch;
      if (inSingle && sql[i + 1] === "'") {
        out += "'";
        i += 1;
      } else {
        inSingle = !inSingle;
      }
    } else if (ch === '?' && !inSingle) {
      idx += 1;
      out += `$${idx}`;
    } else {
      out += ch;
    }
  }
  return out;
}

/**
 * Unified async DB wrapper supporting both built-in node:sqlite (local) and
 * PostgreSQL (production DATABASE_URL) with identical query API:
 *   db.get(sql, params), db.all(sql, params), db.run(sql, params), db.exec(sql), db.transaction(fn)
 */
export function createDatabase(target = DEFAULT_DB_PATH) {
  if (isPostgresDsn(target)) {
    const pool = new Pool({ connectionString: target, ssl: process.env.PGSSLMODE === 'disable' && process.env.NODE_ENV !== 'production' && !process.env.RENDER ? false : { rejectUnauthorized: true } });
    return {
      dialect: 'postgres',
      target,
      async get(sql, params = []) {
        const res = await pool.query(toPgPlaceholders(sql), params);
        return res.rows[0] || null;
      },
      async all(sql, params = []) {
        const res = await pool.query(toPgPlaceholders(sql), params);
        return res.rows;
      },
      async run(sql, params = []) {
        let q = toPgPlaceholders(sql);
        const isInsert = /^\s*INSERT\b/i.test(q) && !/\bRETURNING\b/i.test(q);
        if (isInsert) {
          try {
            const res = await pool.query(`${q} RETURNING id`, params);
            return { changes: res.rowCount || 0, lastInsertRowid: res.rows[0]?.id ?? null };
          } catch {
            const res = await pool.query(q, params);
            return { changes: res.rowCount || 0, lastInsertRowid: null };
          }
        }
        const res = await pool.query(q, params);
        return { changes: res.rowCount || 0, lastInsertRowid: null };
      },
      async exec(sql) {
        await pool.query(sql);
      },
      async transaction(fn) {
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          const txDb = {
            dialect: 'postgres',
            target,
            async get(sql, params = []) {
              const res = await client.query(toPgPlaceholders(sql), params);
              return res.rows[0] || null;
            },
            async all(sql, params = []) {
              const res = await client.query(toPgPlaceholders(sql), params);
              return res.rows;
            },
            async run(sql, params = []) {
              const res = await client.query(toPgPlaceholders(sql), params);
              return { changes: res.rowCount || 0, lastInsertRowid: res.rows[0]?.id ?? null };
            },
          };
          const out = await fn(txDb);
          await client.query('COMMIT');
          return out;
        } catch (err) {
          await client.query('ROLLBACK');
          throw err;
        } finally {
          client.release();
        }
      },
      async close() {
        await pool.end();
      },
    };
  }

  const dbPath = path.resolve(String(target));
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const raw = new DatabaseSync(dbPath);
  raw.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');

  const wrapper = {
    dialect: 'sqlite',
    target: dbPath,
    raw,
    async get(sql, params = []) {
      return raw.prepare(sql).get(...params) || null;
    },
    async all(sql, params = []) {
      return raw.prepare(sql).all(...params);
    },
    async run(sql, params = []) {
      const res = raw.prepare(sql).run(...params);
      return {
        changes: Number(res.changes || 0),
        lastInsertRowid: res.lastInsertRowid !== undefined ? Number(res.lastInsertRowid) : null,
      };
    },
    async exec(sql) {
      raw.exec(sql);
    },
    async transaction(fn) {
      raw.exec('BEGIN IMMEDIATE');
      try {
        const result = await fn(wrapper);
        raw.exec('COMMIT');
        return result;
      } catch (err) {
        try {
          raw.exec('ROLLBACK');
        } catch {
          // ignore
        }
        throw err;
      }
    },
    async close() {
      raw.close();
    },
  };

  return wrapper;
}

async function ensureColumns(db, tableName, colDefs) {
  if (db.dialect === 'sqlite') {
    const existing = new Set((await db.all(`PRAGMA table_info(${tableName})`)).map((r) => r.name));
    for (const [col, def] of Object.entries(colDefs)) {
      if (!existing.has(col)) {
        await db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${col} ${def}`);
      }
    }
  } else {
    for (const [col, def] of Object.entries(colDefs)) {
      await db.exec(`ALTER TABLE ${tableName} ADD COLUMN IF NOT EXISTS ${col} ${def}`);
    }
  }
}

export async function runMigrations(db, backupDir = BACKUPS_DIR) {
  const idType = db.dialect === 'postgres' ? 'SERIAL PRIMARY KEY' : 'INTEGER PRIMARY KEY AUTOINCREMENT';
  const tsType = db.dialect === 'postgres' ? 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP' : 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP';
  const realType = db.dialect === 'postgres' ? 'DOUBLE PRECISION' : 'REAL';

  await db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      applied_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sync_metadata (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS users (
      id ${idType},
      username TEXT UNIQUE NOT NULL,
      full_name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('customer', 'manager')),
      email TEXT DEFAULT '',
      phone TEXT DEFAULT '',
      notes TEXT DEFAULT '',
      opening_due ${realType} NOT NULL DEFAULT 0.0,
      opening_advance ${realType} NOT NULL DEFAULT 0.0,
      is_active INTEGER NOT NULL DEFAULT 1,
      avatar_path TEXT DEFAULT '',
      language TEXT NOT NULL DEFAULT 'en',
      theme TEXT NOT NULL DEFAULT 'light',
      session_version INTEGER NOT NULL DEFAULT 1,
      created_at ${tsType}
    );
    CREATE TABLE IF NOT EXISTS menu_categories (
      id ${idType},
      name TEXT UNIQUE NOT NULL,
      sort_order INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS menu_items (
      id ${idType},
      name TEXT UNIQUE NOT NULL,
      category TEXT NOT NULL DEFAULT 'Lunch / Noon',
      price ${realType} NOT NULL DEFAULT 50.0,
      image_url TEXT DEFAULT '',
      is_available INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE IF NOT EXISTS meal_entries (
      id ${idType},
      meal_date TEXT NOT NULL,
      customer_name TEXT NOT NULL,
      slot TEXT NOT NULL CHECK(slot IN ('morning', 'noon', 'night')),
      amount ${realType} NOT NULL DEFAULT 0.0,
      item_name TEXT NOT NULL DEFAULT '',
      quantity INTEGER NOT NULL DEFAULT 1,
      unit_price ${realType} NOT NULL DEFAULT 0.0,
      idempotency_key TEXT DEFAULT '',
      is_cancelled INTEGER NOT NULL DEFAULT 0,
      cancelled_reason TEXT DEFAULT '',
      cancelled_by TEXT DEFAULT '',
      updated_at ${tsType},
      UNIQUE(meal_date, customer_name, slot)
    );
    CREATE TABLE IF NOT EXISTS meal_entry_items (
      id ${idType},
      meal_entry_id INTEGER NOT NULL,
      item_name TEXT NOT NULL,
      quantity INTEGER NOT NULL DEFAULT 1,
      unit_price ${realType} NOT NULL DEFAULT 0.0,
      line_total ${realType} NOT NULL DEFAULT 0.0
    );
    CREATE TABLE IF NOT EXISTS meal_orders (
      id ${idType},
      customer_username TEXT NOT NULL,
      customer_name TEXT NOT NULL,
      order_date TEXT NOT NULL,
      slot TEXT NOT NULL CHECK(slot IN ('morning', 'noon', 'night')),
      item_name TEXT NOT NULL,
      quantity INTEGER NOT NULL DEFAULT 1,
      unit_price ${realType} NOT NULL DEFAULT 0.0,
      total_amount ${realType} NOT NULL DEFAULT 0.0,
      notes TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending',
      billed INTEGER NOT NULL DEFAULT 0,
      idempotency_key TEXT DEFAULT '',
      updated_at TEXT DEFAULT '',
      created_at ${tsType}
    );
    CREATE TABLE IF NOT EXISTS payments (
      id ${idType},
      receipt_no TEXT DEFAULT '',
      customer_name TEXT NOT NULL,
      amount ${realType} NOT NULL,
      payment_date TEXT NOT NULL,
      method TEXT NOT NULL DEFAULT 'UPI',
      reference_no TEXT DEFAULT '',
      screenshot_path TEXT DEFAULT '',
      status TEXT NOT NULL DEFAULT 'verified',
      is_advance INTEGER NOT NULL DEFAULT 0,
      note TEXT NOT NULL DEFAULT '',
      verified_by TEXT DEFAULT '',
      idempotency_key TEXT DEFAULT '',
      created_at ${tsType}
    );
    CREATE TABLE IF NOT EXISTS monthly_bills (
      id ${idType},
      invoice_no TEXT UNIQUE NOT NULL,
      customer_name TEXT NOT NULL,
      billing_month TEXT NOT NULL,
      opening_balance ${realType} NOT NULL DEFAULT 0.0,
      meal_charges ${realType} NOT NULL DEFAULT 0.0,
      payments_applied ${realType} NOT NULL DEFAULT 0.0,
      closing_balance ${realType} NOT NULL DEFAULT 0.0,
      generated_at TEXT NOT NULL,
      UNIQUE(customer_name, billing_month)
    );
    CREATE TABLE IF NOT EXISTS expenses (
      id ${idType},
      expense_date TEXT NOT NULL,
      category TEXT NOT NULL,
      amount ${realType} NOT NULL,
      paid_by TEXT NOT NULL DEFAULT 'Business',
      payment_method TEXT NOT NULL DEFAULT 'Cash',
      description TEXT DEFAULT '',
      receipt_path TEXT DEFAULT '',
      is_recurring INTEGER NOT NULL DEFAULT 0,
      recurrence_day INTEGER DEFAULT NULL,
      is_deleted INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS partnership_rules (
      id ${idType},
      partner1_name TEXT NOT NULL DEFAULT 'Angshuman',
      partner1_pct ${realType} NOT NULL DEFAULT 15.0,
      partner2_name TEXT NOT NULL DEFAULT 'Business Partner',
      partner2_pct ${realType} NOT NULL DEFAULT 85.0,
      gas_split_p1_pct ${realType} NOT NULL DEFAULT 50.0,
      veg_payer TEXT NOT NULL DEFAULT 'partner1',
      grocery_payer TEXT NOT NULL DEFAULT 'partner2',
      effective_from TEXT NOT NULL DEFAULT '2026-10-01',
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS partner_ledger (
      id ${idType},
      entry_date TEXT NOT NULL,
      partner_name TEXT NOT NULL,
      entry_type TEXT NOT NULL CHECK(entry_type IN ('investment', 'withdrawal', 'settlement', 'reimbursement')),
      amount ${realType} NOT NULL,
      note TEXT DEFAULT '',
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS otp_codes (
      id ${idType},
      user_id INTEGER NOT NULL,
      email TEXT NOT NULL,
      expected_role TEXT NOT NULL CHECK(expected_role IN ('customer', 'manager')),
      otp_hash TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      used INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS password_reset_tokens (
      id ${idType},
      user_id INTEGER NOT NULL,
      token_hash TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      used INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS food_reviews (
      id ${idType},
      customer_username TEXT NOT NULL,
      customer_name TEXT NOT NULL,
      item_name TEXT NOT NULL,
      rating INTEGER NOT NULL CHECK(rating BETWEEN 1 AND 5),
      comment TEXT DEFAULT '',
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS notifications (
      id ${idType},
      target_username TEXT NOT NULL,
      title TEXT NOT NULL,
      message TEXT NOT NULL,
      link TEXT DEFAULT '',
      is_read INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS audit_logs (
      id ${idType},
      actor_username TEXT NOT NULL,
      actor_role TEXT NOT NULL,
      action TEXT NOT NULL,
      entity_type TEXT NOT NULL,
      entity_id TEXT DEFAULT '',
      details_json TEXT DEFAULT '{}',
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS email_logs (
      id ${idType},
      recipient TEXT NOT NULL,
      subject TEXT NOT NULL,
      template_type TEXT NOT NULL,
      status TEXT NOT NULL,
      idempotency_key TEXT DEFAULT '',
      error_detail TEXT DEFAULT '',
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sheets_sync_log (
      id ${idType},
      direction TEXT NOT NULL,
      status TEXT NOT NULL,
      summary TEXT NOT NULL,
      error_detail TEXT DEFAULT '',
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sheets_retry_queue (
      id ${idType},
      op_type TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS app_sessions (
      sid TEXT PRIMARY KEY,
      sess_json TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    );
  `);

  await ensureColumns(db, 'users', {
    email: "TEXT DEFAULT ''",
    phone: "TEXT DEFAULT ''",
    notes: "TEXT DEFAULT ''",
    opening_due: `${realType} NOT NULL DEFAULT 0.0`,
    opening_advance: `${realType} NOT NULL DEFAULT 0.0`,
    is_active: 'INTEGER NOT NULL DEFAULT 1',
    avatar_path: "TEXT DEFAULT ''",
    language: "TEXT NOT NULL DEFAULT 'en'",
    theme: "TEXT NOT NULL DEFAULT 'light'",
    session_version: 'INTEGER NOT NULL DEFAULT 1',
  });
  await ensureColumns(db, 'meal_orders', {
    unit_price: `${realType} NOT NULL DEFAULT 0.0`,
    total_amount: `${realType} NOT NULL DEFAULT 0.0`,
    billed: 'INTEGER NOT NULL DEFAULT 0',
    idempotency_key: "TEXT DEFAULT ''",
    updated_at: "TEXT DEFAULT ''",
  });

  // Migration v3: relax legacy SQLite CHECK(status IN ('pending','confirmed','cancelled'))
  // on meal_orders so 'accepted', 'preparing', 'ready', and 'delivered' all persist cleanly.
  const v3Applied = await db.get('SELECT version FROM schema_migrations WHERE version = 3');
  if (!v3Applied && db.dialect === 'sqlite') {
    const tableSqlRow = await db.get("SELECT sql FROM sqlite_master WHERE type='table' AND name='meal_orders'");
    if (tableSqlRow?.sql && /CHECK\s*\(\s*status\s+IN\s*\(\s*'pending'/i.test(tableSqlRow.sql)) {
      if (backupDir && fs.existsSync(db.target)) {
        backupSqliteDb(db.target, backupDir, 'pre_v3_order_status');
      }
      await db.transaction(async (tx) => {
        await tx.exec(`
          CREATE TABLE meal_orders_new (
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
            updated_at TEXT DEFAULT '',
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
          );
          INSERT INTO meal_orders_new (
            id, customer_username, customer_name, order_date, slot, item_name,
            quantity, unit_price, total_amount, notes, status, billed,
            idempotency_key, updated_at, created_at
          )
          SELECT
            id, customer_username, customer_name, order_date, slot, item_name,
            quantity, COALESCE(unit_price, 0.0), COALESCE(total_amount, 0.0), notes, status,
            COALESCE(billed, 0), COALESCE(idempotency_key, ''), COALESCE(updated_at, ''), created_at
          FROM meal_orders;
          DROP TABLE meal_orders;
          ALTER TABLE meal_orders_new RENAME TO meal_orders;
          CREATE INDEX IF NOT EXISTS idx_meal_orders_cust ON meal_orders(customer_username);
        `);
        await tx.run('INSERT OR REPLACE INTO schema_migrations (version, applied_at) VALUES (3, ?)', [nowIstStr()]);
      });
    } else {
      await db.run('INSERT OR REPLACE INTO schema_migrations (version, applied_at) VALUES (3, ?)', [nowIstStr()]);
    }
  }

  // Ensure default partnership rule exists
  const ruleCount = await db.get('SELECT COUNT(*) AS cnt FROM partnership_rules');
  if (!ruleCount || Number(ruleCount.cnt) === 0) {
    await db.run(
      `INSERT INTO partnership_rules
       (partner1_name, partner1_pct, partner2_name, partner2_pct, gas_split_p1_pct, veg_payer, grocery_payer, effective_from, created_at)
       VALUES ('Angshuman', 15.0, 'Business Partner', 85.0, 50.0, 'partner1', 'partner2', '2026-10-01', ?)`,
      [nowIstStr()]
    );
  }

  // Ensure default menu categories exist
  const defaultCats = ['Breakfast / Morning', 'Lunch / Noon', 'Dinner / Night', 'Extras & Add-ons'];
  for (let i = 0; i < defaultCats.length; i += 1) {
    if (db.dialect === 'sqlite') {
      await db.run('INSERT OR IGNORE INTO menu_categories (name, sort_order) VALUES (?, ?)', [defaultCats[i], i + 1]);
    } else {
      await db.run('INSERT INTO menu_categories (name, sort_order) VALUES (?, ?) ON CONFLICT (name) DO NOTHING', [defaultCats[i], i + 1]);
    }
  }
}

export async function seedDefaults(db, config, seedFromSnapshotFn) {
  // Public deployment must never create demo users or ingest the local snapshot.
  if (config.isProd) {
    const manager = await db.get("SELECT id FROM users WHERE username = 'manager' AND role = 'manager' AND is_active = 1");
    if (!manager) {
      const password = config.bootstrapManagerPassword;
      if (typeof password !== 'string' || password.length < 16 || /^(manager|password|customer)\d*$/i.test(password)) {
        throw new Error('First production launch requires a unique BOOTSTRAP_MANAGER_PASSWORD (at least 16 characters).');
      }
      await db.run(
        "INSERT INTO users (username, full_name, password_hash, role, is_active) VALUES ('manager', ?, ?, 'manager', 1)",
        [config.bootstrapManagerName, hashPassword(password)]
      );
    }
    return;
  }
  const demoUsers = [
    ['customer', 'Asha Rahman', config.demoCustomerPassword, 'customer'],
    ['manager', 'Angshuman Betal', config.demoManagerPassword, 'manager'],
  ];
  for (const [username, fullName, rawPassword, role] of demoUsers) {
    const existing = await db.get('SELECT id FROM users WHERE username = ?', [username]);
    if (!existing) {
      await db.run(
        'INSERT INTO users (username, full_name, password_hash, role, is_active) VALUES (?, ?, ?, ?, 1)',
        [username, fullName, hashPassword(rawPassword), role]
      );
    }
  }
  if (seedFromSnapshotFn && config.seedDataPath) {
    await seedFromSnapshotFn(db, config.seedDataPath);
  }
}

export function backupSqliteDb(dbPath, backupDir = BACKUPS_DIR, prefix = 'manual') {
  if (!dbPath || !fs.existsSync(dbPath)) return null;
  fs.mkdirSync(backupDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 14);
  const dest = path.join(backupDir, `sonamonir_${prefix}_${stamp}.db`);
  fs.copyFileSync(dbPath, dest);
  return { filename: path.basename(dest), fullPath: dest };
}

export function listBackups(backupDir = BACKUPS_DIR) {
  if (!fs.existsSync(backupDir)) return [];
  return fs
    .readdirSync(backupDir)
    .filter((f) => f.endsWith('.db'))
    .map((filename) => {
      const st = fs.statSync(path.join(backupDir, filename));
      return {
        filename,
        size_kb: Math.max(1, Math.round(st.size / 1024)),
        modified_at: st.mtime.toISOString(),
      };
    })
    .sort((a, b) => b.filename.localeCompare(a.filename));
}

export function restoreSqliteBackup(backupFile, targetDbPath) {
  if (!fs.existsSync(backupFile)) {
    throw new Error('Backup file not found.');
  }
  backupSqliteDb(targetDbPath, path.dirname(backupFile), 'pre_restore');
  fs.copyFileSync(backupFile, targetDbPath);
}

export async function getSetting(db, key, defaultVal = '') {
  const row = await db.get('SELECT value FROM sync_metadata WHERE key = ?', [key]);
  return row ? row.value : defaultVal;
}

export async function setSetting(db, key, value) {
  await db.run(
    `INSERT INTO sync_metadata (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    [key, String(value)]
  );
}
