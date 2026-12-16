import hmac
import json
import secrets
import time
from collections import defaultdict
from datetime import date, datetime, timedelta
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP
from zoneinfo import ZoneInfo

from flask import session

IST = ZoneInfo("Asia/Kolkata")
CENT = Decimal("0.01")


def now_ist() -> datetime:
    """Return current timezone-aware datetime in Asia/Kolkata."""
    return datetime.now(IST)


def today_ist() -> date:
    """Return current date in Asia/Kolkata."""
    return now_ist().date()


def today_ist_iso() -> str:
    """Return YYYY-MM-DD in Asia/Kolkata."""
    return today_ist().isoformat()


def now_ist_str() -> str:
    """Return formatted IST timestamp string."""
    return now_ist().strftime("%Y-%m-%d %H:%M IST")


def D(value) -> Decimal:
    """Convert numeric or currency string safely into a 2-decimal Decimal."""
    if value is None or value == "":
        return Decimal("0.00")
    if isinstance(value, Decimal):
        return value.quantize(CENT, rounding=ROUND_HALF_UP)
    try:
        cleaned = str(value).replace("₹", "").replace(",", "").strip()
        if not cleaned or cleaned in {"–", "-", "—"}:
            return Decimal("0.00")
        return Decimal(cleaned).quantize(CENT, rounding=ROUND_HALF_UP)
    except (InvalidOperation, ValueError):
        return Decimal("0.00")


def to_float(value) -> float:
    return float(D(value))


def fmt_inr(value, show_decimals: bool = True) -> str:
    """Format Decimal/float in Indian numbering style with ₹ sign."""
    amt = D(value)
    neg = amt < 0
    amt = abs(amt)
    whole, frac = f"{amt:.2f}".split(".")
    if len(whole) > 3:
        last3 = whole[-3:]
        rest = whole[:-3]
        groups = []
        while len(rest) > 2:
            groups.append(rest[-2:])
            rest = rest[:-2]
        if rest:
            groups.append(rest)
        grouped = ",".join(reversed(groups)) + "," + last3
    else:
        grouped = whole
    sign = "-" if neg else ""
    if show_decimals:
        return f"{sign}₹{grouped}.{frac}"
    return f"{sign}₹{grouped}"


def format_display_date(iso_date: str | None) -> str:
    if not iso_date:
        return ""
    try:
        return datetime.strptime(str(iso_date)[:10], "%Y-%m-%d").strftime("%d-%b-%Y")
    except ValueError:
        return str(iso_date)


def format_month_label(ym: str | None) -> str:
    if not ym:
        return ""
    try:
        return datetime.strptime(str(ym)[:7], "%Y-%m").strftime("%b-%Y")
    except ValueError:
        return str(ym)


def resolve_date_range(
    preset: str | None,
    start_date: str | None = None,
    end_date: str | None = None,
) -> tuple[str | None, str | None, str]:
    """Resolve named filter presets into (start_iso, end_iso, normalized_preset)."""
    today = today_ist()
    p = (preset or "all").strip().lower()
    if p == "today":
        iso = today.isoformat()
        return iso, iso, "today"
    if p == "yesterday":
        iso = (today - timedelta(days=1)).isoformat()
        return iso, iso, "yesterday"
    if p == "7d":
        return (today - timedelta(days=6)).isoformat(), today.isoformat(), "7d"
    if p == "30d":
        return (today - timedelta(days=29)).isoformat(), today.isoformat(), "30d"
    if p == "current_month":
        return today.replace(day=1).isoformat(), today.isoformat(), "current_month"
    if p == "prev_month":
        first_this = today.replace(day=1)
        last_prev = first_this - timedelta(days=1)
        first_prev = last_prev.replace(day=1)
        return first_prev.isoformat(), last_prev.isoformat(), "prev_month"
    if p == "custom" and (start_date or end_date):
        s = start_date.strip() if start_date else None
        e = end_date.strip() if end_date else None
        return s, e, "custom"
    return None, None, "all"


def get_csrf_token() -> str:
    token = session.get("_csrf_token")
    if not token:
        token = secrets.token_urlsafe(32)
        session["_csrf_token"] = token
    return token


def validate_csrf_token(submitted: str | None) -> bool:
    expected = session.get("_csrf_token")
    if not expected or not submitted:
        return False
    return hmac.compare_digest(str(expected), str(submitted))


class SlidingWindowLimiter:
    """Lightweight in-memory sliding-window rate limiter for auth & OTP endpoints."""

    def __init__(self) -> None:
        self._hits: dict[str, list[float]] = defaultdict(list)

    def check(self, key: str, limit: int, window_seconds: int) -> tuple[bool, int]:
        now = time.monotonic()
        cutoff = now - window_seconds
        recent = [ts for ts in self._hits[key] if ts > cutoff]
        self._hits[key] = recent
        if len(recent) >= limit:
            retry_after = max(1, int(window_seconds - (now - recent[0])))
            return False, retry_after
        recent.append(now)
        return True, 0

    def reset(self) -> None:
        self._hits.clear()


rate_limiter = SlidingWindowLimiter()


def log_audit(
    db,
    actor_username: str,
    actor_role: str,
    action: str,
    entity_type: str,
    entity_id: str = "",
    details: dict | str | None = None,
) -> None:
    payload = (
        json.dumps(details, ensure_ascii=False)
        if isinstance(details, dict)
        else (str(details) if details is not None else "{}")
    )
    db.execute(
        """
        INSERT INTO audit_logs (actor_username, actor_role, action, entity_type, entity_id, details_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        """,
        (actor_username, actor_role, action, entity_type, str(entity_id), payload, now_ist_str()),
    )


def create_notification(
    db,
    target_username: str,
    title: str,
    message: str,
    link: str = "",
) -> None:
    db.execute(
        """
        INSERT INTO notifications (target_username, title, message, link, is_read, created_at)
        VALUES (?, ?, ?, ?, 0, ?)
        """,
        (target_username, title[:120], message[:400], link[:200], now_ist_str()),
    )
