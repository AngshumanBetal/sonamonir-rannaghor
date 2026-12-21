# Sonamonir Rannaghor — সোনামণির রান্নাঘর

A production-ready Bengali home-cooked tiffin & meal management SaaS platform built with **Node.js (Express 5)**, **React.js (Vite + React Router)**, **SQLite (`node:sqlite`) / PostgreSQL (`pg`)**, **2-Way Google Sheets Sync**, **Google Gemini AI**, **Gmail OTP & Google OAuth 2.0**, and **Progressive Web App (PWA)** support.

> The original Python/Flask implementation remains untouched in the repo root as a rollback reference.

## Running the Migrated Node.js + React.js App

Requirements: **Node.js >= 22.5** (tested on Node `v25.8.2`).

```powershell
# Install backend and frontend dependencies
npm install
npm --prefix client install

# Build React frontend (outputs to client/dist)
npm run build

# Run production server (serves API + built React SPA on http://127.0.0.1:5000)
npm start

# Development mode (Node watch API on :5000 + Vite HMR on :5173)
npm run dev

# Run automated backend migration & regression tests (uses a temp DB copy)
npm test
```

### Architecture Overview

- **`server/`**: Express 5 REST API, DB-backed sessions (`app_sessions`), Werkzeug-compatible `scrypt` & `pbkdf2` password verification, CSRF (`X-CSRF-Token`), Unicode/Bengali PDF invoices & receipts (`pdfkit`), CSV/XLSX exports (`exceljs`), UPI QR generation (`qrcode`), Gmail SMTP (`nodemailer`), Google OAuth 2.0, non-blocking 2-way Google Sheets sync, and Gemini AI + Smart Mode assistant.
- **`client/`**: React 19 + Vite + React Router SPA with sticky collapsible sidebar, theme-aware Chart.js analytics, EN/BN i18n dictionary, accessible controls, paginated tables, AJAX filtering (no full reloads), category-to-slot auto-sync on ordering, payment method clarity, and floating AI assistant with overlap avoidance.
- **`sonamonir_rannaghor.db`**: Existing SQLite data preserved intact. Migration v3 automatically backed up the database before relaxing the legacy `meal_orders` status CHECK constraint.

---

## Legacy Flask Setup (Rollback Reference)

## Core Capabilities

- **Dual Database Backend**: Automatic SQLite WAL mode for local development and PostgreSQL (`DATABASE_URL` via `psycopg[binary]`) for production on Render, with safe online SQLite backups (`backups/`) and versioned idempotent migrations.
- **Individual Customer Balance Isolation**: Strictly computes `Opening Due + Total Meal Charges - Opening Advance - Total Verified Payments` per customer (`Due = max(Balance, 0)`, `Advance = max(-Balance, 0)`), never netting one customer's advance against another customer's due. Consistently formatted in `₹` (INR).
- **Authentication & Privacy**: Password login (`werkzeug.security`), Gmail 6-digit OTP login, Sign in with Google (OAuth 2.0), Forgot/Reset password tokens, sliding-window rate limiting, CSRF protection, role-based DB enforcement, and Logout from All Devices (`session_version` invalidation).
- **Customer Portal**: 7 KPI summary cards, today's menu ordering with cutoff support, order status tracking (`pending` -> `accepted` -> `preparing` -> `ready` -> `delivered`), monthly calendar view, date range & search filters, Bengali-capable PDF invoice downloads, dynamic UPI QR payment + reference/screenshot verification workflow, digital payment receipts, dish ratings & reviews, EN/BN language switcher, light/dark mode, and Customer AI Assistant.
- **Manager Console**: 11 real-time KPIs, 6 Chart.js interactive analytics panels, single/backdated/bulk meal khata entry, authorized meal cancellation with audit log, full Customer CRM & Ledger (`/manager/customers`), Expense & Partnership Accounting (`/manager/expenses` supporting `Angshuman` 15% + veg + 50% gas & `Business Partner` 85% + grocery + 50% gas, configurable with effective dates), Google Sheets persistent retry queue + reconciliation report, SQLite backup/restore, Excel/CSV exports, and Manager AI Business Copilot.
- **PWA Mobile App**: Installable Android/desktop web app with `manifest.json`, custom icons, offline fallback (`/offline`), and strict security exclusion of authenticated financial routes from offline cache.

## Local Setup

1. Create and activate the virtual environment:
   ```powershell
   python -m venv .venv
   .\.venv\Scripts\Activate.ps1
   pip install -r requirements.txt
   ```
2. Copy `.env.example` to `.env` and fill in your local secrets:
   ```powershell
   copy .env.example .env
   ```
3. Run the automated test suite:
   ```powershell
   .\.venv\Scripts\python.exe -m pytest -v
   ```
4. Start the local server:
   ```powershell
   .\.venv\Scripts\python.exe -m flask --app app run --host 127.0.0.1 --port 5000
   ```

## Required Environment Variables

| Variable | Purpose |
|---|---|
| `FLASK_SECRET_KEY` | Flask session & CSRF signing key |
| `DATABASE_PATH` / `DATABASE_URL` | SQLite file path (local) or PostgreSQL DSN (`postgres://...` / `postgresql://...`) |
| `SONAMONIR_SHEET_ID` | Target Google Spreadsheet ID for 2-way sync |
| `GOOGLE_SERVICE_ACCOUNT_JSON` | Google Cloud Service Account JSON for 2-way Sheets read/write |
| `GEMINI_API_KEY` | Google Gemini API key (optional; falls back to grounded Smart Mode) |
| `GMAIL_SENDER_EMAIL` / `GMAIL_APP_PASSWORD` | Gmail SMTP credentials for OTP & optional bill emails |
| `GOOGLE_OAUTH_CLIENT_ID` / `GOOGLE_OAUTH_CLIENT_SECRET` | Google OAuth 2.0 credentials for Sign in with Google |
| `SUPPRESS_REAL_EMAILS` | Set `1` during local development/testing to log emails instead of sending |

## Database Migration & Backup

Migrations run automatically on startup via `sonamonir.db.run_migrations()` and automatically take a pre-upgrade SQLite snapshot in `backups/` before adding new tables/columns. Managers can also create and download SQLite backups anytime from **Manager Console -> Settings -> Create DB Backup**.

## Render Deployment

1. Push your repository cleanly (ensure `.env`, `*.db`, `backups/`, and `static/uploads/` are excluded by `.gitignore`).
2. Create a new Web Service on Render using `render.yaml`:
   - Build Command: `pip install -r requirements.txt`
   - Start Command: `gunicorn app:app --preload --bind 0.0.0.0:$PORT --workers 1 --threads 4`
   - Health Check: `/healthz`
3. Configure `DATABASE_URL` (Render PostgreSQL), `SONAMONIR_SHEET_ID`, `FLASK_SECRET_KEY`, and integration keys in Render Environment Variables.
