import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const BASE_DIR = path.resolve(__dirname, '..');
export const DEFAULT_DB_PATH = path.join(BASE_DIR, 'sonamonir_rannaghor.db');
export const DEFAULT_SEED_PATH = path.join(BASE_DIR, 'seed_sheet_data.json');
export const DEFAULT_SPREADSHEET_ID = '1h5aA2q0G2FCrcGvm6Ig60WV30XGFSrVLn1QilwV5lv8';
export const SHEET_URL_TEMPLATE = 'https://docs.google.com/spreadsheets/d/{spreadsheet_id}/edit';
export const STATIC_DIR = path.join(BASE_DIR, 'static');
export const FONTS_DIR = path.join(STATIC_DIR, 'fonts');
export const BACKUPS_DIR = path.join(BASE_DIR, 'backups');
export const CLIENT_DIST_DIR = path.join(BASE_DIR, 'client', 'dist');
export const SLOTS = ['morning', 'noon', 'night'];
export const ORDER_STATUSES = ['pending', 'accepted', 'preparing', 'ready', 'confirmed', 'delivered', 'cancelled'];

export function loadDotenv(envPath = path.join(BASE_DIR, '.env')) {
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, 'utf-8').split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || !line.includes('=')) continue;
    const eqIdx = line.indexOf('=');
    const key = line.slice(0, eqIdx).trim();
    const val = line.slice(eqIdx + 1).trim().replace(/^["']|["']$/g, '');
    if (key && !(key in process.env)) {
      process.env[key] = val;
    }
  }
}

export function getAppConfig(overrides = {}) {
  loadDotenv();
  const isProd = Boolean(
    process.env.RENDER ||
    process.env.RAILWAY_ENVIRONMENT ||
    process.env.NODE_ENV === 'production'
  );
  return {
    port: Number(process.env.PORT || 5000),
    isProd,
    secretKey: process.env.SESSION_SECRET || process.env.FLASK_SECRET_KEY || 'sonamonir-rannaghor-dev-secret-key',
    databaseTarget: process.env.DATABASE_URL || process.env.DATABASE_PATH || DEFAULT_DB_PATH,
    spreadsheetId: process.env.SONAMONIR_SHEET_ID || DEFAULT_SPREADSHEET_ID,
    seedDataPath: DEFAULT_SEED_PATH,
    syncToSheetOnEdit: true,
    autoSyncFromSheet: true,
    csrfEnabled: true,
    testing: false,
    suppressRealEmails: process.env.SUPPRESS_REAL_EMAILS === '1',
    demoCustomerPassword: process.env.DEMO_CUSTOMER_PASSWORD || 'customer123',
    demoManagerPassword: process.env.DEMO_MANAGER_PASSWORD || 'manager123',
    ...overrides,
  };
}
