import json
import os
import re
import sqlite3
from datetime import date, datetime
from functools import wraps
from pathlib import Path

from flask import (
    Flask,
    abort,
    flash,
    g,
    jsonify,
    redirect,
    render_template,
    request,
    session,
    url_for,
)
from werkzeug.middleware.proxy_fix import ProxyFix
from werkzeug.security import check_password_hash, generate_password_hash

from assistant import (
    DEFAULT_ITEM_PRICE_HINTS,
    get_gemini_api_key,
    handle_assistant_message,
    handle_manager_assistant_message,
    handle_public_assistant_message,
    is_gemini_configured,
    test_gemini_connection,
)
from otp_auth import (
    create_and_send_otp,
    get_gmail_smtp_config,
    is_gmail_otp_configured,
    is_valid_email,
    normalize_email,
    send_gmail_otp_email,
    verify_user_otp,
)
from sheets_sync import (
    DEFAULT_SPREADSHEET_ID,
    SHEET_URL_TEMPLATE,
    SLOTS,
    auto_sync_if_stale,
    fetch_and_sync_from_gsheets,
    format_display_date,
    format_month_label,
    get_sync_driver_info,
    push_meal_entry_to_gsheet,
    push_menu_item_to_gsheet,
    seed_from_snapshot_if_empty,
)

BASE_DIR = Path(__file__).resolve().parent
DEFAULT_DB_PATH = BASE_DIR / "sonamonir_rannaghor.db"
DEFAULT_SEED_PATH = BASE_DIR / "seed_sheet_data.json"


def _load_dotenv(env_path: Path) -> None:
    """Load simple KEY=VALUE lines from .env without overriding existing env vars."""
    if not env_path.exists():
        return
    for raw_line in env_path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.strip()
        value = value.strip().strip('"').strip("'")
        if key and key not in os.environ:
            os.environ[key] = value


def create_app(test_config=None):
    _load_dotenv(BASE_DIR / ".env")
    app = Flask(__name__)
    is_prod = bool(
        os.environ.get("RENDER")
        or os.environ.get("RAILWAY_ENVIRONMENT")
        or os.environ.get("FLASK_ENV") == "production"
    )
    app.config.from_mapping(
        SECRET_KEY=os.environ.get("FLASK_SECRET_KEY", "sonamonir-rannaghor-dev-secret-key"),
        DATABASE=os.environ.get("DATABASE_PATH", str(DEFAULT_DB_PATH)),
        SPREADSHEET_ID=os.environ.get("SONAMONIR_SHEET_ID", DEFAULT_SPREADSHEET_ID),
        SEED_DATA_PATH=str(DEFAULT_SEED_PATH),
        SESSION_COOKIE_HTTPONLY=True,
        SESSION_COOKIE_SAMESITE="Lax",
        SESSION_COOKIE_SECURE=is_prod,
        SYNC_TO_SHEET_ON_EDIT=True,
        AUTO_SYNC_FROM_SHEET=True,
    )
    if test_config:
        if test_config.get("TESTING"):
            if "SYNC_TO_SHEET_ON_EDIT" not in test_config:
                app.config["SYNC_TO_SHEET_ON_EDIT"] = False
            if "AUTO_SYNC_FROM_SHEET" not in test_config:
                app.config["AUTO_SYNC_FROM_SHEET"] = False
        app.config.update(test_config)
    app.wsgi_app = ProxyFix(app.wsgi_app, x_for=1, x_proto=1, x_host=1)

    def get_db():
        if "db" not in g:
            g.db = sqlite3.connect(
                app.config["DATABASE"],
                detect_types=sqlite3.PARSE_DECLTYPES,
                timeout=30.0,
            )
            g.db.row_factory = sqlite3.Row
        return g.db

    @app.teardown_appcontext
    def close_db(exception=None):
        db = g.pop("db", None)
        if db is not None:
            db.close()

    def init_db():
        db = sqlite3.connect(app.config["DATABASE"], timeout=30.0)
        db.row_factory = sqlite3.Row
        try:
            db.execute("PRAGMA journal_mode=WAL")
            db.execute(
                """
                CREATE TABLE IF NOT EXISTS users (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    username TEXT UNIQUE NOT NULL,
                    full_name TEXT NOT NULL,
                    password_hash TEXT NOT NULL,
                    role TEXT NOT NULL CHECK(role IN ('customer', 'manager')),
                    email TEXT DEFAULT '',
                    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
                )
                """
            )
            user_cols = {
                row["name"]
                for row in db.execute("PRAGMA table_info(users)").fetchall()
            }
            if "email" not in user_cols:
                db.execute("ALTER TABLE users ADD COLUMN email TEXT DEFAULT ''")
            db.execute(
                """
                CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email_nonempty
                ON users(lower(email)) WHERE email IS NOT NULL AND email != ''
                """
            )
            db.execute(
                """
                CREATE TABLE IF NOT EXISTS otp_codes (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    user_id INTEGER NOT NULL,
                    email TEXT NOT NULL,
                    expected_role TEXT NOT NULL CHECK(expected_role IN ('customer', 'manager')),
                    otp_hash TEXT NOT NULL,
                    expires_at INTEGER NOT NULL,
                    attempts INTEGER NOT NULL DEFAULT 0,
                    used INTEGER NOT NULL DEFAULT 0,
                    created_at INTEGER NOT NULL
                )
                """
            )
            db.execute(
                """
                CREATE TABLE IF NOT EXISTS meal_entries (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    meal_date TEXT NOT NULL,
                    customer_name TEXT NOT NULL,
                    slot TEXT NOT NULL CHECK(slot IN ('morning', 'noon', 'night')),
                    amount REAL NOT NULL DEFAULT 0.0,
                    item_name TEXT NOT NULL DEFAULT '',
                    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                    UNIQUE(meal_date, customer_name, slot)
                )
                """
            )
            db.execute(
                """
                CREATE TABLE IF NOT EXISTS menu_items (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    name TEXT UNIQUE NOT NULL
                )
                """
            )
            db.execute(
                """
                CREATE TABLE IF NOT EXISTS sync_metadata (
                    key TEXT PRIMARY KEY,
                    value TEXT NOT NULL
                )
                """
            )
            db.execute(
                """
                CREATE TABLE IF NOT EXISTS meal_orders (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    customer_username TEXT NOT NULL,
                    customer_name TEXT NOT NULL,
                    order_date TEXT NOT NULL,
                    slot TEXT NOT NULL CHECK(slot IN ('morning', 'noon', 'night')),
                    item_name TEXT NOT NULL,
                    quantity INTEGER NOT NULL DEFAULT 1,
                    notes TEXT NOT NULL DEFAULT '',
                    status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'confirmed', 'cancelled')),
                    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
                )
                """
            )
            db.execute(
                """
                CREATE TABLE IF NOT EXISTS payments (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    customer_name TEXT NOT NULL,
                    amount REAL NOT NULL,
                    payment_date TEXT NOT NULL,
                    method TEXT NOT NULL DEFAULT 'UPI',
                    note TEXT NOT NULL DEFAULT '',
                    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
                )
                """
            )

            demo_users = [
                ("customer", "Asha Rahman", "customer123", "customer"),
                ("manager", "Karim Uddin", "manager123", "manager"),
            ]
            for username, full_name, raw_password, role in demo_users:
                existing = db.execute(
                    "SELECT id FROM users WHERE username = ?", (username,)
                ).fetchone()
                if existing is None:
                    db.execute(
                        """
                        INSERT INTO users (username, full_name, password_hash, role)
                        VALUES (?, ?, ?, ?)
                        """,
                        (username, full_name, generate_password_hash(raw_password), role),
                    )
            db.commit()

            seed_path = app.config.get("SEED_DATA_PATH")
            if seed_path:
                seed_from_snapshot_if_empty(db, Path(seed_path))
        finally:
            db.close()

    with app.app_context():
        init_db()

    def get_current_user():
        """Load the current user from SQLite on every request using session['user_id']."""
        user_id = session.get("user_id")
        if user_id is None:
            return None
        db = get_db()
        return db.execute(
            "SELECT id, username, full_name, role, created_at FROM users WHERE id = ?",
            (user_id,),
        ).fetchone()

    def role_required(required_role):
        """Ensure the user is authenticated and their stored DB role matches required_role."""
        def decorator(view_func):
            @wraps(view_func)
            def wrapped_view(*args, **kwargs):
                user = get_current_user()
                if user is None:
                    session.clear()
                    flash("Please log in first to continue.", "error")
                    return redirect(url_for("index"))

                # Always check the stored role in SQLite, never trust client/form input.
                if user["role"] != required_role:
                    abort(403)

                g.current_user = user
                return view_func(*args, **kwargs)

            return wrapped_view

        return decorator

    def get_sync_meta(db) -> dict:
        rows = db.execute("SELECT key, value FROM sync_metadata").fetchall()
        meta = {row["key"]: row["value"] for row in rows}
        spreadsheet_id = meta.get("spreadsheet_id", app.config["SPREADSHEET_ID"])
        meta["spreadsheet_id"] = spreadsheet_id
        meta["sheet_url"] = SHEET_URL_TEMPLATE.format(spreadsheet_id=spreadsheet_id)
        return meta

    def get_khata_customers(db, meta: dict) -> list[str]:
        customers: list[str] = []
        raw_customers = meta.get("customers_json")
        if raw_customers:
            try:
                customers = list(json.loads(raw_customers))
            except json.JSONDecodeError:
                customers = []
        extra_rows = db.execute(
            "SELECT DISTINCT customer_name FROM meal_entries ORDER BY customer_name"
        ).fetchall()
        for row in extra_rows:
            if row["customer_name"] not in customers:
                customers.append(row["customer_name"])
        registered_rows = db.execute(
            "SELECT full_name FROM users WHERE role = 'customer' AND username != 'customer' ORDER BY id"
        ).fetchall()
        for row in registered_rows:
            if row["full_name"] not in customers:
                customers.append(row["full_name"])
        return customers

    def get_available_months(db, customer_name: str | None = None) -> list[dict]:
        if customer_name:
            rows = db.execute(
                """
                SELECT DISTINCT substr(meal_date, 1, 7) AS ym
                FROM meal_entries
                WHERE customer_name = ?
                ORDER BY ym DESC
                """,
                (customer_name,),
            ).fetchall()
        else:
            rows = db.execute(
                """
                SELECT DISTINCT substr(meal_date, 1, 7) AS ym
                FROM meal_entries
                ORDER BY ym DESC
                """
            ).fetchall()
        return [{"value": r["ym"], "label": format_month_label(r["ym"])} for r in rows]

    def get_khata_view_data(
        db,
        month_filter: str,
        customers: list[str],
        customer_only: str | None = None,
    ) -> dict:
        query = """
            SELECT meal_date, customer_name, slot, amount, item_name
            FROM meal_entries
            WHERE 1=1
        """
        params: list[str] = []
        if month_filter and month_filter != "all":
            query += " AND substr(meal_date, 1, 7) = ?"
            params.append(month_filter)
        if customer_only:
            query += " AND customer_name = ?"
            params.append(customer_only)
        query += " ORDER BY meal_date DESC, customer_name ASC"

        rows = db.execute(query, params).fetchall()

        days_map: dict[str, dict] = {}
        customer_totals = {name: 0.0 for name in customers}
        slot_totals = {slot: 0.0 for slot in SLOTS}
        grand_total = 0.0

        for row in rows:
            m_date = row["meal_date"]
            cname = row["customer_name"]
            slot = row["slot"]
            amount = round(float(row["amount"] or 0.0), 2)
            item_name = row["item_name"] or ""

            if m_date not in days_map:
                days_map[m_date] = {
                    "meal_date": m_date,
                    "display_date": format_display_date(m_date),
                    "customers": {
                        name: {
                            "slots": {s: {"amount": 0.0, "item_name": ""} for s in SLOTS},
                            "total": 0.0,
                        }
                        for name in customers
                    },
                    "day_total": 0.0,
                }

            day_entry = days_map[m_date]
            if cname not in day_entry["customers"]:
                day_entry["customers"][cname] = {
                    "slots": {s: {"amount": 0.0, "item_name": ""} for s in SLOTS},
                    "total": 0.0,
                }
            if cname not in customer_totals:
                customer_totals[cname] = 0.0

            day_entry["customers"][cname]["slots"][slot] = {
                "amount": amount,
                "item_name": item_name,
            }
            day_entry["customers"][cname]["total"] = round(
                day_entry["customers"][cname]["total"] + amount, 2
            )
            day_entry["day_total"] = round(day_entry["day_total"] + amount, 2)
            customer_totals[cname] = round(customer_totals[cname] + amount, 2)
            slot_totals[slot] = round(slot_totals[slot] + amount, 2)
            grand_total = round(grand_total + amount, 2)

        return {
            "days": list(days_map.values()),
            "customer_totals": customer_totals,
            "slot_totals": slot_totals,
            "grand_total": grand_total,
        }

    def render_login_page(
        active_form=None,
        status_code=200,
        login_tab="password",
        otp_email="",
        otp_sent=False,
        reg_values=None,
    ):
        db = get_db()
        menu_items = [
            {
                "name": row["name"],
                "price_hint": DEFAULT_ITEM_PRICE_HINTS.get(row["name"], "Custom rate"),
            }
            for row in db.execute("SELECT name FROM menu_items ORDER BY id").fetchall()
        ]
        resp = render_template(
            "index.html",
            active_form=active_form,
            login_tab=login_tab,
            otp_email=otp_email,
            otp_sent=otp_sent,
            reg_values=reg_values or {},
            gmail_otp_ready=is_gmail_otp_configured(db),
            menu_preview=menu_items,
        )
        return (resp, status_code) if status_code != 200 else resp

    @app.route("/")
    def index():
        user = get_current_user()
        if user is not None:
            if user["role"] == "manager":
                return redirect(url_for("manager_dashboard"))
            if user["role"] == "customer":
                return redirect(url_for("customer_dashboard"))
        return render_login_page(active_form=None)

    def handle_role_login(expected_role):
        user = get_current_user()
        if user is not None:
            if user["role"] == "manager":
                return redirect(url_for("manager_dashboard"))
            return redirect(url_for("customer_dashboard"))

        if request.method == "POST":
            username = (request.form.get("username") or "").strip()
            password = request.form.get("password") or ""

            if not username or not password:
                flash("Please enter both username and password.", "error")
                return render_login_page(active_form=expected_role, status_code=400)

            db = get_db()
            account = db.execute(
                "SELECT id, username, full_name, password_hash, role FROM users WHERE username = ?",
                (username,),
            ).fetchone()

            if account is None or not check_password_hash(account["password_hash"], password):
                flash("Invalid username or password.", "error")
                return render_login_page(active_form=expected_role, status_code=401)

            # Clicking "Manager Login" does not grant manager access: check stored DB role.
            if account["role"] != expected_role:
                flash(
                    f"Access denied: this account is not registered as a {expected_role}.",
                    "error",
                )
                return render_login_page(active_form=expected_role, status_code=403)

            session.clear()
            session["user_id"] = account["id"]
            session["role"] = account["role"]

            flash(f"Welcome back, {account['full_name']}!", "success")
            if account["role"] == "manager":
                return redirect(url_for("manager_dashboard"))
            return redirect(url_for("customer_dashboard"))

        return render_login_page(active_form=expected_role)

    @app.route("/login/customer", methods=["GET", "POST"])
    def customer_login():
        return handle_role_login("customer")

    @app.route("/login/manager", methods=["GET", "POST"])
    def manager_login():
        return handle_role_login("manager")

    @app.route("/customer/register", methods=["GET", "POST"])
    def customer_register():
        user = get_current_user()
        if user is not None:
            if user["role"] == "manager":
                return redirect(url_for("manager_dashboard"))
            return redirect(url_for("customer_dashboard"))

        if request.method == "GET":
            return render_login_page(active_form="customer", login_tab="register")

        full_name = (request.form.get("full_name") or "").strip()
        username = (request.form.get("username") or "").strip().lower()
        email = normalize_email(request.form.get("email"))
        password = request.form.get("password") or ""
        reg_values = {"full_name": full_name, "username": username, "email": email}

        if len(full_name) < 2 or len(full_name) > 80:
            flash("Please enter your full name (2–80 characters).", "error")
            return render_login_page(
                active_form="customer", status_code=400, login_tab="register", reg_values=reg_values
            )

        if not re.fullmatch(r"[a-z0-9_]{3,24}", username):
            flash("Username must be 3–24 lowercase letters, numbers, or underscores.", "error")
            return render_login_page(
                active_form="customer", status_code=400, login_tab="register", reg_values=reg_values
            )

        if email and not is_valid_email(email):
            flash("Please enter a valid Gmail address (or leave it blank).", "error")
            return render_login_page(
                active_form="customer", status_code=400, login_tab="register", reg_values=reg_values
            )

        if len(password) < 6:
            flash("Password must be at least 6 characters long.", "error")
            return render_login_page(
                active_form="customer", status_code=400, login_tab="register", reg_values=reg_values
            )

        db = get_db()
        if db.execute("SELECT 1 FROM users WHERE username = ?", (username,)).fetchone():
            flash("That username is already taken. Please choose another.", "error")
            return render_login_page(
                active_form="customer", status_code=409, login_tab="register", reg_values=reg_values
            )

        if email and db.execute(
            "SELECT 1 FROM users WHERE lower(email) = lower(?)", (email,)
        ).fetchone():
            flash("That Gmail address is already linked to another account.", "error")
            return render_login_page(
                active_form="customer", status_code=409, login_tab="register", reg_values=reg_values
            )

        # Strictly force role='customer' on self-registration; managers can never self-register.
        cur = db.execute(
            """
            INSERT INTO users (username, full_name, password_hash, role, email)
            VALUES (?, ?, ?, 'customer', ?)
            """,
            (username, full_name, generate_password_hash(password), email),
        )
        db.commit()

        session.clear()
        session["user_id"] = cur.lastrowid
        session["role"] = "customer"
        flash(f"Account created! Welcome to Sonamonir Rannaghor, {full_name}.", "success")
        return redirect(url_for("customer_dashboard"))

    @app.route("/login/otp/request", methods=["POST"])
    def login_otp_request():
        expected_role = (request.form.get("expected_role") or "").strip().lower()
        email = normalize_email(request.form.get("email"))
        if expected_role not in ("customer", "manager"):
            flash("Invalid portal selection.", "error")
            return render_login_page(active_form="customer", status_code=400, login_tab="otp")

        if not is_valid_email(email):
            flash("Please enter a valid Gmail address.", "error")
            return render_login_page(
                active_form=expected_role, status_code=400, login_tab="otp", otp_email=email
            )

        db = get_db()
        account = db.execute(
            "SELECT id, username, full_name, email, role FROM users WHERE lower(email) = lower(?)",
            (email,),
        ).fetchone()

        if account is None:
            flash(
                "This Gmail is not linked to any member account. Ask the kitchen manager to link your Gmail.",
                "error",
            )
            return render_login_page(
                active_form=expected_role, status_code=401, login_tab="otp", otp_email=email
            )

        if account["role"] != expected_role:
            flash(
                f"Access denied: this account is not registered as a {expected_role}.",
                "error",
            )
            return render_login_page(
                active_form=expected_role, status_code=403, login_tab="otp", otp_email=email
            )

        ok, msg = create_and_send_otp(
            db,
            account,
            expected_role,
            enforce_cooldown=not bool(app.config.get("TESTING")),
        )
        if not ok:
            flash(msg, "error")
            return render_login_page(
                active_form=expected_role, status_code=400, login_tab="otp", otp_email=email
            )

        flash(msg, "success")
        return render_login_page(
            active_form=expected_role,
            login_tab="otp",
            otp_email=email,
            otp_sent=True,
        )

    @app.route("/login/otp/verify", methods=["POST"])
    def login_otp_verify():
        expected_role = (request.form.get("expected_role") or "").strip().lower()
        email = normalize_email(request.form.get("email"))
        otp_code = (request.form.get("otp_code") or "").strip()

        if expected_role not in ("customer", "manager"):
            flash("Invalid portal selection.", "error")
            return render_login_page(active_form="customer", status_code=400, login_tab="otp")

        if not is_valid_email(email):
            flash("Please enter your Gmail address.", "error")
            return render_login_page(
                active_form=expected_role, status_code=400, login_tab="otp", otp_email=email
            )

        db = get_db()
        account = db.execute(
            "SELECT id, username, full_name, email, role FROM users WHERE lower(email) = lower(?)",
            (email,),
        ).fetchone()
        if account is None or account["role"] != expected_role:
            flash(
                f"Access denied: no {expected_role} account matches this Gmail.",
                "error",
            )
            return render_login_page(
                active_form=expected_role, status_code=403, login_tab="otp", otp_email=email
            )

        ok, msg = verify_user_otp(db, account, expected_role, otp_code)
        if not ok:
            flash(msg, "error")
            return render_login_page(
                active_form=expected_role,
                status_code=401,
                login_tab="otp",
                otp_email=email,
                otp_sent=True,
            )

        session.clear()
        session["user_id"] = account["id"]
        session["role"] = account["role"]
        flash(f"Welcome back, {account['full_name']}!", "success")
        if account["role"] == "manager":
            return redirect(url_for("manager_dashboard"))
        return redirect(url_for("customer_dashboard"))

    @app.route("/logout", methods=["POST"])
    def logout():
        session.clear()
        flash("You have been logged out.", "success")
        return redirect(url_for("index"))

    @app.route("/customer/dashboard")
    @role_required("customer")
    def customer_dashboard():
        # Strictly load only the logged-in customer's own row from SQLite.
        db = get_db()
        customer = db.execute(
            "SELECT id, username, full_name, role, created_at FROM users WHERE id = ? AND role = 'customer'",
            (g.current_user["id"],),
        ).fetchone()
        if customer is None:
            session.clear()
            abort(403)

        if app.config.get("AUTO_SYNC_FROM_SHEET"):
            auto_sync_if_stale(db, app.config["SPREADSHEET_ID"])

        month_filter = (request.args.get("month") or "all").strip()
        months = get_available_months(db, customer_name=customer["full_name"])
        khata = get_khata_view_data(
            db,
            month_filter=month_filter,
            customers=[customer["full_name"]],
            customer_only=customer["full_name"],
        )

        monthly_rows = db.execute(
            """
            SELECT
                substr(meal_date, 1, 7) AS ym,
                SUM(CASE WHEN slot = 'morning' THEN amount ELSE 0 END) AS morning_total,
                SUM(CASE WHEN slot = 'noon' THEN amount ELSE 0 END) AS noon_total,
                SUM(CASE WHEN slot = 'night' THEN amount ELSE 0 END) AS night_total,
                SUM(amount) AS total
            FROM meal_entries
            WHERE customer_name = ?
            GROUP BY ym
            ORDER BY ym DESC
            """,
            (customer["full_name"],),
        ).fetchall()
        monthly_summary = [
            {
                "ym": r["ym"],
                "label": format_month_label(r["ym"]),
                "morning": round(float(r["morning_total"] or 0.0), 2),
                "noon": round(float(r["noon_total"] or 0.0), 2),
                "night": round(float(r["night_total"] or 0.0), 2),
                "total": round(float(r["total"] or 0.0), 2),
            }
            for r in monthly_rows
        ]
        all_time_total = round(sum(m["total"] for m in monthly_summary), 2)
        payment_rows = db.execute(
            """
            SELECT id, amount, payment_date, method, note
            FROM payments
            WHERE customer_name = ?
            ORDER BY payment_date DESC, id DESC
            LIMIT 15
            """,
            (customer["full_name"],),
        ).fetchall()
        customer_payments = [
            {
                "id": r["id"],
                "amount": round(float(r["amount"] or 0.0), 2),
                "display_date": format_display_date(r["payment_date"]),
                "method": r["method"],
                "note": r["note"],
            }
            for r in payment_rows
        ]
        total_paid_row = db.execute(
            "SELECT COALESCE(SUM(amount), 0) AS total_paid FROM payments WHERE customer_name = ?",
            (customer["full_name"],),
        ).fetchone()
        total_paid = round(float(total_paid_row["total_paid"] or 0.0), 2)
        balance_due = round(all_time_total - total_paid, 2)

        menu_items = [
            row["name"]
            for row in db.execute("SELECT name FROM menu_items ORDER BY id").fetchall()
        ]
        order_rows = db.execute(
            """
            SELECT id, order_date, slot, item_name, quantity, notes, status, created_at
            FROM meal_orders
            WHERE customer_username = ?
            ORDER BY id DESC
            LIMIT 20
            """,
            (customer["username"],),
        ).fetchall()
        customer_orders = [
            {
                "id": r["id"],
                "order_date": r["order_date"],
                "display_date": format_display_date(r["order_date"]),
                "slot": r["slot"],
                "item_name": r["item_name"],
                "quantity": r["quantity"],
                "notes": r["notes"],
                "status": r["status"],
            }
            for r in order_rows
        ]

        return render_template(
            "customer_dashboard.html",
            user=customer,
            months=months,
            selected_month=month_filter,
            khata=khata,
            monthly_summary=monthly_summary,
            all_time_total=all_time_total,
            total_paid=total_paid,
            balance_due=balance_due,
            customer_payments=customer_payments,
            sync_meta=get_sync_meta(db),
            menu_items=menu_items,
            price_hints=DEFAULT_ITEM_PRICE_HINTS,
            customer_orders=customer_orders,
            today_iso=date.today().isoformat(),
        )

    @app.route("/customer/orders", methods=["POST"])
    @role_required("customer")
    def customer_place_order():
        order_date = (request.form.get("order_date") or "").strip()
        slot = (request.form.get("slot") or "").strip().lower()
        item_name = (request.form.get("item_name") or "").strip()
        qty_raw = (request.form.get("quantity") or "1").strip()
        notes = (request.form.get("notes") or "").strip()[:200]

        try:
            datetime.strptime(order_date, "%Y-%m-%d")
        except ValueError:
            flash("Please choose a valid order date.", "error")
            return redirect(url_for("customer_dashboard"))

        if slot not in SLOTS or not item_name:
            flash("Please select a meal slot and food item.", "error")
            return redirect(url_for("customer_dashboard"))

        try:
            quantity = int(qty_raw)
        except ValueError:
            quantity = 0
        if quantity < 1 or quantity > 20:
            flash("Quantity must be between 1 and 20.", "error")
            return redirect(url_for("customer_dashboard"))

        db = get_db()
        db.execute(
            """
            INSERT INTO meal_orders (customer_username, customer_name, order_date, slot, item_name, quantity, notes, status)
            VALUES (?, ?, ?, ?, ?, ?, ?, 'pending')
            """,
            (
                g.current_user["username"],
                g.current_user["full_name"],
                order_date,
                slot,
                item_name,
                quantity,
                notes,
            ),
        )
        db.commit()
        flash(
            f"Order placed: {item_name} ×{quantity} for {format_display_date(order_date)} ({slot.capitalize()}).",
            "success",
        )
        return redirect(url_for("customer_dashboard"))

    @app.route("/customer/orders/<int:order_id>/cancel", methods=["POST"])
    @role_required("customer")
    def customer_cancel_order(order_id: int):
        db = get_db()
        cur = db.execute(
            """
            UPDATE meal_orders
            SET status = 'cancelled'
            WHERE id = ? AND customer_username = ? AND status = 'pending'
            """,
            (order_id, g.current_user["username"]),
        )
        db.commit()
        if cur.rowcount == 0:
            flash("Order could not be cancelled.", "error")
        else:
            flash(f"Order #{order_id} cancelled.", "success")
        return redirect(url_for("customer_dashboard"))

    @app.route("/api/customer/assistant", methods=["POST"])
    @role_required("customer")
    def customer_assistant_api():
        payload = request.get_json(silent=True) or {}
        message = (payload.get("message") or "").strip()
        history = payload.get("history") if isinstance(payload.get("history"), list) else []
        if not message:
            return jsonify({"error": "Message cannot be empty."}), 400

        db = get_db()
        menu_items = [
            row["name"]
            for row in db.execute("SELECT name FROM menu_items ORDER BY id").fetchall()
        ]
        result = handle_assistant_message(
            db, g.current_user, message[:500], menu_items, history=history
        )
        return jsonify(result)

    @app.route("/manager/dashboard")
    @role_required("manager")
    def manager_dashboard():
        db = get_db()
        manager = db.execute(
            "SELECT id, username, full_name, role, created_at FROM users WHERE id = ? AND role = 'manager'",
            (g.current_user["id"],),
        ).fetchone()
        if manager is None:
            session.clear()
            abort(403)

        if app.config.get("AUTO_SYNC_FROM_SHEET"):
            auto_sync_if_stale(db, app.config["SPREADSHEET_ID"])

        sync_meta = get_sync_meta(db)
        sync_driver_code, sync_driver_label = get_sync_driver_info()
        saved_key = sync_meta.pop("gemini_api_key", "")
        sync_meta.pop("gmail_app_password", None)
        sync_meta.pop("gmail_sender_email", None)
        gmail_sender, _gmail_pass, gmail_source = get_gmail_smtp_config(db)
        gmail_otp_enabled = is_gmail_otp_configured(db)
        if gmail_source == "environment":
            gmail_status = f"Configured via Env ({gmail_sender})"
        elif gmail_source == "saved":
            gmail_status = f"Configured ({gmail_sender})"
        else:
            gmail_status = "Not configured"

        if (os.environ.get("GEMINI_API_KEY") or "").strip():
            gemini_status = "Configured via Environment"
        elif saved_key:
            tail = saved_key[-4:] if len(saved_key) >= 4 else "****"
            gemini_status = f"Configured (••••{tail})"
        else:
            gemini_status = "Not configured (Smart Mode active)"
        customers = get_khata_customers(db, sync_meta)
        month_filter = (request.args.get("month") or "all").strip()
        months = get_available_months(db)
        khata = get_khata_view_data(db, month_filter=month_filter, customers=customers)

        menu_items = [
            row["name"]
            for row in db.execute("SELECT name FROM menu_items ORDER BY id").fetchall()
        ]
        customer_accounts = db.execute(
            "SELECT username, full_name, email FROM users WHERE role = 'customer' ORDER BY id"
        ).fetchall()
        manager_email = (
            db.execute("SELECT email FROM users WHERE id = ?", (manager["id"],)).fetchone()["email"]
            or ""
        )
        order_rows = db.execute(
            """
            SELECT id, customer_name, order_date, slot, item_name, quantity, notes, status
            FROM meal_orders
            ORDER BY CASE WHEN status = 'pending' THEN 0 ELSE 1 END, id DESC
            LIMIT 30
            """
        ).fetchall()
        recent_orders = [
            {
                "id": r["id"],
                "customer_name": r["customer_name"],
                "order_date": r["order_date"],
                "display_date": format_display_date(r["order_date"]),
                "slot": r["slot"],
                "item_name": r["item_name"],
                "quantity": r["quantity"],
                "notes": r["notes"],
                "status": r["status"],
            }
            for r in order_rows
        ]

        # All-time member billed/paid/due & Meal Share % analytics
        billed_rows = db.execute(
            "SELECT customer_name, SUM(amount) AS total FROM meal_entries GROUP BY customer_name"
        ).fetchall()
        billed_all_map = {r["customer_name"]: round(float(r["total"] or 0.0), 2) for r in billed_rows}
        paid_rows = db.execute(
            "SELECT customer_name, SUM(amount) AS total FROM payments GROUP BY customer_name"
        ).fetchall()
        paid_all_map = {r["customer_name"]: round(float(r["total"] or 0.0), 2) for r in paid_rows}
        all_time_billed = round(sum(billed_all_map.values()), 2)
        total_collected = round(sum(paid_all_map.values()), 2)
        total_due = round(all_time_billed - total_collected, 2)

        member_shares = []
        for cname in customers:
            b = billed_all_map.get(cname, 0.0)
            p = paid_all_map.get(cname, 0.0)
            pct = round((b / all_time_billed * 100), 1) if all_time_billed > 0 else 0.0
            member_shares.append(
                {
                    "name": cname,
                    "billed": b,
                    "paid": p,
                    "due": round(b - p, 2),
                    "share_pct": pct,
                }
            )

        monthly_rev_rows = db.execute(
            """
            SELECT substr(meal_date, 1, 7) AS ym, SUM(amount) AS total, COUNT(*) AS meals
            FROM meal_entries
            GROUP BY ym
            ORDER BY ym ASC
            """
        ).fetchall()
        max_monthly_rev = max((float(r["total"] or 0.0) for r in monthly_rev_rows), default=1.0) or 1.0
        monthly_revenue = [
            {
                "ym": r["ym"],
                "label": format_month_label(r["ym"]),
                "total": round(float(r["total"] or 0.0), 2),
                "meals": int(r["meals"] or 0),
                "bar_pct": round(float(r["total"] or 0.0) / max_monthly_rev * 100, 1),
            }
            for r in monthly_rev_rows
        ]

        recent_payment_rows = db.execute(
            """
            SELECT id, customer_name, amount, payment_date, method, note
            FROM payments
            ORDER BY payment_date DESC, id DESC
            LIMIT 10
            """
        ).fetchall()
        recent_payments = [
            {
                "id": r["id"],
                "customer_name": r["customer_name"],
                "amount": round(float(r["amount"] or 0.0), 2),
                "display_date": format_display_date(r["payment_date"]),
                "method": r["method"],
                "note": r["note"],
            }
            for r in recent_payment_rows
        ]

        return render_template(
            "manager_dashboard.html",
            user=manager,
            manager_email=manager_email,
            sync_meta=sync_meta,
            sync_driver_code=sync_driver_code,
            sync_driver_label=sync_driver_label,
            gemini_status=gemini_status,
            gmail_otp_enabled=gmail_otp_enabled,
            gmail_status=gmail_status,
            gmail_sender=gmail_sender,
            customers=customers,
            months=months,
            selected_month=month_filter,
            khata=khata,
            menu_items=menu_items,
            customer_accounts=customer_accounts,
            recent_orders=recent_orders,
            member_shares=member_shares,
            monthly_revenue=monthly_revenue,
            recent_payments=recent_payments,
            all_time_billed=all_time_billed,
            total_collected=total_collected,
            total_due=total_due,
            today_iso=date.today().isoformat(),
        )

    @app.route("/manager/settings/gemini", methods=["POST"])
    @role_required("manager")
    def manager_save_gemini_key():
        action = (request.form.get("action") or "save").strip().lower()
        db = get_db()
        if action == "test":
            ok, msg = test_gemini_connection(get_gemini_api_key(db))
            flash(f"Gemini test: {msg}", "success" if ok else "error")
            return redirect(url_for("manager_dashboard"))

        if action == "clear":
            db.execute("DELETE FROM sync_metadata WHERE key = 'gemini_api_key'")
            db.commit()
            flash("Saved Gemini API key cleared. Using Smart Mode (unless GEMINI_API_KEY env var is set).", "success")
            return redirect(url_for("manager_dashboard"))

        api_key = (request.form.get("gemini_api_key") or "").strip()
        if not api_key:
            flash("Please paste a valid Gemini API key.", "error")
            return redirect(url_for("manager_dashboard"))

        db.execute(
            """
            INSERT INTO sync_metadata (key, value) VALUES ('gemini_api_key', ?)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value
            """,
            (api_key,),
        )
        db.commit()
        flash("Gemini API key saved! Customer AI Assistant & Kitchen Copilot now use Gemini AI.", "success")
        return redirect(url_for("manager_dashboard"))

    @app.route("/manager/settings/gmail", methods=["POST"])
    @role_required("manager")
    def manager_save_gmail_smtp():
        action = (request.form.get("action") or "save").strip().lower()
        db = get_db()

        if action == "clear":
            db.execute(
                "DELETE FROM sync_metadata WHERE key IN ('gmail_sender_email', 'gmail_app_password')"
            )
            db.commit()
            flash("Saved Gmail SMTP credentials cleared.", "success")
            return redirect(url_for("manager_dashboard"))

        if action == "test":
            sender, app_pass, _ = get_gmail_smtp_config(db)
            if not sender or not app_pass:
                flash("Please save Sender Gmail & App Password first.", "error")
                return redirect(url_for("manager_dashboard"))
            test_to = normalize_email(request.form.get("test_recipient")) or sender
            if not is_valid_email(test_to):
                flash("Please enter a valid recipient email for testing.", "error")
                return redirect(url_for("manager_dashboard"))
            try:
                send_gmail_otp_email(sender, app_pass, test_to, "123456", g.current_user["full_name"], "manager")
                flash(f"Test OTP email sent to {test_to} via {sender}!", "success")
            except Exception as exc:
                flash(f"Gmail SMTP test failed: {exc}", "error")
            return redirect(url_for("manager_dashboard"))

        sender_email = normalize_email(request.form.get("gmail_sender_email"))
        app_password = (request.form.get("gmail_app_password") or "").strip().replace(" ", "")
        if not is_valid_email(sender_email) or not app_password:
            flash("Please provide both a valid Sender Gmail and a 16-character Google App Password.", "error")
            return redirect(url_for("manager_dashboard"))

        for key, value in (
            ("gmail_sender_email", sender_email),
            ("gmail_app_password", app_password),
        ):
            db.execute(
                """
                INSERT INTO sync_metadata (key, value) VALUES (?, ?)
                ON CONFLICT(key) DO UPDATE SET value = excluded.value
                """,
                (key, value),
            )
        db.commit()
        flash(f"Gmail OTP SMTP saved for {sender_email}!", "success")
        return redirect(url_for("manager_dashboard"))

    @app.route("/manager/users/email", methods=["POST"])
    @role_required("manager")
    def manager_update_user_email():
        username = (request.form.get("username") or "").strip()
        email = normalize_email(request.form.get("email"))
        if not username:
            flash("Invalid account selected.", "error")
            return redirect(url_for("manager_dashboard"))
        if email and not is_valid_email(email):
            flash("Please enter a valid Gmail address (or leave empty to unlink).", "error")
            return redirect(url_for("manager_dashboard"))

        db = get_db()
        target = db.execute("SELECT id, full_name FROM users WHERE username = ?", (username,)).fetchone()
        if target is None:
            flash("User account not found.", "error")
            return redirect(url_for("manager_dashboard"))

        if email:
            conflict = db.execute(
                "SELECT username FROM users WHERE lower(email) = lower(?) AND username != ?",
                (email, username),
            ).fetchone()
            if conflict is not None:
                flash(f"Gmail '{email}' is already assigned to {conflict['username']}.", "error")
                return redirect(url_for("manager_dashboard"))

        db.execute("UPDATE users SET email = ? WHERE username = ?", (email, username))
        db.commit()
        if email:
            flash(f"Linked {email} to {target['full_name']} ({username}) for Gmail OTP login.", "success")
        else:
            flash(f"Removed linked Gmail from {target['full_name']} ({username}).", "success")
        return redirect(url_for("manager_dashboard"))

    @app.route("/manager/payments/save", methods=["POST"])
    @role_required("manager")
    def manager_record_payment():
        customer_name = (request.form.get("customer_name") or "").strip()
        amount_raw = (request.form.get("amount") or "0").strip()
        payment_date = (request.form.get("payment_date") or date.today().isoformat()).strip()
        method = (request.form.get("method") or "UPI").strip()
        note = (request.form.get("note") or "").strip()[:120]

        try:
            datetime.strptime(payment_date, "%Y-%m-%d")
        except ValueError:
            flash("Please provide a valid payment date.", "error")
            return redirect(url_for("manager_dashboard"))

        try:
            amount = round(float(amount_raw), 2)
        except ValueError:
            amount = 0.0
        if not customer_name or amount <= 0:
            flash("Please select a customer and enter a payment amount greater than ₹0.", "error")
            return redirect(url_for("manager_dashboard"))

        db = get_db()
        db.execute(
            """
            INSERT INTO payments (customer_name, amount, payment_date, method, note)
            VALUES (?, ?, ?, ?, ?)
            """,
            (customer_name, amount, payment_date, method, note),
        )
        db.commit()
        flash(
            f"Recorded ₹{amount:.2f} ({method}) payment from {customer_name} on {format_display_date(payment_date)}.",
            "success",
        )
        return redirect(url_for("manager_dashboard"))

    @app.route("/manager/menu/add", methods=["POST"])
    @role_required("manager")
    def manager_add_menu_item():
        item_name = (request.form.get("item_name") or "").strip()
        if not item_name:
            flash("Please enter a dish name.", "error")
            return redirect(url_for("manager_dashboard"))
        db = get_db()
        db.execute("INSERT OR IGNORE INTO menu_items (name) VALUES (?)", (item_name,))
        db.commit()
        if app.config.get("SYNC_TO_SHEET_ON_EDIT"):
            ok, msg = push_menu_item_to_gsheet(db, app.config["SPREADSHEET_ID"], item_name)
            if ok:
                flash(f"Added '{item_name}' to menu items and synced to Google Sheet.", "success")
            else:
                flash(f"Added '{item_name}' locally ({msg}).", "success")
        else:
            flash(f"Added '{item_name}' to menu items.", "success")
        return redirect(url_for("manager_dashboard"))

    @app.route("/api/manager/assistant", methods=["POST"])
    @role_required("manager")
    def manager_assistant_api():
        payload = request.get_json(silent=True) or {}
        message = (payload.get("message") or "").strip()
        history = payload.get("history") if isinstance(payload.get("history"), list) else []
        if not message:
            return jsonify({"error": "Message cannot be empty."}), 400

        db = get_db()
        sync_meta = get_sync_meta(db)
        customers = get_khata_customers(db, sync_meta)
        menu_items = [
            row["name"]
            for row in db.execute("SELECT name FROM menu_items ORDER BY id").fetchall()
        ]

        def _push_logged(entry: dict):
            if not app.config.get("SYNC_TO_SHEET_ON_EDIT"):
                return True, "local test mode"
            return push_meal_entry_to_gsheet(
                db,
                app.config["SPREADSHEET_ID"],
                entry["meal_date"],
                entry["customer_name"],
                entry["slot"],
                entry["amount"],
                entry["item_name"],
            )

        result = handle_manager_assistant_message(
            db,
            message[:500],
            customers,
            menu_items,
            history=history,
            on_meal_logged=_push_logged,
        )
        return jsonify(result)

    @app.route("/manager/orders/<int:order_id>/confirm", methods=["POST"])
    @role_required("manager")
    def manager_confirm_order(order_id: int):
        amount_raw = (request.form.get("amount") or "0").strip()
        try:
            amount = round(float(amount_raw or 0), 2)
        except ValueError:
            flash("Please enter a valid ₹ amount.", "error")
            return redirect(url_for("manager_dashboard"))
        if amount < 0:
            flash("Amount cannot be negative.", "error")
            return redirect(url_for("manager_dashboard"))

        db = get_db()
        order = db.execute(
            "SELECT * FROM meal_orders WHERE id = ?",
            (order_id,),
        ).fetchone()
        if order is None:
            flash("Order not found.", "error")
            return redirect(url_for("manager_dashboard"))

        item_label = (
            f"{order['item_name']} ×{order['quantity']}"
            if order["quantity"] > 1
            else order["item_name"]
        )
        db.execute(
            "UPDATE meal_orders SET status = 'confirmed' WHERE id = ?",
            (order_id,),
        )
        db.execute(
            """
            INSERT INTO meal_entries (meal_date, customer_name, slot, amount, item_name)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(meal_date, customer_name, slot) DO UPDATE SET
                amount = excluded.amount,
                item_name = excluded.item_name,
                updated_at = CURRENT_TIMESTAMP
            """,
            (order["order_date"], order["customer_name"], order["slot"], amount, item_label),
        )
        db.commit()
        msg = (
            f"Confirmed order #{order_id} ({order['customer_name']}: {item_label}) "
            f"and added ₹{amount:.2f} to Daily Meal Khata."
        )
        if app.config.get("SYNC_TO_SHEET_ON_EDIT"):
            ok, sheet_msg = push_meal_entry_to_gsheet(
                db,
                app.config["SPREADSHEET_ID"],
                order["order_date"],
                order["customer_name"],
                order["slot"],
                amount,
                item_label,
            )
            if ok:
                flash(f"{msg} Synced to Google Sheet.", "success")
            else:
                flash(f"{msg} (Google Sheet not updated: {sheet_msg})", "error")
        else:
            flash(msg, "success")
        return redirect(url_for("manager_dashboard"))

    @app.route("/manager/orders/<int:order_id>/cancel", methods=["POST"])
    @role_required("manager")
    def manager_cancel_order(order_id: int):
        db = get_db()
        db.execute(
            "UPDATE meal_orders SET status = 'cancelled' WHERE id = ? AND status = 'pending'",
            (order_id,),
        )
        db.commit()
        flash(f"Order #{order_id} marked as cancelled.", "success")
        return redirect(url_for("manager_dashboard"))

    @app.route("/manager/sync", methods=["POST"])
    @role_required("manager")
    def manager_sync_sheet():
        db = get_db()
        try:
            result = fetch_and_sync_from_gsheets(db, app.config["SPREADSHEET_ID"])
            flash(
                f"Synced {result['entry_count']} meal entries across {result['active_days']} active days from \"{result['sheet_title']}\".",
                "success",
            )
        except Exception as exc:
            flash(f"Could not sync from Google Sheet: {exc}", "error")
        return redirect(url_for("manager_dashboard"))

    @app.route("/manager/meals/save", methods=["POST"])
    @role_required("manager")
    def manager_save_meal():
        meal_date_raw = (request.form.get("meal_date") or "").strip()
        customer_name = (request.form.get("customer_name") or "").strip()
        slot = (request.form.get("slot") or "").strip().lower()
        amount_raw = (request.form.get("amount") or "0").strip()
        item_name = (request.form.get("item_name") or "").strip()
        month_filter = (request.form.get("month") or "all").strip()

        try:
            datetime.strptime(meal_date_raw, "%Y-%m-%d")
        except ValueError:
            flash("Please provide a valid date.", "error")
            return redirect(url_for("manager_dashboard", month=month_filter))

        if not customer_name or slot not in SLOTS:
            flash("Please choose a valid customer and meal slot.", "error")
            return redirect(url_for("manager_dashboard", month=month_filter))

        try:
            amount = round(float(amount_raw or 0), 2)
        except ValueError:
            flash("Meal amount must be a valid number.", "error")
            return redirect(url_for("manager_dashboard", month=month_filter))

        if amount < 0:
            flash("Meal amount cannot be negative.", "error")
            return redirect(url_for("manager_dashboard", month=month_filter))

        db = get_db()
        if amount == 0 and not item_name:
            db.execute(
                """
                DELETE FROM meal_entries
                WHERE meal_date = ? AND customer_name = ? AND slot = ?
                """,
                (meal_date_raw, customer_name, slot),
            )
            base_msg = f"Cleared {slot.capitalize()} entry for {customer_name} on {format_display_date(meal_date_raw)}."
        else:
            db.execute(
                """
                INSERT INTO meal_entries (meal_date, customer_name, slot, amount, item_name)
                VALUES (?, ?, ?, ?, ?)
                ON CONFLICT(meal_date, customer_name, slot) DO UPDATE SET
                    amount = excluded.amount,
                    item_name = excluded.item_name,
                    updated_at = CURRENT_TIMESTAMP
                """,
                (meal_date_raw, customer_name, slot, amount, item_name),
            )
            base_msg = f"Saved {slot.capitalize()} meal for {customer_name} on {format_display_date(meal_date_raw)}."
        db.commit()

        if app.config.get("SYNC_TO_SHEET_ON_EDIT"):
            ok, sheet_msg = push_meal_entry_to_gsheet(
                db,
                app.config["SPREADSHEET_ID"],
                meal_date_raw,
                customer_name,
                slot,
                amount,
                item_name,
            )
            if ok:
                flash(f"{base_msg} Synced to Google Sheet.", "success")
            else:
                flash(f"{base_msg} (Google Sheet not updated: {sheet_msg})", "error")
        else:
            flash(base_msg, "success")
        return redirect(url_for("manager_dashboard", month=month_filter))

    @app.context_processor
    def inject_assistant_flags():
        return {"gemini_enabled": is_gemini_configured(get_db())}

    @app.route("/healthz")
    def healthz():
        return jsonify({"status": "ok"}), 200

    @app.route("/api/assistant", methods=["POST"])
    def unified_assistant_api():
        payload = request.get_json(silent=True) or {}
        message = (payload.get("message") or "").strip()
        history = payload.get("history") if isinstance(payload.get("history"), list) else []
        if not message:
            return jsonify({"error": "Message cannot be empty."}), 400

        db = get_db()
        menu_items = [
            row["name"]
            for row in db.execute("SELECT name FROM menu_items ORDER BY id").fetchall()
        ]
        user = get_current_user()
        if user is not None:
            if user["role"] == "customer":
                return jsonify(
                    handle_assistant_message(db, user, message[:500], menu_items, history=history)
                )
            abort(403)
        return jsonify(
            handle_public_assistant_message(
                message[:500],
                menu_items,
                api_key=get_gemini_api_key(db),
                history=history,
            )
        )

    @app.errorhandler(403)
    def forbidden(_error):
        user = get_current_user()
        return render_template("403.html", user=user), 403

    return app


app = create_app()

if __name__ == "__main__":
    port = int(os.environ.get("PORT", "5000"))
    debug = os.environ.get("FLASK_DEBUG", "0") == "1"
    app.run(host="0.0.0.0", port=port, debug=debug)
