import sqlite3
import time

import pytest

import otp_auth
from app import create_app


@pytest.fixture
def client(tmp_path):
    db_file = tmp_path / "test_otp.db"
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


def _login_manager(client):
    return client.post(
        "/login/manager",
        data={"username": "manager", "password": "manager123"},
        follow_redirects=False,
    )


def test_gmail_otp_requires_smtp_config_and_assigned_email(client):
    resp = client.post(
        "/login/otp/request",
        data={"expected_role": "customer", "email": "unknown@example.test"},
        follow_redirects=True,
    )
    assert resp.status_code == 401
    assert "not linked to any member account" in resp.get_data(as_text=True)


def test_manager_links_gmail_and_saves_smtp_without_exposing_secret(client):
    assert _login_manager(client).status_code == 302

    smtp_resp = client.post(
        "/manager/settings/gmail",
        data={
            "action": "save",
            "gmail_sender_email": "kitchen.sender@example.test",
            "gmail_app_password": "abcd efgh ijkl mnop",
        },
        follow_redirects=True,
    )
    assert smtp_resp.status_code == 200
    html = smtp_resp.get_data(as_text=True)
    assert "Configured (kitchen.sender@example.test)" in html
    assert "abcdefghijklmnop" not in html
    assert "abcd efgh" not in html

    link_resp = client.post(
        "/manager/users/email",
        data={"username": "demoalpha", "email": "demoalpha@example.test"},
        follow_redirects=True,
    )
    assert link_resp.status_code == 200
    assert "Linked demoalpha@example.test" in link_resp.get_data(as_text=True)

    # Duplicate email on another user is rejected
    dup_resp = client.post(
        "/manager/users/email",
        data={"username": "demobeta", "email": "demoalpha@example.test"},
        follow_redirects=True,
    )
    assert "already assigned to demoalpha" in dup_resp.get_data(as_text=True)


def test_full_gmail_otp_login_role_isolation_attempts_and_reuse(client, monkeypatch):
    sent_otps = []

    def fake_send(sender, app_pass, recipient, otp_code, full_name, role):
        sent_otps.append(
            {
                "sender": sender,
                "recipient": recipient,
                "otp": otp_code,
                "full_name": full_name,
                "role": role,
            }
        )

    monkeypatch.setattr(otp_auth, "send_gmail_otp_email", fake_send)

    assert _login_manager(client).status_code == 302
    client.post(
        "/manager/settings/gmail",
        data={
            "action": "save",
            "gmail_sender_email": "kitchen@example.test",
            "gmail_app_password": "abcd efgh ijkl mnop",
        },
    )
    client.post("/manager/users/email", data={"username": "demoalpha", "email": "demoalpha@example.test"})
    client.post("/manager/users/email", data={"username": "manager", "email": "mgr@example.test"})
    client.post("/logout")

    # Customer Gmail cannot request Manager OTP
    cross_role = client.post(
        "/login/otp/request",
        data={"expected_role": "manager", "email": "demoalpha@example.test"},
    )
    assert cross_role.status_code == 403
    assert len(sent_otps) == 0

    # Customer requests OTP cleanly
    req_resp = client.post(
        "/login/otp/request",
        data={"expected_role": "customer", "email": "demoalpha@example.test"},
    )
    assert req_resp.status_code == 200
    assert len(sent_otps) == 1
    otp_code = sent_otps[0]["otp"]
    assert len(otp_code) == 6 and otp_code.isdigit()

    # Wrong OTP fails
    bad = client.post(
        "/login/otp/verify",
        data={"expected_role": "customer", "email": "demoalpha@example.test", "otp_code": "000000" if otp_code != "000000" else "999999"},
    )
    assert bad.status_code == 401

    # Valid OTP logs in to Customer Dashboard
    good = client.post(
        "/login/otp/verify",
        data={"expected_role": "customer", "email": "demoalpha@example.test", "otp_code": otp_code},
        follow_redirects=False,
    )
    assert good.status_code == 302
    assert good.headers["Location"].endswith("/customer/dashboard")
    assert "DemoAlpha Customer" in client.get("/customer/dashboard").get_data(as_text=True)
    client.post("/logout")

    # Reusing same OTP fails
    reuse = client.post(
        "/login/otp/verify",
        data={"expected_role": "customer", "email": "demoalpha@example.test", "otp_code": otp_code},
    )
    assert reuse.status_code == 401

    # Expired OTP fails
    client.post(
        "/login/otp/request",
        data={"expected_role": "manager", "email": "mgr@example.test"},
    )
    mgr_otp = sent_otps[-1]["otp"]
    conn = sqlite3.connect(client.app.db_path)
    conn.execute("UPDATE otp_codes SET expires_at = ?", (int(time.time()) - 10,))
    conn.commit()
    conn.close()
    exp = client.post(
        "/login/otp/verify",
        data={"expected_role": "manager", "email": "mgr@example.test", "otp_code": mgr_otp},
    )
    assert exp.status_code == 401
    assert "expired" in exp.get_data(as_text=True).lower()


def test_customer_self_registration_and_gmail_otp_login(client, monkeypatch):
    sent_otps = []
    monkeypatch.setattr(
        otp_auth,
        "send_gmail_otp_email",
        lambda s, p, r, code, name, role: sent_otps.append((r, code, role)),
    )

    # Registration form ignores any attempted role escalation and always creates a customer
    reg_resp = client.post(
        "/customer/register",
        data={
            "full_name": "Rohan Sen",
            "username": "rohan",
            "email": "rohan.sen@example.test",
            "password": "secret123",
            "role": "manager",
        },
        follow_redirects=False,
    )
    assert reg_resp.status_code == 302
    assert reg_resp.headers["Location"].endswith("/customer/dashboard")

    assert client.get("/customer/dashboard").status_code == 200
    assert client.get("/manager/dashboard").status_code == 403

    conn = sqlite3.connect(client.app.db_path)
    conn.row_factory = sqlite3.Row
    row = conn.execute(
        "SELECT username, full_name, password_hash, role, email FROM users WHERE username = 'rohan'"
    ).fetchone()
    conn.close()
    assert row is not None
    assert row["role"] == "customer"
    assert row["password_hash"] != "secret123"
    assert row["email"] == "rohan.sen@example.test"
    client.post("/logout")

    # Duplicate username or email rejected with 409
    dup_u = client.post(
        "/customer/register",
        data={
            "full_name": "Another",
            "username": "rohan",
            "email": "other@example.test",
            "password": "secret123",
        },
    )
    assert dup_u.status_code == 409
    dup_e = client.post(
        "/customer/register",
        data={
            "full_name": "Another",
            "username": "rohan2",
            "email": "ROHAN.SEN@example.test",
            "password": "secret123",
        },
    )
    assert dup_e.status_code == 409

    # Manager configures SMTP and sees Rohan Sen listed in Customers & Gmail Links
    assert _login_manager(client).status_code == 302
    client.post(
        "/manager/settings/gmail",
        data={
            "action": "save",
            "gmail_sender_email": "kitchen@example.test",
            "gmail_app_password": "abcd efgh ijkl mnop",
        },
    )
    mgr_html = client.get("/manager/dashboard").get_data(as_text=True)
    assert "Rohan Sen" in mgr_html
    assert "rohan.sen@example.test" in mgr_html
    client.post("/logout")

    # Newly registered customer can immediately use Gmail OTP login
    req_resp = client.post(
        "/login/otp/request",
        data={"expected_role": "customer", "email": "rohan.sen@example.test"},
    )
    assert req_resp.status_code == 200
    assert len(sent_otps) == 1
    verify_resp = client.post(
        "/login/otp/verify",
        data={
            "expected_role": "customer",
            "email": "rohan.sen@example.test",
            "otp_code": sent_otps[0][1],
        },
        follow_redirects=False,
    )
    assert verify_resp.status_code == 302
    assert verify_resp.headers["Location"].endswith("/customer/dashboard")
