import { Link } from 'react-router-dom';

export function ErrorPage({ code = 404, title = 'Page Not Found', message = 'The page you are looking for does not exist.' }) {
  return (
    <div className="sr-center-card-wrap">
      <div className="sr-card sr-center-card">
        <span className="sr-eyebrow">Error {code}</span>
        <h1 className="sr-heading-serif" style={{ fontSize: '1.7rem' }}>{title}</h1>
        <p className="sr-muted" style={{ margin: 0 }}>{message}</p>
        <div className="sr-actions-row" style={{ justifyContent: 'center' }}>
          <Link to="/" className="sr-btn sr-btn-primary">Return Home</Link>
        </div>
      </div>
    </div>
  );
}

export function OfflinePage() {
  return (
    <div className="sr-center-card-wrap">
      <div className="sr-card sr-center-card">
        <span className="sr-eyebrow">Offline</span>
        <h1 className="sr-heading-serif" style={{ fontSize: '1.6rem' }}>You are currently offline</h1>
        <p className="sr-muted" style={{ margin: 0 }}>
          Please reconnect to the internet to load your live meal khata, orders, and bills.
        </p>
        <div className="sr-actions-row" style={{ justifyContent: 'center' }}>
          <button type="button" className="sr-btn sr-btn-primary" onClick={() => window.location.reload()}>
            Retry Connection
          </button>
        </div>
      </div>
    </div>
  );
}
