import os
import smtplib
from email.message import EmailMessage
from urllib.parse import quote

from otp_auth import get_gmail_smtp_config, is_valid_email, normalize_email
from sonamonir.utils import fmt_inr, format_display_date, format_month_label, now_ist_str


def is_auto_email_enabled(db) -> bool:
    row = db.execute(
        "SELECT value FROM sync_metadata WHERE key = 'auto_email_enabled'"
    ).fetchone()
    return bool(row and row["value"] == "1")


def build_email_html(title: str, eyebrow: str, body_html: str) -> str:
    return f"""
    <div style="font-family: 'PT Sans', Arial, sans-serif; background:#FDF9F2; padding:24px; color:#1C1C18;">
      <div style="max-width:540px; margin:0 auto; background:#FFFFFF; border:1px solid #C1C8C2; border-radius:14px; padding:24px;">
        <p style="margin:0 0 4px; font-size:12px; font-weight:700; color:#A13F23; text-transform:uppercase; letter-spacing:1px;">
          Sonamonir Rannaghor · {eyebrow}
        </p>
        <h2 style="margin:0 0 12px; color:#012D1D; font-family:Georgia, serif;">{title}</h2>
        {body_html}
        <hr style="border:none; border-top:1px solid #E6E2DB; margin:20px 0 12px;">
        <p style="margin:0; font-size:12px; color:#414844;">
          Sonamonir Rannaghor (সোনামণির রান্নাঘর) · Home-style Bengali Tiffin &amp; Meal Portal
        </p>
      </div>
    </div>
    """


def render_bill_email_preview(customer_name: str, billing_month: str, bal: dict) -> tuple[str, str]:
    m_label = format_month_label(billing_month) if billing_month else "Current Statement"
    subject = f"Sonamonir Rannaghor — Monthly Meal Bill ({m_label})"
    body = f"""
      <p style="margin:0 0 12px;">Hello <strong>{customer_name}</strong>,</p>
      <p style="margin:0 0 14px; color:#414844;">Here is your meal billing summary for <strong>{m_label}</strong>:</p>
      <table style="width:100%; border-collapse:collapse; margin-bottom:16px; font-size:14px;">
        <tr><td style="padding:8px; border:1px solid #C1C8C2;">Total Meal Charges</td><td style="padding:8px; border:1px solid #C1C8C2; text-align:right;"><strong>{fmt_inr(bal.get('meal_charges', 0))}</strong></td></tr>
        <tr><td style="padding:8px; border:1px solid #C1C8C2;">Total Verified Paid</td><td style="padding:8px; border:1px solid #C1C8C2; text-align:right;"><strong>{fmt_inr(bal.get('verified_paid', 0))}</strong></td></tr>
        <tr><td style="padding:8px; border:1px solid #C1C8C2;">Outstanding Due</td><td style="padding:8px; border:1px solid #C1C8C2; text-align:right; color:#A13F23;"><strong>{fmt_inr(bal.get('due', 0))}</strong></td></tr>
        <tr><td style="padding:8px; border:1px solid #C1C8C2;">Advance Credit</td><td style="padding:8px; border:1px solid #C1C8C2; text-align:right; color:#1B5E3A;"><strong>{fmt_inr(bal.get('advance', 0))}</strong></td></tr>
      </table>
    """
    return subject, build_email_html(f"Monthly Bill — {m_label}", "Monthly Statement", body)


def build_whatsapp_bill_share_url(customer_name: str, bal: dict, billing_month: str = "") -> str:
    m_label = format_month_label(billing_month) if billing_month else "All Months"
    text = (
        f"*Sonamonir Rannaghor — Meal Bill ({m_label})*\n"
        f"Customer: {customer_name}\n"
        f"Total Meal Charges: {fmt_inr(bal.get('meal_charges', 0))}\n"
        f"Verified Paid: {fmt_inr(bal.get('verified_paid', 0))}\n"
        f"Outstanding Due: {fmt_inr(bal.get('due', 0))}\n"
        f"Advance Credit: {fmt_inr(bal.get('advance', 0))}"
    )
    return f"https://wa.me/?text={quote(text)}"


def send_transactional_email(
    db,
    recipient: str,
    subject: str,
    html_body: str,
    template_type: str,
    idempotency_key: str = "",
    suppress_real_send: bool = False,
    attachment_bytes: bytes | None = None,
    attachment_filename: str = "invoice.pdf",
) -> tuple[bool, str]:
    """Send or queue HTML email via Gmail SMTP with deduplication and email_logs audit trail."""
    to_addr = normalize_email(recipient)
    if not is_valid_email(to_addr):
        return False, "Recipient does not have a valid email address."

    if idempotency_key:
        dup = db.execute(
            "SELECT id FROM email_logs WHERE idempotency_key = ? AND status = 'sent'",
            (idempotency_key,),
        ).fetchone()
        if dup is not None:
            return False, "This notification email was already sent (duplicate prevented)."

    if suppress_real_send or os.environ.get("FLASK_ENV") == "testing":
        db.execute(
            """
            INSERT INTO email_logs (recipient, subject, template_type, status, idempotency_key, error_detail, created_at)
            VALUES (?, ?, ?, 'queued', ?, 'Email suppressed in development/testing mode', ?)
            """,
            (to_addr, subject, template_type, idempotency_key, now_ist_str()),
        )
        db.commit()
        return True, f"Email logged in queue for {to_addr} (real sending suppressed in test/dev)."

    sender, app_pass, _ = get_gmail_smtp_config(db)
    if not sender or not app_pass:
        db.execute(
            """
            INSERT INTO email_logs (recipient, subject, template_type, status, idempotency_key, error_detail, created_at)
            VALUES (?, ?, ?, 'failed', ?, 'Gmail SMTP not configured', ?)
            """,
            (to_addr, subject, template_type, idempotency_key, now_ist_str()),
        )
        db.commit()
        return False, "Gmail SMTP is not configured."

    msg = EmailMessage()
    msg["Subject"] = subject
    msg["From"] = f"Sonamonir Rannaghor <{sender}>"
    msg["To"] = to_addr
    msg.set_content(f"{subject}\n\nPlease view this email in an HTML-capable client.")
    msg.add_alternative(html_body, subtype="html")
    if attachment_bytes:
        msg.add_attachment(
            attachment_bytes,
            maintype="application",
            subtype="pdf",
            filename=attachment_filename,
        )

    try:
        with smtplib.SMTP_SSL("smtp.gmail.com", 465, timeout=15) as smtp:
            smtp.login(sender, app_pass)
            smtp.send_message(msg)
        db.execute(
            """
            INSERT INTO email_logs (recipient, subject, template_type, status, idempotency_key, error_detail, created_at)
            VALUES (?, ?, ?, 'sent', ?, '', ?)
            """,
            (to_addr, subject, template_type, idempotency_key, now_ist_str()),
        )
        db.commit()
        return True, f"Email sent to {to_addr}."
    except Exception as exc:
        db.execute(
            """
            INSERT INTO email_logs (recipient, subject, template_type, status, idempotency_key, error_detail, created_at)
            VALUES (?, ?, ?, 'failed', ?, ?, ?)
            """,
            (to_addr, subject, template_type, idempotency_key, str(exc)[:300], now_ist_str()),
        )
        db.commit()
        return False, f"Email delivery failed: {exc}"


def send_payment_confirmation_email(
    db,
    recipient: str,
    customer_name: str,
    amount: float,
    receipt_no: str,
    payment_date: str,
    suppress_real_send: bool = False,
) -> tuple[bool, str]:
    subject = f"Payment Verified ({fmt_inr(amount)}) — Receipt {receipt_no}"
    body = f"""
      <p style="margin:0 0 12px;">Hello <strong>{customer_name}</strong>,</p>
      <p style="margin:0 0 12px;">Your payment of <strong>{fmt_inr(amount)}</strong> on {format_display_date(payment_date)} has been verified.</p>
      <p style="margin:0;">Receipt Number: <strong>{receipt_no}</strong></p>
    """
    html = build_email_html("Payment Confirmation", "Payment Verified", body)
    return send_transactional_email(
        db,
        recipient,
        subject,
        html,
        "payment_confirmation",
        idempotency_key=f"pay-{receipt_no}",
        suppress_real_send=suppress_real_send,
    )


def send_due_reminder_email(
    db,
    recipient: str,
    customer_name: str,
    due_amount: float,
    upi_link: str = "",
    suppress_real_send: bool = False,
) -> tuple[bool, str]:
    subject = f"Sonamonir Rannaghor — Outstanding Due Reminder ({fmt_inr(due_amount)})"
    upi_html = (
        f'<p style="margin:14px 0 0;"><a href="{upi_link}" style="background:#012D1D;color:#fff;padding:10px 16px;border-radius:8px;text-decoration:none;font-weight:700;">Pay {fmt_inr(due_amount)} via UPI</a></p>'
        if upi_link
        else ""
    )
    body = f"""
      <p style="margin:0 0 12px;">Hello <strong>{customer_name}</strong>,</p>
      <p style="margin:0 0 12px;">This is a gentle reminder that your current outstanding meal balance is <strong style="color:#A13F23;">{fmt_inr(due_amount)}</strong>.</p>
      {upi_html}
    """
    html = build_email_html("Payment Reminder", "Due Reminder", body)
    return send_transactional_email(
        db,
        recipient,
        subject,
        html,
        "due_reminder",
        suppress_real_send=suppress_real_send,
    )


def send_order_status_email(
    db,
    recipient: str,
    customer_name: str,
    order_id: int,
    item_name: str,
    status: str,
    suppress_real_send: bool = False,
) -> tuple[bool, str]:
    subject = f"Order #{order_id} Update: {status.capitalize()}"
    body = f"""
      <p style="margin:0 0 12px;">Hello <strong>{customer_name}</strong>,</p>
      <p style="margin:0;">Your order <strong>#{order_id} ({item_name})</strong> status is now: <strong>{status.capitalize()}</strong>.</p>
    """
    html = build_email_html(f"Order #{order_id} — {status.capitalize()}", "Order Update", body)
    return send_transactional_email(
        db,
        recipient,
        subject,
        html,
        "order_status",
        idempotency_key=f"order-{order_id}-{status}",
        suppress_real_send=suppress_real_send,
    )
