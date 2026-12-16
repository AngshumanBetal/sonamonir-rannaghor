import re
import secrets
import time

from flask import (
    Blueprint,
    current_app,
    flash,
    jsonify,
    redirect,
    render_template,
    request,
    send_from_directory,
    session,
    url_for,
)
from werkzeug.security import check_password_hash, generate_password_hash

from assistant import DEFAULT_ITEM_PRICE_HINTS
from otp_auth import (
    create_and_send_otp,
    is_gmail_otp_configured,
    is_valid_email,
    normalize_email,
    verify_user_otp,
)
from sonamonir.helpers import get_current_user, get_db, role_required
from sonamonir.services.email_service import build_email_html, send_transactional_email
from sonamonir.services.google_oauth import (
    build_google_auth_url,
    exchange_code_for_userinfo,
    is_google_oauth_configured,
)
from sonamonir.utils import log_audit, rate_limiter

auth_bp = Blueprint("auth", __name__)


def _client_ip() -> str:
    return (request.headers.get("X-Forwarded-For") or request.remote_addr or "local").split(",")[0].strip()


def _enforce_rate_limit(bucket: str, limit: int = 10, window_s: int = 300) -> int | None:
    if current_app.config.get("TESTING") and not current_app.config.get("ENABLE_RATE_LIMIT_IN_TESTS"):
        return None
    allowed, retry_after = rate_limiter.check(f"{bucket}:{_client_ip()}", limit=limit, window_seconds=window_s)
    return None if allowed else retry_after


def render_login_page(
    active_form=None,
    status_code=200,
    login_tab="password",
    otp_email="",
    otp_sent=False,
    reg_values=None,
):
    db = get_db()
    rows = db.execute(
        "SELECT name, price, category, image_url, is_available FROM menu_items ORDER BY id"
    ).fetchall()
    menu_items = [
        {
            "name": row["name"],
            "price": row["price"],
            "category": row["category"],
            "image_url": row["image_url"] or "",
            "is_available": int(row["is_available"] if row["is_available"] is not None else 1),
            "price_hint": DEFAULT_ITEM_PRICE_HINTS.get(row["name"], f"₹{row['price']:.0f}"),
        }
        for row in rows
    ]
    resp = render_template(
        "index.html",
        active_form=active_form,
        login_tab=login_tab,
        otp_email=otp_email,
        otp_sent=otp_sent,
        reg_values=reg_values or {},
        gmail_otp_ready=is_gmail_otp_configured(db),
        google_oauth_ready=is_google_oauth_configured(),
        menu_preview=menu_items,
    )
    return (resp, status_code) if status_code != 200 else resp


def _set_authenticated_session(account) -> None:
    session.clear()
    session["user_id"] = account["id"]
    session["role"] = account["role"]
    session["session_version"] = int(account["session_version"] or 1)


@auth_bp.route("/")
def index():
    user = get_current_user()
    if user is not None:
        if user["role"] == "manager":
            return redirect(url_for("manager.manager_dashboard"))
        if user["role"] == "customer":
            return redirect(url_for("customer.customer_dashboard"))
    return render_login_page(active_form=None)


def handle_role_login(expected_role: str):
    user = get_current_user()
    if user is not None:
        if user["role"] == "manager":
            return redirect(url_for("manager.manager_dashboard"))
        return redirect(url_for("customer.customer_dashboard"))

    if request.method == "POST":
        wait = _enforce_rate_limit(f"login:{expected_role}", limit=12, window_s=300)
        if wait is not None:
            flash(f"Too many login attempts. Please try again in {wait}s.", "error")
            return render_login_page(active_form=expected_role, status_code=429)

        username = (request.form.get("username") or "").strip()
        password = request.form.get("password") or ""

        if not username or not password:
            flash("Please enter both username and password.", "error")
            return render_login_page(active_form=expected_role, status_code=400)

        db = get_db()
        account = db.execute(
            "SELECT id, username, full_name, password_hash, role, is_active, session_version FROM users WHERE username = ?",
            (username,),
        ).fetchone()

        if account is None or not check_password_hash(account["password_hash"], password):
            flash("Invalid username or password.", "error")
            return render_login_page(active_form=expected_role, status_code=401)

        if int(account["is_active"] if account["is_active"] is not None else 1) == 0:
            flash("This account has been deactivated. Contact the kitchen manager.", "error")
            return render_login_page(active_form=expected_role, status_code=403)

        if account["role"] != expected_role:
            flash(
                f"Access denied: this account is not registered as a {expected_role}.",
                "error",
            )
            return render_login_page(active_form=expected_role, status_code=403)

        _set_authenticated_session(account)
        log_audit(db, account["username"], account["role"], "login_password", "user", str(account["id"]))
        db.commit()

        flash(f"Welcome back, {account['full_name']}!", "success")
        if account["role"] == "manager":
            return redirect(url_for("manager.manager_dashboard"))
        return redirect(url_for("customer.customer_dashboard"))

    return render_login_page(active_form=expected_role)


@auth_bp.route("/login/customer", methods=["GET", "POST"])
def customer_login():
    return handle_role_login("customer")


@auth_bp.route("/login/manager", methods=["GET", "POST"])
def manager_login():
    return handle_role_login("manager")


@auth_bp.route("/customer/register", methods=["GET", "POST"])
def customer_register():
    user = get_current_user()
    if user is not None:
        if user["role"] == "manager":
            return redirect(url_for("manager.manager_dashboard"))
        return redirect(url_for("customer.customer_dashboard"))

    if request.method == "GET":
        return render_login_page(active_form="customer", login_tab="register")

    wait = _enforce_rate_limit("register", limit=8, window_s=600)
    if wait is not None:
        flash(f"Too many registration attempts. Try again in {wait}s.", "error")
        return render_login_page(active_form="customer", status_code=429, login_tab="register")

    full_name = (request.form.get("full_name") or "").strip()
    username = (request.form.get("username") or "").strip().lower()
    email = normalize_email(request.form.get("email"))
    phone = (request.form.get("phone") or "").strip()[:20]
    password = request.form.get("password") or ""
    reg_values = {"full_name": full_name, "username": username, "email": email, "phone": phone}

    if len(full_name) < 2 or len(full_name) > 80:
        flash("Please enter your full name (2–80 characters).", "error")
        return render_login_page(
            active_form="customer", status_code=400, login_tab="register", reg_values=reg_values
        )

    if not re.fullmatch(r"[a-z0-9_]{3,24}", username):
        flash("Username must be 3–24 lowercase letters, numbers, or underscores.", "error")
        return render_login_page(
            active_form="customer", status_code=400, login_tab="register", reg_values=reg_values
        )

    if email and not is_valid_email(email):
        flash("Please enter a valid Gmail address (or leave it blank).", "error")
        return render_login_page(
            active_form="customer", status_code=400, login_tab="register", reg_values=reg_values
        )

    if len(password) < 6:
        flash("Password must be at least 6 characters long.", "error")
        return render_login_page(
            active_form="customer", status_code=400, login_tab="register", reg_values=reg_values
        )

    db = get_db()
    if db.execute("SELECT 1 FROM users WHERE username = ?", (username,)).fetchone():
        flash("That username is already taken. Please choose another.", "error")
        return render_login_page(
            active_form="customer", status_code=409, login_tab="register", reg_values=reg_values
        )

    if email and db.execute("SELECT 1 FROM users WHERE lower(email) = lower(?)", (email,)).fetchone():
        flash("That Gmail address is already linked to another account.", "error")
        return render_login_page(
            active_form="customer", status_code=409, login_tab="register", reg_values=reg_values
        )

    cur = db.execute(
        """
        INSERT INTO users (username, full_name, password_hash, role, email, phone)
        VALUES (?, ?, ?, 'customer', ?, ?)
        """,
        (username, full_name, generate_password_hash(password), email, phone),
    )
    new_id = cur.lastrowid
    log_audit(db, username, "customer", "register", "user", str(new_id))
    db.commit()

    account = db.execute("SELECT * FROM users WHERE id = ?", (new_id,)).fetchone()
    _set_authenticated_session(account)
    flash(f"Account created! Welcome to Sonamonir Rannaghor, {full_name}.", "success")
    return redirect(url_for("customer.customer_dashboard"))


@auth_bp.route("/login/otp/request", methods=["POST"])
def login_otp_request():
    wait = _enforce_rate_limit("otp_request", limit=6, window_s=300)
    if wait is not None:
        flash(f"Too many OTP requests. Please wait {wait}s.", "error")
        return render_login_page(active_form="customer", status_code=429, login_tab="otp")

    expected_role = (request.form.get("expected_role") or "").strip().lower()
    email = normalize_email(request.form.get("email"))
    if expected_role not in ("customer", "manager"):
        flash("Invalid portal selection.", "error")
        return render_login_page(active_form="customer", status_code=400, login_tab="otp")

    if not is_valid_email(email):
        flash("Please enter a valid Gmail address.", "error")
        return render_login_page(
            active_form=expected_role, status_code=400, login_tab="otp", otp_email=email
        )

    db = get_db()
    account = db.execute(
        "SELECT id, username, full_name, email, role, is_active FROM users WHERE lower(email) = lower(?)",
        (email,),
    ).fetchone()

    if account is None:
        flash(
            "This Gmail is not linked to any member account. Ask the kitchen manager to link your Gmail.",
            "error",
        )
        return render_login_page(
            active_form=expected_role, status_code=401, login_tab="otp", otp_email=email
        )

    if int(account["is_active"] if account["is_active"] is not None else 1) == 0:
        flash("This account is deactivated. Contact the kitchen manager.", "error")
        return render_login_page(
            active_form=expected_role, status_code=403, login_tab="otp", otp_email=email
        )

    if account["role"] != expected_role:
        flash(
            f"Access denied: this account is not registered as a {expected_role}.",
            "error",
        )
        return render_login_page(
            active_form=expected_role, status_code=403, login_tab="otp", otp_email=email
        )

    ok, msg = create_and_send_otp(
        db,
        account,
        expected_role,
        enforce_cooldown=not bool(current_app.config.get("TESTING")),
    )
    if not ok:
        flash(msg, "error")
        return render_login_page(
            active_form=expected_role, status_code=400, login_tab="otp", otp_email=email
        )

    flash(msg, "success")
    return render_login_page(
        active_form=expected_role,
        login_tab="otp",
        otp_email=email,
        otp_sent=True,
    )


@auth_bp.route("/login/otp/verify", methods=["POST"])
def login_otp_verify():
    wait = _enforce_rate_limit("otp_verify", limit=10, window_s=300)
    if wait is not None:
        flash(f"Too many OTP verification attempts. Wait {wait}s.", "error")
        return render_login_page(active_form="customer", status_code=429, login_tab="otp")

    expected_role = (request.form.get("expected_role") or "").strip().lower()
    email = normalize_email(request.form.get("email"))
    otp_code = (request.form.get("otp_code") or "").strip()

    if expected_role not in ("customer", "manager"):
        flash("Invalid portal selection.", "error")
        return render_login_page(active_form="customer", status_code=400, login_tab="otp")

    if not is_valid_email(email):
        flash("Please enter your Gmail address.", "error")
        return render_login_page(
            active_form=expected_role, status_code=400, login_tab="otp", otp_email=email
        )

    db = get_db()
    account = db.execute(
        "SELECT id, username, full_name, email, role, is_active, session_version FROM users WHERE lower(email) = lower(?)",
        (email,),
    ).fetchone()
    if account is None or account["role"] != expected_role:
        flash(f"Access denied: no {expected_role} account matches this Gmail.", "error")
        return render_login_page(
            active_form=expected_role, status_code=403, login_tab="otp", otp_email=email
        )

    ok, msg = verify_user_otp(db, account, expected_role, otp_code)
    if not ok:
        flash(msg, "error")
        return render_login_page(
            active_form=expected_role,
            status_code=401,
            login_tab="otp",
            otp_email=email,
            otp_sent=True,
        )

    _set_authenticated_session(account)
    log_audit(db, account["username"], account["role"], "login_otp", "user", str(account["id"]))
    db.commit()
    flash(f"Welcome back, {account['full_name']}!", "success")
    if account["role"] == "manager":
        return redirect(url_for("manager.manager_dashboard"))
    return redirect(url_for("customer.customer_dashboard"))


@auth_bp.route("/login/google")
def google_oauth_login():
    expected_role = (request.args.get("role") or "customer").strip().lower()
    if expected_role not in ("customer", "manager"):
        expected_role = "customer"
    if not is_google_oauth_configured():
        flash("Sign in with Google OAuth is not configured yet.", "error")
        return redirect(url_for("auth.index"))

    state = secrets.token_urlsafe(24)
    session["oauth_state"] = state
    session["oauth_role"] = expected_role
    redirect_uri = url_for("auth.google_oauth_callback", _external=True)
    return redirect(build_google_auth_url(redirect_uri, state))


@auth_bp.route("/login/google/callback")
def google_oauth_callback():
    state = request.args.get("state") or ""
    code = request.args.get("code") or ""
    expected_state = session.pop("oauth_state", None)
    expected_role = session.pop("oauth_role", "customer")
    if not state or not expected_state or state != expected_state or not code:
        flash("Google OAuth sign-in state mismatch or cancelled.", "error")
        return redirect(url_for("auth.index"))

    try:
        redirect_uri = url_for("auth.google_oauth_callback", _external=True)
        info = exchange_code_for_userinfo(code, redirect_uri)
    except Exception as exc:
        flash(f"Google OAuth error: {exc}", "error")
        return redirect(url_for("auth.index"))

    email = normalize_email(info.get("email"))
    if not info.get("email_verified") or not is_valid_email(email):
        flash("Google account email could not be verified.", "error")
        return redirect(url_for("auth.index"))

    db = get_db()
    account = db.execute(
        "SELECT id, username, full_name, role, is_active, session_version FROM users WHERE lower(email) = lower(?)",
        (email,),
    ).fetchone()
    if account is None:
        flash(
            f"Google account ({email}) is not linked to any member account. Contact the manager or register first.",
            "error",
        )
        return redirect(url_for("auth.index"))
    if int(account["is_active"] if account["is_active"] is not None else 1) == 0:
        flash("This account is deactivated.", "error")
        return redirect(url_for("auth.index"))
    if account["role"] != expected_role:
        flash(f"Access denied: {email} is not registered as a {expected_role}.", "error")
        return redirect(url_for("auth.index"))

    _set_authenticated_session(account)
    log_audit(db, account["username"], account["role"], "login_google_oauth", "user", str(account["id"]))
    db.commit()
    flash(f"Signed in with Google as {account['full_name']}!", "success")
    return redirect(
        url_for("manager.manager_dashboard")
        if account["role"] == "manager"
        else url_for("customer.customer_dashboard")
    )


@auth_bp.route("/forgot-password", methods=["GET", "POST"])
def forgot_password():
    if request.method == "GET":
        return render_template("forgot_password.html", user=get_current_user())

    wait = _enforce_rate_limit("forgot_pw", limit=5, window_s=600)
    if wait is not None:
        flash(f"Too many password reset requests. Wait {wait}s.", "error")
        return render_template("forgot_password.html", user=get_current_user()), 429

    email = normalize_email(request.form.get("email"))
    if not is_valid_email(email):
        flash("Please enter a valid email address.", "error")
        return render_template("forgot_password.html", user=get_current_user()), 400

    db = get_db()
    account = db.execute(
        "SELECT id, username, full_name, email FROM users WHERE lower(email) = lower(?)",
        (email,),
    ).fetchone()
    if account is not None:
        raw_token = secrets.token_urlsafe(32)
        now = int(time.time())
        db.execute("UPDATE password_reset_tokens SET used = 1 WHERE user_id = ? AND used = 0", (account["id"],))
        db.execute(
            """
            INSERT INTO password_reset_tokens (user_id, token_hash, expires_at, used, created_at)
            VALUES (?, ?, ?, 0, ?)
            """,
            (account["id"], generate_password_hash(raw_token), now + 1800, now),
        )
        db.commit()
        reset_link = url_for("auth.reset_password", token=raw_token, email=email, _external=True)
        html = build_email_html(
            "Reset Your Password",
            "Password Recovery",
            f"<p>Hello <strong>{account['full_name']}</strong>, click below to reset your password (valid for 30 minutes):</p>"
            f'<p><a href="{reset_link}" style="background:#012D1D;color:#fff;padding:10px 16px;border-radius:8px;text-decoration:none;font-weight:700;">Reset Password</a></p>',
        )
        send_transactional_email(
            db,
            email,
            "Sonamonir Rannaghor — Password Reset",
            html,
            "password_reset",
            suppress_real_send=bool(current_app.config.get("TESTING") or current_app.config.get("SUPPRESS_REAL_EMAILS")),
        )

    flash("If an account matches that email, password reset instructions have been processed.", "success")
    return redirect(url_for("auth.index"))


@auth_bp.route("/reset-password", methods=["GET", "POST"])
def reset_password():
    email = normalize_email(request.values.get("email"))
    raw_token = (request.values.get("token") or "").strip()

    if request.method == "GET":
        return render_template("reset_password.html", user=get_current_user(), email=email, token=raw_token)

    new_password = request.form.get("password") or ""
    if len(new_password) < 6:
        flash("Password must be at least 6 characters.", "error")
        return render_template("reset_password.html", user=get_current_user(), email=email, token=raw_token), 400

    db = get_db()
    account = db.execute("SELECT id, username, role FROM users WHERE lower(email) = lower(?)", (email,)).fetchone()
    if account is None or not raw_token:
        flash("Invalid or expired password reset link.", "error")
        return render_template("reset_password.html", user=get_current_user(), email=email, token=raw_token), 400

    now = int(time.time())
    tokens = db.execute(
        "SELECT id, token_hash, expires_at FROM password_reset_tokens WHERE user_id = ? AND used = 0 ORDER BY id DESC LIMIT 5",
        (account["id"],),
    ).fetchall()
    matched_id = None
    for row in tokens:
        if now <= int(row["expires_at"]) and check_password_hash(row["token_hash"], raw_token):
            matched_id = row["id"]
            break

    if matched_id is None:
        flash("Invalid or expired password reset link.", "error")
        return render_template("reset_password.html", user=get_current_user(), email=email, token=raw_token), 400

    db.execute("UPDATE password_reset_tokens SET used = 1 WHERE id = ?", (matched_id,))
    db.execute(
        "UPDATE users SET password_hash = ?, session_version = session_version + 1 WHERE id = ?",
        (generate_password_hash(new_password), account["id"]),
    )
    log_audit(db, account["username"], account["role"], "password_reset", "user", str(account["id"]))
    db.commit()
    flash("Password updated! You can now sign in with your new password.", "success")
    return redirect(url_for("auth.index"))


@auth_bp.route("/logout", methods=["POST"])
def logout():
    session.clear()
    flash("You have been logged out.", "success")
    return redirect(url_for("auth.index"))


@auth_bp.route("/logout-all", methods=["POST"])
def logout_all_devices():
    user = get_current_user()
    if user is not None:
        db = get_db()
        db.execute(
            "UPDATE users SET session_version = COALESCE(session_version, 1) + 1 WHERE id = ?",
            (user["id"],),
        )
        log_audit(db, user["username"], user["role"], "logout_all_devices", "user", str(user["id"]))
        db.commit()
    session.clear()
    flash("Logged out from all devices.", "success")
    return redirect(url_for("auth.index"))


@auth_bp.route("/preferences", methods=["POST"])
def update_ui_preferences():
    payload = request.get_json(silent=True) or request.form
    theme = payload.get("theme")
    lang = payload.get("language")
    user = get_current_user()
    db = get_db()
    if theme in ("light", "dark"):
        session["ui_theme"] = theme
        if user is not None:
            db.execute("UPDATE users SET theme = ? WHERE id = ?", (theme, user["id"]))
    if lang in ("en", "bn"):
        session["ui_lang"] = lang
        if user is not None:
            db.execute("UPDATE users SET language = ? WHERE id = ?", (lang, user["id"]))
    db.commit()
    return jsonify({"ok": True, "theme": session.get("ui_theme", "light"), "language": session.get("ui_lang", "en")})


@auth_bp.route("/healthz")
def healthz():
    return jsonify({"status": "ok"}), 200


@auth_bp.route("/manifest.json")
def pwa_manifest():
    return send_from_directory(current_app.static_folder, "manifest.json", mimetype="application/manifest+json")


@auth_bp.route("/sw.js")
def pwa_sw():
    return send_from_directory(current_app.static_folder, "sw.js", mimetype="application/javascript")


@auth_bp.route("/offline")
def offline_page():
    return render_template("offline.html", user=None)
