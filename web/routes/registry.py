import csv
import re
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent.parent.parent  # Interact/
IPS_CSV = BASE_DIR / "schemas" / "map" / "IPs.csv"
PAGES_DIR = (BASE_DIR / "web" / "pages").resolve()

SAFE_NAME_RE = re.compile(r"^[A-Za-z0-9_-]+$")

_cache_mtime: float | None = None
_by_key: dict[str, dict] = {}
_all_rows: list[dict] = []


def _parse_bool(val: str | None) -> bool:
    if val is None:
        return False
    return val.strip().lower() in {"1", "true", "sim", "yes", "on"}


def _load_ips_if_changed() -> None:
    global _cache_mtime, _by_key, _all_rows
    if not IPS_CSV.is_file():
        _by_key = {}
        _all_rows = []
        _cache_mtime = None
        return

    mtime = IPS_CSV.stat().st_mtime
    if _cache_mtime == mtime:
        return

    by_key: dict[str, dict] = {}
    rows: list[dict] = []

    with IPS_CSV.open("r", encoding="utf-8-sig", newline="") as f:
        for raw in csv.DictReader(f):
            ip = (raw.get("ip") or "").strip()
            if not ip or ip.startswith("#"):
                continue

            schema = (raw.get("schema") or "").strip()
            slug = (raw.get("slug") or "").strip() or ip
            nome = (raw.get("nome") or "").strip() or slug
            view = (raw.get("view") or "").strip() or schema or "_padrao"
            factory = (raw.get("factory") or "").strip()
            setor = (raw.get("setor") or "").strip()
            active = _parse_bool(raw.get("active", "true"))

            entry = {
                "ip": ip,
                "slug": slug,
                "nome": nome,
                "factory": factory,
                "setor": setor,
                "schema": schema,
                "view": view,
                "active": active,
            }
            rows.append(entry)
            by_key[ip.lower()] = entry
            by_key[slug.lower()] = entry

    _by_key = by_key
    _all_rows = rows
    _cache_mtime = mtime


def get_all_machines(factory_id: str | None = None, only_active: bool = False) -> list[dict]:
    _load_ips_if_changed()
    result = _all_rows
    if factory_id is not None:
        fid = factory_id.strip().lower()
        result = [m for m in result if m["factory"].lower() == fid]
    if only_active:
        result = [m for m in result if m["active"]]
    return result


def get_machine(slug_or_ip: str) -> dict | None:
    _load_ips_if_changed()
    return _by_key.get(slug_or_ip.strip().lower())


def resolve_machine_page(view: str) -> tuple[str, Path]:
    if SAFE_NAME_RE.match(view):
        candidate_dir = (PAGES_DIR / "maquina" / view).resolve()
        candidate_html = candidate_dir / "index.html"
        if candidate_dir.is_relative_to(PAGES_DIR) and candidate_html.is_file():
            return view, candidate_html

    fallback_html = (PAGES_DIR / "maquina" / "_padrao" / "index.html").resolve()
    return "_padrao", fallback_html