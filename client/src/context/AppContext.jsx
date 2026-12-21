import { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { apiGet, apiPost, setCsrfToken } from '../api';
import { t as translate } from '../i18n';

const AppContext = createContext(null);

export function AppProvider({ children }) {
  const [sessionLoaded, setSessionLoaded] = useState(false);
  const [user, setUser] = useState(null);
  const [theme, setTheme] = useState('light');
  const [lang, setLang] = useState('en');
  const [capabilities, setCapabilities] = useState({
    gemini_enabled: false,
    google_oauth_enabled: false,
    gmail_otp_ready: false,
  });
  const [toasts, setToasts] = useState([]);

  const addToast = useCallback((message, type = 'success') => {
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    setToasts((prev) => [...prev, { id, message, type }]);
    window.setTimeout(() => {
      setToasts((prev) => prev.filter((item) => item.id !== id));
    }, 4200);
  }, []);

  const applyTheme = useCallback((nextTheme) => {
    const normalized = nextTheme === 'dark' ? 'dark' : 'light';
    setTheme(normalized);
    document.documentElement.setAttribute('data-theme', normalized);
  }, []);

  const refreshSession = useCallback(async () => {
    try {
      const data = await apiGet('/api/auth/session');
      if (data.csrfToken) setCsrfToken(data.csrfToken);
      setUser(data.authenticated ? data.user : null);
      applyTheme(data.ui_theme || data.user?.theme || 'light');
      setLang(data.ui_lang || data.user?.language || 'en');
      setCapabilities({
        gemini_enabled: Boolean(data.gemini_enabled),
        google_oauth_enabled: Boolean(data.google_oauth_enabled),
        gmail_otp_ready: Boolean(data.gmail_otp_ready),
      });
    } catch {
      setUser(null);
    } finally {
      setSessionLoaded(true);
    }
  }, [applyTheme]);

  useEffect(() => {
    refreshSession();
  }, [refreshSession]);

  const toggleTheme = useCallback(async () => {
    const next = theme === 'dark' ? 'light' : 'dark';
    applyTheme(next);
    try {
      await apiPost('/api/preferences', { theme: next });
    } catch {
      // keep optimistic UI
    }
  }, [theme, applyTheme]);

  const toggleLanguage = useCallback(async () => {
    const next = lang === 'bn' ? 'en' : 'bn';
    setLang(next);
    document.documentElement.setAttribute('lang', next);
    try {
      await apiPost('/api/preferences', { language: next });
    } catch {
      // keep optimistic UI
    }
  }, [lang]);

  const logout = useCallback(async () => {
    try {
      await apiPost('/api/auth/logout');
    } finally {
      setUser(null);
      addToast('Signed out successfully.', 'success');
    }
  }, [addToast]);

  const logoutAll = useCallback(async () => {
    try {
      await apiPost('/api/auth/logout-all');
    } finally {
      setUser(null);
      addToast('Signed out from all devices.', 'success');
    }
  }, [addToast]);

  const t = useCallback((key) => translate(key, lang), [lang]);

  return (
    <AppContext.Provider
      value={{
        sessionLoaded,
        user,
        setUser,
        theme,
        lang,
        capabilities,
        toasts,
        addToast,
        refreshSession,
        toggleTheme,
        toggleLanguage,
        logout,
        logoutAll,
        t,
      }}
    >
      {children}
      <div className="sr-toast-container" aria-live="polite">
        {toasts.map((item) => (
          <div key={item.id} className={`sr-toast sr-toast-${item.type}`}>
            {item.message}
          </div>
        ))}
      </div>
    </AppContext.Provider>
  );
}

export function useApp() {
  const ctx = useContext(AppContext);
  if (!ctx) throw new Error('useApp must be used inside AppProvider');
  return ctx;
}
