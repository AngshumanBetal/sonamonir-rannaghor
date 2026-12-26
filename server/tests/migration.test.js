import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { runMigrations } from '../db.js';
import { createApp } from '../index.js';

let tmpDir;
let tmpDbPath;
let server;
let baseUrl;
let app;

function makeClient() {
  let cookie = '';
  let csrf = '';

  const saveCookies = (resp) => {
    const setCookies = resp.headers.getSetCookie ? resp.headers.getSetCookie() : [];
    if (setCookies.length > 0) {
      cookie = setCookies.map((c) => c.split(';')[0]).join('; ');
    }
  };

  async function req(method, urlPath, { body = null, headers = {}, skipCsrf = false } = {}) {
    const h = { ...headers };
    if (cookie) h.Cookie = cookie;
    if (!skipCsrf && csrf && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
      h['X-CSRF-Token'] = csrf;
    }
    let payload = body;
    if (body && !(body instanceof FormData)) {
      h['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const resp = await fetch(`${baseUrl}${urlPath}`, { method, headers: h, body: payload });
    saveCookies(resp);
    const ct = resp.headers.get('content-type') || '';
    if (ct.includes('application/json')) {
      const json = await resp.json();
      if (json?.csrfToken) csrf = json.csrfToken;
      return { status: resp.status, json, headers: resp.headers };
    }
    const buf = Buffer.from(await resp.arrayBuffer());
    return { status: resp.status, buf, text: buf.toString('utf8'), headers: resp.headers };
  }

  return {
    get: (p) => req('GET', p),
    post: (p, body, opts) => req('POST', p, { body, ...opts }),
    getCsrf: () => csrf,
    clearCookie: () => { cookie = ''; csrf = ''; },
  };
}

before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-node-test-'));
  tmpDbPath = path.join(tmpDir, 'test.db');
  // A fresh temporary database must be sufficient; no personal SQLite file is needed.

  const built = await createApp({
    databaseTarget: tmpDbPath,
    testing: true,
    autoSyncFromSheet: false,
    syncToSheetOnEdit: false,
    suppressRealEmails: true,
  });
  app = built.app;

  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });
});

after(async () => {
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
  if (app?.locals?.db?.close) {
    await app.locals.db.close();
  }
  if (tmpDir && fs.existsSync(tmpDir)) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('healthz and public menu respond', async () => {
  const c = makeClient();
  const h = await c.get('/api/healthz');
  assert.equal(h.status, 200);
  assert.equal(h.json.status, 'ok');
  assert.equal(h.json.runtime, 'node');

  const m = await c.get('/api/public/menu');
  assert.equal(m.status, 200);
  assert.ok(Array.isArray(m.json.menu));
  assert.equal(m.json.menu.length, 6);
});

test('schema migration is repeatable and preserves synthetic rows', async () => {
  const db = app.locals.db;
  await runMigrations(db, path.join(tmpDir, 'backups'));
  const users = await db.get('SELECT COUNT(*) AS cnt FROM users');
  const meals = await db.get('SELECT COUNT(*) AS cnt FROM meal_entries');
  const orders = await db.get('SELECT COUNT(*) AS cnt FROM meal_orders');
  assert.equal(Number(users.cnt), 7);
  assert.equal(Number(meals.cnt), 20);
  assert.equal(Number(orders.cnt), 0);
});

test('Werkzeug scrypt login, CSRF enforcement, and role authorization', async () => {
  const c = makeClient();
  const sess = await c.get('/api/auth/session');
  assert.equal(sess.status, 200);
  assert.ok(sess.json.csrfToken);

  // Missing CSRF should be rejected
  const noCsrf = await c.post('/api/auth/login/customer', { username: 'demoalpha', password: 'demoalpha123' }, { skipCsrf: true });
  assert.equal(noCsrf.status, 403);

  // Wrong password rejected
  const bad = await c.post('/api/auth/login/customer', { username: 'demoalpha', password: 'wrongpassword' });
  assert.equal(bad.status, 401);

  // Valid customer login
  const ok = await c.post('/api/auth/login/customer', { username: 'demoalpha', password: 'demoalpha123' });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.user.role, 'customer');

  // Customer cannot access manager endpoint
  const forbid = await c.get('/api/manager/dashboard');
  assert.equal(forbid.status, 403);
});

test('Customer dashboard includes default_slot, individual balance, AI current-month lead, and Bengali invoice PDF', async () => {
  const c = makeClient();
  await c.get('/api/auth/session');
  const login = await c.post('/api/auth/login/customer', { username: 'demoalpha', password: 'demoalpha123' });
  assert.equal(login.status, 200);

  const dash = await c.get('/api/customer/dashboard');
  assert.equal(dash.status, 200);
  assert.ok(dash.json.menu_catalog.every((item) => ['morning', 'noon', 'night'].includes(item.default_slot)));
  assert.ok(typeof dash.json.current_month_bill === 'number');
  assert.ok(typeof dash.json.all_time_total === 'number');

  // AI leads with current month label
  const ai = await c.post('/api/customer/assistant', { message: 'What is my current bill?' });
  assert.equal(ai.status, 200);
  assert.ok(ai.json.reply.includes(dash.json.current_month_label), `Expected reply to include ${dash.json.current_month_label}, got: ${ai.json.reply}`);

  // Invoice PDF generation
  const pdf = await c.get('/api/customer/invoice/pdf?month=all');
  assert.equal(pdf.status, 200);
  assert.equal(pdf.headers.get('content-type'), 'application/pdf');
  assert.ok(pdf.buf.subarray(0, 5).toString('utf8').startsWith('%PDF-'));
});

test('Full order, confirmed/delivered status (numeric fallback), payment verify, receipt PDF, and exports', async () => {
  const cust = makeClient();
  await cust.get('/api/auth/session');
  assert.equal((await cust.post('/api/auth/login/customer', { username: 'demoalpha', password: 'demoalpha123' })).status, 200);

  // Place order
  const ordRes = await cust.post('/api/customer/orders', {
    order_date: '2026-12-28',
    slot: 'night',
    item_name: 'Roti Sabji',
    quantity: 2,
    notes: 'Test order',
  });
  assert.equal(ordRes.status, 201);

  // Submit payment
  const payRes = await cust.post('/api/customer/payments/submit', {
    amount: 150,
    payment_date: '2026-12-28',
    method: 'Cash',
    reference_no: 'TEST-UTR-998877',
    note: 'Migration test payment',
  });
  assert.equal(payRes.status, 201);

  // Manager login
  const mgr = makeClient();
  await mgr.get('/api/auth/session');
  assert.equal((await mgr.post('/api/auth/login/manager', { username: 'manager', password: 'manager123' })).status, 200);

  const mgrDash = await mgr.get('/api/manager/dashboard');
  assert.equal(mgrDash.status, 200);
  assert.ok(mgrDash.json.order_statuses.includes('confirmed'));
  assert.ok(typeof mgrDash.json.summary.monthly_cash_profit === 'number');
  assert.ok(typeof mgrDash.json.summary.monthly_margin_pct === 'number');

  const newOrder = mgrDash.json.orders.find((o) => o.order_date === '2026-12-28' && o.item_name === 'Roti Sabji');
  assert.ok(newOrder, 'Expected newly placed order in manager queue');

  // Update status to confirmed -> accepted -> delivered (exercises migration v3 CHECK relaxation & numeric fallback)
  const st1 = await mgr.post(`/api/manager/orders/${newOrder.id}/status`, { status: 'confirmed' });
  assert.equal(st1.status, 200);
  const st2 = await mgr.post(`/api/manager/orders/${newOrder.id}/status`, { status: 'accepted' });
  assert.equal(st2.status, 200);
  const st3 = await mgr.post(`/api/manager/orders/${newOrder.id}/status`, { status: 'delivered', amount: 0 });
  assert.equal(st3.status, 200);

  const mealCheck = await app.locals.db.get(
    'SELECT amount FROM meal_entries WHERE meal_date = ? AND customer_name = ? AND slot = ?',
    ['2026-12-28', newOrder.customer_name, 'night']
  );
  assert.ok(mealCheck && Number(mealCheck.amount) > 0, 'Expected numeric meal charge fallback on delivered order');

  // Verify pending payment & fetch receipt PDF as customer
  const pendingPay = mgrDash.json.recent_payments.find((p) => p.reference_no === 'TEST-UTR-998877');
  assert.ok(pendingPay, 'Expected submitted payment in manager queue');
  const ver = await mgr.post(`/api/manager/payments/${pendingPay.id}/verify`);
  assert.equal(ver.status, 200);

  const rcp = await cust.get(`/api/customer/payments/${pendingPay.id}/receipt.pdf`);
  assert.equal(rcp.status, 200);
  assert.equal(rcp.headers.get('content-type'), 'application/pdf');
  assert.ok(rcp.buf.subarray(0, 5).toString('utf8').startsWith('%PDF-'));

  // Exports
  const csv = await mgr.get('/api/manager/export/csv');
  assert.equal(csv.status, 200);
  assert.ok(csv.text.length > 50);

  const xlsx = await mgr.get('/api/manager/export/xlsx');
  assert.equal(xlsx.status, 200);
  assert.ok(xlsx.buf.length > 500);

  // Expenses & partnership math
  const exp = await mgr.get('/api/manager/expenses');
  assert.equal(exp.status, 200);
  assert.ok(typeof exp.json.metrics.net_profit === 'number');
  assert.ok(typeof exp.json.metrics.cash_profit === 'number');
  assert.ok(exp.json.partnership.partner1.share_pct + exp.json.partnership.partner2.share_pct === 100);
});
