import csv
import io
import json
import os
import re
import shutil
import subprocess
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

from werkzeug.security import generate_password_hash

DEFAULT_SPREADSHEET_ID = "1h5aA2q0G2FCrcGvm6Ig60WV30XGFSrVLn1QilwV5lv8"
SHEET_URL_TEMPLATE = "https://docs.google.com/spreadsheets/d/{spreadsheet_id}/edit"
SLOTS = ("morning", "noon", "night")


def parse_currency(value) -> float:
    """Parse rupee strings like '₹1,223.00' or '–' into a float."""
    if value is None:
        return 0.0
    text = str(value).strip()
    if not text or text in {"–", "-", "—"}:
        return 0.0
    cleaned = re.sub(r"[₹,\s]", "", text)
    if not cleaned:
        return 0.0
    try:
        return round(float(cleaned), 2)
    except ValueError:
        return 0.0


def parse_sheet_date(value) -> str | None:
    """Convert sheet date strings like '10-Oct-2026' into ISO 'YYYY-MM-DD'."""
    if value is None:
        return None
    text = str(value).strip()
    if not text:
        return None
    for fmt in ("%d-%b-%Y", "%Y-%m-%d", "%d/%m/%Y", "%d-%m-%Y"):
        try:
            return datetime.strptime(text, fmt).strftime("%Y-%m-%d")
        except ValueError:
            continue
    return None


def format_display_date(iso_date: str) -> str:
    """Format ISO 'YYYY-MM-DD' as '10-Oct-2026'."""
    try:
        return datetime.strptime(iso_date, "%Y-%m-%d").strftime("%d-%b-%Y")
    except ValueError:
        return iso_date


def format_month_label(ym: str) -> str:
    """Format 'YYYY-MM' as 'Oct-2026'."""
    try:
        return datetime.strptime(ym, "%Y-%m").strftime("%b-%Y")
    except ValueError:
        return ym


def _cell(row: list, idx: int) -> str:
    if idx < 0 or idx >= len(row):
        return ""
    val = row[idx]
    return "" if val is None else str(val).strip()


def extract_customer_columns(khata_rows: list[list]) -> tuple[list[str], dict[str, dict]]:
    """Locate per-customer amount and item column indices from Daily Meal Khata headers."""
    if len(khata_rows) < 3:
        return [], {}

    row1 = khata_rows[1]
    row2 = khata_rows[2]
    customers: list[str] = []
    mapping: dict[str, dict] = {}

    # Amount groups appear before 'Daily Total ₹' / 'Individual Daily Totals ₹'
    amount_stop_markers = {"Daily Total ₹", "Individual Daily Totals ₹"}
    idx = 0
    in_item_section = False
    while idx < len(row2):
        header1 = _cell(row1, idx)
        header2 = _cell(row2, idx).lower()

        if header1 in amount_stop_markers:
            in_item_section = True
            idx += 1
            continue

        if not in_item_section and idx >= 4 and header1 and "morning" in header2:
            name = header1
            if name not in mapping:
                customers.append(name)
                mapping[name] = {
                    "amount_cols": {"morning": idx, "noon": idx + 1, "night": idx + 2},
                    "item_cols": {},
                }
            idx += 3
            continue

        if in_item_section and header1 and "morning item" in header2:
            name = header1
            if name not in mapping:
                customers.append(name)
                mapping[name] = {"amount_cols": {}, "item_cols": {}}
            mapping[name]["item_cols"] = {
                "morning": idx,
                "noon": idx + 1,
                "night": idx + 2,
            }
            idx += 3
            continue

        idx += 1

    return customers, mapping


def parse_daily_khata(khata_rows: list[list]) -> tuple[list[str], list[str], list[dict]]:
    """Parse Daily Meal Khata rows into customer list, sheet dates, and meal entries."""
    customers, col_map = extract_customer_columns(khata_rows)
    if not customers:
        return [], [], []

    sheet_dates: list[str] = []
    entries: list[dict] = []

    for row in khata_rows[3:]:
        meal_date = parse_sheet_date(_cell(row, 0))
        if not meal_date:
            continue
        sheet_dates.append(meal_date)

        default_amounts = {
            "morning": parse_currency(_cell(row, 1)),
            "noon": parse_currency(_cell(row, 2)),
            "night": parse_currency(_cell(row, 3)),
        }

        for customer_name in customers:
            cols = col_map[customer_name]
            amt_cols = cols.get("amount_cols", {})
            item_cols = cols.get("item_cols", {})

            for slot in SLOTS:
                raw_amt = _cell(row, amt_cols[slot]) if slot in amt_cols else ""
                amount = parse_currency(raw_amt)
                if amount == 0.0 and raw_amt == "" and default_amounts[slot] > 0:
                    amount = default_amounts[slot]

                item_name = _cell(row, item_cols[slot]) if slot in item_cols else ""
                if amount > 0 or item_name:
                    entries.append(
                        {
                            "meal_date": meal_date,
                            "customer_name": customer_name,
                            "slot": slot,
                            "amount": amount,
                            "item_name": item_name,
                        }
                    )

    return customers, sheet_dates, entries


def parse_item_lists(item_rows: list[list]) -> list[str]:
    """Extract menu item names from the Item Lists tab."""
    items: list[str] = []
    seen: set[str] = set()
    skip = {"item name options", "custom", ""}
    for row in item_rows:
        if not row:
            continue
        name = _cell(row, 0)
        if name.lower() in skip or name in seen:
            continue
        seen.add(name)
        items.append(name)
    return items


def make_customer_username(full_name: str, existing_usernames: set[str]) -> str:
    """Derive a clean lowercase username like 'jeet' from 'Jeet Kundu'."""
    parts = re.findall(r"[a-z0-9]+", full_name.lower())
    base = parts[0] if parts else "customer"
    candidate = base
    if candidate in existing_usernames and len(parts) > 1:
        candidate = f"{parts[0]}_{parts[1]}"
    suffix = 2
    while candidate in existing_usernames:
        candidate = f"{base}{suffix}"
        suffix += 1
    return candidate


def ensure_customer_users(db, customer_names: list[str]) -> None:
    """Ensure every sheet customer has a hashed customer login in the users table."""
    existing_rows = db.execute("SELECT username, full_name FROM users").fetchall()
    existing_usernames = {row["username"] for row in existing_rows}
    existing_names = {row["full_name"] for row in existing_rows}

    for full_name in customer_names:
        if full_name in existing_names:
            continue
        username = make_customer_username(full_name, existing_usernames)
        existing_usernames.add(username)
        existing_names.add(full_name)
        raw_password = f"{username}123"
        db.execute(
            """
            INSERT INTO users (username, full_name, password_hash, role)
            VALUES (?, ?, ?, 'customer')
            """,
            (username, full_name, generate_password_hash(raw_password)),
        )


def sync_sheet_data_to_db(
    db,
    khata_rows: list[list],
    item_rows: list[list],
    spreadsheet_id: str = DEFAULT_SPREADSHEET_ID,
    sheet_title: str = "Copy of Sonamonir Rannaghor",
) -> dict:
    """Sync parsed Daily Meal Khata and Item Lists rows into SQLite."""
    customers, sheet_dates, entries = parse_daily_khata(khata_rows)
    menu_items = parse_item_lists(item_rows)

    ensure_customer_users(db, customers)

    if sheet_dates:
        placeholders = ",".join("?" for _ in sheet_dates)
        db.execute(
            f"DELETE FROM meal_entries WHERE meal_date IN ({placeholders})",
            sheet_dates,
        )

    db.executemany(
        """
        INSERT INTO meal_entries (meal_date, customer_name, slot, amount, item_name)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(meal_date, customer_name, slot) DO UPDATE SET
            amount = excluded.amount,
            item_name = excluded.item_name,
            updated_at = CURRENT_TIMESTAMP
        """,
        [
            (e["meal_date"], e["customer_name"], e["slot"], e["amount"], e["item_name"])
            for e in entries
        ],
    )

    for item in menu_items:
        db.execute("INSERT OR IGNORE INTO menu_items (name) VALUES (?)", (item,))

    synced_at = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M UTC")
    active_days = len({e["meal_date"] for e in entries})
    meta_pairs = {
        "spreadsheet_id": spreadsheet_id,
        "sheet_title": sheet_title,
        "last_synced_at": synced_at,
        "active_days": str(active_days),
        "entry_count": str(len(entries)),
        "customers_json": json.dumps(customers, ensure_ascii=False),
    }
    for key, value in meta_pairs.items():
        db.execute(
            """
            INSERT INTO sync_metadata (key, value) VALUES (?, ?)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value
            """,
            (key, value),
        )

    db.commit()
    log_sheet_sync(
        db,
        "pull",
        "success",
        f"Pulled {len(entries)} entries across {active_days} active days from {sheet_title}",
    )
    return {
        "customers": customers,
        "active_days": active_days,
        "entry_count": len(entries),
        "menu_items_count": len(menu_items),
        "last_synced_at": synced_at,
        "sheet_title": sheet_title,
    }


def _has_table(db, table_name: str) -> bool:
    try:
        if getattr(db, "is_postgres", False):
            return True
        row = db.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",
            (table_name,),
        ).fetchone()
        return row is not None
    except Exception:
        return False


def log_sheet_sync(
    db,
    direction: str,
    status: str,
    summary: str,
    error_detail: str = "",
) -> None:
    if not _has_table(db, "sheets_sync_log"):
        return
    ts = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M UTC")
    db.execute(
        """
        INSERT INTO sheets_sync_log (direction, status, summary, error_detail, created_at)
        VALUES (?, ?, ?, ?, ?)
        """,
        (direction, status, summary[:300], error_detail[:400], ts),
    )
    db.commit()


def enqueue_sheet_retry(db, op_type: str, payload: dict, error_msg: str) -> None:
    if not _has_table(db, "sheets_retry_queue"):
        return
    payload_json = json.dumps(payload, ensure_ascii=False, sort_keys=True)
    existing = db.execute(
        "SELECT id FROM sheets_retry_queue WHERE op_type = ? AND payload_json = ? AND status = 'pending'",
        (op_type, payload_json),
    ).fetchone()
    ts = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M UTC")
    if existing is not None:
        db.execute(
            "UPDATE sheets_retry_queue SET last_error = ?, updated_at = ? WHERE id = ?",
            (error_msg[:300], ts, existing["id"]),
        )
    else:
        db.execute(
            """
            INSERT INTO sheets_retry_queue (op_type, payload_json, attempts, last_error, status, created_at, updated_at)
            VALUES (?, ?, 1, ?, 'pending', ?, ?)
            """,
            (op_type, payload_json, error_msg[:300], ts, ts),
        )
    db.commit()


def seed_from_snapshot_if_empty(db, seed_path: Path) -> None:
    """Populate initial sheet data on first boot when meal_entries is empty."""
    has_meta = db.execute(
        "SELECT 1 FROM sync_metadata WHERE key = 'spreadsheet_id'"
    ).fetchone()
    if has_meta is not None or not seed_path.exists():
        return

    payload = json.loads(seed_path.read_text(encoding="utf-8"))
    sync_sheet_data_to_db(
        db,
        payload.get("daily_meal_khata", []),
        payload.get("item_lists", []),
        spreadsheet_id=payload.get("spreadsheet_id", DEFAULT_SPREADSHEET_ID),
        sheet_title=payload.get("title", "Copy of Sonamonir Rannaghor"),
    )


def _run_gsheets(args: list[str]) -> str:
    gsheets_bin = shutil.which("gsheets")
    if not gsheets_bin:
        raise RuntimeError("gsheets CLI is not available on PATH.")
    proc = subprocess.run(
        [gsheets_bin, *args],
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=30,
        check=False,
    )
    if proc.returncode != 0:
        err = (proc.stderr or proc.stdout or "").strip()
        raise RuntimeError(err or f"gsheets exited with code {proc.returncode}")
    return proc.stdout


def _fetch_public_sheet_csv(spreadsheet_id: str, sheet_name: str) -> list[list]:
    """Fallback for cloud hosts without gsheets CLI when the sheet is link-shared."""
    encoded_sheet = urllib.parse.quote(sheet_name)
    url = (
        f"https://docs.google.com/spreadsheets/d/{spreadsheet_id}"
        f"/gviz/tq?tqx=out:csv&sheet={encoded_sheet}"
    )
    req = urllib.request.Request(url, headers={"User-Agent": "SonamonirRannaghor/1.0"})
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            body = resp.read().decode("utf-8", errors="replace")
    except urllib.error.URLError as exc:
        raise RuntimeError(f"Could not reach Google Sheets: {exc}") from exc

    if body.lstrip().startswith("<!DOCTYPE html") or "accounts.google.com" in body[:1000]:
        raise RuntimeError(
            "Google Sheet is private and gsheets CLI is not installed on this server. "
            "Set the sheet sharing to 'Anyone with the link can view' to sync from cloud hosting."
        )
    return list(csv.reader(io.StringIO(body)))


def get_sync_driver_info() -> tuple[str, str]:
    """Return (driver_code, human_label) for the active Google Sheets sync backend."""
    if _has_service_account_config():
        return "service_account", "Service Account (Cloud 2-Way)"
    if shutil.which("gsheets"):
        return "gsheets_cli", "gsheets CLI (Local 2-Way)"
    return "public_csv", "Public CSV (Read-Only Fallback)"


def _has_service_account_config() -> bool:
    if (os.environ.get("GOOGLE_SERVICE_ACCOUNT_JSON") or "").strip():
        return True
    file_path = (os.environ.get("GOOGLE_SERVICE_ACCOUNT_FILE") or "").strip()
    return bool(file_path and Path(file_path).exists())


def _get_service_account_token() -> str:
    """Obtain an OAuth2 access token from GOOGLE_SERVICE_ACCOUNT_JSON or _FILE."""
    from google.auth.transport._http_client import Request
    from google.oauth2 import service_account

    scopes = ["https://www.googleapis.com/auth/spreadsheets"]
    raw_json = (os.environ.get("GOOGLE_SERVICE_ACCOUNT_JSON") or "").strip()
    if raw_json:
        info = json.loads(raw_json)
        creds = service_account.Credentials.from_service_account_info(info, scopes=scopes)
    else:
        file_path = (os.environ.get("GOOGLE_SERVICE_ACCOUNT_FILE") or "").strip()
        if not file_path:
            raise RuntimeError("Service account credentials not configured.")
        creds = service_account.Credentials.from_service_account_file(file_path, scopes=scopes)

    creds.refresh(Request())
    return creds.token


def _sheets_api_request(method: str, url: str, token: str, body: dict | None = None) -> dict:
    data = json.dumps(body).encode("utf-8") if body is not None else None
    headers = {"Authorization": f"Bearer {token}"}
    if data is not None:
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            return json.loads(resp.read().decode("utf-8") or "{}")
    except urllib.error.HTTPError as exc:
        err_text = exc.read().decode("utf-8", errors="replace")[:300]
        raise RuntimeError(f"Google Sheets API HTTP {exc.code}: {err_text}") from exc
    except urllib.error.URLError as exc:
        raise RuntimeError(f"Could not reach Google Sheets API: {exc}") from exc


def _sa_get_title(spreadsheet_id: str, token: str) -> str:
    url = f"https://sheets.googleapis.com/v4/spreadsheets/{spreadsheet_id}?fields=properties.title"
    data = _sheets_api_request("GET", url, token)
    return ((data.get("properties") or {}).get("title") or "").strip() or "Copy of Sonamonir Rannaghor"


def _sa_read_range(spreadsheet_id: str, range_a1: str, token: str) -> list[list]:
    encoded = urllib.parse.quote(range_a1, safe="")
    url = f"https://sheets.googleapis.com/v4/spreadsheets/{spreadsheet_id}/values/{encoded}"
    data = _sheets_api_request("GET", url, token)
    return data.get("values") or []


def _sa_execute_ops(spreadsheet_id: str, ops: list[dict], token: str) -> None:
    writes = [op for op in ops if op.get("op") == "write"]
    appends = [op for op in ops if op.get("op") == "append"]

    if writes:
        url = f"https://sheets.googleapis.com/v4/spreadsheets/{spreadsheet_id}/values:batchUpdate"
        _sheets_api_request(
            "POST",
            url,
            token,
            {
                "valueInputOption": "USER_ENTERED",
                "data": [{"range": w["range"], "values": w["data"]} for w in writes],
            },
        )

    for app_op in appends:
        encoded = urllib.parse.quote(app_op["range"], safe="")
        url = (
            f"https://sheets.googleapis.com/v4/spreadsheets/{spreadsheet_id}"
            f"/values/{encoded}:append?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS"
        )
        _sheets_api_request("POST", url, token, {"values": app_op["data"]})


def _execute_sheet_ops(spreadsheet_id: str, ops: list[dict]) -> None:
    if _has_service_account_config():
        token = _get_service_account_token()
        _sa_execute_ops(spreadsheet_id, ops, token)
        return

    if not shutil.which("gsheets"):
        raise RuntimeError(
            "2-way write requires either GOOGLE_SERVICE_ACCOUNT_JSON or local gsheets CLI."
        )

    tmp_path: Path | None = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w", suffix=".json", encoding="utf-8", delete=False
        ) as fh:
            json.dump(ops, fh, ensure_ascii=False)
            tmp_path = Path(fh.name)
        _run_gsheets(["mutate", "batch", spreadsheet_id, "-f", str(tmp_path)])
    finally:
        if tmp_path is not None:
            tmp_path.unlink(missing_ok=True)


def _read_sheet_range(spreadsheet_id: str, range_a1: str) -> list[list]:
    if _has_service_account_config():
        token = _get_service_account_token()
        return _sa_read_range(spreadsheet_id, range_a1, token)
    raw = _run_gsheets(["readonly", "read", spreadsheet_id, range_a1, "--json"])
    return json.loads(raw or "[]")


def _mark_sync_timestamp(db) -> None:
    synced_at = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M UTC")
    now_epoch = str(int(time.time()))
    for key, value in (("last_synced_at", synced_at), ("last_synced_epoch", now_epoch)):
        db.execute(
            """
            INSERT INTO sync_metadata (key, value) VALUES (?, ?)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value
            """,
            (key, value),
        )
    db.commit()


def fetch_and_sync_from_gsheets(
    db,
    spreadsheet_id: str = DEFAULT_SPREADSHEET_ID,
) -> dict:
    """Fetch live ranges via Service Account, gsheets CLI, or public CSV fallback and sync into SQLite."""
    title = "Copy of Sonamonir Rannaghor"
    if _has_service_account_config():
        token = _get_service_account_token()
        title = _sa_get_title(spreadsheet_id, token)
        khata_rows = _sa_read_range(spreadsheet_id, "Daily Meal Khata!A1:AN467", token)
        item_rows = _sa_read_range(spreadsheet_id, "Item Lists!A1:A100", token)
    elif shutil.which("gsheets"):
        info_raw = _run_gsheets(["readonly", "info", spreadsheet_id])
        for line in info_raw.splitlines():
            if line.startswith("Title:"):
                title = line.split("Title:", 1)[1].strip() or title
                break
        khata_raw = _run_gsheets(
            ["readonly", "read", spreadsheet_id, "Daily Meal Khata!A1:AN467", "--json"]
        )
        item_raw = _run_gsheets(
            ["readonly", "read", spreadsheet_id, "Item Lists!A1:A100", "--json"]
        )
        khata_rows = json.loads(khata_raw or "[]")
        item_rows = json.loads(item_raw or "[]")
    else:
        khata_rows = _fetch_public_sheet_csv(spreadsheet_id, "Daily Meal Khata")
        item_rows = _fetch_public_sheet_csv(spreadsheet_id, "Item Lists")

    result = sync_sheet_data_to_db(
        db,
        khata_rows,
        item_rows,
        spreadsheet_id=spreadsheet_id,
        sheet_title=title,
    )
    db.execute(
        """
        INSERT INTO sync_metadata (key, value) VALUES ('last_synced_epoch', ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
        """,
        (str(int(time.time())),),
    )
    db.commit()
    return result


def auto_sync_if_stale(
    db,
    spreadsheet_id: str = DEFAULT_SPREADSHEET_ID,
    ttl_seconds: int = 45,
) -> tuple[bool, str | None]:
    """Pull fresh sheet changes automatically when cache age exceeds ttl_seconds."""
    row = db.execute(
        "SELECT value FROM sync_metadata WHERE key = 'last_synced_epoch'"
    ).fetchone()
    now = int(time.time())
    if row is not None:
        try:
            if now - int(row["value"]) < ttl_seconds:
                return False, None
        except ValueError:
            pass

    db.execute(
        """
        INSERT INTO sync_metadata (key, value) VALUES ('last_synced_epoch', ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
        """,
        (str(now),),
    )
    db.commit()

    try:
        fetch_and_sync_from_gsheets(db, spreadsheet_id)
        return True, None
    except Exception as exc:
        log_sheet_sync(db, "pull", "error", "Auto-sync failed", str(exc))
        return False, str(exc)


def _col_letter(zero_based_idx: int) -> str:
    """Convert 0-based column index to A1 column letter (0 -> A, 26 -> AA)."""
    idx = zero_based_idx + 1
    letters: list[str] = []
    while idx > 0:
        idx, rem = divmod(idx - 1, 26)
        letters.append(chr(65 + rem))
    return "".join(reversed(letters))


def push_meal_entry_to_gsheet(
    db,
    spreadsheet_id: str,
    meal_date: str,
    customer_name: str,
    slot: str,
    amount: float,
    item_name: str,
) -> tuple[bool, str]:
    """Write a single meal entry (or clear) directly to Daily Meal Khata."""
    driver, _ = get_sync_driver_info()
    payload = {
        "meal_date": meal_date,
        "customer_name": customer_name,
        "slot": slot,
        "amount": amount,
        "item_name": item_name,
    }
    if driver == "public_csv":
        err = "No 2-way write credential (set GOOGLE_SERVICE_ACCOUNT_JSON or run locally with gsheets)."
        enqueue_sheet_retry(db, "meal_entry", payload, err)
        return False, err

    try:
        header_rows = _read_sheet_range(spreadsheet_id, "Daily Meal Khata!A1:AN3")
        date_rows = _read_sheet_range(spreadsheet_id, "Daily Meal Khata!A4:A467")
    except Exception as exc:
        enqueue_sheet_retry(db, "meal_entry", payload, str(exc))
        log_sheet_sync(db, "push", "error", f"Meal push failed ({customer_name} {meal_date})", str(exc))
        return False, str(exc)

    _, col_map = extract_customer_columns(header_rows)
    if customer_name not in col_map:
        return False, f"Customer '{customer_name}' was not found in Daily Meal Khata headers."

    cols = col_map[customer_name]
    amount_col = cols.get("amount_cols", {}).get(slot)
    item_col = cols.get("item_cols", {}).get(slot)
    if amount_col is None:
        return False, f"No '{slot}' amount column found for {customer_name}."

    target_row: int | None = None
    for idx, row in enumerate(date_rows, start=4):
        if row and parse_sheet_date(_cell(row, 0)) == meal_date:
            target_row = idx
            break

    is_clear = amount == 0 and not item_name
    amt_value = "" if is_clear else (int(amount) if amount == int(amount) else round(amount, 2))

    ops: list[dict] = []
    if target_row is not None:
        amt_range = f"'Daily Meal Khata'!{_col_letter(amount_col)}{target_row}"
        ops.append({"op": "write", "range": amt_range, "data": [[amt_value]]})
        if item_col is not None:
            item_range = f"'Daily Meal Khata'!{_col_letter(item_col)}{target_row}"
            ops.append({"op": "write", "range": item_range, "data": [[item_name]]})
    else:
        max_col = max([amount_col] + ([item_col] if item_col is not None else []))
        new_row = [""] * (max_col + 1)
        new_row[0] = format_display_date(meal_date)
        new_row[amount_col] = amt_value
        if item_col is not None:
            new_row[item_col] = item_name
        ops.append({"op": "append", "range": "'Daily Meal Khata'!A1", "data": [new_row]})

    try:
        _execute_sheet_ops(spreadsheet_id, ops)
    except Exception as exc:
        enqueue_sheet_retry(db, "meal_entry", payload, str(exc))
        log_sheet_sync(db, "push", "error", f"Meal write failed ({customer_name} {meal_date})", str(exc))
        return False, str(exc)

    _mark_sync_timestamp(db)
    log_sheet_sync(
        db,
        "push",
        "success",
        f"Updated {customer_name} ({slot}) on {format_display_date(meal_date)}: ₹{amount:.2f} {item_name}",
    )
    return True, "Google Sheet updated"


def push_menu_item_to_gsheet(
    db,
    spreadsheet_id: str,
    item_name: str,
) -> tuple[bool, str]:
    """Append a new dish to the Item Lists tab if not already present."""
    driver, _ = get_sync_driver_info()
    if driver == "public_csv":
        enqueue_sheet_retry(db, "menu_item", {"item_name": item_name}, "Read-only fallback active.")
        return False, "Read-only fallback active."

    try:
        rows = _read_sheet_range(spreadsheet_id, "Item Lists!A1:A100")
        existing = {_cell(r, 0) for r in rows if r}
        if item_name not in existing:
            _execute_sheet_ops(
                spreadsheet_id,
                [{"op": "append", "range": "'Item Lists'!A1", "data": [[item_name]]}],
            )
            _mark_sync_timestamp(db)
            log_sheet_sync(db, "push", "success", f"Added menu item '{item_name}' to Item Lists")
        return True, "Item Lists updated"
    except Exception as exc:
        enqueue_sheet_retry(db, "menu_item", {"item_name": item_name}, str(exc))
        log_sheet_sync(db, "push", "error", f"Menu item push failed ({item_name})", str(exc))
        return False, str(exc)


def process_retry_queue(db, spreadsheet_id: str) -> dict:
    """Retry pending Google Sheets updates from sheets_retry_queue."""
    if not _has_table(db, "sheets_retry_queue"):
        return {"processed": 0, "succeeded": 0, "failed": 0}
    pending = db.execute(
        "SELECT id, op_type, payload_json, attempts FROM sheets_retry_queue WHERE status = 'pending' ORDER BY id ASC LIMIT 25"
    ).fetchall()
    succeeded = 0
    failed = 0
    ts = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M UTC")
    for row in pending:
        payload = json.loads(row["payload_json"])
        if row["op_type"] == "meal_entry":
            ok, err = push_meal_entry_to_gsheet(
                db,
                spreadsheet_id,
                payload["meal_date"],
                payload["customer_name"],
                payload["slot"],
                float(payload["amount"]),
                payload.get("item_name", ""),
            )
        elif row["op_type"] == "menu_item":
            ok, err = push_menu_item_to_gsheet(db, spreadsheet_id, payload["item_name"])
        else:
            ok, err = False, f"Unknown op_type {row['op_type']}"

        if ok:
            db.execute(
                "UPDATE sheets_retry_queue SET status = 'done', updated_at = ? WHERE id = ?",
                (ts, row["id"]),
            )
            succeeded += 1
        else:
            new_attempts = int(row["attempts"]) + 1
            new_status = "failed" if new_attempts >= 10 else "pending"
            db.execute(
                "UPDATE sheets_retry_queue SET attempts = ?, last_error = ?, status = ?, updated_at = ? WHERE id = ?",
                (new_attempts, err[:300], new_status, ts, row["id"]),
            )
            failed += 1
    db.commit()
    return {"processed": len(pending), "succeeded": succeeded, "failed": failed}


def generate_reconciliation_report(db, spreadsheet_id: str) -> dict:
    """Compare SQLite meal_entries against live Google Sheet without overwriting data."""
    if _has_service_account_config():
        token = _get_service_account_token()
        khata_rows = _sa_read_range(spreadsheet_id, "Daily Meal Khata!A1:AN467", token)
    elif shutil.which("gsheets"):
        khata_rows = _read_sheet_range(spreadsheet_id, "Daily Meal Khata!A1:AN467")
    else:
        khata_rows = _fetch_public_sheet_csv(spreadsheet_id, "Daily Meal Khata")

    _, _, sheet_entries = parse_daily_khata(khata_rows)
    sheet_map = {
        (e["meal_date"], e["customer_name"], e["slot"]): (round(float(e["amount"]), 2), e["item_name"])
        for e in sheet_entries
    }

    db_rows = db.execute(
        "SELECT meal_date, customer_name, slot, amount, item_name FROM meal_entries WHERE COALESCE(is_cancelled, 0) = 0"
    ).fetchall()
    db_map = {
        (r["meal_date"], r["customer_name"], r["slot"]): (round(float(r["amount"] or 0), 2), r["item_name"] or "")
        for r in db_rows
    }

    only_in_db = []
    only_in_sheet = []
    mismatched = []

    for key, val in db_map.items():
        if key not in sheet_map:
            only_in_db.append({"date": format_display_date(key[0]), "customer": key[1], "slot": key[2], "db_amt": val[0], "db_item": val[1]})
        elif sheet_map[key] != val:
            mismatched.append({
                "date": format_display_date(key[0]),
                "customer": key[1],
                "slot": key[2],
                "db_amt": val[0],
                "db_item": val[1],
                "sheet_amt": sheet_map[key][0],
                "sheet_item": sheet_map[key][1],
            })

    for key, val in sheet_map.items():
        if key not in db_map:
            only_in_sheet.append({"date": format_display_date(key[0]), "customer": key[1], "slot": key[2], "sheet_amt": val[0], "sheet_item": val[1]})

    return {
        "db_count": len(db_map),
        "sheet_count": len(sheet_map),
        "only_in_db": only_in_db,
        "only_in_sheet": only_in_sheet,
        "mismatched": mismatched,
    }
