from pathlib import Path
from urllib.parse import unquote

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import FileResponse, RedirectResponse

from web.routes.auth import get_current_user
from web.routes.registry import (
    PAGES_DIR,
    SAFE_NAME_RE,
    get_machine,
    resolve_machine_page,
)

router = APIRouter()
NO_CACHE = {"Cache-Control": "no-store"}

ALLOWED_ASSETS = {
    ".css": "text/css",
    ".js": "application/javascript",
    ".mjs": "application/javascript",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".ico": "image/x-icon",
    ".glb": "model/gltf-binary",
    ".gltf": "model/gltf+json",
    ".json": "application/json",
    ".woff2": "font/woff2",
}


def _safe_rel_parts(raw_path: str) -> list[str] | None:
    decoded = unquote(raw_path)
    if not decoded or decoded.startswith("/") or "\\" in decoded:
        return None
    parts = decoded.split("/")
    if any(p in ("", ".", "..") for p in parts):
        return None
    return parts


@router.get("/login")
def login_page(request: Request):
    if get_current_user(request):
        return RedirectResponse("/parque", status_code=303)
    return FileResponse(PAGES_DIR / "login" / "index.html", headers=NO_CACHE)


@router.get("/parque")
def parque_page():
    return FileResponse(PAGES_DIR / "parque" / "index.html", headers=NO_CACHE)


@router.get("/fabrica/{factory_id}")
def fabrica_page(factory_id: str):
    if not SAFE_NAME_RE.match(factory_id):
        raise HTTPException(status_code=404, detail="Fábrica inválida.")
    target = (PAGES_DIR / "fabrica" / factory_id / "index.html").resolve()
    if not target.is_relative_to(PAGES_DIR) or not target.is_file():
        raise HTTPException(status_code=404, detail="Fábrica não cadastrada.")
    return FileResponse(target, headers=NO_CACHE)


@router.get("/maquina/{slug}")
def maquina_page(slug: str):
    machine = get_machine(slug)
    if not machine:
        raise HTTPException(status_code=404, detail="Máquina não encontrada no IPs.csv.")
    _, html_path = resolve_machine_page(machine["view"])
    if not html_path.is_file():
        raise HTTPException(status_code=404, detail="View da máquina não encontrada.")
    return FileResponse(html_path, headers=NO_CACHE)


@router.get("/page-assets/{asset_path:path}")
def page_asset(asset_path: str, request: Request):
    parts = _safe_rel_parts(asset_path)
    if not parts:
        raise HTTPException(status_code=403, detail="Caminho inválido.")

    if parts[0] != "login" and not get_current_user(request):
        raise HTTPException(status_code=401, detail="Não autenticado.")

    target = (PAGES_DIR.joinpath(*parts)).resolve()
    if not target.is_relative_to(PAGES_DIR):
        raise HTTPException(status_code=403, detail="Acesso negado.")

    ext = target.suffix.lower()
    if not target.is_file() or ext not in ALLOWED_ASSETS:
        raise HTTPException(status_code=404, detail="Arquivo não encontrado.")

    cache_hdr = "public, max-age=300" if parts[0] == "login" else "private, no-cache"
    return FileResponse(target, media_type=ALLOWED_ASSETS[ext], headers={"Cache-Control": cache_hdr})