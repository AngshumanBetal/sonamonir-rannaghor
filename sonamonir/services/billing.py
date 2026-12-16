import base64
import csv
import io
from decimal import Decimal
from pathlib import Path

import openpyxl
import segno
from fpdf import FPDF

from sonamonir.utils import (
    D,
    fmt_inr,
    format_display_date,
    format_month_label,
    now_ist_str,
    to_float,
    today_ist,
)

BASE_DIR = Path(__file__).resolve().parent.parent.parent
FONTS_DIR = BASE_DIR / "static" / "fonts"


def get_all_customer_names(db, sheet_customers: list[str] | None = None) -> list[str]:
    """Return ordered list of all active/known customers across sheet, users, meals, and payments."""
    names: list[str] = []
    for c in (sheet_customers or []):
        if c and c not in names:
            names.append(c)

    for q in (
        "SELECT full_name AS name FROM users WHERE role = 'customer' AND username != 'customer' ORDER BY id",
        "SELECT DISTINCT customer_name AS name FROM meal_entries ORDER BY customer_name",
        "SELECT DISTINCT customer_name AS name FROM payments ORDER BY customer_name",
    ):
        for row in db.execute(q).fetchall():
            n = (row["name"] or "").strip()
            if n and n not in names:
                names.append(n)
    return names


def calculate_customer_balances(
    db,
    customer_names: list[str] | None = None,
    up_to_date: str | None = None,
) -> dict:
    """
    Calculate per-customer financial balances strictly per customer:
      Customer Balance = Opening Due + Total Meal Charges - Opening Advance - Total Verified Payments
      Customer Due     = max(Customer Balance, 0)
      Customer Advance = max(-Customer Balance, 0)
      Total Due        = sum(Customer Due)
      Total Advance    = sum(Customer Advance)
    Never nets one customer's advance against another customer's due.
    """
    names = customer_names if customer_names is not None else get_all_customer_names(db)

    user_rows = db.execute(
        """
        SELECT id, username, full_name, email, phone, notes, opening_due, opening_advance, is_active
        FROM users
        WHERE role = 'customer'
        """
    ).fetchall()
    user_by_name = {r["full_name"]: dict(r) for r in user_rows}

    meal_q = """
        SELECT customer_name, COALESCE(SUM(amount), 0) AS total, COUNT(*) AS meal_count
        FROM meal_entries
        WHERE COALESCE(is_cancelled, 0) = 0
    """
    meal_params: list[str] = []
    if up_to_date:
        meal_q += " AND meal_date <= ?"
        meal_params.append(up_to_date)
    meal_q += " GROUP BY customer_name"
    meal_map = {
        r["customer_name"]: (D(r["total"]), int(r["meal_count"] or 0))
        for r in db.execute(meal_q, meal_params).fetchall()
    }

    pay_q = """
        SELECT customer_name, COALESCE(SUM(amount), 0) AS total, MAX(payment_date) AS last_pay
        FROM payments
        WHERE status = 'verified'
    """
    pay_params: list[str] = []
    if up_to_date:
        pay_q += " AND payment_date <= ?"
        pay_params.append(up_to_date)
    pay_q += " GROUP BY customer_name"
    pay_map = {
        r["customer_name"]: (D(r["total"]), r["last_pay"] or "")
        for r in db.execute(pay_q, pay_params).fetchall()
    }

    ledger: list[dict] = []
    by_name: dict[str, dict] = {}
    total_due = Decimal("0.00")
    total_advance = Decimal("0.00")
    total_billed = Decimal("0.00")
    total_verified_paid = Decimal("0.00")

    for cname in names:
        u = user_by_name.get(cname, {})
        opening_due = D(u.get("opening_due", 0))
        opening_adv = D(u.get("opening_advance", 0))
        meal_charges, meal_count = meal_map.get(cname, (Decimal("0.00"), 0))
        verified_paid, last_pay_date = pay_map.get(cname, (Decimal("0.00"), ""))

        balance = opening_due + meal_charges - opening_adv - verified_paid
        due = balance if balance > Decimal("0.00") else Decimal("0.00")
        advance = (-balance) if balance < Decimal("0.00") else Decimal("0.00")

        total_due += due
        total_advance += advance
        total_billed += meal_charges
        total_verified_paid += verified_paid

        entry = {
            "name": cname,
            "username": u.get("username", ""),
            "email": u.get("email", ""),
            "phone": u.get("phone", ""),
            "notes": u.get("notes", ""),
            "is_active": int(u.get("is_active", 1)),
            "opening_due": to_float(opening_due),
            "opening_advance": to_float(opening_adv),
            "meal_charges": to_float(meal_charges),
            "meal_count": meal_count,
            "verified_paid": to_float(verified_paid),
            "last_payment_date": last_pay_date,
            "last_payment_display": format_display_date(last_pay_date) if last_pay_date else "—",
            "balance": to_float(balance),
            "due": to_float(due),
            "advance": to_float(advance),
        }
        ledger.append(entry)
        by_name[cname] = entry

    return {
        "customers": ledger,
        "by_name": by_name,
        "total_due": to_float(total_due),
        "total_advance": to_float(total_advance),
        "total_billed": to_float(total_billed),
        "total_verified_paid": to_float(total_verified_paid),
    }


def generate_unique_receipt_no(db, payment_date: str) -> str:
    ym = payment_date[:7].replace("-", "")
    count_row = db.execute(
        "SELECT COUNT(*) AS cnt FROM payments WHERE receipt_no LIKE ?",
        (f"RCP-{ym}-%",),
    ).fetchone()
    seq = int(count_row["cnt"] or 0) + 1
    candidate = f"RCP-{ym}-{seq:04d}"
    while db.execute("SELECT 1 FROM payments WHERE receipt_no = ?", (candidate,)).fetchone():
        seq += 1
        candidate = f"RCP-{ym}-{seq:04d}"
    return candidate


def generate_monthly_bills(db, billing_month: str) -> list[dict]:
    """Generate/update monthly bills for billing_month ('YYYY-MM') with carry-forward without double counting."""
    names = get_all_customer_names(db)
    ym_code = billing_month.replace("-", "")
    generated: list[dict] = []

    for idx, cname in enumerate(names, start=1):
        u = db.execute(
            "SELECT opening_due, opening_advance FROM users WHERE full_name = ?",
            (cname,),
        ).fetchone()
        base_due = D(u["opening_due"]) if u else Decimal("0.00")
        base_adv = D(u["opening_advance"]) if u else Decimal("0.00")

        prior_meals = D(
            db.execute(
                """
                SELECT COALESCE(SUM(amount), 0) AS t
                FROM meal_entries
                WHERE customer_name = ? AND COALESCE(is_cancelled, 0) = 0 AND substr(meal_date, 1, 7) < ?
                """,
                (cname, billing_month),
            ).fetchone()["t"]
        )
        prior_paid = D(
            db.execute(
                """
                SELECT COALESCE(SUM(amount), 0) AS t
                FROM payments
                WHERE customer_name = ? AND status = 'verified' AND substr(payment_date, 1, 7) < ?
                """,
                (cname, billing_month),
            ).fetchone()["t"]
        )
        opening_balance = base_due - base_adv + prior_meals - prior_paid

        month_meals = D(
            db.execute(
                """
                SELECT COALESCE(SUM(amount), 0) AS t
                FROM meal_entries
                WHERE customer_name = ? AND COALESCE(is_cancelled, 0) = 0 AND substr(meal_date, 1, 7) = ?
                """,
                (cname, billing_month),
            ).fetchone()["t"]
        )
        month_paid = D(
            db.execute(
                """
                SELECT COALESCE(SUM(amount), 0) AS t
                FROM payments
                WHERE customer_name = ? AND status = 'verified' AND substr(payment_date, 1, 7) = ?
                """,
                (cname, billing_month),
            ).fetchone()["t"]
        )
        closing_balance = opening_balance + month_meals - month_paid
        invoice_no = f"INV-{ym_code}-{idx:04d}"

        db.execute(
            """
            INSERT INTO monthly_bills
            (invoice_no, customer_name, billing_month, opening_balance, meal_charges, payments_applied, closing_balance, generated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(customer_name, billing_month) DO UPDATE SET
                opening_balance = excluded.opening_balance,
                meal_charges = excluded.meal_charges,
                payments_applied = excluded.payments_applied,
                closing_balance = excluded.closing_balance,
                generated_at = excluded.generated_at
            """,
            (
                invoice_no,
                cname,
                billing_month,
                to_float(opening_balance),
                to_float(month_meals),
                to_float(month_paid),
                to_float(closing_balance),
                now_ist_str(),
            ),
        )
        generated.append(
            {
                "invoice_no": invoice_no,
                "customer_name": cname,
                "billing_month": billing_month,
                "opening_balance": to_float(opening_balance),
                "meal_charges": to_float(month_meals),
                "payments_applied": to_float(month_paid),
                "closing_balance": to_float(closing_balance),
            }
        )
    db.commit()
    return generated


def generate_upi_qr_data_uri(
    upi_id: str,
    payee_name: str,
    amount: float,
    note: str = "Sonamonir Rannaghor Meal Bill",
) -> str:
    """Create a dynamic UPI payment QR code SVG data URI."""
    if not upi_id:
        return ""
    amt_str = f"{D(amount):.2f}"
    from urllib.parse import quote

    upi_uri = (
        f"upi://pay?pa={quote(upi_id)}&pn={quote(payee_name)}"
        f"&am={amt_str}&cu=INR&tn={quote(note)}"
    )
    qr = segno.make(upi_uri, error="m")
    buf = io.BytesIO()
    qr.save(buf, kind="svg", scale=4, xmldecl=False)
    b64 = base64.b64encode(buf.getvalue()).decode("ascii")
    return f"data:image/svg+xml;base64,{b64}"


def build_upi_deep_link(
    upi_id: str,
    payee_name: str,
    amount: float,
    note: str = "Sonamonir Rannaghor Meal Bill",
) -> str:
    if not upi_id:
        return ""
    from urllib.parse import quote

    return (
        f"upi://pay?pa={quote(upi_id)}&pn={quote(payee_name)}"
        f"&am={D(amount):.2f}&cu=INR&tn={quote(note)}"
    )


def _create_unicode_pdf() -> FPDF:
    pdf = FPDF()
    pdf.set_auto_page_break(auto=True, margin=15)
    noto_path = FONTS_DIR / "NotoSans.ttf"
    beng_path = FONTS_DIR / "NotoSansBengali.ttf"
    if noto_path.exists():
        pdf.add_font("NotoSans", "", str(noto_path))
        pdf.add_font("NotoSans", "B", str(noto_path))
        if beng_path.exists():
            pdf.add_font("NotoSansBengali", "", str(beng_path))
            pdf.set_fallback_fonts(["NotoSansBengali"])
        pdf.set_font("NotoSans", "", 11)
    else:
        pdf.set_font("Helvetica", "", 11)
    return pdf


def _pdf_font(pdf: FPDF, style: str = "", size: int = 11) -> None:
    if "notosans" in pdf.fonts:
        pdf.set_font("NotoSans", style, size)
    else:
        pdf.set_font("Helvetica", style, size)


def generate_invoice_pdf_bytes(
    db,
    customer_name: str,
    billing_month: str | None = None,
) -> bytes:
    """Generate a clean, Bengali-capable PDF statement/invoice for a customer."""
    pdf = _create_unicode_pdf()
    pdf.add_page()

    month_label = format_month_label(billing_month) if billing_month else "All Recorded Months"
    inv_no = (
        f"INV-{billing_month.replace('-', '')}-{abs(hash(customer_name)) % 9000 + 1000}"
        if billing_month
        else f"STMT-{today_ist().strftime('%Y%m%d')}-{abs(hash(customer_name)) % 900 + 100}"
    )

    _pdf_font(pdf, "B", 18)
    pdf.cell(0, 10, "Sonamonir Rannaghor (সোনামণির রান্নাঘর)", new_x="LMARGIN", new_y="NEXT")
    _pdf_font(pdf, "", 10)
    pdf.cell(0, 6, f"Invoice / Statement: {inv_no}   |   Period: {month_label}", new_x="LMARGIN", new_y="NEXT")
    pdf.cell(0, 6, f"Customer: {customer_name}   |   Generated: {now_ist_str()}", new_x="LMARGIN", new_y="NEXT")
    pdf.ln(4)

    balances = calculate_customer_balances(db, [customer_name])
    bal = balances["by_name"].get(customer_name, {})

    _pdf_font(pdf, "B", 11)
    pdf.cell(48, 8, "Total Meals", border=1)
    pdf.cell(48, 8, "Total Paid", border=1)
    pdf.cell(48, 8, "Current Due", border=1)
    pdf.cell(46, 8, "Advance Credit", border=1, new_x="LMARGIN", new_y="NEXT")
    _pdf_font(pdf, "", 11)
    pdf.cell(48, 8, fmt_inr(bal.get("meal_charges", 0)), border=1)
    pdf.cell(48, 8, fmt_inr(bal.get("verified_paid", 0)), border=1)
    pdf.cell(48, 8, fmt_inr(bal.get("due", 0)), border=1)
    pdf.cell(46, 8, fmt_inr(bal.get("advance", 0)), border=1, new_x="LMARGIN", new_y="NEXT")
    pdf.ln(6)

    q = """
        SELECT meal_date, slot, item_name, quantity, amount
        FROM meal_entries
        WHERE customer_name = ? AND COALESCE(is_cancelled, 0) = 0
    """
    params: list[str] = [customer_name]
    if billing_month and billing_month != "all":
        q += " AND substr(meal_date, 1, 7) = ?"
        params.append(billing_month)
    q += " ORDER BY meal_date DESC, slot ASC"
    rows = db.execute(q, params).fetchall()

    _pdf_font(pdf, "B", 10)
    pdf.cell(32, 8, "Date", border=1)
    pdf.cell(26, 8, "Slot", border=1)
    pdf.cell(82, 8, "Food Item", border=1)
    pdf.cell(18, 8, "Qty", border=1)
    pdf.cell(32, 8, "Amount", border=1, align="R", new_x="LMARGIN", new_y="NEXT")

    _pdf_font(pdf, "", 10)
    period_total = Decimal("0.00")
    for r in rows:
        amt = D(r["amount"])
        period_total += amt
        pdf.cell(32, 7, format_display_date(r["meal_date"]), border=1)
        pdf.cell(26, 7, str(r["slot"]).capitalize(), border=1)
        pdf.cell(82, 7, str(r["item_name"] or "Meal")[:42], border=1)
        pdf.cell(18, 7, str(r["quantity"] or 1), border=1)
        pdf.cell(32, 7, fmt_inr(amt), border=1, align="R", new_x="LMARGIN", new_y="NEXT")

    _pdf_font(pdf, "B", 10)
    pdf.cell(158, 8, "Selected Period Meal Total", border=1)
    pdf.cell(32, 8, fmt_inr(period_total), border=1, align="R", new_x="LMARGIN", new_y="NEXT")

    return bytes(pdf.output())


def generate_payment_receipt_pdf_bytes(payment_row: dict) -> bytes:
    """Generate a PDF receipt for a verified payment."""
    pdf = _create_unicode_pdf()
    pdf.add_page()

    _pdf_font(pdf, "B", 18)
    pdf.cell(0, 10, "Sonamonir Rannaghor — Payment Receipt", new_x="LMARGIN", new_y="NEXT")
    _pdf_font(pdf, "", 11)
    pdf.ln(3)
    fields = [
        ("Receipt Number", payment_row.get("receipt_no") or f"RCP-{payment_row['id']}"),
        ("Customer Name", payment_row["customer_name"]),
        ("Payment Date", format_display_date(payment_row["payment_date"])),
        ("Amount Paid", fmt_inr(payment_row["amount"])),
        ("Payment Method", payment_row.get("method", "UPI")),
        ("Reference No", payment_row.get("reference_no") or "—"),
        ("Status", str(payment_row.get("status", "verified")).capitalize()),
        ("Note", payment_row.get("note") or "—"),
    ]
    for label, val in fields:
        _pdf_font(pdf, "B", 11)
        pdf.cell(55, 8, label, border=1)
        _pdf_font(pdf, "", 11)
        pdf.cell(135, 8, str(val), border=1, new_x="LMARGIN", new_y="NEXT")
    return bytes(pdf.output())


def export_khata_csv_bytes(db, start_date: str | None = None, end_date: str | None = None) -> bytes:
    q = """
        SELECT meal_date, customer_name, slot, item_name, quantity, amount
        FROM meal_entries
        WHERE COALESCE(is_cancelled, 0) = 0
    """
    params: list[str] = []
    if start_date:
        q += " AND meal_date >= ?"
        params.append(start_date)
    if end_date:
        q += " AND meal_date <= ?"
        params.append(end_date)
    q += " ORDER BY meal_date DESC, customer_name ASC"
    rows = db.execute(q, params).fetchall()

    buf = io.StringIO()
    writer = csv.writer(buf)
    writer.writerow(["Date", "Customer", "Slot", "Item", "Quantity", "Amount (INR)"])
    for r in rows:
        writer.writerow([
            format_display_date(r["meal_date"]),
            r["customer_name"],
            r["slot"].capitalize(),
            r["item_name"],
            r["quantity"] or 1,
            f"{D(r['amount']):.2f}",
        ])
    return ("\ufeff" + buf.getvalue()).encode("utf-8")


def export_khata_xlsx_bytes(db, start_date: str | None = None, end_date: str | None = None) -> bytes:
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "Daily Meal Khata"
    ws.append(["Date", "Customer", "Slot", "Item", "Quantity", "Amount (INR)"])

    q = """
        SELECT meal_date, customer_name, slot, item_name, quantity, amount
        FROM meal_entries
        WHERE COALESCE(is_cancelled, 0) = 0
    """
    params: list[str] = []
    if start_date:
        q += " AND meal_date >= ?"
        params.append(start_date)
    if end_date:
        q += " AND meal_date <= ?"
        params.append(end_date)
    q += " ORDER BY meal_date DESC, customer_name ASC"
    for r in db.execute(q, params).fetchall():
        ws.append([
            format_display_date(r["meal_date"]),
            r["customer_name"],
            r["slot"].capitalize(),
            r["item_name"],
            int(r["quantity"] or 1),
            float(D(r["amount"])),
        ])

    ws2 = wb.create_sheet("Customer Balances")
    ws2.append(["Customer", "Meals", "Opening Due", "Meal Charges", "Opening Adv", "Verified Paid", "Due", "Advance"])
    for c in calculate_customer_balances(db)["customers"]:
        ws2.append([
            c["name"],
            c["meal_count"],
            c["opening_due"],
            c["meal_charges"],
            c["opening_advance"],
            c["verified_paid"],
            c["due"],
            c["advance"],
        ])

    out = io.BytesIO()
    wb.save(out)
    return out.getvalue()
