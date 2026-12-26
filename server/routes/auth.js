import express from 'express';
import { ensureCsrfToken, loadCurrentUser, setAuthSession } from '../middleware/auth.js';
import { DEFAULT_ITEM_PRICE_HINTS, isGeminiConfigured } from '../services/assistant.js';
import { buildEmailHtml, createAndSendOtp, isGmailOtpConfigured, sendTransactionalEmail, verifyUserOtp } from '../services/email.js';
import { buildGoogleAuthUrl, exchangeCodeForUserinfo, isGoogleOAuthConfigured } from '../services/googleOAuth.js';
import { isValidEmail, logAudit, makeToken, normalizeEmail, rateLimiter } from '../utils/helpers.js';
import { hashPassword, verifyPassword } from '../utils/password.js';

const router = express.Router();

function clientIp(req) {
  return String(req.ip || 'local');
}

function checkRateLimit(req, bucket, limit, windowS) {
  if (req.app.locals.config.testing) return null;
  const res = rateLimiter.check(`${bucket}:${clientIp(req)}`, limit, windowS);
  return res.allowed ? null : res.retryAfter;
}

router.get('/api/healthz', (_req, res) => {
  res.json({ status: 'ok', runtime: 'node' });
});

router.get('/api/auth/session', async (req, res, next) => {
  try {
    const db = req.app.locals.db;
    const csrfToken = ensureCsrfToken(req);
    const user = await loadCurrentUser(req);
    const uiTheme = req.session?.uiTheme || user?.theme || 'light';
    const uiLang = req.session?.uiLang || user?.language || 'en';
    res.json({
      authenticated: Boolean(user),
      user: user
        ? {
            id: user.id,
            username: user.username,
            full_name: user.full_name,
            role: user.role,
            email: user.email || '',
            phone: user.phone || '',
            avatar_path: user.avatar_path || '',
            language: uiLang,
            theme: uiTheme,
          }
        : null,
      csrfToken,
      ui_theme: uiTheme,
      ui_lang: uiLang,
      gemini_enabled: await isGeminiConfigured(db),
      google_oauth_enabled: isGoogleOAuthConfigured(),
      gmail_otp_ready: await isGmailOtpConfigured(db),
    });
  } catch (err) {
    next(err);
  }
});

router.get('/api/menu', async (req, res, next) => {
  try {
    const db = req.app.locals.db;
    const rows = await db.all('SELECT id, name, price, category, image_url, is_available FROM menu_items ORDER BY id');
    res.json(
      rows.map((r) => {
        const price = Number(r.price || 0);
        return {
          id: r.id,
          name: r.name,
          category: r.category,
          price,
          price_paise: Math.round(price * 100),
          image_url: r.image_url || '',
          is_available: r.is_available !== null && r.is_available !== undefined ? Number(r.is_available) : 1,
        };
      })
    );
  } catch (err) {
    next(err);
  }
});

router.get('/api/public/menu', async (req, res, next) => {
  try {
    const db = req.app.locals.db;
    const rows = await db.all('SELECT id, name, price, category, image_url, is_available FROM menu_items ORDER BY id');
    res.json({
      menu: rows.map((r) => ({
        ...r,
        is_available: r.is_available !== null && r.is_available !== undefined ? Number(r.is_available) : 1,
        price_hint: DEFAULT_ITEM_PRICE_HINTS[r.name] || `₹${Number(r.price || 0).toFixed(0)}`,
      })),
    });
  } catch (err) {
    next(err);
  }
});

async function handleRoleLogin(req, res, next, expectedRole) {
  try {
    const wait = checkRateLimit(req, `login:${expectedRole}`, 12, 300);
    if (wait) return res.status(429).json({ error: `Too many login attempts. Please try again in ${wait}s.` });

    const identifier = String(req.body?.username || '').trim();
    const password = String(req.body?.password || '');
    if (!identifier || !password) {
      return res.status(400).json({ error: 'Please enter both username/email and password.' });
    }

    const db = req.app.locals.db;
    const account = await db.get(
      `SELECT id, username, full_name, password_hash, role, email, phone, avatar_path, language, theme, is_active, session_version
       FROM users WHERE username = ? OR lower(email) = lower(?)`,
      [identifier, identifier]
    );

    if (!account || !verifyPassword(account.password_hash, password)) {
      return res.status(401).json({ error: 'Invalid username or password.' });
    }
    if (account.is_active !== null && account.is_active !== undefined && Number(account.is_active) === 0) {
      return res.status(403).json({ error: 'This account has been deactivated. Contact the kitchen manager.' });
    }
    if (account.role !== expectedRole) {
      return res.status(403).json({ error: `Access denied: this account is not registered as a ${expectedRole}.` });
    }

    setAuthSession(req, account);
    await logAudit(db, account.username, account.role, 'login_password', 'user', account.id);
    return res.json({
      ok: true,
      message: `Welcome back, ${account.full_name}!`,
      user: {
        id: account.id,
        username: account.username,
        full_name: account.full_name,
        role: account.role,
        email: account.email || '',
        phone: account.phone || '',
        avatar_path: account.avatar_path || '',
        language: account.language || 'en',
        theme: account.theme || 'light',
      },
      csrfToken: ensureCsrfToken(req),
    });
  } catch (err) {
    return next(err);
  }
}

router.post('/api/auth/login/customer', (req, res, next) => handleRoleLogin(req, res, next, 'customer'));
router.post('/api/auth/login/manager', (req, res, next) => handleRoleLogin(req, res, next, 'manager'));

router.post('/api/auth/register', async (req, res, next) => {
  try {
    if (req.app.locals.config.isProd) return res.status(403).json({ error: 'Please ask the manager to create your customer account.' });
    const wait = checkRateLimit(req, 'register', 8, 600);
    if (wait) return res.status(429).json({ error: `Too many registration attempts. Try again in ${wait}s.` });

    const fullName = String(req.body?.full_name || '').trim();
    const username = String(req.body?.username || '').trim().toLowerCase();
    const email = normalizeEmail(req.body?.email);
    const phone = String(req.body?.phone || '').trim().slice(0, 20);
    const password = String(req.body?.password || '');

    if (fullName.length < 2 || fullName.length > 80) {
      return res.status(400).json({ error: 'Please enter your full name (2–80 characters).' });
    }
    if (!/^[a-z0-9_]{3,24}$/.test(username)) {
      return res.status(400).json({ error: 'Username must be 3–24 lowercase letters, numbers, or underscores.' });
    }
    if (email && !isValidEmail(email)) {
      return res.status(400).json({ error: 'Please enter a valid Gmail address (or leave it blank).' });
    }
    if (password.length < 6) {
      return res.status(400).json({ error: 'Password must be at least 6 characters long.' });
    }

    const db = req.app.locals.db;
    if (await db.get('SELECT 1 FROM users WHERE username = ?', [username])) {
      return res.status(409).json({ error: 'That username is already taken. Please choose another.' });
    }
    if (email && (await db.get('SELECT 1 FROM users WHERE lower(email) = lower(?)', [email]))) {
      return res.status(409).json({ error: 'That Gmail address is already linked to another account.' });
    }

    const result = await db.run(
      "INSERT INTO users (username, full_name, password_hash, role, email, phone) VALUES (?, ?, ?, 'customer', ?, ?)",
      [username, fullName, hashPassword(password), email, phone]
    );
    await logAudit(db, username, 'customer', 'register', 'user', result.lastInsertRowid);
    const account = await db.get('SELECT * FROM users WHERE id = ?', [result.lastInsertRowid]);
    setAuthSession(req, account);
    return res.status(201).json({
      ok: true,
      message: `Account created! Welcome to Sonamonir Rannaghor, ${fullName}.`,
      user: {
        id: account.id,
        username: account.username,
        full_name: account.full_name,
        role: account.role,
        email: account.email || '',
        phone: account.phone || '',
      },
      csrfToken: ensureCsrfToken(req),
    });
  } catch (err) {
    return next(err);
  }
});

router.post('/api/auth/otp/request', async (req, res, next) => {
  try {
    const wait = checkRateLimit(req, 'otp_request', 6, 300);
    if (wait) return res.status(429).json({ error: `Too many OTP requests. Please wait ${wait}s.` });

    const expectedRole = String(req.body?.expected_role || 'customer').trim().toLowerCase();
    const email = normalizeEmail(req.body?.email);
    if (!['customer', 'manager'].includes(expectedRole)) {
      return res.status(400).json({ error: 'Invalid portal selection.' });
    }
    if (!isValidEmail(email)) return res.status(400).json({ error: 'Please enter a valid Gmail address.' });

    const db = req.app.locals.db;
    const account = await db.get(
      'SELECT id, username, full_name, email, role, is_active FROM users WHERE lower(email) = lower(?)',
      [email]
    );
    if (!account) {
      return res.status(401).json({ error: 'This Gmail is not linked to any member account. Ask the kitchen manager to link your Gmail.' });
    }
    if (Number(account.is_active ?? 1) === 0) {
      return res.status(403).json({ error: 'This account is deactivated. Contact the kitchen manager.' });
    }
    if (account.role !== expectedRole) {
      return res.status(403).json({ error: `Access denied: this account is not registered as a ${expectedRole}.` });
    }

    const out = await createAndSendOtp(db, account, expectedRole, !req.app.locals.config.testing);
    if (!out.ok) return res.status(400).json({ error: out.message });
    return res.json({ ok: true, message: out.message });
  } catch (err) {
    return next(err);
  }
});

router.post('/api/auth/otp/verify', async (req, res, next) => {
  try {
    const wait = checkRateLimit(req, 'otp_verify', 10, 300);
    if (wait) return res.status(429).json({ error: `Too many OTP verification attempts. Wait ${wait}s.` });

    const expectedRole = String(req.body?.expected_role || 'customer').trim().toLowerCase();
    const email = normalizeEmail(req.body?.email);
    const otpCode = String(req.body?.otp_code || '').trim();
    if (!['customer', 'manager'].includes(expectedRole) || !isValidEmail(email)) {
      return res.status(400).json({ error: 'Please provide a valid email and role.' });
    }

    const db = req.app.locals.db;
    const account = await db.get(
      'SELECT id, username, full_name, email, role, is_active, session_version FROM users WHERE lower(email) = lower(?)',
      [email]
    );
    if (!account || account.role !== expectedRole) {
      return res.status(403).json({ error: `Access denied: no ${expectedRole} account matches this Gmail.` });
    }
    const out = await verifyUserOtp(db, account, expectedRole, otpCode);
    if (!out.ok) return res.status(401).json({ error: out.message });

    setAuthSession(req, account);
    await logAudit(db, account.username, account.role, 'login_otp', 'user', account.id);
    return res.json({ ok: true, message: `Welcome back, ${account.full_name}!`, user: account, csrfToken: ensureCsrfToken(req) });
  } catch (err) {
    return next(err);
  }
});

router.get('/api/auth/google', (req, res) => {
  const role = ['customer', 'manager'].includes(req.query.role) ? req.query.role : 'customer';
  if (!isGoogleOAuthConfigured()) {
    return res.redirect('/?error=Google+OAuth+is+not+configured+yet');
  }
  const state = makeToken(24);
  req.session.oauthState = state;
  req.session.oauthRole = role;
  const redirectUri = `${req.protocol}://${req.get('host')}/api/auth/google/callback`;
  return res.redirect(buildGoogleAuthUrl(redirectUri, state));
});

router.get('/api/auth/google/callback', async (req, res) => {
  try {
    const { state, code } = req.query;
    const expectedState = req.session.oauthState;
    const expectedRole = req.session.oauthRole || 'customer';
    delete req.session.oauthState;
    delete req.session.oauthRole;
    if (!state || !expectedState || state !== expectedState || !code) {
      return res.redirect('/?error=Google+sign-in+cancelled+or+state+mismatch');
    }
    const redirectUri = `${req.protocol}://${req.get('host')}/api/auth/google/callback`;
    const info = await exchangeCodeForUserinfo(String(code), redirectUri);
    const email = normalizeEmail(info.email);
    if (!info.email_verified || !isValidEmail(email)) {
      return res.redirect('/?error=Google+email+could+not+be+verified');
    }
    const db = req.app.locals.db;
    const account = await db.get('SELECT * FROM users WHERE lower(email) = lower(?)', [email]);
    if (!account || account.role !== expectedRole || Number(account.is_active ?? 1) === 0) {
      return res.redirect('/?error=Google+account+is+not+linked+to+an+active+member');
    }
    setAuthSession(req, account);
    await logAudit(db, account.username, account.role, 'login_google_oauth', 'user', account.id);
    return res.redirect(account.role === 'manager' ? '/manager' : '/customer');
  } catch (err) {
    return res.redirect(`/?error=${encodeURIComponent(err.message)}`);
  }
});

router.post('/api/auth/forgot-password', async (req, res, next) => {
  try {
    const wait = checkRateLimit(req, 'forgot_pw', 5, 600);
    if (wait) return res.status(429).json({ error: `Too many password reset requests. Wait ${wait}s.` });

    const email = normalizeEmail(req.body?.email);
    if (!isValidEmail(email)) return res.status(400).json({ error: 'Please enter a valid email address.' });

    const db = req.app.locals.db;
    const account = await db.get('SELECT id, username, full_name, email FROM users WHERE lower(email) = lower(?)', [email]);
    if (account) {
      const rawToken = makeToken(32);
      const now = Math.floor(Date.now() / 1000);
      await db.run('UPDATE password_reset_tokens SET used = 1 WHERE user_id = ? AND used = 0', [account.id]);
      await db.run(
        'INSERT INTO password_reset_tokens (user_id, token_hash, expires_at, used, created_at) VALUES (?, ?, ?, 0, ?)',
        [account.id, hashPassword(rawToken), now + 1800, now]
      );
      const baseOrigin = req.get('origin') || `${req.protocol}://${req.get('host')}`;
      const resetLink = `${baseOrigin}/reset-password?token=${encodeURIComponent(rawToken)}&email=${encodeURIComponent(email)}`;
      const htmlBody = buildEmailHtml(
        'Reset Your Password',
        'Password Recovery',
        `<p>Hello <strong>${account.full_name}</strong>, click below to reset your password (valid for 30 minutes):</p>
         <p><a href="${resetLink}" style="background:#012D1D;color:#fff;padding:10px 16px;border-radius:8px;text-decoration:none;font-weight:700;">Reset Password</a></p>`
      );
      await sendTransactionalEmail(db, {
        recipient: email,
        subject: 'Sonamonir Rannaghor — Password Reset',
        htmlBody,
        templateType: 'password_reset',
        suppressRealSend: req.app.locals.config.testing || req.app.locals.config.suppressRealEmails,
      });
    }
    return res.json({ ok: true, message: 'If an account matches that email, password reset instructions have been processed.' });
  } catch (err) {
    return next(err);
  }
});

router.post('/api/auth/reset-password', async (req, res, next) => {
  try {
    const email = normalizeEmail(req.body?.email);
    const rawToken = String(req.body?.token || '').trim();
    const newPassword = String(req.body?.password || '');
    if (newPassword.length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters.' });

    const db = req.app.locals.db;
    const account = await db.get('SELECT id, username, role FROM users WHERE lower(email) = lower(?)', [email]);
    if (!account || !rawToken) return res.status(400).json({ error: 'Invalid or expired password reset link.' });

    const now = Math.floor(Date.now() / 1000);
    const tokens = await db.all(
      'SELECT id, token_hash, expires_at FROM password_reset_tokens WHERE user_id = ? AND used = 0 ORDER BY id DESC LIMIT 5',
      [account.id]
    );
    const match = tokens.find((t) => now <= Number(t.expires_at) && verifyPassword(t.token_hash, rawToken));
    if (!match) return res.status(400).json({ error: 'Invalid or expired password reset link.' });

    await db.run('UPDATE password_reset_tokens SET used = 1 WHERE id = ?', [match.id]);
    await db.run('UPDATE users SET password_hash = ?, session_version = COALESCE(session_version, 1) + 1 WHERE id = ?', [hashPassword(newPassword), account.id]);
    await logAudit(db, account.username, account.role, 'password_reset', 'user', account.id);
    return res.json({ ok: true, message: 'Password updated! You can now sign in with your new password.' });
  } catch (err) {
    return next(err);
  }
});

router.post('/api/auth/logout', (req, res) => {
  req.session.destroy(() => {
    res.clearCookie('sr.sid');
    res.json({ ok: true, message: 'You have been logged out.' });
  });
});

router.post('/api/auth/logout-all', async (req, res, next) => {
  try {
    const user = await loadCurrentUser(req);
    if (user) {
      const db = req.app.locals.db;
      await db.run('UPDATE users SET session_version = COALESCE(session_version, 1) + 1 WHERE id = ?', [user.id]);
      await logAudit(db, user.username, user.role, 'logout_all_devices', 'user', user.id);
    }
    req.session.destroy(() => {
      res.clearCookie('sr.sid');
      res.json({ ok: true, message: 'Logged out from all devices.' });
    });
  } catch (err) {
    next(err);
  }
});

router.post('/api/preferences', async (req, res, next) => {
  try {
    const { theme, language } = req.body || {};
    const user = await loadCurrentUser(req);
    const db = req.app.locals.db;
    if (theme === 'light' || theme === 'dark') {
      req.session.uiTheme = theme;
      if (user) await db.run('UPDATE users SET theme = ? WHERE id = ?', [theme, user.id]);
    }
    if (language === 'en' || language === 'bn') {
      req.session.uiLang = language;
      if (user) await db.run('UPDATE users SET language = ? WHERE id = ?', [language, user.id]);
    }
    res.json({
      ok: true,
      theme: req.session.uiTheme || user?.theme || 'light',
      language: req.session.uiLang || user?.language || 'en',
    });
  } catch (err) {
    next(err);
  }
});

export default router;
