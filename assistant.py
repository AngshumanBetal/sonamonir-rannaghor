import json
import logging
import os
import re
import time
import urllib.error
import urllib.request
from datetime import date

from sheets_sync import format_display_date, format_month_label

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


def build_public_context(menu_items: list[str]) -> dict:
    """Context for non-logged-in visitors (menu and ordering instructions only, no private data)."""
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
    """Collect only the authenticated customer's own meal, bill, payment, and order context."""
    full_name = customer_row["full_name"]
    username = customer_row["username"]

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
        WHERE customer_name = ?
        GROUP BY ym
        ORDER BY ym DESC
        """,
        (full_name,),
    ).fetchall()

    monthly = [
        {
            "ym": r["ym"],
            "label": format_month_label(r["ym"]),
            "morning": round(float(r["morning_total"] or 0.0), 2),
            "noon": round(float(r["noon_total"] or 0.0), 2),
            "night": round(float(r["night_total"] or 0.0), 2),
            "total": round(float(r["total"] or 0.0), 2),
            "active_days": int(r["active_days"] or 0),
        }
        for r in monthly_rows
    ]

    paid_row = db.execute(
        "SELECT COALESCE(SUM(amount), 0) AS total_paid FROM payments WHERE customer_name = ?",
        (full_name,),
    ).fetchone()
    total_paid = round(float(paid_row["total_paid"] or 0.0), 2) if paid_row else 0.0
    all_time_total = round(sum(m["total"] for m in monthly), 2)
    balance_due = round(all_time_total - total_paid, 2)

    fav_rows = db.execute(
        """
        SELECT item_name, COUNT(*) AS times_ordered, ROUND(AVG(amount), 2) AS avg_price
        FROM meal_entries
        WHERE customer_name = ? AND item_name != ''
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
            "avg_price": round(float(r["avg_price"] or 0.0), 2),
        }
        for r in fav_rows
    ]

    recent_rows = db.execute(
        """
        SELECT meal_date, slot, amount, item_name
        FROM meal_entries
        WHERE customer_name = ?
        ORDER BY meal_date DESC, id DESC
        LIMIT 12
        """,
        (full_name,),
    ).fetchall()
    recent_meals = [
        {
            "date": format_display_date(r["meal_date"]),
            "slot": r["slot"],
            "amount": round(float(r["amount"] or 0.0), 2),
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

    return {
        "authenticated": True,
        "full_name": full_name,
        "username": username,
        "all_time_total": all_time_total,
        "total_paid": total_paid,
        "balance_due": balance_due,
        "monthly": monthly,
        "favorite_dishes": favorite_dishes,
        "recent_meals": recent_meals,
        "orders": orders,
        "menu_items": [
            {
                "name": item,
                "price_hint": DEFAULT_ITEM_PRICE_HINTS.get(item, "Custom rate"),
                "approx_price": DEFAULT_ITEM_AVG_PRICE.get(item, 55),
            }
            for item in menu_items
        ],
    }


def build_manager_context(db, customers: list[str], menu_items: list[str]) -> dict:
    """Build grounded kitchen analytics context for the Manager AI Copilot."""
    monthly_rows = db.execute(
        """
        SELECT
            substr(meal_date, 1, 7) AS ym,
            SUM(amount) AS total,
            COUNT(DISTINCT meal_date) AS active_days,
            COUNT(*) AS meal_count
        FROM meal_entries
        GROUP BY ym
        ORDER BY ym DESC
        """
    ).fetchall()
    monthly = [
        {
            "ym": r["ym"],
            "label": format_month_label(r["ym"]),
            "total": round(float(r["total"] or 0.0), 2),
            "active_days": int(r["active_days"] or 0),
            "meal_count": int(r["meal_count"] or 0),
        }
        for r in monthly_rows
    ]

    cust_rows = db.execute(
        "SELECT customer_name, SUM(amount) AS billed, COUNT(*) AS meals FROM meal_entries GROUP BY customer_name"
    ).fetchall()
    billed_map = {r["customer_name"]: round(float(r["billed"] or 0.0), 2) for r in cust_rows}
    meals_map = {r["customer_name"]: int(r["meals"] or 0) for r in cust_rows}

    pay_rows = db.execute(
        "SELECT customer_name, SUM(amount) AS paid FROM payments GROUP BY customer_name"
    ).fetchall()
    paid_map = {r["customer_name"]: round(float(r["paid"] or 0.0), 2) for r in pay_rows}

    customer_summary = []
    for cname in customers:
        billed = billed_map.get(cname, 0.0)
        paid = paid_map.get(cname, 0.0)
        customer_summary.append(
            {
                "name": cname,
                "meals": meals_map.get(cname, 0),
                "billed": billed,
                "paid": paid,
                "due": round(billed - paid, 2),
            }
        )

    top_dishes_rows = db.execute(
        """
        SELECT item_name, COUNT(*) AS cnt, SUM(amount) AS revenue
        FROM meal_entries
        WHERE item_name != ''
        GROUP BY item_name
        ORDER BY cnt DESC
        LIMIT 6
        """
    ).fetchall()
    top_dishes = [
        {
            "item_name": r["item_name"],
            "count": int(r["cnt"]),
            "revenue": round(float(r["revenue"] or 0.0), 2),
        }
        for r in top_dishes_rows
    ]

    pending_count = db.execute(
        "SELECT COUNT(*) AS cnt FROM meal_orders WHERE status = 'pending'"
    ).fetchone()["cnt"]

    return {
        "today": date.today().isoformat(),
        "grand_total_billed": round(sum(m["total"] for m in monthly), 2),
        "total_collected": round(sum(paid_map.values()), 2),
        "pending_orders": int(pending_count),
        "monthly": monthly,
        "customers": customer_summary,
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
        "order_date": date.today().isoformat(),
        "slot": slot,
        "item_name": matched_item,
        "quantity": quantity,
    }


def parse_manager_log_command(
    message: str, customers: list[str], menu_items: list[str]
) -> dict | None:
    """Parse direct manager log commands like 'log Jeet night 55 ডিম ভাত'."""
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
    amount = round(float(amt_match.group(1)), 2)

    item_name = _match_dish_name(message, menu_items) or ""
    return {
        "meal_date": date.today().isoformat(),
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
    gen_config: dict = {"temperature": 0.4, "maxOutputTokens": max_tokens}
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
            "Provide crisp, accurate revenue, customer balance, top dish, and operational insights "
            "using ONLY numbers from the JSON context. Format all amounts in INR (₹)."
        )
    elif context.get("authenticated"):
        role_note = (
            "Only state numbers, dates, meals, payments, and orders present in the JSON context below. "
            "Format all currency amounts in INR (₹). If the customer wants to place an order, guide them "
            "to '1. Select & Order Food' or mention they can type e.g. 'order ডিম ভাত night'."
        )
    else:
        role_note = (
            "The visitor is not logged in yet. Help them browse the menu items and tell them to click "
            "'Customer Login' on the page to view their personal monthly khata and place orders."
        )

    system_text = (
        "You are Sonamonir Rannaghor's Personal Meal & Kitchen Assistant. "
        "Reply concisely and helpfully in the same language style the user uses (English, Bengali, or Banglish). "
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
        for k in ("menu", "item", "khabar", "price", "dam", "rate", "dish", "eat", "lunch", "dinner", "suggest")
    ):
        return (
            "Sonamonir Rannaghor Menu:\n"
            + (menu_lines or "• Menu items syncing soon")
            + "\n\nClick 'Customer Login' to view your monthly bill and place an order!"
        )

    if re.search(r"\b(how|order|kivabe|login|sign in|account)\b", lower):
        return (
            "To view your monthly khata and order meals:\n"
            "1. Click 'Customer Login' on this page.\n"
            "2. Sign in with your username (e.g. jeet, partha, pallav, hemanta, sayan; password <username>123).\n"
            "3. Pick any dish in '1. Select & Order Food', choose Morning/Noon/Night, and click 'Place Order'."
        )

    if any(k in lower for k in ("bill", "hisab", "khata", "total", "due", "koto")):
        return (
            "Your personal monthly bill and Daily Meal Khata are private. "
            "Please click 'Customer Login' and sign in to check your exact monthly total."
        )

    if re.search(r"\b(hi|hello|hey|hlo|kemon|namaskar|salam)\b", lower):
        return (
            "Hello! Welcome to Sonamonir Rannaghor. "
            "Ask me about our menu & prices, how to order food, or sign in via 'Customer Login' to check your monthly meals."
        )

    return (
        "Welcome to Sonamonir Rannaghor! Here is what I can help with right now:\n"
        "• Ask 'Show menu & prices' for today's tiffin items\n"
        "• Ask 'How do I order food?' for step-by-step login & ordering help\n"
        "• Sign in via 'Customer Login' to unlock your personal monthly bill & quick ordering."
    )


def _local_assistant_reply(message: str, context: dict) -> str:
    lower = message.lower().strip()
    name = context["full_name"]
    monthly = context["monthly"]

    # Budget / meal recommendation
    if any(k in lower for k in ("suggest", "recommend", "under", "what should i eat", "ki khabo")):
        budget_match = re.search(r"(\d+)", lower)
        budget = int(budget_match.group(1)) if budget_match else None
        candidates = context["menu_items"]
        if budget is not None:
            affordable = [m for m in candidates if m["approx_price"] <= budget]
            if affordable:
                lines = "\n".join(f"• {m['name']} ({m['price_hint']})" for m in affordable)
                return f"Meals around or under ₹{budget}:\n{lines}\n\nSay e.g. 'order {affordable[0]['name']} night' to book!"
            return f"Closest affordable option is সবজি ভাত (₹40–₹45) or রুটি আলুরদম (₹37–₹61)."
        favs = context.get("favorite_dishes") or []
        if favs:
            top = favs[0]
            return (
                f"Based on your history, your top dish is {top['item_name']} "
                f"(ordered {top['count']} times, avg ₹{top['avg_price']:.0f}). "
                "Want to order it? Type e.g. 'order ডিম ভাত night'."
            )

    # Dish count query ("how many times did I eat ডিম ভাত")
    matched_dish = _match_dish_name(message, [m["name"] for m in context["menu_items"]])
    if matched_dish and any(k in lower for k in ("how many", "count", "koybar", "times")):
        fav = next((f for f in context.get("favorite_dishes", []) if f["item_name"] == matched_dish), None)
        if fav:
            return f"You have had {matched_dish} {fav['count']} times (avg ₹{fav['avg_price']:.2f})."
        return f"No recorded meals found for {matched_dish} in your history yet."

    # Compare months
    if "compare" in lower and len(monthly) >= 2:
        cur, prev = monthly[0], monthly[1]
        diff = round(cur["total"] - prev["total"], 2)
        direction = f"+₹{diff:.2f} higher" if diff >= 0 else f"₹{abs(diff):.2f} lower"
        return (
            f"{cur['label']} (₹{cur['total']:.2f} across {cur['active_days']} days) vs "
            f"{prev['label']} (₹{prev['total']:.2f} across {prev['active_days']} days): {direction}."
        )

    month_aliases = {"oct": "2026-10", "nov": "2026-11", "dec": "2026-12"}
    for short_m, ym in month_aliases.items():
        if short_m in lower:
            match = next((m for m in monthly if m["ym"] == ym), None)
            if match:
                return (
                    f"{name}, your {match['label']} total is ₹{match['total']:.2f} "
                    f"across {match['active_days']} days "
                    f"(Morning ₹{match['morning']:.0f}, Noon ₹{match['noon']:.0f}, Night ₹{match['night']:.0f})."
                )
            return f"No meals recorded for {format_month_label(ym)} yet."

    if any(k in lower for k in ("menu", "item", "khabar", "price", "dam", "rate", "dish")):
        lines = [f"• {m['name']} ({m['price_hint']})" for m in context["menu_items"]]
        if not lines:
            return "No menu items are synced yet."
        return (
            "Available items in Sonamonir Rannaghor:\n"
            + "\n".join(lines)
            + "\n\nSelect any item in '1. Select & Order Food' or type e.g. 'order ডিম ভাত night'."
        )

    if any(k in lower for k in ("bill", "total", "koto", "hisab", "khata", "due", "paid", "credit", "month", "spend")):
        if not monthly:
            return f"{name}, you have ₹0.00 billed so far."
        summary = ", ".join(f"{m['label']}: ₹{m['total']:.2f}" for m in monthly)
        return (
            f"{name}, your total billed is ₹{context['all_time_total']:.2f}, "
            f"paid ₹{context['total_paid']:.2f}, balance due ₹{context['balance_due']:.2f}.\n"
            f"Monthly breakdown: {summary}."
        )

    if any(k in lower for k in ("recent", "last", "history", "kheyechi", "meal")):
        recent = context["recent_meals"][:5]
        if not recent:
            return "You don't have any recorded meals yet."
        lines = [
            f"• {m['date']} ({m['slot'].capitalize()}): {m['item_name'] or 'Meal'} — ₹{m['amount']:.2f}"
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
        return (
            f"Your recent orders:\n{order_text}\n\n"
            "To place a new order, use '1. Select & Order Food' above or type 'order ডিম ভাত night'."
        )

    return (
        f"Hi {name}! Total billed: ₹{context['all_time_total']:.2f} · Balance due: ₹{context['balance_due']:.2f}.\n"
        "Ask about your monthly bill, compare months, ask for meal suggestions under ₹50, or type 'order ডিম ভাত night'."
    )


def _local_manager_reply(message: str, context: dict) -> str:
    lower = message.lower().strip()
    customers = context["customers"]
    monthly = context["monthly"]

    if any(k in lower for k in ("insight", "summary", "overview", "report", "analyze", "highest")):
        top_cust = max(customers, key=lambda c: c["billed"], default=None)
        top_dish = context["top_dishes"][0] if context["top_dishes"] else None
        latest_m = monthly[0] if monthly else None
        parts = [
            f"Kitchen Revenue: ₹{context['grand_total_billed']:.2f} billed · ₹{context['total_collected']:.2f} collected · {context['pending_orders']} pending orders."
        ]
        if latest_m:
            parts.append(f"Latest month ({latest_m['label']}): ₹{latest_m['total']:.2f} across {latest_m['active_days']} active days.")
        if top_cust:
            parts.append(f"Top member: {top_cust['name']} (₹{top_cust['billed']:.2f} billed, ₹{top_cust['due']:.2f} due).")
        if top_dish:
            parts.append(f"Most ordered dish: {top_dish['item_name']} ({top_dish['count']} orders, ₹{top_dish['revenue']:.2f}).")
        return "\n".join(parts)

    if any(k in lower for k in ("due", "balance", "payment", "unpaid", "owes")):
        lines = [
            f"• {c['name']}: Billed ₹{c['billed']:.2f}, Paid ₹{c['paid']:.2f}, Due ₹{c['due']:.2f}"
            for c in customers
        ]
        return "Customer Balances:\n" + "\n".join(lines)

    if any(k in lower for k in ("dish", "popular", "top", "menu")):
        lines = [f"• {d['item_name']}: {d['count']} meals (₹{d['revenue']:.2f})" for d in context["top_dishes"]]
        return "Top Dishes:\n" + ("\n".join(lines) if lines else "No dish data yet.")

    return (
        f"Kitchen Copilot ready! Total billed: ₹{context['grand_total_billed']:.2f}, Pending orders: {context['pending_orders']}.\n"
        "Try asking for 'Kitchen insights', 'Customer dues', or log a meal directly like: 'log Jeet night 55 ডিম ভাত'."
    )


def handle_public_assistant_message(
    message: str,
    menu_items: list[str],
    api_key: str | None = None,
    history: list[dict] | None = None,
) -> dict:
    """Process an assistant message for visitors who are not logged in yet."""
    context = build_public_context(menu_items)
    gemini_reply = _call_gemini(message, context, api_key=api_key, history=history)
    if gemini_reply:
        return {"reply": gemini_reply, "mode": "gemini", "order_created": False}
    return {
        "reply": _local_public_reply(message, context),
        "mode": "local",
        "order_created": False,
    }


def handle_assistant_message(
    db,
    customer_row,
    message: str,
    menu_items: list[str],
    history: list[dict] | None = None,
) -> dict:
    """Process a customer assistant chat message, supporting quick ordering and Gemini fallback."""
    context = build_customer_context(db, customer_row, menu_items)
    parsed_order = _try_parse_chat_order(message, menu_items)

    if parsed_order is not None:
        cur = db.execute(
            """
            INSERT INTO meal_orders (customer_username, customer_name, order_date, slot, item_name, quantity, notes, status)
            VALUES (?, ?, ?, ?, ?, ?, 'Ordered via AI Assistant', 'pending')
            """,
            (
                customer_row["username"],
                customer_row["full_name"],
                parsed_order["order_date"],
                parsed_order["slot"],
                parsed_order["item_name"],
                parsed_order["quantity"],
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

    return {
        "reply": _local_assistant_reply(message, context),
        "mode": "local",
        "order_created": False,
    }


def handle_manager_assistant_message(
    db,
    message: str,
    customers: list[str],
    menu_items: list[str],
    history: list[dict] | None = None,
    on_meal_logged=None,
) -> dict:
    """Process Manager AI Copilot queries and natural-language meal logging."""
    parsed_log = parse_manager_log_command(message, customers, menu_items)
    if parsed_log is not None:
        db.execute(
            """
            INSERT INTO meal_entries (meal_date, customer_name, slot, amount, item_name)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(meal_date, customer_name, slot) DO UPDATE SET
                amount = excluded.amount,
                item_name = excluded.item_name,
                updated_at = CURRENT_TIMESTAMP
            """,
            (
                parsed_log["meal_date"],
                parsed_log["customer_name"],
                parsed_log["slot"],
                parsed_log["amount"],
                parsed_log["item_name"],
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
                f"on {format_display_date(parsed_log['meal_date'])}: ₹{parsed_log['amount']:.2f} "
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

    return {
        "reply": _local_manager_reply(message, context),
        "mode": "local",
        "meal_logged": False,
    }
