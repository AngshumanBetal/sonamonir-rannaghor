import json
import os
import urllib.error
import urllib.parse
import urllib.request


def get_google_oauth_config() -> tuple[str, str]:
    client_id = (os.environ.get("GOOGLE_OAUTH_CLIENT_ID") or "").strip()
    client_secret = (os.environ.get("GOOGLE_OAUTH_CLIENT_SECRET") or "").strip()
    return client_id, client_secret


def is_google_oauth_configured() -> bool:
    cid, csec = get_google_oauth_config()
    return bool(cid and csec)


def build_google_auth_url(redirect_uri: str, state: str) -> str:
    client_id, _ = get_google_oauth_config()
    params = urllib.parse.urlencode(
        {
            "client_id": client_id,
            "redirect_uri": redirect_uri,
            "response_type": "code",
            "scope": "openid email profile",
            "state": state,
            "access_type": "online",
            "prompt": "select_account",
        }
    )
    return f"https://accounts.google.com/o/oauth2/v2/auth?{params}"


def exchange_code_for_userinfo(code: str, redirect_uri: str) -> dict:
    client_id, client_secret = get_google_oauth_config()
    token_data = urllib.parse.urlencode(
        {
            "code": code,
            "client_id": client_id,
            "client_secret": client_secret,
            "redirect_uri": redirect_uri,
            "grant_type": "authorization_code",
        }
    ).encode("utf-8")

    token_req = urllib.request.Request(
        "https://oauth2.googleapis.com/token",
        data=token_data,
        headers={"Content-Type": "application/x-www-form-urlencoded"},
        method="POST",
    )
    with urllib.request.urlopen(token_req, timeout=15) as resp:
        tokens = json.loads(resp.read().decode("utf-8"))
    access_token = tokens.get("access_token")
    if not access_token:
        raise RuntimeError("Missing access_token in Google OAuth response.")

    info_req = urllib.request.Request(
        "https://openidconnect.googleapis.com/v1/userinfo",
        headers={"Authorization": f"Bearer {access_token}"},
        method="GET",
    )
    with urllib.request.urlopen(info_req, timeout=15) as resp:
        return json.loads(resp.read().decode("utf-8"))
