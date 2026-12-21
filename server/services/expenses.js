import { fromPaise, toPaise } from '../utils/helpers.js';

export const EXPENSE_CATEGORIES = [
  'Vegetables',
  'Grocery',
  'Cooking gas',
  'Electricity',
  'Water',
  'Transportation',
  'Packaging',
  'Maintenance',
  'Other expenses',
];

export async function getActivePartnershipRule(db) {
  const row = await db.get('SELECT * FROM partnership_rules ORDER BY effective_from DESC, id DESC LIMIT 1');
  if (!row) {
    return {
      id: 0,
      partner1_name: 'Angshuman',
      partner1_pct: 15.0,
      partner2_name: 'Business Partner',
      partner2_pct: 85.0,
      gas_split_p1_pct: 50.0,
      veg_payer: 'partner1',
      grocery_payer: 'partner2',
      effective_from: '2026-10-01',
    };
  }
  return row;
}

export async function calculateExpenseAndProfitMetrics(db, startDate = null, endDate = null) {
  let mealQ = `
    SELECT COALESCE(SUM(amount), 0) AS rev, COUNT(*) AS meal_count
    FROM meal_entries
    WHERE COALESCE(is_cancelled, 0) = 0
  `;
  const mealParams = [];
  if (startDate) {
    mealQ += ' AND meal_date >= ?';
    mealParams.push(startDate);
  }
  if (endDate) {
    mealQ += ' AND meal_date <= ?';
    mealParams.push(endDate);
  }
  const mRow = await db.get(mealQ, mealParams);
  const grossPaise = toPaise(mRow?.rev || 0);
  const mealCount = Number(mRow?.meal_count || 0);

  let payQ = "SELECT COALESCE(SUM(amount), 0) AS collected FROM payments WHERE status = 'verified'";
  const payParams = [];
  if (startDate) {
    payQ += ' AND payment_date >= ?';
    payParams.push(startDate);
  }
  if (endDate) {
    payQ += ' AND payment_date <= ?';
    payParams.push(endDate);
  }
  const collectedPaise = toPaise((await db.get(payQ, payParams))?.collected || 0);

  let expQ = `
    SELECT id, expense_date, category, amount, paid_by, payment_method, description, receipt_path, is_recurring, recurrence_day
    FROM expenses
    WHERE COALESCE(is_deleted, 0) = 0
  `;
  const expParams = [];
  if (startDate) {
    expQ += ' AND expense_date >= ?';
    expParams.push(startDate);
  }
  if (endDate) {
    expQ += ' AND expense_date <= ?';
    expParams.push(endDate);
  }
  expQ += ' ORDER BY expense_date DESC, id DESC';
  const expRows = await db.all(expQ, expParams);

  const catPaise = Object.fromEntries(EXPENSE_CATEGORIES.map((c) => [c, 0]));
  let totalExpPaise = 0;
  for (const r of expRows) {
    const p = toPaise(r.amount);
    totalExpPaise += p;
    catPaise[r.category] = (catPaise[r.category] || 0) + p;
  }

  const netProfitPaise = grossPaise - totalExpPaise;
  const cashProfitPaise = collectedPaise - totalExpPaise;
  const costPerMealPaise = mealCount > 0 ? Math.round(totalExpPaise / mealCount) : 0;
  const avgMealPricePaise = mealCount > 0 ? Math.round(grossPaise / mealCount) : 0;
  const marginPct = grossPaise > 0 ? Number(((netProfitPaise / grossPaise) * 100).toFixed(1)) : 0;
  const cashMarginPct = collectedPaise > 0 ? Number(((cashProfitPaise / collectedPaise) * 100).toFixed(1)) : 0;
  const breakEvenMeals = avgMealPricePaise > 0 ? Math.round(totalExpPaise / avgMealPricePaise) : 0;

  const categoryTotals = {};
  const allCategoryTotals = {};
  for (const [k, v] of Object.entries(catPaise)) {
    allCategoryTotals[k] = fromPaise(v);
    if (v > 0) categoryTotals[k] = fromPaise(v);
  }

  return {
    gross_revenue: fromPaise(grossPaise),
    collected_revenue: fromPaise(collectedPaise),
    total_expenses: fromPaise(totalExpPaise),
    net_profit: fromPaise(netProfitPaise),
    cash_profit: fromPaise(cashProfitPaise),
    meal_count: mealCount,
    cost_per_meal: fromPaise(costPerMealPaise),
    avg_meal_price: fromPaise(avgMealPricePaise),
    margin_pct: marginPct,
    cash_margin_pct: cashMarginPct,
    break_even_meals: breakEvenMeals,
    category_totals: categoryTotals,
    all_category_totals: allCategoryTotals,
    expenses: expRows,
  };
}

export async function calculatePartnershipSettlement(db, startDate = null, endDate = null) {
  const rule = await getActivePartnershipRule(db);
  const metrics = await calculateExpenseAndProfitMetrics(db, startDate, endDate);

  const grossPaise = toPaise(metrics.gross_revenue);
  const collectedPaise = toPaise(metrics.collected_revenue);
  const cats = metrics.all_category_totals;

  const p1Ratio = Number(rule.partner1_pct) / 100;
  const p2Ratio = Number(rule.partner2_pct) / 100;
  const gasP1Ratio = Number(rule.gas_split_p1_pct) / 100;
  const gasP2Ratio = 1 - gasP1Ratio;

  const vegPaise = toPaise(cats.Vegetables || 0);
  const grocPaise = toPaise(cats.Grocery || 0);
  const gasPaise = toPaise(cats['Cooking gas'] || 0);

  const p1Veg = rule.veg_payer === 'partner1' ? vegPaise : 0;
  const p2Veg = rule.veg_payer === 'partner2' ? vegPaise : 0;
  const p1Groc = rule.grocery_payer === 'partner1' ? grocPaise : 0;
  const p2Groc = rule.grocery_payer === 'partner2' ? grocPaise : 0;
  const p1Gas = Math.round(gasPaise * gasP1Ratio);
  const p2Gas = Math.round(gasPaise * gasP2Ratio);

  let p1Other = 0;
  let p2Other = 0;
  let sharedOther = 0;
  for (const exp of metrics.expenses) {
    if (['Vegetables', 'Grocery', 'Cooking gas'].includes(exp.category)) continue;
    const p = toPaise(exp.amount);
    const payer = String(exp.paid_by || '').trim().toLowerCase();
    if (payer === rule.partner1_name.toLowerCase() || payer === 'partner1') p1Other += p;
    else if (payer === rule.partner2_name.toLowerCase() || payer === 'partner2') p2Other += p;
    else sharedOther += p;
  }

  const p1Assigned = p1Veg + p1Groc + p1Gas + p1Other + Math.round(sharedOther * p1Ratio);
  const p2Assigned = p2Veg + p2Groc + p2Gas + p2Other + Math.round(sharedOther * p2Ratio);

  const p1GrossShare = Math.round(grossPaise * p1Ratio);
  const p2GrossShare = Math.round(grossPaise * p2Ratio);
  const p1CashShare = Math.round(collectedPaise * p1Ratio);
  const p2CashShare = Math.round(collectedPaise * p2Ratio);

  let ledgerQ = 'SELECT * FROM partner_ledger WHERE 1=1';
  const ledgerParams = [];
  if (startDate) {
    ledgerQ += ' AND entry_date >= ?';
    ledgerParams.push(startDate);
  }
  if (endDate) {
    ledgerQ += ' AND entry_date <= ?';
    ledgerParams.push(endDate);
  }
  ledgerQ += ' ORDER BY entry_date DESC, id DESC';
  const ledgerRows = await db.all(ledgerQ, ledgerParams);

  const sumLedger = (pname, etype) =>
    ledgerRows
      .filter((r) => r.partner_name === pname && r.entry_type === etype)
      .reduce((acc, r) => acc + toPaise(r.amount), 0);

  const p1Inv = sumLedger(rule.partner1_name, 'investment');
  const p1Wdr = sumLedger(rule.partner1_name, 'withdrawal');
  const p1Stl = sumLedger(rule.partner1_name, 'settlement');
  const p1Reimb = sumLedger(rule.partner1_name, 'reimbursement');

  const p2Inv = sumLedger(rule.partner2_name, 'investment');
  const p2Wdr = sumLedger(rule.partner2_name, 'withdrawal');
  const p2Stl = sumLedger(rule.partner2_name, 'settlement');
  const p2Reimb = sumLedger(rule.partner2_name, 'reimbursement');

  const p1Unpaid = (p1CashShare - p1Assigned) + p1Inv - p1Wdr - p1Stl - p1Reimb;
  const p2Unpaid = (p2CashShare - p2Assigned) + p2Inv - p2Wdr - p2Stl - p2Reimb;

  return {
    rule,
    gross_revenue: metrics.gross_revenue,
    collected_revenue: metrics.collected_revenue,
    total_expenses: metrics.total_expenses,
    business_net_profit: metrics.net_profit,
    partner1: {
      name: rule.partner1_name,
      share_pct: Number(rule.partner1_pct),
      gross_share: fromPaise(p1GrossShare),
      cash_share: fromPaise(p1CashShare),
      assigned_expenses: fromPaise(p1Assigned),
      veg_exp: fromPaise(p1Veg),
      grocery_exp: fromPaise(p1Groc),
      gas_exp: fromPaise(p1Gas),
      other_exp: fromPaise(p1Other),
      net_income: fromPaise(p1GrossShare - p1Assigned),
      investments: fromPaise(p1Inv),
      withdrawals: fromPaise(p1Wdr),
      settled: fromPaise(p1Stl + p1Reimb),
      unpaid_settlement: fromPaise(p1Unpaid),
    },
    partner2: {
      name: rule.partner2_name,
      share_pct: Number(rule.partner2_pct),
      gross_share: fromPaise(p2GrossShare),
      cash_share: fromPaise(p2CashShare),
      assigned_expenses: fromPaise(p2Assigned),
      veg_exp: fromPaise(p2Veg),
      grocery_exp: fromPaise(p2Groc),
      gas_exp: fromPaise(p2Gas),
      other_exp: fromPaise(p2Other),
      net_income: fromPaise(p2GrossShare - p2Assigned),
      investments: fromPaise(p2Inv),
      withdrawals: fromPaise(p2Wdr),
      settled: fromPaise(p2Stl + p2Reimb),
      unpaid_settlement: fromPaise(p2Unpaid),
    },
    ledger: ledgerRows,
  };
}
