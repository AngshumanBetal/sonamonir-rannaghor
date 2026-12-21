import { useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { LogOut, Moon, PanelLeftClose, PanelLeftOpen, Sun } from 'lucide-react';
import { useApp } from '../context/AppContext';

export default function ShellLayout({ title, eyebrow, navItems = [], mobileNavItems = [], headerExtra = null, children }) {
  const { user, theme, lang, toggleTheme, toggleLanguage, logout, t } = useApp();
  const [collapsed, setCollapsed] = useState(false);
  const location = useLocation();
  const navigate = useNavigate();

  const handleLogout = async () => {
    await logout();
    navigate('/', { replace: true });
  };

  const handleAnchorOrRoute = (item) => {
    if (item.onClick) {
      item.onClick();
      return;
    }
    if (item.to?.startsWith('#')) {
      const el = document.querySelector(item.to);
      if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  };

  return (
    <div className="sr-shell">
      <aside className={`sr-sidebar ${collapsed ? 'is-collapsed' : ''}`} aria-label="Primary Navigation">
        <div>
          <div className="sr-sidebar-brand">
            <div className="sr-hide-collapsed">
              <div className="sr-brand-title">{t('brand')}</div>
              <div className="sr-brand-sub">{user?.role === 'manager' ? t('manager_portal') : t('customer_portal')}</div>
            </div>
            <button
              type="button"
              className="sr-btn sr-btn-sm sr-btn-outline"
              style={{ color: '#FDF9F2', borderColor: 'rgba(253,249,242,0.3)', padding: '5px 8px' }}
              onClick={() => setCollapsed((c) => !c)}
              aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
              title={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            >
              {collapsed ? <PanelLeftOpen size={16} /> : <PanelLeftClose size={16} />}
            </button>
          </div>

          <nav className="sr-nav-list">
            {navItems.map((item) => {
              const Icon = item.icon;
              if (item.to && !item.to.startsWith('#')) {
                const isActive = location.pathname === item.to;
                return (
                  <Link
                    key={item.key}
                    to={item.to}
                    className={`sr-nav-link ${isActive ? 'active' : ''}`}
                    title={item.label}
                  >
                    {Icon && <Icon size={18} style={{ flexShrink: 0 }} />}
                    <span className="sr-hide-collapsed">{item.label}</span>
                  </Link>
                );
              }
              return (
                <button
                  key={item.key}
                  type="button"
                  className={`sr-nav-link ${item.active ? 'active' : ''}`}
                  onClick={() => handleAnchorOrRoute(item)}
                  title={item.label}
                >
                  {Icon && <Icon size={18} style={{ flexShrink: 0 }} />}
                  <span className="sr-hide-collapsed">{item.label}</span>
                </button>
              );
            })}
          </nav>
        </div>

        <div className="sr-stack" style={{ marginTop: 18 }}>
          {user && (
            <div className="sr-hide-collapsed" style={{ padding: '8px 10px', borderRadius: 10, background: 'rgba(255,255,255,0.08)' }}>
              <div style={{ fontWeight: 700, fontSize: '0.88rem' }}>{user.full_name}</div>
              <div style={{ fontSize: '0.75rem', opacity: 0.78 }}>@{user.username} · {user.role}</div>
            </div>
          )}
          <button
            type="button"
            className="sr-nav-link"
            onClick={handleLogout}
            title={t('logout')}
          >
            <LogOut size={18} style={{ flexShrink: 0 }} />
            <span className="sr-hide-collapsed">{t('logout')}</span>
          </button>
        </div>
      </aside>

      <div className="sr-main-area">
        <header className="sr-topbar">
          <div className="sr-topbar-left">
            <div>
              {eyebrow && <div className="sr-eyebrow" style={{ marginBottom: 0 }}>{eyebrow}</div>}
              <h1 className="sr-topbar-title">{title}</h1>
            </div>
          </div>

          <div className="sr-topbar-actions">
            {headerExtra}
            <button
              type="button"
              className="sr-btn sr-btn-outline sr-btn-sm"
              onClick={toggleLanguage}
              title={lang === 'bn' ? 'Switch to English' : 'বাংলায় দেখুন'}
            >
              {t('lang_toggle')}
            </button>
            <button
              type="button"
              className="sr-btn sr-btn-outline sr-btn-sm"
              onClick={toggleTheme}
              title={theme === 'dark' ? t('theme_light') : t('theme_dark')}
              aria-label={theme === 'dark' ? t('theme_light') : t('theme_dark')}
            >
              {theme === 'dark' ? <Sun size={15} /> : <Moon size={15} />}
            </button>
            <button
              type="button"
              className="sr-btn sr-btn-danger sr-btn-sm"
              onClick={handleLogout}
            >
              <LogOut size={15} />
              <span>{t('logout')}</span>
            </button>
          </div>
        </header>

        <main className="sr-content">
          {children}
        </main>
      </div>

      {mobileNavItems.length > 0 && (
        <nav className="sr-mobile-nav" aria-label="Mobile Navigation">
          {mobileNavItems.map((item) => {
            const Icon = item.icon;
            if (item.to && !item.to.startsWith('#')) {
              const isActive = location.pathname === item.to;
              return (
                <Link key={item.key} to={item.to} className={isActive ? 'active' : ''}>
                  {Icon && <Icon size={18} />}
                  <span>{item.label}</span>
                </Link>
              );
            }
            return (
              <button key={item.key} type="button" onClick={() => handleAnchorOrRoute(item)}>
                {Icon && <Icon size={18} />}
                <span>{item.label}</span>
              </button>
            );
          })}
        </nav>
      )}
    </div>
  );
}
