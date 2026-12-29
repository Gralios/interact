import logging
from pathlib import Path
from urllib.parse import unquote

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse, RedirectResponse
from fastapi.staticfiles import StaticFiles

from web.routes import api, auth, pages
from web.routes.auth import get_current_user

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(message)s",
    datefmt="%H:%M:%S",
)

BASE_DIR = Path(__file__).resolve().parent
app = FastAPI(title="Interact Web")

# Única pasta pública: bibliotecas e helpers comuns
app.mount("/shared", StaticFiles(directory=BASE_DIR / "shared"), name="shared")

PUBLIC_PATHS = {"/login", "/api/login", "/api/logout", "/logout", "/favicon.ico"}


def _is_public_login_asset(path: str) -> bool:
    decoded = unquote(path)
    if not decoded.startswith("/page-assets/login/"):
        return False
    return ".." not in decoded.split("/") and "\\" not in decoded


@app.middleware("http")
async def auth_gate(request: Request, call_next):
    path = request.url.path

    if (
        path in PUBLIC_PATHS
        or path.startswith("/shared/")
        or _is_public_login_asset(path)
    ):
        return await call_next(request)

    if not get_current_user(request):
        if path.startswith("/api/") or path.startswith("/page-assets/"):
            return JSONResponse({"detail": "Não autenticado."}, status_code=401)
        return RedirectResponse("/login", status_code=303)

    return await call_next(request)


@app.get("/")
def root():
    return RedirectResponse("/parque", status_code=303)


app.include_router(auth.router)
app.include_router(pages.router)
app.include_router(api.router)