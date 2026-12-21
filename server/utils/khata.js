import { SHEET_URL_TEMPLATE, SLOTS } from '../config.js';
import { addMoney, formatDisplayDate, formatMonthLabel, toFloat } from '../utils/helpers.js';

export async function getSyncMeta(db, defaultSpreadsheetId) {
  const rows = await db.all('SELECT key, value FROM sync_metadata');
  const meta = {};
  for (const r of rows) meta[r.key] = r.value;
  const spreadsheetId = meta.spreadsheet_id || defaultSpreadsheetId;
  meta.spreadsheet_id = spreadsheetId;
  meta.sheet_url = SHEET_URL_TEMPLATE.replace('{spreadsheet_id}', spreadsheetId);
  return meta;
}

export async function getKhataCustomers(db, meta) {
  let customers = [];
  if (meta?.customers_json) {
    try {
      const parsed = JSON.parse(meta.customers_json);
      if (Array.isArray(parsed)) customers = [...parsed];
    } catch {
      customers = [];
    }
  }
  const queries = [
    'SELECT DISTINCT customer_name AS name FROM meal_entries ORDER BY customer_name',
    "SELECT full_name AS name FROM users WHERE role = 'customer' AND username != 'customer' ORDER BY id",
  ];
  for (const q of queries) {
    for (const r of await db.all(q)) {
      if (r.name && !customers.includes(r.name)) customers.push(r.name);
    }
  }
  return customers;
}

export async function getAvailableMonths(db, customerName = null) {
  let rows;
  if (customerName) {
    rows = await db.all(
      `SELECT DISTINCT substr(meal_date, 1, 7) AS ym FROM meal_entries
       WHERE customer_name = ? AND COALESCE(is_cancelled, 0) = 0 ORDER BY ym DESC`,
      [customerName]
    );
  } else {
    rows = await db.all(
      `SELECT DISTINCT substr(meal_date, 1, 7) AS ym FROM meal_entries
       WHERE COALESCE(is_cancelled, 0) = 0 ORDER BY ym DESC`
    );
  }
  return rows.filter((r) => r.ym).map((r) => ({ value: r.ym, label: formatMonthLabel(r.ym) }));
}

export async function getKhataViewData(db, {
  monthFilter = 'all',
  customers = [],
  customerOnly = null,
  startDate = null,
  endDate = null,
  searchQuery = '',
}) {
  let query = `
    SELECT id, meal_date, customer_name, slot, amount, item_name, quantity, is_cancelled
    FROM meal_entries
    WHERE COALESCE(is_cancelled, 0) = 0
  `;
  const params = [];
  if (monthFilter && monthFilter !== 'all') {
    query += ' AND substr(meal_date, 1, 7) = ?';
    params.push(monthFilter);
  }
  if (startDate) {
    query += ' AND meal_date >= ?';
    params.push(startDate);
  }
  if (endDate) {
    query += ' AND meal_date <= ?';
    params.push(endDate);
  }
  if (customerOnly) {
    query += ' AND customer_name = ?';
    params.push(customerOnly);
  }
  if (searchQuery && searchQuery.trim()) {
    const like = `%${searchQuery.trim()}%`;
    query += ' AND (item_name LIKE ? OR customer_name LIKE ? OR meal_date LIKE ?)';
    params.push(like, like, like);
  }
  query += ' ORDER BY meal_date DESC, customer_name ASC';

  const rows = await db.all(query, params);
  const daysMap = new Map();
  const customerTotals = Object.fromEntries(customers.map((c) => [c, 0]));
  const slotTotals = Object.fromEntries(SLOTS.map((s) => [s, 0]));
  let grandTotal = 0;

  const emptyCustomer = () => ({
    slots: Object.fromEntries(SLOTS.map((s) => [s, { id: null, amount: 0, item_name: '', quantity: 1 }])),
    total: 0,
  });

  for (const row of rows) {
    const mDate = row.meal_date;
    const cname = row.customer_name;
    const slot = row.slot;
    const amt = toFloat(row.amount);

    if (!daysMap.has(mDate)) {
      daysMap.set(mDate, {
        meal_date: mDate,
        display_date: formatDisplayDate(mDate),
        customers: Object.fromEntries(customers.map((c) => [c, emptyCustomer()])),
        day_total: 0,
      });
    }
    const dayEntry = daysMap.get(mDate);
    if (!dayEntry.customers[cname]) dayEntry.customers[cname] = emptyCustomer();
    if (!(cname in customerTotals)) customerTotals[cname] = 0;

    dayEntry.customers[cname].slots[slot] = {
      id: row.id,
      amount: amt,
      item_name: row.item_name || '',
      quantity: Number(row.quantity || 1),
    };
    dayEntry.customers[cname].total = addMoney(dayEntry.customers[cname].total, amt);
    dayEntry.day_total = addMoney(dayEntry.day_total, amt);
    customerTotals[cname] = addMoney(customerTotals[cname], amt);
    slotTotals[slot] = addMoney(slotTotals[slot], amt);
    grandTotal = addMoney(grandTotal, amt);
  }

  return {
    days: Array.from(daysMap.values()),
    customer_totals: customerTotals,
    slot_totals: slotTotals,
    grand_total: grandTotal,
  };
}
