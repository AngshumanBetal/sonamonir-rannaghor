# Sonamonir Rannaghor | সোনামণির রান্নাঘর

A Bengali home-kitchen meal management and billing platform, designed for a small tiffin business. Separate customer and manager portals combine meal orders, billing, payments, menu management and reporting.

## Features

| Customer | Manager |
| --- | --- |
| Individual login and meal history | Customer and menu management |
| Menu browsing and order tracking | Order confirmation and delivery tracking |
| Personal balance, advance and due | Daily meal ledger and payment verification |
| Bengali/English interface, invoice PDF | Reports, CSV/XLSX exports and expense summaries |

Additional integrations include optional Google Sheets synchronization, Gmail OTP, Google OAuth, Gemini AI assistance, and a PWA shell. These integrations need explicitly supplied credentials; the public demo does not contact a real sheet or customer.

## Technology

- **Frontend:** React 19, Vite, React Router, Chart.js, CSS
- **Backend:** Node.js 24, Express 5, REST APIs and database-backed sessions
- **Database:** SQLite for local development; PostgreSQL for a hosted environment
- **Security:** Password hashing, role authorization, CSRF protection, separate customer views and environment-based secrets
- **Documents:** PDFKit, ExcelJS and QR code support

```text
Browser (React/Vite)  →  Express API  →  SQLite / PostgreSQL
                              ├─ Billing, order, payment and reporting services
                              └─ Optional Google integrations
```

## Run the local demo

Requirements: Git, Node.js 24.x and npm.

```bash
git clone https://github.com/AngshumanBetal/sonamonir-rannaghor.git
cd sonamonir-rannaghor
npm ci
npm --prefix client ci
npm run build
npm start
```

Open **http://127.0.0.1:5000**.

The first run creates a local SQLite database with fictional demo users and meal data. For a disposable local demo only, the default manager is `manager` / `manager123`, customer is `customer` / `customer123`. Never use these credentials on an internet-facing site. Production disables these automatic demo accounts.

Run `npm run dev` for development (API port 5000; Vite port 5173).

## Project structure

```text
client/                 React frontend
server/                 Express API
  routes/               Authentication, customer and manager endpoints
  services/             Billing, payments, reporting and integrations
  middleware/           Authentication and authorization
  tests/                Automated synthetic-data tests
static/                 Fonts, icons and PWA assets
seed_sheet_data.json     Fictional sample records only
render.yaml             Node hosting configuration
app.py, sonamonir/       Legacy Flask reference; not the primary deployment
```

## Testing

```bash
npm test
npm run build
```

Use temporary databases for tests; never copy the business's real database. The legacy Flask reference has separate Python tests in `tests/`; it is not the primary runtime.

## Hosting and secrets

The private deployment copy uses Express and a persistent PostgreSQL database. Configure the following in the hosting provider's private environment, not in Git:

| Variable | Purpose |
| --- | --- |
| `NODE_ENV=production` | Production security mode |
| `DATABASE_URL` | TLS PostgreSQL connection |
| `SESSION_SECRET` | Unique randomly generated 32+ character secret |
| `BOOTSTRAP_MANAGER_PASSWORD` | Unique initial manager password, 16+ characters |
| `PORT` | Assigned by the host |

Build: `npm ci --include=dev && npm --prefix client ci --include=dev && npm run build`; start: `npm start`; health check: `/api/healthz`.

Optional integration configuration is documented in `.env.example`. Do not commit real credentials, customer data, the local DB, personal spreadsheets, backups, or payment screenshots. The initial free-hosting configuration disables uploads, public registration, and sheet sync; manager creates separate strong-password customer accounts. Free hosting can sleep when idle, and SMTP may be unavailable. Test the live PostgreSQL configuration and customer isolation before importing business records.

## Privacy and portfolio

The sample ledger and test identities are fictional. This public repository is intended for code review and demonstrations, while real customer records belong only in a private database. Earlier Git history may contain retired sample material; current source should not be treated as a full historical privacy purge. The production service should use the separate deployment copy.
