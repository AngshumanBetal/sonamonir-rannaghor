import { getSetting } from '../db.js';
import {
  D,
  currentIstYm,
  fmtInr,
  formatDisplayDate,
  formatMonthLabel,
  mulMoney,
  prevMonthYm,
  shiftIsoDate,
  subMoney,
  toFloat,
  todayIstIso,
} from '../utils/helpers.js';
import { calculateCustomerBalances, getAllCustomerNames } from './billing.js';
import { calculateExpenseAndProfitMetrics, calculatePartnershipSettlement } from './expenses.js';

export const DEFAULT_ITEM_PRICE_HINTS = {
  'সবজি ভাত': '₹40–₹45',
  'ডিম ভাত': '₹45–₹60',
  'মাংস ভাত': '₹70–₹100',
  'মাছ ভাত': '₹80',
  'রুটি মাংস': '₹65+',
  'রুটি আলুরদম': '₹37–₹61',
};

export const DEFAULT_ITEM_AVG_PRICE = {
  'সবজি ভাত': 45,
  'ডিম ভাত': 55,
  'মাংস ভাত': 80,
  'মাছ ভাত': 80,
  'রুটি মাংস': 65,
  'রুটি আলুরদম': 49,
};

const DISH_ALIASES = {
  'dim vat': 'ডিম ভাত',
  'dim bhat': 'ডিম ভাত',
  'egg rice': 'ডিম ভাত',
  'sobji vat': 'সবজি ভাত',
  'sabji vat': 'সবজি ভাত',
  'veg rice': 'সবজি ভাত',
  'mangsho vat': 'মাংস ভাত',
  'mangso vat': 'মাংস ভাত',
  'chicken rice': 'মাংস ভাত',
  'mutton rice': 'মাংস ভাত',
  'mach vat': 'মাছ ভাত',
  'maach vat': 'মাছ ভাত',
  'fish rice': 'মাছ ভাত',
  'ruti mangso': 'রুটি মাংস',
  'roti mangso': 'রুটি মাংস',
  'ruti alur dom': 'রুটি আলুরদম',
  'ruti alurdom': 'রুটি আলুরদম',
};

export async function getGeminiApiKey(db) {
  const envKey = String(process.env.GEMINI_API_KEY || '').trim();
  if (envKey) return envKey;
  if (!db) return '';
  return String(await getSetting(db, 'gemini_api_key', '')).trim();
}

export async function isGeminiConfigured(db) {
  return Boolean(await getGeminiApiKey(db));
}

function matchDishName(text, menuItems) {
  const lower = String(text || '').toLowerCase();
  for (const item of menuItems) {
    if (lower.includes(item.toLowerCase())) return item;
  }
  for (const [alias, canonical] of Object.entries(DISH_ALIASES)) {
    if (lower.includes(alias)) return canonical;
  }
  return null;
}

async function requestGeminiModel(modelName, apiKey, systemText, contents, disableThinking, maxTokens = 1024) {
  const generationConfig = { temperature: 0.35, maxOutputTokens: maxTokens };
  if (disableThinking) generationConfig.thinkingConfig = { thinkingBudget: 0 };

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent?key=${apiKey}`;
  try {
    const resp = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        system_instruction: { parts: [{ text: systemText }] },
        contents,
        generationConfig,
      }),
      signal: AbortSignal.timeout(15000),
    });
    if (!resp.ok) {
      const errText = await resp.text();
      return { text: null, error: `HTTP ${resp.status}: ${errText.slice(0, 200)}` };
    }
    const data = await resp.json();
    const parts = data?.candidates?.[0]?.content?.parts || [];
    const text = parts.filter((p) => !p.thought).map((p) => p.text || '').join('').trim();
    return text ? { text, error: null } : { text: null, error: 'Empty response from Gemini' };
  } catch (err) {
    return { text: null, error: err.message || String(err) };
  }
}

export async function testGeminiConnection(apiKey) {
  if (!apiKey) return { ok: false, message: 'No Gemini API key is configured.' };
  const start = Date.now();
  const { text, error } = await requestGeminiModel(
    'gemini-2.5-flash',
    apiKey,
    'Reply only with OK.',
    [{ role: 'user', parts: [{ text: 'Ping' }] }],
    true,
    16
  );
  const ms = Date.now() - start;
  return text ? { ok: true, message: `Connected to gemini-2.5-flash (${ms} ms)` } : { ok: false, message: error || 'Gemini connection failed' };
}

function buildGeminiContents(message, history = []) {
  const contents = [];
  for (const turn of (history || []).slice(-8)) {
    const role = ['model', 'bot', 'assistant'].includes(turn?.role) ? 'model' : 'user';
    const text = String(turn?.text || '').trim();
    if (text) contents.push({ role, parts: [{ text: text.slice(0, 500) }] });
  }
  contents.push({ role: 'user', parts: [{ text: message }] });
  return contents;
}

async function callGemini(message, context, apiKey, history = [], persona = 'customer') {
  const resolved = String(apiKey || process.env.GEMINI_API_KEY || '').trim();
  if (!resolved) return null;

  let roleNote;
  if (persona === 'manager') {
    roleNote = 'You are the Kitchen Operations AI Copilot for the manager of Sonamonir Rannaghor. Use ONLY backend-computed figures in the JSON context; NEVER invent or recalculate financial numbers. Format all amounts in INR (₹). Always ask for confirmation before modifying financial records.';
  } else if (context.authenticated) {
    roleNote = "Only state numbers, dates, meals, payments, dues, and orders present in the JSON context below. Never invent figures. Format all currency amounts in INR (₹). When asked about the current bill, lead with the current month's bill before all-time totals.";
  } else {
    roleNote = "The visitor is not logged in yet. Help them browse the menu items and tell them to click 'Customer Login' on the page to view their personal monthly khata and place orders.";
  }

  const systemText = `You are Sonamonir Rannaghor's Personal Meal & Kitchen Assistant. Support English, Bengali (বাংলা), and Romanized Bengali (Banglish), matching the user's language style concisely. ${roleNote}\n\nContext:\n${JSON.stringify(context)}`;
  const contents = buildGeminiContents(message, history);

  for (const [modelName, disableThinking] of [['gemini-2.5-flash', true], ['gemini-2.0-flash', false]]) {
    const { text } = await requestGeminiModel(modelName, resolved, systemText, contents, disableThinking);
    if (text) return text;
  }
  return null;
}

function tryParseChatOrder(message, menuItems) {
  const stripped = String(message || '').trim();
  const lower = stripped.toLowerCase();
  if (
    stripped.includes('?') ||
    ['how to', 'how do', 'can i', 'kivabe', 'price', 'dam', 'menu', 'how many', 'suggest', 'recommend', 'under', 'yesterday', 'gotokal'].some((q) => lower.includes(q))
  ) {
    return null;
  }
  if (!['order ', 'book ', 'lagbe', 'chai '].some((kw) => lower.includes(kw))) return null;

  let slot = 'noon';
  if (['morning', 'sokal', 'breakfast'].some((w) => lower.includes(w))) slot = 'morning';
  else if (['night', 'rat', 'tonight', 'dinner'].some((w) => lower.includes(w))) slot = 'night';

  const matchedItem = matchDishName(stripped, menuItems);
  if (!matchedItem) return null;

  const qtyMatch = lower.match(/\b([1-9])\s*(?:x|plate|plates|ta)?\b/);
  return {
    order_date: todayIstIso(),
    slot,
    item_name: matchedItem,
    quantity: qtyMatch ? Number(qtyMatch[1]) : 1,
  };
}

export function parseManagerLogCommand(message, customers, menuItems) {
  const lower = String(message || '').toLowerCase().trim();
  if (!['log ', 'add ', 'record ', 'save '].some((p) => lower.startsWith(p))) return null;

  let matchedCustomer = null;
  for (const cname of customers) {
    const first = cname.split(/\s+/)[0].toLowerCase();
    if (lower.includes(cname.toLowerCase()) || new RegExp(`\\b${first.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(lower)) {
      matchedCustomer = cname;
      break;
    }
  }
  if (!matchedCustomer) return null;

  let slot = 'noon';
  if (/\b(morning|sokal|breakfast)\b/.test(lower)) slot = 'morning';
  else if (/\b(night|rat|tonight|dinner)\b/.test(lower)) slot = 'night';

  const amtMatch = lower.match(/(?:₹|rs\.?|inr)?\s*(\d+(?:\.\d{1,2})?)/);
  if (!amtMatch) return null;

  return {
    meal_date: todayIstIso(),
    customer_name: matchedCustomer,
    slot,
    amount: toFloat(amtMatch[1]),
    item_name: matchDishName(message, menuItems) || '',
  };
}

async function buildPublicContext(db, menuItems) {
  const rows = await db.all('SELECT name, price, category, is_available FROM menu_items ORDER BY id');
  const map = new Map(rows.map((r) => [r.name, r]));
  return {
    authenticated: false,
    restaurant: 'Sonamonir Rannaghor',
    slots: ['morning', 'noon', 'night'],
    menu_items: menuItems.map((name) => {
      const m = map.get(name) || {};
      const price = toFloat(m.price || DEFAULT_ITEM_AVG_PRICE[name] || 55);
      return {
        name,
        category: m.category || 'Lunch / Noon',
        price,
        price_hint: DEFAULT_ITEM_PRICE_HINTS[name] || `₹${price.toFixed(0)}`,
        approx_price: price,
      };
    }),
  };
}

async function buildCustomerContext(db, customerRow, menuItems) {
  const fullName = customerRow.full_name;
  const username = customerRow.username;
  const todayIso = todayIstIso();
  const yesterdayIso = shiftIsoDate(todayIso, -1);
  const currentYm = currentIstYm();
  const prevYm = prevMonthYm(currentYm);

  const monthlyRows = await db.all(
    `SELECT substr(meal_date, 1, 7) AS ym,
            SUM(CASE WHEN slot = 'morning' THEN amount ELSE 0 END) AS morning_total,
            SUM(CASE WHEN slot = 'noon' THEN amount ELSE 0 END) AS noon_total,
            SUM(CASE WHEN slot = 'night' THEN amount ELSE 0 END) AS night_total,
            SUM(amount) AS total,
            COUNT(DISTINCT meal_date) AS active_days
     FROM meal_entries
     WHERE customer_name = ? AND COALESCE(is_cancelled, 0) = 0
     GROUP BY ym ORDER BY ym DESC`,
    [fullName]
  );
  const monthly = monthlyRows.map((r) => ({
    ym: r.ym,
    label: formatMonthLabel(r.ym),
    morning: toFloat(r.morning_total),
    noon: toFloat(r.noon_total),
    night: toFloat(r.night_total),
    total: toFloat(r.total),
    active_days: Number(r.active_days || 0),
  }));

  const balances = await calculateCustomerBalances(db, [fullName]);
  const bal = balances.by_name[fullName] || {};

  const yesterdayMeals = (await db.all(
    `SELECT slot, item_name, amount FROM meal_entries
     WHERE customer_name = ? AND meal_date = ? AND COALESCE(is_cancelled, 0) = 0`,
    [fullName, yesterdayIso]
  )).map((r) => ({ slot: r.slot, item_name: r.item_name || 'Meal', amount: toFloat(r.amount) }));

  const favRows = await db.all(
    `SELECT item_name, COUNT(*) AS times_ordered, ROUND(AVG(amount), 2) AS avg_price
     FROM meal_entries
     WHERE customer_name = ? AND COALESCE(is_cancelled, 0) = 0 AND item_name != ''
     GROUP BY item_name ORDER BY times_ordered DESC LIMIT 5`,
    [fullName]
  );
  const favoriteDishes = favRows.map((r) => ({ item_name: r.item_name, count: Number(r.times_ordered), avg_price: toFloat(r.avg_price) }));

  const recentMeals = (await db.all(
    `SELECT meal_date, slot, amount, item_name FROM meal_entries
     WHERE customer_name = ? AND COALESCE(is_cancelled, 0) = 0
     ORDER BY meal_date DESC, id DESC LIMIT 12`,
    [fullName]
  )).map((r) => ({ date: formatDisplayDate(r.meal_date), slot: r.slot, amount: toFloat(r.amount), item_name: r.item_name || '' }));

  const orders = (await db.all(
    `SELECT id, order_date, slot, item_name, quantity, status FROM meal_orders
     WHERE customer_username = ? ORDER BY id DESC LIMIT 8`,
    [username]
  )).map((r) => ({ id: r.id, date: formatDisplayDate(r.order_date), slot: r.slot, item_name: r.item_name, quantity: Number(r.quantity), status: r.status }));

  const menuRows = await db.all('SELECT name, price, category, is_available FROM menu_items ORDER BY id');
  const menuMap = new Map(menuRows.map((r) => [r.name, r]));

  return {
    authenticated: true,
    full_name: fullName,
    today: todayIso,
    current_month_ym: currentYm,
    current_month: formatMonthLabel(currentYm),
    previous_month: formatMonthLabel(prevYm),
    current_month_bill: monthly.find((m) => m.ym === currentYm)?.total ?? 0,
    previous_month_bill: monthly.find((m) => m.ym === prevYm)?.total ?? 0,
    all_time_total: bal.meal_charges ?? 0,
    total_paid: bal.verified_paid ?? 0,
    balance_due: bal.due ?? 0,
    advance_credit: bal.advance ?? 0,
    monthly,
    yesterday_date: formatDisplayDate(yesterdayIso),
    yesterday_meals: yesterdayMeals,
    favorite_dishes: favoriteDishes,
    recent_meals: recentMeals,
    orders,
    menu_items: menuItems.map((name) => {
      const m = menuMap.get(name) || {};
      const price = toFloat(m.price || DEFAULT_ITEM_AVG_PRICE[name] || 55);
      return {
        name,
        category: m.category || 'Lunch / Noon',
        price,
        price_hint: DEFAULT_ITEM_PRICE_HINTS[name] || `₹${price.toFixed(0)}`,
        approx_price: price,
        is_available: m.is_available !== undefined ? Number(m.is_available) : 1,
      };
    }),
  };
}

function localPublicReply(message, context) {
  const lower = String(message || '').toLowerCase().trim();
  const menuLines = context.menu_items.map((m) => `• ${m.name} (${m.price_hint})`).join('\n');

  if (['menu', 'item', 'khabar', 'price', 'dam', 'rate', 'dish', 'eat', 'lunch', 'dinner', 'suggest', 'খাবার', 'মেনু'].some((k) => lower.includes(k))) {
    return `Sonamonir Rannaghor Menu:\n${menuLines || '• Menu items syncing soon'}\n\nClick 'Customer Login' to view your monthly bill and place an order!`;
  }
  if (/\b(how|order|kivabe|login|sign in|account|register)\b/.test(lower)) {
    return "To view your monthly khata and order meals:\n1. Click 'Customer Login' on this page.\n2. Pick any dish in 'Select & Order Food', choose Breakfast/Lunch/Dinner, and click 'Place Food Order'.";
  }
  if (['bill', 'hisab', 'khata', 'total', 'due', 'koto', 'বিল', 'হিসাব'].some((k) => lower.includes(k))) {
    return "Your personal monthly bill and Daily Meal Khata are private. Please click 'Customer Login' and sign in to check your exact monthly total.";
  }
  if (/\b(hi|hello|hey|hlo|kemon|namaskar|salam)\b/.test(lower)) {
    return "Hello! Welcome to Sonamonir Rannaghor (সোনামণির রান্নাঘর). Ask me about our menu & prices, how to order food, or sign in via 'Customer Login'.";
  }
  return "Welcome to Sonamonir Rannaghor! Ask me:\n• 'Show menu & prices' for today's tiffin items\n• 'How do I order food?' for login & ordering steps\n• Sign in via 'Customer Login' to check your bill, dues, and yesterday's meals.";
}

function localCustomerReply(message, context) {
  const lower = String(message || '').toLowerCase().trim();
  const name = context.full_name;
  const monthly = context.monthly || [];

  if (['yesterday', 'gotokal', 'কালকে', 'গতকাল'].some((k) => lower.includes(k))) {
    if (!context.yesterday_meals.length) {
      return `${name}, no meals were recorded for yesterday (${context.yesterday_date}).`;
    }
    const lines = context.yesterday_meals.map((m) => `• ${m.slot[0].toUpperCase() + m.slot.slice(1)}: ${m.item_name} — ${fmtInr(m.amount)}`);
    return `Your meals on ${context.yesterday_date}:\n${lines.join('\n')}`;
  }

  if (['previous month', 'last month', 'ager mas', 'আগের মাস'].some((k) => lower.includes(k))) {
    const match = monthly.find((m) => m.label === context.previous_month);
    if (match) {
      return `${name}, your ${match.label} bill was ${fmtInr(match.total)} across ${match.active_days} days (Morning ${fmtInr(match.morning, false)}, Noon ${fmtInr(match.noon, false)}, Night ${fmtInr(match.night, false)}).`;
    }
    return `No meals recorded for ${context.previous_month}.`;
  }

  if (['suggest', 'recommend', 'under', 'what should i eat', 'ki khabo', 'কী খাব'].some((k) => lower.includes(k))) {
    const bMatch = lower.match(/(\d+)/);
    if (bMatch) {
      const budget = Number(bMatch[1]);
      const affordable = context.menu_items.filter((m) => m.approx_price <= budget);
      if (affordable.length) {
        return `Meals around or under ₹${budget}:\n${affordable.map((m) => `• ${m.name} (${m.price_hint})`).join('\n')}\n\nSay e.g. 'order ${affordable[0].name} night' to book!`;
      }
      return 'Closest affordable options are সবজি ভাত (₹40–₹45) or রুটি আলুরদম (₹37–₹61).';
    }
    if (context.favorite_dishes.length) {
      const top = context.favorite_dishes[0];
      return `Based on your history, your top dish is ${top.item_name} (ordered ${top.count} times, avg ${fmtInr(top.avg_price, false)}). Want to order it? Type e.g. 'order ডিম ভাত night'.`;
    }
  }

  const matchedDish = matchDishName(message, context.menu_items.map((m) => m.name));
  if (matchedDish && ['how many', 'count', 'koybar', 'times'].some((k) => lower.includes(k))) {
    const fav = context.favorite_dishes.find((f) => f.item_name === matchedDish);
    return fav
      ? `You have had ${matchedDish} ${fav.count} times (avg ${fmtInr(fav.avg_price)}).`
      : `No recorded meals found for ${matchedDish} in your history yet.`;
  }

  if (lower.includes('compare') && monthly.length >= 2) {
    const [cur, prev] = monthly;
    const diff = subMoney(cur.total, prev.total);
    const direction = diff >= 0 ? `+${fmtInr(diff)} higher` : `${fmtInr(Math.abs(diff))} lower`;
    return `${cur.label} (${fmtInr(cur.total)} across ${cur.active_days} days) vs ${prev.label} (${fmtInr(prev.total)} across ${prev.active_days} days): ${direction}.`;
  }

  const monthNames = {
    jan: '-01', feb: '-02', mar: '-03', apr: '-04', may: '-05', jun: '-06',
    jul: '-07', aug: '-08', sep: '-09', oct: '-10', nov: '-11', dec: '-12',
  };
  for (const [shortM, suffix] of Object.entries(monthNames)) {
    if (new RegExp(`\\b${shortM}`).test(lower)) {
      const match = monthly.find((m) => m.ym.endsWith(suffix));
      if (match) {
        return `${name}, your ${match.label} total is ${fmtInr(match.total)} across ${match.active_days} days (Morning ${fmtInr(match.morning, false)}, Noon ${fmtInr(match.noon, false)}, Night ${fmtInr(match.night, false)}).`;
      }
      return `No meals recorded for ${shortM.toUpperCase()} yet.`;
    }
  }

  if (['menu', 'item', 'khabar', 'price', 'dam', 'rate', 'dish', 'মেনু'].some((k) => lower.includes(k))) {
    return 'Available items in Sonamonir Rannaghor:\n' + context.menu_items.map((m) => `• ${m.name} (${m.price_hint})`).join('\n');
  }

  // Review finding #8: lead with current month bill on "current bill" as well as "this month" / "current month"
  if (['this month', 'current month', 'current bill', 'this bill', 'present bill', 'ei mas', 'এই মাস'].some((k) => lower.includes(k))) {
    const curRow = monthly.find((m) => m.ym === context.current_month_ym);
    const daysNote = curRow ? ` across ${curRow.active_days} day(s)` : '';
    return `${name}, your ${context.current_month} bill is ${fmtInr(context.current_month_bill)}${daysNote}.\nOverall balance — Paid: ${fmtInr(context.total_paid)} · Due: ${fmtInr(context.balance_due)} · Advance: ${fmtInr(context.advance_credit)} (All-time meals: ${fmtInr(context.all_time_total)}).`;
  }

  if (['bill', 'total', 'koto', 'hisab', 'khata', 'due', 'paid', 'credit', 'month', 'spend', 'বিল', 'বাকি'].some((k) => lower.includes(k))) {
    if (!monthly.length) return `${name}, you have ₹0.00 billed so far.`;
    const summary = monthly.map((m) => `${m.label}: ${fmtInr(m.total)}`).join(', ');
    return `${name}, ${context.current_month}: ${fmtInr(context.current_month_bill)} · All-time meal charges: ${fmtInr(context.all_time_total)}, verified paid: ${fmtInr(context.total_paid)}, outstanding due: ${fmtInr(context.balance_due)}, advance credit: ${fmtInr(context.advance_credit)}.\nMonthly breakdown: ${summary}.`;
  }

  if (['recent', 'last', 'history', 'kheyechi', 'meal'].some((k) => lower.includes(k))) {
    const recent = context.recent_meals.slice(0, 5);
    if (!recent.length) return "You don't have any recorded meals yet.";
    return 'Your latest meals:\n' + recent.map((m) => `• ${m.date} (${m.slot[0].toUpperCase() + m.slot.slice(1)}): ${m.item_name || 'Meal'} — ${fmtInr(m.amount)}`).join('\n');
  }

  if (['order', 'status', 'pending', 'how'].some((k) => lower.includes(k))) {
    const orders = context.orders.slice(0, 5);
    const txt = orders.length
      ? orders.map((o) => `• #${o.id} ${o.date} (${o.slot[0].toUpperCase() + o.slot.slice(1)}): ${o.item_name} ×${o.quantity} [${o.status}]`).join('\n')
      : 'No placed orders yet.';
    return `Your recent orders:\n${txt}`;
  }

  return `Hi ${name}! ${context.current_month} bill: ${fmtInr(context.current_month_bill)} · All-time: ${fmtInr(context.all_time_total)} · Paid: ${fmtInr(context.total_paid)} · Due: ${fmtInr(context.balance_due)}.\nAsk about your current/previous month bill, yesterday's meal, budget suggestions, or type 'order ডিম ভাত night'.`;
}

async function buildManagerContext(db, customers, menuItems) {
  const todayIso = todayIstIso();
  const curYm = currentIstYm();
  const prevYm = prevMonthYm(curYm);
  const [py, pm] = prevYm.split('-').map(Number);
  const prevLastDay = new Date(Date.UTC(py, pm, 0)).getUTCDate();

  const todayRow = await db.get(
    'SELECT COALESCE(SUM(amount), 0) AS rev, COUNT(*) AS cnt FROM meal_entries WHERE meal_date = ? AND COALESCE(is_cancelled, 0) = 0',
    [todayIso]
  );
  const curMetrics = await calculateExpenseAndProfitMetrics(db, `${curYm}-01`, todayIso);
  const prevMetrics = await calculateExpenseAndProfitMetrics(db, `${prevYm}-01`, `${prevYm}-${String(prevLastDay).padStart(2, '0')}`);
  const allMetrics = await calculateExpenseAndProfitMetrics(db);
  const balances = await calculateCustomerBalances(db, await getAllCustomerNames(db, customers));
  const allSettlement = await calculatePartnershipSettlement(db);

  const monthly = (await db.all(
    `SELECT substr(meal_date, 1, 7) AS ym, SUM(amount) AS total, COUNT(DISTINCT meal_date) AS active_days, COUNT(*) AS meal_count
     FROM meal_entries WHERE COALESCE(is_cancelled, 0) = 0 GROUP BY ym ORDER BY ym DESC`
  )).map((r) => ({ ym: r.ym, label: formatMonthLabel(r.ym), total: toFloat(r.total), active_days: Number(r.active_days), meal_count: Number(r.meal_count) }));

  const topDishes = (await db.all(
    `SELECT item_name, COUNT(*) AS cnt, SUM(amount) AS revenue FROM meal_entries
     WHERE COALESCE(is_cancelled, 0) = 0 AND item_name != '' GROUP BY item_name ORDER BY cnt DESC LIMIT 6`
  )).map((r) => ({ item_name: r.item_name, count: Number(r.cnt), revenue: toFloat(r.revenue) }));

  const pendingOrders = Number((await db.get("SELECT COUNT(*) AS cnt FROM meal_orders WHERE status = 'pending'"))?.cnt || 0);

  return {
    today: formatDisplayDate(todayIso),
    today_revenue: toFloat(todayRow?.rev || 0),
    today_meals: Number(todayRow?.cnt || 0),
    current_month_label: formatMonthLabel(curYm),
    current_month: curMetrics,
    previous_month_label: formatMonthLabel(prevYm),
    previous_month: prevMetrics,
    grand_total_billed: allMetrics.gross_revenue,
    total_collected: balances.total_verified_paid,
    total_due: balances.total_due,
    total_advance: balances.total_advance,
    all_time_expenses: allMetrics.total_expenses,
    all_time_net_profit: allMetrics.net_profit,
    all_time_cash_profit: allMetrics.cash_profit,
    pending_orders: pendingOrders,
    customers_with_dues: balances.customers.map((c) => ({
      name: c.name, due: c.due, advance: c.advance, billed: c.meal_charges, paid: c.verified_paid,
    })),
    partnership_all_time: { partner1: allSettlement.partner1, partner2: allSettlement.partner2 },
    monthly,
    top_dishes: topDishes,
    menu_items: menuItems,
  };
}

function localManagerReply(message, context) {
  const lower = String(message || '').toLowerCase().trim();
  const cur = context.current_month;
  const prev = context.previous_month;
  const { partner1: p1, partner2: p2 } = context.partnership_all_time;

  if (lower.includes('today') && ['revenue', 'sale', 'meal', 'income', 'ajke'].some((k) => lower.includes(k))) {
    return `Today (${context.today}): ${fmtInr(context.today_revenue)} revenue across ${context.today_meals} meals. Pending orders: ${context.pending_orders}.`;
  }
  if (['partner', 'settlement', 'angshuman', 'split'].some((k) => lower.includes(k))) {
    return `Partnership Settlement (All-Time Gross ${fmtInr(context.grand_total_billed)}):\n• ${p1.name} (${p1.share_pct}%): Share ${fmtInr(p1.gross_share)}, Expenses ${fmtInr(p1.assigned_expenses)}, Net (Billed) ${fmtInr(p1.net_income)}, Unpaid Cash Settlement ${fmtInr(p1.unpaid_settlement)}\n• ${p2.name} (${p2.share_pct}%): Share ${fmtInr(p2.gross_share)}, Expenses ${fmtInr(p2.assigned_expenses)}, Net (Billed) ${fmtInr(p2.net_income)}, Unpaid Cash Settlement ${fmtInr(p2.unpaid_settlement)}`;
  }
  if (['reduce', 'save', 'cost', 'tip'].some((k) => lower.includes(k))) {
    const entries = Object.entries(cur.category_totals || cur.all_category_totals || {});
    const top = entries.sort((a, b) => b[1] - a[1])[0] || ['None', 0];
    const totalMeals = Math.max(1, context.monthly.reduce((a, m) => a + m.meal_count, 0));
    return `Expense Optimization Summary:\n• Cost per meal (all-time): ${fmtInr(context.all_time_expenses / totalMeals)} · Billed margin: ${cur.margin_pct}%\n• Top expense category in ${context.current_month_label}: ${top[0]} (${fmtInr(top[1])}).\n• Actionable steps: batch-buy Vegetables & Grocery weekly, track Cooking gas refill intervals, and confirm orders before cutoff.`;
  }
  if (['expense', 'profit', 'margin', 'loss', 'compare'].some((k) => lower.includes(k))) {
    return `${context.current_month_label} (Billed basis): Billed ${fmtInr(cur.gross_revenue)}, Expenses ${fmtInr(cur.total_expenses)}, Net Profit ${fmtInr(cur.net_profit)} (${cur.margin_pct}% margin on billed). Cash Profit (Collected − Expenses): ${fmtInr(cur.cash_profit)}.\n${context.previous_month_label}: Billed ${fmtInr(prev.gross_revenue)}, Expenses ${fmtInr(prev.total_expenses)}, Net Profit ${fmtInr(prev.net_profit)}.\nAll-Time Billed Profit: ${fmtInr(context.all_time_net_profit)} · Cash Profit: ${fmtInr(context.all_time_cash_profit)} (Collected ${fmtInr(context.total_collected)}).`;
  }
  if (['due', 'balance', 'payment', 'unpaid', 'owes', 'who'].some((k) => lower.includes(k))) {
    const lines = context.customers_with_dues.map((c) => `• ${c.name}: Due ${fmtInr(c.due)}, Advance ${fmtInr(c.advance)} (Billed ${fmtInr(c.billed)}, Paid ${fmtInr(c.paid)})`);
    return `Total Outstanding Due: ${fmtInr(context.total_due)} · Total Advance: ${fmtInr(context.total_advance)}\n${lines.join('\n')}`;
  }
  if (['dish', 'popular', 'top', 'menu'].some((k) => lower.includes(k))) {
    const lines = context.top_dishes.map((d) => `• ${d.item_name}: ${d.count} meals (${fmtInr(d.revenue)})`);
    return 'Most Popular Dishes:\n' + (lines.length ? lines.join('\n') : 'No dish data yet.');
  }
  return `Kitchen Copilot ready! Billed: ${fmtInr(context.grand_total_billed)}, Due: ${fmtInr(context.total_due)}, Pending orders: ${context.pending_orders}.\nAsk about today's revenue, monthly profit, customer dues, partner settlements, or log a meal: 'log DemoAlpha night 55 ডিম ভাত'.`;
}

export async function handlePublicAssistantMessage(db, message, menuItems, history = []) {
  const context = await buildPublicContext(db, menuItems);
  const apiKey = await getGeminiApiKey(db);
  const reply = await callGemini(message, context, apiKey, history, 'public');
  if (reply) return { reply, mode: 'gemini', order_created: false };
  return { reply: localPublicReply(message, context), mode: 'local', order_created: false };
}

export async function handleCustomerAssistantMessage(db, customerRow, message, menuItems, history = []) {
  const context = await buildCustomerContext(db, customerRow, menuItems);
  const parsed = tryParseChatOrder(message, menuItems);
  if (parsed) {
    const menuLookup = new Map(context.menu_items.map((m) => [m.name, m.price]));
    const unitPrice = menuLookup.get(parsed.item_name) ?? 50;
    const totalAmt = mulMoney(unitPrice, parsed.quantity);
    const res = await db.run(
      `INSERT INTO meal_orders
       (customer_username, customer_name, order_date, slot, item_name, quantity, unit_price, total_amount, notes, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'Ordered via AI Assistant', 'pending')`,
      [customerRow.username, customerRow.full_name, parsed.order_date, parsed.slot, parsed.item_name, parsed.quantity, unitPrice, totalAmt]
    );
    const slotCap = parsed.slot[0].toUpperCase() + parsed.slot.slice(1);
    return {
      reply: `Order #${res.lastInsertRowid} placed! ${parsed.item_name} ×${parsed.quantity} (${fmtInr(totalAmt)}) for ${formatDisplayDate(parsed.order_date)} (${slotCap}) is now Pending manager confirmation.`,
      mode: 'action',
      order_created: true,
    };
  }
  const apiKey = await getGeminiApiKey(db);
  const reply = await callGemini(message, context, apiKey, history, 'customer');
  if (reply) return { reply, mode: 'gemini', order_created: false };
  return { reply: localCustomerReply(message, context), mode: 'local', order_created: false };
}

export async function handleManagerAssistantMessage(db, message, customers, menuItems, { history = [], confirmed = false, onMealLogged = null } = {}) {
  const parsed = parseManagerLogCommand(message, customers, menuItems);
  if (parsed) {
    if (!confirmed) {
      return {
        reply: `Confirm logging meal: ${parsed.customer_name} · ${formatDisplayDate(parsed.meal_date)} (${parsed.slot}) · ${parsed.item_name || 'Meal'} · ${fmtInr(parsed.amount)}?`,
        mode: 'confirm',
        needs_confirmation: true,
        parsed,
      };
    }
    await db.run(
      `INSERT INTO meal_entries (meal_date, customer_name, slot, amount, item_name, quantity, unit_price, is_cancelled)
       VALUES (?, ?, ?, ?, ?, 1, ?, 0)
       ON CONFLICT(meal_date, customer_name, slot) DO UPDATE SET
         amount = excluded.amount,
         item_name = excluded.item_name,
         unit_price = excluded.unit_price,
         is_cancelled = 0,
         updated_at = CURRENT_TIMESTAMP`,
      [parsed.meal_date, parsed.customer_name, parsed.slot, parsed.amount, parsed.item_name, parsed.amount]
    );
    let syncNote = '';
    if (onMealLogged) {
      const sRes = await onMealLogged(parsed);
      syncNote = sRes.ok ? ' Synced to Google Sheet.' : ` (Sheet queued: ${sRes.message})`;
    }
    return {
      reply: `Saved ${parsed.slot} meal for ${parsed.customer_name}: ${parsed.item_name || 'Meal'} (${fmtInr(parsed.amount)}) on ${formatDisplayDate(parsed.meal_date)}.${syncNote}`,
      mode: 'action',
      needs_confirmation: false,
      meal_logged: true,
    };
  }

  const context = await buildManagerContext(db, customers, menuItems);
  const apiKey = await getGeminiApiKey(db);
  const reply = await callGemini(message, context, apiKey, history, 'manager');
  if (reply) return { reply, mode: 'gemini', needs_confirmation: false };
  return { reply: localManagerReply(message, context), mode: 'local', needs_confirmation: false };
}
