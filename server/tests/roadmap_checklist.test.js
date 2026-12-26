import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { createApp } from '../index.js';
import { hashPassword } from '../utils/password.js';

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

  async function req(method, urlPath, body = null) {
    const headers = {};
    if (cookie) headers.Cookie = cookie;
    if (csrf && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
      headers['X-CSRF-Token'] = csrf;
    }
    let payload = body;
    if (body && !(body instanceof FormData)) {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const resp = await fetch(`${baseUrl}${urlPath}`, { method, headers, body: payload });
    saveCookies(resp);
    const ct = resp.headers.get('content-type') || '';
    if (ct.includes('application/json')) {
      const json = await resp.json();
      if (json?.csrfToken) csrf = json.csrfToken;
      return { status: resp.status, json };
    }
    return { status: resp.status, buf: Buffer.from(await resp.arrayBuffer()) };
  }

  return {
    get: (p) => req('GET', p),
    post: (p, body) => req('POST', p, body),
  };
}

before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-roadmap-demo-'));
  tmpDbPath = path.join(tmpDir, 'demo.db');

  const built = await createApp({
    databaseTarget: tmpDbPath,
    testing: true,
    autoSyncFromSheet: false,
    syncToSheetOnEdit: false,
    suppressRealEmails: true,
  });
  app = built.app;
  const db = app.locals.db;

  // Clean demo-only fixture: Customer A, Customer B, Manager, and সবজি ভাত ₹45
  await db.run(
    "INSERT INTO users (username, full_name, password_hash, role, is_active) VALUES (?, ?, ?, 'customer', 1)",
    ['cust_a', 'Customer A', hashPassword('demo123')]
  );
  await db.run(
    "INSERT INTO users (username, full_name, password_hash, role, is_active) VALUES (?, ?, ?, 'customer', 1)",
    ['cust_b', 'Customer B', hashPassword('demo123')]
  );
  await db.run(
    "INSERT INTO users (username, full_name, password_hash, role, is_active) VALUES (?, ?, ?, 'manager', 1)",
    ['mgr_demo', 'Demo Manager', hashPassword('mgr123')]
  );
  await db.run(
    "INSERT INTO menu_items (name, category, price, is_available) VALUES (?, ?, ?, 1) ON CONFLICT(name) DO UPDATE SET price=excluded.price, category=excluded.category, is_available=1",
    ['সবজি ভাত', 'Lunch / Noon', 45]
  );

  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      baseUrl = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });
});

after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  if (app?.locals?.db?.close) await app.locals.db.close();
  if (tmpDir && fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('Roadmap Page 5 full Order-to-Payment demo checklist (isolated mock data)', async () => {
  // 1. GET /api/menu returns সবজি ভাত ₹45 (4500 paise)
  const pub = makeClient();
  const menuRes = await pub.get('/api/menu');
  assert.equal(menuRes.status, 200);
  assert.ok(Array.isArray(menuRes.json));
  const sabji = menuRes.json.find((m) => m.name === 'সবজি ভাত');
  assert.ok(sabji, 'Expected সবজি ভাত in GET /api/menu');
  assert.equal(sabji.price, 45);
  assert.equal(sabji.price_paise, 4500);

  // Login Customer A, Customer B, and Manager
  const custA = makeClient();
  await custA.get('/api/auth/session');
  assert.equal((await custA.post('/api/auth/login/customer', { username: 'cust_a', password: 'demo123' })).status, 200);

  const custB = makeClient();
  await custB.get('/api/auth/session');
  assert.equal((await custB.post('/api/auth/login/customer', { username: 'cust_b', password: 'demo123' })).status, 200);

  const mgr = makeClient();
  await mgr.get('/api/auth/session');
  assert.equal((await mgr.post('/api/auth/login/manager', { username: 'mgr_demo', password: 'mgr123' })).status, 200);

  // 2. Customer A orders সবজি ভাত at ₹45 -> Pending (due still ₹0)
  const orderDate = '2027-01-15';
  const ordRes = await custA.post('/api/customer/orders', {
    order_date: orderDate,
    slot: 'noon',
    item_name: 'সবজি ভাত',
    quantity: 1,
    notes: 'Roadmap demo order',
  });
  assert.equal(ordRes.status, 201);

  let dashA = await custA.get('/api/customer/dashboard');
  const orderA = dashA.json.customer_orders.find((o) => o.item_name === 'সবজি ভাত');
  assert.ok(orderA);
  assert.equal(orderA.status, 'pending');
  assert.equal(orderA.unit_price, 45);
  assert.equal(orderA.total_amount, 45);
  assert.equal(dashA.json.balance_due, 0);

  // 3. Manager changes menu price ₹45 -> ₹50; old order price snapshot must stay ₹45!
  const priceUpdate = await mgr.post(`/api/manager/menu/${sabji.id}/update`, {
    name: 'সবজি ভাত',
    category: 'Lunch / Noon',
    price: 50,
    is_available: true,
  });
  assert.equal(priceUpdate.status, 200);

  const menuAfter = await pub.get('/api/menu');
  assert.equal(menuAfter.json.find((m) => m.id === sabji.id).price, 50);

  // 4. Manager moves order Accepted -> Delivered -> Due = ₹45 (NOT ₹50!)
  assert.equal((await mgr.post(`/api/manager/orders/${orderA.id}/status`, { status: 'accepted' })).status, 200);
  assert.equal((await mgr.post(`/api/manager/orders/${orderA.id}/status`, { status: 'delivered' })).status, 200);

  dashA = await custA.get('/api/customer/dashboard');
  assert.equal(dashA.json.balance_due, 45, 'Old order must remain billed at ₹45 after menu price rises to ₹50');

  // 5. Clicking Delivered a SECOND time must NOT double-charge (₹45, NOT ₹90!)
  assert.equal((await mgr.post(`/api/manager/orders/${orderA.id}/status`, { status: 'delivered' })).status, 200);
  assert.equal((await mgr.post(`/api/manager/orders/${orderA.id}/status`, { status: 'delivered', amount: 90 })).status, 200);

  dashA = await custA.get('/api/customer/dashboard');
  assert.equal(dashA.json.balance_due, 45, 'Double Delivered must not double-charge or overwrite billed total');

  // 6. Zero and negative payments are rejected
  assert.equal(
    (await custA.post('/api/customer/payments/submit', { amount: 0, payment_date: orderDate, method: 'Cash', reference_no: 'ZERO-1' })).status,
    400
  );
  assert.equal(
    (await custA.post('/api/customer/payments/submit', { amount: -20, payment_date: orderDate, method: 'Cash', reference_no: 'NEG-1' })).status,
    400
  );

  // 7. Pending payment does NOT reduce due (stays ₹45)
  const payRes = await custA.post('/api/customer/payments/submit', {
    amount: 45,
    payment_date: orderDate,
    method: 'Cash',
    reference_no: 'DEMO-PAY-45',
    note: 'Mock payment',
  });
  assert.equal(payRes.status, 201);

  dashA = await custA.get('/api/customer/dashboard');
  assert.equal(dashA.json.balance_due, 45, 'Pending payment must NOT reduce due');
  const payA = dashA.json.customer_payments.find((p) => p.reference_no === 'DEMO-PAY-45');
  assert.ok(payA);
  assert.equal(payA.status, 'pending');

  // 8. Manager clicks Verify -> due becomes ₹0; clicking Verify TWICE keeps due at ₹0 (not -₹45!)
  assert.equal((await mgr.post(`/api/manager/payments/${payA.id}/verify`)).status, 200);
  assert.equal((await mgr.post(`/api/manager/payments/${payA.id}/verify`)).status, 200);

  dashA = await custA.get('/api/customer/dashboard');
  assert.equal(dashA.json.balance_due, 0, 'Verified payment reduces due to ₹0 and double Verify is idempotent');
  assert.equal(dashA.json.advance_credit, 0, 'Double Verify must NOT create fake ₹45 advance');

  // 9. Customer B cannot view/cancel Customer A's order or download Customer A's receipt
  const dashB = await custB.get('/api/customer/dashboard');
  assert.equal(dashB.status, 200);
  assert.equal(dashB.json.customer_orders.length, 0, 'Customer B must not see Customer A orders');
  assert.equal(dashB.json.balance_due, 0, 'Customer B balance must stay isolated');

  const bReceipt = await custB.get(`/api/customer/payments/${payA.id}/receipt.pdf`);
  assert.equal(bReceipt.status, 403, 'Customer B must be blocked from Customer A receipt PDF');

  const bCancel = await custB.post(`/api/customer/orders/${orderA.id}/cancel`);
  assert.equal(bCancel.status, 400, 'Customer B must not cancel Customer A order');
});
