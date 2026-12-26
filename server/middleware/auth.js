import session from 'express-session';
import fs from 'node:fs';
import path from 'node:path';
import multer from 'multer';
import { STATIC_DIR } from '../config.js';
import { makeToken, sanitizeFilename, timingSafeEqualStr } from '../utils/helpers.js';

/** Minimal persistent session store backed by app_sessions table in SQLite/PostgreSQL. */
export class DbSessionStore extends session.Store {
  constructor(db) {
    super();
    this.db = db;
  }

  get(sid, cb) {
    this.db
      .get('SELECT sess_json, expires_at FROM app_sessions WHERE sid = ?', [sid])
      .then((row) => {
        if (!row) return cb(null, null);
        if (Number(row.expires_at) < Math.floor(Date.now() / 1000)) {
          this.db.run('DELETE FROM app_sessions WHERE sid = ?', [sid]).catch(() => {});
          return cb(null, null);
        }
        return cb(null, JSON.parse(row.sess_json));
      })
      .catch((err) => cb(err));
  }

  set(sid, sess, cb) {
    const maxAgeMs = sess?.cookie?.maxAge || 7 * 24 * 60 * 60 * 1000;
    const expiresAt = Math.floor((Date.now() + maxAgeMs) / 1000);
    const json = JSON.stringify(sess);
    this.db
      .run(
        `INSERT INTO app_sessions (sid, sess_json, expires_at) VALUES (?, ?, ?)
         ON CONFLICT(sid) DO UPDATE SET sess_json = excluded.sess_json, expires_at = excluded.expires_at`,
        [sid, json, expiresAt]
      )
      .then(() => cb(null))
      .catch((err) => cb(err));
  }

  destroy(sid, cb) {
    this.db
      .run('DELETE FROM app_sessions WHERE sid = ?', [sid])
      .then(() => cb(null))
      .catch((err) => cb(err));
  }

  touch(sid, sess, cb) {
    this.set(sid, sess, cb);
  }
}

export function ensureCsrfToken(req) {
  if (!req.session.csrfToken) {
    req.session.csrfToken = makeToken(32);
  }
  return req.session.csrfToken;
}

export async function loadCurrentUser(req) {
  const userId = req.session?.userId;
  if (!userId) return null;
  const user = await req.app.locals.db.get(
    `SELECT id, username, full_name, role, email, phone, notes, is_active, avatar_path, language, theme, session_version, created_at
     FROM users WHERE id = ?`,
    [userId]
  );
  if (!user) return null;
  if (user.is_active !== null && user.is_active !== undefined && Number(user.is_active) === 0) {
    req.session.destroy(() => {});
    return null;
  }
  if (req.session.sessionVersion !== undefined && Number(req.session.sessionVersion) !== Number(user.session_version || 1)) {
    req.session.destroy(() => {});
    return null;
  }
  return user;
}

export function csrfProtection(req, res, next) {
  const config = req.app.locals.config;
  if (!config.csrfEnabled) return next();
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  const submitted = req.headers['x-csrf-token'] || req.body?._csrf_token;
  const expected = req.session?.csrfToken;
  if (!timingSafeEqualStr(expected, submitted)) {
    return res.status(403).json({ error: 'Invalid or missing CSRF token. Please refresh and try again.' });
  }
  return next();
}

export function requireRole(role) {
  return async (req, res, next) => {
    try {
      const user = await loadCurrentUser(req);
      if (!user) return res.status(401).json({ error: 'Authentication required. Please log in.' });
      if (user.role !== role) return res.status(403).json({ error: `Access denied. ${role} role required.` });
      req.currentUser = user;
      return next();
    } catch (err) {
      return next(err);
    }
  };
}

export function createImageUpload(subdir) {
  const dir = path.join(STATIC_DIR, 'uploads', subdir);
  fs.mkdirSync(dir, { recursive: true });
  const storage = multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, dir),
    filename: (req, file, cb) => {
      const ext = path.extname(file.originalname || '').toLowerCase();
      const base = sanitizeFilename(path.basename(file.originalname || 'img', ext));
      const prefix = sanitizeFilename(req.currentUser?.username || Date.now());
      cb(null, `${prefix}_${Date.now()}_${base}${ext}`);
    },
  });
  return multer({
    storage,
    limits: { fileSize: 8 * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
      if (req.app.locals.config.restrictUploads) {
        const err = new Error('File attachments are unavailable on this free hosting plan. Submit the payment reference or other details without a file.');
        err.status = 400;
        return cb(err);
      }
      const ext = path.extname(file.originalname || '').toLowerCase();
      if (['.png', '.jpg', '.jpeg', '.webp'].includes(ext)) return cb(null, true);
      return cb(new Error('Only PNG, JPG, JPEG, or WEBP images are allowed.'));
    },
  });
}

export function setAuthSession(req, account) {
  req.session.userId = account.id;
  req.session.role = account.role;
  req.session.sessionVersion = Number(account.session_version || 1);
  if (!req.session.csrfToken) req.session.csrfToken = makeToken(32);
}
