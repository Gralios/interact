import asyncio
from datetime import datetime, timezone

from fastapi import APIRouter, HTTPException, Request, WebSocket, WebSocketDisconnect

from web.routes.auth import get_current_user, get_ws_user
from web.routes.registry import get_all_machines, get_machine, resolve_machine_page

router = APIRouter()


@router.get("/api/me")
def me(request: Request):
    user = get_current_user(request)
    if not user:
        raise HTTPException(status_code=401, detail="Não autenticado.")
    return {"username": user["username"], "role": user["role"]}


@router.get("/api/maquinas")
def list_maquinas(factory: str | None = None):
    return {"machines": get_all_machines(factory_id=factory)}


@router.get("/api/maquina/{slug}/meta")
def maquina_meta(slug: str):
    machine = get_machine(slug)
    if not machine:
        raise HTTPException(status_code=404, detail="Máquina não encontrada no IPs.csv.")
    resolved_view, _ = resolve_machine_page(machine["view"])
    return {**machine, "resolved_view": resolved_view}


@router.websocket("/ws/ping")
async def ws_ping(websocket: WebSocket):
    user = get_ws_user(websocket)
    if not user:
        await websocket.close(code=1008)
        return

    await websocket.accept()
    try:
        while True:
            await websocket.send_json({
                "ok": True,
                "user": user["username"],
                "ts": datetime.now(timezone.utc).isoformat(),
            })
            await asyncio.sleep(2.0)
    except WebSocketDisconnect:
        pass