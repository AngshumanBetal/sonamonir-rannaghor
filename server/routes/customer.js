import express from 'express';
import { SLOTS } from '../config.js';
import { getSetting } from '../db.js';
import { createImageUpload, loadCurrentUser, requireRole } from '../middleware/auth.js';
import {
  DEFAULT_ITEM_PRICE_HINTS,
  handleCustomerAssistantMessage,
  handlePublicAssistantMessage,
} from '../services/assistant.js';
import {
  buildUpiDeepLink,
  calculateCustomerBalances,
  generateInvoicePdfBuffer,
  generatePaymentReceiptPdfBuffer,
  generateUpiQrDataUri,
} from '../services/billing.js';
import { triggerBackgroundAutoSync } from '../services/sheetsSync.js';
import {
  categoryToSlot,
  createNotification,
  currentIstYm,
  formatDisplayDate,
  formatMonthLabel,
  isValidEmail,
  isValidIsoDate,
  logAudit,
  mulMoney,
  normalizeEmail,
  nowIstHm,
  nowIstStr,
  toFloat,
  todayIstIso,
} from '../utils/helpers.js';
import { getAvailableMonths, getKhataViewData, getSyncMeta } from '../utils/khata.js';
import { hashPassword, verifyPassword } from '../utils/password.js';

const router = express.Router();
const receiptUpload = createImageUpload('receipts');
const avatarUpload = createImageUpload('avatars');

function buildMonthCalendar(ym, khataDays) {
  const match = String(ym || '').match(/^(\d{4})-(\d{2})$/);
  const today = todayIstIso();
  const year = match ? Number(match[1]) : Number(today.slice(0, 4));
  const month = match ? Number(match[2]) : Number(today.slice(5, 7));

  const dayMap = new Map(khataDays.map((d) => [d.meal_date, d]));
  const firstWeekday = new Date(Date.UTC(year, month - 1, 1)).getUTCDay(); // 0=Sun
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();

  const weeks = [];
  let row = Array(firstWeekday).fill(null);
  for (let d = 1; d <= daysInMonth; d += 1) {
    const iso = `${year}-${String(month).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    const entry = dayMap.get(iso);
    row.push({ day: d, iso, total: entry ? entry.day_total : 0, has_meal: Boolean(entry && entry.day_total > 0) });
    if (row.length === 7) {
      weeks.push(row);
      row = [];
    }
  }
  if (row.length > 0) {
    while (row.length < 7) row.push(null);
    weeks.push(row);
  }
  return weeks;
}

router.get('/api/customer/dashboard', requireRole('customer'), async (req, res, next) => {
  try {
    const db = req.app.locals.db;
    const config = req.app.locals.config;
    const customer = req.currentUser;

    // Non-blocking background sync keeps filter & login responses instant!
    if (config.autoSyncFromSheet) {
      triggerBackgroundAutoSync(db, config.spreadsheetId, 120);
    }

    const monthFilter = String(req.query.month || 'all').trim();
    const startDate = String(req.query.start_date || '').trim() || null;
    const endDate = String(req.query.end_date || '').trim() || null;
    const searchQuery = String(req.query.q || '').trim();

    const months = await getAvailableMonths(db, customer.full_name);
    const khata = await getKhataViewData(db, {
      monthFilter,
      customers: [customer.full_name],
      customerOnly: customer.full_name,
      startDate,
      endDate,
      searchQuery,
    });

    const todayIso = todayIstIso();
    const currentYm = currentIstYm();

    const todayMeals = await db.all(
      `SELECT slot, item_name, amount, quantity FROM meal_entries
       WHERE customer_name = ? AND meal_date = ? AND COALESCE(is_cancelled, 0) = 0
       ORDER BY CASE slot WHEN 'morning' THEN 1 WHEN 'noon' THEN 2 ELSE 3 END`,
      [customer.full_name, todayIso]
    );

    const monthlyRows = await db.all(
      `SELECT substr(meal_date, 1, 7) AS ym,
              SUM(CASE WHEN slot = 'morning' THEN amount ELSE 0 END) AS morning_total,
              SUM(CASE WHEN slot = 'noon' THEN amount ELSE 0 END) AS noon_total,
              SUM(CASE WHEN slot = 'night' THEN amount ELSE 0 END) AS night_total,
              SUM(amount) AS total
       FROM meal_entries
       WHERE customer_name = ? AND COALESCE(is_cancelled, 0) = 0
       GROUP BY ym ORDER BY ym DESC`,
      [customer.full_name]
    );
    const monthlySummary = monthlyRows.map((r) => ({
      ym: r.ym,
      label: formatMonthLabel(r.ym),
      morning: toFloat(r.morning_total),
      noon: toFloat(r.noon_total),
      night: toFloat(r.night_total),
      total: toFloat(r.total),
    }));
    const currentMonthBill = monthlySummary.find((m) => m.ym === currentYm)?.total ?? 0;

    const balances = await calculateCustomerBalances(db, [customer.full_name]);
    const bal = balances.by_name[customer.full_name] || {};

    const paymentRows = await db.all(
      `SELECT id, receipt_no, amount, payment_date, method, reference_no, status, is_advance, note
       FROM payments WHERE customer_name = ? ORDER BY payment_date DESC, id DESC LIMIT 50`,
      [customer.full_name]
    );
    const customerPayments = paymentRows.map((r) => ({
      id: r.id,
      receipt_no: r.receipt_no || `RCP-${r.id}`,
      amount: toFloat(r.amount),
      display_date: formatDisplayDate(r.payment_date),
      method: r.method,
      reference_no: r.reference_no || '',
      status: r.status,
      is_advance: Number(r.is_advance || 0),
      note: r.note || '',
    }));

    const menuRows = await db.all('SELECT id, name, category, price, image_url, is_available FROM menu_items ORDER BY id');
    const menuCatalog = menuRows.map((r) => ({
      id: r.id,
      name: r.name,
      category: r.category,
      default_slot: categoryToSlot(r.category),
      price: toFloat(r.price),
      image_url: r.image_url || '',
      is_available: r.is_available !== null && r.is_available !== undefined ? Number(r.is_available) : 1,
    }));

    const ratingRows = await db.all(
      'SELECT item_name, ROUND(AVG(rating), 1) AS avg_rating, COUNT(*) AS cnt FROM food_reviews GROUP BY item_name'
    );
    const ratingsMap = Object.fromEntries(ratingRows.map((r) => [r.item_name, { avg: Number(r.avg_rating || 0), count: Number(r.cnt) }]));

    const orderRows = await db.all(
      `SELECT id, order_date, slot, item_name, quantity, unit_price, total_amount, notes, status, billed
       FROM meal_orders WHERE customer_username = ? ORDER BY id DESC LIMIT 50`,
      [customer.username]
    );
    const customerOrders = orderRows.map((r) => ({
      id: r.id,
      order_date: r.order_date,
      display_date: formatDisplayDate(r.order_date),
      slot: r.slot,
      item_name: r.item_name,
      quantity: Number(r.quantity || 1),
      unit_price: toFloat(r.unit_price),
      total_amount: toFloat(r.total_amount),
      notes: r.notes || '',
      status: r.status,
      billed: Number(r.billed || 0),
    }));
    const pendingOrdersCount = customerOrders.filter((o) => ['pending', 'accepted', 'preparing', 'ready'].includes(o.status)).length;

    const upiId = await getSetting(db, 'upi_id', '');
    const upiName = await getSetting(db, 'upi_payee_name', 'Sonamonir Rannaghor');
    const balanceDue = bal.due ?? 0;
    const qrAmount = balanceDue > 0 ? balanceDue : currentMonthBill;
    const upiQr = upiId && qrAmount > 0 ? await generateUpiQrDataUri(upiId, upiName, qrAmount) : '';
    const upiLink = upiId && qrAmount > 0 ? buildUpiDeepLink(upiId, upiName, qrAmount) : '';

    const calYm = monthFilter !== 'all' && monthFilter.length === 7 ? monthFilter : (months[0]?.value || currentYm);
    const calKhata = await getKhataViewData(db, {
      monthFilter: calYm,
      customers: [customer.full_name],
      customerOnly: customer.full_name,
    });
    const calendarWeeks = buildMonthCalendar(calYm, calKhata.days);

    const notifications = await db.all(
      'SELECT id, title, message, link, is_read, created_at FROM notifications WHERE target_username = ? ORDER BY id DESC LIMIT 12',
      [customer.username]
    );
    const reviews = await db.all(
      'SELECT id, item_name, rating, comment, created_at FROM food_reviews WHERE customer_username = ? ORDER BY id DESC LIMIT 10',
      [customer.username]
    );

    res.json({
      user: customer,
      months,
      selected_month: monthFilter,
      start_date: startDate || '',
      end_date: endDate || '',
      search_query: searchQuery,
      khata,
      today_meals: todayMeals,
      current_month_label: formatMonthLabel(currentYm),
      current_month_bill: currentMonthBill,
      monthly_summary: monthlySummary,
      all_time_total: bal.meal_charges ?? 0,
      total_paid: bal.verified_paid ?? 0,
      balance_due: balanceDue,
      advance_credit: bal.advance ?? 0,
      total_meals_consumed: bal.meal_count ?? 0,
      pending_orders_count: pendingOrdersCount,
      customer_payments: customerPayments,
      sync_meta: await getSyncMeta(db, config.spreadsheetId),
      menu_items: menuCatalog.map((m) => m.name),
      menu_catalog: menuCatalog,
      ratings_map: ratingsMap,
      price_hints: DEFAULT_ITEM_PRICE_HINTS,
      customer_orders: customerOrders,
      upi_id: upiId,
      upi_qr: upiQr,
      upi_link: upiLink,
      qr_amount: qrAmount,
      cal_ym: calYm,
      cal_month_label: formatMonthLabel(calYm),
      calendar_weeks: calendarWeeks,
      notifications,
      unread_notif_count: notifications.filter((n) => !n.is_read).length,
      reviews,
      cutoff_time: await getSetting(db, 'order_cutoff_time', ''),
      today_iso: todayIso,
    });
  } catch (err) {
    next(err);
  }
});

router.post('/api/customer/orders', requireRole('customer'), async (req, res, next) => {
  try {
    const orderDate = String(req.body?.order_date || '').trim();
    const slot = String(req.body?.slot || '').trim().toLowerCase();
    const itemName = String(req.body?.item_name || '').trim();
    const quantity = Number(req.body?.quantity || 0);
    const notes = String(req.body?.notes || '').trim().slice(0, 200);
    const idemKey = String(req.body?.idempotency_key || '').trim().slice(0, 64);

    if (!isValidIsoDate(orderDate)) return res.status(400).json({ error: 'Please choose a valid order date.' });
    if (!SLOTS.includes(slot) || !itemName) return res.status(400).json({ error: 'Please select a meal slot and food item.' });
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 20) {
      return res.status(400).json({ error: 'Quantity must be between 1 and 20.' });
    }

    const db = req.app.locals.db;
    const cutoff = await getSetting(db, 'order_cutoff_time', '');
    if (cutoff && orderDate === todayIstIso() && !req.app.locals.config.testing) {
      if (nowIstHm() > cutoff) {
        return res.status(400).json({ error: `Same-day ordering closes at ${cutoff} IST. Please select tomorrow's date.` });
      }
    }

    if (idemKey && (await db.get('SELECT id FROM meal_orders WHERE idempotency_key = ?', [idemKey]))) {
      return res.json({ ok: true, message: 'Duplicate order submission prevented.' });
    }

    const menuRow = await db.get('SELECT price, category, is_available FROM menu_items WHERE name = ?', [itemName]);
    if (menuRow && Number(menuRow.is_available ?? 1) === 0) {
      return res.status(400).json({ error: `'${itemName}' is currently unavailable.` });
    }

    const unitPrice = menuRow ? toFloat(menuRow.price) : 0;
    const totalAmount = mulMoney(unitPrice, quantity);

    await db.run(
      `INSERT INTO meal_orders
       (customer_username, customer_name, order_date, slot, item_name, quantity, unit_price, total_amount, notes, status, idempotency_key)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
      [req.currentUser.username, req.currentUser.full_name, orderDate, slot, itemName, quantity, unitPrice, totalAmount, notes, idemKey]
    );
    await createNotification(
      db,
      'manager',
      'New Food Order',
      `${req.currentUser.full_name} ordered ${itemName} ×${quantity} (${slot}) for ${formatDisplayDate(orderDate)}.`,
      '/manager'
    );
    await logAudit(db, req.currentUser.username, 'customer', 'place_order', 'meal_order', '', {
      item: itemName, qty: quantity, date: orderDate, slot,
    });
    return res.status(201).json({
      ok: true,
      message: `Order placed: ${itemName} ×${quantity} for ${formatDisplayDate(orderDate)} (${slot[0].toUpperCase() + slot.slice(1)}).`,
    });
  } catch (err) {
    return next(err);
  }
});

router.post('/api/customer/orders/:orderId/cancel', requireRole('customer'), async (req, res, next) => {
  try {
    const orderId = Number(req.params.orderId);
    const db = req.app.locals.db;
    const result = await db.run(
      `UPDATE meal_orders SET status = 'cancelled', updated_at = CURRENT_TIMESTAMP
       WHERE id = ? AND customer_username = ? AND status IN ('pending', 'accepted')`,
      [orderId, req.currentUser.username]
    );
    if (result.changes === 0) return res.status(400).json({ error: 'Order could not be cancelled.' });
    await logAudit(db, req.currentUser.username, 'customer', 'cancel_order', 'meal_order', orderId);
    return res.json({ ok: true, message: `Order #${orderId} cancelled.` });
  } catch (err) {
    return next(err);
  }
});

router.post('/api/customer/payments/submit', requireRole('customer'), receiptUpload.single('screenshot'), async (req, res, next) => {
  try {
    const amount = toFloat(req.body?.amount || 0);
    const paymentDate = String(req.body?.payment_date || todayIstIso()).trim();
    const method = String(req.body?.method || 'Cash').trim();
    const refNo = String(req.body?.reference_no || '').trim().slice(0, 64);
    const note = String(req.body?.note || '').trim().slice(0, 120);

    if (!isValidIsoDate(paymentDate)) return res.status(400).json({ error: 'Please provide a valid payment date.' });
    if (amount <= 0) return res.status(400).json({ error: 'Payment amount must be greater than ₹0.' });
    if (!refNo) return res.status(400).json({ error: 'Please provide a payment reference / UTR number.' });

    const db = req.app.locals.db;
    if (await db.get("SELECT id FROM payments WHERE reference_no = ? AND status != 'rejected'", [refNo])) {
      return res.status(409).json({ error: 'This payment reference number has already been submitted.' });
    }

    const screenshotPath = req.file ? `uploads/receipts/${req.file.filename}` : '';
    await db.run(
      `INSERT INTO payments (receipt_no, customer_name, amount, payment_date, method, reference_no, screenshot_path, status, note)
       VALUES ('', ?, ?, ?, ?, ?, ?, 'pending', ?)`,
      [req.currentUser.full_name, amount, paymentDate, method, refNo, screenshotPath, note]
    );
    await createNotification(
      db,
      'manager',
      'Payment Verification Needed',
      `${req.currentUser.full_name} submitted ₹${amount.toFixed(2)} (${method}, Ref: ${refNo}).`,
      '/manager'
    );
    await logAudit(db, req.currentUser.username, 'customer', 'submit_payment', 'payment', '', { amount, ref: refNo });
    return res.status(201).json({ ok: true, message: 'Payment reference submitted for Manager verification.' });
  } catch (err) {
    return next(err);
  }
});

router.get('/api/customer/invoice/pdf', requireRole('customer'), async (req, res, next) => {
  try {
    const month = String(req.query.month || 'all').trim();
    const buf = await generateInvoicePdfBuffer(req.app.locals.db, req.currentUser.full_name, month === 'all' ? null : month);
    const fname = `sonamonir_invoice_${req.currentUser.username}_${month}.pdf`;
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${fname}"`);
    return res.send(buf);
  } catch (err) {
    return next(err);
  }
});

router.get('/api/customer/payments/:paymentId/receipt.pdf', requireRole('customer'), async (req, res, next) => {
  try {
    const paymentId = Number(req.params.paymentId);
    const row = await req.app.locals.db.get('SELECT * FROM payments WHERE id = ?', [paymentId]);
    if (!row || row.customer_name !== req.currentUser.full_name) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    if (row.status !== 'verified') {
      return res.status(400).json({ error: 'Receipts are only available after payment verification.' });
    }
    const buf = await generatePaymentReceiptPdfBuffer(row);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="receipt_${paymentId}.pdf"`);
    return res.send(buf);
  } catch (err) {
    return next(err);
  }
});

router.post('/api/customer/profile/update', requireRole('customer'), avatarUpload.single('avatar'), async (req, res, next) => {
  try {
    const newName = String(req.body?.full_name || '').trim();
    if (req.app.locals.config.isProd && newName !== req.currentUser.full_name) {
      return res.status(400).json({ error: 'Contact the manager to change your billing name.' });
    }
    const phone = String(req.body?.phone || '').trim().slice(0, 20);
    const email = normalizeEmail(req.body?.email);
    if (newName.length < 2 || newName.length > 80) {
      return res.status(400).json({ error: 'Full name must be 2–80 characters.' });
    }
    if (email && !isValidEmail(email)) {
      return res.status(400).json({ error: 'Please provide a valid email address.' });
    }

    const db = req.app.locals.db;
    if (email && (await db.get('SELECT id FROM users WHERE lower(email) = lower(?) AND id != ?', [email, req.currentUser.id]))) {
      return res.status(409).json({ error: 'That email is already linked to another account.' });
    }

    const avatarPath = req.file ? `uploads/avatars/${req.file.filename}` : (req.currentUser.avatar_path || '');
    const oldName = req.currentUser.full_name;
    await db.transaction(async (tx) => {
      await tx.run('UPDATE users SET full_name = ?, phone = ?, email = ?, avatar_path = ? WHERE id = ?', [
        newName, phone, email, avatarPath, req.currentUser.id,
      ]);
      if (newName !== oldName) {
        for (const tbl of ['meal_entries', 'payments', 'meal_orders', 'monthly_bills']) {
          await tx.run(`UPDATE ${tbl} SET customer_name = ? WHERE customer_name = ?`, [newName, oldName]);
        }
      }
      await logAudit(tx, req.currentUser.username, 'customer', 'update_profile', 'user', req.currentUser.id);
    });
    return res.json({ ok: true, message: 'Profile updated!' });
  } catch (err) {
    return next(err);
  }
});

router.post('/api/customer/password/change', requireRole('customer'), async (req, res, next) => {
  try {
    const currentPw = String(req.body?.current_password || '');
    const newPw = String(req.body?.new_password || '');
    if (newPw.length < 6) return res.status(400).json({ error: 'New password must be at least 6 characters.' });

    const db = req.app.locals.db;
    const row = await db.get('SELECT password_hash FROM users WHERE id = ?', [req.currentUser.id]);
    if (!row || !verifyPassword(row.password_hash, currentPw)) {
      return res.status(400).json({ error: 'Current password is incorrect.' });
    }
    await db.run('UPDATE users SET password_hash = ?, session_version = COALESCE(session_version, 1) + 1 WHERE id = ?', [
      hashPassword(newPw), req.currentUser.id,
    ]);
    const updated = await db.get('SELECT session_version FROM users WHERE id = ?', [req.currentUser.id]);
    req.session.sessionVersion = Number(updated.session_version);
    await logAudit(db, req.currentUser.username, 'customer', 'change_password', 'user', req.currentUser.id);
    return res.json({ ok: true, message: 'Password changed successfully.' });
  } catch (err) {
    return next(err);
  }
});

router.post('/api/customer/reviews', requireRole('customer'), async (req, res, next) => {
  try {
    const itemName = String(req.body?.item_name || '').trim();
    const rating = Number(req.body?.rating || 0);
    const comment = String(req.body?.comment || '').trim().slice(0, 240);
    if (!itemName || !Number.isInteger(rating) || rating < 1 || rating > 5) {
      return res.status(400).json({ error: 'Please choose a dish and rating between 1 and 5.' });
    }
    await req.app.locals.db.run(
      'INSERT INTO food_reviews (customer_username, customer_name, item_name, rating, comment, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      [req.currentUser.username, req.currentUser.full_name, itemName, rating, comment, nowIstStr()]
    );
    return res.status(201).json({ ok: true, message: `Thank you for rating ${itemName} (${rating}★)!` });
  } catch (err) {
    return next(err);
  }
});

router.post('/api/customer/notifications/read', requireRole('customer'), async (req, res, next) => {
  try {
    await req.app.locals.db.run('UPDATE notifications SET is_read = 1 WHERE target_username = ?', [req.currentUser.username]);
    return res.json({ ok: true, message: 'All notifications marked as read.' });
  } catch (err) {
    return next(err);
  }
});

router.post('/api/customer/assistant', requireRole('customer'), async (req, res, next) => {
  try {
    const message = String(req.body?.message || '').trim().slice(0, 500);
    const history = Array.isArray(req.body?.history) ? req.body.history : [];
    if (!message) return res.status(400).json({ error: 'Message cannot be empty.' });
    const db = req.app.locals.db;
    const menuItems = (await db.all('SELECT name FROM menu_items ORDER BY id')).map((r) => r.name);
    const result = await handleCustomerAssistantMessage(db, req.currentUser, message, menuItems, history);
    return res.json(result);
  } catch (err) {
    return next(err);
  }
});

router.post('/api/assistant', async (req, res, next) => {
  try {
    const message = String(req.body?.message || '').trim().slice(0, 500);
    const history = Array.isArray(req.body?.history) ? req.body.history : [];
    if (!message) return res.status(400).json({ error: 'Message cannot be empty.' });
    const db = req.app.locals.db;
    const menuItems = (await db.all('SELECT name FROM menu_items ORDER BY id')).map((r) => r.name);
    const user = await loadCurrentUser(req);
    if (user) {
      if (user.role === 'customer') {
        return res.json(await handleCustomerAssistantMessage(db, user, message, menuItems, history));
      }
      return res.status(403).json({ error: 'Managers should use the Manager Kitchen Copilot.' });
    }
    return res.json(await handlePublicAssistantMessage(db, message, menuItems, history));
  } catch (err) {
    return next(err);
  }
});

export default router;
