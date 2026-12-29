import csv
import hashlib
import hmac
import logging
import os
import secrets
import time
from pathlib import Path

from fastapi import APIRouter, Request, Response, WebSocket
from fastapi.responses import JSONResponse, RedirectResponse
from pydantic import BaseModel

log = logging.getLogger("interact.auth")
router = APIRouter()

COOKIE_NAME = "interact_session"
SESSION_TTL_S = 8 * 3600
COOKIE_SECURE = os.getenv("INTERACT_COOKIE_SECURE", "false").lower() == "true"

USERS_CSV = Path(__file__).resolve().parent.parent / "pages" / "login" / "users.csv"

# Sessões em memória (exige uvicorn com 1 worker)
ACTIVE_SESSIONS: dict[str, dict] = {}
_users_mtime: float | None = None
_users_cache: dict[str, dict] = {}


class LoginPayload(BaseModel):
    username: str
    password: str


def verify_password(password: str, stored_hash: str) -> bool:
    try:
        algo, n_s, r_s, p_s, salt_hex, dk_hex = stored_hash.strip().split("$")
        if algo != "scrypt":
            return False
        salt = bytes.fromhex(salt_hex)
        expected = bytes.fromhex(dk_hex)
        actual = hashlib.scrypt(
            password.encode("utf-8"),
            salt=salt,
            n=int(n_s),
            r=int(r_s),
            p=int(p_s),
            dklen=len(expected),
        )
        return hmac.compare_digest(actual, expected)
    except (ValueError, TypeError):
        return False


def _load_users_if_changed() -> dict[str, dict]:
    global _users_mtime, _users_cache
    if not USERS_CSV.is_file():
        log.error("Arquivo de usuários não encontrado: %s", USERS_CSV)
        return {}

    mtime = USERS_CSV.stat().st_mtime
    if _users_mtime == mtime:
        return _users_cache

    users: dict[str, dict] = {}
    with USERS_CSV.open("r", encoding="utf-8-sig", newline="") as f:
        for row in csv.DictReader(f):
            username = (row.get("username") or "").strip()
            pw_hash = (row.get("password_hash") or "").strip()
            if not username or username.startswith("#") or not pw_hash:
                continue
            active = (row.get("active") or "true").strip().lower() in {"1", "true", "sim", "yes"}
            users[username.lower()] = {
                "username": username,
                "password_hash": pw_hash,
                "role": (row.get("role") or "viewer").strip(),
                "active": active,
            }

    _users_cache = users
    _users_mtime = mtime
    return _users_cache


def _prune_expired() -> None:
    now = time.time()
    for tok in [t for t, info in ACTIVE_SESSIONS.items() if info["exp"] <= now]:
        ACTIVE_SESSIONS.pop(tok, None)


def _validate_token(token: str | None) -> dict | None:
    if not token:
        return None
    session = ACTIVE_SESSIONS.get(token)
    if not session:
        return None
    if session["exp"] <= time.time():
        ACTIVE_SESSIONS.pop(token, None)
        return None
    return session


def get_current_user(request: Request) -> dict | None:
    return _validate_token(request.cookies.get(COOKIE_NAME))


def get_ws_user(websocket: WebSocket) -> dict | None:
    return _validate_token(websocket.cookies.get(COOKIE_NAME))


def _revoke_cookie(request: Request, response: Response) -> None:
    token = request.cookies.get(COOKIE_NAME)
    if token:
        ACTIVE_SESSIONS.pop(token, None)
    response.delete_cookie(key=COOKIE_NAME, path="/")


@router.post("/api/login")
def login(payload: LoginPayload, response: Response):
    _prune_expired()
    users = _load_users_if_changed()
    account = users.get(payload.username.strip().lower())

    if not account or not account["active"] or not verify_password(payload.password, account["password_hash"]):
        return JSONResponse({"detail": "Usuário ou senha inválidos."}, status_code=401)

    token = secrets.token_urlsafe(32)
    ACTIVE_SESSIONS[token] = {
        "username": account["username"],
        "role": account["role"],
        "exp": time.time() + SESSION_TTL_S,
    }

    response.set_cookie(
        key=COOKIE_NAME,
        value=token,
        max_age=SESSION_TTL_S,
        httponly=True,
        samesite="lax",
        secure=COOKIE_SECURE,
        path="/",
    )
    return {"ok": True, "user": account["username"], "redirect": "/parque"}


@router.post("/api/logout")
def api_logout(request: Request, response: Response):
    _revoke_cookie(request, response)
    return {"ok": True, "redirect": "/login"}


@router.get("/logout")
def logout_redirect(request: Request):
    resp = RedirectResponse("/login", status_code=303)
    _revoke_cookie(request, resp)
    return resp