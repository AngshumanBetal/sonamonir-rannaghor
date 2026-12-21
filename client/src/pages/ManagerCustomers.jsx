import { useCallback, useEffect, useState } from 'react';
import { ClipboardList, Eye, Home, Mail, MessageCircle, Users, Wallet, X } from 'lucide-react';
import { apiGet, apiPost, formatInr } from '../api';
import ShellLayout from '../components/ShellLayout';
import { useApp } from '../context/AppContext';

export default function ManagerCustomers() {
  const { addToast, t } = useApp();
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [selectedName, setSelectedName] = useState('');
  const [billingMonth, setBillingMonth] = useState('');
  const [busy, setBusy] = useState(false);

  const [newCust, setNewCust] = useState({
    full_name: '',
    username: '',
    email: '',
    phone: '',
    password: '',
    opening_due: 0,
    opening_advance: 0,
    notes: '',
  });
  const [previewModal, setPreviewModal] = useState(null);

  const load = useCallback(async (q = search, cust = selectedName) => {
    if (!data) setLoading(true);
    try {
      const params = new URLSearchParams();
      if (q) params.set('q', q);
      if (cust) params.set('customer', cust);
      const resp = await apiGet(`/api/manager/customers?${params.toString()}`);
      setData(resp);
      setBillingMonth((prev) => prev || resp.current_ym);
    } catch (err) {
      addToast(err.message, 'error');
    } finally {
      setLoading(false);
    }
  }, [search, selectedName, data, addToast]);

  useEffect(() => {
    load('', '');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleAdd = async (e) => {
    e.preventDefault();
    setBusy(true);
    try {
      const resp = await apiPost('/api/manager/customers', { action: 'add', ...newCust });
      addToast(resp.message, 'success');
      setNewCust({ full_name: '', username: '', email: '', phone: '', password: '', opening_due: 0, opening_advance: 0, notes: '' });
      await load();
    } catch (err) {
      addToast(err.message, 'error');
    } finally {
      setBusy(false);
    }
  };

  const handleToggleActive = async (cust) => {
    if (!cust.user_id) return;
    try {
      const resp = await apiPost('/api/manager/customers', { action: 'toggle_active', user_id: cust.user_id });
      addToast(resp.message, 'success');
      await load();
    } catch (err) {
      addToast(err.message, 'error');
    }
  };

  const handleGenerateBills = async () => {
    setBusy(true);
    try {
      const resp = await apiPost('/api/manager/bills/generate', { billing_month: billingMonth });
      addToast(resp.message, 'success');
    } catch (err) {
      addToast(err.message, 'error');
    } finally {
      setBusy(false);
    }
  };

  const handlePreviewBill = async (custName) => {
    try {
      const resp = await apiGet(`/api/manager/bills/preview?customer_name=${encodeURIComponent(custName)}&billing_month=${encodeURIComponent(billingMonth)}`);
      setPreviewModal({ customerName: custName, ...resp });
    } catch (err) {
      addToast(err.message, 'error');
    }
  };

  const handleSendBill = async (custName, mode = 'bill') => {
    try {
      const resp = await apiPost('/api/manager/bills/send', { customer_name: custName, billing_month: billingMonth, mode });
      addToast(resp.message, resp.ok ? 'success' : 'error');
    } catch (err) {
      addToast(err.message, 'error');
    }
  };

  const navItems = [
    { key: 'dashboard', label: t('dashboard'), icon: Home, to: '/manager' },
    { key: 'customers', label: t('customers'), icon: Users, to: '/manager/customers' },
    { key: 'expenses', label: t('expenses'), icon: Wallet, to: '/manager/expenses' },
  ];

  return (
    <ShellLayout title={t('customers')} eyebrow={t('brand')} navItems={navItems} mobileNavItems={navItems}>
      {loading && (
        <div className="sr-page-loader">
          <span className="sr-spinner" style={{ width: 28, height: 28 }} />
          <span>{t('loading')}</span>
        </div>
      )}

      {data && (
        <>
          <section className="sr-kpi-grid">
            <div className="sr-kpi"><div className="sr-kpi-label">Total Customers</div><div className="sr-kpi-value">{data.customers_list.length}</div></div>
            <div className="sr-kpi"><div className="sr-kpi-label">Total Billed</div><div className="sr-kpi-value">{formatInr(data.summary.total_billed)}</div></div>
            <div className="sr-kpi sr-kpi-success"><div className="sr-kpi-label">Total Collected</div><div className="sr-kpi-value">{formatInr(data.summary.total_verified_paid)}</div></div>
            <div className="sr-kpi sr-kpi-danger"><div className="sr-kpi-label">Total Due</div><div className="sr-kpi-value">{formatInr(data.summary.total_due)}</div></div>
            <div className="sr-kpi sr-kpi-success"><div className="sr-kpi-label">Advance Credit</div><div className="sr-kpi-value">{formatInr(data.summary.total_advance)}</div></div>
          </section>

          <section className="sr-card sr-stack">
            <h2 className="sr-card-title">Add New Customer</h2>
            <form className="sr-form-grid" onSubmit={handleAdd}>
              <label className="sr-field">Full Name<input type="text" required value={newCust.full_name} onChange={(e) => setNewCust({ ...newCust, full_name: e.target.value })} /></label>
              <label className="sr-field">Username (Optional)<input type="text" value={newCust.username} onChange={(e) => setNewCust({ ...newCust, username: e.target.value })} /></label>
              <label className="sr-field">Email / Gmail<input type="email" value={newCust.email} onChange={(e) => setNewCust({ ...newCust, email: e.target.value })} /></label>
              <label className="sr-field">Phone<input type="tel" value={newCust.phone} onChange={(e) => setNewCust({ ...newCust, phone: e.target.value })} /></label>
              <label className="sr-field">Opening Due (₹)<input type="number" step="0.01" min="0" value={newCust.opening_due} onChange={(e) => setNewCust({ ...newCust, opening_due: e.target.value })} /></label>
              <label className="sr-field">Opening Advance (₹)<input type="number" step="0.01" min="0" value={newCust.opening_advance} onChange={(e) => setNewCust({ ...newCust, opening_advance: e.target.value })} /></label>
              <button type="submit" className="sr-btn sr-btn-primary" disabled={busy}>Add Customer</button>
            </form>
          </section>

          <section className="sr-card sr-stack">
            <div className="sr-card-header" style={{ marginBottom: 4 }}>
              <h2 className="sr-card-title">Customers Ledger</h2>
              <div className="sr-actions-row">
                <input type="month" value={billingMonth} onChange={(e) => setBillingMonth(e.target.value)} style={{ width: 165, minHeight: 34 }} />
                <button type="button" className="sr-btn sr-btn-accent sr-btn-sm" disabled={busy} onClick={handleGenerateBills}>
                  Generate Monthly Bills
                </button>
              </div>
            </div>

            <form className="sr-actions-row" onSubmit={(e) => { e.preventDefault(); load(search, selectedName); }}>
              <input type="text" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search by name, phone, email..." style={{ maxWidth: 320 }} />
              <button type="submit" className="sr-btn sr-btn-primary sr-btn-sm">Search</button>
            </form>

            <div className="sr-table-wrap">
              <table className="sr-table">
                <thead>
                  <tr>
                    <th>Customer</th>
                    <th>Billed</th>
                    <th>Paid</th>
                    <th>Due / Advance</th>
                    <th>Status</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {data.customers_list.map((c) => (
                    <tr key={c.name}>
                      <td>
                        <strong>{c.name}</strong>
                        <div className="sr-small sr-muted">@{c.username || 'khata'} {c.phone ? `· ${c.phone}` : ''} {c.email ? `· ${c.email}` : ''}</div>
                      </td>
                      <td>{formatInr(c.meal_charges)}</td>
                      <td>{formatInr(c.verified_paid)}</td>
                      <td>
                        {c.due > 0 && <span className="sr-pill sr-pill-danger">Due {formatInr(c.due)}</span>}
                        {c.advance > 0 && <span className="sr-pill sr-pill-success">Adv {formatInr(c.advance)}</span>}
                        {c.due === 0 && c.advance === 0 && <span className="sr-pill">Settled</span>}
                      </td>
                      <td><span className={c.is_active ? 'sr-pill sr-pill-success' : 'sr-pill sr-pill-danger'}>{c.is_active ? 'Active' : 'Archived'}</span></td>
                      <td>
                        <div className="sr-actions-row">
                          <button type="button" className="sr-btn sr-btn-outline sr-btn-sm" onClick={() => { setSelectedName(c.name); load(search, c.name); }}>
                            <ClipboardList size={13} /> Ledger
                          </button>
                          <a href={`/api/manager/customer/${encodeURIComponent(c.name)}/statement.pdf?month=${encodeURIComponent(billingMonth)}`} className="sr-btn sr-btn-outline sr-btn-sm">PDF</a>
                          <button type="button" className="sr-btn sr-btn-outline sr-btn-sm" onClick={() => handlePreviewBill(c.name)}>
                            <Eye size={13} />
                          </button>
                          {c.email && (
                            <button type="button" className="sr-btn sr-btn-outline sr-btn-sm" onClick={() => handleSendBill(c.name, 'bill')} title="Email Bill">
                              <Mail size={13} />
                            </button>
                          )}
                          {c.whatsapp_url && (
                            <a href={c.whatsapp_url} target="_blank" rel="noreferrer" className="sr-btn sr-btn-outline sr-btn-sm" title="WhatsApp Share">
                              <MessageCircle size={13} />
                            </a>
                          )}
                          {c.user_id && (
                            <button type="button" className="sr-btn sr-btn-danger sr-btn-sm" onClick={() => handleToggleActive(c)}>
                              {c.is_active ? 'Archive' : 'Activate'}
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          {data.detail_customer && (
            <section className="sr-card sr-stack">
              <div className="sr-card-header" style={{ marginBottom: 4 }}>
                <h2 className="sr-card-title">Ledger Detail: {data.selected_name}</h2>
                <button type="button" className="sr-btn sr-btn-outline sr-btn-sm" onClick={() => { setSelectedName(''); load(search, ''); }}>Close</button>
              </div>
              <div className="sr-grid-2">
                <div className="sr-table-wrap" style={{ maxHeight: 340, overflowY: 'auto' }}>
                  <table className="sr-table">
                    <thead><tr><th>Date</th><th>Slot</th><th>Item</th><th>Amount</th></tr></thead>
                    <tbody>
                      {data.detail_meals.map((m) => (
                        <tr key={m.id}>
                          <td>{m.meal_date}</td>
                          <td>{m.slot}</td>
                          <td>{m.item_name || '—'}</td>
                          <td>{formatInr(m.amount)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <div className="sr-table-wrap" style={{ maxHeight: 340, overflowY: 'auto' }}>
                  <table className="sr-table">
                    <thead><tr><th>Date</th><th>Method</th><th>Amount</th><th>Status</th></tr></thead>
                    <tbody>
                      {data.detail_payments.map((p) => (
                        <tr key={p.id}>
                          <td>{p.payment_date}</td>
                          <td>{p.method}</td>
                          <td>{formatInr(p.amount)}</td>
                          <td>{p.status}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </section>
          )}
        </>
      )}

      {previewModal && (
        <div className="sr-modal-backdrop" onClick={() => setPreviewModal(null)}>
          <div className="sr-modal-panel sr-modal-panel-wide sr-stack" onClick={(e) => e.stopPropagation()}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <h2 className="sr-card-title">{previewModal.subject}</h2>
              <button type="button" className="sr-btn sr-btn-outline sr-btn-sm" onClick={() => setPreviewModal(null)}><X size={16} /></button>
            </div>
            <iframe title="Bill preview" srcDoc={previewModal.html} style={{ width: '100%', height: 380, border: '1px solid var(--border)', borderRadius: 10, background: '#fff' }} />
            <div className="sr-actions-row">
              <button type="button" className="sr-btn sr-btn-primary" onClick={() => handleSendBill(previewModal.customerName, 'bill')}>Send Bill Email</button>
              <button type="button" className="sr-btn sr-btn-accent" onClick={() => handleSendBill(previewModal.customerName, 'reminder')}>Send Due Reminder</button>
            </div>
          </div>
        </div>
      )}
    </ShellLayout>
  );
}
