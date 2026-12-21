import crypto from 'node:crypto';

const IST_TIMEZONE = 'Asia/Kolkata';

/** Return Date parts adjusted to Asia/Kolkata. */
export function getIstParts(dateObj = new Date()) {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: IST_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
  const map = {};
  for (const part of formatter.formatToParts(dateObj)) {
    map[part.type] = part.value;
  }
  const hour = map.hour === '24' ? '00' : map.hour;
  return {
    year: Number(map.year),
    month: Number(map.month),
    day: Number(map.day),
    isoDate: `${map.year}-${map.month}-${map.day}`,
    hm: `${hour}:${map.minute}`,
    ym: `${map.year}-${map.month}`,
    timestampStr: `${map.year}-${map.month}-${map.day} ${hour}:${map.minute} IST`,
  };
}

export function todayIstIso() {
  return getIstParts().isoDate;
}

export function nowIstStr() {
  return getIstParts().timestampStr;
}

export function nowIstHm() {
  return getIstParts().hm;
}

export function currentIstYm() {
  return getIstParts().ym;
}

export function shiftIsoDate(isoDate, deltaDays) {
  const [y, m, d] = isoDate.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  return dt.toISOString().slice(0, 10);
}

export function prevMonthYm(ym) {
  const [y, m] = ym.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 2, 1));
  return dt.toISOString().slice(0, 7);
}

export function isValidIsoDate(val) {
  if (!val || !/^\d{4}-\d{2}-\d{2}$/.test(val)) return false;
  const [y, m, d] = val.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/** Integer-paise rounding helper to eliminate IEEE-754 drift. */
export function toPaise(value) {
  if (value === null || value === undefined || value === '') return 0;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return 0;
    return Math.round((value + Number.EPSILON) * 100);
  }
  const cleaned = String(value).replace(/[₹,\s]/g, '').trim();
  if (!cleaned || ['–', '-', '—'].includes(cleaned)) return 0;
  const num = Number(cleaned);
  if (!Number.isFinite(num)) return 0;
  return Math.round((num + Math.sign(num) * Number.EPSILON) * 100);
}

export function fromPaise(paise) {
  return Math.round(paise) / 100;
}

export function D(value) {
  return fromPaise(toPaise(value));
}

export function toFloat(value) {
  return D(value);
}

export function addMoney(...vals) {
  return fromPaise(vals.reduce((acc, v) => acc + toPaise(v), 0));
}

export function subMoney(a, b) {
  return fromPaise(toPaise(a) - toPaise(b));
}

export function mulMoney(unit, qty) {
  return fromPaise(Math.round(toPaise(unit) * Number(qty)));
}

export function divMoney(total, divisor) {
  if (!divisor) return 0;
  return fromPaise(Math.round(toPaise(total) / Number(divisor)));
}

export function fmtInr(value, showDecimals = true) {
  const paise = toPaise(value);
  const neg = paise < 0;
  const absStr = (Math.abs(paise) / 100).toFixed(2);
  const [whole, frac] = absStr.split('.');
  let grouped = whole;
  if (whole.length > 3) {
    const last3 = whole.slice(-3);
    const rest = whole.slice(0, -3);
    const groups = [];
    for (let i = rest.length; i > 0; i -= 2) {
      groups.unshift(rest.slice(Math.max(0, i - 2), i));
    }
    grouped = `${groups.join(',')},${last3}`;
  }
  const sign = neg ? '-' : '';
  return showDecimals ? `${sign}₹${grouped}.${frac}` : `${sign}₹${grouped}`;
}

const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function formatDisplayDate(isoDate) {
  if (!isoDate) return '';
  const m = String(isoDate).slice(0, 10).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return String(isoDate);
  const monthIdx = Number(m[2]) - 1;
  if (monthIdx < 0 || monthIdx > 11) return String(isoDate);
  return `${m[3]}-${SHORT_MONTHS[monthIdx]}-${m[1]}`;
}

export function formatMonthLabel(ym) {
  if (!ym) return '';
  const m = String(ym).slice(0, 7).match(/^(\d{4})-(\d{2})$/);
  if (!m) return String(ym);
  const monthIdx = Number(m[2]) - 1;
  if (monthIdx < 0 || monthIdx > 11) return String(ym);
  return `${SHORT_MONTHS[monthIdx]}-${m[1]}`;
}

export function resolveDateRange(preset, startDate = '', endDate = '') {
  const today = todayIstIso();
  const p = String(preset || 'all').trim().toLowerCase();
  if (p === 'today') return { startDate: today, endDate: today, rangePreset: 'today' };
  if (p === 'yesterday') {
    const y = shiftIsoDate(today, -1);
    return { startDate: y, endDate: y, rangePreset: 'yesterday' };
  }
  if (p === '7d') return { startDate: shiftIsoDate(today, -6), endDate: today, rangePreset: '7d' };
  if (p === '30d') return { startDate: shiftIsoDate(today, -29), endDate: today, rangePreset: '30d' };
  if (p === 'current_month') {
    return { startDate: `${today.slice(0, 7)}-01`, endDate: today, rangePreset: 'current_month' };
  }
  if (p === 'prev_month') {
    const prevYm = prevMonthYm(today.slice(0, 7));
    const [y, m] = prevYm.split('-').map(Number);
    const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
    return {
      startDate: `${prevYm}-01`,
      endDate: `${prevYm}-${String(lastDay).padStart(2, '0')}`,
      rangePreset: 'prev_month',
    };
  }
  if (p === 'custom' && (startDate || endDate)) {
    return {
      startDate: startDate ? startDate.trim() : null,
      endDate: endDate ? endDate.trim() : null,
      rangePreset: 'custom',
    };
  }
  if (startDate || endDate) {
    return {
      startDate: startDate ? startDate.trim() : null,
      endDate: endDate ? endDate.trim() : null,
      rangePreset: 'custom',
    };
  }
  return { startDate: null, endDate: null, rangePreset: 'all' };
}

export function normalizeEmail(raw) {
  return String(raw || '').trim().toLowerCase();
}

export function isValidEmail(email) {
  return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(email || ''));
}

export function makeToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString('base64url');
}

export function timingSafeEqualStr(a, b) {
  if (!a || !b) return false;
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

export class SlidingWindowLimiter {
  constructor() {
    this.hits = new Map();
  }

  check(key, limit, windowSeconds) {
    const now = Date.now();
    const cutoff = now - windowSeconds * 1000;
    const recent = (this.hits.get(key) || []).filter((ts) => ts > cutoff);
    if (recent.length >= limit) {
      const retryAfter = Math.max(1, Math.ceil((windowSeconds * 1000 - (now - recent[0])) / 1000));
      this.hits.set(key, recent);
      return { allowed: false, retryAfter };
    }
    recent.push(now);
    this.hits.set(key, recent);
    return { allowed: true, retryAfter: 0 };
  }

  reset() {
    this.hits.clear();
  }
}

export const rateLimiter = new SlidingWindowLimiter();

export async function logAudit(db, actorUsername, actorRole, action, entityType, entityId = '', details = {}) {
  const payload = typeof details === 'string' ? details : JSON.stringify(details || {});
  await db.run(
    `INSERT INTO audit_logs (actor_username, actor_role, action, entity_type, entity_id, details_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [actorUsername, actorRole, action, entityType, String(entityId), payload, nowIstStr()]
  );
}

export async function createNotification(db, targetUsername, title, message, link = '') {
  await db.run(
    `INSERT INTO notifications (target_username, title, message, link, is_read, created_at)
     VALUES (?, ?, ?, ?, 0, ?)`,
    [targetUsername, String(title).slice(0, 120), String(message).slice(0, 400), String(link).slice(0, 200), nowIstStr()]
  );
}

export function sanitizeFilename(raw) {
  return String(raw || 'file')
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 80) || 'file';
}

export function categoryToSlot(category) {
  const c = String(category || '').toLowerCase();
  if (c.includes('morning') || c.includes('breakfast')) return 'morning';
  if (c.includes('night') || c.includes('dinner')) return 'night';
  return 'noon';
}
