import { useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { apiPost } from '../api';

export function ForgotPasswordPage() {
  const [email, setEmail] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  const handleSubmit = async (e) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const data = await apiPost('/api/auth/forgot-password', { email });
      setMessage(data.message);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="sr-auth-shell">
      <div className="sr-card sr-auth-single sr-stack">
        <div>
          <span className="sr-eyebrow">Sonamonir Rannaghor</span>
          <h1 className="sr-card-title" style={{ fontSize: '1.3rem' }}>Forgot Password</h1>
          <p className="sr-muted" style={{ margin: '6px 0 0' }}>Enter your linked email address to receive a reset link.</p>
        </div>
        {error && <div className="sr-alert sr-alert-error">{error}</div>}
        {message && <div className="sr-alert sr-alert-success">{message}</div>}
        <form className="sr-stack" onSubmit={handleSubmit}>
          <label className="sr-field">
            Email Address
            <input type="email" required value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@example.test" />
          </label>
          <button type="submit" className="sr-btn sr-btn-primary sr-btn-full" disabled={busy}>
            {busy && <span className="sr-spinner" />}
            <span>Send Reset Instructions</span>
          </button>
        </form>
        <Link to="/" className="sr-btn sr-btn-outline sr-btn-full">Back to Login</Link>
      </div>
    </div>
  );
}

export function ResetPasswordPage() {
  const [searchParams] = useSearchParams();
  const [email, setEmail] = useState(searchParams.get('email') || '');
  const [token] = useState(searchParams.get('token') || '');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  const handleSubmit = async (e) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const data = await apiPost('/api/auth/reset-password', { email, token, password });
      setMessage(data.message);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="sr-auth-shell">
      <div className="sr-card sr-auth-single sr-stack">
        <div>
          <span className="sr-eyebrow">Sonamonir Rannaghor</span>
          <h1 className="sr-card-title" style={{ fontSize: '1.3rem' }}>Reset Password</h1>
        </div>
        {error && <div className="sr-alert sr-alert-error">{error}</div>}
        {message && <div className="sr-alert sr-alert-success">{message}</div>}
        <form className="sr-stack" onSubmit={handleSubmit}>
          <label className="sr-field">
            Email Address
            <input type="email" required value={email} onChange={(e) => setEmail(e.target.value)} />
          </label>
          <label className="sr-field">
            New Password (min 6 chars)
            <input type="password" required minLength={6} value={password} onChange={(e) => setPassword(e.target.value)} />
          </label>
          <button type="submit" className="sr-btn sr-btn-primary sr-btn-full" disabled={busy}>
            {busy && <span className="sr-spinner" />}
            <span>Update Password</span>
          </button>
        </form>
        <Link to="/" className="sr-btn sr-btn-outline sr-btn-full">Back to Login</Link>
      </div>
    </div>
  );
}
