import pytest

import app as app_module
from app import create_app


@pytest.fixture
def client(tmp_path):
    db_file = tmp_path / "test_khata.db"
    app = create_app(
        {
            "TESTING": True,
            "DATABASE": str(db_file),
            "SECRET_KEY": "test-secret-key",
        }
    )
    with app.test_client() as test_client:
        yield test_client


def _login(client, username, password, role):
    return client.post(
        f"/login/{role}",
        data={"username": username, "password": password},
        follow_redirects=False,
    )


def test_manager_sees_seeded_daily_khata_and_month_filter(client):
    assert _login(client, "manager", "manager123", "manager").status_code == 302

    resp = client.get("/manager/dashboard")
    assert resp.status_code == 200
    html = resp.get_data(as_text=True)
    assert "Synthetic Sonamonir Rannaghor Demo" in html
    assert "1050.00" in html
    assert "DemoAlpha Customer" in html
    assert "ডিম ভাত" in html

    dec_resp = client.get("/manager/dashboard?month=2026-12")
    assert dec_resp.status_code == 200
    dec_html = dec_resp.get_data(as_text=True)
    assert "525.00" in dec_html
    assert "11-Dec-2026" in dec_html
    assert "10-Oct-2026" not in dec_html


def test_customer_sees_only_own_daily_meals_and_cannot_access_manager_actions(client):
    assert _login(client, "demoalpha", "demoalpha123", "customer").status_code == 302

    resp = client.get("/customer/dashboard")
    assert resp.status_code == 200
    html = resp.get_data(as_text=True)
    assert "DemoAlpha Customer" in html
    assert "210.00" in html
    assert "DemoBeta Customer" not in html
    assert "DemoDelta Customer" not in html

    assert client.post("/manager/sync").status_code == 403
    assert (
        client.post(
            "/manager/meals/save",
            data={
                "meal_date": "2026-12-15",
                "customer_name": "DemoAlpha Customer",
                "slot": "noon",
                "amount": "50",
                "item_name": "সবজি ভাত",
            },
        ).status_code
        == 403
    )


def test_manager_can_save_and_clear_daily_meal(client):
    assert _login(client, "manager", "manager123", "manager").status_code == 302

    save_resp = client.post(
        "/manager/meals/save",
        data={
            "meal_date": "2026-12-15",
            "customer_name": "DemoAlpha Customer",
            "slot": "noon",
            "amount": "85",
            "item_name": "মাছ ভাত",
            "month": "2026-12",
        },
        follow_redirects=True,
    )
    assert save_resp.status_code == 200
    html = save_resp.get_data(as_text=True)
    assert "15-Dec-2026" in html
    assert "মাছ ভাত" in html
    assert "610.00" in html

    clear_resp = client.post(
        "/manager/meals/save",
        data={
            "meal_date": "2026-12-15",
            "customer_name": "DemoAlpha Customer",
            "slot": "noon",
            "amount": "0",
            "item_name": "",
            "month": "2026-12",
        },
        follow_redirects=True,
    )
    assert clear_resp.status_code == 200
    assert "525.00" in clear_resp.get_data(as_text=True)


def test_manager_sync_endpoint_updates_database(client, monkeypatch):
    def fake_fetch(db, spreadsheet_id):
        return {
            "customers": ["DemoAlpha Customer"],
            "active_days": 4,
            "entry_count": 20,
            "menu_items_count": 6,
            "last_synced_at": "2026-12-15 09:30 UTC",
            "sheet_title": "Synthetic Sonamonir Rannaghor Demo",
        }

    monkeypatch.setattr(app_module, "fetch_and_sync_from_gsheets", fake_fetch)
    assert _login(client, "manager", "manager123", "manager").status_code == 302

    resp = client.post("/manager/sync", follow_redirects=True)
    assert resp.status_code == 200
    html = resp.get_data(as_text=True)
    assert "Synced 20 meal entries across 4 active days" in html


def test_customer_dashboard_has_four_sections_and_food_ordering_flow(client):
    assert _login(client, "demoalpha", "demoalpha123", "customer").status_code == 302

    dash = client.get("/customer/dashboard")
    assert dash.status_code == 200
    html = dash.get_data(as_text=True)
    for heading in (
        "1. Select &amp; Order Food",
        "2. Monthly Orders &amp; My Meals",
        "3. Monthly Bill, Payments &amp; Due/Credit",
        "4. AI Personal Assistant",
    ):
        assert heading in html

    # Place a food order as Demoalpha
    place_resp = client.post(
        "/customer/orders",
        data={
            "order_date": "2026-12-16",
            "slot": "night",
            "item_name": "রুটি মাংস",
            "quantity": "2",
            "notes": "Less spicy",
        },
        follow_redirects=True,
    )
    assert place_resp.status_code == 200
    place_html = place_resp.get_data(as_text=True)
    assert "রুটি মাংস" in place_html
    assert "Pending" in place_html

    # Another customer cannot cancel Demoalpha's order
    client.post("/logout")
    assert _login(client, "demobeta", "demobeta123", "customer").status_code == 302
    bad_cancel = client.post("/customer/orders/1/cancel", follow_redirects=True)
    assert "Order could not be cancelled." in bad_cancel.get_data(as_text=True)

    # Manager confirms order #1 and adds ₹130 to Daily Meal Khata
    client.post("/logout")
    assert _login(client, "manager", "manager123", "manager").status_code == 302
    confirm_resp = client.post(
        "/manager/orders/1/confirm",
        data={"amount": "130"},
        follow_redirects=True,
    )
    assert confirm_resp.status_code == 200
    confirm_html = confirm_resp.get_data(as_text=True)
    assert "Confirmed order #1" in confirm_html
    assert "16-Dec-2026" in confirm_html
    assert "রুটি মাংস ×2" in confirm_html


def test_customer_ai_assistant_answers_and_places_quick_order(client):
    assert _login(client, "demoalpha", "demoalpha123", "customer").status_code == 302

    bill_resp = client.post("/api/customer/assistant", json={"message": "Dec bill koto?"})
    assert bill_resp.status_code == 200
    bill_data = bill_resp.get_json()
    assert "105.00" in bill_data["reply"]
    assert bill_data["order_created"] is False

    menu_resp = client.post("/api/customer/assistant", json={"message": "Show menu items"})
    assert menu_resp.status_code == 200
    assert "ডিম ভাত" in menu_resp.get_json()["reply"]

    order_resp = client.post(
        "/api/customer/assistant",
        json={"message": "order ডিম ভাত night"},
    )
    assert order_resp.status_code == 200
    order_data = order_resp.get_json()
    assert order_data["order_created"] is True
    assert "ডিম ভাত" in order_data["reply"]


def test_healthz_and_floating_assistant_visibility(client):
    health = client.get("/healthz")
    assert health.status_code == 200
    assert health.get_json() == {"status": "ok"}

    home = client.get("/")
    assert home.status_code == 200
    home_html = home.get_data(as_text=True)
    assert 'id="floating-assistant"' in home_html
    assert "Smart Mode" in home_html

    # Public assistant shares menu without exposing private customer data
    pub = client.post("/api/assistant", json={"message": "Show menu"})
    assert pub.status_code == 200
    pub_reply = pub.get_json()["reply"]
    assert "ডিম ভাত" in pub_reply
    assert "DemoAlpha Customer" not in pub_reply

    # Manager dashboard does not show customer floating assistant and /api/assistant returns 403
    assert _login(client, "manager", "manager123", "manager").status_code == 302
    mgr = client.get("/manager/dashboard")
    assert 'id="floating-assistant"' not in mgr.get_data(as_text=True)
    assert client.post("/api/assistant", json={"message": "hi"}).status_code == 403


def test_gemini_mode_indicator_and_reply(client, monkeypatch):
    import assistant as assistant_module

    monkeypatch.setenv("GEMINI_API_KEY", "fake-gemini-key")
    monkeypatch.setattr(
        assistant_module,
        "_call_gemini",
        lambda msg, ctx, **kwargs: f"Gemini says hi {ctx['full_name']}!",
    )

    assert _login(client, "demoalpha", "demoalpha123", "customer").status_code == 302
    dash = client.get("/customer/dashboard")
    assert "Gemini AI" in dash.get_data(as_text=True)

    resp = client.post("/api/assistant", json={"message": "Hello assistant"})
    assert resp.status_code == 200
    data = resp.get_json()
    assert data["mode"] == "gemini"
    assert "DemoAlpha Customer" in data["reply"]


def test_public_how_to_order_and_question_does_not_auto_order(client):
    how_resp = client.post("/api/assistant", json={"message": "How do I order food?"})
    assert how_resp.status_code == 200
    assert "Customer Login" in how_resp.get_json()["reply"]

    assert _login(client, "demoalpha", "demoalpha123", "customer").status_code == 302
    q_resp = client.post("/api/assistant", json={"message": "Can I order ডিম ভাত?"})
    assert q_resp.status_code == 200
    assert q_resp.get_json()["order_created"] is False


def test_manager_can_save_and_clear_gemini_key_and_gemini_payload(client, monkeypatch):
    import assistant as assistant_module

    captured = {}

    def fake_request(model_name, api_key, system_text, contents, disable_thinking):
        captured["model"] = model_name
        captured["api_key"] = api_key
        captured["disable_thinking"] = disable_thinking
        captured["contents"] = contents
        return "Hello from Gemini!", None

    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    monkeypatch.setattr(assistant_module, "_request_gemini_model", fake_request)

    assert _login(client, "manager", "manager123", "manager").status_code == 302
    save_resp = client.post(
        "/manager/settings/gemini",
        data={"action": "save", "gemini_api_key": "AIzaSecretTestKey9876"},
        follow_redirects=True,
    )
    assert save_resp.status_code == 200
    html = save_resp.get_data(as_text=True)
    assert "Configured (••••9876)" in html
    assert "AIzaSecretTestKey9876" not in html

    client.post("/logout")
    assert _login(client, "demoalpha", "demoalpha123", "customer").status_code == 302
    chat_resp = client.post(
        "/api/assistant",
        json={
            "message": "Suggest dinner",
            "history": [{"role": "user", "text": "Hi"}],
        },
    )
    assert chat_resp.status_code == 200
    assert chat_resp.get_json()["mode"] == "gemini"
    assert captured["api_key"] == "AIzaSecretTestKey9876"
    assert captured["disable_thinking"] is True
    assert len(captured["contents"]) == 2

    client.post("/logout")
    assert _login(client, "manager", "manager123", "manager").status_code == 302
    clr_resp = client.post(
        "/manager/settings/gemini",
        data={"action": "clear"},
        follow_redirects=True,
    )
    assert clr_resp.status_code == 200
    assert "Not configured" in clr_resp.get_data(as_text=True)


def test_push_meal_entry_to_gsheet_writes_exact_cells(tmp_path, monkeypatch):
    import json
    import sqlite3
    import sheets_sync

    seed = json.loads(open("seed_sheet_data.json", encoding="utf-8").read())
    headers = seed["daily_meal_khata"][:3]
    dates = [[r[0]] for r in seed["daily_meal_khata"][3:]]

    recorded = {}

    def fake_run(args):
        if args[:2] == ["readonly", "read"] and "A1:AN3" in args[3]:
            return json.dumps(headers)
        if args[:2] == ["readonly", "read"] and "A4:A467" in args[3]:
            return json.dumps(dates)
        if args[:2] == ["mutate", "batch"]:
            ops_file = args[args.index("-f") + 1]
            recorded["ops"] = json.loads(open(ops_file, encoding="utf-8").read())
            return "{}"
        raise AssertionError(f"Unexpected gsheets args: {args}")

    monkeypatch.setattr(sheets_sync.shutil, "which", lambda _name: "gsheets")
    monkeypatch.setattr(sheets_sync, "_run_gsheets", fake_run)

    conn = sqlite3.connect(tmp_path / "sync_test.db")
    conn.execute("CREATE TABLE sync_metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL)")

    ok, msg = sheets_sync.push_meal_entry_to_gsheet(
        conn,
        sheets_sync.DEFAULT_SPREADSHEET_ID,
        "2026-12-11",
        "DemoAlpha Customer",
        "noon",
        60.0,
        "ডিম ভাত",
    )
    conn.close()

    assert ok is True
    assert msg == "Google Sheet updated"
    # The synthetic 11-Dec row is row 7; DemoAlpha noon amount F, item V.
    assert recorded["ops"] == [
        {"op": "write", "range": "'Daily Meal Khata'!F7", "data": [[60]]},
        {"op": "write", "range": "'Daily Meal Khata'!V7", "data": [["ডিম ভাত"]]},
    ]


def test_manager_save_and_confirm_trigger_sheet_push_when_enabled(tmp_path, monkeypatch):
    pushed = []

    def fake_push(db, sheet_id, meal_date, customer_name, slot, amount, item_name):
        pushed.append((meal_date, customer_name, slot, amount, item_name))
        return True, "Google Sheet updated"

    monkeypatch.setattr(app_module, "push_meal_entry_to_gsheet", fake_push)

    app = create_app(
        {
            "TESTING": True,
            "DATABASE": str(tmp_path / "two_way.db"),
            "SECRET_KEY": "test-secret-key",
            "SYNC_TO_SHEET_ON_EDIT": True,
        }
    )
    with app.test_client() as test_client:
        assert _login(test_client, "demoalpha", "demoalpha123", "customer").status_code == 302
        test_client.post(
            "/customer/orders",
            data={
                "order_date": "2026-12-15",
                "slot": "night",
                "item_name": "সবজি ভাত",
                "quantity": "1",
            },
        )
        test_client.post("/logout")
        assert _login(test_client, "manager", "manager123", "manager").status_code == 302

        save_resp = test_client.post(
            "/manager/meals/save",
            data={
                "meal_date": "2026-12-15",
                "customer_name": "DemoAlpha Customer",
                "slot": "noon",
                "amount": "55",
                "item_name": "ডিম ভাত",
                "month": "all",
            },
            follow_redirects=True,
        )
        assert "Synced to Google Sheet." in save_resp.get_data(as_text=True)

        conf_resp = test_client.post(
            "/manager/orders/1/confirm",
            data={"amount": "45"},
            follow_redirects=True,
        )
        assert "Synced to Google Sheet." in conf_resp.get_data(as_text=True)

    assert pushed == [
        ("2026-12-15", "DemoAlpha Customer", "noon", 55.0, "ডিম ভাত"),
        ("2026-12-15", "DemoAlpha Customer", "night", 45.0, "সবজি ভাত"),
    ]


def test_customer_ai_budget_recommendation_and_month_comparison(client):
    assert _login(client, "demoalpha", "demoalpha123", "customer").status_code == 302

    rec = client.post("/api/assistant", json={"message": "Suggest dinner under ₹50"})
    assert rec.status_code == 200
    assert "সবজি ভাত" in rec.get_json()["reply"]

    cmp_resp = client.post("/api/assistant", json={"message": "Compare Nov vs Dec spending"})
    assert cmp_resp.status_code == 200
    cmp_reply = cmp_resp.get_json()["reply"]
    assert "Dec-2026" in cmp_reply
    assert "Nov-2026" in cmp_reply


def test_manager_copilot_insights_logging_payments_and_menu(tmp_path, monkeypatch):
    import assistant as assistant_module

    pushed = []

    def fake_push(db, sheet_id, meal_date, customer_name, slot, amount, item_name):
        pushed.append((meal_date, customer_name, slot, amount, item_name))
        return True, "Google Sheet updated"

    monkeypatch.setattr(app_module, "push_meal_entry_to_gsheet", fake_push)
    monkeypatch.setattr(
        app_module,
        "test_gemini_connection",
        lambda key: (True, "Connected to gemini-2.5-flash (120 ms)"),
    )

    app = create_app(
        {
            "TESTING": True,
            "DATABASE": str(tmp_path / "showcase.db"),
            "SECRET_KEY": "test-secret-key",
            "SYNC_TO_SHEET_ON_EDIT": True,
        }
    )
    with app.test_client() as test_client:
        # Customers cannot access Manager AI Copilot
        assert _login(test_client, "demoalpha", "demoalpha123", "customer").status_code == 302
        assert test_client.post("/api/manager/assistant", json={"message": "hi"}).status_code == 403
        test_client.post("/logout")

        assert _login(test_client, "manager", "manager123", "manager").status_code == 302

        # Manager AI Copilot insights & natural-language meal log
        ins = test_client.post("/api/manager/assistant", json={"message": "Kitchen insights"})
        assert ins.status_code == 200
        assert "1050.00" in ins.get_json()["reply"]

        log_resp = test_client.post(
            "/api/manager/assistant",
            json={"message": "log Demoalpha night 55 ডিম ভাত"},
        )
        assert log_resp.status_code == 200
        log_data = log_resp.get_json()
        assert log_data["meal_logged"] is True
        assert "Synced to Google Sheet" in log_data["reply"]
        assert len(pushed) == 1

        # Record a ₹500 payment for Demoalpha and add a new menu dish
        pay_resp = test_client.post(
            "/manager/payments/save",
            data={
                "customer_name": "DemoAlpha Customer",
                "amount": "500",
                "payment_date": "2026-12-15",
                "method": "UPI",
                "note": "Advance",
            },
            follow_redirects=True,
        )
        assert pay_resp.status_code == 200
        assert "Recorded ₹500.00 (UPI)" in pay_resp.get_data(as_text=True)

        menu_resp = test_client.post(
            "/manager/menu/add",
            data={"item_name": "খিচুড়ি ও ডিম"},
            follow_redirects=True,
        )
        assert "খিচুড়ি ও ডিম" in menu_resp.get_data(as_text=True)

        # Gemini test button
        test_resp = test_client.post(
            "/manager/settings/gemini",
            data={"action": "test"},
            follow_redirects=True,
        )
        assert "Connected to gemini-2.5-flash" in test_resp.get_data(as_text=True)

        # Verify Demoalpha's customer dashboard reflects live paid & due balance
        test_client.post("/logout")
        assert _login(test_client, "demoalpha", "demoalpha123", "customer").status_code == 302
        cust_html = test_client.get("/customer/dashboard").get_data(as_text=True)
        assert "₹500.00" in cust_html
        assert "UPI" in cust_html


def test_auto_sync_if_stale_respects_ttl_and_handles_errors(tmp_path, monkeypatch):
    import sqlite3
    import sheets_sync

    conn = sqlite3.connect(tmp_path / "ttl.db")
    conn.row_factory = sqlite3.Row
    conn.execute("CREATE TABLE sync_metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL)")

    calls = []

    def fake_fetch(db, sheet_id):
        calls.append(sheet_id)
        db.execute(
            "INSERT INTO sync_metadata (key, value) VALUES ('last_synced_epoch', '9999999999') "
            "ON CONFLICT(key) DO UPDATE SET value = excluded.value"
        )
        db.commit()
        return {"entry_count": 20}

    monkeypatch.setattr(sheets_sync, "fetch_and_sync_from_gsheets", fake_fetch)

    synced, err = sheets_sync.auto_sync_if_stale(conn, "sheet-123", ttl_seconds=45)
    assert synced is True
    assert err is None
    assert len(calls) == 1

    # Second call immediately after should skip because epoch is fresh
    synced2, err2 = sheets_sync.auto_sync_if_stale(conn, "sheet-123", ttl_seconds=45)
    assert synced2 is False
    assert err2 is None
    assert len(calls) == 1

    # Force stale and simulate offline failure -> gracefully returns (False, error)
    conn.execute("UPDATE sync_metadata SET value = '1' WHERE key = 'last_synced_epoch'")
    conn.commit()

    def failing_fetch(_db, _sheet_id):
        raise RuntimeError("offline")

    monkeypatch.setattr(sheets_sync, "fetch_and_sync_from_gsheets", failing_fetch)
    synced3, err3 = sheets_sync.auto_sync_if_stale(conn, "sheet-123", ttl_seconds=45)
    assert synced3 is False
    assert err3 == "offline"
    conn.close()


def test_service_account_driver_and_menu_push(tmp_path, monkeypatch):
    import sheets_sync

    monkeypatch.setenv("GOOGLE_SERVICE_ACCOUNT_JSON", '{"type": "service_account"}')
    code, label = sheets_sync.get_sync_driver_info()
    assert code == "service_account"
    assert "Service Account" in label

    api_calls = []

    def fake_api(method, url, token, body=None):
        api_calls.append((method, url, body))
        if "values/Item" in url:
            return {"values": [["Item Name Options"], ["সবজি ভাত"]]}
        return {}

    monkeypatch.setattr(sheets_sync, "_get_service_account_token", lambda: "tok-123")
    monkeypatch.setattr(sheets_sync, "_sheets_api_request", fake_api)

    pushed_menu = []
    monkeypatch.setattr(
        app_module,
        "push_menu_item_to_gsheet",
        lambda db, sid, item: pushed_menu.append(item) or (True, "Item Lists updated"),
    )

    app = create_app(
        {
            "TESTING": True,
            "DATABASE": str(tmp_path / "sa.db"),
            "SECRET_KEY": "test-secret-key",
            "SYNC_TO_SHEET_ON_EDIT": True,
        }
    )
    with app.test_client() as test_client:
        assert _login(test_client, "manager", "manager123", "manager").status_code == 302
        mgr_html = test_client.get("/manager/dashboard").get_data(as_text=True)
        assert "Service Account (Cloud 2-Way)" in mgr_html

        resp = test_client.post(
            "/manager/menu/add",
            data={"item_name": "পোলাও মাংস"},
            follow_redirects=True,
        )
        assert "synced to Google Sheet" in resp.get_data(as_text=True)
        assert pushed_menu == ["পোলাও মাংস"]
