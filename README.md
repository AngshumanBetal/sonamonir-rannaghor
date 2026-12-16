# Sonamonir Rannaghor — AI-Powered Tiffin & Daily Khata Portal

A full-stack web application built with **Flask**, **SQLite**, **2-way Google Sheets sync**, and **Gemini 2.5 Flash AI** (with deterministic smart intent fallback) for managing daily home-cooked tiffin meals, customer orders, billing, and kitchen analytics.

## Key Engineering Highlights

- **Grounded AI in Both Customer & Manager Workflows ([assistant.py](assistant.py)):**
  - **Customer AI Personal Assistant (`/api/assistant`, `/api/customer/assistant`):** Answers monthly billing & due questions, compares spending across months, recommends meals under a given ₹ budget based on meal history, and places quick meal orders via natural language (`order ডিম ভাত night`) while preventing accidental orders on questions.
  - **Manager AI Kitchen Copilot (`/api/manager/assistant`):** Summarizes live kitchen revenue, customer dues, and top dishes strictly from SQLite context, and supports natural-language meal logging (`log Jeet night 55 ডিম ভাত`) that writes directly to SQLite and Google Sheets.
  - **Resilient LLM Integration:** Uses Gemini 2.5 Flash (`system_instruction`, `thinkingBudget: 0`, multi-turn history) with `gemini-2.0-flash` fallback, masked key storage, a live latency test action (`Test Connection`), and zero-downtime local fallback when no API key is configured.
- **2-Way Google Sheets Integration ([sheets_sync.py](sheets_sync.py)):**
  - **Auto-Sync (45s TTL) + Manual Sync:** Dashboards automatically pull fresh sheet changes when stale and support instant manual sync (`POST /manager/sync`).
  - **3-Tier Sync Driver:** Uses **Google Service Account** (`GOOGLE_SERVICE_ACCOUNT_JSON`, Google Sheets REST API v4) for full 24/7 cloud 2-way sync on Render/Railway, **`gsheets` CLI** for local OAuth 2-way sync, or **Public CSV fallback** when read-only.
  - **Formula-Safe Writes:** Pushes meal edits, confirmed customer orders, AI-logged meals, and new menu dishes back to exact cell coordinates in `Daily Meal Khata` and `Item Lists` without overwriting spreadsheet formulas (`Daily Total ₹`, `Monthly Khata`).
- **Role-Based Access Control & Gmail OTP Login ([app.py](app.py), [otp_auth.py](otp_auth.py)):**
  - Separate `Customer Login` and `Manager Login` portals supporting both hashed passwords (`werkzeug.security`) and **6-digit Gmail OTP login** via Gmail SMTP (`smtp.gmail.com:465` + Google App Password).
  - Assigned-members-only Gmail linking managed from the Manager Dashboard, with hashed OTP storage, 5-minute expiry, attempt throttling, and strict server-side SQLite role verification on every request.

## Local Setup

```bash
python -m venv .venv
.venv\Scripts\activate
pip install -r requirements.txt
python -m flask --app app run --host 127.0.0.1 --port 5000
```

Set `GEMINI_API_KEY` in `.env` (see [.env.example](.env.example)) or save it directly in **Manager Dashboard → AI Assistant (Gemini API)**.

## Testing

```bash
pytest -v
```

## Cloud Deployment

Includes [Procfile](Procfile), [render.yaml](render.yaml), [runtime.txt](runtime.txt), `ProxyFix`, and `/healthz` for Render or Railway deployment.
