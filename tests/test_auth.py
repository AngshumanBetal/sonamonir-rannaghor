import sqlite3
import tempfile
from pathlib import Path

import pytest

from app import create_app


@pytest.fixture
def client(tmp_path):
    db_file = tmp_path / "test_rannaghor.db"
    app = create_app(
        {
            "TESTING": True,
            "DATABASE": str(db_file),
            "SECRET_KEY": "test-secret-key",
        }
    )
    app.db_path = db_file
    with app.test_client() as test_client:
        test_client.app = app
        yield test_client


def test_landing_page_has_both_login_buttons_and_forms(client):
    resp = client.get("/")
    assert resp.status_code == 200
    html = resp.get_data(as_text=True)
    assert "Customer Login" in html
    assert "Manager Login" in html
    assert 'action="/login/customer"' in html
    assert 'action="/login/manager"' in html


def test_passwords_are_hashed_in_shared_users_table(client):
    conn = sqlite3.connect(client.app.db_path)
    conn.row_factory = sqlite3.Row
    rows = conn.execute("SELECT username, password_hash, role FROM users").fetchall()
    conn.close()

    users = {row["username"]: dict(row) for row in rows}
    expected_customers = {"customer", "demoalpha", "demobeta", "demogamma", "demodelta", "demoepsilon"}
    assert set(users.keys()) == expected_customers | {"manager"}
    for uname in expected_customers:
        assert users[uname]["role"] == "customer"
        assert users[uname]["password_hash"] != f"{uname}123"
    assert users["manager"]["role"] == "manager"
    assert users["manager"]["password_hash"] != "manager123"


def test_unauthenticated_users_cannot_open_dashboards(client):
    for url in ("/customer/dashboard", "/manager/dashboard"):
        resp = client.get(url)
        assert resp.status_code == 302
        assert resp.headers["Location"].endswith("/")


def test_customer_login_dashboard_and_logout(client):
    resp = client.post(
        "/login/customer",
        data={"username": "customer", "password": "customer123"},
        follow_redirects=False,
    )
    assert resp.status_code == 302
    assert resp.headers["Location"].endswith("/customer/dashboard")

    dash = client.get("/customer/dashboard")
    assert dash.status_code == 200
    html = dash.get_data(as_text=True)
    assert "Asha Rahman" in html
    for placeholder in ("My Meals", "Monthly Bill", "Payments", "Due/Credit"):
        assert placeholder in html

    # Customer must not be able to open manager URL directly
    forbidden = client.get("/manager/dashboard")
    assert forbidden.status_code == 403

    # Logout clears session and blocks dashboard access afterward
    logout_resp = client.post("/logout", follow_redirects=False)
    assert logout_resp.status_code == 302
    assert logout_resp.headers["Location"].endswith("/")

    after_logout = client.get("/customer/dashboard")
    assert after_logout.status_code == 302
    assert after_logout.headers["Location"].endswith("/")


def test_manager_login_dashboard_and_logout(client):
    resp = client.post(
        "/login/manager",
        data={"username": "manager", "password": "manager123"},
        follow_redirects=False,
    )
    assert resp.status_code == 302
    assert resp.headers["Location"].endswith("/manager/dashboard")

    dash = client.get("/manager/dashboard")
    assert dash.status_code == 200
    html = dash.get_data(as_text=True)
    assert "Karim Uddin" in html
    for placeholder in (
        "Daily Meal Khata",
        "Manage Menu",
        "Customers",
        "Monthly Bills/Payments",
    ):
        assert placeholder in html

    # Manager cannot open customer dashboard with manager role
    forbidden = client.get("/customer/dashboard")
    assert forbidden.status_code == 403

    logout_resp = client.post("/logout", follow_redirects=False)
    assert logout_resp.status_code == 302
    assert client.get("/manager/dashboard").status_code == 302


def test_clicking_manager_login_does_not_give_customer_manager_access(client):
    resp = client.post(
        "/login/manager",
        data={"username": "customer", "password": "customer123"},
        follow_redirects=False,
    )
    assert resp.status_code == 403
    assert client.get("/manager/dashboard").status_code == 302


def test_protected_route_checks_stored_db_role_every_request(client):
    # Log in as manager first
    login_resp = client.post(
        "/login/manager",
        data={"username": "manager", "password": "manager123"},
        follow_redirects=False,
    )
    assert login_resp.status_code == 302
    assert client.get("/manager/dashboard").status_code == 200

    # Downgrade stored role in SQLite while session cookie still exists
    conn = sqlite3.connect(client.app.db_path)
    conn.execute("UPDATE users SET role = 'customer' WHERE username = 'manager'")
    conn.commit()
    conn.close()

    # Protected manager route must re-check DB role and deny access
    assert client.get("/manager/dashboard").status_code == 403


def test_no_public_manager_signup_route(client):
    for path in ("/signup", "/register", "/manager/signup"):
        assert client.get(path).status_code == 404
        assert client.post(path, data={"username": "x", "password": "y"}).status_code == 404
