import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Bell,
  Bot,
  CalendarDays,
  CreditCard,
  Download,
  FileText,
  Home,
  Receipt,
  Star,
  User,
  UtensilsCrossed,
  X,
} from 'lucide-react';
import { apiGet, apiPost, apiPostForm, assetUrl, formatInr } from '../api';
import { AiChatPanel, FloatingAiAssistant } from '../components/AiWidget';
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

export default function CustomerDashboard() {
  const { user, addToast, refreshSession, logoutAll, t, lang } = useApp();

  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [filtering, setFiltering] = useState(false);
  const [error, setError] = useState('');

  // Filter state
  const [month, setMonth] = useState('all');
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [searchQ, setSearchQ] = useState('');

  // Pagination
  const [ordersPage, setOrdersPage] = useState(1);
  const [mealsPage, setMealsPage] = useState(1);

  // Modals
  const [showProfile, setShowProfile] = useState(false);
  const [showNotifs, setShowNotifs] = useState(false);

  // Order form
  const [orderForm, setOrderForm] = useState({
    order_date: '',
    slot: 'noon',
    item_name: '',
    quantity: 1,
    notes: '',
  });
  const [orderBusy, setOrderBusy] = useState(false);

  // Payment form
  const [payForm, setPayForm] = useState({
    amount: '',
    payment_date: '',
    method: 'Cash',
    reference_no: '',
    note: '',
    screenshot: null,
  });
  const [payBusy, setPayBusy] = useState(false);

  // Review form
  const [reviewForm, setReviewForm] = useState({ item_name: '', rating: 5, comment: '' });
  const [reviewBusy, setReviewBusy] = useState(false);

  // Profile & password forms
  const [profileForm, setProfileForm] = useState({ full_name: '', phone: '', email: '', avatar: null });
  const [pwForm, setPwForm] = useState({ current_password: '', new_password: '' });
  const [profileBusy, setProfileBusy] = useState(false);

  const loadDashboard = useCallback(async (opts = {}, isFilterAction = false) => {
    const m = opts.month ?? month;
    const sd = opts.startDate ?? startDate;
    const ed = opts.endDate ?? endDate;
    const q = opts.searchQ ?? searchQ;
    const params = new URLSearchParams();
    if (m) params.set('month', m);
    if (sd) params.set('start_date', sd);
    if (ed) params.set('end_date', ed);
    if (q) params.set('q', q);

    if (isFilterAction) setFiltering(true);
    else if (!data) setLoading(true);
    setError('');
    try {
      const resp = await apiGet(`/api/customer/dashboard?${params.toString()}`);
      setData(resp);
      setOrderForm((prev) => {
        const firstAvailable = resp.menu_catalog?.find((x) => x.is_available === 1) || resp.menu_catalog?.[0];
        return {
          ...prev,
          order_date: prev.order_date || resp.today_iso,
          item_name: prev.item_name || firstAvailable?.name || '',
          slot: prev.item_name ? prev.slot : (firstAvailable?.default_slot || 'noon'),
        };
      });
      setPayForm((prev) => ({
        ...prev,
        payment_date: prev.payment_date || resp.today_iso,
        // Fix #7: default to Cash when no UPI QR/ID is configured
        method: prev.amount ? prev.method : (resp.upi_id ? 'UPI' : 'Cash'),
        amount: prev.amount || (resp.balance_due > 0 ? String(resp.balance_due) : ''),
      }));
      setReviewForm((prev) => ({ ...prev, item_name: prev.item_name || resp.menu_items?.[0] || '' }));
      setProfileForm((prev) => ({
        ...prev,
        full_name: resp.user?.full_name || '',
        phone: resp.user?.phone || '',
        email: resp.user?.email || '',
      }));
      if (isFilterAction) setMealsPage(1);
    } catch (err) {
      setError(err.message);
      addToast(err.message, 'error');
    } finally {
      setLoading(false);
      setFiltering(false);
    }
  }, [month, startDate, endDate, searchQ, data, addToast]);

  useEffect(() => {
    loadDashboard({}, false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Fix #1: Sync Meal Slot automatically from menu dish category
  const selectDishWithSlotSync = (dishName, shouldScroll = false) => {
    const found = data?.menu_catalog?.find((m) => m.name === dishName);
    setOrderForm((prev) => ({
      ...prev,
      item_name: dishName,
      slot: found?.default_slot || prev.slot,
    }));
    if (shouldScroll) {
      const el = document.getElementById('sec-order');
      if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  };

  const selectedMenuItem = useMemo(
    () => data?.menu_catalog?.find((m) => m.name === orderForm.item_name) || null,
    [data, orderForm.item_name]
  );

  const handlePlaceOrder = async (e) => {
    e.preventDefault();
    if (!orderForm.item_name) return;
    setOrderBusy(true);
    try {
      const resp = await apiPost('/api/customer/orders', {
        ...orderForm,
        quantity: Number(orderForm.quantity),
        idempotency_key: `ord-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      });
      addToast(resp.message, 'success');
      setOrderForm((prev) => ({ ...prev, quantity: 1, notes: '' }));
      setOrdersPage(1);
      await loadDashboard({}, false);
    } catch (err) {
      addToast(err.message, 'error');
    } finally {
      setOrderBusy(false);
    }
  };

  const handleCancelOrder = async (orderId) => {
    if (!window.confirm(`Cancel order #${orderId}?`)) return;
    try {
      const resp = await apiPost(`/api/customer/orders/${orderId}/cancel`);
      addToast(resp.message, 'success');
      await loadDashboard({}, false);
    } catch (err) {
      addToast(err.message, 'error');
    }
  };

  const handleSubmitPayment = async (e) => {
    e.preventDefault();
    setPayBusy(true);
    try {
      const fd = new FormData();
      fd.append('amount', payForm.amount);
      fd.append('payment_date', payForm.payment_date || data.today_iso);
      fd.append('method', payForm.method);
      fd.append('reference_no', payForm.reference_no);
      fd.append('note', payForm.note);
      if (payForm.screenshot) fd.append('screenshot', payForm.screenshot);
      const resp = await apiPostForm('/api/customer/payments/submit', fd);
      addToast(resp.message, 'success');
      setPayForm((prev) => ({ ...prev, reference_no: '', note: '', screenshot: null }));
      await loadDashboard({}, false);
    } catch (err) {
      addToast(err.message, 'error');
    } finally {
      setPayBusy(false);
    }
  };

  const handleSubmitReview = async (e) => {
    e.preventDefault();
    setReviewBusy(true);
    try {
      const resp = await apiPost('/api/customer/reviews', {
        ...reviewForm,
        rating: Number(reviewForm.rating),
      });
      addToast(resp.message, 'success');
      setReviewForm((prev) => ({ ...prev, comment: '' }));
      await loadDashboard({}, false);
    } catch (err) {
      addToast(err.message, 'error');
    } finally {
      setReviewBusy(false);
    }
  };

  const handleSaveProfile = async (e) => {
    e.preventDefault();
    setProfileBusy(true);
    try {
      const fd = new FormData();
      fd.append('full_name', profileForm.full_name);
      fd.append('phone', profileForm.phone);
      fd.append('email', profileForm.email);
      if (profileForm.avatar) fd.append('avatar', profileForm.avatar);
      const resp = await apiPostForm('/api/customer/profile/update', fd);
      addToast(resp.message, 'success');
      await refreshSession();
      await loadDashboard({}, false);
      setShowProfile(false);
    } catch (err) {
      addToast(err.message, 'error');
    } finally {
      setProfileBusy(false);
    }
  };

  const handleChangePassword = async (e) => {
    e.preventDefault();
    setProfileBusy(true);
    try {
      const resp = await apiPost('/api/customer/password/change', pwForm);
      addToast(resp.message, 'success');
      setPwForm({ current_password: '', new_password: '' });
    } catch (err) {
      addToast(err.message, 'error');
    } finally {
      setProfileBusy(false);
    }
  };

  const handleMarkNotifsRead = async () => {
    try {
      const resp = await apiPost('/api/customer/notifications/read');
      addToast(resp.message, 'success');
      await loadDashboard({}, false);
    } catch (err) {
      addToast(err.message, 'error');
    }
  };

  const navItems = [
    { key: 'overview', label: t('dashboard'), icon: Home, to: '#sec-overview' },
    { key: 'order', label: t('order_food'), icon: UtensilsCrossed, to: '#sec-order' },
    { key: 'meals', label: t('my_meals'), icon: FileText, to: '#sec-meals' },
    { key: 'calendar', label: t('calendar'), icon: CalendarDays, to: '#sec-calendar' },
    { key: 'bills', label: t('bills_invoices'), icon: Receipt, to: '#sec-bills' },
    { key: 'payments', label: t('payments'), icon: CreditCard, to: '#sec-payments' },
    { key: 'assistant', label: t('ai_assistant'), icon: Bot, to: '#sec-assistant' },
    { key: 'profile', label: t('profile'), icon: User, onClick: () => setShowProfile(true) },
  ];

  const mobileNavItems = [
    { key: 'home', label: t('dashboard'), icon: Home, to: '#sec-overview' },
    { key: 'order', label: t('order_food'), icon: UtensilsCrossed, to: '#sec-order' },
    { key: 'bills', label: t('bills_invoices'), icon: Receipt, to: '#sec-bills' },
    { key: 'ai', label: 'AI', icon: Bot, to: '#sec-assistant' },
  ];

  const ordersSlice = useMemo(() => {
    const all = data?.customer_orders || [];
    const start = (ordersPage - 1) * 8;
    return all.slice(start, start + 8);
  }, [data, ordersPage]);

  const mealsSlice = useMemo(() => {
    const all = data?.khata?.days || [];
    const start = (mealsPage - 1) * 10;
    return all.slice(start, start + 10);
  }, [data, mealsPage]);

  const customerName = data?.user?.full_name || user?.full_name || '';

  return (
    <ShellLayout
      title={data ? `${customerName} — ${t('customer_portal')}` : t('customer_portal')}
      eyebrow={t('brand')}
      navItems={navItems}
      mobileNavItems={mobileNavItems}
      headerExtra={
        <>
          <button
            type="button"
            className="sr-btn sr-btn-outline sr-btn-sm"
            onClick={() => setShowNotifs(true)}
            aria-label={t('notifications')}
          >
            <Bell size={15} />
            {(data?.unread_notif_count || 0) > 0 && (
              <span className="sr-pill sr-pill-accent" style={{ padding: '1px 7px' }}>
                {data.unread_notif_count}
              </span>
            )}
          </button>
          <button
            type="button"
            className="sr-btn sr-btn-outline sr-btn-sm"
            onClick={() => setShowProfile(true)}
          >
            <User size={15} />
            <span>{t('profile')}</span>
          </button>
        </>
      }
    >
      {loading && (
        <div className="sr-page-loader">
          <span className="sr-spinner" style={{ width: 28, height: 28 }} />
          <span>{t('loading')}</span>
        </div>
      )}

      {!loading && error && !data && (
        <div className="sr-alert sr-alert-error">{error}</div>
      )}

      {data && (
        <>
          {/* KPIs */}
          <section id="sec-overview" className="sr-stack">
            <div className="sr-kpi-grid">
              <div className="sr-kpi">
                <div className="sr-kpi-label">{t('todays_meals')}</div>
                <div className="sr-kpi-value">
                  {data.today_meals.length > 0
                    ? formatInr(data.today_meals.reduce((s, m) => s + Number(m.amount || 0), 0))
                    : '₹0'}
                </div>
                <div className="sr-kpi-sub">
                  {data.today_meals.length > 0
                    ? data.today_meals.map((m) => `${slotLabel(m.slot, lang)}: ${m.item_name || formatInr(m.amount)}`).join(', ')
                    : t('no_meal_today')}
                </div>
              </div>
              <div className="sr-kpi sr-kpi-accent">
                <div className="sr-kpi-label">{t('this_month_bill')}</div>
                <div className="sr-kpi-value">{formatInr(data.current_month_bill)}</div>
                <div className="sr-kpi-sub">{data.current_month_label}</div>
              </div>
              <div className="sr-kpi">
                <div className="sr-kpi-label">{t('all_time_billed')}</div>
                <div className="sr-kpi-value">{formatInr(data.all_time_total)}</div>
                <div className="sr-kpi-sub">{data.total_meals_consumed} {t('meals_eaten')}</div>
              </div>
              <div className="sr-kpi sr-kpi-success">
                <div className="sr-kpi-label">{t('total_paid')}</div>
                <div className="sr-kpi-value">{formatInr(data.total_paid)}</div>
              </div>
              <div className={`sr-kpi ${data.balance_due > 0 ? 'sr-kpi-danger' : 'sr-kpi-success'}`}>
                <div className="sr-kpi-label">{t('balance_due')}</div>
                <div className="sr-kpi-value">{formatInr(data.balance_due)}</div>
              </div>
              <div className="sr-kpi sr-kpi-success">
                <div className="sr-kpi-label">{t('advance_credit')}</div>
                <div className="sr-kpi-value">{formatInr(data.advance_credit)}</div>
              </div>
              <div className="sr-kpi">
                <div className="sr-kpi-label">{t('pending_orders')}</div>
                <div className="sr-kpi-value">{data.pending_orders_count}</div>
              </div>
            </div>
          </section>

          {/* Order Food + Menu Cards */}
          <section id="sec-order" className="sr-card sr-stack">
            <div className="sr-card-header" style={{ marginBottom: 4 }}>
              <div>
                <h2 className="sr-card-title">{t('place_order')}</h2>
                <p className="sr-muted" style={{ margin: '4px 0 0' }}>
                  {t('order_subtitle')}
                  {data.cutoff_time && ` · ${t('cutoff_note')} ${data.cutoff_time}`}
                </p>
              </div>
            </div>

            <form className="sr-form-grid" onSubmit={handlePlaceOrder}>
              <label className="sr-field">
                {t('order_date')}
                <input
                  type="date"
                  required
                  value={orderForm.order_date}
                  onChange={(e) => setOrderForm({ ...orderForm, order_date: e.target.value })}
                />
              </label>

              <label className="sr-field">
                {t('dish')}
                <select
                  required
                  value={orderForm.item_name}
                  onChange={(e) => selectDishWithSlotSync(e.target.value, false)}
                >
                  {(data.menu_catalog || []).map((item) => (
                    <option key={item.id} value={item.name} disabled={item.is_available === 0}>
                      {item.name} ({item.category}){Number(item.price) > 0 ? ` — ${formatInr(item.price)}` : ''}{item.is_available === 0 ? ` [${t('unavailable')}]` : ''}
                    </option>
                  ))}
                </select>
              </label>

              <label className="sr-field">
                {t('meal_slot')}
                <select
                  value={orderForm.slot}
                  onChange={(e) => setOrderForm({ ...orderForm, slot: e.target.value })}
                >
                  <option value="morning">{t('morning')}</option>
                  <option value="noon">{t('noon')}</option>
                  <option value="night">{t('night')}</option>
                </select>
              </label>

              <label className="sr-field">
                {t('quantity')}
                <input
                  type="number"
                  min={1}
                  max={20}
                  required
                  value={orderForm.quantity}
                  onChange={(e) => setOrderForm({ ...orderForm, quantity: e.target.value })}
                />
              </label>

              <label className="sr-field">
                {t('notes_optional')}
                <input
                  type="text"
                  maxLength={200}
                  value={orderForm.notes}
                  onChange={(e) => setOrderForm({ ...orderForm, notes: e.target.value })}
                  placeholder="Less spicy, extra gravy..."
                />
              </label>

              <button type="submit" className="sr-btn sr-btn-accent" disabled={orderBusy || selectedMenuItem?.is_available === 0}>
                {orderBusy && <span className="sr-spinner" />}
                <span>
                  {t('submit_order')}
                  {selectedMenuItem && Number(selectedMenuItem.price) > 0
                    ? ` (${formatInr(Number(selectedMenuItem.price) * Number(orderForm.quantity || 1))})`
                    : ''}
                </span>
              </button>
            </form>

            <div className="sr-grid-3">
              {(data.menu_catalog || []).map((item) => {
                const r = data.ratings_map?.[item.name];
                return (
                  <div key={item.id} className="sr-food-card">
                    {item.image_url && <img src={assetUrl(item.image_url)} alt={item.name} className="sr-food-img" />}
                    <div>
                      <div style={{ fontWeight: 700 }}>{item.name}</div>
                      <div className="sr-small sr-muted">{item.category} · {slotLabel(item.default_slot, lang)}</div>
                      {r && (
                        <div className="sr-small" style={{ color: '#B45309', display: 'flex', alignItems: 'center', gap: 4, marginTop: 2 }}>
                          <Star size={12} fill="#F59E0B" color="#B45309" />
                          <span>{r.avg} ({r.count})</span>
                        </div>
                      )}
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                      <strong>{Number(item.price) > 0 ? formatInr(item.price) : (data.price_hints?.[item.name] || '—')}</strong>
                      <button
                        type="button"
                        className="sr-btn sr-btn-primary sr-btn-sm"
                        disabled={item.is_available === 0}
                        onClick={() => selectDishWithSlotSync(item.name, true)}
                      >
                        {item.is_available === 0 ? t('unavailable') : t('select_dish')}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </section>

          {/* Order Tracking */}
          <section className="sr-card">
            <div className="sr-card-header">
              <h2 className="sr-card-title">{t('order_tracking')}</h2>
            </div>
            <div className="sr-table-wrap">
              <table className="sr-table">
                <thead>
                  <tr>
                    <th>#</th>
                    <th>{t('date')}</th>
                    <th>{t('meal_slot')}</th>
                    <th>{t('dish')}</th>
                    <th>{t('amount')}</th>
                    <th>{t('status')}</th>
                    <th></th>
                  </tr>
                </thead>
                <tbody>
                  {ordersSlice.length === 0 ? (
                    <tr><td colSpan={7} className="sr-muted" style={{ textAlign: 'center' }}>{t('no_data')}</td></tr>
                  ) : (
                    ordersSlice.map((o) => (
                      <tr key={o.id}>
                        <td>#{o.id}</td>
                        <td>{o.display_date}</td>
                        <td>{slotLabel(o.slot, lang)}</td>
                        <td>{o.item_name} ×{o.quantity}</td>
                        <td>{formatInr(o.total_amount)}</td>
                        <td><span className={statusBadgeClass(o.status)}>{o.status}</span></td>
                        <td>
                          {['pending', 'accepted'].includes(o.status) && (
                            <button type="button" className="sr-btn sr-btn-danger sr-btn-sm" onClick={() => handleCancelOrder(o.id)}>
                              {t('cancel')}
                            </button>
                          )}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
            <Pagination
              page={ordersPage}
              pageSize={8}
              totalItems={(data.customer_orders || []).length}
              onPageChange={setOrdersPage}
            />
          </section>

          {/* Filter & Daily Meal History (AJAX, keeps scroll position) */}
          <section id="sec-meals" className="sr-card sr-stack">
            <div className="sr-card-header" style={{ marginBottom: 4 }}>
              <h2 className="sr-card-title">{t('daily_meal_history')}</h2>
              <a
                className="sr-btn sr-btn-outline sr-btn-sm"
                href={`/api/customer/invoice/pdf?month=${encodeURIComponent(month)}`}
              >
                <Download size={14} />
                <span>{t('download_pdf')}</span>
              </a>
            </div>

            <form
              className="sr-form-grid"
              onSubmit={(e) => {
                e.preventDefault();
                loadDashboard({ month, startDate, endDate, searchQ }, true);
              }}
            >
              <label className="sr-field">
                {t('month')}
                <select value={month} onChange={(e) => setMonth(e.target.value)}>
                  <option value="all">{t('all_months')}</option>
                  {(data.months || []).map((m) => (
                    <option key={m.value} value={m.value}>{m.label}</option>
                  ))}
                </select>
              </label>
              <label className="sr-field">
                {t('from_date')}
                <input type="date" value={startDate} onChange={(e) => setStartDate(e.target.value)} />
              </label>
              <label className="sr-field">
                {t('to_date')}
                <input type="date" value={endDate} onChange={(e) => setEndDate(e.target.value)} />
              </label>
              <label className="sr-field">
                {t('search_dish')}
                <input type="text" value={searchQ} onChange={(e) => setSearchQ(e.target.value)} placeholder="Chicken, Fish, 2026-11..." />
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
                    setMonth('all');
                    setStartDate('');
                    setEndDate('');
                    setSearchQ('');
                    loadDashboard({ month: 'all', startDate: '', endDate: '', searchQ: '' }, true);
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

            <div className="sr-table-wrap">
              <table className="sr-table">
                <thead>
                  <tr>
                    <th>{t('date')}</th>
                    <th>{t('morning')}</th>
                    <th>{t('noon')}</th>
                    <th>{t('night')}</th>
                    <th>{t('day_total')}</th>
                  </tr>
                </thead>
                <tbody>
                  {mealsSlice.length === 0 ? (
                    <tr><td colSpan={5} className="sr-muted" style={{ textAlign: 'center' }}>{t('no_meals_found')}</td></tr>
                  ) : (
                    mealsSlice.map((day) => {
                      const entry = day.customers?.[customerName];
                      const renderSlot = (slot) => {
                        const s = entry?.slots?.[slot];
                        if (!s || (!s.amount && !s.item_name)) return <span className="sr-muted">—</span>;
                        return (
                          <div>
                            <strong>{formatInr(s.amount)}</strong>
                            {s.item_name && <div className="sr-small sr-muted">{s.item_name}</div>}
                          </div>
                        );
                      };
                      return (
                        <tr key={day.meal_date}>
                          <td style={{ whiteSpace: 'nowrap', fontWeight: 600 }}>{day.display_date}</td>
                          <td>{renderSlot('morning')}</td>
                          <td>{renderSlot('noon')}</td>
                          <td>{renderSlot('night')}</td>
                          <td><strong>{formatInr(entry?.total || day.day_total)}</strong></td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
            <Pagination
              page={mealsPage}
              pageSize={10}
              totalItems={(data.khata?.days || []).length}
              onPageChange={setMealsPage}
            />
          </section>

          {/* Calendar & Monthly Bill Summary */}
          <div className="sr-grid-2">
            <section id="sec-calendar" className="sr-card">
              <div className="sr-card-header">
                <h2 className="sr-card-title">{t('calendar')} — {data.cal_month_label}</h2>
              </div>
              <table className="sr-cal-grid">
                <thead>
                  <tr>{['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map((d) => <th key={d}>{d}</th>)}</tr>
                </thead>
                <tbody>
                  {(data.calendar_weeks || []).map((week, wIdx) => (
                    <tr key={wIdx}>
                      {week.map((cell, cIdx) => (
                        <td key={cIdx} className={cell?.has_meal ? 'sr-cal-has-meal' : ''}>
                          {cell ? (
                            <>
                              <div>{cell.day}</div>
                              {cell.has_meal && <div style={{ fontSize: '0.68rem' }}>{formatInr(cell.total)}</div>}
                            </>
                          ) : ''}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>

            <section id="sec-bills" className="sr-card">
              <div className="sr-card-header">
                <h2 className="sr-card-title">{t('month_wise_bill')}</h2>
              </div>
              <div className="sr-table-wrap">
                <table className="sr-table">
                  <thead>
                    <tr>
                      <th>{t('month')}</th>
                      <th>{t('morning')}</th>
                      <th>{t('noon')}</th>
                      <th>{t('night')}</th>
                      <th>Total</th>
                      <th>PDF</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(data.monthly_summary || []).length === 0 ? (
                      <tr><td colSpan={6} className="sr-muted" style={{ textAlign: 'center' }}>{t('no_data')}</td></tr>
                    ) : (
                      data.monthly_summary.map((m) => (
                        <tr key={m.ym}>
                          <td><strong>{m.label}</strong></td>
                          <td>{formatInr(m.morning)}</td>
                          <td>{formatInr(m.noon)}</td>
                          <td>{formatInr(m.night)}</td>
                          <td><strong>{formatInr(m.total)}</strong></td>
                          <td>
                            <a href={`/api/customer/invoice/pdf?month=${encodeURIComponent(m.ym)}`} className="sr-btn sr-btn-outline sr-btn-sm">
                              PDF
                            </a>
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </section>
          </div>

          {/* Payments & Dynamic UPI QR */}
          <section id="sec-payments" className="sr-grid-2">
            <div className="sr-card sr-stack">
              <h2 className="sr-card-title">{t('pay_submit_title')}</h2>

              {data.upi_id ? (
                <div style={{ display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap', padding: 12, borderRadius: 12, background: 'var(--surface-alt)' }}>
                  {data.upi_qr && <img src={data.upi_qr} alt="UPI QR" style={{ width: 120, height: 120, borderRadius: 10, background: '#fff', padding: 4 }} />}
                  <div className="sr-stack" style={{ gap: 6 }}>
                    <strong>{t('scan_upi_qr')}</strong>
                    <div className="sr-small sr-muted">UPI ID: <code>{data.upi_id}</code> · {formatInr(data.qr_amount)}</div>
                    {data.upi_link && (
                      <a href={data.upi_link} className="sr-btn sr-btn-accent sr-btn-sm">{t('open_upi_app')}</a>
                    )}
                  </div>
                </div>
              ) : (
                <div className="sr-alert sr-alert-info">{t('upi_no_qr_hint')}</div>
              )}

              <form className="sr-stack" onSubmit={handleSubmitPayment}>
                <div className="sr-form-grid">
                  <label className="sr-field">
                    {t('amount')} (₹)
                    <input type="number" step="0.01" min="1" required value={payForm.amount} onChange={(e) => setPayForm({ ...payForm, amount: e.target.value })} />
                  </label>
                  <label className="sr-field">
                    {t('payment_date')}
                    <input type="date" required value={payForm.payment_date} onChange={(e) => setPayForm({ ...payForm, payment_date: e.target.value })} />
                  </label>
                </div>
                <label className="sr-field">
                  {t('payment_method')}
                  <select value={payForm.method} onChange={(e) => setPayForm({ ...payForm, method: e.target.value })}>
                    <option value="Cash">Cash</option>
                    <option value="UPI">{data.upi_id ? 'UPI' : t('upi_not_configured')}</option>
                    <option value="Bank Transfer">Bank Transfer</option>
                  </select>
                </label>
                <label className="sr-field">
                  {t('reference_utr')}
                  <input type="text" required value={payForm.reference_no} onChange={(e) => setPayForm({ ...payForm, reference_no: e.target.value })} placeholder="UTR / Cash receipt ref" />
                </label>
                <label className="sr-field">
                  {t('payment_note')}
                  <input type="text" maxLength={120} value={payForm.note} onChange={(e) => setPayForm({ ...payForm, note: e.target.value })} />
                </label>
                <label className="sr-field">
                  {t('screenshot_optional')}
                  <input type="file" accept="image/*" onChange={(e) => setPayForm({ ...payForm, screenshot: e.target.files?.[0] || null })} />
                </label>
                <button type="submit" className="sr-btn sr-btn-primary" disabled={payBusy}>
                  {payBusy && <span className="sr-spinner" />}
                  <span>{t('submit_payment')}</span>
                </button>
              </form>
            </div>

            <div className="sr-card sr-stack">
              <h2 className="sr-card-title">{t('payment_history')}</h2>
              <div className="sr-table-wrap">
                <table className="sr-table">
                  <thead>
                    <tr>
                      <th>{t('date')}</th>
                      <th>{t('amount')}</th>
                      <th>Method</th>
                      <th>{t('status')}</th>
                      <th>PDF</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(data.customer_payments || []).length === 0 ? (
                      <tr><td colSpan={5} className="sr-muted" style={{ textAlign: 'center' }}>{t('no_data')}</td></tr>
                    ) : (
                      data.customer_payments.map((p) => (
                        <tr key={p.id}>
                          <td>{p.display_date}</td>
                          <td><strong>{formatInr(p.amount)}</strong></td>
                          <td>
                            <div>{p.method}</div>
                            {p.reference_no && <div className="sr-small sr-muted">{p.reference_no}</div>}
                          </td>
                          <td><span className={statusBadgeClass(p.status)}>{p.status}</span></td>
                          <td>
                            {p.status === 'verified' ? (
                              <a href={`/api/customer/payments/${p.id}/receipt.pdf`} className="sr-btn sr-btn-outline sr-btn-sm">
                                {t('download_receipt')}
                              </a>
                            ) : '—'}
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          </section>

          {/* Inline AI Assistant & Dish Rating */}
          <div className="sr-grid-2">
            <section id="sec-assistant" className="sr-card sr-stack">
              <div className="sr-card-header" style={{ marginBottom: 4 }}>
                <h2 className="sr-card-title">{t('ai_assistant')}</h2>
                <span className="sr-pill">{t('brand_bn')}</span>
              </div>
              <AiChatPanel
                endpoint="/api/customer/assistant"
                greeting={t('ai_greeting_customer')}
                placeholder={t('ask_placeholder')}
                onActionDone={() => loadDashboard({}, false)}
                quickPrompts={['What is my current bill?', 'What did I eat yesterday?', 'Show menu prices']}
              />
            </section>

            <section className="sr-card sr-stack">
              <h2 className="sr-card-title">{t('rate_dish')}</h2>
              <form className="sr-stack" onSubmit={handleSubmitReview}>
                <div className="sr-form-grid">
                  <label className="sr-field">
                    {t('dish')}
                    <select value={reviewForm.item_name} onChange={(e) => setReviewForm({ ...reviewForm, item_name: e.target.value })}>
                      {(data.menu_items || []).map((name) => <option key={name} value={name}>{name}</option>)}
                    </select>
                  </label>
                  <label className="sr-field">
                    {t('rating')}
                    <select value={reviewForm.rating} onChange={(e) => setReviewForm({ ...reviewForm, rating: e.target.value })}>
                      {[5, 4, 3, 2, 1].map((n) => <option key={n} value={n}>{n} ★</option>)}
                    </select>
                  </label>
                </div>
                <label className="sr-field">
                  {t('comment_optional')}
                  <textarea rows={2} maxLength={240} value={reviewForm.comment} onChange={(e) => setReviewForm({ ...reviewForm, comment: e.target.value })} placeholder="Share your feedback..." />
                </label>
                <button type="submit" className="sr-btn sr-btn-primary" disabled={reviewBusy}>
                  {reviewBusy && <span className="sr-spinner" />}
                  <span>{t('submit_review')}</span>
                </button>
              </form>

              {(data.reviews || []).length > 0 && (
                <div className="sr-stack" style={{ gap: 6 }}>
                  {data.reviews.slice(0, 4).map((r) => (
                    <div key={r.id} style={{ padding: 8, borderRadius: 8, background: 'var(--surface-alt)', fontSize: '0.84rem' }}>
                      <strong>{r.item_name}</strong> · <span style={{ color: '#B45309' }}>{'★'.repeat(r.rating)}</span>
                      {r.comment && <div className="sr-muted">{r.comment}</div>}
                    </div>
                  ))}
                </div>
              )}
            </section>
          </div>

          {/* Floating AI Drawer — hidden automatically when #sec-assistant is in view */}
          <FloatingAiAssistant
            endpoint="/api/customer/assistant"
            title={t('ai_assistant')}
            greeting={t('ai_greeting_customer')}
            placeholder={t('ask_placeholder')}
            observeSelector="#sec-assistant"
            onActionDone={() => loadDashboard({}, false)}
            quickPrompts={['What is my current bill?', 'What did I eat yesterday?']}
          />
        </>
      )}

      {/* Profile Modal */}
      {showProfile && (
        <div className="sr-modal-backdrop" onClick={() => setShowProfile(false)}>
          <div className="sr-modal-panel sr-stack" onClick={(e) => e.stopPropagation()}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <h2 className="sr-card-title">{t('edit_profile')}</h2>
              <button type="button" className="sr-btn sr-btn-outline sr-btn-sm" onClick={() => setShowProfile(false)} aria-label="Close">
                <X size={16} />
              </button>
            </div>
            <form className="sr-stack" onSubmit={handleSaveProfile}>
              <label className="sr-field">
                {t('full_name')}
                <input type="text" required value={profileForm.full_name} onChange={(e) => setProfileForm({ ...profileForm, full_name: e.target.value })} />
              </label>
              <label className="sr-field">
                {t('phone')}
                <input type="tel" value={profileForm.phone} onChange={(e) => setProfileForm({ ...profileForm, phone: e.target.value })} />
              </label>
              <label className="sr-field">
                {t('email_gmail')}
                <input type="email" value={profileForm.email} onChange={(e) => setProfileForm({ ...profileForm, email: e.target.value })} />
              </label>
              <label className="sr-field">
                {t('avatar_optional')}
                <input type="file" accept="image/*" onChange={(e) => setProfileForm({ ...profileForm, avatar: e.target.files?.[0] || null })} />
              </label>
              <button type="submit" className="sr-btn sr-btn-primary" disabled={profileBusy}>{t('save_profile')}</button>
            </form>

            <hr style={{ border: 'none', borderTop: '1px solid var(--border)' }} />

            <form className="sr-stack" onSubmit={handleChangePassword}>
              <h3 className="sr-card-title" style={{ fontSize: '1rem' }}>{t('change_password')}</h3>
              <label className="sr-field">
                {t('current_password')}
                <input type="password" required value={pwForm.current_password} onChange={(e) => setPwForm({ ...pwForm, current_password: e.target.value })} />
              </label>
              <label className="sr-field">
                {t('new_password')}
                <input type="password" required minLength={6} value={pwForm.new_password} onChange={(e) => setPwForm({ ...pwForm, new_password: e.target.value })} />
              </label>
              <button type="submit" className="sr-btn sr-btn-accent" disabled={profileBusy}>{t('change_password')}</button>
            </form>

            <button type="button" className="sr-btn sr-btn-danger" onClick={logoutAll}>
              {t('logout_all')}
            </button>
          </div>
        </div>
      )}

      {/* Notifications Modal */}
      {showNotifs && (
        <div className="sr-modal-backdrop" onClick={() => setShowNotifs(false)}>
          <div className="sr-modal-panel sr-stack" onClick={(e) => e.stopPropagation()}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <h2 className="sr-card-title">{t('notifications')}</h2>
              <div className="sr-actions-row">
                <button type="button" className="sr-btn sr-btn-outline sr-btn-sm" onClick={handleMarkNotifsRead}>
                  {t('mark_all_read')}
                </button>
                <button type="button" className="sr-btn sr-btn-outline sr-btn-sm" onClick={() => setShowNotifs(false)} aria-label="Close">
                  <X size={16} />
                </button>
              </div>
            </div>
            {(data?.notifications || []).length === 0 ? (
              <p className="sr-muted">{t('no_notifications')}</p>
            ) : (
              data.notifications.map((n) => (
                <div key={n.id} style={{ padding: 10, borderRadius: 10, background: n.is_read ? 'var(--surface-alt)' : 'var(--primary-tint)' }}>
                  <div style={{ fontWeight: 700, fontSize: '0.88rem' }}>{n.title}</div>
                  <div className="sr-small">{n.message}</div>
                  <div className="sr-small sr-muted">{n.created_at}</div>
                </div>
              ))
            )}
          </div>
        </div>
      )}
    </ShellLayout>
  );
}
