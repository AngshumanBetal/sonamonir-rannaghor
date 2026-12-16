import calendar
from datetime import datetime

from flask import (
    Blueprint,
    Response,
    abort,
    current_app,
    flash,
    g,
    jsonify,
    redirect,
    render_template,
    request,
    session,
    url_for,
)
from werkzeug.security import check_password_hash, generate_password_hash

from assistant import (
    DEFAULT_ITEM_PRICE_HINTS,
    get_gemini_api_key,
    handle_assistant_message,
    handle_public_assistant_message,
)
from otp_auth import is_valid_email, normalize_email
from sheets_sync import SLOTS, auto_sync_if_stale
from sonamonir.helpers import (
    get_available_months,
    get_current_user,
    get_db,
    get_khata_view_data,
    get_setting,
    get_sync_meta,
    role_required,
    save_uploaded_image,
)
from sonamonir.services.billing import (
    build_upi_deep_link,
    calculate_customer_balances,
    generate_invoice_pdf_bytes,
    generate_payment_receipt_pdf_bytes,
    generate_upi_qr_data_uri,
)
from sonamonir.utils import (
    D,
    create_notification,
    format_display_date,
    format_month_label,
    log_audit,
    now_ist,
    now_ist_str,
    to_float,
    today_ist,
)

customer_bp = Blueprint("customer", __name__)


def _build_month_calendar(ym: str, khata_days: list[dict]) -> list[list[dict | None]]:
    """Build a 7-column calendar matrix for 'YYYY-MM' highlighting days with meals."""
    try:
        year, month = int(ym[:4]), int(ym[5:7])
    except (ValueError, IndexError):
        t = today_ist()
        year, month = t.year, t.month

    day_map = {d["meal_date"]: d for d in khata_days}
    cal = calendar.Calendar(firstweekday=6)  # Sunday first
    weeks = []
    for week in cal.monthdayscalendar(year, month):
        row = []
        for day_num in week:
            if day_num == 0:
                row.append(None)
            else:
                iso = f"{year:04d}-{month:02d}-{day_num:02d}"
                d_entry = day_map.get(iso)
                row.append(
                    {
                        "day": day_num,
                        "iso": iso,
                        "total": d_entry["day_total"] if d_entry else 0.0,
                        "has_meal": bool(d_entry and d_entry["day_total"] > 0),
                    }
                )
        weeks.append(row)
    return weeks


@customer_bp.route("/customer/dashboard")
@role_required("customer")
def customer_dashboard():
    db = get_db()
    customer = db.execute(
        """
        SELECT id, username, full_name, role, email, phone, notes,
               avatar_path, language, theme, created_at
        FROM users WHERE id = ? AND role = 'customer'
        """,
        (g.current_user["id"],),
    ).fetchone()
    if customer is None:
        session.clear()
        abort(403)

    if current_app.config.get("AUTO_SYNC_FROM_SHEET"):
        auto_sync_if_stale(db, current_app.config["SPREADSHEET_ID"])

    month_filter = (request.args.get("month") or "all").strip()
    start_date = (request.args.get("start_date") or "").strip() or None
    end_date = (request.args.get("end_date") or "").strip() or None
    search_query = (request.args.get("q") or "").strip()

    months = get_available_months(db, customer_name=customer["full_name"])
    khata = get_khata_view_data(
        db,
        month_filter=month_filter,
        customers=[customer["full_name"]],
        customer_only=customer["full_name"],
        start_date=start_date,
        end_date=end_date,
        search_query=search_query,
    )

    today = today_ist()
    today_iso = today.isoformat()
    current_ym = today.strftime("%Y-%m")

    today_meals = [
        dict(r)
        for r in db.execute(
            """
            SELECT slot, item_name, amount, quantity
            FROM meal_entries
            WHERE customer_name = ? AND meal_date = ? AND COALESCE(is_cancelled, 0) = 0
            ORDER BY CASE slot WHEN 'morning' THEN 1 WHEN 'noon' THEN 2 ELSE 3 END
            """,
            (customer["full_name"], today_iso),
        ).fetchall()
    ]

    monthly_rows = db.execute(
        """
        SELECT
            substr(meal_date, 1, 7) AS ym,
            SUM(CASE WHEN slot = 'morning' THEN amount ELSE 0 END) AS morning_total,
            SUM(CASE WHEN slot = 'noon' THEN amount ELSE 0 END) AS noon_total,
            SUM(CASE WHEN slot = 'night' THEN amount ELSE 0 END) AS night_total,
            SUM(amount) AS total
        FROM meal_entries
        WHERE customer_name = ? AND COALESCE(is_cancelled, 0) = 0
        GROUP BY ym
        ORDER BY ym DESC
        """,
        (customer["full_name"],),
    ).fetchall()
    monthly_summary = [
        {
            "ym": r["ym"],
            "label": format_month_label(r["ym"]),
            "morning": to_float(r["morning_total"]),
            "noon": to_float(r["noon_total"]),
            "night": to_float(r["night_total"]),
            "total": to_float(r["total"]),
        }
        for r in monthly_rows
    ]
    current_month_bill = next((m["total"] for m in monthly_summary if m["ym"] == current_ym), 0.0)

    balances = calculate_customer_balances(db, [customer["full_name"]])
    bal = balances["by_name"].get(customer["full_name"], {})
    all_time_total = bal.get("meal_charges", 0.0)
    total_paid = bal.get("verified_paid", 0.0)
    balance_due = bal.get("due", 0.0)
    advance_credit = bal.get("advance", 0.0)
    total_meals_consumed = bal.get("meal_count", 0)

    payment_rows = db.execute(
        """
        SELECT id, receipt_no, amount, payment_date, method, reference_no, status, is_advance, note
        FROM payments
        WHERE customer_name = ?
        ORDER BY payment_date DESC, id DESC
        LIMIT 25
        """,
        (customer["full_name"],),
    ).fetchall()
    customer_payments = [
        {
            "id": r["id"],
            "receipt_no": r["receipt_no"] or f"RCP-{r['id']}",
            "amount": to_float(r["amount"]),
            "display_date": format_display_date(r["payment_date"]),
            "method": r["method"],
            "reference_no": r["reference_no"] or "",
            "status": r["status"],
            "is_advance": int(r["is_advance"] or 0),
            "note": r["note"] or "",
        }
        for r in payment_rows
    ]

    menu_rows = db.execute(
        "SELECT id, name, category, price, image_url, is_available FROM menu_items ORDER BY id"
    ).fetchall()
    menu_items = [r["name"] for r in menu_rows]
    menu_catalog = [
        {
            "id": r["id"],
            "name": r["name"],
            "category": r["category"],
            "price": to_float(r["price"]),
            "image_url": r["image_url"] or "",
            "is_available": int(r["is_available"] if r["is_available"] is not None else 1),
        }
        for r in menu_rows
    ]

    rating_rows = db.execute(
        "SELECT item_name, ROUND(AVG(rating), 1) AS avg_rating, COUNT(*) AS cnt FROM food_reviews GROUP BY item_name"
    ).fetchall()
    ratings_map = {
        r["item_name"]: {"avg": float(r["avg_rating"] or 0), "count": int(r["cnt"])}
        for r in rating_rows
    }

    order_rows = db.execute(
        """
        SELECT id, order_date, slot, item_name, quantity, unit_price, total_amount, notes, status, billed
        FROM meal_orders
        WHERE customer_username = ?
        ORDER BY id DESC
        LIMIT 25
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
            "quantity": int(r["quantity"] or 1),
            "unit_price": to_float(r["unit_price"]),
            "total_amount": to_float(r["total_amount"]),
            "notes": r["notes"],
            "status": r["status"],
            "billed": int(r["billed"] or 0),
        }
        for r in order_rows
    ]
    pending_orders_count = sum(
        1 for o in customer_orders if o["status"] in ("pending", "accepted", "preparing", "ready")
    )

    # Dynamic UPI QR code for outstanding due
    upi_id = get_setting(db, "upi_id", "")
    upi_name = get_setting(db, "upi_payee_name", "Sonamonir Rannaghor")
    qr_amount = balance_due if balance_due > 0 else current_month_bill
    upi_qr = generate_upi_qr_data_uri(upi_id, upi_name, qr_amount) if upi_id and qr_amount > 0 else ""
    upi_link = build_upi_deep_link(upi_id, upi_name, qr_amount) if upi_id and qr_amount > 0 else ""

    # Calendar month view
    cal_ym = (
        month_filter
        if (month_filter != "all" and len(month_filter) == 7)
        else (months[0]["value"] if months else current_ym)
    )
    cal_khata = get_khata_view_data(
        db,
        month_filter=cal_ym,
        customers=[customer["full_name"]],
        customer_only=customer["full_name"],
    )
    calendar_weeks = _build_month_calendar(cal_ym, cal_khata["days"])

    notifications = [
        dict(r)
        for r in db.execute(
            "SELECT id, title, message, link, is_read, created_at FROM notifications WHERE target_username = ? ORDER BY id DESC LIMIT 12",
            (customer["username"],),
        ).fetchall()
    ]
    unread_notif_count = sum(1 for n in notifications if not n["is_read"])

    reviews = [
        dict(r)
        for r in db.execute(
            "SELECT item_name, rating, comment, created_at FROM food_reviews WHERE customer_username = ? ORDER BY id DESC LIMIT 10",
            (customer["username"],),
        ).fetchall()
    ]

    return render_template(
        "customer_dashboard.html",
        user=customer,
        months=months,
        selected_month=month_filter,
        start_date=start_date or "",
        end_date=end_date or "",
        search_query=search_query,
        khata=khata,
        today_meals=today_meals,
        current_month_label=format_month_label(current_ym),
        current_month_bill=current_month_bill,
        monthly_summary=monthly_summary,
        all_time_total=all_time_total,
        total_paid=total_paid,
        balance_due=balance_due,
        advance_credit=advance_credit,
        total_meals_consumed=total_meals_consumed,
        pending_orders_count=pending_orders_count,
        customer_payments=customer_payments,
        sync_meta=get_sync_meta(db),
        menu_items=menu_items,
        menu_catalog=menu_catalog,
        ratings_map=ratings_map,
        price_hints=DEFAULT_ITEM_PRICE_HINTS,
        customer_orders=customer_orders,
        upi_id=upi_id,
        upi_qr=upi_qr,
        upi_link=upi_link,
        qr_amount=qr_amount,
        cal_ym=cal_ym,
        cal_month_label=format_month_label(cal_ym),
        calendar_weeks=calendar_weeks,
        notifications=notifications,
        unread_notif_count=unread_notif_count,
        reviews=reviews,
        cutoff_time=get_setting(db, "order_cutoff_time", ""),
        today_iso=today_iso,
    )


@customer_bp.route("/customer/orders", methods=["POST"])
@role_required("customer")
def customer_place_order():
    order_date = (request.form.get("order_date") or "").strip()
    slot = (request.form.get("slot") or "").strip().lower()
    item_name = (request.form.get("item_name") or "").strip()
    qty_raw = (request.form.get("quantity") or "1").strip()
    notes = (request.form.get("notes") or "").strip()[:200]
    idem_key = (request.form.get("idempotency_key") or "").strip()[:64]

    try:
        datetime.strptime(order_date, "%Y-%m-%d")
    except ValueError:
        flash("Please choose a valid order date.", "error")
        return redirect(url_for("customer.customer_dashboard"))

    if slot not in SLOTS or not item_name:
        flash("Please select a meal slot and food item.", "error")
        return redirect(url_for("customer.customer_dashboard"))

    try:
        quantity = int(qty_raw)
    except ValueError:
        quantity = 0
    if quantity < 1 or quantity > 20:
        flash("Quantity must be between 1 and 20.", "error")
        return redirect(url_for("customer.customer_dashboard"))

    db = get_db()
    cutoff = get_setting(db, "order_cutoff_time", "")
    if cutoff and order_date == today_ist().isoformat() and not current_app.config.get("TESTING"):
        now_hm = now_ist().strftime("%H:%M")
        if now_hm > cutoff:
            flash(f"Same-day ordering closes at {cutoff} IST. Please select tomorrow's date.", "error")
            return redirect(url_for("customer.customer_dashboard"))

    if idem_key:
        dup = db.execute("SELECT id FROM meal_orders WHERE idempotency_key = ?", (idem_key,)).fetchone()
        if dup is not None:
            flash("Duplicate order submission prevented.", "success")
            return redirect(url_for("customer.customer_dashboard"))

    menu_row = db.execute(
        "SELECT price, is_available FROM menu_items WHERE name = ?", (item_name,)
    ).fetchone()
    if menu_row is not None and int(menu_row["is_available"] if menu_row["is_available"] is not None else 1) == 0:
        flash(f"'{item_name}' is currently unavailable.", "error")
        return redirect(url_for("customer.customer_dashboard"))

    unit_price = to_float(menu_row["price"]) if menu_row else 0.0
    total_amount = to_float(D(unit_price) * quantity)

    db.execute(
        """
        INSERT INTO meal_orders
        (customer_username, customer_name, order_date, slot, item_name, quantity, unit_price, total_amount, notes, status, idempotency_key)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)
        """,
        (
            g.current_user["username"],
            g.current_user["full_name"],
            order_date,
            slot,
            item_name,
            quantity,
            unit_price,
            total_amount,
            notes,
            idem_key,
        ),
    )
    create_notification(
        db,
        "manager",
        "New Food Order",
        f"{g.current_user['full_name']} ordered {item_name} ×{quantity} ({slot}) for {format_display_date(order_date)}.",
        "/manager/dashboard",
    )
    log_audit(
        db,
        g.current_user["username"],
        "customer",
        "place_order",
        "meal_order",
        details={"item": item_name, "qty": quantity, "date": order_date, "slot": slot},
    )
    db.commit()
    flash(
        f"Order placed: {item_name} ×{quantity} for {format_display_date(order_date)} ({slot.capitalize()}).",
        "success",
    )
    return redirect(url_for("customer.customer_dashboard"))


@customer_bp.route("/customer/orders/<int:order_id>/cancel", methods=["POST"])
@role_required("customer")
def customer_cancel_order(order_id: int):
    db = get_db()
    cur = db.execute(
        """
        UPDATE meal_orders
        SET status = 'cancelled', updated_at = CURRENT_TIMESTAMP
        WHERE id = ? AND customer_username = ? AND status IN ('pending', 'accepted')
        """,
        (order_id, g.current_user["username"]),
    )
    if cur.rowcount == 0:
        flash("Order could not be cancelled.", "error")
    else:
        log_audit(db, g.current_user["username"], "customer", "cancel_order", "meal_order", str(order_id))
        db.commit()
        flash(f"Order #{order_id} cancelled.", "success")
    return redirect(url_for("customer.customer_dashboard"))


@customer_bp.route("/customer/payments/submit", methods=["POST"])
@role_required("customer")
def customer_submit_payment():
    amount_raw = (request.form.get("amount") or "0").strip()
    payment_date = (request.form.get("payment_date") or today_ist().isoformat()).strip()
    method = (request.form.get("method") or "UPI").strip()
    ref_no = (request.form.get("reference_no") or "").strip()[:64]
    note = (request.form.get("note") or "").strip()[:120]

    try:
        datetime.strptime(payment_date, "%Y-%m-%d")
    except ValueError:
        flash("Please provide a valid payment date.", "error")
        return redirect(url_for("customer.customer_dashboard"))

    amount = D(amount_raw)
    if amount <= 0:
        flash("Payment amount must be greater than ₹0.", "error")
        return redirect(url_for("customer.customer_dashboard"))
    if not ref_no:
        flash("Please provide a payment reference / UTR number.", "error")
        return redirect(url_for("customer.customer_dashboard"))

    db = get_db()
    dup = db.execute(
        "SELECT id FROM payments WHERE reference_no = ? AND status != 'rejected'",
        (ref_no,),
    ).fetchone()
    if dup is not None:
        flash("This payment reference number has already been submitted.", "error")
        return redirect(url_for("customer.customer_dashboard"))

    screenshot_path = ""
    if "screenshot" in request.files and request.files["screenshot"].filename:
        try:
            screenshot_path = save_uploaded_image(
                request.files["screenshot"], "receipts", g.current_user["username"]
            )
        except ValueError as exc:
            flash(str(exc), "error")
            return redirect(url_for("customer.customer_dashboard"))

    # Customer-submitted payments ALWAYS start as 'pending' and NEVER mark due paid until Manager verifies!
    db.execute(
        """
        INSERT INTO payments
        (receipt_no, customer_name, amount, payment_date, method, reference_no, screenshot_path, status, note)
        VALUES ('', ?, ?, ?, ?, ?, ?, 'pending', ?)
        """,
        (
            g.current_user["full_name"],
            to_float(amount),
            payment_date,
            method,
            ref_no,
            screenshot_path,
            note,
        ),
    )
    create_notification(
        db,
        "manager",
        "Payment Verification Needed",
        f"{g.current_user['full_name']} submitted ₹{amount:.2f} ({method}, Ref: {ref_no}).",
        "/manager/dashboard",
    )
    log_audit(
        db,
        g.current_user["username"],
        "customer",
        "submit_payment",
        "payment",
        details={"amount": to_float(amount), "ref": ref_no},
    )
    db.commit()
    flash("Payment reference submitted for Manager verification.", "success")
    return redirect(url_for("customer.customer_dashboard"))


@customer_bp.route("/customer/invoice/pdf")
@role_required("customer")
def customer_invoice_pdf():
    month = (request.args.get("month") or "all").strip()
    db = get_db()
    pdf_bytes = generate_invoice_pdf_bytes(
        db, g.current_user["full_name"], billing_month=None if month == "all" else month
    )
    fname = f"sonamonir_invoice_{g.current_user['username']}_{month}.pdf"
    return Response(
        pdf_bytes,
        mimetype="application/pdf",
        headers={"Content-Disposition": f'attachment; filename="{fname}"'},
    )


@customer_bp.route("/customer/payments/<int:payment_id>/receipt.pdf")
@role_required("customer")
def customer_payment_receipt_pdf(payment_id: int):
    db = get_db()
    row = db.execute("SELECT * FROM payments WHERE id = ?", (payment_id,)).fetchone()
    if row is None or row["customer_name"] != g.current_user["full_name"]:
        abort(403)
    if row["status"] != "verified":
        flash("Receipts are only available after payment verification.", "error")
        return redirect(url_for("customer.customer_dashboard"))
    pdf_bytes = generate_payment_receipt_pdf_bytes(dict(row))
    return Response(
        pdf_bytes,
        mimetype="application/pdf",
        headers={"Content-Disposition": f'attachment; filename="receipt_{payment_id}.pdf"'},
    )


@customer_bp.route("/customer/profile/update", methods=["POST"])
@role_required("customer")
def customer_profile_update():
    new_name = (request.form.get("full_name") or "").strip()
    phone = (request.form.get("phone") or "").strip()[:20]
    email = normalize_email(request.form.get("email"))

    if len(new_name) < 2 or len(new_name) > 80:
        flash("Full name must be 2–80 characters.", "error")
        return redirect(url_for("customer.customer_dashboard"))
    if email and not is_valid_email(email):
        flash("Please provide a valid email address.", "error")
        return redirect(url_for("customer.customer_dashboard"))

    db = get_db()
    if email:
        conflict = db.execute(
            "SELECT id FROM users WHERE lower(email) = lower(?) AND id != ?",
            (email, g.current_user["id"]),
        ).fetchone()
        if conflict is not None:
            flash("That email is already linked to another account.", "error")
            return redirect(url_for("customer.customer_dashboard"))

    avatar_path = g.current_user["avatar_path"] or ""
    if "avatar" in request.files and request.files["avatar"].filename:
        try:
            avatar_path = save_uploaded_image(
                request.files["avatar"], "avatars", g.current_user["username"]
            )
        except ValueError as exc:
            flash(str(exc), "error")
            return redirect(url_for("customer.customer_dashboard"))

    old_name = g.current_user["full_name"]
    with db.transaction():
        db.execute(
            "UPDATE users SET full_name = ?, phone = ?, email = ?, avatar_path = ? WHERE id = ?",
            (new_name, phone, email, avatar_path, g.current_user["id"]),
        )
        if new_name != old_name:
            for tbl, col in (
                ("meal_entries", "customer_name"),
                ("payments", "customer_name"),
                ("meal_orders", "customer_name"),
                ("monthly_bills", "customer_name"),
            ):
                db.execute(f"UPDATE {tbl} SET {col} = ? WHERE {col} = ?", (new_name, old_name))
        log_audit(db, g.current_user["username"], "customer", "update_profile", "user", str(g.current_user["id"]))

    flash("Profile updated!", "success")
    return redirect(url_for("customer.customer_dashboard"))


@customer_bp.route("/customer/password/change", methods=["POST"])
@role_required("customer")
def customer_change_password():
    current_pw = request.form.get("current_password") or ""
    new_pw = request.form.get("new_password") or ""
    if len(new_pw) < 6:
        flash("New password must be at least 6 characters.", "error")
        return redirect(url_for("customer.customer_dashboard"))

    db = get_db()
    row = db.execute("SELECT password_hash FROM users WHERE id = ?", (g.current_user["id"],)).fetchone()
    if row is None or not check_password_hash(row["password_hash"], current_pw):
        flash("Current password is incorrect.", "error")
        return redirect(url_for("customer.customer_dashboard"))

    db.execute(
        "UPDATE users SET password_hash = ?, session_version = COALESCE(session_version, 1) + 1 WHERE id = ?",
        (generate_password_hash(new_pw), g.current_user["id"]),
    )
    new_ver = db.execute("SELECT session_version FROM users WHERE id = ?", (g.current_user["id"],)).fetchone()["session_version"]
    session["session_version"] = int(new_ver)
    log_audit(db, g.current_user["username"], "customer", "change_password", "user", str(g.current_user["id"]))
    db.commit()
    flash("Password changed successfully.", "success")
    return redirect(url_for("customer.customer_dashboard"))


@customer_bp.route("/customer/preferences", methods=["POST"])
@role_required("customer")
def customer_preferences():
    lang = (request.form.get("language") or "en").strip().lower()
    theme = (request.form.get("theme") or "light").strip().lower()
    if lang not in ("en", "bn"):
        lang = "en"
    if theme not in ("light", "dark"):
        theme = "light"
    db = get_db()
    db.execute("UPDATE users SET language = ?, theme = ? WHERE id = ?", (lang, theme, g.current_user["id"]))
    db.commit()
    return redirect(url_for("customer.customer_dashboard"))


@customer_bp.route("/customer/reviews", methods=["POST"])
@role_required("customer")
def customer_submit_review():
    item_name = (request.form.get("item_name") or "").strip()
    rating_raw = (request.form.get("rating") or "5").strip()
    comment = (request.form.get("comment") or "").strip()[:240]
    try:
        rating = int(rating_raw)
    except ValueError:
        rating = 0
    if not item_name or rating < 1 or rating > 5:
        flash("Please choose a dish and rating between 1 and 5.", "error")
        return redirect(url_for("customer.customer_dashboard"))

    db = get_db()
    db.execute(
        """
        INSERT INTO food_reviews (customer_username, customer_name, item_name, rating, comment, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
        """,
        (g.current_user["username"], g.current_user["full_name"], item_name, rating, comment, now_ist_str()),
    )
    db.commit()
    flash(f"Thank you for rating {item_name} ({rating}★)!", "success")
    return redirect(url_for("customer.customer_dashboard"))


@customer_bp.route("/customer/notifications/read", methods=["POST"])
@role_required("customer")
def customer_mark_notifications_read():
    db = get_db()
    db.execute("UPDATE notifications SET is_read = 1 WHERE target_username = ?", (g.current_user["username"],))
    db.commit()
    return redirect(url_for("customer.customer_dashboard"))


@customer_bp.route("/api/customer/assistant", methods=["POST"])
@role_required("customer")
def customer_assistant_api():
    payload = request.get_json(silent=True) or {}
    message = (payload.get("message") or "").strip()
    history = payload.get("history") if isinstance(payload.get("history"), list) else []
    if not message:
        return jsonify({"error": "Message cannot be empty."}), 400

    db = get_db()
    menu_items = [row["name"] for row in db.execute("SELECT name FROM menu_items ORDER BY id").fetchall()]
    result = handle_assistant_message(db, g.current_user, message[:500], menu_items, history=history)
    return jsonify(result)


@customer_bp.route("/api/assistant", methods=["POST"])
def unified_assistant_api():
    payload = request.get_json(silent=True) or {}
    message = (payload.get("message") or "").strip()
    history = payload.get("history") if isinstance(payload.get("history"), list) else []
    if not message:
        return jsonify({"error": "Message cannot be empty."}), 400

    db = get_db()
    menu_items = [row["name"] for row in db.execute("SELECT name FROM menu_items ORDER BY id").fetchall()]
    user = get_current_user()
    if user is not None:
        if user["role"] == "customer":
            return jsonify(handle_assistant_message(db, user, message[:500], menu_items, history=history))
        abort(403)
    return jsonify(
        handle_public_assistant_message(
            message[:500],
            menu_items,
            api_key=get_gemini_api_key(db),
            history=history,
        )
    )
