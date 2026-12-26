import json
import logging
import os
import re
import time
import urllib.error
import urllib.request
from datetime import timedelta

from sheets_sync import format_display_date, format_month_label
from sonamonir.services.billing import calculate_customer_balances, get_all_customer_names
from sonamonir.services.expenses import (
    calculate_expense_and_profit_metrics,
    calculate_partnership_settlement,
)
from sonamonir.utils import D, fmt_inr, to_float, today_ist

logger = logging.getLogger(__name__)

DEFAULT_ITEM_PRICE_HINTS = {
    "সবজি ভাত": "₹40–₹45",
    "ডিম ভাত": "₹45–₹60",
    "মাংস ভাত": "₹70–₹100",
    "মাছ ভাত": "₹80",
    "রুটি মাংস": "₹65+",
    "রুটি আলুরদম": "₹37–₹61",
}

DEFAULT_ITEM_AVG_PRICE = {
    "সবজি ভাত": 45,
    "ডিম ভাত": 55,
    "মাংস ভাত": 80,
    "মাছ ভাত": 80,
    "রুটি মাংস": 65,
    "রুটি আলুরদম": 49,
}

DISH_ALIASES = {
    "dim vat": "ডিম ভাত",
    "dim bhat": "ডিম ভাত",
    "egg rice": "ডিম ভাত",
    "sobji vat": "সবজি ভাত",
    "sabji vat": "সবজি ভাত",
    "veg rice": "সবজি ভাত",
    "mangsho vat": "মাংস ভাত",
    "mangso vat": "মাংস ভাত",
    "chicken rice": "মাংস ভাত",
    "mutton rice": "মাংস ভাত",
    "mach vat": "মাছ ভাত",
    "maach vat": "মাছ ভাত",
    "fish rice": "মাছ ভাত",
    "ruti mangso": "রুটি মাংস",
    "roti mangso": "রুটি মাংস",
    "ruti alur dom": "রুটি আলুরদম",
    "ruti alurdom": "রুটি আলুরদম",
}


def get_gemini_api_key(db=None) -> str:
    """Resolve GEMINI_API_KEY from environment first, then SQLite settings."""
    env_key = (os.environ.get("GEMINI_API_KEY") or "").strip()
    if env_key:
        return env_key
    if db is not None:
        row = db.execute(
            "SELECT value FROM sync_metadata WHERE key = 'gemini_api_key'"
        ).fetchone()
        if row and (row["value"] or "").strip():
            return row["value"].strip()
    return ""


def is_gemini_configured(db=None) -> bool:
    return bool(get_gemini_api_key(db))


def _load_menu_with_prices(db, menu_items: list[str]) -> list[dict]:
    rows = db.execute(
        "SELECT name, price, category, is_available FROM menu_items ORDER BY id"
    ).fetchall()
    row_map = {r["name"]: dict(r) for r in rows}
    out = []
    for item in menu_items:
        meta = row_map.get(item, {})
        price = to_float(meta.get("price", DEFAULT_ITEM_AVG_PRICE.get(item, 55)))
        out.append(
            {
                "name": item,
                "category": meta.get("category", "Lunch / Noon"),
                "price": price,
                "price_hint": DEFAULT_ITEM_PRICE_HINTS.get(item, f"₹{price:.0f}"),
                "approx_price": price,
                "is_available": int(meta.get("is_available", 1)),
            }
        )
    return out


def build_public_context(menu_items: list[str]) -> dict:
    """Context for non-logged-in visitors (menu only, zero personal data)."""
    return {
        "authenticated": False,
        "restaurant": "Sonamonir Rannaghor",
        "slots": ["morning", "noon", "night"],
        "menu_items": [
            {
                "name": item,
                "price_hint": DEFAULT_ITEM_PRICE_HINTS.get(item, "Custom rate"),
                "approx_price": DEFAULT_ITEM_AVG_PRICE.get(item, 55),
            }
            for item in menu_items
        ],
    }


def build_customer_context(db, customer_row, menu_items: list[str]) -> dict:
    """Collect verified, privacy-scoped financial and meal context for the logged-in customer."""
    full_name = customer_row["full_name"]
    username = customer_row["username"]

    today = today_ist()
    yesterday_iso = (today - timedelta(days=1)).isoformat()
    current_ym = today.strftime("%Y-%m")
    prev_ym = (today.replace(day=1) - timedelta(days=1)).strftime("%Y-%m")

    monthly_rows = db.execute(
        """
        SELECT
            substr(meal_date, 1, 7) AS ym,
            SUM(CASE WHEN slot = 'morning' THEN amount ELSE 0 END) AS morning_total,
            SUM(CASE WHEN slot = 'noon' THEN amount ELSE 0 END) AS noon_total,
            SUM(CASE WHEN slot = 'night' THEN amount ELSE 0 END) AS night_total,
            SUM(amount) AS total,
            COUNT(DISTINCT meal_date) AS active_days
        FROM meal_entries
        WHERE customer_name = ? AND COALESCE(is_cancelled, 0) = 0
        GROUP BY ym
        ORDER BY ym DESC
        """,
        (full_name,),
    ).fetchall()

    monthly = [
        {
            "ym": r["ym"],
            "label": format_month_label(r["ym"]),
            "morning": to_float(r["morning_total"]),
            "noon": to_float(r["noon_total"]),
            "night": to_float(r["night_total"]),
            "total": to_float(r["total"]),
            "active_days": int(r["active_days"] or 0),
        }
        for r in monthly_rows
    ]

    balances = calculate_customer_balances(db, [full_name])
    bal = balances["by_name"].get(full_name, {})

    yesterday_rows = db.execute(
        """
        SELECT slot, item_name, amount
        FROM meal_entries
        WHERE customer_name = ? AND meal_date = ? AND COALESCE(is_cancelled, 0) = 0
        """,
        (full_name, yesterday_iso),
    ).fetchall()
    yesterday_meals = [
        {"slot": r["slot"], "item_name": r["item_name"] or "Meal", "amount": to_float(r["amount"])}
        for r in yesterday_rows
    ]

    fav_rows = db.execute(
        """
        SELECT item_name, COUNT(*) AS times_ordered, ROUND(AVG(amount), 2) AS avg_price
        FROM meal_entries
        WHERE customer_name = ? AND COALESCE(is_cancelled, 0) = 0 AND item_name != ''
        GROUP BY item_name
        ORDER BY times_ordered DESC
        LIMIT 5
        """,
        (full_name,),
    ).fetchall()
    favorite_dishes = [
        {
            "item_name": r["item_name"],
            "count": int(r["times_ordered"]),
            "avg_price": to_float(r["avg_price"]),
        }
        for r in fav_rows
    ]

    recent_rows = db.execute(
        """
        SELECT meal_date, slot, amount, item_name
        FROM meal_entries
        WHERE customer_name = ? AND COALESCE(is_cancelled, 0) = 0
        ORDER BY meal_date DESC, id DESC
        LIMIT 12
        """,
        (full_name,),
    ).fetchall()
    recent_meals = [
        {
            "date": format_display_date(r["meal_date"]),
            "slot": r["slot"],
            "amount": to_float(r["amount"]),
            "item_name": r["item_name"] or "",
        }
        for r in recent_rows
    ]

    order_rows = db.execute(
        """
        SELECT id, order_date, slot, item_name, quantity, status
        FROM meal_orders
        WHERE customer_username = ?
        ORDER BY id DESC
        LIMIT 8
        """,
        (username,),
    ).fetchall()
    orders = [
        {
            "id": r["id"],
            "date": format_display_date(r["order_date"]),
            "slot": r["slot"],
            "item_name": r["item_name"],
            "quantity": int(r["quantity"]),
            "status": r["status"],
        }
        for r in order_rows
    ]

    cur_month_spend = next((m["total"] for m in monthly if m["ym"] == current_ym), 0.0)
    prev_month_spend = next((m["total"] for m in monthly if m["ym"] == prev_ym), 0.0)

    return {
        "authenticated": True,
        "full_name": full_name,
        "today": today.isoformat(),
        "current_month": format_month_label(current_ym),
        "previous_month": format_month_label(prev_ym),
        "current_month_bill": cur_month_spend,
        "previous_month_bill": prev_month_spend,
        "all_time_total": bal.get("meal_charges", to_float(sum(D(m["total"]) for m in monthly))),
        "total_paid": bal.get("verified_paid", 0.0),
        "balance_due": bal.get("due", 0.0),
        "advance_credit": bal.get("advance", 0.0),
        "monthly": monthly,
        "yesterday_date": format_display_date(yesterday_iso),
        "yesterday_meals": yesterday_meals,
        "favorite_dishes": favorite_dishes,
        "recent_meals": recent_meals,
        "orders": orders,
        "menu_items": _load_menu_with_prices(db, menu_items),
    }


def build_manager_context(db, customers: list[str], menu_items: list[str]) -> dict:
    """Build grounded kitchen, expense, balance, and partnership analytics for Manager AI."""
    today = today_ist()
    today_iso = today.isoformat()
    cur_ym = today.strftime("%Y-%m")
    prev_ym = (today.replace(day=1) - timedelta(days=1)).strftime("%Y-%m")
    cur_start = today.replace(day=1).isoformat()
    prev_end = (today.replace(day=1) - timedelta(days=1)).isoformat()
    prev_start = (today.replace(day=1) - timedelta(days=1)).replace(day=1).isoformat()

    today_row = db.execute(
        "SELECT COALESCE(SUM(amount), 0) AS rev, COUNT(*) AS cnt FROM meal_entries WHERE meal_date = ? AND COALESCE(is_cancelled, 0) = 0",
        (today_iso,),
    ).fetchone()

    cur_metrics = calculate_expense_and_profit_metrics(db, start_date=cur_start, end_date=today_iso)
    prev_metrics = calculate_expense_and_profit_metrics(db, start_date=prev_start, end_date=prev_end)
    all_metrics = calculate_expense_and_profit_metrics(db)
    balances = calculate_customer_balances(db, get_all_customer_names(db, customers))
    settlement = calculate_partnership_settlement(db, start_date=cur_start, end_date=today_iso)
    all_settlement = calculate_partnership_settlement(db)

    monthly_rows = db.execute(
        """
        SELECT substr(meal_date, 1, 7) AS ym, SUM(amount) AS total, COUNT(DISTINCT meal_date) AS active_days, COUNT(*) AS meal_count
        FROM meal_entries
        WHERE COALESCE(is_cancelled, 0) = 0
        GROUP BY ym
        ORDER BY ym DESC
        """
    ).fetchall()
    monthly = [
        {
            "ym": r["ym"],
            "label": format_month_label(r["ym"]),
            "total": to_float(r["total"]),
            "active_days": int(r["active_days"] or 0),
            "meal_count": int(r["meal_count"] or 0),
        }
        for r in monthly_rows
    ]

    top_dishes_rows = db.execute(
        """
        SELECT item_name, COUNT(*) AS cnt, SUM(amount) AS revenue
        FROM meal_entries
        WHERE COALESCE(is_cancelled, 0) = 0 AND item_name != ''
        GROUP BY item_name
        ORDER BY cnt DESC
        LIMIT 6
        """
    ).fetchall()
    top_dishes = [
        {"item_name": r["item_name"], "count": int(r["cnt"]), "revenue": to_float(r["revenue"])}
        for r in top_dishes_rows
    ]

    pending_count = db.execute(
        "SELECT COUNT(*) AS cnt FROM meal_orders WHERE status = 'pending'"
    ).fetchone()["cnt"]

    return {
        "today": format_display_date(today_iso),
        "today_revenue": to_float(today_row["rev"]),
        "today_meals": int(today_row["cnt"] or 0),
        "current_month_label": format_month_label(cur_ym),
        "current_month": cur_metrics,
        "previous_month_label": format_month_label(prev_ym),
        "previous_month": prev_metrics,
        "grand_total_billed": all_metrics["gross_revenue"],
        "total_collected": balances["total_verified_paid"],
        "total_due": balances["total_due"],
        "total_advance": balances["total_advance"],
        "all_time_expenses": all_metrics["total_expenses"],
        "all_time_net_profit": all_metrics["net_profit"],
        "pending_orders": int(pending_count),
        "customers_with_dues": [
            {"name": c["name"], "due": c["due"], "advance": c["advance"], "billed": c["meal_charges"], "paid": c["verified_paid"]}
            for c in balances["customers"]
        ],
        "partnership_current_month": {
            "partner1": settlement["partner1"],
            "partner2": settlement["partner2"],
        },
        "partnership_all_time": {
            "partner1": all_settlement["partner1"],
            "partner2": all_settlement["partner2"],
        },
        "monthly": monthly,
        "top_dishes": top_dishes,
        "menu_items": menu_items,
    }


def _match_dish_name(text: str, menu_items: list[str]) -> str | None:
    lower = text.lower()
    for item in menu_items:
        if item.lower() in lower:
            return item
    for alias, canonical in DISH_ALIASES.items():
        if alias in lower:
            return canonical
    return None


def _try_parse_chat_order(message: str, menu_items: list[str]) -> dict | None:
    """Detect direct imperative order intent like 'order ডিম ভাত night' (not questions)."""
    stripped = message.strip()
    lower = stripped.lower()
    if "?" in stripped or any(
        q in lower
        for q in (
            "how to",
            "how do",
            "can i",
            "kivabe",
            "price",
            "dam",
            "menu",
            "how many",
            "suggest",
            "recommend",
            "under",
            "yesterday",
            "gotokal",
        )
    ):
        return None
    if not any(kw in lower for kw in ("order ", "book ", "lagbe", "chai ")):
        return None

    slot = "noon"
    if any(w in lower for w in ("morning", "sokal", "breakfast")):
        slot = "morning"
    elif any(w in lower for w in ("night", "rat", "tonight", "dinner")):
        slot = "night"
    elif any(w in lower for w in ("noon", "dupur", "lunch")):
        slot = "noon"

    matched_item = _match_dish_name(stripped, menu_items)
    if not matched_item:
        return None

    qty_match = re.search(r"\b([1-9])\s*(?:x|plate|plates|ta)?\b", lower)
    quantity = int(qty_match.group(1)) if qty_match else 1
    return {
        "order_date": today_ist().isoformat(),
        "slot": slot,
        "item_name": matched_item,
        "quantity": quantity,
    }


def parse_manager_log_command(
    message: str, customers: list[str], menu_items: list[str]
) -> dict | None:
    """Parse direct manager log commands like 'log Demoalpha night 55 ডিম ভাত'."""
    lower = message.lower().strip()
    if not any(lower.startswith(prefix) for prefix in ("log ", "add ", "record ", "save ")):
        return None

    matched_customer = None
    for cname in customers:
        first = cname.split()[0].lower()
        if cname.lower() in lower or re.search(rf"\b{re.escape(first)}\b", lower):
            matched_customer = cname
            break
    if not matched_customer:
        return None

    slot = "noon"
    if re.search(r"\b(morning|sokal|breakfast)\b", lower):
        slot = "morning"
    elif re.search(r"\b(night|rat|tonight|dinner)\b", lower):
        slot = "night"

    amt_match = re.search(r"(?:₹|rs\.?|inr)?\s*(\d+(?:\.\d{1,2})?)", lower)
    if not amt_match:
        return None
    amount = to_float(amt_match.group(1))

    item_name = _match_dish_name(message, menu_items) or ""
    return {
        "meal_date": today_ist().isoformat(),
        "customer_name": matched_customer,
        "slot": slot,
        "amount": amount,
        "item_name": item_name,
    }


def _build_gemini_contents(message: str, history: list[dict] | None) -> list[dict]:
    contents: list[dict] = []
    for turn in (history or [])[-8:]:
        role = "model" if turn.get("role") in ("model", "bot", "assistant") else "user"
        text = str(turn.get("text") or "").strip()
        if text:
            contents.append({"role": role, "parts": [{"text": text[:500]}]})
    contents.append({"role": "user", "parts": [{"text": message}]})
    return contents


def _request_gemini_model(
    model_name: str,
    api_key: str,
    system_text: str,
    contents: list[dict],
    disable_thinking: bool,
    max_tokens: int = 1024,
) -> tuple[str | None, str | None]:
    gen_config: dict = {"temperature": 0.35, "maxOutputTokens": max_tokens}
    if disable_thinking:
        gen_config["thinkingConfig"] = {"thinkingBudget": 0}

    payload = {
        "system_instruction": {"parts": [{"text": system_text}]},
        "contents": contents,
        "generationConfig": gen_config,
    }
    url = (
        "https://generativelanguage.googleapis.com/v1beta/models/"
        f"{model_name}:generateContent?key={api_key}"
    )
    req = urllib.request.Request(
        url,
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            data = json.loads(resp.read().decode("utf-8"))
        candidates = data.get("candidates") or []
        parts = (((candidates[0] if candidates else {}).get("content") or {}).get("parts")) or []
        text = "".join(p.get("text", "") for p in parts if not p.get("thought")).strip()
        if not text:
            return None, "Empty response from Gemini"
        return text, None
    except urllib.error.HTTPError as exc:
        err_body = ""
        try:
            err_body = exc.read().decode("utf-8", errors="replace")[:300]
        except Exception:
            pass
        return None, f"HTTP {exc.code}: {err_body}"
    except (urllib.error.URLError, TimeoutError, KeyError, IndexError, json.JSONDecodeError) as exc:
        return None, str(exc)


def test_gemini_connection(api_key: str) -> tuple[bool, str]:
    """Verify live Gemini API connectivity and measure response latency."""
    if not api_key:
        return False, "No Gemini API key is configured."
    start = time.monotonic()
    text, err = _request_gemini_model(
        "gemini-2.5-flash",
        api_key,
        "Reply only with OK.",
        [{"role": "user", "parts": [{"text": "Ping"}]}],
        disable_thinking=True,
        max_tokens=16,
    )
    elapsed_ms = int((time.monotonic() - start) * 1000)
    if text:
        return True, f"Connected to gemini-2.5-flash ({elapsed_ms} ms)"
    return False, err or "Gemini connection failed"


def _call_gemini(
    message: str,
    context: dict,
    api_key: str | None = None,
    history: list[dict] | None = None,
    persona: str = "customer",
) -> str | None:
    resolved_key = (api_key or os.environ.get("GEMINI_API_KEY") or "").strip()
    if not resolved_key:
        return None

    if persona == "manager":
        role_note = (
            "You are the Kitchen Operations AI Copilot for the manager of Sonamonir Rannaghor. "
            "Use ONLY backend-computed figures in the JSON context; NEVER invent or recalculate financial numbers. "
            "Format all amounts in INR (₹). Always ask for confirmation before modifying financial records."
        )
    elif context.get("authenticated"):
        role_note = (
            "Only state numbers, dates, meals, payments, dues, and orders present in the JSON context below. "
            "Never invent figures. Format all currency amounts in INR (₹). If the customer wants to order, "
            "guide them to Order Food or tell them they can type e.g. 'order ডিম ভাত night'."
        )
    else:
        role_note = (
            "The visitor is not logged in yet. Help them browse the menu items and tell them to click "
            "'Customer Login' on the page to view their personal monthly khata and place orders."
        )

    system_text = (
        "You are Sonamonir Rannaghor's Personal Meal & Kitchen Assistant. "
        "Support English, Bengali (বাংলা), and Romanized Bengali (Banglish), matching the user's language style concisely. "
        f"{role_note}\n\n"
        f"Context:\n{json.dumps(context, ensure_ascii=False)}"
    )
    contents = _build_gemini_contents(message, history)

    for model_name, disable_thinking in (("gemini-2.5-flash", True), ("gemini-2.0-flash", False)):
        text, err = _request_gemini_model(
            model_name, resolved_key, system_text, contents, disable_thinking
        )
        if text:
            return text
        logger.warning("Gemini model %s failed: %s", model_name, err)
    return None


def _local_public_reply(message: str, context: dict) -> str:
    lower = message.lower().strip()
    menu_lines = "\n".join(
        f"• {m['name']} ({m['price_hint']})" for m in context["menu_items"]
    )

    if any(
        k in lower
        for k in ("menu", "item", "khabar", "price", "dam", "rate", "dish", "eat", "lunch", "dinner", "suggest", "খাবার", "মেনু")
    ):
        return (
            "Sonamonir Rannaghor Menu:\n"
            + (menu_lines or "• Menu items syncing soon")
            + "\n\nClick 'Customer Login' to view your monthly bill and place an order!"
        )

    if re.search(r"\b(how|order|kivabe|login|sign in|account|register)\b", lower):
        return (
            "To view your monthly khata and order meals:\n"
            "1. Click 'Customer Login' on this page (use Password, Gmail OTP, or Register).\n"
            "2. Pick any dish in 'Select & Order Food', choose Breakfast/Lunch/Dinner, and click 'Place Order'."
        )

    if any(k in lower for k in ("bill", "hisab", "khata", "total", "due", "koto", "বিল", "হিসাব")):
        return (
            "Your personal monthly bill and Daily Meal Khata are private. "
            "Please click 'Customer Login' and sign in to check your exact monthly total."
        )

    if re.search(r"\b(hi|hello|hey|hlo|kemon|namaskar|salam)\b", lower):
        return (
            "Hello! Welcome to Sonamonir Rannaghor (সোনামণির রান্নাঘর). "
            "Ask me about our menu & prices, how to order food, or sign in via 'Customer Login'."
        )

    return (
        "Welcome to Sonamonir Rannaghor! Ask me:\n"
        "• 'Show menu & prices' for today's tiffin items\n"
        "• 'How do I order food?' for login & ordering steps\n"
        "• Sign in via 'Customer Login' to check your bill, dues, and yesterday's meals."
    )


def _local_assistant_reply(message: str, context: dict) -> str:
    lower = message.lower().strip()
    name = context["full_name"]
    monthly = context["monthly"]

    # Yesterday's meal query
    if any(k in lower for k in ("yesterday", "gotokal", "কালকে", "গতকাল")):
        y_meals = context.get("yesterday_meals") or []
        if not y_meals:
            return f"{name}, no meals were recorded for yesterday ({context['yesterday_date']})."
        lines = [f"• {m['slot'].capitalize()}: {m['item_name']} — {fmt_inr(m['amount'])}" for m in y_meals]
        return f"Your meals on {context['yesterday_date']}:\n" + "\n".join(lines)

    # Previous month's bill
    if any(k in lower for k in ("previous month", "last month", "ager mas", "আগের মাস")):
        prev_label = context["previous_month"]
        match = next((m for m in monthly if m["label"] == prev_label), None)
        if match:
            return (
                f"{name}, your {match['label']} bill was {fmt_inr(match['total'])} "
                f"across {match['active_days']} days "
                f"(Morning {fmt_inr(match['morning'], False)}, Noon {fmt_inr(match['noon'], False)}, Night {fmt_inr(match['night'], False)})."
            )
        return f"No meals recorded for {prev_label}."

    # Budget / meal recommendation
    if any(k in lower for k in ("suggest", "recommend", "under", "what should i eat", "ki khabo", "কী খাব")):
        budget_match = re.search(r"(\d+)", lower)
        budget = int(budget_match.group(1)) if budget_match else None
        candidates = context["menu_items"]
        if budget is not None:
            affordable = [m for m in candidates if m["approx_price"] <= budget]
            if affordable:
                lines = "\n".join(f"• {m['name']} ({m['price_hint']})" for m in affordable)
                return f"Meals around or under ₹{budget}:\n{lines}\n\nSay e.g. 'order {affordable[0]['name']} night' to book!"
            return "Closest affordable options are সবজি ভাত (₹40–₹45) or রুটি আলুরদম (₹37–₹61)."
        favs = context.get("favorite_dishes") or []
        if favs:
            top = favs[0]
            return (
                f"Based on your history, your top dish is {top['item_name']} "
                f"(ordered {top['count']} times, avg {fmt_inr(top['avg_price'], False)}). "
                "Want to order it? Type e.g. 'order ডিম ভাত night'."
            )

    matched_dish = _match_dish_name(message, [m["name"] for m in context["menu_items"]])
    if matched_dish and any(k in lower for k in ("how many", "count", "koybar", "times")):
        fav = next((f for f in context.get("favorite_dishes", []) if f["item_name"] == matched_dish), None)
        if fav:
            return f"You have had {matched_dish} {fav['count']} times (avg {fmt_inr(fav['avg_price'])})."
        return f"No recorded meals found for {matched_dish} in your history yet."

    if "compare" in lower and len(monthly) >= 2:
        cur, prev = monthly[0], monthly[1]
        diff = D(cur["total"]) - D(prev["total"])
        direction = f"+{fmt_inr(diff)} higher" if diff >= 0 else f"{fmt_inr(abs(diff))} lower"
        return (
            f"{cur['label']} ({fmt_inr(cur['total'])} across {cur['active_days']} days) vs "
            f"{prev['label']} ({fmt_inr(prev['total'])} across {prev['active_days']} days): {direction}."
        )

    month_aliases = {"oct": "2026-10", "nov": "2026-11", "dec": "2026-12"}
    for short_m, ym in month_aliases.items():
        if short_m in lower:
            match = next((m for m in monthly if m["ym"] == ym), None)
            if match:
                return (
                    f"{name}, your {match['label']} total is {fmt_inr(match['total'])} "
                    f"across {match['active_days']} days "
                    f"(Morning {fmt_inr(match['morning'], False)}, Noon {fmt_inr(match['noon'], False)}, Night {fmt_inr(match['night'], False)})."
                )
            return f"No meals recorded for {format_month_label(ym)} yet."

    if any(k in lower for k in ("menu", "item", "khabar", "price", "dam", "rate", "dish", "মেনু")):
        lines = [f"• {m['name']} ({m['price_hint']})" for m in context["menu_items"]]
        if not lines:
            return "No menu items are synced yet."
        return "Available items in Sonamonir Rannaghor:\n" + "\n".join(lines)

    if any(k in lower for k in ("this month", "current month", "ei mas", "এই মাস")):
        return (
            f"{name}, your {context['current_month']} meal bill so far is {fmt_inr(context['current_month_bill'])}. "
            f"Overall due: {fmt_inr(context['balance_due'])}."
        )

    if any(k in lower for k in ("bill", "total", "koto", "hisab", "khata", "due", "paid", "credit", "month", "spend", "বিল", "বাকি")):
        if not monthly:
            return f"{name}, you have ₹0.00 billed so far."
        summary = ", ".join(f"{m['label']}: {fmt_inr(m['total'])}" for m in monthly)
        return (
            f"{name}, total meal charges: {fmt_inr(context['all_time_total'])}, "
            f"verified paid: {fmt_inr(context['total_paid'])}, "
            f"outstanding due: {fmt_inr(context['balance_due'])}, "
            f"advance credit: {fmt_inr(context['advance_credit'])}.\n"
            f"Monthly breakdown: {summary}."
        )

    if any(k in lower for k in ("recent", "last", "history", "kheyechi", "meal")):
        recent = context["recent_meals"][:5]
        if not recent:
            return "You don't have any recorded meals yet."
        lines = [
            f"• {m['date']} ({m['slot'].capitalize()}): {m['item_name'] or 'Meal'} — {fmt_inr(m['amount'])}"
            for m in recent
        ]
        return "Your latest meals:\n" + "\n".join(lines)

    if any(k in lower for k in ("order", "status", "pending", "how")):
        orders = context["orders"][:5]
        order_text = (
            "\n".join(
                f"• #{o['id']} {o['date']} ({o['slot'].capitalize()}): {o['item_name']} ×{o['quantity']} [{o['status']}]"
                for o in orders
            )
            if orders
            else "No placed orders yet."
        )
        return f"Your recent orders:\n{order_text}"

    return (
        f"Hi {name}! Meal charges: {fmt_inr(context['all_time_total'])} · "
        f"Paid: {fmt_inr(context['total_paid'])} · Due: {fmt_inr(context['balance_due'])}.\n"
        "Ask about your current/previous month bill, yesterday's meal, budget suggestions, or type 'order ডিম ভাত night'."
    )


def _local_manager_reply(message: str, context: dict) -> str:
    lower = message.lower().strip()
    cur = context["current_month"]
    prev = context["previous_month"]
    p1 = context["partnership_all_time"]["partner1"]
    p2 = context["partnership_all_time"]["partner2"]

    if "today" in lower and any(k in lower for k in ("revenue", "sale", "meal", "income", "ajke")):
        return (
            f"Today ({context['today']}): {fmt_inr(context['today_revenue'])} revenue across "
            f"{context['today_meals']} meals. Pending orders: {context['pending_orders']}."
        )

    if any(k in lower for k in ("partner", "settlement", "angshuman", "split")):
        return (
            f"Partnership Settlement (All-Time Gross {fmt_inr(context['grand_total_billed'])}):\n"
            f"• {p1['name']} ({p1['share_pct']}%): Share {fmt_inr(p1['gross_share'])}, Assigned Expenses {fmt_inr(p1['assigned_expenses'])}, Net Income {fmt_inr(p1['net_income'])}, Unpaid Settlement {fmt_inr(p1['unpaid_settlement'])}\n"
            f"• {p2['name']} ({p2['share_pct']}%): Share {fmt_inr(p2['gross_share'])}, Assigned Expenses {fmt_inr(p2['assigned_expenses'])}, Net Income {fmt_inr(p2['net_income'])}, Unpaid Settlement {fmt_inr(p2['unpaid_settlement'])}"
        )

    if any(k in lower for k in ("reduce", "save", "cost", "tip")):
        cats = cur["category_totals"] or context["current_month"]["all_category_totals"]
        top_cat = max(cats.items(), key=lambda kv: kv[1], default=("None", 0))
        return (
            f"Expense Optimization Summary:\n"
            f"• Cost per meal (all-time): {fmt_inr(D(context['all_time_expenses']) / max(1, sum(m['meal_count'] for m in context['monthly'])))} · Profit margin: {cur['margin_pct']}%\n"
            f"• Top expense category in {context['current_month_label']}: {top_cat[0]} ({fmt_inr(top_cat[1])}).\n"
            "• Actionable steps: batch-buy Vegetables & Grocery weekly, track Cooking gas refill intervals, and confirm meal orders before cutoff time to avoid waste."
        )

    if any(k in lower for k in ("expense", "profit", "margin", "loss", "compare")):
        return (
            f"{context['current_month_label']}: Billed {fmt_inr(cur['gross_revenue'])}, Expenses {fmt_inr(cur['total_expenses'])}, Net Profit {fmt_inr(cur['net_profit'])} ({cur['margin_pct']}% margin).\n"
            f"{context['previous_month_label']}: Billed {fmt_inr(prev['gross_revenue'])}, Expenses {fmt_inr(prev['total_expenses'])}, Net Profit {fmt_inr(prev['net_profit'])}.\n"
            f"All-Time Profit: {fmt_inr(context['all_time_net_profit'])} (Collected {fmt_inr(context['total_collected'])})."
        )

    if any(k in lower for k in ("due", "balance", "payment", "unpaid", "owes", "who")):
        lines = [
            f"• {c['name']}: Due {fmt_inr(c['due'])}, Advance {fmt_inr(c['advance'])} (Billed {fmt_inr(c['billed'])}, Paid {fmt_inr(c['paid'])})"
            for c in context["customers_with_dues"]
        ]
        return (
            f"Total Outstanding Due: {fmt_inr(context['total_due'])} · Total Advance: {fmt_inr(context['total_advance'])}\n"
            + "\n".join(lines)
        )

    if any(k in lower for k in ("dish", "popular", "top", "menu")):
        lines = [f"• {d['item_name']}: {d['count']} meals ({fmt_inr(d['revenue'])})" for d in context["top_dishes"]]
        return "Most Popular Dishes:\n" + ("\n".join(lines) if lines else "No dish data yet.")

    if any(k in lower for k in ("insight", "summary", "overview", "report", "analyze", "highest")):
        top_cust = max(context["customers_with_dues"], key=lambda c: c["billed"], default=None)
        top_dish = context["top_dishes"][0] if context["top_dishes"] else None
        latest_m = context["monthly"][0] if context["monthly"] else None
        parts = [
            f"Kitchen Revenue: ₹{context['grand_total_billed']:.2f} billed · ₹{context['total_collected']:.2f} collected · Due ₹{context['total_due']:.2f} · Advance ₹{context['total_advance']:.2f} · {context['pending_orders']} pending orders."
        ]
        if latest_m:
            parts.append(f"Latest month ({latest_m['label']}): {fmt_inr(latest_m['total'])} across {latest_m['active_days']} active days.")
        if top_cust:
            parts.append(f"Top member: {top_cust['name']} ({fmt_inr(top_cust['billed'])} billed, {fmt_inr(top_cust['due'])} due).")
        if top_dish:
            parts.append(f"Most popular dish: {top_dish['item_name']} ({top_dish['count']} orders, {fmt_inr(top_dish['revenue'])}).")
        return "\n".join(parts)

    return (
        f"Kitchen Copilot ready! Billed: {fmt_inr(context['grand_total_billed'])}, Due: {fmt_inr(context['total_due'])}, Pending orders: {context['pending_orders']}.\n"
        "Ask about today's revenue, monthly profit, customer dues, partner settlements, or log a meal: 'log Demoalpha night 55 ডিম ভাত'."
    )


def handle_public_assistant_message(
    message: str,
    menu_items: list[str],
    api_key: str | None = None,
    history: list[dict] | None = None,
) -> dict:
    context = build_public_context(menu_items)
    gemini_reply = _call_gemini(message, context, api_key=api_key, history=history)
    if gemini_reply:
        return {"reply": gemini_reply, "mode": "gemini", "order_created": False}
    return {"reply": _local_public_reply(message, context), "mode": "local", "order_created": False}


def handle_assistant_message(
    db,
    customer_row,
    message: str,
    menu_items: list[str],
    history: list[dict] | None = None,
) -> dict:
    context = build_customer_context(db, customer_row, menu_items)
    parsed_order = _try_parse_chat_order(message, menu_items)

    if parsed_order is not None:
        menu_lookup = {m["name"]: m["price"] for m in context["menu_items"]}
        unit_price = menu_lookup.get(parsed_order["item_name"], 50.0)
        total_amt = to_float(D(unit_price) * parsed_order["quantity"])
        cur = db.execute(
            """
            INSERT INTO meal_orders
            (customer_username, customer_name, order_date, slot, item_name, quantity, unit_price, total_amount, notes, status)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'Ordered via AI Assistant', 'pending')
            """,
            (
                customer_row["username"],
                customer_row["full_name"],
                parsed_order["order_date"],
                parsed_order["slot"],
                parsed_order["item_name"],
                parsed_order["quantity"],
                unit_price,
                total_amt,
            ),
        )
        db.commit()
        order_id = cur.lastrowid
        return {
            "reply": (
                f"Order #{order_id} placed! {parsed_order['item_name']} ×{parsed_order['quantity']} "
                f"for {format_display_date(parsed_order['order_date'])} ({parsed_order['slot'].capitalize()}) "
                "is now Pending manager confirmation."
            ),
            "mode": "action",
            "order_created": True,
        }

    api_key = get_gemini_api_key(db)
    gemini_reply = _call_gemini(message, context, api_key=api_key, history=history)
    if gemini_reply:
        return {"reply": gemini_reply, "mode": "gemini", "order_created": False}

    return {"reply": _local_assistant_reply(message, context), "mode": "local", "order_created": False}


def handle_manager_assistant_message(
    db,
    message: str,
    customers: list[str],
    menu_items: list[str],
    history: list[dict] | None = None,
    on_meal_logged=None,
) -> dict:
    parsed_log = parse_manager_log_command(message, customers, menu_items)
    if parsed_log is not None:
        db.execute(
            """
            INSERT INTO meal_entries (meal_date, customer_name, slot, amount, item_name, quantity, unit_price)
            VALUES (?, ?, ?, ?, ?, 1, ?)
            ON CONFLICT(meal_date, customer_name, slot) DO UPDATE SET
                amount = excluded.amount,
                item_name = excluded.item_name,
                unit_price = excluded.unit_price,
                is_cancelled = 0,
                updated_at = CURRENT_TIMESTAMP
            """,
            (
                parsed_log["meal_date"],
                parsed_log["customer_name"],
                parsed_log["slot"],
                parsed_log["amount"],
                parsed_log["item_name"],
                parsed_log["amount"],
            ),
        )
        db.commit()
        sheet_note = ""
        if on_meal_logged is not None:
            ok, msg = on_meal_logged(parsed_log)
            sheet_note = " Synced to Google Sheet." if ok else f" (Sheet note: {msg})"
        return {
            "reply": (
                f"Logged {parsed_log['slot'].capitalize()} meal for {parsed_log['customer_name']} "
                f"on {format_display_date(parsed_log['meal_date'])}: {fmt_inr(parsed_log['amount'])} "
                f"{parsed_log['item_name']}.{sheet_note}"
            ).strip(),
            "mode": "action",
            "meal_logged": True,
        }

    context = build_manager_context(db, customers, menu_items)
    api_key = get_gemini_api_key(db)
    gemini_reply = _call_gemini(
        message, context, api_key=api_key, history=history, persona="manager"
    )
    if gemini_reply:
        return {"reply": gemini_reply, "mode": "gemini", "meal_logged": False}

    return {"reply": _local_manager_reply(message, context), "mode": "local", "meal_logged": False}
