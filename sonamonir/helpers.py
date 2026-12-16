import json
from functools import wraps
from pathlib import Path

from flask import (
    abort,
    current_app,
    flash,
    g,
    redirect,
    request,
    session,
    url_for,
)
from werkzeug.utils import secure_filename

from sheets_sync import SHEET_URL_TEMPLATE, SLOTS
from sonamonir.db import DatabaseConnection, get_database_dsn
from sonamonir.utils import (
    D,
    format_display_date,
    format_month_label,
    to_float,
    validate_csrf_token,
)

ALLOWED_IMAGE_EXTENSIONS = {".png", ".jpg", ".jpeg", ".webp"}


def get_db() -> DatabaseConnection:
    if "db" not in g:
        dsn = get_database_dsn(current_app.config["DATABASE"])
        g.db = DatabaseConnection(dsn)
    return g.db


def close_db(exception=None) -> None:
    db = g.pop("db", None)
    if db is not None:
        db.close()


def get_current_user():
    """Load active user from DB on every request, verifying session_version."""
    user_id = session.get("user_id")
    if user_id is None:
        return None
    db = get_db()
    user = db.execute(
        """
        SELECT id, username, full_name, role, email, phone, notes,
               is_active, avatar_path, language, theme, session_version, created_at
        FROM users WHERE id = ?
        """,
        (user_id,),
    ).fetchone()
    if user is None:
        return None
    if int(user["is_active"] if user["is_active"] is not None else 1) == 0:
        session.clear()
        return None
    sess_ver = session.get("session_version")
    if sess_ver is not None and int(sess_ver) != int(user["session_version"] or 1):
        session.clear()
        return None
    return user


def role_required(required_role: str):
    """Enforce authentication and DB-verified role on every protected route."""
    def decorator(view_func):
        @wraps(view_func)
        def wrapped_view(*args, **kwargs):
            user = get_current_user()
            if user is None:
                session.clear()
                flash("Please log in first to continue.", "error")
                return redirect(url_for("auth.index"))
            if user["role"] != required_role:
                abort(403)
            g.current_user = user
            return view_func(*args, **kwargs)

        return wrapped_view

    return decorator


def check_csrf_if_enabled() -> None:
    if not current_app.config.get("CSRF_ENABLED", True):
        return
    if request.method in ("POST", "PUT", "PATCH", "DELETE"):
        token = request.form.get("_csrf_token") or request.headers.get("X-CSRF-Token")
        if not validate_csrf_token(token):
            abort(403)


def get_setting(db: DatabaseConnection, key: str, default: str = "") -> str:
    row = db.execute("SELECT value FROM sync_metadata WHERE key = ?", (key,)).fetchone()
    return row["value"] if row is not None else default


def set_setting(db: DatabaseConnection, key: str, value: str) -> None:
    db.execute(
        """
        INSERT INTO sync_metadata (key, value) VALUES (?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
        """,
        (key, value),
    )
    db.commit()


def get_sync_meta(db: DatabaseConnection) -> dict:
    rows = db.execute("SELECT key, value FROM sync_metadata").fetchall()
    meta = {row["key"]: row["value"] for row in rows}
    spreadsheet_id = meta.get("spreadsheet_id", current_app.config["SPREADSHEET_ID"])
    meta["spreadsheet_id"] = spreadsheet_id
    meta["sheet_url"] = SHEET_URL_TEMPLATE.format(spreadsheet_id=spreadsheet_id)
    return meta


def get_khata_customers(db: DatabaseConnection, meta: dict) -> list[str]:
    customers: list[str] = []
    raw_customers = meta.get("customers_json")
    if raw_customers:
        try:
            customers = list(json.loads(raw_customers))
        except json.JSONDecodeError:
            customers = []
    for q in (
        "SELECT DISTINCT customer_name AS name FROM meal_entries ORDER BY customer_name",
        "SELECT full_name AS name FROM users WHERE role = 'customer' AND username != 'customer' ORDER BY id",
    ):
        for row in db.execute(q).fetchall():
            if row["name"] and row["name"] not in customers:
                customers.append(row["name"])
    return customers


def get_available_months(db: DatabaseConnection, customer_name: str | None = None) -> list[dict]:
    if customer_name:
        rows = db.execute(
            """
            SELECT DISTINCT substr(meal_date, 1, 7) AS ym
            FROM meal_entries
            WHERE customer_name = ? AND COALESCE(is_cancelled, 0) = 0
            ORDER BY ym DESC
            """,
            (customer_name,),
        ).fetchall()
    else:
        rows = db.execute(
            """
            SELECT DISTINCT substr(meal_date, 1, 7) AS ym
            FROM meal_entries
            WHERE COALESCE(is_cancelled, 0) = 0
            ORDER BY ym DESC
            """
        ).fetchall()
    return [{"value": r["ym"], "label": format_month_label(r["ym"])} for r in rows]


def get_khata_view_data(
    db: DatabaseConnection,
    month_filter: str,
    customers: list[str],
    customer_only: str | None = None,
    start_date: str | None = None,
    end_date: str | None = None,
    search_query: str = "",
) -> dict:
    query = """
        SELECT id, meal_date, customer_name, slot, amount, item_name, quantity, is_cancelled
        FROM meal_entries
        WHERE COALESCE(is_cancelled, 0) = 0
    """
    params: list[str] = []
    if month_filter and month_filter != "all":
        query += " AND substr(meal_date, 1, 7) = ?"
        params.append(month_filter)
    if start_date:
        query += " AND meal_date >= ?"
        params.append(start_date)
    if end_date:
        query += " AND meal_date <= ?"
        params.append(end_date)
    if customer_only:
        query += " AND customer_name = ?"
        params.append(customer_only)
    if search_query:
        like_term = f"%{search_query.strip()}%"
        query += " AND (item_name LIKE ? OR customer_name LIKE ? OR meal_date LIKE ?)"
        params.extend([like_term, like_term, like_term])
    query += " ORDER BY meal_date DESC, customer_name ASC"

    rows = db.execute(query, params).fetchall()

    days_map: dict[str, dict] = {}
    customer_totals = {name: D("0.00") for name in customers}
    slot_totals = {slot: D("0.00") for slot in SLOTS}
    grand_total = D("0.00")

    for row in rows:
        m_date = row["meal_date"]
        cname = row["customer_name"]
        slot = row["slot"]
        amount = D(row["amount"])
        item_name = row["item_name"] or ""

        if m_date not in days_map:
            days_map[m_date] = {
                "meal_date": m_date,
                "display_date": format_display_date(m_date),
                "customers": {
                    name: {
                        "slots": {
                            s: {"id": None, "amount": 0.0, "item_name": "", "quantity": 1}
                            for s in SLOTS
                        },
                        "total": 0.0,
                    }
                    for name in customers
                },
                "day_total": 0.0,
            }

        day_entry = days_map[m_date]
        if cname not in day_entry["customers"]:
            day_entry["customers"][cname] = {
                "slots": {
                    s: {"id": None, "amount": 0.0, "item_name": "", "quantity": 1}
                    for s in SLOTS
                },
                "total": 0.0,
            }
        if cname not in customer_totals:
            customer_totals[cname] = D("0.00")

        day_entry["customers"][cname]["slots"][slot] = {
            "id": row["id"],
            "amount": to_float(amount),
            "item_name": item_name,
            "quantity": int(row["quantity"] or 1),
        }
        day_entry["customers"][cname]["total"] = to_float(
            D(day_entry["customers"][cname]["total"]) + amount
        )
        day_entry["day_total"] = to_float(D(day_entry["day_total"]) + amount)
        customer_totals[cname] = customer_totals[cname] + amount
        slot_totals[slot] = slot_totals[slot] + amount
        grand_total = grand_total + amount

    return {
        "days": list(days_map.values()),
        "customer_totals": {k: to_float(v) for k, v in customer_totals.items()},
        "slot_totals": {k: to_float(v) for k, v in slot_totals.items()},
        "grand_total": to_float(grand_total),
    }


def save_uploaded_image(file_storage, subdir: str, prefix: str) -> str:
    """Validate and save an uploaded image into static/uploads/<subdir>/, returning static-relative path."""
    if file_storage is None or not getattr(file_storage, "filename", ""):
        return ""
    filename = secure_filename(file_storage.filename)
    ext = Path(filename).suffix.lower()
    if ext not in ALLOWED_IMAGE_EXTENSIONS:
        raise ValueError("Only PNG, JPG, JPEG, or WEBP images are allowed.")
    upload_dir = Path(current_app.root_path) / "static" / "uploads" / subdir
    upload_dir.mkdir(parents=True, exist_ok=True)
    final_name = f"{prefix}_{filename}"
    dest = upload_dir / final_name
    file_storage.save(str(dest))
    return f"uploads/{subdir}/{final_name}"
