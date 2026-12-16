import json
import sys
from collections import defaultdict
from datetime import datetime, timedelta
from decimal import Decimal
from pathlib import Path

from flask import (
    Blueprint,
    Response,
    current_app,
    flash,
    g,
    jsonify,
    redirect,
    render_template,
    request,
    send_file,
    url_for,
)
from werkzeug.security import generate_password_hash

import sheets_sync
from assistant import (
    DEFAULT_ITEM_PRICE_HINTS,
    get_gemini_api_key,
    handle_manager_assistant_message,
    is_gemini_configured,
    test_gemini_connection,
)
from otp_auth import (
    get_gmail_smtp_config,
    is_gmail_otp_configured,
    is_valid_email,
    normalize_email,
    send_gmail_otp_email,
)
from sheets_sync import (
    SLOTS,
    auto_sync_if_stale,
    enqueue_sheet_retry,
    generate_reconciliation_report,
    get_sync_driver_info,
    log_sheet_sync,
    process_retry_queue,
)
from sonamonir.db import (
    backup_sqlite_db,
    list_backups,
    restore_sqlite_backup,
)
from sonamonir.helpers import (
    get_available_months,
    get_db,
    get_khata_customers,
    get_khata_view_data,
    get_setting,
    get_sync_meta,
    role_required,
    save_uploaded_image,
    set_setting,
)
from sonamonir.services.billing import (
    build_upi_deep_link,
    calculate_customer_balances,
    export_khata_csv_bytes,
    export_khata_xlsx_bytes,
    generate_invoice_pdf_bytes,
    generate_monthly_bills,
    generate_unique_receipt_no,
)
from sonamonir.services.email_service import (
    build_whatsapp_bill_share_url,
    is_auto_email_enabled,
    render_bill_email_preview,
    send_due_reminder_email,
    send_order_status_email,
    send_payment_confirmation_email,
    send_transactional_email,
)
from sonamonir.services.expenses import (
    EXPENSE_CATEGORIES,
    calculate_expense_and_profit_metrics,
    calculate_partnership_settlement,
)
from sonamonir.utils import (
    D,
    create_notification,
    fmt_inr,
    format_display_date,
    format_month_label,
    log_audit,
    now_ist_str,
    resolve_date_range,
    to_float,
    today_ist,
)

manager_bp = Blueprint("manager", __name__)

ORDER_STATUSES = ("pending", "accepted", "preparing", "ready", "delivered", "cancelled")


def _app_callable(name: str, fallback):
    """Look up sync/Gemini callables on app module so existing monkeypatches work."""
    mod = sys.modules.get("app")
    return getattr(mod, name, fallback) if mod is not None else fallback


def _get_menu_catalog(db) -> list[dict]:
    rows = db.execute(
        "SELECT id, name, category, price, image_url, is_available FROM menu_items ORDER BY category ASC, id ASC"
    ).fetchall()
    catalog = []
    for row in rows:
        item = dict(row)
        if not item.get("price") or float(item["price"]) <= 0:
            item["price"] = float(DEFAULT_ITEM_PRICE_HINTS.get(item["name"], 50.0))
        item["is_available"] = int(item.get("is_available") if item.get("is_available") is not None else 1)
        catalog.append(item)
    return catalog


def _build_manager_charts(
    db,
    start_date: str | None,
    end_date: str | None,
    balances: dict,
    month_filter: str = "all",
) -> dict:
    """Compute Chart.js datasets strictly using Decimal-safe backend aggregations."""
    where_meal = "WHERE COALESCE(is_cancelled, 0) = 0"
    m_params: list[str] = []
    if month_filter and month_filter != "all":
        where_meal += " AND substr(meal_date, 1, 7) = ?"
        m_params.append(month_filter)
    if start_date:
        where_meal += " AND meal_date >= ?"
        m_params.append(start_date)
    if end_date:
        where_meal += " AND meal_date <= ?"
        m_params.append(end_date)

    # 1. Daily sales trend
    daily_rows = db.execute(
        f"""
        SELECT meal_date, COALESCE(SUM(amount), 0) AS total
        FROM meal_entries {where_meal}
        GROUP BY meal_date ORDER BY meal_date ASC
        """,
        m_params,
    ).fetchall()
    daily_rows = daily_rows[-31:]
    daily_labels = [format_display_date(r["meal_date"]) for r in daily_rows]
    daily_values = [to_float(D(r["total"])) for r in daily_rows]

    # 2 & 3 & 4. Monthly revenue, Income vs Expenses, Profit & Loss
    rev_by_m = {
        r["ym"]: D(r["rev"])
        for r in db.execute(
            """
            SELECT substr(meal_date, 1, 7) AS ym, COALESCE(SUM(amount), 0) AS rev
            FROM meal_entries WHERE COALESCE(is_cancelled, 0) = 0
            GROUP BY ym ORDER BY ym ASC
            """
        ).fetchall()
        if r["ym"]
    }
    exp_by_m = {
        r["ym"]: D(r["exp"])
        for r in db.execute(
            """
            SELECT substr(expense_date, 1, 7) AS ym, COALESCE(SUM(amount), 0) AS exp
            FROM expenses WHERE COALESCE(is_deleted, 0) = 0
            GROUP BY ym ORDER BY ym ASC
            """
        ).fetchall()
        if r["ym"]
    }
    all_months = sorted(set(rev_by_m.keys()) | set(exp_by_m.keys()))[-12:]
    monthly_labels = [format_month_label(m) for m in all_months]
    monthly_rev = [to_float(rev_by_m.get(m, Decimal("0.00"))) for m in all_months]
    monthly_exp = [to_float(exp_by_m.get(m, Decimal("0.00"))) for m in all_months]
    monthly_profit = [
        to_float(rev_by_m.get(m, Decimal("0.00")) - exp_by_m.get(m, Decimal("0.00")))
        for m in all_months
    ]

    # 5. Most popular dishes
    pop_rows = db.execute(
        f"""
        SELECT COALESCE(NULLIF(TRIM(item_name), ''), 'Standard Meal') AS dish,
               COUNT(*) AS cnt,
               COALESCE(SUM(amount), 0) AS rev
        FROM meal_entries {where_meal}
        GROUP BY dish ORDER BY cnt DESC, rev DESC LIMIT 8
        """,
        m_params,
    ).fetchall()
    popular_labels = [r["dish"] for r in pop_rows]
    popular_counts = [int(r["cnt"] or 0) for r in pop_rows]

    # 6. Customer-wise sales
    cust_sales = sorted(
        [(c["name"], c["meal_charges"]) for c in balances["customers"] if c["meal_charges"] > 0],
        key=lambda x: x[1],
        reverse=True,
    )[:10]
    customer_labels = [x[0] for x in cust_sales]
    customer_values = [x[1] for x in cust_sales]

    # 7. Payment collection progress
    collected_total = balances["total_verified_paid"]
    outstanding_due = balances["total_due"]

    # 8. Lunch vs Dinner vs Morning distribution
    slot_map = {"morning": 0.0, "noon": 0.0, "night": 0.0}
    for r in db.execute(
        f"SELECT slot, COALESCE(SUM(amount), 0) AS total FROM meal_entries {where_meal} GROUP BY slot",
        m_params,
    ).fetchall():
        slot_map[r["slot"]] = to_float(D(r["total"]))

    return {
        "daily_labels": daily_labels,
        "daily_values": daily_values,
        "monthly_labels": monthly_labels,
        "monthly_rev": monthly_rev,
        "monthly_exp": monthly_exp,
        "monthly_profit": monthly_profit,
        "popular_labels": popular_labels,
        "popular_counts": popular_counts,
        "customer_labels": customer_labels,
        "customer_values": customer_values,
        "collection_values": [collected_total, outstanding_due],
        "slot_values": [slot_map["morning"], slot_map["noon"], slot_map["night"]],
    }


def _sync_entry_or_queue(db, meal_date: str, customer_name: str, slot: str, amount: float, item_name: str) -> tuple[bool, str]:
    push_fn = _app_callable("push_meal_entry_to_gsheet", sheets_sync.push_meal_entry_to_gsheet)
    ok, msg = push_fn(
        db,
        current_app.config["SPREADSHEET_ID"],
        meal_date,
        customer_name,
        slot,
        amount,
        item_name,
    )
    if ok:
        log_sheet_sync(db, "push", "ok", f"{meal_date} {customer_name} {slot}")
    else:
        log_sheet_sync(db, "push", "failed", f"{meal_date} {customer_name} {slot}", msg)
        enqueue_sheet_retry(
            db,
            "meal_entry",
            {
                "meal_date": meal_date,
                "customer_name": customer_name,
                "slot": slot,
                "amount": amount,
                "item_name": item_name,
            },
            msg,
        )
    return ok, msg


@manager_bp.route("/manager/dashboard")
@role_required("manager")
def manager_dashboard():
    db = get_db()
    if current_app.config.get("AUTO_SYNC_FROM_SHEET"):
        auto_sync_if_stale(db, current_app.config["SPREADSHEET_ID"], ttl_seconds=120)

    sync_meta = get_sync_meta(db)
    customers = get_khata_customers(db, sync_meta)
    months = get_available_months(db)
    month_filter = request.args.get("month", "all").strip() or "all"
    range_preset = request.args.get("range", "all").strip() or "all"
    custom_start = request.args.get("start_date", "").strip()
    custom_end = request.args.get("end_date", "").strip()
    customer_filter = request.args.get("customer", "").strip() or None
    search_query = request.args.get("q", "").strip()

    start_date, end_date, range_preset = resolve_date_range(range_preset, custom_start, custom_end)
    khata = get_khata_view_data(
        db,
        month_filter,
        customers,
        customer_only=customer_filter,
        start_date=start_date,
        end_date=end_date,
        search_query=search_query,
    )

    today_str = today_ist().isoformat()
    current_ym = today_str[:7]

    # Real-time 11 KPI summary metrics (always computed cleanly)
    today_meals_row = db.execute(
        """
        SELECT COALESCE(SUM(amount), 0) AS rev, COUNT(*) AS cnt
        FROM meal_entries WHERE meal_date = ? AND COALESCE(is_cancelled, 0) = 0
        """,
        (today_str,),
    ).fetchone()
    today_revenue = to_float(D(today_meals_row["rev"]))
    today_meal_count = int(today_meals_row["cnt"] or 0)

    monthly_billed = to_float(
        D(
            db.execute(
                """
                SELECT COALESCE(SUM(amount), 0) AS rev
                FROM meal_entries WHERE substr(meal_date, 1, 7) = ? AND COALESCE(is_cancelled, 0) = 0
                """,
                (current_ym,),
            ).fetchone()["rev"]
        )
    )
    daily_expenses = to_float(
        D(
            db.execute(
                """
                SELECT COALESCE(SUM(amount), 0) AS exp
                FROM expenses WHERE expense_date = ? AND COALESCE(is_deleted, 0) = 0
                """,
                (today_str,),
            ).fetchone()["exp"]
        )
    )
    monthly_metrics = calculate_expense_and_profit_metrics(
        db, start_date=f"{current_ym}-01", end_date=f"{current_ym}-31"
    )
    period_metrics = calculate_expense_and_profit_metrics(
        db, start_date=start_date, end_date=end_date
    )

    balances = calculate_customer_balances(db, customers)
    active_customer_count = sum(1 for c in balances["customers"] if c.get("is_active", 1) == 1)

    orders = db.execute(
        """
        SELECT * FROM meal_orders
        ORDER BY CASE WHEN status = 'pending' THEN 0 ELSE 1 END, id DESC
        LIMIT 80
        """
    ).fetchall()
    pending_orders_count = sum(1 for o in orders if o["status"] == "pending")

    recent_payments = db.execute(
        """
        SELECT * FROM payments
        ORDER BY CASE WHEN status = 'pending' THEN 0 ELSE 1 END, payment_date DESC, id DESC
        LIMIT 40
        """
    ).fetchall()

    menu_catalog = _get_menu_catalog(db)
    menu_items = [m["name"] for m in menu_catalog]
    categories = [
        r["name"] for r in db.execute("SELECT name FROM menu_categories ORDER BY sort_order, id").fetchall()
    ]

    gemini_key = get_gemini_api_key(db)
    gemini_masked = f"••••{gemini_key[-4:]}" if len(gemini_key) >= 4 else ""
    gmail_sender, _, gmail_source = get_gmail_smtp_config(db)
    driver_code, driver_label = get_sync_driver_info()
    sync_error = sync_meta.get("last_sync_error", "")

    managed_accounts = db.execute(
        """
        SELECT id, username, full_name, role, email, phone, is_active
        FROM users WHERE username != 'customer' ORDER BY role DESC, id ASC
        """
    ).fetchall()

    retry_pending_count = int(
        db.execute("SELECT COUNT(*) AS cnt FROM sheets_retry_queue WHERE status = 'pending'").fetchone()["cnt"]
    )
    sync_logs = db.execute(
        "SELECT * FROM sheets_sync_log ORDER BY id DESC LIMIT 12"
    ).fetchall()
    email_logs = db.execute(
        "SELECT * FROM email_logs ORDER BY id DESC LIMIT 15"
    ).fetchall()
    audit_logs = db.execute(
        "SELECT * FROM audit_logs ORDER BY id DESC LIMIT 15"
    ).fetchall()

    backup_dir = Path(current_app.root_path) / "backups"
    backups = list_backups(backup_dir)

    charts = _build_manager_charts(db, start_date, end_date, balances, month_filter=month_filter)
    partnership = calculate_partnership_settlement(db, start_date=start_date, end_date=end_date)

    upi_id = get_setting(db, "upi_id", "")
    payee_name = get_setting(db, "upi_payee_name", "Sonamonir Rannaghor")
    order_cutoff = get_setting(db, "order_cutoff_time", "22:00")
    auto_email_enabled = is_auto_email_enabled(db)

    summary = {
        "total_billed": balances["total_billed"],
        "total_paid": balances["total_verified_paid"],
        "total_due": balances["total_due"],
        "total_advance": balances["total_advance"],
        "today_revenue": today_revenue,
        "today_meals": today_meal_count,
        "monthly_billed": monthly_billed,
        "daily_expenses": daily_expenses,
        "monthly_expenses": monthly_metrics["total_expenses"],
        "monthly_net_profit": monthly_metrics["net_profit"],
        "period_net_profit": period_metrics["net_profit"],
        "active_customers": active_customer_count,
        "pending_orders": pending_orders_count,
        "pending_payments": sum(1 for p in recent_payments if p["status"] == "pending"),
    }

    return render_template(
        "manager_dashboard.html",
        user=g.current_user,
        sync_meta=sync_meta,
        sync_driver=driver_label,
        sync_driver_code=driver_code,
        sync_error=sync_error,
        months=months,
        month_filter=month_filter,
        range_preset=range_preset,
        start_date=start_date or "",
        end_date=end_date or "",
        customer_filter=customer_filter or "",
        search_query=search_query,
        customers=customers,
        khata=khata,
        summary=summary,
        customer_ledger=balances["customers"],
        recent_payments=recent_payments,
        orders=orders,
        order_statuses=ORDER_STATUSES,
        menu_items=menu_items,
        menu_catalog=menu_catalog,
        categories=categories,
        today_iso=today_str,
        current_ym=current_ym,
        price_hints=DEFAULT_ITEM_PRICE_HINTS,
        gemini_configured=bool(gemini_key),
        gemini_masked=gemini_masked,
        gmail_configured=is_gmail_otp_configured(db),
        gmail_sender=gmail_sender,
        gmail_source=gmail_source,
        managed_accounts=managed_accounts,
        charts=charts,
        partnership=partnership,
        upi_id=upi_id,
        payee_name=payee_name,
        order_cutoff=order_cutoff,
        auto_email_enabled=auto_email_enabled,
        retry_pending_count=retry_pending_count,
        sync_logs=sync_logs,
        email_logs=email_logs,
        audit_logs=audit_logs,
        backups=backups,
        reconciliation=None,
    )


# ---------------- CUSTOMER MANAGEMENT PAGE & ACTIONS ----------------


@manager_bp.route("/manager/customers", methods=["GET", "POST"])
@role_required("manager")
def manager_customers():
    db = get_db()
    if request.method == "POST":
        action = (request.form.get("action") or "add").strip().lower()

        if action == "add":
            full_name = (request.form.get("full_name") or "").strip()
            username = (request.form.get("username") or "").strip().lower()
            email = normalize_email(request.form.get("email"))
            phone = (request.form.get("phone") or "").strip()
            notes = (request.form.get("notes") or "").strip()[:300]
            try:
                opening_due = to_float(D(request.form.get("opening_due") or 0))
                opening_advance = to_float(D(request.form.get("opening_advance") or 0))
            except ValueError:
                flash("Opening balances must be valid numbers.", "error")
                return redirect(url_for("manager.manager_customers"))

            if not full_name:
                flash("Customer full name is required.", "error")
                return redirect(url_for("manager.manager_customers"))

            if not username:
                base = "".join(ch for ch in full_name.lower() if ch.isalnum())[:12] or "cust"
                username = base
                idx = 1
                while db.execute("SELECT 1 FROM users WHERE username = ?", (username,)).fetchone():
                    idx += 1
                    username = f"{base}{idx}"

            if db.execute("SELECT 1 FROM users WHERE username = ?", (username,)).fetchone():
                flash(f"Username '{username}' is already taken.", "error")
                return redirect(url_for("manager.manager_customers"))

            if email:
                if not is_valid_email(email):
                    flash("Invalid email address.", "error")
                    return redirect(url_for("manager.manager_customers"))
                if db.execute("SELECT 1 FROM users WHERE lower(email) = lower(?)", (email,)).fetchone():
                    flash(f"Email '{email}' is already registered.", "error")
                    return redirect(url_for("manager.manager_customers"))

            password = (request.form.get("password") or "sonamonir123").strip()
            db.execute(
                """
                INSERT INTO users
                (username, full_name, password_hash, role, email, phone, notes, opening_due, opening_advance, is_active)
                VALUES (?, ?, ?, 'customer', ?, ?, ?, ?, ?, 1)
                """,
                (
                    username,
                    full_name,
                    generate_password_hash(password),
                    email,
                    phone,
                    notes,
                    opening_due,
                    opening_advance,
                ),
            )
            db.commit()
            log_audit(db, g.current_user["username"], "manager", "customer_add", "user", username, {"full_name": full_name})
            flash(f"Added customer {full_name} (@{username}).", "success")
            return redirect(url_for("manager.manager_customers"))

        if action == "edit":
            user_id = request.form.get("user_id", type=int)
            if not user_id:
                flash("Missing customer record.", "error")
                return redirect(url_for("manager.manager_customers"))
            target = db.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()
            if target is None:
                flash("Customer not found.", "error")
                return redirect(url_for("manager.manager_customers"))

            email = normalize_email(request.form.get("email"))
            phone = (request.form.get("phone") or "").strip()
            notes = (request.form.get("notes") or "").strip()[:300]
            opening_due = to_float(D(request.form.get("opening_due") or 0))
            opening_advance = to_float(D(request.form.get("opening_advance") or 0))
            db.execute(
                """
                UPDATE users SET email = ?, phone = ?, notes = ?, opening_due = ?, opening_advance = ?
                WHERE id = ?
                """,
                (email, phone, notes, opening_due, opening_advance, user_id),
            )
            db.commit()
            log_audit(db, g.current_user["username"], "manager", "customer_edit", "user", target["username"], {"opening_due": opening_due, "opening_advance": opening_advance})
            flash(f"Updated customer {target['full_name']}.", "success")
            return redirect(url_for("manager.manager_customers"))

        if action in ("toggle_active", "archive"):
            user_id = request.form.get("user_id", type=int)
            target = db.execute("SELECT id, username, full_name, is_active FROM users WHERE id = ?", (user_id,)).fetchone()
            if target:
                new_state = 0 if action == "archive" else (0 if int(target["is_active"] or 1) == 1 else 1)
                db.execute("UPDATE users SET is_active = ? WHERE id = ?", (new_state, user_id))
                db.commit()
                log_audit(db, g.current_user["username"], "manager", "customer_status", "user", target["username"], {"is_active": new_state})
                label = "activated" if new_state == 1 else "archived/deactivated (financial history preserved)"
                flash(f"Customer {target['full_name']} {label}.", "success")
            return redirect(url_for("manager.manager_customers"))

    search = (request.args.get("q") or "").strip().lower()
    selected_name = (request.args.get("customer") or "").strip()
    sync_meta = get_sync_meta(db)
    all_names = get_khata_customers(db, sync_meta)
    balances = calculate_customer_balances(db, all_names)
    user_rows = {
        r["full_name"]: dict(r)
        for r in db.execute(
            "SELECT id, username, full_name, email, phone, notes, opening_due, opening_advance, is_active FROM users WHERE role = 'customer'"
        ).fetchall()
    }

    customers_list = []
    for c in balances["customers"]:
        u = user_rows.get(c["name"], {})
        merged = {**c, "user_id": u.get("id")}
        if search:
            hay = f"{merged['name']} {merged.get('phone','')} {merged.get('email','')} {merged.get('username','')}".lower()
            if search not in hay:
                continue
        merged["whatsapp_url"] = build_whatsapp_bill_share_url(merged["name"], merged)
        customers_list.append(merged)

    detail_customer = None
    detail_meals = []
    detail_payments = []
    if selected_name:
        detail_customer = balances["by_name"].get(selected_name)
        detail_meals = db.execute(
            "SELECT * FROM meal_entries WHERE customer_name = ? ORDER BY meal_date DESC, slot ASC LIMIT 100",
            (selected_name,),
        ).fetchall()
        detail_payments = db.execute(
            "SELECT * FROM payments WHERE customer_name = ? ORDER BY payment_date DESC, id DESC LIMIT 50",
            (selected_name,),
        ).fetchall()

    return render_template(
        "manager_customers.html",
        user=g.current_user,
        customers_list=customers_list,
        summary=balances,
        search=search,
        selected_name=selected_name,
        detail_customer=detail_customer,
        detail_meals=detail_meals,
        detail_payments=detail_payments,
        today_iso=today_ist().isoformat(),
        current_ym=today_ist().strftime("%Y-%m"),
    )


# ---------------- EXPENSE & PARTNERSHIP MANAGEMENT ----------------


@manager_bp.route("/manager/expenses", methods=["GET", "POST"])
@role_required("manager")
def manager_expenses():
    db = get_db()
    if request.method == "POST":
        action = (request.form.get("action") or "add_expense").strip()

        if action == "add_expense":
            exp_date = (request.form.get("expense_date") or today_ist().isoformat()).strip()
            category = (request.form.get("category") or "Vegetables").strip()
            paid_by = (request.form.get("paid_by") or "Business").strip()
            pay_method = (request.form.get("payment_method") or "Cash").strip()
            desc = (request.form.get("description") or "").strip()[:240]
            is_rec = 1 if request.form.get("is_recurring") == "1" else 0
            rec_day = int(exp_date.split("-")[2]) if is_rec and "-" in exp_date else None
            try:
                amount = to_float(D(request.form.get("amount") or 0))
            except Exception:
                amount = 0.0
            if amount <= 0:
                flash("Expense amount must be greater than ₹0.", "error")
                return redirect(url_for("manager.manager_expenses"))

            receipt_path = ""
            if "receipt_image" in request.files and request.files["receipt_image"].filename:
                try:
                    receipt_path = save_uploaded_image(
                        request.files["receipt_image"], "receipts", f"exp_{exp_date}"
                    )
                except ValueError as exc:
                    flash(str(exc), "error")
                    return redirect(url_for("manager.manager_expenses"))

            db.execute(
                """
                INSERT INTO expenses
                (expense_date, category, amount, paid_by, payment_method, description, receipt_path, is_recurring, recurrence_day, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (exp_date, category, amount, paid_by, pay_method, desc, receipt_path, is_rec, rec_day, now_ist_str()),
            )
            db.commit()
            log_audit(db, g.current_user["username"], "manager", "expense_add", "expense", exp_date, {"category": category, "amount": amount, "paid_by": paid_by})
            flash(f"Recorded {category} expense of {fmt_inr(amount)} (Paid by {paid_by}).", "success")
            return redirect(url_for("manager.manager_expenses"))

        if action == "edit_expense":
            exp_id = request.form.get("expense_id", type=int)
            new_amt = to_float(D(request.form.get("amount") or 0))
            new_cat = (request.form.get("category") or "Other expenses").strip()
            new_paid_by = (request.form.get("paid_by") or "Business").strip()
            new_desc = (request.form.get("description") or "").strip()[:240]
            if exp_id and new_amt > 0:
                db.execute(
                    """
                    UPDATE expenses SET amount = ?, category = ?, paid_by = ?, description = ?, updated_at = ?
                    WHERE id = ?
                    """,
                    (new_amt, new_cat, new_paid_by, new_desc, now_ist_str(), exp_id),
                )
                db.commit()
                log_audit(db, g.current_user["username"], "manager", "expense_edit", "expense", str(exp_id), {"amount": new_amt, "category": new_cat})
                flash(f"Updated expense #{exp_id}.", "success")
            return redirect(url_for("manager.manager_expenses"))

        if action == "delete_expense":
            exp_id = request.form.get("expense_id", type=int)
            if exp_id:
                db.execute(
                    "UPDATE expenses SET is_deleted = 1, updated_at = ? WHERE id = ?",
                    (now_ist_str(), exp_id),
                )
                db.commit()
                log_audit(db, g.current_user["username"], "manager", "expense_delete", "expense", str(exp_id), {})
                flash(f"Removed expense #{exp_id} (kept in audit history).", "success")
            return redirect(url_for("manager.manager_expenses"))

        if action == "save_partnership":
            p1_name = (request.form.get("partner1_name") or "Angshuman").strip()
            p2_name = (request.form.get("partner2_name") or "Business Partner").strip()
            p1_pct = to_float(D(request.form.get("partner1_pct") or 15))
            p2_pct = to_float(D(request.form.get("partner2_pct") or 85))
            gas_p1 = to_float(D(request.form.get("gas_split_p1_pct") or 50))
            veg_payer = (request.form.get("veg_payer") or "partner1").strip()
            grocery_payer = (request.form.get("grocery_payer") or "partner2").strip()
            effective_from = (request.form.get("effective_from") or today_ist().isoformat()).strip()
            if abs((p1_pct + p2_pct) - 100.0) > 0.01:
                flash("Partner revenue percentages must total 100%.", "error")
                return redirect(url_for("manager.manager_expenses"))
            db.execute(
                """
                INSERT INTO partnership_rules
                (partner1_name, partner1_pct, partner2_name, partner2_pct, gas_split_p1_pct, veg_payer, grocery_payer, effective_from, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (p1_name, p1_pct, p2_name, p2_pct, gas_p1, veg_payer, grocery_payer, effective_from, now_ist_str()),
            )
            db.commit()
            log_audit(db, g.current_user["username"], "manager", "partnership_rule_update", "partnership_rules", effective_from, {"p1_pct": p1_pct, "p2_pct": p2_pct})
            flash(f"Saved partnership split ({p1_name} {p1_pct}% / {p2_name} {p2_pct}%) effective {effective_from}.", "success")
            return redirect(url_for("manager.manager_expenses"))

        if action == "add_partner_ledger":
            entry_date = (request.form.get("entry_date") or today_ist().isoformat()).strip()
            partner_name = (request.form.get("partner_name") or "Angshuman").strip()
            entry_type = (request.form.get("entry_type") or "settlement").strip().lower()
            amount = to_float(D(request.form.get("amount") or 0))
            note = (request.form.get("note") or "").strip()[:200]
            if amount <= 0 or entry_type not in ("investment", "withdrawal", "settlement", "reimbursement"):
                flash("Enter a valid ledger amount and entry type.", "error")
                return redirect(url_for("manager.manager_expenses"))
            db.execute(
                """
                INSERT INTO partner_ledger (entry_date, partner_name, entry_type, amount, note, created_at)
                VALUES (?, ?, ?, ?, ?, ?)
                """,
                (entry_date, partner_name, entry_type, amount, note, now_ist_str()),
            )
            db.commit()
            log_audit(db, g.current_user["username"], "manager", "partner_ledger_add", "partner_ledger", partner_name, {"type": entry_type, "amount": amount})
            flash(f"Recorded {entry_type} of {fmt_inr(amount)} for {partner_name}.", "success")
            return redirect(url_for("manager.manager_expenses"))

    range_preset = request.args.get("range", "all").strip() or "all"
    start_date, end_date, range_preset = resolve_date_range(
        range_preset, request.args.get("start_date", ""), request.args.get("end_date", "")
    )
    metrics = calculate_expense_and_profit_metrics(db, start_date=start_date, end_date=end_date)
    partnership = calculate_partnership_settlement(db, start_date=start_date, end_date=end_date)
    rule_history = db.execute("SELECT * FROM partnership_rules ORDER BY effective_from DESC, id DESC LIMIT 10").fetchall()

    return render_template(
        "manager_expenses.html",
        user=g.current_user,
        categories=EXPENSE_CATEGORIES,
        metrics=metrics,
        partnership=partnership,
        rule_history=rule_history,
        range_preset=range_preset,
        start_date=start_date or "",
        end_date=end_date or "",
        today_iso=today_ist().isoformat(),
    )


# ---------------- MENU, MEALS & BULK OPERATIONS ----------------


@manager_bp.route("/manager/menu/add", methods=["POST"])
@role_required("manager")
def manager_add_menu_item():
    item_name = (request.form.get("item_name") or "").strip()
    category = (request.form.get("category") or "Lunch / Noon").strip()
    price = to_float(D(request.form.get("price") or DEFAULT_ITEM_PRICE_HINTS.get(item_name, 50.0)))
    if price <= 0:
        price = 50.0

    if not item_name:
        flash("Please enter a dish name.", "error")
        return redirect(url_for("manager.manager_dashboard"))

    image_url = (request.form.get("image_url") or "").strip()
    if "menu_image" in request.files and request.files["menu_image"].filename:
        try:
            image_url = save_uploaded_image(request.files["menu_image"], "menu", item_name.lower().replace(" ", "_")[:15])
        except ValueError as exc:
            flash(str(exc), "error")
            return redirect(url_for("manager.manager_dashboard"))

    db = get_db()
    db.execute("INSERT OR IGNORE INTO menu_categories (name, sort_order) VALUES (?, 99)", (category,))
    db.execute(
        """
        INSERT INTO menu_items (name, category, price, image_url, is_available)
        VALUES (?, ?, ?, ?, 1)
        ON CONFLICT(name) DO UPDATE SET
            category = excluded.category,
            price = excluded.price,
            image_url = CASE WHEN excluded.image_url != '' THEN excluded.image_url ELSE menu_items.image_url END
        """,
        (item_name, category, price, image_url),
    )
    db.commit()
    log_audit(db, g.current_user["username"], "manager", "menu_add", "menu_item", item_name, {"price": price, "category": category})

    if current_app.config.get("SYNC_TO_SHEET_ON_EDIT"):
        push_menu = _app_callable("push_menu_item_to_gsheet", sheets_sync.push_menu_item_to_gsheet)
        ok, msg = push_menu(db, current_app.config["SPREADSHEET_ID"], item_name)
        if ok:
            flash(f"Added '{item_name}' to menu items and synced to Google Sheet.", "success")
        else:
            enqueue_sheet_retry(db, "menu_item", {"item_name": item_name}, msg)
            flash(f"Added '{item_name}' locally ({msg}).", "success")
    else:
        flash(f"Added '{item_name}' to menu items.", "success")
    return redirect(url_for("manager.manager_dashboard"))


@manager_bp.route("/manager/menu/<int:item_id>/update", methods=["POST"])
@role_required("manager")
def manager_update_menu_item(item_id: int):
    db = get_db()
    item = db.execute("SELECT * FROM menu_items WHERE id = ?", (item_id,)).fetchone()
    if item is None:
        flash("Menu item not found.", "error")
        return redirect(url_for("manager.manager_dashboard"))

    name = (request.form.get("name") or item["name"]).strip()
    category = (request.form.get("category") or item["category"]).strip()
    price = to_float(D(request.form.get("price") or item["price"]))
    is_available = 1 if request.form.get("is_available", "1") in ("1", "true", "on") else 0

    db.execute(
        "UPDATE menu_items SET name = ?, category = ?, price = ?, is_available = ? WHERE id = ?",
        (name, category, max(price, 0.0), is_available, item_id),
    )
    db.commit()
    # Historical prices in meal_entries and meal_orders remain untouched!
    log_audit(db, g.current_user["username"], "manager", "menu_update", "menu_item", str(item_id), {"name": name, "price": price, "available": is_available})
    flash(f"Updated '{name}' ({fmt_inr(price)}, {'Available' if is_available else 'Unavailable'}). Historical entries kept unchanged.", "success")
    return redirect(url_for("manager.manager_dashboard"))


@manager_bp.route("/manager/meals/save", methods=["POST"])
@role_required("manager")
def manager_save_meal():
    meal_date_raw = (request.form.get("meal_date") or "").strip()
    customer_name = (request.form.get("customer_name") or "").strip()
    slot = (request.form.get("slot") or "").strip().lower()
    amount_raw = (request.form.get("amount") or "0").strip()
    item_name = (request.form.get("item_name") or "").strip()
    quantity = max(1, request.form.get("quantity", type=int) or 1)
    idem_key = (request.form.get("idempotency_key") or "").strip()[:80]
    month_filter = (request.form.get("month") or "all").strip()

    try:
        datetime.strptime(meal_date_raw, "%Y-%m-%d")
    except ValueError:
        flash("Please provide a valid date.", "error")
        return redirect(url_for("manager.manager_dashboard", month=month_filter))

    if not customer_name or slot not in SLOTS:
        flash("Please choose a valid customer and meal slot.", "error")
        return redirect(url_for("manager.manager_dashboard", month=month_filter))

    try:
        amount = to_float(D(amount_raw or 0))
    except Exception:
        flash("Meal amount must be a valid number.", "error")
        return redirect(url_for("manager.manager_dashboard", month=month_filter))

    if amount < 0:
        flash("Meal amount cannot be negative.", "error")
        return redirect(url_for("manager.manager_dashboard", month=month_filter))

    db = get_db()
    if idem_key:
        dup = db.execute(
            "SELECT id FROM meal_entries WHERE idempotency_key = ? AND COALESCE(is_cancelled, 0) = 0",
            (idem_key,),
        ).fetchone()
        if dup is not None:
            flash("Duplicate meal submission prevented.", "success")
            return redirect(url_for("manager.manager_dashboard", month=month_filter))

    unit_price = to_float(D(amount) / quantity) if quantity > 0 else amount

    if amount == 0 and not item_name:
        db.execute(
            "DELETE FROM meal_entries WHERE meal_date = ? AND customer_name = ? AND slot = ?",
            (meal_date_raw, customer_name, slot),
        )
        base_msg = f"Cleared {slot.capitalize()} entry for {customer_name} on {format_display_date(meal_date_raw)}."
        log_audit(db, g.current_user["username"], "manager", "meal_clear", "meal_entry", f"{meal_date_raw}:{customer_name}:{slot}", {})
    else:
        db.execute(
            """
            INSERT INTO meal_entries
            (meal_date, customer_name, slot, amount, item_name, quantity, unit_price, idempotency_key, is_cancelled)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)
            ON CONFLICT(meal_date, customer_name, slot) DO UPDATE SET
                amount = excluded.amount,
                item_name = excluded.item_name,
                quantity = excluded.quantity,
                unit_price = excluded.unit_price,
                is_cancelled = 0,
                updated_at = CURRENT_TIMESTAMP
            """,
            (meal_date_raw, customer_name, slot, amount, item_name, quantity, unit_price, idem_key),
        )
        base_msg = f"Saved {slot.capitalize()} meal for {customer_name} on {format_display_date(meal_date_raw)}."
        log_audit(db, g.current_user["username"], "manager", "meal_save", "meal_entry", f"{meal_date_raw}:{customer_name}:{slot}", {"amount": amount, "item_name": item_name, "qty": quantity})
    db.commit()

    if current_app.config.get("SYNC_TO_SHEET_ON_EDIT"):
        ok, sheet_msg = _sync_entry_or_queue(db, meal_date_raw, customer_name, slot, amount, item_name)
        if ok:
            flash(f"{base_msg} Synced to Google Sheet.", "success")
        else:
            flash(f"{base_msg} (Google Sheet not updated: {sheet_msg})", "error")
    else:
        flash(base_msg, "success")
    return redirect(url_for("manager.manager_dashboard", month=month_filter))


@manager_bp.route("/manager/meals/bulk", methods=["POST"])
@role_required("manager")
def manager_bulk_meals():
    meal_date_raw = (request.form.get("meal_date") or today_ist().isoformat()).strip()
    slot = (request.form.get("slot") or "noon").strip().lower()
    item_name = (request.form.get("item_name") or "").strip()
    amount = to_float(D(request.form.get("amount") or 0))
    customer_names = [c.strip() for c in request.form.getlist("customer_names") if c.strip()]

    if not customer_names or slot not in SLOTS or amount <= 0:
        flash("Select at least one customer, valid slot, and positive amount.", "error")
        return redirect(url_for("manager.manager_dashboard"))

    db = get_db()
    for cname in customer_names:
        db.execute(
            """
            INSERT INTO meal_entries (meal_date, customer_name, slot, amount, item_name, quantity, unit_price, is_cancelled)
            VALUES (?, ?, ?, ?, ?, 1, ?, 0)
            ON CONFLICT(meal_date, customer_name, slot) DO UPDATE SET
                amount = excluded.amount,
                item_name = excluded.item_name,
                is_cancelled = 0,
                updated_at = CURRENT_TIMESTAMP
            """,
            (meal_date_raw, cname, slot, amount, item_name, amount),
        )
        if current_app.config.get("SYNC_TO_SHEET_ON_EDIT"):
            _sync_entry_or_queue(db, meal_date_raw, cname, slot, amount, item_name)
    db.commit()
    log_audit(db, g.current_user["username"], "manager", "meal_bulk_save", "meal_entry", meal_date_raw, {"count": len(customer_names), "slot": slot, "amount": amount})
    flash(f"Saved bulk {slot} meal ({fmt_inr(amount)}) for {len(customer_names)} customers.", "success")
    return redirect(url_for("manager.manager_dashboard"))


@manager_bp.route("/manager/meals/<int:entry_id>/cancel", methods=["POST"])
@role_required("manager")
def manager_cancel_meal(entry_id: int):
    reason = (request.form.get("reason") or "Cancelled by manager").strip()[:160]
    db = get_db()
    row = db.execute("SELECT * FROM meal_entries WHERE id = ?", (entry_id,)).fetchone()
    if row is None:
        flash("Meal entry not found.", "error")
        return redirect(url_for("manager.manager_dashboard"))

    db.execute(
        """
        UPDATE meal_entries
        SET is_cancelled = 1, cancelled_reason = ?, cancelled_by = ?, updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
        """,
        (reason, g.current_user["username"], entry_id),
    )
    db.commit()
    log_audit(db, g.current_user["username"], "manager", "meal_cancel", "meal_entry", str(entry_id), {"customer": row["customer_name"], "date": row["meal_date"], "amount": row["amount"], "reason": reason})
    if current_app.config.get("SYNC_TO_SHEET_ON_EDIT"):
        _sync_entry_or_queue(db, row["meal_date"], row["customer_name"], row["slot"], 0.0, "")
    flash(f"Cancelled meal #{entry_id} for {row['customer_name']} ({reason}).", "success")
    return redirect(url_for("manager.manager_dashboard"))


# ---------------- ORDERS & STATUS WORKFLOW ----------------


@manager_bp.route("/manager/orders/<int:order_id>/confirm", methods=["POST"])
@role_required("manager")
def manager_confirm_order(order_id: int):
    amount_raw = (request.form.get("amount") or "0").strip()
    try:
        amount = to_float(D(amount_raw or 0))
    except Exception:
        flash("Please enter a valid ₹ amount.", "error")
        return redirect(url_for("manager.manager_dashboard"))
    if amount < 0:
        flash("Amount cannot be negative.", "error")
        return redirect(url_for("manager.manager_dashboard"))

    db = get_db()
    order = db.execute("SELECT * FROM meal_orders WHERE id = ?", (order_id,)).fetchone()
    if order is None:
        flash("Order not found.", "error")
        return redirect(url_for("manager.manager_dashboard"))

    item_label = f"{order['item_name']} ×{order['quantity']}" if order["quantity"] > 1 else order["item_name"]
    db.execute(
        "UPDATE meal_orders SET status = 'confirmed', total_amount = ?, billed = 1, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
        (amount, order_id),
    )
    db.execute(
        """
        INSERT INTO meal_entries (meal_date, customer_name, slot, amount, item_name, quantity, unit_price, is_cancelled)
        VALUES (?, ?, ?, ?, ?, ?, ?, 0)
        ON CONFLICT(meal_date, customer_name, slot) DO UPDATE SET
            amount = excluded.amount,
            item_name = excluded.item_name,
            quantity = excluded.quantity,
            is_cancelled = 0,
            updated_at = CURRENT_TIMESTAMP
        """,
        (order["order_date"], order["customer_name"], order["slot"], amount, item_label, order["quantity"], amount),
    )
    create_notification(
        db,
        order["customer_username"],
        f"Order #{order_id} Confirmed",
        f"Your order ({item_label}) was confirmed for {fmt_inr(amount)}.",
        "/customer/dashboard",
    )
    db.commit()
    log_audit(db, g.current_user["username"], "manager", "order_confirm", "meal_order", str(order_id), {"amount": amount})

    msg = f"Confirmed order #{order_id} ({order['customer_name']}: {item_label}) and added ₹{amount:.2f} to Daily Meal Khata."
    if current_app.config.get("SYNC_TO_SHEET_ON_EDIT"):
        ok, sheet_msg = _sync_entry_or_queue(
            db, order["order_date"], order["customer_name"], order["slot"], amount, item_label
        )
        if ok:
            flash(f"{msg} Synced to Google Sheet.", "success")
        else:
            flash(f"{msg} (Google Sheet not updated: {sheet_msg})", "error")
    else:
        flash(msg, "success")
    return redirect(url_for("manager.manager_dashboard"))


@manager_bp.route("/manager/orders/<int:order_id>/status", methods=["POST"])
@role_required("manager")
def manager_update_order_status(order_id: int):
    new_status = (request.form.get("status") or "").strip().lower()
    if new_status not in ORDER_STATUSES:
        flash("Invalid order status.", "error")
        return redirect(url_for("manager.manager_dashboard"))

    db = get_db()
    order = db.execute("SELECT * FROM meal_orders WHERE id = ?", (order_id,)).fetchone()
    if order is None:
        flash("Order not found.", "error")
        return redirect(url_for("manager.manager_dashboard"))

    item_label = f"{order['item_name']} ×{order['quantity']}" if order["quantity"] > 1 else order["item_name"]
    amount = to_float(D(request.form.get("amount") or order["total_amount"] or 0))
    billed = int(order["billed"] or 0)

    if new_status == "delivered" and billed == 0:
        if amount <= 0:
            unit_p = D(order["unit_price"] or DEFAULT_ITEM_PRICE_HINTS.get(order["item_name"], 50.0))
            amount = to_float(unit_p * int(order["quantity"] or 1))
        db.execute(
            """
            INSERT INTO meal_entries (meal_date, customer_name, slot, amount, item_name, quantity, unit_price, is_cancelled)
            VALUES (?, ?, ?, ?, ?, ?, ?, 0)
            ON CONFLICT(meal_date, customer_name, slot) DO UPDATE SET
                amount = excluded.amount,
                item_name = excluded.item_name,
                quantity = excluded.quantity,
                is_cancelled = 0,
                updated_at = CURRENT_TIMESTAMP
            """,
            (order["order_date"], order["customer_name"], order["slot"], amount, item_label, order["quantity"], amount),
        )
        billed = 1
        if current_app.config.get("SYNC_TO_SHEET_ON_EDIT"):
            _sync_entry_or_queue(db, order["order_date"], order["customer_name"], order["slot"], amount, item_label)

    db.execute(
        "UPDATE meal_orders SET status = ?, total_amount = ?, billed = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
        (new_status, amount, billed, order_id),
    )
    create_notification(
        db,
        order["customer_username"],
        f"Order #{order_id} {new_status.capitalize()}",
        f"Your {item_label} order is now {new_status}.",
        "/customer/dashboard",
    )
    db.commit()
    log_audit(db, g.current_user["username"], "manager", "order_status", "meal_order", str(order_id), {"status": new_status, "billed": billed})

    cust = db.execute("SELECT email FROM users WHERE username = ?", (order["customer_username"],)).fetchone()
    if cust and cust["email"]:
        suppress = bool(current_app.config.get("TESTING") or not is_auto_email_enabled(db))
        send_order_status_email(
            db, cust["email"], order["customer_name"], order_id, item_label, new_status, suppress_real_send=suppress
        )

    flash(f"Order #{order_id} updated to {new_status.capitalize()}.", "success")
    return redirect(url_for("manager.manager_dashboard"))


@manager_bp.route("/manager/orders/<int:order_id>/cancel", methods=["POST"])
@role_required("manager")
def manager_cancel_order(order_id: int):
    db = get_db()
    db.execute(
        "UPDATE meal_orders SET status = 'cancelled', updated_at = CURRENT_TIMESTAMP WHERE id = ? AND status IN ('pending', 'accepted')",
        (order_id,),
    )
    db.commit()
    log_audit(db, g.current_user["username"], "manager", "order_cancel", "meal_order", str(order_id), {})
    flash(f"Order #{order_id} marked as cancelled.", "success")
    return redirect(url_for("manager.manager_dashboard"))


# ---------------- PAYMENTS, RECEIPTS & MONTHLY BILLING ----------------


@manager_bp.route("/manager/payments/save", methods=["POST"])
@role_required("manager")
def manager_record_payment():
    customer_name = (request.form.get("customer_name") or "").strip()
    amount_raw = (request.form.get("amount") or "0").strip()
    payment_date = (request.form.get("payment_date") or today_ist().isoformat()).strip()
    method = (request.form.get("method") or "UPI").strip()
    reference_no = (request.form.get("reference_no") or "").strip()[:80]
    note = (request.form.get("note") or "").strip()[:120]
    is_advance = 1 if request.form.get("is_advance") == "1" else 0
    idem_key = (request.form.get("idempotency_key") or "").strip()[:80]

    try:
        datetime.strptime(payment_date, "%Y-%m-%d")
    except ValueError:
        flash("Please provide a valid payment date.", "error")
        return redirect(url_for("manager.manager_dashboard"))

    try:
        amount = to_float(D(amount_raw))
    except Exception:
        amount = 0.0
    if not customer_name or amount <= 0:
        flash("Please select a customer and enter a payment amount greater than ₹0.", "error")
        return redirect(url_for("manager.manager_dashboard"))

    db = get_db()
    if idem_key and db.execute("SELECT 1 FROM payments WHERE idempotency_key = ?", (idem_key,)).fetchone():
        flash("Duplicate payment submission prevented.", "success")
        return redirect(url_for("manager.manager_dashboard"))
    if reference_no and db.execute("SELECT 1 FROM payments WHERE reference_no = ? AND status != 'rejected'", (reference_no,)).fetchone():
        flash(f"Payment reference '{reference_no}' was already recorded.", "error")
        return redirect(url_for("manager.manager_dashboard"))

    receipt_no = generate_unique_receipt_no(db, payment_date)
    db.execute(
        """
        INSERT INTO payments
        (receipt_no, customer_name, amount, payment_date, method, reference_no, status, is_advance, note, verified_by, idempotency_key)
        VALUES (?, ?, ?, ?, ?, ?, 'verified', ?, ?, ?, ?)
        """,
        (receipt_no, customer_name, amount, payment_date, method, reference_no, is_advance, note, g.current_user["username"], idem_key),
    )
    db.commit()
    log_audit(db, g.current_user["username"], "manager", "payment_save", "payment", receipt_no, {"customer": customer_name, "amount": amount, "method": method})
    flash(
        f"Recorded ₹{amount:.2f} ({method}) payment from {customer_name} on {format_display_date(payment_date)}.",
        "success",
    )
    return redirect(url_for("manager.manager_dashboard"))


@manager_bp.route("/manager/payments/<int:payment_id>/verify", methods=["POST"])
@role_required("manager")
def manager_verify_payment(payment_id: int):
    db = get_db()
    pay = db.execute("SELECT * FROM payments WHERE id = ?", (payment_id,)).fetchone()
    if pay is None:
        flash("Payment record not found.", "error")
        return redirect(url_for("manager.manager_dashboard"))
    if pay["status"] == "verified":
        flash("Payment is already verified.", "success")
        return redirect(url_for("manager.manager_dashboard"))

    receipt_no = pay["receipt_no"] or generate_unique_receipt_no(db, pay["payment_date"])
    db.execute(
        "UPDATE payments SET status = 'verified', receipt_no = ?, verified_by = ? WHERE id = ?",
        (receipt_no, g.current_user["username"], payment_id),
    )
    cust = db.execute("SELECT username, email FROM users WHERE full_name = ?", (pay["customer_name"],)).fetchone()
    if cust:
        create_notification(
            db,
            cust["username"],
            f"Payment Verified ({fmt_inr(pay['amount'])})",
            f"Receipt {receipt_no} issued for your {pay['method']} payment.",
            "/customer/dashboard",
        )
    db.commit()
    log_audit(db, g.current_user["username"], "manager", "payment_verify", "payment", receipt_no, {"payment_id": payment_id, "amount": pay["amount"]})

    if cust and cust["email"]:
        suppress = bool(current_app.config.get("TESTING") or not is_auto_email_enabled(db))
        send_payment_confirmation_email(
            db, cust["email"], pay["customer_name"], pay["amount"], receipt_no, pay["payment_date"], suppress_real_send=suppress
        )

    flash(f"Verified payment {receipt_no} ({fmt_inr(pay['amount'])}) from {pay['customer_name']}.", "success")
    return redirect(url_for("manager.manager_dashboard"))


@manager_bp.route("/manager/payments/<int:payment_id>/reject", methods=["POST"])
@role_required("manager")
def manager_reject_payment(payment_id: int):
    reason = (request.form.get("reason") or "Reference could not be verified").strip()[:120]
    db = get_db()
    pay = db.execute("SELECT * FROM payments WHERE id = ?", (payment_id,)).fetchone()
    if pay:
        db.execute(
            "UPDATE payments SET status = 'rejected', note = ?, verified_by = ? WHERE id = ?",
            (f"Rejected: {reason}", g.current_user["username"], payment_id),
        )
        cust = db.execute("SELECT username FROM users WHERE full_name = ?", (pay["customer_name"],)).fetchone()
        if cust:
            create_notification(db, cust["username"], "Payment Rejected", reason, "/customer/dashboard")
        db.commit()
        log_audit(db, g.current_user["username"], "manager", "payment_reject", "payment", str(payment_id), {"reason": reason})
        flash(f"Rejected payment #{payment_id}.", "success")
    return redirect(url_for("manager.manager_dashboard"))


@manager_bp.route("/manager/payments/<int:payment_id>/reverse", methods=["POST"])
@role_required("manager")
def manager_reverse_payment(payment_id: int):
    reason = (request.form.get("reason") or "Reversed by manager").strip()[:120]
    db = get_db()
    pay = db.execute("SELECT * FROM payments WHERE id = ?", (payment_id,)).fetchone()
    if pay:
        db.execute(
            "UPDATE payments SET status = 'reversed', note = ?, verified_by = ? WHERE id = ?",
            (f"Reversed: {reason}", g.current_user["username"], payment_id),
        )
        db.commit()
        log_audit(db, g.current_user["username"], "manager", "payment_reverse", "payment", str(payment_id), {"amount": pay["amount"], "reason": reason})
        flash(f"Reversed payment #{payment_id} ({fmt_inr(pay['amount'])}). Customer balance updated.", "success")
    return redirect(url_for("manager.manager_dashboard"))


@manager_bp.route("/manager/bills/generate", methods=["POST"])
@role_required("manager")
def manager_generate_bills():
    billing_month = (request.form.get("billing_month") or today_ist().strftime("%Y-%m")).strip()
    db = get_db()
    generated = generate_monthly_bills(db, billing_month)
    log_audit(db, g.current_user["username"], "manager", "bills_generate", "monthly_bills", billing_month, {"count": len(generated)})
    flash(f"Generated/refreshed {len(generated)} monthly bills for {format_month_label(billing_month)}.", "success")
    return redirect(url_for("manager.manager_customers"))


@manager_bp.route("/manager/bills/preview")
@role_required("manager")
def manager_preview_bill_email():
    customer_name = (request.args.get("customer_name") or "").strip()
    billing_month = (request.args.get("billing_month") or today_ist().strftime("%Y-%m")).strip()
    db = get_db()
    bal = calculate_customer_balances(db, [customer_name])["by_name"].get(customer_name, {})
    subject, html = render_bill_email_preview(customer_name, billing_month, bal)
    return jsonify({"subject": subject, "html": html})


@manager_bp.route("/manager/bills/send", methods=["POST"])
@role_required("manager")
def manager_send_bill_email():
    customer_name = (request.form.get("customer_name") or "").strip()
    billing_month = (request.form.get("billing_month") or today_ist().strftime("%Y-%m")).strip()
    mode = (request.form.get("mode") or "bill").strip()
    db = get_db()

    user_row = db.execute("SELECT email FROM users WHERE full_name = ?", (customer_name,)).fetchone()
    if not user_row or not is_valid_email(user_row["email"]):
        flash(f"{customer_name} does not have a valid email address linked.", "error")
        return redirect(url_for("manager.manager_customers"))

    bal = calculate_customer_balances(db, [customer_name])["by_name"].get(customer_name, {})
    suppress = bool(current_app.config.get("TESTING") or not is_auto_email_enabled(db))

    if mode == "reminder":
        upi_id = get_setting(db, "upi_id", "")
        payee = get_setting(db, "upi_payee_name", "Sonamonir Rannaghor")
        upi_link = build_upi_deep_link(upi_id, payee, bal.get("due", 0)) if upi_id and bal.get("due", 0) > 0 else ""
        ok, msg = send_due_reminder_email(
            db, user_row["email"], customer_name, bal.get("due", 0), upi_link=upi_link, suppress_real_send=suppress
        )
    else:
        subject, html = render_bill_email_preview(customer_name, billing_month, bal)
        pdf_bytes = generate_invoice_pdf_bytes(db, customer_name, None if billing_month == "all" else billing_month)
        ok, msg = send_transactional_email(
            db,
            user_row["email"],
            subject,
            html,
            "monthly_bill",
            idempotency_key=f"bill-{customer_name}-{billing_month}",
            suppress_real_send=suppress,
            attachment_bytes=pdf_bytes,
            attachment_filename=f"sonamonir_bill_{billing_month}.pdf",
        )
    flash(msg, "success" if ok else "error")
    return redirect(url_for("manager.manager_customers"))


@manager_bp.route("/manager/customer/<customer_name>/statement.pdf")
@role_required("manager")
def manager_customer_statement_pdf(customer_name: str):
    month = request.args.get("month", "all").strip()
    db = get_db()
    pdf_bytes = generate_invoice_pdf_bytes(db, customer_name, None if month == "all" else month)
    return Response(
        pdf_bytes,
        mimetype="application/pdf",
        headers={"Content-Disposition": f'attachment; filename="statement_{customer_name.replace(" ", "_")}.pdf"'},
    )


@manager_bp.route("/manager/export/csv")
@role_required("manager")
def manager_export_csv():
    start_date = request.args.get("start_date", "").strip() or None
    end_date = request.args.get("end_date", "").strip() or None
    data = export_khata_csv_bytes(get_db(), start_date, end_date)
    return Response(
        data,
        mimetype="text/csv; charset=utf-8",
        headers={"Content-Disposition": 'attachment; filename="sonamonir_meal_khata.csv"'},
    )


@manager_bp.route("/manager/export/xlsx")
@role_required("manager")
def manager_export_xlsx():
    start_date = request.args.get("start_date", "").strip() or None
    end_date = request.args.get("end_date", "").strip() or None
    data = export_khata_xlsx_bytes(get_db(), start_date, end_date)
    return Response(
        data,
        mimetype="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": 'attachment; filename="sonamonir_meal_khata.xlsx"'},
    )


# ---------------- GOOGLE SHEETS, BACKUPS & SETTINGS ----------------


@manager_bp.route("/manager/sync", methods=["POST"])
@role_required("manager")
def manager_sync_sheet():
    db = get_db()
    fetch_fn = _app_callable("fetch_and_sync_from_gsheets", sheets_sync.fetch_and_sync_from_gsheets)
    try:
        result = fetch_fn(db, current_app.config["SPREADSHEET_ID"])
        log_sheet_sync(db, "pull", "ok", f"Synced {result['entry_count']} entries")
        flash(
            f"Synced {result['entry_count']} meal entries across {result['active_days']} active days from \"{result['sheet_title']}\".",
            "success",
        )
    except Exception as exc:
        log_sheet_sync(db, "pull", "failed", "Pull sync failed", str(exc))
        flash(f"Could not sync from Google Sheet: {exc}", "error")
    return redirect(url_for("manager.manager_dashboard"))


@manager_bp.route("/manager/sync/retry", methods=["POST"])
@role_required("manager")
def manager_process_retry_queue():
    db = get_db()
    res = process_retry_queue(db, current_app.config["SPREADSHEET_ID"])
    flash(
        f"Processed {res['processed']} queued Google Sheet updates ({res['succeeded']} succeeded, {res['failed']} failed).",
        "success" if res["failed"] == 0 else "error",
    )
    return redirect(url_for("manager.manager_dashboard"))


@manager_bp.route("/manager/sync/reconcile")
@role_required("manager")
def manager_reconcile_sheets():
    db = get_db()
    try:
        report = generate_reconciliation_report(db, current_app.config["SPREADSHEET_ID"])
        return jsonify({"ok": True, "report": report})
    except Exception as exc:
        return jsonify({"ok": False, "error": str(exc)}), 502


@manager_bp.route("/manager/backups/create", methods=["POST"])
@role_required("manager")
def manager_create_backup():
    db_path = Path(str(current_app.config["DATABASE"]))
    if db_path.suffix != ".db" and not db_path.exists():
        flash("Automatic file backups apply to SQLite databases.", "error")
        return redirect(url_for("manager.manager_dashboard"))
    backup_dir = Path(current_app.root_path) / "backups"
    dest = backup_sqlite_db(db_path, backup_dir, prefix="manual")
    if dest:
        log_audit(db_path if False else get_db(), g.current_user["username"], "manager", "backup_create", "database", dest.name, {})
        flash(f"Created database backup: {dest.name}", "success")
    else:
        flash("Could not create backup.", "error")
    return redirect(url_for("manager.manager_dashboard"))


@manager_bp.route("/manager/backups/restore", methods=["POST"])
@role_required("manager")
def manager_restore_backup():
    filename = Path((request.form.get("filename") or "").strip()).name
    if not filename.endswith(".db"):
        flash("Invalid backup file.", "error")
        return redirect(url_for("manager.manager_dashboard"))
    backup_file = Path(current_app.root_path) / "backups" / filename
    target_db = Path(str(current_app.config["DATABASE"]))
    try:
        restore_sqlite_backup(backup_file, target_db)
        log_audit(get_db(), g.current_user["username"], "manager", "backup_restore", "database", filename, {})
        flash(f"Restored database from {filename}.", "success")
    except Exception as exc:
        flash(f"Restore failed: {exc}", "error")
    return redirect(url_for("manager.manager_dashboard"))


@manager_bp.route("/manager/backups/download/<filename>")
@role_required("manager")
def manager_download_backup(filename: str):
    safe_name = Path(filename).name
    backup_file = Path(current_app.root_path) / "backups" / safe_name
    if not backup_file.exists() or not safe_name.endswith(".db"):
        return ("Backup not found", 404)
    return send_file(backup_file, as_attachment=True, download_name=safe_name)


@manager_bp.route("/manager/settings/upi", methods=["POST"])
@role_required("manager")
def manager_save_upi():
    upi_id = (request.form.get("upi_id") or "").strip()
    payee_name = (request.form.get("upi_payee_name") or "Sonamonir Rannaghor").strip()[:60]
    db = get_db()
    set_setting(db, "upi_id", upi_id)
    set_setting(db, "upi_payee_name", payee_name)
    log_audit(db, g.current_user["username"], "manager", "upi_settings", "sync_metadata", "upi_id", {"upi_id": upi_id})
    flash(f"Saved UPI configuration ({upi_id or 'cleared'}).", "success")
    return redirect(url_for("manager.manager_dashboard"))


@manager_bp.route("/manager/settings/cutoff", methods=["POST"])
@role_required("manager")
def manager_save_cutoff():
    cutoff = (request.form.get("order_cutoff_time") or "22:00").strip()
    set_setting(get_db(), "order_cutoff_time", cutoff)
    flash(f"Order cutoff time set to {cutoff}.", "success")
    return redirect(url_for("manager.manager_dashboard"))


@manager_bp.route("/manager/settings/auto-email", methods=["POST"])
@role_required("manager")
def manager_save_auto_email():
    enabled = "1" if request.form.get("auto_email_enabled") == "1" else "0"
    set_setting(get_db(), "auto_email_enabled", enabled)
    flash(
        "Automatic transactional emails ENABLED." if enabled == "1" else "Automatic emails paused (queue only).",
        "success",
    )
    return redirect(url_for("manager.manager_dashboard"))


@manager_bp.route("/manager/settings/gemini", methods=["POST"])
@role_required("manager")
def manager_save_gemini_key():
    action = (request.form.get("action") or "save").strip().lower()
    db = get_db()
    if action == "test":
        test_fn = _app_callable("test_gemini_connection", test_gemini_connection)
        ok, msg = test_fn(get_gemini_api_key(db))
        flash(f"Gemini test: {msg}", "success" if ok else "error")
        return redirect(url_for("manager.manager_dashboard"))

    if action == "clear":
        db.execute("DELETE FROM sync_metadata WHERE key = 'gemini_api_key'")
        db.commit()
        flash("Saved Gemini API key cleared. Using Smart Mode (unless GEMINI_API_KEY env var is set).", "success")
        return redirect(url_for("manager.manager_dashboard"))

    api_key = (request.form.get("gemini_api_key") or "").strip()
    if not api_key:
        flash("Please paste a valid Gemini API key.", "error")
        return redirect(url_for("manager.manager_dashboard"))

    set_setting(db, "gemini_api_key", api_key)
    flash("Gemini API key saved! Customer AI Assistant & Kitchen Copilot now use Gemini AI.", "success")
    return redirect(url_for("manager.manager_dashboard"))


@manager_bp.route("/manager/settings/gmail", methods=["POST"])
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
        return redirect(url_for("manager.manager_dashboard"))

    if action == "test":
        sender, app_pass, _ = get_gmail_smtp_config(db)
        if not sender or not app_pass:
            flash("Please save Sender Gmail & App Password first.", "error")
            return redirect(url_for("manager.manager_dashboard"))
        test_to = normalize_email(request.form.get("test_recipient")) or sender
        if not is_valid_email(test_to):
            flash("Please enter a valid recipient email for testing.", "error")
            return redirect(url_for("manager.manager_dashboard"))
        try:
            send_gmail_otp_email(sender, app_pass, test_to, "123456", g.current_user["full_name"], "manager")
            flash(f"Test OTP email sent to {test_to} via {sender}!", "success")
        except Exception as exc:
            flash(f"Gmail SMTP test failed: {exc}", "error")
        return redirect(url_for("manager.manager_dashboard"))

    sender_email = normalize_email(request.form.get("gmail_sender_email"))
    app_password = (request.form.get("gmail_app_password") or "").strip().replace(" ", "")
    if not is_valid_email(sender_email) or not app_password:
        flash("Please provide both a valid Sender Gmail and a 16-character Google App Password.", "error")
        return redirect(url_for("manager.manager_dashboard"))

    set_setting(db, "gmail_sender_email", sender_email)
    set_setting(db, "gmail_app_password", app_password)
    flash(f"Gmail OTP SMTP saved for {sender_email}!", "success")
    return redirect(url_for("manager.manager_dashboard"))


@manager_bp.route("/manager/users/email", methods=["POST"])
@role_required("manager")
def manager_update_user_email():
    username = (request.form.get("username") or "").strip()
    email = normalize_email(request.form.get("email"))
    if not username:
        flash("Invalid account selected.", "error")
        return redirect(url_for("manager.manager_dashboard"))
    if email and not is_valid_email(email):
        flash("Please enter a valid Gmail address (or leave empty to unlink).", "error")
        return redirect(url_for("manager.manager_dashboard"))

    db = get_db()
    target = db.execute("SELECT id, full_name FROM users WHERE username = ?", (username,)).fetchone()
    if target is None:
        flash("User account not found.", "error")
        return redirect(url_for("manager.manager_dashboard"))

    if email:
        conflict = db.execute(
            "SELECT username FROM users WHERE lower(email) = lower(?) AND username != ?",
            (email, username),
        ).fetchone()
        if conflict is not None:
            flash(f"Gmail '{email}' is already assigned to {conflict['username']}.", "error")
            return redirect(url_for("manager.manager_dashboard"))

    db.execute("UPDATE users SET email = ? WHERE username = ?", (email, username))
    db.commit()
    if email:
        flash(f"Linked {email} to {target['full_name']} ({username}) for Gmail OTP login.", "success")
    else:
        flash(f"Removed linked Gmail from {target['full_name']} ({username}).", "success")
    return redirect(url_for("manager.manager_dashboard"))


@manager_bp.route("/api/manager/assistant", methods=["POST"])
@role_required("manager")
def manager_assistant_api():
    payload = request.get_json(silent=True) or {}
    message = (payload.get("message") or "").strip()
    history = payload.get("history") if isinstance(payload.get("history"), list) else []
    confirmed = bool(payload.get("confirmed", False))
    if not message:
        return jsonify({"error": "Message cannot be empty."}), 400

    db = get_db()
    sync_meta = get_sync_meta(db)
    customers = get_khata_customers(db, sync_meta)
    menu_items = [row["name"] for row in db.execute("SELECT name FROM menu_items ORDER BY id").fetchall()]

    def _push_logged(entry: dict):
        if not current_app.config.get("SYNC_TO_SHEET_ON_EDIT"):
            return True, "local test mode"
        push_fn = _app_callable("push_meal_entry_to_gsheet", sheets_sync.push_meal_entry_to_gsheet)
        return push_fn(
            db,
            current_app.config["SPREADSHEET_ID"],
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
