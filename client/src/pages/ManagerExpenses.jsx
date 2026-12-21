import { useCallback, useEffect, useState } from 'react';
import { Home, Trash2, Users, Wallet } from 'lucide-react';
import { apiGet, apiPost, apiPostForm, assetUrl, formatInr } from '../api';
import { ThemedDoughnutChart } from '../components/ChartWidgets';
import ShellLayout from '../components/ShellLayout';
import { useApp } from '../context/AppContext';

export default function ManagerExpenses() {
  const { addToast, t } = useApp();
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [range, setRange] = useState('all');
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [busy, setBusy] = useState(false);

  const [expForm, setExpForm] = useState({
    expense_date: '',
    category: 'Vegetables',
    amount: '',
    paid_by: 'Business',
    payment_method: 'Cash',
    description: '',
    is_recurring: false,
    receipt_image: null,
  });

  const [ruleForm, setRuleForm] = useState({
    partner1_name: 'Angshuman',
    partner1_pct: 15,
    partner2_name: 'Business Partner',
    partner2_pct: 85,
    gas_split_p1_pct: 50,
    veg_payer: 'partner1',
    grocery_payer: 'partner2',
    effective_from: '',
  });

  const [ledgerForm, setLedgerForm] = useState({
    entry_date: '',
    partner_name: 'Angshuman',
    entry_type: 'settlement',
    amount: '',
    note: '',
  });

  const load = useCallback(async (r = range, sd = startDate, ed = endDate) => {
    if (!data) setLoading(true);
    try {
      const params = new URLSearchParams();
      params.set('range', r);
      if (sd) params.set('start_date', sd);
      if (ed) params.set('end_date', ed);
      const resp = await apiGet(`/api/manager/expenses?${params.toString()}`);
      setData(resp);
      setExpForm((prev) => ({ ...prev, expense_date: prev.expense_date || resp.today_iso }));
      setLedgerForm((prev) => ({
        ...prev,
        entry_date: prev.entry_date || resp.today_iso,
        partner_name: prev.partner_name || resp.partnership?.rule?.partner1_name || 'Angshuman',
      }));
      if (resp.partnership?.rule) {
        const rule = resp.partnership.rule;
        setRuleForm({
          partner1_name: rule.partner1_name,
          partner1_pct: rule.partner1_pct,
          partner2_name: rule.partner2_name,
          partner2_pct: rule.partner2_pct,
          gas_split_p1_pct: rule.gas_split_p1_pct,
          veg_payer: rule.veg_payer,
          grocery_payer: rule.grocery_payer,
          effective_from: resp.today_iso,
        });
      }
    } catch (err) {
      addToast(err.message, 'error');
    } finally {
      setLoading(false);
    }
  }, [range, startDate, endDate, data, addToast]);

  useEffect(() => {
    load('all', '', '');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleAddExpense = async (e) => {
    e.preventDefault();
    setBusy(true);
    try {
      const fd = new FormData();
      fd.append('action', 'add_expense');
      fd.append('expense_date', expForm.expense_date);
      fd.append('category', expForm.category);
      fd.append('amount', expForm.amount);
      fd.append('paid_by', expForm.paid_by);
      fd.append('payment_method', expForm.payment_method);
      fd.append('description', expForm.description);
      if (expForm.is_recurring) fd.append('is_recurring', '1');
      if (expForm.receipt_image) fd.append('receipt_image', expForm.receipt_image);
      const resp = await apiPostForm('/api/manager/expenses', fd);
      addToast(resp.message, 'success');
      setExpForm((prev) => ({ ...prev, amount: '', description: '', receipt_image: null }));
      await load();
    } catch (err) {
      addToast(err.message, 'error');
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteExpense = async (id) => {
    if (!window.confirm(`Remove expense #${id}?`)) return;
    try {
      const resp = await apiPost('/api/manager/expenses', { action: 'delete_expense', expense_id: id });
      addToast(resp.message, 'success');
      await load();
    } catch (err) {
      addToast(err.message, 'error');
    }
  };

  const handleSaveRule = async (e) => {
    e.preventDefault();
    setBusy(true);
    try {
      const resp = await apiPost('/api/manager/expenses', { action: 'save_partnership', ...ruleForm });
      addToast(resp.message, 'success');
      await load();
    } catch (err) {
      addToast(err.message, 'error');
    } finally {
      setBusy(false);
    }
  };

  const handleAddLedger = async (e) => {
    e.preventDefault();
    setBusy(true);
    try {
      const resp = await apiPost('/api/manager/expenses', { action: 'add_partner_ledger', ...ledgerForm });
      addToast(resp.message, 'success');
      setLedgerForm((prev) => ({ ...prev, amount: '', note: '' }));
      await load();
    } catch (err) {
      addToast(err.message, 'error');
    } finally {
      setBusy(false);
    }
  };

  const navItems = [
    { key: 'dashboard', label: t('dashboard'), icon: Home, to: '/manager' },
    { key: 'customers', label: t('customers'), icon: Users, to: '/manager/customers' },
    { key: 'expenses', label: t('expenses'), icon: Wallet, to: '/manager/expenses' },
  ];

  const catLabels = data ? Object.keys(data.metrics.category_totals || {}) : [];
  const catVals = data ? Object.values(data.metrics.category_totals || {}) : [];

  return (
    <ShellLayout title={t('expenses')} eyebrow={t('brand')} navItems={navItems} mobileNavItems={navItems}>
      {loading && (
        <div className="sr-page-loader">
          <span className="sr-spinner" style={{ width: 28, height: 28 }} />
          <span>{t('loading')}</span>
        </div>
      )}

      {data && (
        <>
          <section className="sr-card">
            <form className="sr-form-grid" onSubmit={(e) => { e.preventDefault(); load(range, startDate, endDate); }}>
              <label className="sr-field">
                Period
                <select value={range} onChange={(e) => setRange(e.target.value)}>
                  <option value="all">All Time</option>
                  <option value="this_month">This Month</option>
                  <option value="last_month">Last Month</option>
                  <option value="30d">Last 30 Days</option>
                </select>
              </label>
              <label className="sr-field">From Date<input type="date" value={startDate} onChange={(e) => setStartDate(e.target.value)} /></label>
              <label className="sr-field">To Date<input type="date" value={endDate} onChange={(e) => setEndDate(e.target.value)} /></label>
              <button type="submit" className="sr-btn sr-btn-primary">Apply Filter</button>
            </form>
          </section>

          {/* Fix #9: Clear Billed basis & Cash Profit labels */}
          <section className="sr-kpi-grid">
            <div className="sr-kpi">
              <div className="sr-kpi-label">Billed Gross Revenue</div>
              <div className="sr-kpi-value">{formatInr(data.metrics.gross_revenue)}</div>
              <div className="sr-kpi-sub">{data.metrics.meal_count} meals · avg {formatInr(data.metrics.avg_meal_price)}</div>
            </div>
            <div className="sr-kpi sr-kpi-success">
              <div className="sr-kpi-label">Collected Cash Revenue</div>
              <div className="sr-kpi-value">{formatInr(data.metrics.collected_revenue)}</div>
              <div className="sr-kpi-sub">Verified payments</div>
            </div>
            <div className="sr-kpi sr-kpi-accent">
              <div className="sr-kpi-label">Total Kitchen Expenses</div>
              <div className="sr-kpi-value">{formatInr(data.metrics.total_expenses)}</div>
              <div className="sr-kpi-sub">Cost/meal: {formatInr(data.metrics.cost_per_meal)}</div>
            </div>
            <div className={`sr-kpi ${data.metrics.net_profit >= 0 ? 'sr-kpi-success' : 'sr-kpi-danger'}`}>
              <div className="sr-kpi-label">Net Profit (Billed basis)</div>
              <div className="sr-kpi-value">{formatInr(data.metrics.net_profit)}</div>
              <div className="sr-kpi-sub">Billed − Expenses</div>
            </div>
            <div className={`sr-kpi ${data.metrics.cash_profit >= 0 ? 'sr-kpi-success' : 'sr-kpi-danger'}`}>
              <div className="sr-kpi-label">Cash Profit (Collected basis)</div>
              <div className="sr-kpi-value">{formatInr(data.metrics.cash_profit)}</div>
              <div className="sr-kpi-sub">Collected − Expenses</div>
            </div>
            <div className="sr-kpi">
              <div className="sr-kpi-label">Margin % (Billed basis)</div>
              <div className="sr-kpi-value">{data.metrics.margin_pct}%</div>
              <div className="sr-kpi-sub">Net ÷ Billed · Cash: {data.metrics.cash_margin_pct}%</div>
            </div>
          </section>

          <div className="sr-grid-2">
            <section className="sr-card sr-stack">
              <h2 className="sr-card-title">Record Kitchen Expense</h2>
              <form className="sr-stack" onSubmit={handleAddExpense}>
                <div className="sr-form-grid">
                  <label className="sr-field">Date<input type="date" required value={expForm.expense_date} onChange={(e) => setExpForm({ ...expForm, expense_date: e.target.value })} /></label>
                  <label className="sr-field">Category<select value={expForm.category} onChange={(e) => setExpForm({ ...expForm, category: e.target.value })}>{data.categories.map((c) => <option key={c} value={c}>{c}</option>)}</select></label>
                  <label className="sr-field">Amount (₹)<input type="number" step="0.01" min="1" required value={expForm.amount} onChange={(e) => setExpForm({ ...expForm, amount: e.target.value })} /></label>
                  <label className="sr-field">Paid By<input type="text" value={expForm.paid_by} onChange={(e) => setExpForm({ ...expForm, paid_by: e.target.value })} /></label>
                </div>
                <label className="sr-field">Description<input type="text" value={expForm.description} onChange={(e) => setExpForm({ ...expForm, description: e.target.value })} placeholder="Item details..." /></label>
                <label className="sr-field">Receipt Image (Optional)<input type="file" accept="image/*" onChange={(e) => setExpForm({ ...expForm, receipt_image: e.target.files?.[0] || null })} /></label>
                <button type="submit" className="sr-btn sr-btn-primary" disabled={busy}>Record Expense</button>
              </form>
            </section>

            <section className="sr-card">
              <h2 className="sr-card-title" style={{ marginBottom: 10 }}>Expense Breakdown by Category</h2>
              {catLabels.length === 0 ? (
                <p className="sr-muted">No expenses recorded in this period.</p>
              ) : (
                <ThemedDoughnutChart labels={catLabels} values={catVals} />
              )}
            </section>
          </div>

          {/* Partnership Settlement Cards */}
          <section className="sr-grid-2">
            {[data.partnership.partner1, data.partnership.partner2].map((p) => (
              <div key={p.name} className="sr-card sr-stack">
                <div className="sr-card-header" style={{ marginBottom: 0 }}>
                  <h2 className="sr-card-title">{p.name} ({p.share_pct}%)</h2>
                  <span className={p.net_income >= 0 ? 'sr-pill sr-pill-success' : 'sr-pill sr-pill-danger'}>
                    Net {formatInr(p.net_income)}
                  </span>
                </div>
                <div className="sr-small">
                  Gross Share: <strong>{formatInr(p.gross_share)}</strong> · Cash Share: <strong>{formatInr(p.cash_share)}</strong>
                </div>
                <div className="sr-small sr-muted">
                  Assigned Expenses: {formatInr(p.assigned_expenses)} (Veg {formatInr(p.veg_exp)} · Grocery {formatInr(p.grocery_exp)} · Gas {formatInr(p.gas_exp)} · Other {formatInr(p.other_exp)})
                </div>
                <div className="sr-small">
                  Settled/Reimbursed: {formatInr(p.settled)} · Unpaid Settlement: <strong>{formatInr(p.unpaid_settlement)}</strong>
                </div>
              </div>
            ))}
          </section>

          <div className="sr-grid-2">
            <section className="sr-card sr-stack">
              <h2 className="sr-card-title">Partnership Split Rule</h2>
              <form className="sr-stack" onSubmit={handleSaveRule}>
                <div className="sr-form-grid">
                  <label className="sr-field">Partner 1<input type="text" value={ruleForm.partner1_name} onChange={(e) => setRuleForm({ ...ruleForm, partner1_name: e.target.value })} /></label>
                  <label className="sr-field">P1 Share %<input type="number" step="0.1" value={ruleForm.partner1_pct} onChange={(e) => setRuleForm({ ...ruleForm, partner1_pct: Number(e.target.value) })} /></label>
                  <label className="sr-field">Partner 2<input type="text" value={ruleForm.partner2_name} onChange={(e) => setRuleForm({ ...ruleForm, partner2_name: e.target.value })} /></label>
                  <label className="sr-field">P2 Share %<input type="number" step="0.1" value={ruleForm.partner2_pct} onChange={(e) => setRuleForm({ ...ruleForm, partner2_pct: Number(e.target.value) })} /></label>
                  <label className="sr-field">Gas P1 %<input type="number" step="1" value={ruleForm.gas_split_p1_pct} onChange={(e) => setRuleForm({ ...ruleForm, gas_split_p1_pct: Number(e.target.value) })} /></label>
                  <label className="sr-field">Effective From<input type="date" value={ruleForm.effective_from} onChange={(e) => setRuleForm({ ...ruleForm, effective_from: e.target.value })} /></label>
                </div>
                <button type="submit" className="sr-btn sr-btn-outline" disabled={busy}>Save Split Rule</button>
              </form>
            </section>

            <section className="sr-card sr-stack">
              <h2 className="sr-card-title">Record Partner Ledger Entry</h2>
              <form className="sr-stack" onSubmit={handleAddLedger}>
                <div className="sr-form-grid">
                  <label className="sr-field">Date<input type="date" required value={ledgerForm.entry_date} onChange={(e) => setLedgerForm({ ...ledgerForm, entry_date: e.target.value })} /></label>
                  <label className="sr-field">Partner<input type="text" required value={ledgerForm.partner_name} onChange={(e) => setLedgerForm({ ...ledgerForm, partner_name: e.target.value })} /></label>
                  <label className="sr-field">Type<select value={ledgerForm.entry_type} onChange={(e) => setLedgerForm({ ...ledgerForm, entry_type: e.target.value })}><option value="settlement">Settlement</option><option value="investment">Investment</option><option value="withdrawal">Withdrawal</option><option value="reimbursement">Reimbursement</option></select></label>
                  <label className="sr-field">Amount (₹)<input type="number" step="0.01" min="1" required value={ledgerForm.amount} onChange={(e) => setLedgerForm({ ...ledgerForm, amount: e.target.value })} /></label>
                </div>
                <label className="sr-field">Note<input type="text" value={ledgerForm.note} onChange={(e) => setLedgerForm({ ...ledgerForm, note: e.target.value })} /></label>
                <button type="submit" className="sr-btn sr-btn-accent" disabled={busy}>Add Ledger Entry</button>
              </form>
            </section>
          </div>

          <section className="sr-card">
            <h2 className="sr-card-title" style={{ marginBottom: 10 }}>Expense Ledger</h2>
            <div className="sr-table-wrap">
              <table className="sr-table">
                <thead><tr><th>Date</th><th>Category</th><th>Paid By</th><th>Description</th><th>Amount</th><th></th></tr></thead>
                <tbody>
                  {data.metrics.expenses.length === 0 ? (
                    <tr><td colSpan={6} className="sr-muted" style={{ textAlign: 'center' }}>{t('no_data')}</td></tr>
                  ) : (
                    data.metrics.expenses.map((exp) => (
                      <tr key={exp.id}>
                        <td>{exp.expense_date}</td>
                        <td>{exp.category}</td>
                        <td>{exp.paid_by}</td>
                        <td>
                          {exp.description || '—'}
                          {exp.receipt_path && (
                            <> · <a href={assetUrl(exp.receipt_path)} target="_blank" rel="noreferrer">Receipt</a></>
                          )}
                        </td>
                        <td><strong>{formatInr(exp.amount)}</strong></td>
                        <td>
                          <button type="button" className="sr-btn sr-btn-danger sr-btn-sm" onClick={() => handleDeleteExpense(exp.id)} aria-label={`Delete expense #${exp.id}`}>
                            <Trash2 size={14} />
                          </button>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </section>
        </>
      )}
    </ShellLayout>
  );
}
