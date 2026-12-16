import os
import re
import secrets
import smtplib
import time
from email.message import EmailMessage

from werkzeug.security import check_password_hash, generate_password_hash

OTP_EXPIRY_SECONDS = 300
OTP_MAX_ATTEMPTS = 5
OTP_RESEND_COOLDOWN_SECONDS = 30
EMAIL_PATTERN = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")


def normalize_email(raw: str | None) -> str:
    return (raw or "").strip().lower()


def is_valid_email(email: str) -> bool:
    return bool(EMAIL_PATTERN.match(email))


def get_gmail_smtp_config(db=None) -> tuple[str, str, str]:
    """Return (sender_email, app_password, source) from env vars first, then SQLite."""
    env_sender = normalize_email(os.environ.get("GMAIL_SENDER_EMAIL"))
    env_pass = re.sub(r"\s+", "", os.environ.get("GMAIL_APP_PASSWORD") or "")
    if env_sender and env_pass:
        return env_sender, env_pass, "environment"

    if db is not None:
        rows = db.execute(
            "SELECT key, value FROM sync_metadata WHERE key IN ('gmail_sender_email', 'gmail_app_password')"
        ).fetchall()
        meta = {r["key"]: (r["value"] or "").strip() for r in rows}
        db_sender = normalize_email(meta.get("gmail_sender_email"))
        db_pass = re.sub(r"\s+", "", meta.get("gmail_app_password") or "")
        if db_sender and db_pass:
            return db_sender, db_pass, "saved"

    return "", "", "none"


def is_gmail_otp_configured(db=None) -> bool:
    sender, app_pass, _ = get_gmail_smtp_config(db)
    return bool(sender and app_pass)


def send_gmail_otp_email(
    sender_email: str,
    app_password: str,
    recipient_email: str,
    otp_code: str,
    full_name: str,
    role: str,
) -> None:
    """Send a 6-digit OTP email using Gmail SMTP over SSL."""
    msg = EmailMessage()
    msg["Subject"] = f"Sonamonir Rannaghor — Your Login OTP: {otp_code}"
    msg["From"] = f"Sonamonir Rannaghor <{sender_email}>"
    msg["To"] = recipient_email

    role_label = "Manager" if role == "manager" else "Customer"
    msg.set_content(
        f"Hello {full_name},\n\n"
        f"Your one-time password (OTP) for Sonamonir Rannaghor ({role_label} Portal) is:\n\n"
        f"    {otp_code}\n\n"
        "This code expires in 5 minutes. Do not share it with anyone.\n"
    )
    msg.add_alternative(
        f"""
        <div style="font-family: 'PT Sans', Arial, sans-serif; background:#FDF9F2; padding:24px; color:#1C1C18;">
          <div style="max-width:480px; margin:0 auto; background:#FFFFFF; border:1px solid #C1C8C2; border-radius:12px; padding:24px;">
            <p style="margin:0 0 4px; font-size:12px; font-weight:700; color:#A13F23; text-transform:uppercase; letter-spacing:1px;">
              Sonamonir Rannaghor · {role_label} Login
            </p>
            <h2 style="margin:0 0 12px; color:#012D1D; font-family:Georgia, serif;">Your Login OTP</h2>
            <p style="margin:0 0 16px; color:#414844;">Hello <strong>{full_name}</strong>, use the 6-digit code below to sign in:</p>
            <div style="background:#F7F3EC; border:1px dashed #012D1D; border-radius:10px; padding:16px; text-align:center; font-size:28px; font-weight:700; letter-spacing:6px; color:#012D1D;">
              {otp_code}
            </div>
            <p style="margin:16px 0 0; font-size:12px; color:#414844;">
              This code is valid for 5 minutes. If you did not request this login, you can ignore this email.
            </p>
          </div>
        </div>
        """,
        subtype="html",
    )

    with smtplib.SMTP_SSL("smtp.gmail.com", 465, timeout=15) as smtp:
        smtp.login(sender_email, app_password)
        smtp.send_message(msg)


def create_and_send_otp(
    db,
    user_row,
    expected_role: str,
    enforce_cooldown: bool = True,
) -> tuple[bool, str]:
    """Generate, hash, store, and email a 6-digit OTP for an assigned member."""
    sender_email, app_password, _ = get_gmail_smtp_config(db)
    if not sender_email or not app_password:
        return (
            False,
            "Gmail OTP is not configured yet. Ask the manager to set Sender Gmail & App Password in Manager Dashboard.",
        )

    recipient = normalize_email(user_row["email"])
    if not is_valid_email(recipient):
        return False, "No valid Gmail address is linked to this account."

    now = int(time.time())
    if enforce_cooldown:
        recent = db.execute(
            """
            SELECT created_at FROM otp_codes
            WHERE user_id = ? AND expected_role = ? AND used = 0
            ORDER BY id DESC LIMIT 1
            """,
            (user_row["id"], expected_role),
        ).fetchone()
        if recent is not None and (now - int(recent["created_at"])) < OTP_RESEND_COOLDOWN_SECONDS:
            wait_s = OTP_RESEND_COOLDOWN_SECONDS - (now - int(recent["created_at"]))
            return False, f"Please wait {wait_s}s before requesting another OTP."

    # Invalidate older active OTPs for this user and role
    db.execute(
        "UPDATE otp_codes SET used = 1 WHERE user_id = ? AND expected_role = ? AND used = 0",
        (user_row["id"], expected_role),
    )

    otp_code = f"{secrets.randbelow(1_000_000):06d}"
    otp_hash = generate_password_hash(otp_code)
    expires_at = now + OTP_EXPIRY_SECONDS
    cur = db.execute(
        """
        INSERT INTO otp_codes (user_id, email, expected_role, otp_hash, expires_at, attempts, used, created_at)
        VALUES (?, ?, ?, ?, ?, 0, 0, ?)
        """,
        (user_row["id"], recipient, expected_role, otp_hash, expires_at, now),
    )
    otp_id = cur.lastrowid
    db.commit()

    try:
        send_gmail_otp_email(
            sender_email,
            app_password,
            recipient,
            otp_code,
            user_row["full_name"],
            expected_role,
        )
    except Exception as exc:
        db.execute("UPDATE otp_codes SET used = 1 WHERE id = ?", (otp_id,))
        db.commit()
        return False, f"Could not send OTP email: {exc}"

    return True, f"6-digit OTP sent to {recipient}. Valid for 5 minutes."


def verify_user_otp(
    db,
    user_row,
    expected_role: str,
    otp_code: str,
) -> tuple[bool, str]:
    """Verify the latest active OTP for user_row + expected_role."""
    cleaned_code = re.sub(r"\s+", "", otp_code or "")
    if not re.fullmatch(r"\d{6}", cleaned_code):
        return False, "Please enter the 6-digit OTP code."

    otp_row = db.execute(
        """
        SELECT id, otp_hash, expires_at, attempts
        FROM otp_codes
        WHERE user_id = ? AND expected_role = ? AND used = 0
        ORDER BY id DESC LIMIT 1
        """,
        (user_row["id"], expected_role),
    ).fetchone()

    if otp_row is None:
        return False, "No active OTP found. Please request a new OTP."

    now = int(time.time())
    if now > int(otp_row["expires_at"]):
        db.execute("UPDATE otp_codes SET used = 1 WHERE id = ?", (otp_row["id"],))
        db.commit()
        return False, "This OTP has expired. Please request a new OTP."

    attempts = int(otp_row["attempts"])
    if attempts >= OTP_MAX_ATTEMPTS:
        db.execute("UPDATE otp_codes SET used = 1 WHERE id = ?", (otp_row["id"],))
        db.commit()
        return False, "Too many failed OTP attempts. Please request a new OTP."

    if not check_password_hash(otp_row["otp_hash"], cleaned_code):
        new_attempts = attempts + 1
        if new_attempts >= OTP_MAX_ATTEMPTS:
            db.execute(
                "UPDATE otp_codes SET attempts = ?, used = 1 WHERE id = ?",
                (new_attempts, otp_row["id"]),
            )
            db.commit()
            return False, "Incorrect OTP. Maximum attempts reached; request a new OTP."
        db.execute(
            "UPDATE otp_codes SET attempts = ? WHERE id = ?",
            (new_attempts, otp_row["id"]),
        )
        db.commit()
        return False, "Invalid OTP code. Please check your Gmail and try again."

    db.execute("UPDATE otp_codes SET used = 1 WHERE id = ?", (otp_row["id"],))
    db.commit()
    return True, "Verified"
