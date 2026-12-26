import os
from pathlib import Path

from flask import Flask, render_template, session
from werkzeug.middleware.proxy_fix import ProxyFix
from werkzeug.security import generate_password_hash

from assistant import is_gemini_configured, test_gemini_connection
from sheets_sync import (
    DEFAULT_SPREADSHEET_ID,
    fetch_and_sync_from_gsheets,
    push_meal_entry_to_gsheet,
    push_menu_item_to_gsheet,
    seed_from_snapshot_if_empty,
)
from sonamonir.blueprints.auth import auth_bp
from sonamonir.blueprints.customer import customer_bp
from sonamonir.blueprints.manager import manager_bp
from sonamonir.db import DatabaseConnection, get_database_dsn, run_migrations
from sonamonir.helpers import check_csrf_if_enabled, close_db, get_current_user, get_db
from sonamonir.services.google_oauth import is_google_oauth_configured
from sonamonir.utils import get_csrf_token

BASE_DIR = Path(__file__).resolve().parent
DEFAULT_DB_PATH = BASE_DIR / "sonamonir_rannaghor.db"
DEFAULT_SEED_PATH = BASE_DIR / "seed_sheet_data.json"


def _load_dotenv(env_path: Path) -> None:
    """Load simple KEY=VALUE lines from .env without overriding existing env vars."""
    if not env_path.exists():
        return
    for raw_line in env_path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.strip()
        value = value.strip().strip('"').strip("'")
        if key and key not in os.environ:
            os.environ[key] = value


def _seed_defaults(db: DatabaseConnection, seed_path: str | None) -> None:
    """Seed core demo login accounts and initial snapshot data if empty."""
    demo_users = [
        ("customer", "Asha Rahman", os.environ.get("DEMO_CUSTOMER_PASSWORD", "customer123"), "customer"),
        ("manager", "Karim Uddin", os.environ.get("DEMO_MANAGER_PASSWORD", "manager123"), "manager"),
    ]
    for username, full_name, raw_password, role in demo_users:
        existing = db.execute("SELECT id FROM users WHERE username = ?", (username,)).fetchone()
        if existing is None:
            db.execute(
                """
                INSERT INTO users (username, full_name, password_hash, role, is_active)
                VALUES (?, ?, ?, ?, 1)
                """,
                (username, full_name, generate_password_hash(raw_password), role),
            )
    db.commit()

    if seed_path:
        seed_from_snapshot_if_empty(db, Path(seed_path))


def create_app(test_config=None):
    _load_dotenv(BASE_DIR / ".env")
    app = Flask(__name__)
    is_prod = bool(
        os.environ.get("RENDER")
        or os.environ.get("RAILWAY_ENVIRONMENT")
        or os.environ.get("FLASK_ENV") == "production"
    )
    default_db_target = os.environ.get("DATABASE_URL") or os.environ.get(
        "DATABASE_PATH", str(DEFAULT_DB_PATH)
    )

    app.config.from_mapping(
        SECRET_KEY=os.environ.get("FLASK_SECRET_KEY", "sonamonir-rannaghor-dev-secret-key"),
        DATABASE=default_db_target,
        SPREADSHEET_ID=os.environ.get("SONAMONIR_SHEET_ID", DEFAULT_SPREADSHEET_ID),
        SEED_DATA_PATH=str(DEFAULT_SEED_PATH),
        SESSION_COOKIE_HTTPONLY=True,
        SESSION_COOKIE_SAMESITE="Lax",
        SESSION_COOKIE_SECURE=is_prod,
        MAX_CONTENT_LENGTH=8 * 1024 * 1024,
        SYNC_TO_SHEET_ON_EDIT=bool(os.environ.get("SONAMONIR_SHEET_ID")),
        AUTO_SYNC_FROM_SHEET=bool(os.environ.get("SONAMONIR_SHEET_ID")),
        CSRF_ENABLED=True,
        ENABLE_RATE_LIMIT_IN_TESTS=False,
    )
    if test_config:
        if test_config.get("TESTING"):
            if "SYNC_TO_SHEET_ON_EDIT" not in test_config:
                app.config["SYNC_TO_SHEET_ON_EDIT"] = False
            if "AUTO_SYNC_FROM_SHEET" not in test_config:
                app.config["AUTO_SYNC_FROM_SHEET"] = False
            if "CSRF_ENABLED" not in test_config:
                app.config["CSRF_ENABLED"] = False
        app.config.update(test_config)

    app.wsgi_app = ProxyFix(app.wsgi_app, x_for=1, x_proto=1, x_host=1)
    app.teardown_appcontext(close_db)
    app.before_request(check_csrf_if_enabled)

    # Initialize & migrate database safely
    with app.app_context():
        dsn = get_database_dsn(app.config["DATABASE"])
        init_conn = DatabaseConnection(dsn)
        try:
            run_migrations(init_conn, backup_dir=BASE_DIR / "backups")
            _seed_defaults(init_conn, app.config.get("SEED_DATA_PATH"))
        finally:
            init_conn.close()

    # Register blueprints preserving all existing routes
    app.register_blueprint(auth_bp)
    app.register_blueprint(customer_bp)
    app.register_blueprint(manager_bp)

    @app.context_processor
    def inject_global_context():
        user = get_current_user()
        theme = session.get("ui_theme") or (user["theme"] if user and user["theme"] else "light")
        lang = session.get("ui_lang") or (user["language"] if user and user["language"] else "en")
        return {
            "gemini_enabled": is_gemini_configured(get_db()),
            "google_oauth_enabled": is_google_oauth_configured(),
            "csrf_token": get_csrf_token,
            "ui_theme": theme,
            "ui_lang": lang,
        }

    @app.errorhandler(403)
    def forbidden(_error):
        return render_template("403.html", user=get_current_user()), 403

    @app.errorhandler(404)
    def not_found(_error):
        return render_template("403.html", user=get_current_user(), error_code=404), 404

    return app


app = create_app()

__all__ = [
    "app",
    "create_app",
    "fetch_and_sync_from_gsheets",
    "push_meal_entry_to_gsheet",
    "push_menu_item_to_gsheet",
    "test_gemini_connection",
]

if __name__ == "__main__":
    port = int(os.environ.get("PORT", "5000"))
    debug = os.environ.get("FLASK_DEBUG", "0") == "1"
    app.run(host="0.0.0.0", port=port, debug=debug)
