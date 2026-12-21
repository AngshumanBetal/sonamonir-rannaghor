import crypto from 'node:crypto';
import fs from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { DEFAULT_SPREADSHEET_ID, SLOTS } from '../config.js';
import { formatDisplayDate, toFloat } from '../utils/helpers.js';
import { hashPassword } from '../utils/password.js';

const execFileAsync = promisify(execFile);

let syncInFlight = false;

function hasServiceAccountConfig() {
  const raw = String(process.env.GOOGLE_SERVICE_ACCOUNT_JSON || '').trim();
  const fp = String(process.env.GOOGLE_APPLICATION_CREDENTIALS || '').trim();
  return Boolean(raw || (fp && fs.existsSync(fp)));
}

function loadServiceAccountCreds() {
  const raw = String(process.env.GOOGLE_SERVICE_ACCOUNT_JSON || '').trim();
  if (raw) return JSON.parse(raw);
  const fp = String(process.env.GOOGLE_APPLICATION_CREDENTIALS || '').trim();
  if (fp && fs.existsSync(fp)) return JSON.parse(fs.readFileSync(fp, 'utf-8'));
  throw new Error('Google Service Account credentials not configured.');
}

let cachedToken = { token: '', exp: 0 };

async function getServiceAccountToken() {
  const now = Math.floor(Date.now() / 1000);
  if (cachedToken.token && now < cachedToken.exp - 60) return cachedToken.token;

  const creds = loadServiceAccountCreds();
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({
      iss: creds.client_email,
      scope: 'https://www.googleapis.com/auth/spreadsheets',
      aud: 'https://oauth2.googleapis.com/token',
      exp: now + 3600,
      iat: now,
    })
  ).toString('base64url');

  const signer = crypto.createSign('RSA-SHA256');
  signer.update(`${header}.${payload}`);
  const signature = signer.sign(creds.private_key, 'base64url');
  const jwt = `${header}.${payload}.${signature}`;

  const resp = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: jwt,
    }),
    signal: AbortSignal.timeout(15000),
  });
  if (!resp.ok) throw new Error(`Service account token request failed (${resp.status})`);
  const data = await resp.json();
  cachedToken = { token: data.access_token, exp: now + Number(data.expires_in || 3600) };
  return cachedToken.token;
}

let gsheetsAvailableCache = null;

async function hasGsheetsCli() {
  if (gsheetsAvailableCache !== null) return gsheetsAvailableCache;
  try {
    await execFileAsync('gsheets', ['--version'], { timeout: 3000 });
    gsheetsAvailableCache = true;
  } catch {
    gsheetsAvailableCache = false;
  }
  return gsheetsAvailableCache;
}

export async function getSyncDriverInfo() {
  if (hasServiceAccountConfig()) return { code: 'service_account', label: 'Google Service Account (2-Way)' };
  if (await hasGsheetsCli()) return { code: 'gsheets_cli', label: 'gsheets CLI (2-Way Local)' };
  return { code: 'public_csv', label: 'Public CSV Fallback (Read-Only)' };
}

function parseCurrency(value) {
  if (value === null || value === undefined) return 0;
  const text = String(value).trim();
  if (!text || ['–', '-', '—'].includes(text)) return 0;
  const cleaned = text.replace(/[₹,\s]/g, '');
  if (!cleaned) return 0;
  const num = Number(cleaned);
  return Number.isFinite(num) ? toFloat(num) : 0;
}

const MONTH_MAP = {
  jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06',
  jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12',
};

export function parseSheetDate(value) {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  if (!text) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text;

  const dMonY = text.match(/^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/);
  if (dMonY && MONTH_MAP[dMonY[2].toLowerCase()]) {
    return `${dMonY[3]}-${MONTH_MAP[dMonY[2].toLowerCase()]}-${dMonY[1].padStart(2, '0')}`;
  }
  const dmySlash = text.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
  if (dmySlash) {
    return `${dmySlash[3]}-${dmySlash[2].padStart(2, '0')}-${dmySlash[1].padStart(2, '0')}`;
  }
  return null;
}

function cell(row, idx) {
  if (!row || idx < 0 || idx >= row.length || row[idx] === null || row[idx] === undefined) return '';
  return String(row[idx]).trim();
}

export function extractCustomerColumns(khataRows) {
  if (!khataRows || khataRows.length < 3) return { customers: [], colMap: {} };
  const row1 = khataRows[1];
  const row2 = khataRows[2];
  const customers = [];
  const colMap = {};
  const stopMarkers = new Set(['Daily Total ₹', 'Individual Daily Totals ₹']);

  let idx = 0;
  let inItemSection = false;
  while (idx < row2.length) {
    const h1 = cell(row1, idx);
    const h2 = cell(row2, idx).toLowerCase();
    if (stopMarkers.has(h1)) {
      inItemSection = true;
      idx += 1;
      continue;
    }
    if (!inItemSection && idx >= 4 && h1 && h2.includes('morning')) {
      if (!colMap[h1]) {
        customers.push(h1);
        colMap[h1] = { amount_cols: { morning: idx, noon: idx + 1, night: idx + 2 }, item_cols: {} };
      }
      idx += 3;
      continue;
    }
    if (inItemSection && h1 && h2.includes('morning item')) {
      if (!colMap[h1]) {
        customers.push(h1);
        colMap[h1] = { amount_cols: {}, item_cols: {} };
      }
      colMap[h1].item_cols = { morning: idx, noon: idx + 1, night: idx + 2 };
      idx += 3;
      continue;
    }
    idx += 1;
  }
  return { customers, colMap };
}

export function parseDailyKhata(khataRows) {
  const { customers, colMap } = extractCustomerColumns(khataRows);
  if (!customers.length) return { customers: [], sheetDates: [], entries: [] };

  const sheetDates = [];
  const entries = [];
  for (const row of khataRows.slice(3)) {
    const mealDate = parseSheetDate(cell(row, 0));
    if (!mealDate) continue;
    sheetDates.push(mealDate);
    const defaults = {
      morning: parseCurrency(cell(row, 1)),
      noon: parseCurrency(cell(row, 2)),
      night: parseCurrency(cell(row, 3)),
    };
    for (const cname of customers) {
      const cols = colMap[cname];
      for (const slot of SLOTS) {
        const rawAmt = slot in cols.amount_cols ? cell(row, cols.amount_cols[slot]) : '';
        let amount = parseCurrency(rawAmt);
        if (amount === 0 && rawAmt === '' && defaults[slot] > 0) amount = defaults[slot];
        const itemName = slot in cols.item_cols ? cell(row, cols.item_cols[slot]) : '';
        if (amount > 0 || itemName) {
          entries.push({ meal_date: mealDate, customer_name: cname, slot, amount, item_name: itemName });
        }
      }
    }
  }
  return { customers, sheetDates, entries };
}

export function parseItemLists(itemRows) {
  const items = [];
  const seen = new Set();
  const skip = new Set(['item name options', 'custom', '']);
  for (const row of itemRows || []) {
    const name = cell(row, 0);
    if (skip.has(name.toLowerCase()) || seen.has(name)) continue;
    seen.add(name);
    items.push(name);
  }
  return items;
}

function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"' && text[i + 1] === '"') {
        field += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  if (field.length || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

async function fetchPublicSheetCsv(spreadsheetId, sheetName) {
  const url = `https://docs.google.com/spreadsheets/d/${spreadsheetId}/gviz/tq?tqx=out:csv&sheet=${encodeURIComponent(sheetName)}`;
  const resp = await fetch(url, { signal: AbortSignal.timeout(15000) });
  if (!resp.ok) throw new Error(`Public CSV fetch failed (${resp.status})`);
  return parseCsv(await resp.text());
}

async function saReadRange(spreadsheetId, range, token) {
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${encodeURIComponent(range)}`;
  const resp = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(15000),
  });
  if (!resp.ok) throw new Error(`Sheets API read failed (${resp.status})`);
  const data = await resp.json();
  return data.values || [];
}

async function saWriteRange(spreadsheetId, range, values, token) {
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${encodeURIComponent(range)}?valueInputOption=USER_ENTERED`;
  const resp = await fetch(url, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ range, values }),
    signal: AbortSignal.timeout(15000),
  });
  if (!resp.ok) throw new Error(`Sheets API write failed (${resp.status})`);
}

async function saAppendRange(spreadsheetId, range, values, token) {
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${encodeURIComponent(range)}:append?valueInputOption=USER_ENTERED`;
  const resp = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ range, values }),
    signal: AbortSignal.timeout(15000),
  });
  if (!resp.ok) throw new Error(`Sheets API append failed (${resp.status})`);
}

async function readSheetRange(spreadsheetId, range) {
  if (hasServiceAccountConfig()) {
    const token = await getServiceAccountToken();
    return saReadRange(spreadsheetId, range, token);
  }
  const { stdout } = await execFileAsync('gsheets', ['read', spreadsheetId, range, '--json'], { timeout: 20000 });
  const parsed = JSON.parse(stdout);
  return Array.isArray(parsed) ? parsed : (parsed.values || []);
}

function colLetter(idx0) {
  let idx = idx0 + 1;
  let out = '';
  while (idx > 0) {
    const rem = (idx - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    idx = Math.floor((idx - 1) / 26);
  }
  return out;
}

function makeCustomerUsername(fullName, existingSet) {
  const parts = String(fullName || '').toLowerCase().match(/[a-z0-9]+/g) || ['customer'];
  let candidate = parts[0];
  if (existingSet.has(candidate) && parts.length > 1) candidate = `${parts[0]}_${parts[1]}`;
  let suffix = 2;
  while (existingSet.has(candidate)) {
    candidate = `${parts[0]}${suffix}`;
    suffix += 1;
  }
  return candidate;
}

async function ensureCustomerUsers(db, customerNames) {
  const rows = await db.all('SELECT username, full_name FROM users');
  const existingUsernames = new Set(rows.map((r) => r.username));
  const existingNames = new Set(rows.map((r) => r.full_name));

  for (const fullName of customerNames) {
    if (existingNames.has(fullName)) continue;
    const username = makeCustomerUsername(fullName, existingUsernames);
    existingUsernames.add(username);
    existingNames.add(fullName);
    await db.run(
      "INSERT INTO users (username, full_name, password_hash, role) VALUES (?, ?, ?, 'customer')",
      [username, fullName, hashPassword(`${username}123`)]
    );
  }
}

export async function logSheetSync(db, direction, status, summary, errorDetail = '') {
  const ts = new Date().toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
  await db.run(
    'INSERT INTO sheets_sync_log (direction, status, summary, error_detail, created_at) VALUES (?, ?, ?, ?, ?)',
    [direction, status, String(summary).slice(0, 240), String(errorDetail).slice(0, 500), ts]
  );
}

export async function enqueueSheetRetry(db, opType, payload, lastError = '') {
  const ts = new Date().toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
  await db.run(
    `INSERT INTO sheets_retry_queue (op_type, payload_json, attempts, last_error, status, created_at, updated_at)
     VALUES (?, ?, 0, ?, 'pending', ?, ?)`,
    [opType, JSON.stringify(payload), String(lastError).slice(0, 300), ts, ts]
  );
}

async function markSyncTimestamp(db) {
  const nowSec = String(Math.floor(Date.now() / 1000));
  const ts = new Date().toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
  for (const [k, v] of [['last_synced_epoch', nowSec], ['last_synced_at', ts]]) {
    await db.run(
      'INSERT INTO sync_metadata (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      [k, v]
    );
  }
}

export async function syncSheetDataToDb(db, khataRows, itemRows, spreadsheetId = DEFAULT_SPREADSHEET_ID, sheetTitle = 'Copy of Sonamonir Rannaghor') {
  const { customers, sheetDates, entries } = parseDailyKhata(khataRows);
  const menuItems = parseItemLists(itemRows);

  await ensureCustomerUsers(db, customers);

  if (sheetDates.length > 0) {
    const placeholders = sheetDates.map(() => '?').join(',');
    await db.run(`DELETE FROM meal_entries WHERE meal_date IN (${placeholders})`, sheetDates);
  }

  for (const e of entries) {
    await db.run(
      `INSERT INTO meal_entries (meal_date, customer_name, slot, amount, item_name, quantity, unit_price, is_cancelled)
       VALUES (?, ?, ?, ?, ?, 1, ?, 0)
       ON CONFLICT(meal_date, customer_name, slot) DO UPDATE SET
         amount = excluded.amount,
         item_name = excluded.item_name,
         is_cancelled = 0,
         updated_at = CURRENT_TIMESTAMP`,
      [e.meal_date, e.customer_name, e.slot, e.amount, e.item_name, e.amount]
    );
  }

  for (const name of menuItems) {
    if (db.dialect === 'sqlite') {
      await db.run('INSERT OR IGNORE INTO menu_items (name) VALUES (?)', [name]);
    } else {
      await db.run('INSERT INTO menu_items (name) VALUES (?) ON CONFLICT (name) DO NOTHING', [name]);
    }
  }

  const activeDays = new Set(entries.map((e) => e.meal_date)).size;
  const metaPairs = [
    ['spreadsheet_id', spreadsheetId],
    ['sheet_title', sheetTitle],
    ['active_days', String(activeDays)],
    ['entry_count', String(entries.length)],
    ['customers_json', JSON.stringify(customers)],
  ];
  for (const [k, v] of metaPairs) {
    await db.run(
      'INSERT INTO sync_metadata (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      [k, v]
    );
  }
  await markSyncTimestamp(db);

  return {
    spreadsheet_id: spreadsheetId,
    sheet_title: sheetTitle,
    customers,
    active_days: activeDays,
    entry_count: entries.length,
    menu_count: menuItems.length,
  };
}

export async function seedFromSnapshotIfEmpty(db, snapshotPath) {
  if (!snapshotPath || !fs.existsSync(snapshotPath)) return false;
  const cntRow = await db.get('SELECT COUNT(*) AS cnt FROM meal_entries');
  if (Number(cntRow?.cnt || 0) > 0) return false;
  const snap = JSON.parse(fs.readFileSync(snapshotPath, 'utf-8'));
  await syncSheetDataToDb(
    db,
    snap.khata_rows || [],
    snap.item_rows || [],
    snap.spreadsheet_id || DEFAULT_SPREADSHEET_ID,
    snap.sheet_title || 'Copy of Sonamonir Rannaghor'
  );
  return true;
}

export async function fetchAndSyncFromGsheets(db, spreadsheetId = DEFAULT_SPREADSHEET_ID) {
  let khataRows;
  let itemRows;
  let sheetTitle = 'Copy of Sonamonir Rannaghor';

  if (hasServiceAccountConfig()) {
    const token = await getServiceAccountToken();
    khataRows = await saReadRange(spreadsheetId, 'Daily Meal Khata!A1:AN467', token);
    itemRows = await saReadRange(spreadsheetId, 'Item Lists!A1:A100', token);
    try {
      const metaResp = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}?fields=properties.title`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(10000),
      });
      if (metaResp.ok) {
        const meta = await metaResp.json();
        sheetTitle = meta?.properties?.title || sheetTitle;
      }
    } catch {
      // keep fallback title
    }
  } else if (await hasGsheetsCli()) {
    khataRows = await readSheetRange(spreadsheetId, 'Daily Meal Khata!A1:AN467');
    itemRows = await readSheetRange(spreadsheetId, 'Item Lists!A1:A100');
  } else {
    khataRows = await fetchPublicSheetCsv(spreadsheetId, 'Daily Meal Khata');
    itemRows = await fetchPublicSheetCsv(spreadsheetId, 'Item Lists');
  }

  const result = await syncSheetDataToDb(db, khataRows, itemRows, spreadsheetId, sheetTitle);
  await logSheetSync(db, 'pull', 'success', `Pulled ${result.entry_count} entries across ${result.active_days} active days from ${result.sheet_title}`);
  return result;
}

/**
 * Non-blocking background auto-sync so page loads return immediately without
 * waiting 12-14s on Google Sheets subprocess/API calls.
 */
export function triggerBackgroundAutoSync(db, spreadsheetId = DEFAULT_SPREADSHEET_ID, ttlSeconds = 120) {
  if (syncInFlight) return;
  (async () => {
    try {
      const row = await db.get("SELECT value FROM sync_metadata WHERE key = 'last_synced_epoch'");
      const now = Math.floor(Date.now() / 1000);
      if (row && now - Number(row.value || 0) < ttlSeconds) return;
      syncInFlight = true;
      await db.run(
        "INSERT INTO sync_metadata (key, value) VALUES ('last_synced_epoch', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        [String(now)]
      );
      await fetchAndSyncFromGsheets(db, spreadsheetId);
    } catch (err) {
      try {
        await logSheetSync(db, 'pull', 'error', 'Auto-sync failed', err.message || String(err));
      } catch {
        // ignore secondary logging failure
      }
    } finally {
      syncInFlight = false;
    }
  })();
}

export async function pushMealEntryToGsheet(db, spreadsheetId, mealDate, customerName, slot, amount, itemName) {
  const driver = await getSyncDriverInfo();
  const payload = { meal_date: mealDate, customer_name: customerName, slot, amount, item_name: itemName };
  if (driver.code === 'public_csv') {
    const err = 'No 2-way write credential (set GOOGLE_SERVICE_ACCOUNT_JSON or run locally with gsheets).';
    await enqueueSheetRetry(db, 'meal_entry', payload, err);
    return { ok: false, message: err };
  }

  try {
    const headerRows = await readSheetRange(spreadsheetId, 'Daily Meal Khata!A1:AN3');
    const dateRows = await readSheetRange(spreadsheetId, 'Daily Meal Khata!A4:A467');
    const { colMap } = extractCustomerColumns(headerRows);
    if (!colMap[customerName]) {
      return { ok: false, message: `Customer '${customerName}' was not found in Daily Meal Khata headers.` };
    }
    const cols = colMap[customerName];
    const amountCol = cols.amount_cols[slot];
    const itemCol = cols.item_cols[slot];
    if (amountCol === undefined) {
      return { ok: false, message: `No '${slot}' amount column found for ${customerName}.` };
    }

    let targetRow = null;
    for (let i = 0; i < dateRows.length; i += 1) {
      if (dateRows[i] && parseSheetDate(cell(dateRows[i], 0)) === mealDate) {
        targetRow = i + 4;
        break;
      }
    }

    const isClear = Number(amount) === 0 && !itemName;
    const amtVal = isClear ? '' : (Number(amount) === Math.trunc(amount) ? Math.trunc(amount) : toFloat(amount));

    if (hasServiceAccountConfig()) {
      const token = await getServiceAccountToken();
      if (targetRow !== null) {
        await saWriteRange(spreadsheetId, `'Daily Meal Khata'!${colLetter(amountCol)}${targetRow}`, [[amtVal]], token);
        if (itemCol !== undefined) {
          await saWriteRange(spreadsheetId, `'Daily Meal Khata'!${colLetter(itemCol)}${targetRow}`, [[itemName]], token);
        }
      } else {
        const maxCol = Math.max(amountCol, itemCol ?? -1);
        const newRow = Array(maxCol + 1).fill('');
        newRow[0] = formatDisplayDate(mealDate);
        newRow[amountCol] = amtVal;
        if (itemCol !== undefined) newRow[itemCol] = itemName;
        await saAppendRange(spreadsheetId, "'Daily Meal Khata'!A1", [newRow], token);
      }
    } else {
      throw new Error('gsheets CLI write bridge not configured; queued for retry.');
    }

    await markSyncTimestamp(db);
    await logSheetSync(db, 'push', 'success', `Updated ${customerName} (${slot}) on ${formatDisplayDate(mealDate)}: ₹${Number(amount).toFixed(2)} ${itemName}`);
    return { ok: true, message: 'Google Sheet updated' };
  } catch (err) {
    await enqueueSheetRetry(db, 'meal_entry', payload, err.message);
    await logSheetSync(db, 'push', 'error', `Meal push failed (${customerName} ${mealDate})`, err.message);
    return { ok: false, message: err.message };
  }
}

export async function pushMenuItemToGsheet(db, spreadsheetId, itemName) {
  const driver = await getSyncDriverInfo();
  if (driver.code === 'public_csv') {
    await enqueueSheetRetry(db, 'menu_item', { item_name: itemName }, 'Read-only fallback active.');
    return { ok: false, message: 'Read-only fallback active.' };
  }
  try {
    if (hasServiceAccountConfig()) {
      const token = await getServiceAccountToken();
      const rows = await saReadRange(spreadsheetId, 'Item Lists!A1:A100', token);
      const existing = new Set(rows.map((r) => cell(r, 0)));
      if (!existing.has(itemName)) {
        await saAppendRange(spreadsheetId, "'Item Lists'!A1", [[itemName]], token);
        await markSyncTimestamp(db);
        await logSheetSync(db, 'push', 'success', `Added menu item '${itemName}' to Item Lists`);
      }
      return { ok: true, message: 'Item Lists updated' };
    }
    throw new Error('gsheets CLI write bridge not configured; queued for retry.');
  } catch (err) {
    await enqueueSheetRetry(db, 'menu_item', { item_name: itemName }, err.message);
    await logSheetSync(db, 'push', 'error', `Menu item push failed (${itemName})`, err.message);
    return { ok: false, message: err.message };
  }
}

export async function processRetryQueue(db, spreadsheetId) {
  const pending = await db.all(
    "SELECT id, op_type, payload_json, attempts FROM sheets_retry_queue WHERE status = 'pending' ORDER BY id ASC LIMIT 25"
  );
  let succeeded = 0;
  let failed = 0;
  const ts = new Date().toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
  for (const row of pending) {
    const payload = JSON.parse(row.payload_json);
    let res;
    if (row.op_type === 'meal_entry') {
      res = await pushMealEntryToGsheet(db, spreadsheetId, payload.meal_date, payload.customer_name, payload.slot, Number(payload.amount), payload.item_name || '');
    } else if (row.op_type === 'menu_item') {
      res = await pushMenuItemToGsheet(db, spreadsheetId, payload.item_name);
    } else {
      res = { ok: false, message: `Unknown op_type ${row.op_type}` };
    }
    if (res.ok) {
      await db.run("UPDATE sheets_retry_queue SET status = 'done', updated_at = ? WHERE id = ?", [ts, row.id]);
      succeeded += 1;
    } else {
      const nextAttempts = Number(row.attempts) + 1;
      await db.run(
        'UPDATE sheets_retry_queue SET attempts = ?, last_error = ?, status = ?, updated_at = ? WHERE id = ?',
        [nextAttempts, String(res.message || '').slice(0, 300), nextAttempts >= 10 ? 'failed' : 'pending', ts, row.id]
      );
      failed += 1;
    }
  }
  return { processed: pending.length, succeeded, failed };
}

export async function generateReconciliationReport(db, spreadsheetId) {
  let khataRows;
  if (hasServiceAccountConfig()) {
    const token = await getServiceAccountToken();
    khataRows = await saReadRange(spreadsheetId, 'Daily Meal Khata!A1:AN467', token);
  } else if (await hasGsheetsCli()) {
    khataRows = await readSheetRange(spreadsheetId, 'Daily Meal Khata!A1:AN467');
  } else {
    khataRows = await fetchPublicSheetCsv(spreadsheetId, 'Daily Meal Khata');
  }

  const { entries: sheetEntries } = parseDailyKhata(khataRows);
  const sheetMap = new Map();
  for (const e of sheetEntries) {
    sheetMap.set(`${e.meal_date}|${e.customer_name}|${e.slot}`, { amt: toFloat(e.amount), item: e.item_name || '' });
  }

  const dbRows = await db.all(
    'SELECT meal_date, customer_name, slot, amount, item_name FROM meal_entries WHERE COALESCE(is_cancelled, 0) = 0'
  );
  const dbMap = new Map();
  for (const r of dbRows) {
    dbMap.set(`${r.meal_date}|${r.customer_name}|${r.slot}`, { amt: toFloat(r.amount || 0), item: r.item_name || '' });
  }

  const onlyInDb = [];
  const onlyInSheet = [];
  const mismatched = [];

  for (const [key, val] of dbMap.entries()) {
    const [d, c, s] = key.split('|');
    if (!sheetMap.has(key)) {
      onlyInDb.push({ date: formatDisplayDate(d), customer: c, slot: s, db_amt: val.amt, db_item: val.item });
    } else {
      const sv = sheetMap.get(key);
      if (sv.amt !== val.amt || sv.item !== val.item) {
        mismatched.push({ date: formatDisplayDate(d), customer: c, slot: s, db_amt: val.amt, db_item: val.item, sheet_amt: sv.amt, sheet_item: sv.item });
      }
    }
  }
  for (const [key, val] of sheetMap.entries()) {
    if (!dbMap.has(key)) {
      const [d, c, s] = key.split('|');
      onlyInSheet.push({ date: formatDisplayDate(d), customer: c, slot: s, sheet_amt: val.amt, sheet_item: val.item });
    }
  }

  return {
    db_count: dbMap.size,
    sheet_count: sheetMap.size,
    only_in_db: onlyInDb,
    only_in_sheet: onlyInSheet,
    mismatched,
  };
}
