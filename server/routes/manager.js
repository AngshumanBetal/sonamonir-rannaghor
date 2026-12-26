import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { BACKUPS_DIR, ORDER_STATUSES, SLOTS } from '../config.js';
import { backupSqliteDb, getSetting, listBackups, restoreSqliteBackup, setSetting } from '../db.js';
import { createImageUpload, requireRole } from '../middleware/auth.js';
import {
  DEFAULT_ITEM_AVG_PRICE,
  DEFAULT_ITEM_PRICE_HINTS,
  getGeminiApiKey,
  handleManagerAssistantMessage,
  testGeminiConnection,
} from '../services/assistant.js';
import {
  buildUpiDeepLink,
  calculateCustomerBalances,
  exportKhataCsvBuffer,
  exportKhataXlsxBuffer,
  generateInvoicePdfBuffer,
  generateMonthlyBills,
  generateUniqueReceiptNo,
} from '../services/billing.js';
import {
  buildWhatsappBillShareUrl,
  getGmailSmtpConfig,
  isAutoEmailEnabled,
  isGmailOtpConfigured,
  renderBillEmailPreview,
  sendDueReminderEmail,
  sendGmailOtpEmail,
  sendOrderStatusEmail,
  sendPaymentConfirmationEmail,
  sendTransactionalEmail,
} from '../services/email.js';
import {
  EXPENSE_CATEGORIES,
  calculateExpenseAndProfitMetrics,
  calculatePartnershipSettlement,
} from '../services/expenses.js';
import {
  enqueueSheetRetry,
  fetchAndSyncFromGsheets,
  generateReconciliationReport,
  getSyncDriverInfo,
  logSheetSync,
  processRetryQueue,
  pushMealEntryToGsheet,
  pushMenuItemToGsheet,
  triggerBackgroundAutoSync,
} from '../services/sheetsSync.js';
import {
  createNotification,
  currentIstYm,
  divMoney,
  fmtInr,
  formatDisplayDate,
  formatMonthLabel,
  isValidEmail,
  isValidIsoDate,
  logAudit,
  mulMoney,
  normalizeEmail,
  nowIstStr,
  resolveDateRange,
  subMoney,
  toFloat,
  todayIstIso,
} from '../utils/helpers.js';
import { getAvailableMonths, getKhataCustomers, getKhataViewData, getSyncMeta } from '../utils/khata.js';
import { hashPassword } from '../utils/password.js';

const router = express.Router();
const menuUpload = createImageUpload('menu');
const receiptUpload = createImageUpload('receipts');

async function getMenuCatalog(db) {
  const rows = await db.all('SELECT id, name, category, price, image_url, is_available FROM menu_items ORDER BY category ASC, id ASC');
  return rows.map((r) => ({
    ...r,
    price: Number(r.price) > 0 ? toFloat(r.price) : (DEFAULT_ITEM_AVG_PRICE[r.name] ?? 50),
    is_available: r.is_available !== null && r.is_available !== undefined ? Number(r.is_available) : 1,
  }));
}

async function buildManagerCharts(db, startDate, endDate, balances, monthFilter = 'all') {
  let where = 'WHERE COALESCE(is_cancelled, 0) = 0';
  const params = [];
  if (monthFilter && monthFilter !== 'all') {
    where += ' AND substr(meal_date, 1, 7) = ?';
    params.push(monthFilter);
  }
  if (startDate) {
    where += ' AND meal_date >= ?';
    params.push(startDate);
  }
  if (endDate) {
    where += ' AND meal_date <= ?';
    params.push(endDate);
  }

  const dailyRows = (await db.all(
    `SELECT meal_date, COALESCE(SUM(amount), 0) AS total FROM meal_entries ${where} GROUP BY meal_date ORDER BY meal_date ASC`,
    params
  )).slice(-31);

  const revByM = new Map();
  for (const r of await db.all(
    'SELECT substr(meal_date, 1, 7) AS ym, COALESCE(SUM(amount), 0) AS rev FROM meal_entries WHERE COALESCE(is_cancelled, 0) = 0 GROUP BY ym ORDER BY ym ASC'
  )) {
    if (r.ym) revByM.set(r.ym, toFloat(r.rev));
  }
  const expByM = new Map();
  for (const r of await db.all(
    'SELECT substr(expense_date, 1, 7) AS ym, COALESCE(SUM(amount), 0) AS exp FROM expenses WHERE COALESCE(is_deleted, 0) = 0 GROUP BY ym ORDER BY ym ASC'
  )) {
    if (r.ym) expByM.set(r.ym, toFloat(r.exp));
  }
  const allMonths = Array.from(new Set([...revByM.keys(), ...expByM.keys()])).sort().slice(-12);

  const popRows = await db.all(
    `SELECT COALESCE(NULLIF(TRIM(item_name), ''), 'Standard Meal') AS dish, COUNT(*) AS cnt, COALESCE(SUM(amount), 0) AS rev
     FROM meal_entries ${where} GROUP BY dish ORDER BY cnt DESC, rev DESC LIMIT 8`,
    params
  );

  const custSales = balances.customers
    .filter((c) => c.meal_charges > 0)
    .sort((a, b) => b.meal_charges - a.meal_charges)
    .slice(0, 10);

  const slotMap = { morning: 0, noon: 0, night: 0 };
  for (const r of await db.all(`SELECT slot, COALESCE(SUM(amount), 0) AS total FROM meal_entries ${where} GROUP BY slot`, params)) {
    slotMap[r.slot] = toFloat(r.total);
  }

  return {
    daily_labels: dailyRows.map((r) => formatDisplayDate(r.meal_date)),
    daily_values: dailyRows.map((r) => toFloat(r.total)),
    monthly_labels: allMonths.map((m) => formatMonthLabel(m)),
    monthly_rev: allMonths.map((m) => revByM.get(m) ?? 0),
    monthly_exp: allMonths.map((m) => expByM.get(m) ?? 0),
    monthly_profit: allMonths.map((m) => subMoney(revByM.get(m) ?? 0, expByM.get(m) ?? 0)),
    popular_labels: popRows.map((r) => r.dish),
    popular_counts: popRows.map((r) => Number(r.cnt || 0)),
    customer_labels: custSales.map((c) => c.name),
    customer_values: custSales.map((c) => c.meal_charges),
    collection_values: [balances.total_verified_paid, balances.total_due],
    slot_values: [slotMap.morning, slotMap.noon, slotMap.night],
  };
}

router.get('/api/manager/dashboard', requireRole('manager'), async (req, res, next) => {
  try {
    const db = req.app.locals.db;
    const config = req.app.locals.config;

    // Non-blocking background sync keeps sign-in & filter loads instantaneous
    if (config.autoSyncFromSheet) {
      triggerBackgroundAutoSync(db, config.spreadsheetId, 180);
    }

    const syncMeta = await getSyncMeta(db, config.spreadsheetId);
    const customers = await getKhataCustomers(db, syncMeta);
    const months = await getAvailableMonths(db);

    const monthFilter = String(req.query.month || 'all').trim() || 'all';
    const customerFilter = String(req.query.customer || '').trim() || null;
    const searchQuery = String(req.query.q || '').trim();
    const { startDate, endDate, rangePreset } = resolveDateRange(
      req.query.range || 'all',
      req.query.start_date || '',
      req.query.end_date || ''
    );

    const khata = await getKhataViewData(db, {
      monthFilter,
      customers,
      customerOnly: customerFilter,
      startDate,
      endDate,
      searchQuery,
    });

    const todayStr = todayIstIso();
    const currentYm = todayStr.slice(0, 7);

    const todayRow = await db.get(
      'SELECT COALESCE(SUM(amount), 0) AS rev, COUNT(*) AS cnt FROM meal_entries WHERE meal_date = ? AND COALESCE(is_cancelled, 0) = 0',
      [todayStr]
    );
    const monthlyBilled = toFloat((await db.get(
      'SELECT COALESCE(SUM(amount), 0) AS rev FROM meal_entries WHERE substr(meal_date, 1, 7) = ? AND COALESCE(is_cancelled, 0) = 0',
      [currentYm]
    ))?.rev || 0);
    const dailyExpenses = toFloat((await db.get(
      'SELECT COALESCE(SUM(amount), 0) AS exp FROM expenses WHERE expense_date = ? AND COALESCE(is_deleted, 0) = 0',
      [todayStr]
    ))?.exp || 0);

    const monthlyMetrics = await calculateExpenseAndProfitMetrics(db, `${currentYm}-01`, `${currentYm}-31`);
    const balances = await calculateCustomerBalances(db, customers);
    const orders = await db.all(
      `SELECT * FROM meal_orders ORDER BY CASE WHEN status = 'pending' THEN 0 ELSE 1 END, id DESC LIMIT 100`
    );
    const recentPayments = await db.all(
      `SELECT * FROM payments ORDER BY CASE WHEN status = 'pending' THEN 0 ELSE 1 END, payment_date DESC, id DESC LIMIT 60`
    );
    const menuCatalog = await getMenuCatalog(db);
    const categories = (await db.all('SELECT name FROM menu_categories ORDER BY sort_order, id')).map((r) => r.name);

    const geminiKey = await getGeminiApiKey(db);
    const gmail = await getGmailSmtpConfig(db);
    const driver = await getSyncDriverInfo();
    const managedAccounts = await db.all(
      "SELECT id, username, full_name, role, email, phone, is_active FROM users WHERE username != 'customer' ORDER BY role DESC, id ASC"
    );
    const retryPendingCount = Number((await db.get("SELECT COUNT(*) AS cnt FROM sheets_retry_queue WHERE status = 'pending'"))?.cnt || 0);
    const syncLogs = await db.all('SELECT * FROM sheets_sync_log ORDER BY id DESC LIMIT 12');
    const auditLogs = await db.all('SELECT * FROM audit_logs ORDER BY id DESC LIMIT 15');
    const backups = listBackups(BACKUPS_DIR);
    const charts = await buildManagerCharts(db, startDate, endDate, balances, monthFilter);
    const partnership = await calculatePartnershipSettlement(db, startDate, endDate);

    res.json({
      user: req.currentUser,
      sync_meta: syncMeta,
      sync_driver: driver.label,
      sync_driver_code: driver.code,
      months,
      month_filter: monthFilter,
      range_preset: rangePreset,
      start_date: startDate || '',
      end_date: endDate || '',
      customer_filter: customerFilter || '',
      search_query: searchQuery,
      customers,
      khata,
      summary: {
        total_billed: balances.total_billed,
        total_paid: balances.total_verified_paid,
        total_due: balances.total_due,
        total_advance: balances.total_advance,
        today_revenue: toFloat(todayRow?.rev || 0),
        today_meals: Number(todayRow?.cnt || 0),
        monthly_billed: monthlyBilled,
        daily_expenses: dailyExpenses,
        monthly_expenses: monthlyMetrics.total_expenses,
        monthly_net_profit: monthlyMetrics.net_profit,
        monthly_cash_profit: monthlyMetrics.cash_profit,
        monthly_margin_pct: monthlyMetrics.margin_pct,
        active_customers: balances.customers.filter((c) => c.is_active === 1).length,
        pending_orders: orders.filter((o) => o.status === 'pending').length,
        pending_payments: recentPayments.filter((p) => p.status === 'pending').length,
      },
      customer_ledger: balances.customers,
      recent_payments: recentPayments,
      orders,
      order_statuses: ORDER_STATUSES,
      menu_items: menuCatalog.map((m) => m.name),
      menu_catalog: menuCatalog,
      categories,
      today_iso: todayStr,
      current_ym: currentYm,
      price_hints: DEFAULT_ITEM_PRICE_HINTS,
      gemini_configured: Boolean(geminiKey),
      gemini_masked: geminiKey.length >= 4 ? `••••${geminiKey.slice(-4)}` : '',
      gmail_configured: await isGmailOtpConfigured(db),
      gmail_sender: gmail.sender,
      gmail_source: gmail.source,
      managed_accounts: managedAccounts,
      charts,
      partnership,
      upi_id: await getSetting(db, 'upi_id', ''),
      payee_name: await getSetting(db, 'upi_payee_name', 'Sonamonir Rannaghor'),
      order_cutoff: await getSetting(db, 'order_cutoff_time', '22:00'),
      auto_email_enabled: await isAutoEmailEnabled(db),
      retry_pending_count: retryPendingCount,
      sync_logs: syncLogs,
      audit_logs: auditLogs,
      backups,
    });
  } catch (err) {
    next(err);
  }
});

// ---------------- CUSTOMERS CRM ----------------

router.get('/api/manager/customers', requireRole('manager'), async (req, res, next) => {
  try {
    const db = req.app.locals.db;
    const search = String(req.query.q || '').trim().toLowerCase();
    const selectedName = String(req.query.customer || '').trim();
    const syncMeta = await getSyncMeta(db, req.app.locals.config.spreadsheetId);
    const allNames = await getKhataCustomers(db, syncMeta);
    const balances = await calculateCustomerBalances(db, allNames);
    const userRows = await db.all("SELECT id, full_name FROM users WHERE role = 'customer'");
    const idByName = new Map(userRows.map((r) => [r.full_name, r.id]));

    const customersList = balances.customers
      .map((c) => ({ ...c, user_id: idByName.get(c.name) || null, whatsapp_url: buildWhatsappBillShareUrl(c.name, c) }))
      .filter((c) => {
        if (!search) return true;
        return `${c.name} ${c.phone} ${c.email} ${c.username}`.toLowerCase().includes(search);
      });

    let detailCustomer = null;
    let detailMeals = [];
    let detailPayments = [];
    if (selectedName) {
      detailCustomer = balances.by_name[selectedName] || null;
      detailMeals = await db.all('SELECT * FROM meal_entries WHERE customer_name = ? ORDER BY meal_date DESC, slot ASC LIMIT 100', [selectedName]);
      detailPayments = await db.all('SELECT * FROM payments WHERE customer_name = ? ORDER BY payment_date DESC, id DESC LIMIT 50', [selectedName]);
    }

    res.json({
      customers_list: customersList,
      summary: balances,
      search,
      selected_name: selectedName,
      detail_customer: detailCustomer,
      detail_meals: detailMeals,
      detail_payments: detailPayments,
      current_ym: currentIstYm(),
    });
  } catch (err) {
    next(err);
  }
});

router.post('/api/manager/customers', requireRole('manager'), async (req, res, next) => {
  try {
    const db = req.app.locals.db;
    const action = String(req.body?.action || 'add').trim().toLowerCase();

    if (action === 'add') {
      const fullName = String(req.body?.full_name || '').trim();
      let username = String(req.body?.username || '').trim().toLowerCase();
      const email = normalizeEmail(req.body?.email);
      const phone = String(req.body?.phone || '').trim();
      const notes = String(req.body?.notes || '').trim().slice(0, 300);
      const openingDue = toFloat(req.body?.opening_due || 0);
      const openingAdv = toFloat(req.body?.opening_advance || 0);
      if (!fullName) return res.status(400).json({ error: 'Customer full name is required.' });

      if (!username) {
        const base = fullName.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 12) || 'cust';
        username = base;
        let idx = 1;
        while (await db.get('SELECT 1 FROM users WHERE username = ?', [username])) {
          idx += 1;
          username = `${base}${idx}`;
        }
      }
      if (await db.get('SELECT 1 FROM users WHERE username = ?', [username])) {
        return res.status(409).json({ error: `Username '${username}' is already taken.` });
      }
      if (email) {
        if (!isValidEmail(email)) return res.status(400).json({ error: 'Invalid email address.' });
        if (await db.get('SELECT 1 FROM users WHERE lower(email) = lower(?)', [email])) {
          return res.status(409).json({ error: `Email '${email}' is already registered.` });
        }
      }
      const production = req.app.locals.config.isProd;
      if (production && await db.get("SELECT id FROM users WHERE role = 'customer' AND lower(full_name) = lower(?)", [fullName])) {
        return res.status(409).json({ error: 'A customer with this name already exists; use a distinct account name.' });
      }
      const password = String(req.body?.password || (production ? '' : 'sonamonir123')).trim();
      if (production && (password.length < 12 || /^(sonamonir|customer|password|manager)\d*$/i.test(password))) {
        return res.status(400).json({ error: 'Set a unique customer password of at least 12 characters.' });
      }
      await db.run(
        `INSERT INTO users (username, full_name, password_hash, role, email, phone, notes, opening_due, opening_advance, is_active)
         VALUES (?, ?, ?, 'customer', ?, ?, ?, ?, ?, 1)`,
        [username, fullName, hashPassword(password), email, phone, notes, openingDue, openingAdv]
      );
      await logAudit(db, req.currentUser.username, 'manager', 'customer_add', 'user', username, { full_name: fullName });
      return res.status(201).json({ ok: true, message: `Added customer ${fullName} (@${username}).` });
    }

    if (action === 'edit') {
      const userId = Number(req.body?.user_id);
      const target = await db.get('SELECT * FROM users WHERE id = ?', [userId]);
      if (!target) return res.status(404).json({ error: 'Customer not found.' });
      const email = normalizeEmail(req.body?.email);
      const phone = String(req.body?.phone || '').trim();
      const notes = String(req.body?.notes || '').trim().slice(0, 300);
      const openingDue = toFloat(req.body?.opening_due || 0);
      const openingAdv = toFloat(req.body?.opening_advance || 0);
      await db.run(
        'UPDATE users SET email = ?, phone = ?, notes = ?, opening_due = ?, opening_advance = ? WHERE id = ?',
        [email, phone, notes, openingDue, openingAdv, userId]
      );
      await logAudit(db, req.currentUser.username, 'manager', 'customer_edit', 'user', target.username, { opening_due: openingDue, opening_advance: openingAdv });
      return res.json({ ok: true, message: `Updated customer ${target.full_name}.` });
    }

    if (action === 'toggle_active' || action === 'archive') {
      const userId = Number(req.body?.user_id);
      const target = await db.get('SELECT id, username, full_name, is_active FROM users WHERE id = ?', [userId]);
      if (!target) return res.status(404).json({ error: 'Customer not found.' });
      const newState = action === 'archive' ? 0 : (Number(target.is_active ?? 1) === 1 ? 0 : 1);
      await db.run('UPDATE users SET is_active = ? WHERE id = ?', [newState, userId]);
      await logAudit(db, req.currentUser.username, 'manager', 'customer_status', 'user', target.username, { is_active: newState });
      return res.json({
        ok: true,
        message: `Customer ${target.full_name} ${newState === 1 ? 'activated' : 'archived/deactivated (financial history preserved)'}.`,
      });
    }

    return res.status(400).json({ error: 'Unknown action.' });
  } catch (err) {
    return next(err);
  }
});

// ---------------- EXPENSES & PARTNERSHIP ----------------

router.get('/api/manager/expenses', requireRole('manager'), async (req, res, next) => {
  try {
    const db = req.app.locals.db;
    const { startDate, endDate, rangePreset } = resolveDateRange(
      req.query.range || 'all',
      req.query.start_date || '',
      req.query.end_date || ''
    );
    const metrics = await calculateExpenseAndProfitMetrics(db, startDate, endDate);
    const partnership = await calculatePartnershipSettlement(db, startDate, endDate);
    const ruleHistory = await db.all('SELECT * FROM partnership_rules ORDER BY effective_from DESC, id DESC LIMIT 10');
    res.json({
      categories: EXPENSE_CATEGORIES,
      metrics,
      partnership,
      rule_history: ruleHistory,
      range_preset: rangePreset,
      start_date: startDate || '',
      end_date: endDate || '',
      today_iso: todayIstIso(),
    });
  } catch (err) {
    next(err);
  }
});

router.post('/api/manager/expenses', requireRole('manager'), receiptUpload.single('receipt_image'), async (req, res, next) => {
  try {
    const db = req.app.locals.db;
    const action = String(req.body?.action || 'add_expense').trim();

    if (action === 'add_expense') {
      const expDate = String(req.body?.expense_date || todayIstIso()).trim();
      const category = String(req.body?.category || 'Vegetables').trim();
      const paidBy = String(req.body?.paid_by || 'Business').trim();
      const payMethod = String(req.body?.payment_method || 'Cash').trim();
      const desc = String(req.body?.description || '').trim().slice(0, 240);
      const isRec = String(req.body?.is_recurring) === '1' || req.body?.is_recurring === true ? 1 : 0;
      const recDay = isRec && expDate.includes('-') ? Number(expDate.split('-')[2]) : null;
      const amount = toFloat(req.body?.amount || 0);
      if (amount <= 0) return res.status(400).json({ error: 'Expense amount must be greater than ₹0.' });
      const receiptPath = req.file ? `uploads/receipts/${req.file.filename}` : '';
      await db.run(
        `INSERT INTO expenses (expense_date, category, amount, paid_by, payment_method, description, receipt_path, is_recurring, recurrence_day, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [expDate, category, amount, paidBy, payMethod, desc, receiptPath, isRec, recDay, nowIstStr()]
      );
      await logAudit(db, req.currentUser.username, 'manager', 'expense_add', 'expense', expDate, { category, amount, paid_by: paidBy });
      return res.status(201).json({ ok: true, message: `Recorded ${category} expense of ${fmtInr(amount)} (Paid by ${paidBy}).` });
    }

    if (action === 'delete_expense') {
      const expId = Number(req.body?.expense_id);
      await db.run('UPDATE expenses SET is_deleted = 1, updated_at = ? WHERE id = ?', [nowIstStr(), expId]);
      await logAudit(db, req.currentUser.username, 'manager', 'expense_delete', 'expense', expId);
      return res.json({ ok: true, message: `Removed expense #${expId} (kept in audit history).` });
    }

    if (action === 'save_partnership') {
      const p1Name = String(req.body?.partner1_name || 'Angshuman').trim();
      const p2Name = String(req.body?.partner2_name || 'Business Partner').trim();
      const p1Pct = toFloat(req.body?.partner1_pct ?? 15);
      const p2Pct = toFloat(req.body?.partner2_pct ?? 85);
      const gasP1 = toFloat(req.body?.gas_split_p1_pct ?? 50);
      const vegPayer = String(req.body?.veg_payer || 'partner1').trim();
      const grocPayer = String(req.body?.grocery_payer || 'partner2').trim();
      const effectiveFrom = String(req.body?.effective_from || todayIstIso()).trim();
      if (Math.abs((p1Pct + p2Pct) - 100) > 0.01) {
        return res.status(400).json({ error: 'Partner revenue percentages must total 100%.' });
      }
      await db.run(
        `INSERT INTO partnership_rules (partner1_name, partner1_pct, partner2_name, partner2_pct, gas_split_p1_pct, veg_payer, grocery_payer, effective_from, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [p1Name, p1Pct, p2Name, p2Pct, gasP1, vegPayer, grocPayer, effectiveFrom, nowIstStr()]
      );
      await logAudit(db, req.currentUser.username, 'manager', 'partnership_rule_update', 'partnership_rules', effectiveFrom, { p1_pct: p1Pct, p2_pct: p2Pct });
      return res.json({ ok: true, message: `Saved partnership split (${p1Name} ${p1Pct}% / ${p2Name} ${p2Pct}%) effective ${effectiveFrom}.` });
    }

    if (action === 'add_partner_ledger') {
      const entryDate = String(req.body?.entry_date || todayIstIso()).trim();
      const partnerName = String(req.body?.partner_name || 'Angshuman').trim();
      const entryType = String(req.body?.entry_type || 'settlement').trim().toLowerCase();
      const amount = toFloat(req.body?.amount || 0);
      const note = String(req.body?.note || '').trim().slice(0, 200);
      if (amount <= 0 || !['investment', 'withdrawal', 'settlement', 'reimbursement'].includes(entryType)) {
        return res.status(400).json({ error: 'Enter a valid ledger amount and entry type.' });
      }
      await db.run(
        'INSERT INTO partner_ledger (entry_date, partner_name, entry_type, amount, note, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        [entryDate, partnerName, entryType, amount, note, nowIstStr()]
      );
      await logAudit(db, req.currentUser.username, 'manager', 'partner_ledger_add', 'partner_ledger', partnerName, { type: entryType, amount });
      return res.status(201).json({ ok: true, message: `Recorded ${entryType} of ${fmtInr(amount)} for ${partnerName}.` });
    }

    return res.status(400).json({ error: 'Unknown action.' });
  } catch (err) {
    return next(err);
  }
});

// ---------------- MENU & MEALS ----------------

router.post('/api/manager/menu/add', requireRole('manager'), menuUpload.single('menu_image'), async (req, res, next) => {
  try {
    const itemName = String(req.body?.item_name || '').trim();
    const category = String(req.body?.category || 'Lunch / Noon').trim();
    let price = toFloat(req.body?.price || DEFAULT_ITEM_AVG_PRICE[itemName] || 50);
    if (price <= 0) price = 50;
    if (!itemName) return res.status(400).json({ error: 'Please enter a dish name.' });

    const imageUrl = req.file ? `uploads/menu/${req.file.filename}` : String(req.body?.image_url || '').trim();
    const db = req.app.locals.db;
    if (db.dialect === 'sqlite') {
      await db.run('INSERT OR IGNORE INTO menu_categories (name, sort_order) VALUES (?, 99)', [category]);
    }
    await db.run(
      `INSERT INTO menu_items (name, category, price, image_url, is_available) VALUES (?, ?, ?, ?, 1)
       ON CONFLICT(name) DO UPDATE SET
         category = excluded.category,
         price = excluded.price,
         image_url = CASE WHEN excluded.image_url != '' THEN excluded.image_url ELSE menu_items.image_url END`,
      [itemName, category, price, imageUrl]
    );
    await logAudit(db, req.currentUser.username, 'manager', 'menu_add', 'menu_item', itemName, { price, category });

    if (req.app.locals.config.syncToSheetOnEdit) {
      const sRes = await pushMenuItemToGsheet(db, req.app.locals.config.spreadsheetId, itemName);
      return res.json({ ok: true, message: sRes.ok ? `Added '${itemName}' and synced to Google Sheet.` : `Added '${itemName}' locally (${sRes.message}).` });
    }
    return res.json({ ok: true, message: `Added '${itemName}' to menu items.` });
  } catch (err) {
    return next(err);
  }
});

router.post('/api/manager/menu/:itemId/update', requireRole('manager'), async (req, res, next) => {
  try {
    const db = req.app.locals.db;
    const itemId = Number(req.params.itemId);
    const item = await db.get('SELECT * FROM menu_items WHERE id = ?', [itemId]);
    if (!item) return res.status(404).json({ error: 'Menu item not found.' });

    const name = String(req.body?.name || item.name).trim();
    const category = String(req.body?.category || item.category).trim();
    const price = Math.max(0, toFloat(req.body?.price ?? item.price));
    const isAvailRaw = req.body?.is_available;
    const isAvailable = [1, '1', true, 'true', 'on'].includes(isAvailRaw) ? 1 : 0;

    await db.run('UPDATE menu_items SET name = ?, category = ?, price = ?, is_available = ? WHERE id = ?', [name, category, price, isAvailable, itemId]);
    await logAudit(db, req.currentUser.username, 'manager', 'menu_update', 'menu_item', itemId, { name, price, available: isAvailable });
    return res.json({ ok: true, message: `Updated '${name}' (${fmtInr(price)}, ${isAvailable ? 'Available' : 'Unavailable'}). Historical entries kept unchanged.` });
  } catch (err) {
    return next(err);
  }
});

router.post('/api/manager/meals/save', requireRole('manager'), async (req, res, next) => {
  try {
    const mealDate = String(req.body?.meal_date || '').trim();
    const customerName = String(req.body?.customer_name || '').trim();
    const slot = String(req.body?.slot || '').trim().toLowerCase();
    const amount = toFloat(req.body?.amount ?? 0);
    const itemName = String(req.body?.item_name || '').trim();
    const quantity = Math.max(1, Number(req.body?.quantity || 1));
    const idemKey = String(req.body?.idempotency_key || '').trim().slice(0, 80);

    if (!isValidIsoDate(mealDate)) return res.status(400).json({ error: 'Please provide a valid date.' });
    if (!customerName || !SLOTS.includes(slot)) return res.status(400).json({ error: 'Please choose a valid customer and meal slot.' });
    if (amount < 0) return res.status(400).json({ error: 'Meal amount cannot be negative.' });

    const db = req.app.locals.db;
    if (idemKey && (await db.get('SELECT id FROM meal_entries WHERE idempotency_key = ? AND COALESCE(is_cancelled, 0) = 0', [idemKey]))) {
      return res.json({ ok: true, message: 'Duplicate meal submission prevented.' });
    }

    let baseMsg;
    if (amount === 0 && !itemName) {
      await db.run('DELETE FROM meal_entries WHERE meal_date = ? AND customer_name = ? AND slot = ?', [mealDate, customerName, slot]);
      baseMsg = `Cleared ${slot} entry for ${customerName} on ${formatDisplayDate(mealDate)}.`;
      await logAudit(db, req.currentUser.username, 'manager', 'meal_clear', 'meal_entry', `${mealDate}:${customerName}:${slot}`);
    } else {
      const unitPrice = divMoney(amount, quantity);
      await db.run(
        `INSERT INTO meal_entries (meal_date, customer_name, slot, amount, item_name, quantity, unit_price, idempotency_key, is_cancelled)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)
         ON CONFLICT(meal_date, customer_name, slot) DO UPDATE SET
           amount = excluded.amount, item_name = excluded.item_name, quantity = excluded.quantity,
           unit_price = excluded.unit_price, is_cancelled = 0, updated_at = CURRENT_TIMESTAMP`,
        [mealDate, customerName, slot, amount, itemName, quantity, unitPrice, idemKey]
      );
      baseMsg = `Saved ${slot} meal for ${customerName} on ${formatDisplayDate(mealDate)}.`;
      await logAudit(db, req.currentUser.username, 'manager', 'meal_save', 'meal_entry', `${mealDate}:${customerName}:${slot}`, { amount, item_name: itemName, qty: quantity });
    }

    if (req.app.locals.config.syncToSheetOnEdit) {
      const sRes = await pushMealEntryToGsheet(db, req.app.locals.config.spreadsheetId, mealDate, customerName, slot, amount, itemName);
      return res.json({ ok: true, message: sRes.ok ? `${baseMsg} Synced to Google Sheet.` : `${baseMsg} (Sheet queued: ${sRes.message})` });
    }
    return res.json({ ok: true, message: baseMsg });
  } catch (err) {
    return next(err);
  }
});

router.post('/api/manager/meals/bulk', requireRole('manager'), async (req, res, next) => {
  try {
    const mealDate = String(req.body?.meal_date || todayIstIso()).trim();
    const slot = String(req.body?.slot || 'noon').trim().toLowerCase();
    const itemName = String(req.body?.item_name || '').trim();
    const amount = toFloat(req.body?.amount || 0);
    const names = Array.isArray(req.body?.customer_names) ? req.body.customer_names.map((c) => String(c).trim()).filter(Boolean) : [];

    if (!names.length || !SLOTS.includes(slot) || amount <= 0) {
      return res.status(400).json({ error: 'Select at least one customer, valid slot, and positive amount.' });
    }
    const db = req.app.locals.db;
    for (const cname of names) {
      await db.run(
        `INSERT INTO meal_entries (meal_date, customer_name, slot, amount, item_name, quantity, unit_price, is_cancelled)
         VALUES (?, ?, ?, ?, ?, 1, ?, 0)
         ON CONFLICT(meal_date, customer_name, slot) DO UPDATE SET
           amount = excluded.amount, item_name = excluded.item_name, is_cancelled = 0, updated_at = CURRENT_TIMESTAMP`,
        [mealDate, cname, slot, amount, itemName, amount]
      );
      if (req.app.locals.config.syncToSheetOnEdit) {
        await pushMealEntryToGsheet(db, req.app.locals.config.spreadsheetId, mealDate, cname, slot, amount, itemName);
      }
    }
    await logAudit(db, req.currentUser.username, 'manager', 'meal_bulk_save', 'meal_entry', mealDate, { count: names.length, slot, amount });
    return res.json({ ok: true, message: `Saved bulk ${slot} meal (${fmtInr(amount)}) for ${names.length} customers.` });
  } catch (err) {
    return next(err);
  }
});

router.post('/api/manager/meals/:entryId/cancel', requireRole('manager'), async (req, res, next) => {
  try {
    const entryId = Number(req.params.entryId);
    const reason = String(req.body?.reason || 'Cancelled by manager').trim().slice(0, 160);
    const db = req.app.locals.db;
    const row = await db.get('SELECT * FROM meal_entries WHERE id = ?', [entryId]);
    if (!row) return res.status(404).json({ error: 'Meal entry not found.' });

    await db.run(
      'UPDATE meal_entries SET is_cancelled = 1, cancelled_reason = ?, cancelled_by = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
      [reason, req.currentUser.username, entryId]
    );
    await logAudit(db, req.currentUser.username, 'manager', 'meal_cancel', 'meal_entry', entryId, { customer: row.customer_name, date: row.meal_date, amount: row.amount, reason });
    if (req.app.locals.config.syncToSheetOnEdit) {
      await pushMealEntryToGsheet(db, req.app.locals.config.spreadsheetId, row.meal_date, row.customer_name, row.slot, 0, '');
    }
    return res.json({ ok: true, message: `Cancelled meal #${entryId} for ${row.customer_name} (${reason}).` });
  } catch (err) {
    return next(err);
  }
});

// ---------------- ORDERS ----------------

router.post('/api/manager/orders/:orderId/confirm', requireRole('manager'), async (req, res, next) => {
  try {
    const orderId = Number(req.params.orderId);
    const amount = toFloat(req.body?.amount ?? 0);
    if (amount < 0) return res.status(400).json({ error: 'Amount cannot be negative.' });

    const db = req.app.locals.db;
    const order = await db.get('SELECT * FROM meal_orders WHERE id = ?', [orderId]);
    if (!order) return res.status(404).json({ error: 'Order not found.' });

    const itemLabel = Number(order.quantity) > 1 ? `${order.item_name} ×${order.quantity}` : order.item_name;
    await db.run("UPDATE meal_orders SET status = 'confirmed', total_amount = ?, billed = 1, updated_at = CURRENT_TIMESTAMP WHERE id = ?", [amount, orderId]);
    await db.run(
      `INSERT INTO meal_entries (meal_date, customer_name, slot, amount, item_name, quantity, unit_price, is_cancelled)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0)
       ON CONFLICT(meal_date, customer_name, slot) DO UPDATE SET
         amount = excluded.amount, item_name = excluded.item_name, quantity = excluded.quantity,
         is_cancelled = 0, updated_at = CURRENT_TIMESTAMP`,
      [order.order_date, order.customer_name, order.slot, amount, itemLabel, order.quantity, amount]
    );
    await createNotification(db, order.customer_username, `Order #${orderId} Confirmed`, `Your order (${itemLabel}) was confirmed for ${fmtInr(amount)}.`, '/customer');
    await logAudit(db, req.currentUser.username, 'manager', 'order_confirm', 'meal_order', orderId, { amount });

    if (req.app.locals.config.syncToSheetOnEdit) {
      const sRes = await pushMealEntryToGsheet(db, req.app.locals.config.spreadsheetId, order.order_date, order.customer_name, order.slot, amount, itemLabel);
      return res.json({ ok: true, message: `Confirmed order #${orderId} (${fmtInr(amount)}). ${sRes.ok ? 'Synced to Sheet.' : `Sheet queued: ${sRes.message}`}` });
    }
    return res.json({ ok: true, message: `Confirmed order #${orderId} and added ${fmtInr(amount)} to Daily Meal Khata.` });
  } catch (err) {
    return next(err);
  }
});

router.post('/api/manager/orders/:orderId/status', requireRole('manager'), async (req, res, next) => {
  try {
    const orderId = Number(req.params.orderId);
    const newStatus = String(req.body?.status || '').trim().toLowerCase();
    if (!ORDER_STATUSES.includes(newStatus)) return res.status(400).json({ error: 'Invalid order status.' });

    const db = req.app.locals.db;
    const order = await db.get('SELECT * FROM meal_orders WHERE id = ?', [orderId]);
    if (!order) return res.status(404).json({ error: 'Order not found.' });

    const itemLabel = Number(order.quantity) > 1 ? `${order.item_name} ×${order.quantity}` : order.item_name;
    let billed = Number(order.billed || 0);
    let amount = billed === 1
      ? toFloat(order.total_amount)
      : toFloat(req.body?.amount ?? order.total_amount ?? 0);

    // Fix bonus bug from Flask: use numeric DEFAULT_ITEM_AVG_PRICE instead of display string DEFAULT_ITEM_PRICE_HINTS!
    if (newStatus === 'delivered' && billed === 0) {
      if (amount <= 0) {
        const unitP = Number(order.unit_price) > 0 ? Number(order.unit_price) : (DEFAULT_ITEM_AVG_PRICE[order.item_name] ?? 50);
        amount = mulMoney(unitP, Number(order.quantity || 1));
      }
      await db.run(
        `INSERT INTO meal_entries (meal_date, customer_name, slot, amount, item_name, quantity, unit_price, is_cancelled)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0)
         ON CONFLICT(meal_date, customer_name, slot) DO UPDATE SET
           amount = excluded.amount, item_name = excluded.item_name, quantity = excluded.quantity,
           is_cancelled = 0, updated_at = CURRENT_TIMESTAMP`,
        [order.order_date, order.customer_name, order.slot, amount, itemLabel, order.quantity, amount]
      );
      billed = 1;
      if (req.app.locals.config.syncToSheetOnEdit) {
        await pushMealEntryToGsheet(db, req.app.locals.config.spreadsheetId, order.order_date, order.customer_name, order.slot, amount, itemLabel);
      }
    }

    await db.run('UPDATE meal_orders SET status = ?, total_amount = ?, billed = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?', [newStatus, amount, billed, orderId]);
    const cap = newStatus[0].toUpperCase() + newStatus.slice(1);
    await createNotification(db, order.customer_username, `Order #${orderId} ${cap}`, `Your ${itemLabel} order is now ${newStatus}.`, '/customer');
    await logAudit(db, req.currentUser.username, 'manager', 'order_status', 'meal_order', orderId, { status: newStatus, billed });

    const cust = await db.get('SELECT email FROM users WHERE username = ?', [order.customer_username]);
    if (cust?.email) {
      const suppress = req.app.locals.config.testing || !(await isAutoEmailEnabled(db));
      await sendOrderStatusEmail(db, { recipient: cust.email, customerName: order.customer_name, orderId, itemName: itemLabel, status: newStatus, suppressRealSend: suppress });
    }
    return res.json({ ok: true, message: `Order #${orderId} updated to ${cap}.` });
  } catch (err) {
    return next(err);
  }
});

// ---------------- PAYMENTS & BILLING ----------------

router.post('/api/manager/payments/save', requireRole('manager'), async (req, res, next) => {
  try {
    const customerName = String(req.body?.customer_name || '').trim();
    const amount = toFloat(req.body?.amount || 0);
    const paymentDate = String(req.body?.payment_date || todayIstIso()).trim();
    const method = String(req.body?.method || 'UPI').trim();
    const referenceNo = String(req.body?.reference_no || '').trim().slice(0, 80);
    const note = String(req.body?.note || '').trim().slice(0, 120);
    const isAdvance = String(req.body?.is_advance) === '1' || req.body?.is_advance === true ? 1 : 0;
    const idemKey = String(req.body?.idempotency_key || '').trim().slice(0, 80);

    if (!isValidIsoDate(paymentDate)) return res.status(400).json({ error: 'Please provide a valid payment date.' });
    if (!customerName || amount <= 0) return res.status(400).json({ error: 'Select a customer and enter a payment amount greater than ₹0.' });

    const db = req.app.locals.db;
    if (idemKey && (await db.get('SELECT 1 FROM payments WHERE idempotency_key = ?', [idemKey]))) {
      return res.json({ ok: true, message: 'Duplicate payment submission prevented.' });
    }
    if (referenceNo && (await db.get("SELECT 1 FROM payments WHERE reference_no = ? AND status != 'rejected'", [referenceNo]))) {
      return res.status(409).json({ error: `Payment reference '${referenceNo}' was already recorded.` });
    }

    const receiptNo = await generateUniqueReceiptNo(db, paymentDate);
    await db.run(
      `INSERT INTO payments (receipt_no, customer_name, amount, payment_date, method, reference_no, status, is_advance, note, verified_by, idempotency_key)
       VALUES (?, ?, ?, ?, ?, ?, 'verified', ?, ?, ?, ?)`,
      [receiptNo, customerName, amount, paymentDate, method, referenceNo, isAdvance, note, req.currentUser.username, idemKey]
    );
    await logAudit(db, req.currentUser.username, 'manager', 'payment_save', 'payment', receiptNo, { customer: customerName, amount, method });
    return res.status(201).json({ ok: true, message: `Recorded ${fmtInr(amount)} (${method}) payment from ${customerName} — ${receiptNo}.` });
  } catch (err) {
    return next(err);
  }
});

router.post('/api/manager/payments/:paymentId/verify', requireRole('manager'), async (req, res, next) => {
  try {
    const paymentId = Number(req.params.paymentId);
    const db = req.app.locals.db;
    const pay = await db.get('SELECT * FROM payments WHERE id = ?', [paymentId]);
    if (!pay) return res.status(404).json({ error: 'Payment record not found.' });
    if (pay.status === 'verified') return res.json({ ok: true, message: 'Payment is already verified.' });

    const receiptNo = pay.receipt_no || (await generateUniqueReceiptNo(db, pay.payment_date));
    await db.run("UPDATE payments SET status = 'verified', receipt_no = ?, verified_by = ? WHERE id = ?", [receiptNo, req.currentUser.username, paymentId]);
    const cust = await db.get('SELECT username, email FROM users WHERE full_name = ?', [pay.customer_name]);
    if (cust) {
      await createNotification(db, cust.username, `Payment Verified (${fmtInr(pay.amount)})`, `Receipt ${receiptNo} issued for your ${pay.method} payment.`, '/customer');
    }
    await logAudit(db, req.currentUser.username, 'manager', 'payment_verify', 'payment', receiptNo, { payment_id: paymentId, amount: pay.amount });
    if (cust?.email) {
      const suppress = req.app.locals.config.testing || !(await isAutoEmailEnabled(db));
      await sendPaymentConfirmationEmail(db, { recipient: cust.email, customerName: pay.customer_name, amount: pay.amount, receiptNo, paymentDate: pay.payment_date, suppressRealSend: suppress });
    }
    return res.json({ ok: true, message: `Verified payment ${receiptNo} (${fmtInr(pay.amount)}) from ${pay.customer_name}.` });
  } catch (err) {
    return next(err);
  }
});

router.post('/api/manager/payments/:paymentId/reject', requireRole('manager'), async (req, res, next) => {
  try {
    const paymentId = Number(req.params.paymentId);
    const reason = String(req.body?.reason || 'Reference could not be verified').trim().slice(0, 120);
    const db = req.app.locals.db;
    const pay = await db.get('SELECT * FROM payments WHERE id = ?', [paymentId]);
    if (!pay) return res.status(404).json({ error: 'Payment not found.' });
    await db.run("UPDATE payments SET status = 'rejected', note = ?, verified_by = ? WHERE id = ?", [`Rejected: ${reason}`, req.currentUser.username, paymentId]);
    const cust = await db.get('SELECT username FROM users WHERE full_name = ?', [pay.customer_name]);
    if (cust) await createNotification(db, cust.username, 'Payment Rejected', reason, '/customer');
    await logAudit(db, req.currentUser.username, 'manager', 'payment_reject', 'payment', paymentId, { reason });
    return res.json({ ok: true, message: `Rejected payment #${paymentId}.` });
  } catch (err) {
    return next(err);
  }
});

router.post('/api/manager/payments/:paymentId/reverse', requireRole('manager'), async (req, res, next) => {
  try {
    const paymentId = Number(req.params.paymentId);
    const reason = String(req.body?.reason || 'Reversed by manager').trim().slice(0, 120);
    const db = req.app.locals.db;
    const pay = await db.get('SELECT * FROM payments WHERE id = ?', [paymentId]);
    if (!pay) return res.status(404).json({ error: 'Payment not found.' });
    await db.run("UPDATE payments SET status = 'reversed', note = ?, verified_by = ? WHERE id = ?", [`Reversed: ${reason}`, req.currentUser.username, paymentId]);
    await logAudit(db, req.currentUser.username, 'manager', 'payment_reverse', 'payment', paymentId, { amount: pay.amount, reason });
    return res.json({ ok: true, message: `Reversed payment #${paymentId} (${fmtInr(pay.amount)}). Customer balance updated.` });
  } catch (err) {
    return next(err);
  }
});

router.post('/api/manager/bills/generate', requireRole('manager'), async (req, res, next) => {
  try {
    const billingMonth = String(req.body?.billing_month || currentIstYm()).trim();
    const generated = await generateMonthlyBills(req.app.locals.db, billingMonth);
    await logAudit(req.app.locals.db, req.currentUser.username, 'manager', 'bills_generate', 'monthly_bills', billingMonth, { count: generated.length });
    return res.json({ ok: true, message: `Generated/refreshed ${generated.length} monthly bills for ${formatMonthLabel(billingMonth)}.` });
  } catch (err) {
    return next(err);
  }
});

router.get('/api/manager/bills/preview', requireRole('manager'), async (req, res, next) => {
  try {
    const customerName = String(req.query.customer_name || '').trim();
    const billingMonth = String(req.query.billing_month || currentIstYm()).trim();
    const balances = await calculateCustomerBalances(req.app.locals.db, [customerName]);
    const bal = balances.by_name[customerName] || {};
    return res.json(renderBillEmailPreview(customerName, billingMonth, bal));
  } catch (err) {
    return next(err);
  }
});

router.post('/api/manager/bills/send', requireRole('manager'), async (req, res, next) => {
  try {
    const db = req.app.locals.db;
    const customerName = String(req.body?.customer_name || '').trim();
    const billingMonth = String(req.body?.billing_month || currentIstYm()).trim();
    const mode = String(req.body?.mode || 'bill').trim();
    const userRow = await db.get('SELECT email FROM users WHERE full_name = ?', [customerName]);
    if (!userRow || !isValidEmail(userRow.email)) {
      return res.status(400).json({ error: `${customerName} does not have a valid email address linked.` });
    }
    const bal = (await calculateCustomerBalances(db, [customerName])).by_name[customerName] || {};
    const suppress = req.app.locals.config.testing || !(await isAutoEmailEnabled(db));
    let out;
    if (mode === 'reminder') {
      const upiId = await getSetting(db, 'upi_id', '');
      const payee = await getSetting(db, 'upi_payee_name', 'Sonamonir Rannaghor');
      const upiLink = upiId && bal.due > 0 ? buildUpiDeepLink(upiId, payee, bal.due) : '';
      out = await sendDueReminderEmail(db, { recipient: userRow.email, customerName, dueAmount: bal.due || 0, upiLink, suppressRealSend: suppress });
    } else {
      const { subject, html } = renderBillEmailPreview(customerName, billingMonth, bal);
      const pdfBuf = await generateInvoicePdfBuffer(db, customerName, billingMonth === 'all' ? null : billingMonth);
      out = await sendTransactionalEmail(db, {
        recipient: userRow.email,
        subject,
        htmlBody: html,
        templateType: 'monthly_bill',
        idempotencyKey: `bill-${customerName}-${billingMonth}`,
        suppressRealSend: suppress,
        attachmentBuffer: pdfBuf,
        attachmentFilename: `sonamonir_bill_${billingMonth}.pdf`,
      });
    }
    return res.status(out.ok ? 200 : 400).json({ ok: out.ok, message: out.message, error: out.ok ? undefined : out.message });
  } catch (err) {
    return next(err);
  }
});

// ---------------- EXPORTS ----------------

router.get('/api/manager/customer/:customerName/statement.pdf', requireRole('manager'), async (req, res, next) => {
  try {
    const customerName = decodeURIComponent(req.params.customerName);
    const month = String(req.query.month || 'all').trim();
    const buf = await generateInvoicePdfBuffer(req.app.locals.db, customerName, month === 'all' ? null : month);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="statement_${customerName.replace(/\s+/g, '_')}.pdf"`);
    return res.send(buf);
  } catch (err) {
    return next(err);
  }
});

router.get('/api/manager/export/csv', requireRole('manager'), async (req, res, next) => {
  try {
    const buf = await exportKhataCsvBuffer(req.app.locals.db, req.query.start_date || null, req.query.end_date || null);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="sonamonir_meal_khata.csv"');
    return res.send(buf);
  } catch (err) {
    return next(err);
  }
});

router.get('/api/manager/export/xlsx', requireRole('manager'), async (req, res, next) => {
  try {
    const buf = await exportKhataXlsxBuffer(req.app.locals.db, req.query.start_date || null, req.query.end_date || null);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="sonamonir_meal_khata.xlsx"');
    return res.send(buf);
  } catch (err) {
    return next(err);
  }
});

// ---------------- SYNC, BACKUPS & SETTINGS ----------------

router.post('/api/manager/sync', requireRole('manager'), async (req, res, next) => {
  try {
    if (req.app.locals.config.isProd) return res.status(403).json({ error: 'Sheet synchronization must be separately configured and tested before production use.' });
    const result = await fetchAndSyncFromGsheets(req.app.locals.db, req.app.locals.config.spreadsheetId);
    return res.json({
      ok: true,
      message: `Synced ${result.entry_count} meal entries across ${result.active_days} active days from "${result.sheet_title}".`,
      result,
    });
  } catch (err) {
    await logSheetSync(req.app.locals.db, 'pull', 'failed', 'Pull sync failed', err.message).catch(() => {});
    return res.status(502).json({ error: `Could not sync from Google Sheet: ${err.message}` });
  }
});

router.post('/api/manager/sync/retry', requireRole('manager'), async (req, res, next) => {
  try {
    if (req.app.locals.config.isProd) return res.status(403).json({ error: 'Sheet synchronization must be separately configured and tested before production use.' });
    const result = await processRetryQueue(req.app.locals.db, req.app.locals.config.spreadsheetId);
    return res.json({ ok: true, message: `Processed ${result.processed} queued updates (${result.succeeded} succeeded, ${result.failed} failed).`, result });
  } catch (err) {
    return next(err);
  }
});

router.get('/api/manager/sync/reconcile', requireRole('manager'), async (req, res, next) => {
  try {
    if (req.app.locals.config.isProd) return res.status(403).json({ error: 'Sheet synchronization must be separately configured and tested before production use.' });
    const report = await generateReconciliationReport(req.app.locals.db, req.app.locals.config.spreadsheetId);
    return res.json({ ok: true, report });
  } catch (err) {
    return res.status(502).json({ ok: false, error: err.message });
  }
});

router.post('/api/manager/backups/create', requireRole('manager'), async (req, res, next) => {
  try {
    const db = req.app.locals.db;
    if (db.dialect !== 'sqlite') return res.status(400).json({ error: 'File backups apply only to SQLite databases.' });
    const created = backupSqliteDb(db.target, BACKUPS_DIR, 'manual');
    if (!created) return res.status(500).json({ error: 'Could not create backup.' });
    await logAudit(db, req.currentUser.username, 'manager', 'backup_create', 'database', created.filename);
    return res.json({ ok: true, message: `Created database backup: ${created.filename}` });
  } catch (err) {
    return next(err);
  }
});

router.post('/api/manager/backups/restore', requireRole('manager'), async (req, res, next) => {
  try {
    const db = req.app.locals.db;
    const filename = path.basename(String(req.body?.filename || '').trim());
    if (!filename.endsWith('.db')) return res.status(400).json({ error: 'Invalid backup filename.' });
    const backupFile = path.join(BACKUPS_DIR, filename);
    restoreSqliteBackup(backupFile, db.target);
    await logAudit(db, req.currentUser.username, 'manager', 'backup_restore', 'database', filename);
    return res.json({ ok: true, message: `Restored database from ${filename}. Please restart the server if needed.` });
  } catch (err) {
    return next(err);
  }
});

router.get('/api/manager/backups/download/:filename', requireRole('manager'), (req, res) => {
  const safeName = path.basename(String(req.params.filename || ''));
  const backupFile = path.join(BACKUPS_DIR, safeName);
  if (!safeName.endsWith('.db') || !fs.existsSync(backupFile)) {
    return res.status(404).json({ error: 'Backup not found.' });
  }
  return res.download(backupFile, safeName);
});

router.post('/api/manager/settings/upi', requireRole('manager'), async (req, res, next) => {
  try {
    const upiId = String(req.body?.upi_id || '').trim();
    const payeeName = String(req.body?.upi_payee_name || 'Sonamonir Rannaghor').trim().slice(0, 60);
    await setSetting(req.app.locals.db, 'upi_id', upiId);
    await setSetting(req.app.locals.db, 'upi_payee_name', payeeName);
    await logAudit(req.app.locals.db, req.currentUser.username, 'manager', 'upi_settings', 'sync_metadata', 'upi_id', { upi_id: upiId });
    return res.json({ ok: true, message: `Saved UPI configuration (${upiId || 'cleared'}).` });
  } catch (err) {
    return next(err);
  }
});

router.post('/api/manager/settings/cutoff', requireRole('manager'), async (req, res, next) => {
  try {
    const cutoff = String(req.body?.order_cutoff_time || '22:00').trim();
    await setSetting(req.app.locals.db, 'order_cutoff_time', cutoff);
    return res.json({ ok: true, message: `Order cutoff time set to ${cutoff}.` });
  } catch (err) {
    return next(err);
  }
});

router.post('/api/manager/settings/auto-email', requireRole('manager'), async (req, res, next) => {
  try {
    const enabled = String(req.body?.auto_email_enabled) === '1' || req.body?.auto_email_enabled === true ? '1' : '0';
    await setSetting(req.app.locals.db, 'auto_email_enabled', enabled);
    return res.json({ ok: true, message: enabled === '1' ? 'Automatic transactional emails ENABLED.' : 'Automatic emails paused (queue only).' });
  } catch (err) {
    return next(err);
  }
});

router.post('/api/manager/settings/gemini', requireRole('manager'), async (req, res, next) => {
  try {
    const db = req.app.locals.db;
    const action = String(req.body?.action || 'save').trim().toLowerCase();
    if (action === 'test') {
      const out = await testGeminiConnection(await getGeminiApiKey(db));
      return res.status(out.ok ? 200 : 400).json({ ok: out.ok, message: `Gemini test: ${out.message}`, error: out.ok ? undefined : out.message });
    }
    if (action === 'clear') {
      await db.run("DELETE FROM sync_metadata WHERE key = 'gemini_api_key'");
      return res.json({ ok: true, message: 'Saved Gemini API key cleared. Using Smart Mode.' });
    }
    const apiKey = String(req.body?.gemini_api_key || '').trim();
    if (!apiKey) return res.status(400).json({ error: 'Please paste a valid Gemini API key.' });
    await setSetting(db, 'gemini_api_key', apiKey);
    return res.json({ ok: true, message: 'Gemini API key saved!' });
  } catch (err) {
    return next(err);
  }
});

router.post('/api/manager/settings/gmail', requireRole('manager'), async (req, res, next) => {
  try {
    const db = req.app.locals.db;
    const action = String(req.body?.action || 'save').trim().toLowerCase();
    if (action === 'clear') {
      await db.run("DELETE FROM sync_metadata WHERE key IN ('gmail_sender_email', 'gmail_app_password')");
      return res.json({ ok: true, message: 'Saved Gmail SMTP credentials cleared.' });
    }
    if (action === 'test') {
      const { sender, appPass } = await getGmailSmtpConfig(db);
      if (!sender || !appPass) return res.status(400).json({ error: 'Please save Sender Gmail & App Password first.' });
      const to = normalizeEmail(req.body?.test_recipient) || sender;
      await sendGmailOtpEmail(sender, appPass, to, '123456', req.currentUser.full_name, 'manager');
      return res.json({ ok: true, message: `Test OTP email sent to ${to} via ${sender}!` });
    }
    const sender = normalizeEmail(req.body?.gmail_sender_email);
    const appPass = String(req.body?.gmail_app_password || '').replace(/\s+/g, '');
    if (!isValidEmail(sender) || !appPass) return res.status(400).json({ error: 'Provide both a valid Sender Gmail and a 16-char Google App Password.' });
    await setSetting(db, 'gmail_sender_email', sender);
    await setSetting(db, 'gmail_app_password', appPass);
    return res.json({ ok: true, message: `Gmail OTP SMTP saved for ${sender}!` });
  } catch (err) {
    return next(err);
  }
});

router.post('/api/manager/users/email', requireRole('manager'), async (req, res, next) => {
  try {
    const db = req.app.locals.db;
    const username = String(req.body?.username || '').trim();
    const email = normalizeEmail(req.body?.email);
    if (!username) return res.status(400).json({ error: 'Invalid account selected.' });
    if (email && !isValidEmail(email)) return res.status(400).json({ error: 'Enter a valid Gmail address (or leave blank to unlink).' });

    const target = await db.get('SELECT id, full_name FROM users WHERE username = ?', [username]);
    if (!target) return res.status(404).json({ error: 'User account not found.' });
    if (email) {
      const conflict = await db.get('SELECT username FROM users WHERE lower(email) = lower(?) AND username != ?', [email, username]);
      if (conflict) return res.status(409).json({ error: `Gmail '${email}' is already assigned to ${conflict.username}.` });
    }
    await db.run('UPDATE users SET email = ? WHERE username = ?', [email, username]);
    return res.json({
      ok: true,
      message: email ? `Linked ${email} to ${target.full_name} (${username}).` : `Removed linked Gmail from ${target.full_name} (${username}).`,
    });
  } catch (err) {
    return next(err);
  }
});

router.post('/api/manager/assistant', requireRole('manager'), async (req, res, next) => {
  try {
    const message = String(req.body?.message || '').trim().slice(0, 500);
    const history = Array.isArray(req.body?.history) ? req.body.history : [];
    const confirmed = Boolean(req.body?.confirmed);
    if (!message) return res.status(400).json({ error: 'Message cannot be empty.' });

    const db = req.app.locals.db;
    const syncMeta = await getSyncMeta(db, req.app.locals.config.spreadsheetId);
    const customers = await getKhataCustomers(db, syncMeta);
    const menuItems = (await db.all('SELECT name FROM menu_items ORDER BY id')).map((r) => r.name);

    const out = await handleManagerAssistantMessage(db, message, customers, menuItems, {
      history,
      confirmed,
      onMealLogged: req.app.locals.config.syncToSheetOnEdit
        ? (entry) => pushMealEntryToGsheet(db, req.app.locals.config.spreadsheetId, entry.meal_date, entry.customer_name, entry.slot, entry.amount, entry.item_name)
        : null,
    });
    return res.json(out);
  } catch (err) {
    return next(err);
  }
});

export default router;
