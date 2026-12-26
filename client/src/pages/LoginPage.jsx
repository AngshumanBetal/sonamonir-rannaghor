import { useEffect, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { Moon, Sun, UtensilsCrossed } from 'lucide-react';
import { apiGet, apiPost, assetUrl, formatInr } from '../api';
import { FloatingAiAssistant } from '../components/AiWidget';
import { useApp } from '../context/AppContext';

export default function LoginPage() {
  const { user, setUser, theme, lang, capabilities, toggleTheme, toggleLanguage, addToast, refreshSession, t } = useApp();
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();

  const [tab, setTab] = useState('customer');
  const [menu, setMenu] = useState([]);
  const [error, setError] = useState(searchParams.get('error') || '');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);

  // Forms
  const [custUser, setCustUser] = useState('');
  const [custPass, setCustPass] = useState('');
  const [mgrUser, setMgrUser] = useState('');
  const [mgrPass, setMgrPass] = useState('');

  const [regForm, setRegForm] = useState({ full_name: '', username: '', email: '', phone: '', password: '' });
  const [otpRole, setOtpRole] = useState('customer');
  const [otpEmail, setOtpEmail] = useState('');
  const [otpCode, setOtpCode] = useState('');
  const [otpSent, setOtpSent] = useState(false);

  useEffect(() => {
    if (user?.role === 'manager') navigate('/manager', { replace: true });
    if (user?.role === 'customer') navigate('/customer', { replace: true });
  }, [user, navigate]);

  useEffect(() => {
    apiGet('/api/public/menu')
      .then((d) => setMenu(d.menu || []))
      .catch(() => {});
  }, []);

  const handleLogin = async (role, username, password) => {
    setError('');
    setNotice('');
    setBusy(true);
    try {
      const data = await apiPost(`/api/auth/login/${role}`, { username, password });
      setUser(data.user);
      addToast(data.message || 'Signed in!', 'success');
      navigate(role === 'manager' ? '/manager' : '/customer', { replace: true });
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const handleRegister = async (e) => {
    e.preventDefault();
    setError('');
    setBusy(true);
    try {
      const data = await apiPost('/api/auth/register', regForm);
      setUser(data.user);
      addToast(data.message || 'Account created!', 'success');
      navigate('/customer', { replace: true });
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const handleRequestOtp = async () => {
    setError('');
    setNotice('');
    setBusy(true);
    try {
      const data = await apiPost('/api/auth/otp/request', { expected_role: otpRole, email: otpEmail });
      setOtpSent(true);
      setNotice(data.message || 'OTP sent to your Gmail.');
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const handleVerifyOtp = async (e) => {
    e.preventDefault();
    setError('');
    setBusy(true);
    try {
      const data = await apiPost('/api/auth/otp/verify', { expected_role: otpRole, email: otpEmail, otp_code: otpCode });
      setUser(data.user);
      await refreshSession();
      addToast(data.message || 'Verified!', 'success');
      navigate(data.user?.role === 'manager' ? '/manager' : '/customer', { replace: true });
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="sr-auth-shell">
      <div className="sr-auth-grid">
        {/* Hero / Menu Preview */}
        <section className="sr-auth-hero">
          <div className="sr-stack">
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
              <span className="sr-pill" style={{ background: 'rgba(217,107,39,0.28)', color: '#FDF9F2' }}>
                <UtensilsCrossed size={14} />
                {t('brand_bn')}
              </span>
              <div className="sr-actions-row">
                <button
                  type="button"
                  className="sr-btn sr-btn-sm sr-btn-outline"
                  style={{ color: '#FDF9F2', borderColor: 'rgba(253,249,242,0.35)' }}
                  onClick={toggleLanguage}
                >
                  {t('lang_toggle')}
                </button>
                <button
                  type="button"
                  className="sr-btn sr-btn-sm sr-btn-outline"
                  style={{ color: '#FDF9F2', borderColor: 'rgba(253,249,242,0.35)' }}
                  onClick={toggleTheme}
                  aria-label="Toggle theme"
                >
                  {theme === 'dark' ? <Sun size={15} /> : <Moon size={15} />}
                </button>
              </div>
            </div>

            <h1 className="sr-heading-serif" style={{ fontSize: 'clamp(1.7rem, 3.2vw, 2.35rem)', lineHeight: 1.18 }}>
              Home-cooked Bengali meals, tracked cleanly every day.
            </h1>
            <p style={{ margin: 0, opacity: 0.88, fontSize: '0.96rem' }}>
              {lang === 'bn'
                ? 'সোনামণির রান্নাঘরের প্রতিদিনের মিল, মাসিক বিল, পেমেন্ট এবং অর্ডার এখন এক জায়গায়।'
                : 'Order breakfast, lunch, and dinner, check your monthly meal khata, pay via UPI or cash, and download instant PDF invoices.'}
            </p>
          </div>

          <div>
            <div style={{ fontSize: '0.78rem', textTransform: 'uppercase', letterSpacing: '0.08em', opacity: 0.78, marginBottom: 10 }}>
              Today&apos;s Kitchen Menu
            </div>
            <div className="sr-grid-2" style={{ gap: 10 }}>
              {menu.slice(0, 6).map((item) => (
                <div
                  key={item.id}
                  style={{
                    background: 'rgba(255,255,255,0.09)',
                    border: '1px solid rgba(255,255,255,0.16)',
                    borderRadius: 12,
                    padding: '10px 12px',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 8,
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
                    {item.image_url && (
                      <img
                        src={assetUrl(item.image_url)}
                        alt={item.name}
                        style={{ width: 38, height: 38, borderRadius: 8, objectFit: 'cover', flexShrink: 0 }}
                      />
                    )}
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontWeight: 700, fontSize: '0.88rem', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                        {item.name}
                      </div>
                      <div style={{ fontSize: '0.73rem', opacity: 0.78 }}>{item.category}</div>
                    </div>
                  </div>
                  <div style={{ fontWeight: 700, fontSize: '0.86rem', color: '#FDBA74', flexShrink: 0 }}>
                    {item.is_available ? (Number(item.price) > 0 ? formatInr(item.price) : item.price_hint) : t('unavailable')}
                  </div>
                </div>
              ))}
            </div>
          </div>
        </section>

        {/* Auth Card */}
        <section className="sr-card" style={{ display: 'flex', flexDirection: 'column', justifyContent: 'center' }}>
          <div className="sr-card-header" style={{ marginBottom: 10 }}>
            <div>
              <span className="sr-eyebrow">{t('brand')}</span>
              <h2 className="sr-card-title" style={{ fontSize: '1.35rem' }}>
                {lang === 'bn' ? 'অ্যাকাউন্টে সাইন ইন করুন' : 'Sign in to your account'}
              </h2>
            </div>
          </div>

          <div className="sr-tabs" role="tablist">
            <button type="button" role="tab" className={`sr-tab-btn ${tab === 'customer' ? 'active' : ''}`} onClick={() => { setTab('customer'); setError(''); setNotice(''); }}>
              Customer Login
            </button>
            <button type="button" role="tab" className={`sr-tab-btn ${tab === 'manager' ? 'active' : ''}`} onClick={() => { setTab('manager'); setError(''); setNotice(''); }}>
              Manager Login
            </button>
            <button type="button" role="tab" className={`sr-tab-btn ${tab === 'register' ? 'active' : ''}`} onClick={() => { setTab('register'); setError(''); setNotice(''); }}>
              Create Account
            </button>
            <button type="button" role="tab" className={`sr-tab-btn ${tab === 'otp' ? 'active' : ''}`} onClick={() => { setTab('otp'); setError(''); setNotice(''); }}>
              Gmail OTP
            </button>
          </div>

          {error && <div className="sr-alert sr-alert-error" style={{ marginBottom: 12 }}>{error}</div>}
          {notice && <div className="sr-alert sr-alert-success" style={{ marginBottom: 12 }}>{notice}</div>}

          {tab === 'customer' && (
            <form
              className="sr-stack"
              onSubmit={(e) => {
                e.preventDefault();
                handleLogin('customer', custUser, custPass);
              }}
            >
              <label className="sr-field">
                Username or Gmail
                <input type="text" required value={custUser} onChange={(e) => setCustUser(e.target.value)} placeholder="e.g. demoalpha" autoComplete="username" />
              </label>
              <label className="sr-field">
                Password
                <input type="password" required value={custPass} onChange={(e) => setCustPass(e.target.value)} placeholder="Enter password" autoComplete="current-password" />
              </label>
              <button type="submit" className="sr-btn sr-btn-primary sr-btn-full" disabled={busy}>
                {busy && <span className="sr-spinner" />}
                <span>{busy ? 'Signing in...' : 'Sign in as Customer'}</span>
              </button>
              {capabilities.google_oauth_enabled && (
                <a href="/api/auth/google?role=customer" className="sr-btn sr-btn-outline sr-btn-full">
                  Continue with Google
                </a>
              )}
              <div style={{ textAlign: 'right' }}>
                <Link to="/forgot-password" className="sr-small">Forgot password?</Link>
              </div>
            </form>
          )}

          {tab === 'manager' && (
            <form
              className="sr-stack"
              onSubmit={(e) => {
                e.preventDefault();
                handleLogin('manager', mgrUser, mgrPass);
              }}
            >
              <label className="sr-field">
                Manager Username or Gmail
                <input type="text" required value={mgrUser} onChange={(e) => setMgrUser(e.target.value)} placeholder="e.g. manager" autoComplete="username" />
              </label>
              <label className="sr-field">
                Password
                <input type="password" required value={mgrPass} onChange={(e) => setMgrPass(e.target.value)} placeholder="Enter password" autoComplete="current-password" />
              </label>
              <button type="submit" className="sr-btn sr-btn-accent sr-btn-full" disabled={busy}>
                {busy && <span className="sr-spinner" />}
                <span>{busy ? 'Signing in...' : 'Sign in as Manager'}</span>
              </button>
              {capabilities.google_oauth_enabled && (
                <a href="/api/auth/google?role=manager" className="sr-btn sr-btn-outline sr-btn-full">
                  Continue with Google (Manager)
                </a>
              )}
              <div style={{ textAlign: 'right' }}>
                <Link to="/forgot-password" className="sr-small">Forgot password?</Link>
              </div>
            </form>
          )}

          {tab === 'register' && (
            <form className="sr-stack" onSubmit={handleRegister}>
              <label className="sr-field">
                Full Name
                <input type="text" required value={regForm.full_name} onChange={(e) => setRegForm({ ...regForm, full_name: e.target.value })} placeholder="Your full name" />
              </label>
              <div className="sr-form-grid">
                <label className="sr-field">
                  Username
                  <input type="text" required value={regForm.username} onChange={(e) => setRegForm({ ...regForm, username: e.target.value.toLowerCase() })} placeholder="lowercase_id" />
                </label>
                <label className="sr-field">
                  Phone (Optional)
                  <input type="tel" value={regForm.phone} onChange={(e) => setRegForm({ ...regForm, phone: e.target.value })} placeholder="+91 ..." />
                </label>
              </div>
              <label className="sr-field">
                Gmail Address (Optional)
                <input type="email" value={regForm.email} onChange={(e) => setRegForm({ ...regForm, email: e.target.value })} placeholder="you@example.test" />
              </label>
              <label className="sr-field">
                Password (min 6 chars)
                <input type="password" required minLength={6} value={regForm.password} onChange={(e) => setRegForm({ ...regForm, password: e.target.value })} placeholder="Create a password" />
              </label>
              <button type="submit" className="sr-btn sr-btn-primary sr-btn-full" disabled={busy}>
                {busy && <span className="sr-spinner" />}
                <span>{busy ? 'Creating...' : 'Create Customer Account'}</span>
              </button>
            </form>
          )}

          {tab === 'otp' && (
            <form className="sr-stack" onSubmit={handleVerifyOtp}>
              {!capabilities.gmail_otp_ready && (
                <div className="sr-alert sr-alert-info">
                  Gmail SMTP is not configured yet. Manager can configure it in Dashboard Settings.
                </div>
              )}
              <label className="sr-field">
                Portal
                <select value={otpRole} onChange={(e) => setOtpRole(e.target.value)}>
                  <option value="customer">Customer Portal</option>
                  <option value="manager">Manager Portal</option>
                </select>
              </label>
              <label className="sr-field">
                Linked Gmail Address
                <input type="email" required value={otpEmail} onChange={(e) => setOtpEmail(e.target.value)} placeholder="you@example.test" />
              </label>
              <button type="button" className="sr-btn sr-btn-outline sr-btn-full" disabled={busy || !otpEmail} onClick={handleRequestOtp}>
                {busy && <span className="sr-spinner" />}
                <span>{otpSent ? 'Resend OTP' : 'Send 6-Digit OTP'}</span>
              </button>
              {otpSent && (
                <>
                  <label className="sr-field">
                    Enter 6-Digit OTP
                    <input type="text" required maxLength={6} value={otpCode} onChange={(e) => setOtpCode(e.target.value)} placeholder="123456" />
                  </label>
                  <button type="submit" className="sr-btn sr-btn-primary sr-btn-full" disabled={busy}>
                    {busy && <span className="sr-spinner" />}
                    <span>Verify &amp; Sign In</span>
                  </button>
                </>
              )}
            </form>
          )}
        </section>
      </div>

      <FloatingAiAssistant
        endpoint="/api/assistant"
        title="Menu AI Helper"
        greeting="Hi! Ask me about today's menu items, prices, or how to order meals from Sonamonir Rannaghor."
        placeholder="Ask about menu prices or dishes..."
        quickPrompts={['Show menu items', 'Meal prices', 'How to order?']}
      />
    </div>
  );
}
