import asyncio
import logging
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from collector.decoder import PlcInfo, SchemaDecoder, load_plcs, load_schemas

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(message)s",
    datefmt="%H:%M:%S",
)
log = logging.getLogger("interact.collector")

BASE_DIR = Path(__file__).resolve().parent.parent
MAPA_DIR = BASE_DIR / "schemas" / "map"
TIPAGENS_DIR = BASE_DIR / "schemas" / "types"

HOST = "0.0.0.0"
PORT = 5000
READ_TIMEOUT_S = 5.0

SCHEMAS: dict[str, SchemaDecoder] = {}
PLCS: dict[str, PlcInfo] = {}
LIVE_STATE: dict[str, dict[str, Any]] = {}
ACTIVE_TASKS: dict[str, asyncio.Task[None]] = {}


def load_config() -> None:
    SCHEMAS.clear()
    PLCS.clear()

    SCHEMAS.update(load_schemas(TIPAGENS_DIR))
    for name, dec in SCHEMAS.items():
        log.info("Tipagem carregada: %s (%d bytes, %d variáveis)", name, dec.size, len(dec.fields))

    PLCS.update(load_plcs(MAPA_DIR, SCHEMAS))
    ativos = sum(1 for p in PLCS.values() if p.active)
    log.info("Mapa carregado: %d CLPs cadastrados (%d ativos)", len(PLCS), ativos)


async def handle_plc(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
    ip, remote_port = writer.get_extra_info("peername")
    plc = PLCS.get(ip)

    if plc is None:
        log.warning("RECUSADO | IP não cadastrado: %s:%d", ip, remote_port)
        writer.close()
        await writer.wait_closed()
        return

    if not plc.active:
        log.info("IGNORADO | %s (%s) está com active=false no mapa", plc.description, ip)
        writer.close()
        await writer.wait_closed()
        return

    # Se o mesmo CLP reconectar antes do timeout antigo expirar, substitui o socket anterior
    old_task = ACTIVE_TASKS.get(ip)
    if old_task and not old_task.done():
        old_task.cancel()

    current_task = asyncio.current_task()
    if current_task is not None:
        ACTIVE_TASKS[ip] = current_task

    decoder = SCHEMAS[plc.schema]
    last_saved: dict[str, Any] = {}

    log.info(
        "ONLINE  | %s | %s (F%s - %s) | schema=%s (%dB)",
        ip,
        plc.description,
        plc.factory,
        plc.sector,
        decoder.name,
        decoder.size,
    )

    try:
        while True:
            raw = await asyncio.wait_for(reader.readexactly(decoder.size), timeout=READ_TIMEOUT_S)
            now_utc = datetime.now(timezone.utc)

            data = decoder.decode(raw)

            # 1. Memória quente (todas as 24 variáveis em tempo real para o painel Web/3D)
            LIVE_STATE[ip] = {
                "online": True,
                "description": plc.description,
                "factory": plc.factory,
                "sector": plc.sector,
                "updated_at": now_utc.isoformat(),
                "values": data,
            }

            # 2. Filtro de histórico (só variáveis com deadband > 0 que realmente variaram)
            changes = decoder.filter_changes(last_saved, data)
            if changes:
                for tag, val, _ in changes:
                    last_saved[tag] = val

                # TODO Fase 2: colocar (now_utc, ip, changes) na fila assíncrona do TimescaleDB
                resumo = ", ".join(f"{tag}={val}" for tag, val, _ in changes)
                log.info("DB_QUEUE | %s (%s) | %d tags -> %s", ip, plc.description, len(changes), resumo)

    except asyncio.TimeoutError:
        log.warning("OFFLINE | %s (%s) — sem pacotes há %.0fs", ip, plc.description, READ_TIMEOUT_S)
    except asyncio.IncompleteReadError:
        log.warning("OFFLINE | %s (%s) — conexão fechada pelo CLP", ip, plc.description)
    except ValueError as err:
        log.error("ERRO    | %s (%s) — %s (derrubando socket)", ip, plc.description, err)
    except asyncio.CancelledError:
        log.info("RECONEX | %s (%s) — substituindo conexão antiga", ip, plc.description)
    finally:
        if ip in LIVE_STATE:
            LIVE_STATE[ip]["online"] = False
        if ACTIVE_TASKS.get(ip) is current_task:
            ACTIVE_TASKS.pop(ip, None)
        writer.close()
        await writer.wait_closed()


async def main() -> None:
    load_config()
    server = await asyncio.start_server(handle_plc, HOST, PORT)
    log.info("Coletor Interact escutando em %s:%d (TCP bruto)", HOST, PORT)
    async with server:
        await server.serve_forever()


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        log.info("Coletor encerrado pelo usuário.")