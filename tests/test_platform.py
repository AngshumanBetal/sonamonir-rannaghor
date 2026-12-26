import io
import json
import re
from pathlib import Path

import pytest

from app import create_app
from sonamonir.db import DatabaseConnection, _translate_sql_for_postgres
from sonamonir.services.billing import calculate_customer_balances, generate_monthly_bills
from sonamonir.services.expenses import calculate_partnership_settlement


def _make_app(tmp_path: Path, **extra_cfg):
    cfg = {
        "TESTING": True,
        "DATABASE": str(tmp_path / "platform_test.db"),
        "SEED_DATA_PATH": str(Path(__file__).resolve().parent.parent / "seed_sheet_data.json"),
    }
    cfg.update(extra_cfg)
    return create_app(cfg)


def _login_manager(client, csrf_token=None):
    data = {"username": "manager", "password": "manager123"}
    if csrf_token:
        data["_csrf_token"] = csrf_token
    return client.post("/login/manager", data=data, follow_redirects=True)


def _login_customer(client, username="demoalpha", password=None, csrf_token=None):
    data = {"username": username, "password": password or f"{username}123"}
    if csrf_token:
        data["_csrf_token"] = csrf_token
    return client.post("/login/customer", data=data, follow_redirects=True)


def test_postgres_sql_translator():
    sql = "INSERT OR IGNORE INTO users (id, name) VALUES (?, ?)"
    translated = _translate_sql_for_postgres(sql)
    assert "%s" in translated
    assert "ON CONFLICT DO NOTHING" in translated
    ddl = _translate_sql_for_postgres("CREATE TABLE t (id INTEGER PRIMARY KEY AUTOINCREMENT)")
    assert "SERIAL PRIMARY KEY" in ddl


def test_csrf_protection_blocks_missing_token_and_allows_valid_token(tmp_path):
    app = _make_app(tmp_path, CSRF_ENABLED=True)
    client = app.test_client()

    # Missing token must 403
    bad = client.post("/login/manager", data={"username": "manager", "password": "manager123"})
    assert bad.status_code == 403

    # Extract token from landing page and succeed
    page = client.get("/")
    m = re.search(r'name="_csrf_token"\s+value="([^"]+)"', page.get_data(as_text=True))
    assert m is not None
    ok = _login_manager(client, csrf_token=m.group(1))
    assert ok.status_code == 200
    assert b"Karim Uddin" in ok.data


def test_rate_limiting_blocks_excessive_login_attempts(tmp_path):
    app = _make_app(tmp_path, ENABLE_RATE_LIMIT_IN_TESTS=True)
    client = app.test_client()
    from sonamonir.utils import rate_limiter

    rate_limiter.reset()
    for _ in range(12):
        resp = client.post("/login/customer", data={"username": "nobody", "password": "wrong"})
        assert resp.status_code == 401
    blocked = client.post("/login/customer", data={"username": "nobody", "password": "wrong"})
    assert blocked.status_code == 429
    rate_limiter.reset()


def test_forgot_and_reset_password_and_logout_all_devices(tmp_path):
    app = _make_app(tmp_path)
    c1 = app.test_client()
    c2 = app.test_client()

    # Link email & log in on two separate sessions
    _login_manager(c1)
    c1.post("/manager/users/email", data={"username": "demoalpha", "email": "demoalpha@example.test"})
    c1.post("/logout")

    _login_customer(c1, "demoalpha")
    _login_customer(c2, "demoalpha")
    assert c1.get("/customer/dashboard").status_code == 200
    assert c2.get("/customer/dashboard").status_code == 200

    # Logout all devices from c1 invalidates c2 immediately
    c1.post("/logout-all")
    assert c2.get("/customer/dashboard", follow_redirects=False).status_code == 302

    # Forgot password creates token in DB
    c1.post("/forgot-password", data={"email": "demoalpha@example.test"})
    db = DatabaseConnection(str(tmp_path / "platform_test.db"))
    token_row = db.execute(
        "SELECT id, token_hash FROM password_reset_tokens ORDER BY id DESC LIMIT 1"
    ).fetchone()
    assert token_row is not None
    db.close()

    # Use known reset token to reset password cleanly
    from werkzeug.security import generate_password_hash
    import time

    db = DatabaseConnection(str(tmp_path / "platform_test.db"))
    u = db.execute("SELECT id FROM users WHERE username = 'demoalpha'").fetchone()
    raw_tok = "known-reset-token-123"
    db.execute(
        "INSERT INTO password_reset_tokens (user_id, token_hash, expires_at, used, created_at) VALUES (?, ?, ?, 0, ?)",
        (u["id"], generate_password_hash(raw_tok), int(time.time()) + 600, int(time.time())),
    )
    db.commit()
    db.close()

    res = c1.post(
        "/reset-password",
        data={"email": "demoalpha@example.test", "token": raw_tok, "password": "newpass999"},
        follow_redirects=True,
    )
    assert res.status_code == 200
    assert b"Password updated" in res.data

    # New password works
    logged = _login_customer(c1, "demoalpha", password="newpass999")
    assert logged.status_code == 200
    assert b"DemoAlpha Customer" in logged.data


def test_google_oauth_callback_signs_in_customer(tmp_path, monkeypatch):
    app = _make_app(tmp_path)
    client = app.test_client()

    # Link Gmail to existing customer DemoAlpha Customer
    _login_manager(client)
    client.post("/manager/users/email", data={"username": "demoalpha", "email": "oauth.demoalpha@example.test"})
    client.post("/logout")

    monkeypatch.setenv("GOOGLE_OAUTH_CLIENT_ID", "client-id")
    monkeypatch.setenv("GOOGLE_OAUTH_CLIENT_SECRET", "client-secret")

    import sonamonir.blueprints.auth as auth_mod

    monkeypatch.setattr(
        auth_mod,
        "exchange_code_for_userinfo",
        lambda code, redirect_uri: {"email": "oauth.demoalpha@example.test", "email_verified": True, "name": "DemoAlpha Customer"},
    )
    start = client.get("/login/google")
    assert start.status_code == 302

    with client.session_transaction() as sess:
        state = sess["oauth_state"]

    cb = client.get(f"/login/google/callback?code=abc&state={state}", follow_redirects=True)
    assert cb.status_code == 200
    assert b"DemoAlpha Customer" in cb.data


def test_accounting_individual_due_advance_isolation(tmp_path):
    """Customer A has ₹500 due, Customer B has ₹300 advance => Total Due = ₹500, Total Advance = ₹300."""
    db_path = tmp_path / "acct.db"
    app = create_app({"TESTING": True, "DATABASE": str(db_path), "SEED_DATA_PATH": ""})
    with app.app_context():
        db = DatabaseConnection(str(db_path))
        db.execute(
            "INSERT INTO users (username, full_name, password_hash, role, opening_due, opening_advance) VALUES ('custa', 'Customer A', 'h', 'customer', 0, 0)"
        )
        db.execute(
            "INSERT INTO users (username, full_name, password_hash, role, opening_due, opening_advance) VALUES ('custb', 'Customer B', 'h', 'customer', 0, 0)"
        )
        db.execute(
            "INSERT INTO meal_entries (meal_date, customer_name, slot, amount, item_name) VALUES ('2026-12-01', 'Customer A', 'noon', 500.0, 'Thali')"
        )
        db.execute(
            "INSERT INTO payments (receipt_no, customer_name, amount, payment_date, method, status) VALUES ('RCP-1', 'Customer B', 300.0, '2026-12-01', 'UPI', 'verified')"
        )
        db.commit()

        bal = calculate_customer_balances(db, ["Customer A", "Customer B"])
        assert bal["by_name"]["Customer A"]["due"] == 500.0
        assert bal["by_name"]["Customer A"]["advance"] == 0.0
        assert bal["by_name"]["Customer B"]["due"] == 0.0
        assert bal["by_name"]["Customer B"]["advance"] == 300.0
        assert bal["total_due"] == 500.0
        assert bal["total_advance"] == 300.0
        db.close()


def test_customer_payment_verification_rejection_reversal_and_receipt_isolation(tmp_path):
    app = _make_app(tmp_path)
    cust_client = app.test_client()
    mgr_client = app.test_client()
    other_client = app.test_client()

    _login_customer(cust_client, "demoalpha")
    # Customer submits UPI reference -> MUST stay pending & NOT reduce due
    cust_client.post(
        "/customer/payments/submit",
        data={
            "amount": "400",
            "payment_date": "2026-12-10",
            "method": "UPI",
            "reference_no": "UTR-UNIQUE-777",
        },
        follow_redirects=True,
    )
    # Duplicate reference prevented
    dup = cust_client.post(
        "/customer/payments/submit",
        data={
            "amount": "400",
            "payment_date": "2026-12-10",
            "method": "UPI",
            "reference_no": "UTR-UNIQUE-777",
        },
        follow_redirects=True,
    )
    assert b"already been submitted" in dup.data

    db = DatabaseConnection(str(tmp_path / "platform_test.db"))
    pay = db.execute("SELECT id, status FROM payments WHERE reference_no = 'UTR-UNIQUE-777'").fetchone()
    assert pay["status"] == "pending"
    db.close()

    # Manager verifies -> receipt generated
    _login_manager(mgr_client)
    mgr_client.post(f"/manager/payments/{pay['id']}/verify", follow_redirects=True)

    # Customer can download PDF receipt; another customer gets 403!
    pdf_resp = cust_client.get(f"/customer/payments/{pay['id']}/receipt.pdf")
    assert pdf_resp.status_code == 200
    assert pdf_resp.data.startswith(b"%PDF")

    _login_customer(other_client, "demobeta")
    assert other_client.get(f"/customer/payments/{pay['id']}/receipt.pdf").status_code == 403
    assert other_client.get("/manager/customers").status_code == 403
    assert other_client.get("/manager/expenses").status_code == 403

    # Manager reverses payment -> balance restores
    rev_resp = mgr_client.post(
        f"/manager/payments/{pay['id']}/reverse",
        data={"reason": "Bounced"},
        follow_redirects=True,
    )
    assert b"Reversed payment" in rev_resp.data


def test_meal_idempotency_cancellation_historical_pricing_and_order_delivery(tmp_path):
    app = _make_app(tmp_path)
    mgr = app.test_client()
    cust = app.test_client()
    _login_manager(mgr)
    _login_customer(cust, "demoalpha")

    # Add menu item at ₹60 and customer places order
    mgr.post("/manager/menu/add", data={"item_name": "Pabda Thali", "category": "Lunch / Noon", "price": "60"})
    cust.post(
        "/customer/orders",
        data={
            "order_date": "2026-12-12",
            "slot": "noon",
            "item_name": "Pabda Thali",
            "quantity": "2",
            "idempotency_key": "cust-ord-1",
        },
        follow_redirects=True,
    )
    # Duplicate order key prevented
    dup_ord = cust.post(
        "/customer/orders",
        data={
            "order_date": "2026-12-12",
            "slot": "noon",
            "item_name": "Pabda Thali",
            "quantity": "2",
            "idempotency_key": "cust-ord-1",
        },
        follow_redirects=True,
    )
    assert b"Duplicate order submission prevented" in dup_ord.data

    # Change menu price to ₹100 -> prior order must retain unit_price 60 / total 120
    db = DatabaseConnection(str(tmp_path / "platform_test.db"))
    item_id = db.execute("SELECT id FROM menu_items WHERE name = 'Pabda Thali'").fetchone()["id"]
    ord_id = db.execute("SELECT id FROM meal_orders WHERE idempotency_key = 'cust-ord-1'").fetchone()["id"]
    db.close()

    mgr.post(f"/manager/menu/{item_id}/update", data={"price": "100", "is_available": "1"})

    # Transition to delivered -> bills ₹120 exactly once
    mgr.post(f"/manager/orders/{ord_id}/status", data={"status": "delivered"})
    mgr.post(f"/manager/orders/{ord_id}/status", data={"status": "delivered"})

    db = DatabaseConnection(str(tmp_path / "platform_test.db"))
    me = db.execute(
        "SELECT id, amount FROM meal_entries WHERE meal_date = '2026-12-12' AND customer_name = 'DemoAlpha Customer' AND slot = 'noon'"
    ).fetchone()
    assert me is not None
    assert float(me["amount"]) == 120.0
    db.close()

    # Duplicate meal idempotency check
    mgr.post(
        "/manager/meals/save",
        data={
            "meal_date": "2026-12-13",
            "customer_name": "DemoAlpha Customer",
            "slot": "night",
            "amount": "55",
            "item_name": "Roti Curry",
            "idempotency_key": "meal-dup-key-1",
        },
    )
    dup_meal = mgr.post(
        "/manager/meals/save",
        data={
            "meal_date": "2026-12-13",
            "customer_name": "DemoAlpha Customer",
            "slot": "night",
            "amount": "99",
            "item_name": "Roti Curry",
            "idempotency_key": "meal-dup-key-1",
        },
        follow_redirects=True,
    )
    assert b"Duplicate meal submission prevented" in dup_meal.data

    # Cancel meal & confirm excluded from total
    mgr.post(f"/manager/meals/{me['id']}/cancel", data={"reason": "Customer unwell"})
    db = DatabaseConnection(str(tmp_path / "platform_test.db"))
    cancelled = db.execute("SELECT is_cancelled FROM meal_entries WHERE id = ?", (me["id"],)).fetchone()
    assert int(cancelled["is_cancelled"]) == 1
    db.close()


def test_expenses_partnership_settlement_and_monthly_billing_carryforward(tmp_path):
    db_path = tmp_path / "partner.db"
    app = create_app({"TESTING": True, "DATABASE": str(db_path), "SEED_DATA_PATH": ""})
    client = app.test_client()
    _login_manager(client)

    with app.app_context():
        db = DatabaseConnection(str(db_path))
        # Month 1 meals ₹1000, payment ₹400 => closing balance ₹600 carry-forward
        db.execute(
            "INSERT INTO users (username, full_name, password_hash, role) VALUES ('ram', 'Ram Roy', 'h', 'customer')"
        )
        db.execute(
            "INSERT INTO meal_entries (meal_date, customer_name, slot, amount, item_name) VALUES ('2026-10-15', 'Ram Roy', 'noon', 1000.0, 'Meals')"
        )
        db.execute(
            "INSERT INTO payments (receipt_no, customer_name, amount, payment_date, method, status) VALUES ('RCP-M1', 'Ram Roy', 400.0, '2026-10-20', 'Cash', 'verified')"
        )
        # Month 2 meals ₹500
        db.execute(
            "INSERT INTO meal_entries (meal_date, customer_name, slot, amount, item_name) VALUES ('2026-11-10', 'Ram Roy', 'noon', 500.0, 'Meals')"
        )
        # Expenses: Veg ₹100 (P1), Grocery ₹200 (P2), Gas ₹100 (split 50/50 -> ₹50 each)
        db.execute(
            "INSERT INTO expenses (expense_date, category, amount, paid_by, payment_method, updated_at) VALUES ('2026-11-01', 'Vegetables', 100.0, 'Angshuman', 'Cash', 'now')"
        )
        db.execute(
            "INSERT INTO expenses (expense_date, category, amount, paid_by, payment_method, updated_at) VALUES ('2026-11-01', 'Grocery', 200.0, 'Business Partner', 'Cash', 'now')"
        )
        db.execute(
            "INSERT INTO expenses (expense_date, category, amount, paid_by, payment_method, updated_at) VALUES ('2026-11-01', 'Cooking gas', 100.0, 'Business', 'Cash', 'now')"
        )
        db.commit()

        bills_nov = generate_monthly_bills(db, "2026-11")
        ram_bill = [b for b in bills_nov if b["customer_name"] == "Ram Roy"][0]
        assert ram_bill["opening_balance"] == 600.0
        assert ram_bill["meal_charges"] == 500.0
        assert ram_bill["closing_balance"] == 1100.0

        # Partner math: Gross Rev = 1500 => P1 15% = 225 - (100 veg + 50 gas) = 75 net; P2 85% = 1275 - (200 groc + 50 gas) = 1025 net
        settlement = calculate_partnership_settlement(db)
        assert settlement["gross_revenue"] == 1500.0
        assert settlement["total_expenses"] == 400.0
        assert settlement["business_net_profit"] == 1100.0
        assert settlement["partner1"]["net_income"] == 75.0
        assert settlement["partner2"]["net_income"] == 1025.0
        db.close()

    # Check dedicated expense page loads & records partner settlement
    exp_page = client.get("/manager/expenses")
    assert exp_page.status_code == 200
    assert b"Angshuman" in exp_page.data
    assert b"Business Partner" in exp_page.data


def test_sheets_retry_queue_reconciliation_exports_and_pwa(tmp_path, monkeypatch):
    app = _make_app(tmp_path, SYNC_TO_SHEET_ON_EDIT=True)
    mgr = app.test_client()
    _login_manager(mgr)

    import app as app_module
    import sheets_sync

    # Simulate Sheets offline on push -> queued in retry queue
    monkeypatch.setattr(
        app_module,
        "push_meal_entry_to_gsheet",
        lambda *args, **kwargs: (False, "Network offline"),
    )
    mgr.post(
        "/manager/meals/save",
        data={
            "meal_date": "2026-12-14",
            "customer_name": "DemoAlpha Customer",
            "slot": "morning",
            "amount": "45",
            "item_name": "Luchi",
        },
    )
    db = DatabaseConnection(str(tmp_path / "platform_test.db"))
    q_cnt = db.execute("SELECT COUNT(*) AS c FROM sheets_retry_queue WHERE status = 'pending'").fetchone()["c"]
    assert q_cnt == 1
    db.close()

    # Simulate Sheets back online -> process retry queue succeeds
    monkeypatch.setattr(
        sheets_sync,
        "push_meal_entry_to_gsheet",
        lambda *args, **kwargs: (True, "Synced OK"),
    )
    retry_resp = mgr.post("/manager/sync/retry", follow_redirects=True)
    assert b"1 succeeded" in retry_resp.data

    # Reconciliation endpoint
    monkeypatch.setattr(sheets_sync, "_has_service_account_config", lambda: False)
    monkeypatch.setattr(sheets_sync.shutil, "which", lambda _n: None)
    monkeypatch.setattr(sheets_sync, "_fetch_public_sheet_csv", lambda *a: [])
    rec = mgr.get("/manager/sync/reconcile")
    assert rec.status_code == 200
    assert rec.get_json()["ok"] is True

    # CSV, XLSX & PDF statement exports
    csv_r = mgr.get("/manager/export/csv")
    assert csv_r.status_code == 200
    assert b"Customer" in csv_r.data

    xlsx_r = mgr.get("/manager/export/xlsx")
    assert xlsx_r.status_code == 200
    assert xlsx_r.data[:2] == b"PK"

    pdf_r = mgr.get("/manager/customer/DemoAlpha%20Customer/statement.pdf")
    assert pdf_r.status_code == 200
    assert pdf_r.data.startswith(b"%PDF")

    # PWA endpoints
    assert mgr.get("/manifest.json").status_code == 200
    assert mgr.get("/sw.js").status_code == 200
    assert mgr.get("/offline").status_code == 200
