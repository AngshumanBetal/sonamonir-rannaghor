import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  BarChart3,
  ClipboardList,
  CreditCard,
  Download,
  FileSpreadsheet,
  Home,
  RefreshCw,
  Settings,
  ShoppingBag,
  Users,
  UtensilsCrossed,
  Wallet,
} from 'lucide-react';
import { apiGet, apiPost, apiPostForm, assetUrl, formatInr } from '../api';
import { FloatingAiAssistant } from '../components/AiWidget';
import { ThemedBarChart, ThemedDoughnutChart, ThemedLineChart } from '../components/ChartWidgets';
import Pagination from '../components/Pagination';
import ShellLayout from '../components/ShellLayout';
import { useApp } from '../context/AppContext';
import { slotLabel } from '../i18n';

function statusBadgeClass(status) {
  const s = String(status || '').toLowerCase();
  if (['confirmed', 'delivered', 'verified'].includes(s)) return 'sr-pill sr-pill-success';
  if (['cancelled', 'rejected', 'reversed'].includes(s)) return 'sr-pill sr-pill-danger';
  if (['preparing', 'ready', 'accepted'].includes(s)) return 'sr-pill sr-pill-accent';
  return 'sr-pill sr-pill-warn';
}

export default function ManagerDashboard() {
  const { addToast, t, lang } = useApp();

  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [filtering, setFiltering] = useState(false);
  const [busyAction, setBusyAction] = useState('');
  const [error, setError] = useState('');

  // Filters
  const [filters, setFilters] = useState({
    range: 'all',
    month: 'all',
    customer: '',
    start_date: '',
    end_date: '',
    q: '',
  });

  // Pagination
  const [khataPage, setKhataPage] = useState(1);
  const [ordersPage, setOrdersPage] = useState(1);

  // Meal Entry Forms
  const [mealForm, setMealForm] = useState({
    meal_date: '',
    customer_name: '',
    slot: 'noon',
    item_name: '',
    quantity: 1,
    amount: '',
  });
  const [bulkForm, setBulkForm] = useState({
    meal_date: '',
    slot: 'noon',
    item_name: '',
    amount: '',
    customer_names: [],
  });

  // Order draft status & amount maps keyed by order.id
  const [orderStatusDraft, setOrderStatusDraft] = useState({});
  const [orderAmtDraft, setOrderAmtDraft] = useState({});

  // Payment Form
  const [payForm, setPayForm] = useState({
    customer_name: '',
    amount: '',
    payment_date: '',
    method: 'UPI',
    reference_no: '',
    note: '',
    is_advance: false,
  });

  // Menu Form
  const [menuForm, setMenuForm] = useState({
    item_name: '',
    category: 'Lunch / Noon',
    price: '',
    image_url: '',
    menu_image: null,
  });
  const [menuDrafts, setMenuDrafts] = useState({});

  // Settings
  const [upiForm, setUpiForm] = useState({ upi_id: '', upi_payee_name: '' });
  const [cutoffTime, setCutoffTime] = useState('22:00');
  const [geminiKey, setGeminiKey] = useState('');
  const [gmailForm, setGmailForm] = useState({ gmail_sender_email: '', gmail_app_password: '', test_recipient: '' });
  const [emailDrafts, setEmailDrafts] = useState({});
  const [reconcileReport, setReconcileReport] = useState(null);

  const loadDashboard = useCallback(async (overrideFilters = null, isFilter = false) => {
    const f = overrideFilters || filters;
    const params = new URLSearchParams();
    if (f.range) params.set('range', f.range);
    if (f.month) params.set('month', f.month);
    if (f.customer) params.set('customer', f.customer);
    if (f.start_date) params.set('start_date', f.start_date);
    if (f.end_date) params.set('end_date', f.end_date);
    if (f.q) params.set('q', f.q);

    if (isFilter) setFiltering(true);
    else if (!data) setLoading(true);
    setError('');
    try {
      const resp = await apiGet(`/api/manager/dashboard?${params.toString()}`);
      setData(resp);

      setMealForm((prev) => ({
        ...prev,
        meal_date: prev.meal_date || resp.today_iso,
        customer_name: prev.customer_name || resp.customers?.[0] || '',
        item_name: prev.item_name || resp.menu_items?.[0] || '',
      }));
      setBulkForm((prev) => ({
        ...prev,
        meal_date: prev.meal_date || resp.today_iso,
        item_name: prev.item_name || resp.menu_items?.[0] || '',
      }));
      setPayForm((prev) => ({
        ...prev,
        customer_name: prev.customer_name || resp.customers?.[0] || '',
        payment_date: prev.payment_date || resp.today_iso,
      }));
      setUpiForm({ upi_id: resp.upi_id || '', upi_payee_name: resp.payee_name || 'Sonamonir Rannaghor' });
      setCutoffTime(resp.order_cutoff || '22:00');
      setGmailForm((prev) => ({ ...prev, gmail_sender_email: resp.gmail_sender || prev.gmail_sender_email }));

      // Fix #2: Initialize each order's status dropdown to its ACTUAL current status
      const statusMap = {};
      const amtMap = {};
      for (const o of resp.orders || []) {
        statusMap[o.id] = o.status;
        amtMap[o.id] = o.total_amount > 0 ? String(o.total_amount) : '';
      }
      setOrderStatusDraft(statusMap);
      setOrderAmtDraft(amtMap);

      const mDraft = {};
      for (const m of resp.menu_catalog || []) {
        mDraft[m.id] = {
          name: m.name,
          category: m.category,
          price: String(m.price),
          is_available: m.is_available === 1,
        };
      }
      setMenuDrafts(mDraft);

      const eDraft = {};
      for (const acc of resp.managed_accounts || []) {
        eDraft[acc.username] = acc.email || '';
      }
      setEmailDrafts(eDraft);

      if (isFilter) setKhataPage(1);
    } catch (err) {
      setError(err.message);
      addToast(err.message, 'error');
    } finally {
      setLoading(false);
      setFiltering(false);
    }
  }, [filters, data, addToast]);

  useEffect(() => {
    loadDashboard(filters, false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const runAction = async (key, fn) => {
    setBusyAction(key);
    try {
      const resp = await fn();
      if (resp?.message) addToast(resp.message, 'success');
      await loadDashboard(filters, false);
      return resp;
    } catch (err) {
      addToast(err.message, 'error');
      return null;
    } finally {
      setBusyAction('');
    }
  };

  const handleSaveMeal = (e) => {
    e.preventDefault();
    runAction('meal', async () => {
      const resp = await apiPost('/api/manager/meals/save', {
        ...mealForm,
        amount: Number(mealForm.amount || 0),
        quantity: Number(mealForm.quantity || 1),
        idempotency_key: `meal-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      });
      setMealForm((prev) => ({ ...prev, amount: '' }));
      return resp;
    });
  };

  const handleBulkSave = (e) => {
    e.preventDefault();
    runAction('bulk', async () => {
      const resp = await apiPost('/api/manager/meals/bulk', {
        ...bulkForm,
        amount: Number(bulkForm.amount || 0),
      });
      setBulkForm((prev) => ({ ...prev, amount: '', customer_names: [] }));
      return resp;
    });
  };

  const handleCancelMealEntry = (entryId, customerName, slot, dateStr) => {
    if (!window.confirm(`Cancel ${slot} meal for ${customerName} on ${dateStr}?`)) return;
    runAction(`cancel-meal-${entryId}`, () => apiPost(`/api/manager/meals/${entryId}/cancel`, { reason: 'Cancelled by manager' }));
  };

  const handleSavePayment = (e) => {
    e.preventDefault();
    runAction('pay', async () => {
      const resp = await apiPost('/api/manager/payments/save', {
        ...payForm,
        amount: Number(payForm.amount || 0),
        idempotency_key: `mpay-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      });
      setPayForm((prev) => ({ ...prev, amount: '', reference_no: '', note: '' }));
      return resp;
    });
  };

  const handleAddMenu = (e) => {
    e.preventDefault();
    runAction('add-menu', async () => {
      const fd = new FormData();
      fd.append('item_name', menuForm.item_name);
      fd.append('category', menuForm.category);
      fd.append('price', menuForm.price);
      fd.append('image_url', menuForm.image_url);
      if (menuForm.menu_image) fd.append('menu_image', menuForm.menu_image);
      const resp = await apiPostForm('/api/manager/menu/add', fd);
      setMenuForm({ item_name: '', category: menuForm.category, price: '', image_url: '', menu_image: null });
      return resp;
    });
  };

  const handleReconcile = async () => {
    setBusyAction('reconcile');
    try {
      const resp = await apiGet('/api/manager/sync/reconcile');
      setReconcileReport(resp.report || resp);
      addToast('Reconciliation report generated.', 'success');
    } catch (err) {
      addToast(err.message, 'error');
    } finally {
      setBusyAction('');
    }
  };

  const navItems = [
    { key: 'overview', label: t('dashboard'), icon: Home, to: '#sec-mgr-overview' },
    { key: 'customers', label: t('customers'), icon: Users, to: '/manager/customers' },
    { key: 'expenses', label: t('expenses'), icon: Wallet, to: '/manager/expenses' },
    { key: 'charts', label: t('reports'), icon: BarChart3, to: '#sec-mgr-charts' },
    { key: 'orders', label: t('orders'), icon: ShoppingBag, to: '#sec-mgr-orders' },
    { key: 'khata', label: t('khata'), icon: ClipboardList, to: '#sec-mgr-khata' },
    { key: 'payments', label: t('payments'), icon: CreditCard, to: '#sec-mgr-payments' },
    { key: 'menu', label: t('menu'), icon: UtensilsCrossed, to: '#sec-mgr-menu' },
    { key: 'settings', label: t('settings'), icon: Settings, to: '#sec-mgr-settings' },
  ];

  const mobileNavItems = [
    { key: 'home', label: t('dashboard'), icon: Home, to: '#sec-mgr-overview' },
    { key: 'customers', label: t('customers'), icon: Users, to: '/manager/customers' },
    { key: 'expenses', label: t('expenses'), icon: Wallet, to: '/manager/expenses' },
    { key: 'orders', label: t('orders'), icon: ShoppingBag, to: '#sec-mgr-orders' },
  ];

  const khataSlice = useMemo(() => {
    const days = data?.khata?.days || [];
    const start = (khataPage - 1) * 10;
    return days.slice(start, start + 10);
  }, [data, khataPage]);

  const ordersSlice = useMemo(() => {
    const list = data?.orders || [];
    const start = (ordersPage - 1) * 10;
    return list.slice(start, start + 10);
  }, [data, ordersPage]);

  const exportParams = new URLSearchParams();
  if (filters.start_date) exportParams.set('start_date', filters.start_date);
  if (filters.end_date) exportParams.set('end_date', filters.end_date);

  return (
    <ShellLayout
      title={t('manager_portal')}
      eyebrow={t('brand')}
      navItems={navItems}
      mobileNavItems={mobileNavItems}
      headerExtra={
        <>
          <button
            type="button"
            className="sr-btn sr-btn-primary sr-btn-sm"
            disabled={busyAction === 'sync'}
            onClick={() => runAction('sync', () => apiPost('/api/manager/sync'))}
          >
            <RefreshCw size={14} className={busyAction === 'sync' ? 'sr-spinner' : ''} />
            <span>Sync</span>
          </button>
          <a href={`/api/manager/export/csv?${exportParams.toString()}`} className="sr-btn sr-btn-outline sr-btn-sm">
            <Download size={14} /> CSV
          </a>
          <a href={`/api/manager/export/xlsx?${exportParams.toString()}`} className="sr-btn sr-btn-outline sr-btn-sm">
            <FileSpreadsheet size={14} /> XLSX
          </a>
        </>
      }
    >
      {loading && (
        <div className="sr-page-loader">
          <span className="sr-spinner" style={{ width: 28, height: 28 }} />
          <span>{t('loading')}</span>
        </div>
      )}

      {!loading && error && !data && <div className="sr-alert sr-alert-error">{error}</div>}

      {data && (
        <>
          {/* Filter Bar */}
          <section id="sec-mgr-overview" className="sr-card sr-stack">
            <form
              className="sr-form-grid"
              onSubmit={(e) => {
                e.preventDefault();
                loadDashboard(filters, true);
              }}
            >
              <label className="sr-field">
                {t('date_preset')}
                <select value={filters.range} onChange={(e) => setFilters({ ...filters, range: e.target.value })}>
                  <option value="all">All Time</option>
                  <option value="today">Today</option>
                  <option value="7d">Last 7 Days</option>
                  <option value="30d">Last 30 Days</option>
                  <option value="this_month">This Month</option>
                  <option value="last_month">Last Month</option>
                </select>
              </label>
              <label className="sr-field">
                {t('month')}
                <select value={filters.month} onChange={(e) => setFilters({ ...filters, month: e.target.value })}>
                  <option value="all">{t('all_months')}</option>
                  {(data.months || []).map((m) => (
                    <option key={m.value} value={m.value}>{m.label}</option>
                  ))}
                </select>
              </label>
              <label className="sr-field">
                {t('customer_filter')}
                <select value={filters.customer} onChange={(e) => setFilters({ ...filters, customer: e.target.value })}>
                  <option value="">{t('all_customers')}</option>
                  {(data.customers || []).map((c) => <option key={c} value={c}>{c}</option>)}
                </select>
              </label>
              <label className="sr-field">
                {t('from_date')}
                <input type="date" value={filters.start_date} onChange={(e) => setFilters({ ...filters, start_date: e.target.value })} />
              </label>
              <label className="sr-field">
                {t('to_date')}
                <input type="date" value={filters.end_date} onChange={(e) => setFilters({ ...filters, end_date: e.target.value })} />
              </label>
              <label className="sr-field">
                {t('search_dish')}
                <input type="text" value={filters.q} onChange={(e) => setFilters({ ...filters, q: e.target.value })} placeholder="Dish or name..." />
              </label>
              <div className="sr-actions-row">
                <button type="submit" className="sr-btn sr-btn-primary" disabled={filtering}>
                  {filtering && <span className="sr-spinner" />}
                  <span>{t('apply_filter')}</span>
                </button>
                <button
                  type="button"
                  className="sr-btn sr-btn-outline"
                  disabled={filtering}
                  onClick={() => {
                    const reset = { range: 'all', month: 'all', customer: '', start_date: '', end_date: '', q: '' };
                    setFilters(reset);
                    loadDashboard(reset, true);
                  }}
                >
                  {t('reset')}
                </button>
              </div>
            </form>
            {filtering && (
              <div className="sr-loading-banner">
                <span className="sr-spinner" />
                <span>{t('loading')}</span>
              </div>
            )}
          </section>

          {/* 11+ KPIs with clear profit & margin basis sublabels */}
          <section className="sr-kpi-grid">
            <div className="sr-kpi">
              <div className="sr-kpi-label">{t('today_revenue')}</div>
              <div className="sr-kpi-value">{formatInr(data.summary.today_revenue)}</div>
              <div className="sr-kpi-sub">{data.summary.today_meals} {t('today_meals')}</div>
            </div>
            <div className="sr-kpi">
              <div className="sr-kpi-label">{t('monthly_billed')}</div>
              <div className="sr-kpi-value">{formatInr(data.summary.monthly_billed)}</div>
              <div className="sr-kpi-sub">{data.current_ym}</div>
            </div>
            <div className="sr-kpi">
              <div className="sr-kpi-label">{t('monthly_expenses')}</div>
              <div className="sr-kpi-value">{formatInr(data.summary.monthly_expenses)}</div>
              <div className="sr-kpi-sub">{t('daily_expenses')}: {formatInr(data.summary.daily_expenses)}</div>
            </div>
            {/* Fix #9: Explicit Billed basis & Cash Profit side by side */}
            <div className={`sr-kpi ${data.summary.monthly_net_profit >= 0 ? 'sr-kpi-success' : 'sr-kpi-danger'}`}>
              <div className="sr-kpi-label">{t('monthly_net_profit')}</div>
              <div className="sr-kpi-value">{formatInr(data.summary.monthly_net_profit)}</div>
              <div className="sr-kpi-sub">{t('billed_basis_note')}</div>
            </div>
            <div className={`sr-kpi ${data.summary.monthly_cash_profit >= 0 ? 'sr-kpi-success' : 'sr-kpi-danger'}`}>
              <div className="sr-kpi-label">{t('monthly_cash_profit')}</div>
              <div className="sr-kpi-value">{formatInr(data.summary.monthly_cash_profit)}</div>
              <div className="sr-kpi-sub">{t('cash_basis_note')}</div>
            </div>
            <div className="sr-kpi">
              <div className="sr-kpi-label">{t('monthly_margin')}</div>
              <div className="sr-kpi-value">{data.summary.monthly_margin_pct}%</div>
              <div className="sr-kpi-sub">{t('margin_basis_note')}</div>
            </div>
            <div className="sr-kpi sr-kpi-success">
              <div className="sr-kpi-label">{t('total_collected_all')}</div>
              <div className="sr-kpi-value">{formatInr(data.summary.total_paid)}</div>
            </div>
            <div className={`sr-kpi ${data.summary.total_due > 0 ? 'sr-kpi-danger' : 'sr-kpi-success'}`}>
              <div className="sr-kpi-label">{t('total_due_all')}</div>
              <div className="sr-kpi-value">{formatInr(data.summary.total_due)}</div>
            </div>
            <div className="sr-kpi">
              <div className="sr-kpi-label">{t('active_customers')}</div>
              <div className="sr-kpi-value">{data.summary.active_customers}</div>
            </div>
            <div className="sr-kpi sr-kpi-accent">
              <div className="sr-kpi-label">{t('pending_orders')}</div>
              <div className="sr-kpi-value">{data.summary.pending_orders}</div>
            </div>
            <div className="sr-kpi sr-kpi-accent">
              <div className="sr-kpi-label">{t('pending_payments')}</div>
              <div className="sr-kpi-value">{data.summary.pending_payments}</div>
            </div>
          </section>

          {/* Partnership Quick Banner */}
          {data.partnership && (
            <section className="sr-partnership-banner">
              <div>
                <div className="sr-eyebrow" style={{ color: '#FDBA74' }}>Partnership Split</div>
                <div style={{ fontWeight: 700, fontSize: '1.05rem' }}>
                  {data.partnership.partner1.name} ({data.partnership.partner1.share_pct}%): {formatInr(data.partnership.partner1.net_income)}
                  {' · '}
                  {data.partnership.partner2.name} ({data.partnership.partner2.share_pct}%): {formatInr(data.partnership.partner2.net_income)}
                </div>
                <div className="sr-muted sr-small">
                  Gross Revenue {formatInr(data.partnership.gross_revenue)} · Expenses {formatInr(data.partnership.total_expenses)} · Collected {formatInr(data.partnership.collected_revenue)}
                </div>
              </div>
              <Link to="/manager/expenses" className="sr-btn sr-btn-accent">
                Open Expenses &amp; Settlement
              </Link>
            </section>
          )}

          {/* 6 Theme-Aware Charts */}
          <section id="sec-mgr-charts" className="sr-grid-2">
            <div className="sr-card">
              <h2 className="sr-card-title" style={{ marginBottom: 10 }}>Daily Meal Revenue</h2>
              <ThemedLineChart
                labels={data.charts.daily_labels}
                datasets={[{
                  label: 'Daily Revenue (₹)',
                  data: data.charts.daily_values,
                  borderColor: '#D96B27',
                  backgroundColor: 'rgba(217, 107, 39, 0.18)',
                  fill: true,
                  tension: 0.3,
                }]}
              />
            </div>

            <div className="sr-card">
              <h2 className="sr-card-title" style={{ marginBottom: 10 }}>Monthly Revenue vs Expenses vs Profit</h2>
              <ThemedBarChart
                labels={data.charts.monthly_labels}
                datasets={[
                  { label: 'Billed Revenue (₹)', data: data.charts.monthly_rev, backgroundColor: '#2D9D6F' },
                  { label: 'Expenses (₹)', data: data.charts.monthly_exp, backgroundColor: '#D96B27' },
                  { label: 'Net Profit (₹)', data: data.charts.monthly_profit, backgroundColor: '#3B82F6' },
                ]}
              />
            </div>

            <div className="sr-card">
              <h2 className="sr-card-title" style={{ marginBottom: 10 }}>Popular Dishes</h2>
              <ThemedBarChart
                labels={data.charts.popular_labels}
                horizontal
                datasets={[{ label: 'Order Count', data: data.charts.popular_counts, backgroundColor: '#D96B27' }]}
              />
            </div>

            <div className="sr-card">
              <h2 className="sr-card-title" style={{ marginBottom: 10 }}>Top Customers by Billed Value</h2>
              <ThemedBarChart
                labels={data.charts.customer_labels}
                datasets={[{ label: 'Billed (₹)', data: data.charts.customer_values, backgroundColor: '#2D9D6F' }]}
              />
            </div>

            <div className="sr-card">
              <h2 className="sr-card-title" style={{ marginBottom: 10 }}>Collected vs Due</h2>
              <ThemedDoughnutChart
                labels={['Collected (₹)', 'Total Due (₹)']}
                values={data.charts.collection_values}
                colorsPalette={['#2D9D6F', '#DC2626']}
              />
            </div>

            <div className="sr-card">
              <h2 className="sr-card-title" style={{ marginBottom: 10 }}>Revenue by Meal Slot</h2>
              <ThemedDoughnutChart
                labels={[t('morning'), t('noon'), t('night')]}
                values={data.charts.slot_values}
                colorsPalette={['#F59E0B', '#2D9D6F', '#3B82F6']}
              />
            </div>
          </section>

          {/* Meal Entry & Bulk Entry */}
          <div className="sr-grid-2">
            <section className="sr-card sr-stack">
              <h2 className="sr-card-title">{t('save_meal')} (Single / Backdated)</h2>
              <form className="sr-form-grid" onSubmit={handleSaveMeal}>
                <label className="sr-field">
                  {t('date')}
                  <input type="date" required value={mealForm.meal_date} onChange={(e) => setMealForm({ ...mealForm, meal_date: e.target.value })} />
                </label>
                <label className="sr-field">
                  {t('customer_filter')}
                  <select required value={mealForm.customer_name} onChange={(e) => setMealForm({ ...mealForm, customer_name: e.target.value })}>
                    {(data.customers || []).map((c) => <option key={c} value={c}>{c}</option>)}
                  </select>
                </label>
                <label className="sr-field">
                  {t('meal_slot')}
                  <select value={mealForm.slot} onChange={(e) => setMealForm({ ...mealForm, slot: e.target.value })}>
                    <option value="morning">{t('morning')}</option>
                    <option value="noon">{t('noon')}</option>
                    <option value="night">{t('night')}</option>
                  </select>
                </label>
                <label className="sr-field">
                  {t('dish')}
                  <input type="text" list="sr-menu-list" value={mealForm.item_name} onChange={(e) => setMealForm({ ...mealForm, item_name: e.target.value })} placeholder="Dish name" />
                </label>
                <label className="sr-field">
                  {t('amount')} (₹)
                  <input type="number" step="0.01" min="0" required value={mealForm.amount} onChange={(e) => setMealForm({ ...mealForm, amount: e.target.value })} />
                </label>
                <label className="sr-field">
                  {t('quantity')}
                  <input type="number" min="1" max="20" value={mealForm.quantity} onChange={(e) => setMealForm({ ...mealForm, quantity: e.target.value })} />
                </label>
                <button type="submit" className="sr-btn sr-btn-primary" disabled={busyAction === 'meal'}>
                  {busyAction === 'meal' && <span className="sr-spinner" />}
                  <span>{t('save_meal')}</span>
                </button>
              </form>
              <datalist id="sr-menu-list">
                {(data.menu_items || []).map((m) => <option key={m} value={m} />)}
              </datalist>
            </section>

            <section className="sr-card sr-stack">
              <h2 className="sr-card-title">{t('bulk_entry')}</h2>
              <form className="sr-stack" onSubmit={handleBulkSave}>
                <div className="sr-form-grid">
                  <label className="sr-field">
                    {t('date')}
                    <input type="date" required value={bulkForm.meal_date} onChange={(e) => setBulkForm({ ...bulkForm, meal_date: e.target.value })} />
                  </label>
                  <label className="sr-field">
                    {t('meal_slot')}
                    <select value={bulkForm.slot} onChange={(e) => setBulkForm({ ...bulkForm, slot: e.target.value })}>
                      <option value="morning">{t('morning')}</option>
                      <option value="noon">{t('noon')}</option>
                      <option value="night">{t('night')}</option>
                    </select>
                  </label>
                  <label className="sr-field">
                    {t('dish')}
                    <input type="text" list="sr-menu-list" value={bulkForm.item_name} onChange={(e) => setBulkForm({ ...bulkForm, item_name: e.target.value })} />
                  </label>
                  <label className="sr-field">
                    {t('amount')} (₹)
                    <input type="number" step="0.01" min="1" required value={bulkForm.amount} onChange={(e) => setBulkForm({ ...bulkForm, amount: e.target.value })} />
                  </label>
                </div>
                <div className="sr-actions-row">
                  {(data.customers || []).map((c) => {
                    const checked = bulkForm.customer_names.includes(c);
                    return (
                      <label key={c} className={`sr-pill ${checked ? 'sr-pill-accent' : ''}`} style={{ cursor: 'pointer' }}>
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={(e) => {
                            const next = e.target.checked
                              ? [...bulkForm.customer_names, c]
                              : bulkForm.customer_names.filter((x) => x !== c);
                            setBulkForm({ ...bulkForm, customer_names: next });
                          }}
                        />
                        {c}
                      </label>
                    );
                  })}
                </div>
                <button type="submit" className="sr-btn sr-btn-accent" disabled={busyAction === 'bulk' || bulkForm.customer_names.length === 0}>
                  {busyAction === 'bulk' && <span className="sr-spinner" />}
                  <span>Save Bulk ({bulkForm.customer_names.length} selected)</span>
                </button>
              </form>
            </section>
          </div>

          {/* Orders Queue — Fix #2: status dropdown defaults to current status incl. 'confirmed' */}
          <section id="sec-mgr-orders" className="sr-card">
            <div className="sr-card-header">
              <h2 className="sr-card-title">{t('orders_queue')}</h2>
              <span className="sr-pill sr-pill-warn">{data.summary.pending_orders} pending</span>
            </div>
            <div className="sr-table-wrap">
              <table className="sr-table">
                <thead>
                  <tr>
                    <th>#</th>
                    <th>Customer</th>
                    <th>{t('date')} / Slot</th>
                    <th>{t('dish')}</th>
                    <th>{t('status')}</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {ordersSlice.length === 0 ? (
                    <tr><td colSpan={6} className="sr-muted" style={{ textAlign: 'center' }}>{t('no_data')}</td></tr>
                  ) : (
                    ordersSlice.map((o) => (
                      <tr key={o.id}>
                        <td>#{o.id}</td>
                        <td><strong>{o.customer_name}</strong></td>
                        <td>
                          <div>{o.order_date}</div>
                          <div className="sr-small sr-muted">{slotLabel(o.slot, lang)}</div>
                        </td>
                        <td>
                          <div>{o.item_name} ×{o.quantity}</div>
                          <div className="sr-small sr-muted">
                            {formatInr(o.total_amount)} {o.billed ? '· billed' : '· unbilled'}
                            {o.notes ? ` · "${o.notes}"` : ''}
                          </div>
                        </td>
                        <td><span className={statusBadgeClass(o.status)}>{o.status}</span></td>
                        <td>
                          <div className="sr-actions-row">
                            <input
                              type="number"
                              step="0.01"
                              min="0"
                              placeholder="₹ amt"
                              style={{ width: 88, minHeight: 34 }}
                              value={orderAmtDraft[o.id] ?? ''}
                              onChange={(e) => setOrderAmtDraft({ ...orderAmtDraft, [o.id]: e.target.value })}
                            />
                            {o.status === 'pending' && (
                              <button
                                type="button"
                                className="sr-btn sr-btn-primary sr-btn-sm"
                                onClick={() => runAction(`conf-${o.id}`, () => apiPost(`/api/manager/orders/${o.id}/confirm`, {
                                  amount: Number(orderAmtDraft[o.id] || o.total_amount || 0),
                                }))}
                              >
                                {t('confirm_bill')}
                              </button>
                            )}
                            <select
                              style={{ width: 130, minHeight: 34 }}
                              aria-label={`Status for order #${o.id}`}
                              value={orderStatusDraft[o.id] ?? o.status}
                              onChange={(e) => setOrderStatusDraft({ ...orderStatusDraft, [o.id]: e.target.value })}
                            >
                              {(data.order_statuses || ['pending', 'confirmed', 'accepted', 'preparing', 'ready', 'delivered', 'cancelled']).map((st) => (
                                <option key={st} value={st}>{st[0].toUpperCase() + st.slice(1)}</option>
                              ))}
                            </select>
                            <button
                              type="button"
                              className="sr-btn sr-btn-outline sr-btn-sm"
                              onClick={() => runAction(`stat-${o.id}`, () => apiPost(`/api/manager/orders/${o.id}/status`, {
                                status: orderStatusDraft[o.id] ?? o.status,
                                amount: orderAmtDraft[o.id] !== '' ? Number(orderAmtDraft[o.id]) : undefined,
                              }))}
                            >
                              {t('update_status')}
                            </button>
                          </div>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
            <Pagination page={ordersPage} pageSize={10} totalItems={(data.orders || []).length} onPageChange={setOrdersPage} />
          </section>

          {/* Daily Meal Khata (Paginated + Accessible 30x30px cancel X buttons) */}
          <section id="sec-mgr-khata" className="sr-card">
            <div className="sr-card-header">
              <h2 className="sr-card-title">{t('khata')}</h2>
              <span className="sr-pill">Grand Total: {formatInr(data.khata.grand_total)}</span>
            </div>
            <div className="sr-table-wrap">
              <table className="sr-table">
                <thead>
                  <tr>
                    <th>{t('date')}</th>
                    {(data.customers || []).map((c) => <th key={c}>{c}</th>)}
                    <th>{t('day_total')}</th>
                  </tr>
                </thead>
                <tbody>
                  {khataSlice.length === 0 ? (
                    <tr><td colSpan={(data.customers || []).length + 2} className="sr-muted" style={{ textAlign: 'center' }}>{t('no_meals_found')}</td></tr>
                  ) : (
                    khataSlice.map((day) => (
                      <tr key={day.meal_date}>
                        <td style={{ whiteSpace: 'nowrap', fontWeight: 700 }}>{day.display_date}</td>
                        {(data.customers || []).map((c) => {
                          const entry = day.customers?.[c];
                          const slots = ['morning', 'noon', 'night'].filter((s) => entry?.slots?.[s]?.id);
                          return (
                            <td key={c} style={{ minWidth: 145 }}>
                              {slots.length === 0 ? <span className="sr-muted">—</span> : (
                                <div className="sr-stack" style={{ gap: 4 }}>
                                  {slots.map((s) => {
                                    const item = entry.slots[s];
                                    return (
                                      <div key={s} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 4 }}>
                                        <span className="sr-small">
                                          <strong>{slotLabel(s, lang)[0]}:</strong> {formatInr(item.amount)}
                                          {item.item_name ? ` (${item.item_name})` : ''}
                                        </span>
                                        <button
                                          type="button"
                                          className="sr-cancel-btn"
                                          aria-label={`Cancel ${s} meal for ${c} on ${day.display_date}`}
                                          title={`Cancel ${s} meal`}
                                          onClick={() => handleCancelMealEntry(item.id, c, s, day.display_date)}
                                        >
                                          ×
                                        </button>
                                      </div>
                                    );
                                  })}
                                </div>
                              )}
                            </td>
                          );
                        })}
                        <td><strong>{formatInr(day.day_total)}</strong></td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
            <Pagination page={khataPage} pageSize={10} totalItems={(data.khata.days || []).length} onPageChange={setKhataPage} />
          </section>

          {/* Payments & Balances */}
          <section id="sec-mgr-payments" className="sr-grid-2">
            <div className="sr-card sr-stack">
              <h2 className="sr-card-title">{t('record_payment')}</h2>
              <form className="sr-stack" onSubmit={handleSavePayment}>
                <div className="sr-form-grid">
                  <label className="sr-field">
                    {t('customer_filter')}
                    <select required value={payForm.customer_name} onChange={(e) => setPayForm({ ...payForm, customer_name: e.target.value })}>
                      {(data.customers || []).map((c) => <option key={c} value={c}>{c}</option>)}
                    </select>
                  </label>
                  <label className="sr-field">
                    {t('amount')} (₹)
                    <input type="number" step="0.01" min="1" required value={payForm.amount} onChange={(e) => setPayForm({ ...payForm, amount: e.target.value })} />
                  </label>
                  <label className="sr-field">
                    {t('payment_date')}
                    <input type="date" required value={payForm.payment_date} onChange={(e) => setPayForm({ ...payForm, payment_date: e.target.value })} />
                  </label>
                  <label className="sr-field">
                    {t('payment_method')}
                    <select value={payForm.method} onChange={(e) => setPayForm({ ...payForm, method: e.target.value })}>
                      <option value="UPI">UPI</option>
                      <option value="Cash">Cash</option>
                      <option value="Bank Transfer">Bank Transfer</option>
                    </select>
                  </label>
                </div>
                <label className="sr-field">
                  {t('reference_utr')}
                  <input type="text" value={payForm.reference_no} onChange={(e) => setPayForm({ ...payForm, reference_no: e.target.value })} />
                </label>
                <label className="sr-field">
                  {t('payment_note')}
                  <input type="text" value={payForm.note} onChange={(e) => setPayForm({ ...payForm, note: e.target.value })} />
                </label>
                <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: '0.86rem' }}>
                  <input type="checkbox" checked={payForm.is_advance} onChange={(e) => setPayForm({ ...payForm, is_advance: e.target.checked })} />
                  Mark as advance deposit
                </label>
                <button type="submit" className="sr-btn sr-btn-primary" disabled={busyAction === 'pay'}>
                  {busyAction === 'pay' && <span className="sr-spinner" />}
                  <span>{t('record_payment')}</span>
                </button>
              </form>
            </div>

            <div className="sr-card sr-stack">
              <div className="sr-card-header" style={{ marginBottom: 4 }}>
                <h2 className="sr-card-title">{t('verify_payments')}</h2>
                <span className="sr-pill sr-pill-warn">{data.summary.pending_payments} pending</span>
              </div>
              <div className="sr-table-wrap" style={{ maxHeight: 360, overflowY: 'auto' }}>
                <table className="sr-table">
                  <thead>
                    <tr>
                      <th>Customer</th>
                      <th>{t('amount')}</th>
                      <th>{t('status')}</th>
                      <th>Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(data.recent_payments || []).map((p) => (
                      <tr key={p.id}>
                        <td>
                          <strong>{p.customer_name}</strong>
                          <div className="sr-small sr-muted">{p.payment_date} · {p.method}{p.reference_no ? ` · ${p.reference_no}` : ''}</div>
                        </td>
                        <td><strong>{formatInr(p.amount)}</strong></td>
                        <td><span className={statusBadgeClass(p.status)}>{p.status}</span></td>
                        <td>
                          <div className="sr-actions-row">
                            {p.status === 'pending' && (
                              <>
                                <button type="button" className="sr-btn sr-btn-primary sr-btn-sm" onClick={() => runAction(`ver-${p.id}`, () => apiPost(`/api/manager/payments/${p.id}/verify`))}>
                                  {t('verify')}
                                </button>
                                <button type="button" className="sr-btn sr-btn-danger sr-btn-sm" onClick={() => runAction(`rej-${p.id}`, () => apiPost(`/api/manager/payments/${p.id}/reject`, { reason: 'Could not verify' }))}>
                                  {t('reject')}
                                </button>
                              </>
                            )}
                            {p.status === 'verified' && (
                              <button type="button" className="sr-btn sr-btn-outline sr-btn-sm" onClick={() => {
                                if (window.confirm(`Reverse verified payment #${p.id}?`)) {
                                  runAction(`rev-${p.id}`, () => apiPost(`/api/manager/payments/${p.id}/reverse`, { reason: 'Reversed by manager' }));
                                }
                              }}>
                                {t('reverse')}
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </section>

          {/* Manage Menu */}
          <section id="sec-mgr-menu" className="sr-card sr-stack">
            <h2 className="sr-card-title">{t('manage_menu')}</h2>
            <form className="sr-form-grid" onSubmit={handleAddMenu}>
              <label className="sr-field">
                Dish Name
                <input type="text" required value={menuForm.item_name} onChange={(e) => setMenuForm({ ...menuForm, item_name: e.target.value })} placeholder="e.g. Fish Thali" />
              </label>
              <label className="sr-field">
                Category
                <select value={menuForm.category} onChange={(e) => setMenuForm({ ...menuForm, category: e.target.value })}>
                  {(data.categories || ['Breakfast / Morning', 'Lunch / Noon', 'Dinner / Night', 'Extras / Sides']).map((cat) => (
                    <option key={cat} value={cat}>{cat}</option>
                  ))}
                </select>
              </label>
              <label className="sr-field">
                Price (₹)
                <input type="number" step="0.01" min="0" required value={menuForm.price} onChange={(e) => setMenuForm({ ...menuForm, price: e.target.value })} />
              </label>
              <label className="sr-field">
                Photo (Optional)
                <input type="file" accept="image/*" onChange={(e) => setMenuForm({ ...menuForm, menu_image: e.target.files?.[0] || null })} />
              </label>
              <button type="submit" className="sr-btn sr-btn-accent" disabled={busyAction === 'add-menu'}>
                {t('add_dish')}
              </button>
            </form>

            <div className="sr-table-wrap">
              <table className="sr-table">
                <thead>
                  <tr>
                    <th>Dish</th>
                    <th>Category</th>
                    <th>Price (₹)</th>
                    <th>Available</th>
                    <th></th>
                  </tr>
                </thead>
                <tbody>
                  {(data.menu_catalog || []).map((m) => {
                    const d = menuDrafts[m.id] || { name: m.name, category: m.category, price: String(m.price), is_available: m.is_available === 1 };
                    return (
                      <tr key={m.id}>
                        <td>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                            {m.image_url && <img src={assetUrl(m.image_url)} alt={m.name} style={{ width: 34, height: 34, borderRadius: 6, objectFit: 'cover' }} />}
                            <input type="text" value={d.name} onChange={(e) => setMenuDrafts({ ...menuDrafts, [m.id]: { ...d, name: e.target.value } })} style={{ minHeight: 34 }} />
                          </div>
                        </td>
                        <td>
                          <input type="text" value={d.category} onChange={(e) => setMenuDrafts({ ...menuDrafts, [m.id]: { ...d, category: e.target.value } })} style={{ minHeight: 34 }} />
                        </td>
                        <td>
                          <input type="number" step="0.01" min="0" value={d.price} onChange={(e) => setMenuDrafts({ ...menuDrafts, [m.id]: { ...d, price: e.target.value } })} style={{ width: 90, minHeight: 34 }} />
                        </td>
                        <td>
                          <input type="checkbox" checked={d.is_available} onChange={(e) => setMenuDrafts({ ...menuDrafts, [m.id]: { ...d, is_available: e.target.checked } })} />
                        </td>
                        <td>
                          <button type="button" className="sr-btn sr-btn-primary sr-btn-sm" onClick={() => runAction(`upd-menu-${m.id}`, () => apiPost(`/api/manager/menu/${m.id}/update`, d))}>
                            {t('save')}
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>

          {/* Settings: UPI, Cutoff, Auto-Email, Gemini AI, Gmail SMTP, Sheets Sync, Backups, Link Gmail */}
          <section id="sec-mgr-settings" className="sr-grid-2">
            <div className="sr-card sr-stack">
              <h2 className="sr-card-title">UPI, Cutoff &amp; Email Automation</h2>
              <form className="sr-stack" onSubmit={(e) => { e.preventDefault(); runAction('upi', () => apiPost('/api/manager/settings/upi', upiForm)); }}>
                <div className="sr-form-grid">
                  <label className="sr-field">
                    UPI ID
                    <input type="text" value={upiForm.upi_id} onChange={(e) => setUpiForm({ ...upiForm, upi_id: e.target.value })} placeholder="name@upi" />
                  </label>
                  <label className="sr-field">
                    Payee Name
                    <input type="text" value={upiForm.upi_payee_name} onChange={(e) => setUpiForm({ ...upiForm, upi_payee_name: e.target.value })} />
                  </label>
                </div>
                <button type="submit" className="sr-btn sr-btn-primary sr-btn-sm">Save UPI Settings</button>
              </form>

              <form className="sr-form-grid" onSubmit={(e) => { e.preventDefault(); runAction('cutoff', () => apiPost('/api/manager/settings/cutoff', { order_cutoff_time: cutoffTime })); }}>
                <label className="sr-field">
                  Same-Day Order Cutoff (IST)
                  <input type="time" value={cutoffTime} onChange={(e) => setCutoffTime(e.target.value)} />
                </label>
                <button type="submit" className="sr-btn sr-btn-outline sr-btn-sm">Save Cutoff</button>
              </form>

              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
                <span className="sr-small"><strong>Auto-Email Notifications:</strong> {data.auto_email_enabled ? 'Enabled' : 'Paused'}</span>
                <button type="button" className="sr-btn sr-btn-outline sr-btn-sm" onClick={() => runAction('auto-email', () => apiPost('/api/manager/settings/auto-email', { auto_email_enabled: !data.auto_email_enabled }))}>
                  {data.auto_email_enabled ? 'Pause Emails' : 'Enable Emails'}
                </button>
              </div>
            </div>

            <div className="sr-card sr-stack">
              <h2 className="sr-card-title">Gemini AI &amp; Gmail SMTP</h2>
              <div className="sr-stack" style={{ gap: 8 }}>
                <div className="sr-small">Gemini Key: <strong>{data.gemini_configured ? data.gemini_masked : 'Not configured (Smart Mode)'}</strong></div>
                <div className="sr-actions-row">
                  <input type="password" value={geminiKey} onChange={(e) => setGeminiKey(e.target.value)} placeholder="Paste Gemini API key" style={{ flex: 1 }} />
                  <button type="button" className="sr-btn sr-btn-primary sr-btn-sm" onClick={() => runAction('gem-save', () => apiPost('/api/manager/settings/gemini', { action: 'save', gemini_api_key: geminiKey }))}>Save</button>
                  <button type="button" className="sr-btn sr-btn-outline sr-btn-sm" onClick={() => runAction('gem-test', () => apiPost('/api/manager/settings/gemini', { action: 'test' }))}>Test</button>
                  <button type="button" className="sr-btn sr-btn-danger sr-btn-sm" onClick={() => runAction('gem-clear', () => apiPost('/api/manager/settings/gemini', { action: 'clear' }))}>Clear</button>
                </div>
              </div>

              <hr style={{ border: 'none', borderTop: '1px solid var(--border)' }} />

              <div className="sr-stack" style={{ gap: 8 }}>
                <div className="sr-small">Gmail SMTP: <strong>{data.gmail_configured ? `${data.gmail_sender} (${data.gmail_source})` : 'Not configured'}</strong></div>
                <input type="email" value={gmailForm.gmail_sender_email} onChange={(e) => setGmailForm({ ...gmailForm, gmail_sender_email: e.target.value })} placeholder="sender@example.test" />
                <input type="password" value={gmailForm.gmail_app_password} onChange={(e) => setGmailForm({ ...gmailForm, gmail_app_password: e.target.value })} placeholder="16-char Google App Password" />
                <div className="sr-actions-row">
                  <button type="button" className="sr-btn sr-btn-primary sr-btn-sm" onClick={() => runAction('gm-save', () => apiPost('/api/manager/settings/gmail', { action: 'save', ...gmailForm }))}>Save SMTP</button>
                  <button type="button" className="sr-btn sr-btn-outline sr-btn-sm" onClick={() => runAction('gm-test', () => apiPost('/api/manager/settings/gmail', { action: 'test', test_recipient: gmailForm.test_recipient || gmailForm.gmail_sender_email }))}>Send Test</button>
                  <button type="button" className="sr-btn sr-btn-danger sr-btn-sm" onClick={() => runAction('gm-clear', () => apiPost('/api/manager/settings/gmail', { action: 'clear' }))}>Clear</button>
                </div>
              </div>
            </div>

            <div className="sr-card sr-stack">
              <h2 className="sr-card-title">Google Sheets Sync &amp; Backups</h2>
              <div className="sr-small sr-muted">Driver: <strong>{data.sync_driver}</strong> · Retry Queue: <strong>{data.retry_pending_count}</strong></div>
              <div className="sr-actions-row">
                <button type="button" className="sr-btn sr-btn-primary sr-btn-sm" onClick={() => runAction('sync', () => apiPost('/api/manager/sync'))}>{t('sync_sheet')}</button>
                <button type="button" className="sr-btn sr-btn-outline sr-btn-sm" onClick={() => runAction('retry', () => apiPost('/api/manager/sync/retry'))}>Process Retry Queue</button>
                <button type="button" className="sr-btn sr-btn-outline sr-btn-sm" onClick={handleReconcile}>Reconcile Report</button>
              </div>
              {reconcileReport && (
                <pre style={{ fontSize: '0.75rem', background: 'var(--surface-alt)', padding: 10, borderRadius: 8, overflowX: 'auto' }}>
                  {JSON.stringify(reconcileReport, null, 2)}
                </pre>
              )}

              <hr style={{ border: 'none', borderTop: '1px solid var(--border)' }} />

              <div className="sr-actions-row">
                <button type="button" className="sr-btn sr-btn-accent sr-btn-sm" onClick={() => runAction('bak', () => apiPost('/api/manager/backups/create'))}>
                  Create SQLite Backup
                </button>
              </div>
              <div className="sr-stack" style={{ gap: 6, maxHeight: 200, overflowY: 'auto' }}>
                {(data.backups || []).map((b) => (
                  <div key={b.filename} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, padding: 8, background: 'var(--surface-alt)', borderRadius: 8, fontSize: '0.8rem' }}>
                    <span style={{ wordBreak: 'break-all' }}>{b.filename}</span>
                    <div className="sr-actions-row">
                      <a href={`/api/manager/backups/download/${encodeURIComponent(b.filename)}`} className="sr-btn sr-btn-outline sr-btn-sm">Download</a>
                      <button type="button" className="sr-btn sr-btn-danger sr-btn-sm" onClick={() => {
                        if (window.confirm(`Restore database from ${b.filename}?`)) {
                          runAction(`res-${b.filename}`, () => apiPost('/api/manager/backups/restore', { filename: b.filename }));
                        }
                      }}>Restore</button>
                    </div>
                  </div>
                ))}
              </div>
            </div>

            <div className="sr-card sr-stack">
              <h2 className="sr-card-title">Link Account Gmail Addresses</h2>
              <div className="sr-table-wrap" style={{ maxHeight: 320, overflowY: 'auto' }}>
                <table className="sr-table">
                  <thead>
                    <tr><th>Account</th><th>Gmail</th><th></th></tr>
                  </thead>
                  <tbody>
                    {(data.managed_accounts || []).map((acc) => (
                      <tr key={acc.username}>
                        <td>
                          <strong>{acc.full_name}</strong>
                          <div className="sr-small sr-muted">@{acc.username} · {acc.role}</div>
                        </td>
                        <td>
                          <input
                            type="email"
                            value={emailDrafts[acc.username] ?? ''}
                            onChange={(e) => setEmailDrafts({ ...emailDrafts, [acc.username]: e.target.value })}
                            placeholder="user@example.test"
                            style={{ minHeight: 34 }}
                          />
                        </td>
                        <td>
                          <button type="button" className="sr-btn sr-btn-primary sr-btn-sm" onClick={() => runAction(`em-${acc.username}`, () => apiPost('/api/manager/users/email', { username: acc.username, email: emailDrafts[acc.username] || '' }))}>
                            {t('save')}
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </section>

          <FloatingAiAssistant
            endpoint="/api/manager/assistant"
            title="Manager Copilot"
            greeting="Hi Manager! Ask for today's revenue, dues summary, or say 'Log ₹60 chicken noon for DemoAlpha today' (I'll ask before saving)."
            placeholder="Ask revenue, dues, or log a meal..."
            onActionDone={() => loadDashboard(filters, false)}
            quickPrompts={["Today's summary", 'Who has dues?', 'Monthly profit']}
          />
        </>
      )}
    </ShellLayout>
  );
}
