import fs from 'node:fs';
import path from 'node:path';
import ExcelJS from 'exceljs';
import PDFDocument from 'pdfkit';
import QRCode from 'qrcode';
import { FONTS_DIR } from '../config.js';
import {
  D,
  addMoney,
  fmtInr,
  formatDisplayDate,
  formatMonthLabel,
  nowIstStr,
  subMoney,
  toFloat,
  toPaise,
  todayIstIso,
} from '../utils/helpers.js';

export async function getAllCustomerNames(db, sheetCustomers = []) {
  const names = [];
  const pushUnique = (val) => {
    const n = String(val || '').trim();
    if (n && !names.includes(n)) names.push(n);
  };
  for (const c of sheetCustomers) pushUnique(c);

  const queries = [
    "SELECT full_name AS name FROM users WHERE role = 'customer' AND username != 'customer' ORDER BY id",
    'SELECT DISTINCT customer_name AS name FROM meal_entries ORDER BY customer_name',
    'SELECT DISTINCT customer_name AS name FROM payments ORDER BY customer_name',
  ];
  for (const q of queries) {
    const rows = await db.all(q);
    for (const r of rows) pushUnique(r.name);
  }
  return names;
}

/**
 * Strict individual balance isolation per customer:
 *   Balance = Opening Due + Total Meal Charges - Opening Advance - Verified Payments
 *   Due     = max(Balance, 0)
 *   Advance = max(-Balance, 0)
 * Never nets one customer's advance against another customer's due.
 */
export async function calculateCustomerBalances(db, customerNames = null, upToDate = null) {
  const names = customerNames !== null ? customerNames : await getAllCustomerNames(db);

  const userRows = await db.all(
    `SELECT id, username, full_name, email, phone, notes, opening_due, opening_advance, is_active
     FROM users WHERE role = 'customer'`
  );
  const userByName = new Map(userRows.map((r) => [r.full_name, r]));

  let mealQ = `
    SELECT customer_name, COALESCE(SUM(amount), 0) AS total, COUNT(*) AS meal_count
    FROM meal_entries
    WHERE COALESCE(is_cancelled, 0) = 0
  `;
  const mealParams = [];
  if (upToDate) {
    mealQ += ' AND meal_date <= ?';
    mealParams.push(upToDate);
  }
  mealQ += ' GROUP BY customer_name';
  const mealMap = new Map();
  for (const r of await db.all(mealQ, mealParams)) {
    mealMap.set(r.customer_name, { total: toFloat(r.total), mealCount: Number(r.meal_count || 0) });
  }

  let payQ = `
    SELECT customer_name, COALESCE(SUM(amount), 0) AS total, MAX(payment_date) AS last_pay
    FROM payments
    WHERE status = 'verified'
  `;
  const payParams = [];
  if (upToDate) {
    payQ += ' AND payment_date <= ?';
    payParams.push(upToDate);
  }
  payQ += ' GROUP BY customer_name';
  const payMap = new Map();
  for (const r of await db.all(payQ, payParams)) {
    payMap.set(r.customer_name, { total: toFloat(r.total), lastPay: r.last_pay || '' });
  }

  const customers = [];
  const byName = {};
  let totalDuePaise = 0;
  let totalAdvPaise = 0;
  let totalBilledPaise = 0;
  let totalPaidPaise = 0;

  for (const cname of names) {
    const u = userByName.get(cname) || {};
    const openingDue = toFloat(u.opening_due || 0);
    const openingAdv = toFloat(u.opening_advance || 0);
    const meals = mealMap.get(cname) || { total: 0, mealCount: 0 };
    const pays = payMap.get(cname) || { total: 0, lastPay: '' };

    const balPaise = toPaise(openingDue) + toPaise(meals.total) - toPaise(openingAdv) - toPaise(pays.total);
    const duePaise = balPaise > 0 ? balPaise : 0;
    const advPaise = balPaise < 0 ? -balPaise : 0;

    totalDuePaise += duePaise;
    totalAdvPaise += advPaise;
    totalBilledPaise += toPaise(meals.total);
    totalPaidPaise += toPaise(pays.total);

    const entry = {
      name: cname,
      username: u.username || '',
      email: u.email || '',
      phone: u.phone || '',
      notes: u.notes || '',
      is_active: u.is_active !== undefined && u.is_active !== null ? Number(u.is_active) : 1,
      opening_due: openingDue,
      opening_advance: openingAdv,
      meal_charges: meals.total,
      meal_count: meals.mealCount,
      verified_paid: pays.total,
      last_payment_date: pays.lastPay,
      last_payment_display: pays.lastPay ? formatDisplayDate(pays.lastPay) : '—',
      balance: balPaise / 100,
      due: duePaise / 100,
      advance: advPaise / 100,
    };
    customers.push(entry);
    byName[cname] = entry;
  }

  return {
    customers,
    by_name: byName,
    total_due: totalDuePaise / 100,
    total_advance: totalAdvPaise / 100,
    total_billed: totalBilledPaise / 100,
    total_verified_paid: totalPaidPaise / 100,
  };
}

export async function generateUniqueReceiptNo(db, paymentDate) {
  const ym = String(paymentDate || todayIstIso()).slice(0, 7).replace('-', '');
  const row = await db.get('SELECT COUNT(*) AS cnt FROM payments WHERE receipt_no LIKE ?', [`RCP-${ym}-%`]);
  let seq = Number(row?.cnt || 0) + 1;
  let candidate = `RCP-${ym}-${String(seq).padStart(4, '0')}`;
  while (await db.get('SELECT 1 FROM payments WHERE receipt_no = ?', [candidate])) {
    seq += 1;
    candidate = `RCP-${ym}-${String(seq).padStart(4, '0')}`;
  }
  return candidate;
}

export async function generateMonthlyBills(db, billingMonth) {
  const names = await getAllCustomerNames(db);
  const ymCode = billingMonth.replace('-', '');
  const generated = [];

  for (let i = 0; i < names.length; i += 1) {
    const cname = names[i];
    const u = await db.get('SELECT opening_due, opening_advance FROM users WHERE full_name = ?', [cname]);
    const baseDue = toFloat(u?.opening_due || 0);
    const baseAdv = toFloat(u?.opening_advance || 0);

    const priorMeals = (await db.get(
      `SELECT COALESCE(SUM(amount), 0) AS t FROM meal_entries
       WHERE customer_name = ? AND COALESCE(is_cancelled, 0) = 0 AND substr(meal_date, 1, 7) < ?`,
      [cname, billingMonth]
    ))?.t || 0;
    const priorPaid = (await db.get(
      `SELECT COALESCE(SUM(amount), 0) AS t FROM payments
       WHERE customer_name = ? AND status = 'verified' AND substr(payment_date, 1, 7) < ?`,
      [cname, billingMonth]
    ))?.t || 0;

    const openingBalance = subMoney(addMoney(baseDue, priorMeals), addMoney(baseAdv, priorPaid));

    const monthMeals = toFloat((await db.get(
      `SELECT COALESCE(SUM(amount), 0) AS t FROM meal_entries
       WHERE customer_name = ? AND COALESCE(is_cancelled, 0) = 0 AND substr(meal_date, 1, 7) = ?`,
      [cname, billingMonth]
    ))?.t || 0);
    const monthPaid = toFloat((await db.get(
      `SELECT COALESCE(SUM(amount), 0) AS t FROM payments
       WHERE customer_name = ? AND status = 'verified' AND substr(payment_date, 1, 7) = ?`,
      [cname, billingMonth]
    ))?.t || 0);

    const closingBalance = subMoney(addMoney(openingBalance, monthMeals), monthPaid);
    const invoiceNo = `INV-${ymCode}-${String(i + 1).padStart(4, '0')}`;

    await db.run(
      `INSERT INTO monthly_bills
       (invoice_no, customer_name, billing_month, opening_balance, meal_charges, payments_applied, closing_balance, generated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(customer_name, billing_month) DO UPDATE SET
         opening_balance = excluded.opening_balance,
         meal_charges = excluded.meal_charges,
         payments_applied = excluded.payments_applied,
         closing_balance = excluded.closing_balance,
         generated_at = excluded.generated_at`,
      [invoiceNo, cname, billingMonth, openingBalance, monthMeals, monthPaid, closingBalance, nowIstStr()]
    );

    generated.push({
      invoice_no: invoiceNo,
      customer_name: cname,
      billing_month: billingMonth,
      opening_balance: openingBalance,
      meal_charges: monthMeals,
      payments_applied: monthPaid,
      closing_balance: closingBalance,
    });
  }

  return generated;
}

export function buildUpiDeepLink(upiId, payeeName, amount, note = 'Sonamonir Rannaghor Meal Bill') {
  if (!upiId) return '';
  const amtStr = D(amount).toFixed(2);
  return `upi://pay?pa=${encodeURIComponent(upiId)}&pn=${encodeURIComponent(payeeName)}&am=${amtStr}&cu=INR&tn=${encodeURIComponent(note)}`;
}

export async function generateUpiQrDataUri(upiId, payeeName, amount, note = 'Sonamonir Rannaghor Meal Bill') {
  const link = buildUpiDeepLink(upiId, payeeName, amount, note);
  if (!link) return '';
  const svg = await QRCode.toString(link, { type: 'svg', errorCorrectionLevel: 'M', margin: 1, width: 160 });
  return `data:image/svg+xml;base64,${Buffer.from(svg, 'utf-8').toString('base64')}`;
}

function hasBengaliChars(text) {
  return /[\u0980-\u09FF]/.test(String(text || ''));
}

function registerPdfFonts(doc) {
  const notoPath = path.join(FONTS_DIR, 'NotoSans.ttf');
  const bengPath = path.join(FONTS_DIR, 'NotoSansBengali.ttf');
  const hasNoto = fs.existsSync(notoPath);
  const hasBeng = fs.existsSync(bengPath);
  if (hasNoto) doc.registerFont('NotoSans', notoPath);
  if (hasBeng) doc.registerFont('NotoBengali', bengPath);
  return { hasNoto, hasBeng };
}

function drawSmartText(doc, text, x, y, opts, fonts) {
  const s = String(text || '');
  const fontName = hasBengaliChars(s) && fonts.hasBeng
    ? 'NotoBengali'
    : (fonts.hasNoto ? 'NotoSans' : 'Helvetica');
  doc.font(fontName).text(s, x, y, opts);
}

function collectPdfBuffer(buildFn) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ margin: 36, size: 'A4' });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    Promise.resolve(buildFn(doc)).then(() => doc.end()).catch(reject);
  });
}

function simpleHash(str) {
  let h = 0;
  for (let i = 0; i < str.length; i += 1) {
    h = (Math.imul(31, h) + str.charCodeAt(i)) | 0;
  }
  return Math.abs(h);
}

export async function generateInvoicePdfBuffer(db, customerName, billingMonth = null) {
  const balances = await calculateCustomerBalances(db, [customerName]);
  const bal = balances.by_name[customerName] || {};
  const monthLabel = billingMonth && billingMonth !== 'all' ? formatMonthLabel(billingMonth) : 'All Recorded Months';
  const invNo = billingMonth && billingMonth !== 'all'
    ? `INV-${billingMonth.replace('-', '')}-${(simpleHash(customerName) % 9000) + 1000}`
    : `STMT-${todayIstIso().replace(/-/g, '')}-${(simpleHash(customerName) % 900) + 100}`;

  let q = `
    SELECT meal_date, slot, item_name, quantity, amount
    FROM meal_entries
    WHERE customer_name = ? AND COALESCE(is_cancelled, 0) = 0
  `;
  const params = [customerName];
  if (billingMonth && billingMonth !== 'all') {
    q += ' AND substr(meal_date, 1, 7) = ?';
    params.push(billingMonth);
  }
  q += ' ORDER BY meal_date DESC, slot ASC';
  const rows = await db.all(q, params);

  return collectPdfBuffer((doc) => {
    const fonts = registerPdfFonts(doc);
    let y = 38;
    doc.fontSize(17).fillColor('#012D1D');
    drawSmartText(doc, 'Sonamonir Rannaghor — Invoice / Statement', 36, y, { width: 523 }, fonts);
    y += 24;
    if (fonts.hasBeng) {
      doc.fontSize(11).fillColor('#A13F23');
      drawSmartText(doc, 'সোনামণির রান্নাঘর · Home-Style Bengali Kitchen', 36, y, { width: 523 }, fonts);
      y += 18;
    }

    doc.fontSize(10).fillColor('#1C1C18');
    drawSmartText(doc, `Statement: ${invNo}   |   Period: ${monthLabel}`, 36, y, { width: 523 }, fonts);
    y += 15;
    drawSmartText(doc, `Customer: ${customerName}   |   Generated: ${nowIstStr()}`, 36, y, { width: 523 }, fonts);
    y += 22;

    // Summary boxes
    const kpis = [
      ['Total Meals', fmtInr(bal.meal_charges || 0)],
      ['Total Paid', fmtInr(bal.verified_paid || 0)],
      ['Current Due', fmtInr(bal.due || 0)],
      ['Advance Credit', fmtInr(bal.advance || 0)],
    ];
    kpis.forEach(([label, val], idx) => {
      const x = 36 + idx * 131;
      doc.rect(x, y, 128, 38).stroke('#C6BEB0');
      doc.fontSize(8.5).fillColor('#555D57');
      drawSmartText(doc, label, x + 6, y + 6, { width: 116 }, fonts);
      doc.fontSize(11).fillColor('#012D1D');
      drawSmartText(doc, val, x + 6, y + 19, { width: 116 }, fonts);
    });
    y += 50;

    // Table header
    const cols = [
      { label: 'Date', x: 36, w: 85 },
      { label: 'Slot', x: 121, w: 68 },
      { label: 'Food Item', x: 189, w: 230 },
      { label: 'Qty', x: 419, w: 45 },
      { label: 'Amount', x: 464, w: 95, align: 'right' },
    ];
    doc.rect(36, y, 523, 22).fill('#F6F1E7').stroke('#C6BEB0');
    doc.fontSize(9.5).fillColor('#1C1C18');
    for (const c of cols) {
      drawSmartText(doc, c.label, c.x + 5, y + 6, { width: c.w - 10, align: c.align || 'left' }, fonts);
    }
    y += 22;

    let totalPaise = 0;
    for (const r of rows) {
      if (y > 760) {
        doc.addPage();
        y = 38;
      }
      totalPaise += toPaise(r.amount);
      doc.rect(36, y, 523, 20).stroke('#DDD7CB');
      doc.fontSize(9).fillColor('#1C1C18');
      drawSmartText(doc, formatDisplayDate(r.meal_date), 41, y + 5, { width: 75 }, fonts);
      const slotCap = String(r.slot || '').charAt(0).toUpperCase() + String(r.slot || '').slice(1);
      drawSmartText(doc, slotCap, 126, y + 5, { width: 58 }, fonts);
      drawSmartText(doc, String(r.item_name || 'Meal').slice(0, 42), 194, y + 5, { width: 220 }, fonts);
      drawSmartText(doc, String(r.quantity || 1), 424, y + 5, { width: 35 }, fonts);
      drawSmartText(doc, fmtInr(r.amount), 469, y + 5, { width: 85, align: 'right' }, fonts);
      y += 20;
    }

    doc.rect(36, y, 523, 23).fill('#E7F1EC').stroke('#012D1D');
    doc.fontSize(10).fillColor('#012D1D');
    drawSmartText(doc, 'Selected Period Meal Total', 42, y + 6, { width: 410 }, fonts);
    drawSmartText(doc, fmtInr(totalPaise / 100), 469, y + 6, { width: 85, align: 'right' }, fonts);
  });
}

export async function generatePaymentReceiptPdfBuffer(paymentRow) {
  return collectPdfBuffer((doc) => {
    const fonts = registerPdfFonts(doc);
    let y = 44;
    doc.fontSize(18).fillColor('#012D1D');
    drawSmartText(doc, 'Sonamonir Rannaghor — Payment Receipt', 36, y, { width: 523 }, fonts);
    y += 32;

    const statusCap = String(paymentRow.status || 'verified');
    const fields = [
      ['Receipt Number', paymentRow.receipt_no || `RCP-${paymentRow.id}`],
      ['Customer Name', paymentRow.customer_name],
      ['Payment Date', formatDisplayDate(paymentRow.payment_date)],
      ['Amount Paid', fmtInr(paymentRow.amount)],
      ['Payment Method', paymentRow.method || 'UPI'],
      ['Reference No', paymentRow.reference_no || '—'],
      ['Status', statusCap.charAt(0).toUpperCase() + statusCap.slice(1)],
      ['Note', paymentRow.note || '—'],
    ];

    for (const [label, val] of fields) {
      doc.rect(36, y, 165, 26).fill('#F6F1E7').stroke('#C6BEB0');
      doc.rect(201, y, 358, 26).stroke('#C6BEB0');
      doc.fontSize(10).fillColor('#555D57');
      drawSmartText(doc, label, 44, y + 8, { width: 150 }, fonts);
      doc.fontSize(10.5).fillColor('#1C1C18');
      drawSmartText(doc, val, 210, y + 8, { width: 340 }, fonts);
      y += 26;
    }
  });
}

function escapeCsvCell(val) {
  const s = String(val ?? '');
  if (/[",\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

export async function exportKhataCsvBuffer(db, startDate = null, endDate = null) {
  let q = `
    SELECT meal_date, customer_name, slot, item_name, quantity, amount
    FROM meal_entries
    WHERE COALESCE(is_cancelled, 0) = 0
  `;
  const params = [];
  if (startDate) {
    q += ' AND meal_date >= ?';
    params.push(startDate);
  }
  if (endDate) {
    q += ' AND meal_date <= ?';
    params.push(endDate);
  }
  q += ' ORDER BY meal_date DESC, customer_name ASC';
  const rows = await db.all(q, params);

  const lines = ['Date,Customer,Slot,Item,Quantity,Amount (INR)'];
  for (const r of rows) {
    const slotCap = String(r.slot || '').charAt(0).toUpperCase() + String(r.slot || '').slice(1);
    lines.push([
      formatDisplayDate(r.meal_date),
      r.customer_name,
      slotCap,
      r.item_name || '',
      r.quantity || 1,
      D(r.amount).toFixed(2),
    ].map(escapeCsvCell).join(','));
  }
  return Buffer.from('\ufeff' + lines.join('\r\n'), 'utf-8');
}

export async function exportKhataXlsxBuffer(db, startDate = null, endDate = null) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Daily Meal Khata');
  ws.addRow(['Date', 'Customer', 'Slot', 'Item', 'Quantity', 'Amount (INR)']);

  let q = `
    SELECT meal_date, customer_name, slot, item_name, quantity, amount
    FROM meal_entries
    WHERE COALESCE(is_cancelled, 0) = 0
  `;
  const params = [];
  if (startDate) {
    q += ' AND meal_date >= ?';
    params.push(startDate);
  }
  if (endDate) {
    q += ' AND meal_date <= ?';
    params.push(endDate);
  }
  q += ' ORDER BY meal_date DESC, customer_name ASC';
  for (const r of await db.all(q, params)) {
    const slotCap = String(r.slot || '').charAt(0).toUpperCase() + String(r.slot || '').slice(1);
    ws.addRow([
      formatDisplayDate(r.meal_date),
      r.customer_name,
      slotCap,
      r.item_name || '',
      Number(r.quantity || 1),
      toFloat(r.amount),
    ]);
  }

  const ws2 = wb.addWorksheet('Customer Balances');
  ws2.addRow(['Customer', 'Meals', 'Opening Due', 'Meal Charges', 'Opening Adv', 'Verified Paid', 'Due', 'Advance']);
  const balances = await calculateCustomerBalances(db);
  for (const c of balances.customers) {
    ws2.addRow([
      c.name,
      c.meal_count,
      c.opening_due,
      c.meal_charges,
      c.opening_advance,
      c.verified_paid,
      c.due,
      c.advance,
    ]);
  }

  const arr = await wb.xlsx.writeBuffer();
  return Buffer.from(arr);
}
