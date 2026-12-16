from decimal import Decimal

from sonamonir.utils import D, to_float

EXPENSE_CATEGORIES = (
    "Vegetables",
    "Grocery",
    "Cooking gas",
    "Electricity",
    "Water",
    "Transportation",
    "Packaging",
    "Maintenance",
    "Other expenses",
)


def get_active_partnership_rule(db) -> dict:
    row = db.execute(
        "SELECT * FROM partnership_rules ORDER BY effective_from DESC, id DESC LIMIT 1"
    ).fetchone()
    if row is None:
        return {
            "id": 0,
            "partner1_name": "Angshuman",
            "partner1_pct": 15.0,
            "partner2_name": "Business Partner",
            "partner2_pct": 85.0,
            "gas_split_p1_pct": 50.0,
            "veg_payer": "partner1",
            "grocery_payer": "partner2",
            "effective_from": "2026-10-01",
        }
    return dict(row)


def calculate_expense_and_profit_metrics(
    db,
    start_date: str | None = None,
    end_date: str | None = None,
) -> dict:
    """Compute expense totals, category breakdown, cost per meal, profit, margin, and break-even."""
    meal_q = """
        SELECT COALESCE(SUM(amount), 0) AS rev, COUNT(*) AS meal_count
        FROM meal_entries
        WHERE COALESCE(is_cancelled, 0) = 0
    """
    meal_params: list[str] = []
    if start_date:
        meal_q += " AND meal_date >= ?"
        meal_params.append(start_date)
    if end_date:
        meal_q += " AND meal_date <= ?"
        meal_params.append(end_date)
    m_row = db.execute(meal_q, meal_params).fetchone()
    gross_revenue = D(m_row["rev"])
    meal_count = int(m_row["meal_count"] or 0)

    pay_q = "SELECT COALESCE(SUM(amount), 0) AS collected FROM payments WHERE status = 'verified'"
    pay_params: list[str] = []
    if start_date:
        pay_q += " AND payment_date >= ?"
        pay_params.append(start_date)
    if end_date:
        pay_q += " AND payment_date <= ?"
        pay_params.append(end_date)
    collected_revenue = D(db.execute(pay_q, pay_params).fetchone()["collected"])

    exp_q = """
        SELECT id, expense_date, category, amount, paid_by, payment_method, description, receipt_path, is_recurring, recurrence_day
        FROM expenses
        WHERE COALESCE(is_deleted, 0) = 0
    """
    exp_params: list[str] = []
    if start_date:
        exp_q += " AND expense_date >= ?"
        exp_params.append(start_date)
    if end_date:
        exp_q += " AND expense_date <= ?"
        exp_params.append(end_date)
    exp_q += " ORDER BY expense_date DESC, id DESC"
    exp_rows = [dict(r) for r in db.execute(exp_q, exp_params).fetchall()]

    cat_totals: dict[str, Decimal] = {cat: Decimal("0.00") for cat in EXPENSE_CATEGORIES}
    total_expenses = Decimal("0.00")
    for r in exp_rows:
        amt = D(r["amount"])
        total_expenses += amt
        cat = r["category"]
        cat_totals[cat] = cat_totals.get(cat, Decimal("0.00")) + amt

    net_profit = gross_revenue - total_expenses
    cash_profit = collected_revenue - total_expenses
    cost_per_meal = (total_expenses / meal_count) if meal_count > 0 else Decimal("0.00")
    avg_meal_price = (gross_revenue / meal_count) if meal_count > 0 else Decimal("0.00")
    margin_pct = (net_profit / gross_revenue * Decimal("100")) if gross_revenue > 0 else Decimal("0.00")
    break_even_meals = (
        int((total_expenses / avg_meal_price).to_integral_value())
        if avg_meal_price > Decimal("0.00")
        else 0
    )

    return {
        "gross_revenue": to_float(gross_revenue),
        "collected_revenue": to_float(collected_revenue),
        "total_expenses": to_float(total_expenses),
        "net_profit": to_float(net_profit),
        "cash_profit": to_float(cash_profit),
        "meal_count": meal_count,
        "cost_per_meal": to_float(cost_per_meal),
        "avg_meal_price": to_float(avg_meal_price),
        "margin_pct": round(float(margin_pct), 1),
        "break_even_meals": break_even_meals,
        "category_totals": {k: to_float(v) for k, v in cat_totals.items() if v > 0},
        "all_category_totals": {k: to_float(v) for k, v in cat_totals.items()},
        "expenses": exp_rows,
    }


def calculate_partnership_settlement(
    db,
    start_date: str | None = None,
    end_date: str | None = None,
) -> dict:
    """
    Calculate partner shares, assigned expenses, net income, investments, withdrawals,
    and unpaid settlements/reimbursements for Partner 1 & Partner 2.
    """
    rule = get_active_partnership_rule(db)
    metrics = calculate_expense_and_profit_metrics(db, start_date=start_date, end_date=end_date)

    gross_rev = D(metrics["gross_revenue"])
    collected_rev = D(metrics["collected_revenue"])
    cats = metrics["all_category_totals"]

    p1_pct = D(rule["partner1_pct"]) / Decimal("100")
    p2_pct = D(rule["partner2_pct"]) / Decimal("100")
    gas_p1_pct = D(rule["gas_split_p1_pct"]) / Decimal("100")
    gas_p2_pct = Decimal("1.00") - gas_p1_pct

    veg_total = D(cats.get("Vegetables", 0))
    grocery_total = D(cats.get("Grocery", 0))
    gas_total = D(cats.get("Cooking gas", 0))

    p1_veg = veg_total if rule["veg_payer"] == "partner1" else Decimal("0.00")
    p2_veg = veg_total if rule["veg_payer"] == "partner2" else Decimal("0.00")
    p1_groc = grocery_total if rule["grocery_payer"] == "partner1" else Decimal("0.00")
    p2_groc = grocery_total if rule["grocery_payer"] == "partner2" else Decimal("0.00")
    p1_gas = D(gas_total * gas_p1_pct)
    p2_gas = D(gas_total * gas_p2_pct)

    # Other expenses paid directly by each partner (outside Vegetables/Grocery/Cooking gas)
    p1_other = Decimal("0.00")
    p2_other = Decimal("0.00")
    shared_other = Decimal("0.00")
    for exp in metrics["expenses"]:
        if exp["category"] in ("Vegetables", "Grocery", "Cooking gas"):
            continue
        amt = D(exp["amount"])
        payer = (exp.get("paid_by") or "").strip().lower()
        if payer in (rule["partner1_name"].lower(), "partner1"):
            p1_other += amt
        elif payer in (rule["partner2_name"].lower(), "partner2"):
            p2_other += amt
        else:
            shared_other += amt

    p1_assigned_exp = p1_veg + p1_groc + p1_gas + p1_other + D(shared_other * p1_pct)
    p2_assigned_exp = p2_veg + p2_groc + p2_gas + p2_other + D(shared_other * p2_pct)

    p1_gross_share = D(gross_rev * p1_pct)
    p2_gross_share = D(gross_rev * p2_pct)
    p1_cash_share = D(collected_rev * p1_pct)
    p2_cash_share = D(collected_rev * p2_pct)

    p1_net_income = p1_gross_share - p1_assigned_exp
    p2_net_income = p2_gross_share - p2_assigned_exp

    # Partner ledger adjustments (investments, withdrawals, settlements, reimbursements)
    ledger_q = "SELECT * FROM partner_ledger WHERE 1=1"
    ledger_params: list[str] = []
    if start_date:
        ledger_q += " AND entry_date >= ?"
        ledger_params.append(start_date)
    if end_date:
        ledger_q += " AND entry_date <= ?"
        ledger_params.append(end_date)
    ledger_q += " ORDER BY entry_date DESC, id DESC"
    ledger_rows = [dict(r) for r in db.execute(ledger_q, ledger_params).fetchall()]

    def _sum_ledger(pname: str, etype: str) -> Decimal:
        return sum(
            (D(r["amount"]) for r in ledger_rows if r["partner_name"] == pname and r["entry_type"] == etype),
            Decimal("0.00"),
        )

    p1_inv = _sum_ledger(rule["partner1_name"], "investment")
    p1_wdr = _sum_ledger(rule["partner1_name"], "withdrawal")
    p1_stl = _sum_ledger(rule["partner1_name"], "settlement")
    p1_reimb = _sum_ledger(rule["partner1_name"], "reimbursement")

    p2_inv = _sum_ledger(rule["partner2_name"], "investment")
    p2_wdr = _sum_ledger(rule["partner2_name"], "withdrawal")
    p2_stl = _sum_ledger(rule["partner2_name"], "settlement")
    p2_reimb = _sum_ledger(rule["partner2_name"], "reimbursement")

    p1_unpaid = (p1_cash_share - p1_assigned_exp) + p1_inv - p1_wdr - p1_stl - p1_reimb
    p2_unpaid = (p2_cash_share - p2_assigned_exp) + p2_inv - p2_wdr - p2_stl - p2_reimb

    return {
        "rule": rule,
        "gross_revenue": metrics["gross_revenue"],
        "collected_revenue": metrics["collected_revenue"],
        "total_expenses": metrics["total_expenses"],
        "business_net_profit": metrics["net_profit"],
        "partner1": {
            "name": rule["partner1_name"],
            "share_pct": float(rule["partner1_pct"]),
            "gross_share": to_float(p1_gross_share),
            "cash_share": to_float(p1_cash_share),
            "assigned_expenses": to_float(p1_assigned_exp),
            "veg_exp": to_float(p1_veg),
            "grocery_exp": to_float(p1_groc),
            "gas_exp": to_float(p1_gas),
            "other_exp": to_float(p1_other),
            "net_income": to_float(p1_net_income),
            "investments": to_float(p1_inv),
            "withdrawals": to_float(p1_wdr),
            "settled": to_float(p1_stl + p1_reimb),
            "unpaid_settlement": to_float(p1_unpaid),
        },
        "partner2": {
            "name": rule["partner2_name"],
            "share_pct": float(rule["partner2_pct"]),
            "gross_share": to_float(p2_gross_share),
            "cash_share": to_float(p2_cash_share),
            "assigned_expenses": to_float(p2_assigned_exp),
            "veg_exp": to_float(p2_veg),
            "grocery_exp": to_float(p2_groc),
            "gas_exp": to_float(p2_gas),
            "other_exp": to_float(p2_other),
            "net_income": to_float(p2_net_income),
            "investments": to_float(p2_inv),
            "withdrawals": to_float(p2_wdr),
            "settled": to_float(p2_stl + p2_reimb),
            "unpaid_settlement": to_float(p2_unpaid),
        },
        "ledger": ledger_rows,
    }
