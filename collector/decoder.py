import csv
import math
import struct
from dataclasses import dataclass
from pathlib import Path
from typing import Any

# Tipos Siemens S7-1200 em Big-Endian (>) -> (formato struct, tamanho em bytes)
SIEMENS_STRUCT: dict[str, tuple[str, int]] = {
    "BYTE":  (">B", 1),
    "USINT": (">B", 1),
    "SINT":  (">b", 1),
    "WORD":  (">H", 2),
    "UINT":  (">H", 2),
    "INT":   (">h", 2),
    "DWORD": (">I", 4),
    "UDINT": (">I", 4),
    "DINT":  (">i", 4),
    "REAL":  (">f", 4),
}


def _detect_delimiter(header_line: str) -> str:
    return ";" if header_line.count(";") > header_line.count(",") else ","


def _parse_float(value: str | None) -> float:
    if value is None or value.strip() == "":
        return 0.0
    return float(value.strip().replace(",", "."))


def _parse_bool(value: str | None) -> bool:
    return (value or "").strip().lower() in {"true", "1", "sim", "yes", "s"}


@dataclass(frozen=True)
class FieldSpec:
    name: str
    plc_type: str
    byte_offset: int
    bit_offset: int | None
    unit: str
    deadband: float
    unpacker: struct.Struct | None


@dataclass(frozen=True)
class PlcInfo:
    ip: str
    description: str
    factory: str
    sector: str
    schema: str
    active: bool


class SchemaDecoder:
    def __init__(self, csv_path: Path) -> None:
        self.name = csv_path.stem
        self.fields: list[FieldSpec] = []

        lines = csv_path.read_text(encoding="utf-8-sig").splitlines()
        if not lines:
            raise ValueError(f"Arquivo de tipagem vazio: {csv_path}")

        delim = _detect_delimiter(lines[0])
        reader = csv.DictReader(lines, delimiter=delim)

        max_end = 0
        seen_names: set[str] = set()
        used_bits: set[tuple[int, int]] = set()
        used_bytes: set[int] = set()

        for line_no, row in enumerate(reader, start=2):
            if not row or not any((v or "").strip() for v in row.values()):
                continue

            off_raw = (row.get("offset") or "").strip()
            plc_type = (row.get("type") or row.get("tipo") or "").strip().upper()
            name = (row.get("name") or row.get("nome") or "").strip()
            unit = (row.get("unit") or row.get("unidade") or "").strip()
            deadband = _parse_float(row.get("deadband"))

            if not off_raw or not plc_type or not name:
                raise ValueError(
                    f"{csv_path.name} (linha {line_no}): offset, type e nome são obrigatórios."
                )
            if name in seen_names:
                raise ValueError(f"{csv_path.name} (linha {line_no}): variável duplicada '{name}'.")
            seen_names.add(name)

            if plc_type == "BOOL":
                parts = off_raw.replace(",", ".").split(".")
                if len(parts) != 2:
                    raise ValueError(
                        f"{csv_path.name} (linha {line_no}): BOOL exige offset 'byte.bit' (ex.: 0.0)."
                    )
                byte_off, bit_off = int(parts[0]), int(parts[1])
                if not (0 <= bit_off <= 7):
                    raise ValueError(
                        f"{csv_path.name} (linha {line_no}): bit fora de 0..7 em '{off_raw}'."
                    )
                if (byte_off, bit_off) in used_bits or byte_off in used_bytes:
                    raise ValueError(
                        f"{csv_path.name} (linha {line_no}): sobreposição no offset '{off_raw}'."
                    )
                used_bits.add((byte_off, bit_off))
                max_end = max(max_end, byte_off + 1)
                self.fields.append(
                    FieldSpec(name, "BOOL", byte_off, bit_off, unit, deadband, None)
                )
            else:
                if plc_type not in SIEMENS_STRUCT:
                    raise ValueError(
                        f"{csv_path.name} (linha {line_no}): tipo não suportado '{plc_type}'."
                    )
                byte_off = int(float(off_raw.replace(",", ".")))
                fmt, size = SIEMENS_STRUCT[plc_type]
                for b in range(byte_off, byte_off + size):
                    if b in used_bytes or any(ub == b for ub, _ in used_bits):
                        raise ValueError(
                            f"{csv_path.name} (linha {line_no}): sobreposição no byte {b}."
                        )
                    used_bytes.add(b)
                max_end = max(max_end, byte_off + size)
                self.fields.append(
                    FieldSpec(name, plc_type, byte_off, None, unit, deadband, struct.Struct(fmt))
                )

        if max_end == 0:
            raise ValueError(f"{csv_path.name}: nenhuma variável válida encontrada.")
        self.size = max_end

    def decode(self, payload: bytes) -> dict[str, Any]:
        if len(payload) != self.size:
            raise ValueError(f"Esperado {self.size} bytes, recebido {len(payload)} bytes.")

        result: dict[str, Any] = {}
        for f in self.fields:
            if f.plc_type == "BOOL":
                result[f.name] = bool((payload[f.byte_offset] >> f.bit_offset) & 1)
            else:
                val = f.unpacker.unpack_from(payload, f.byte_offset)[0]
                if f.plc_type == "REAL":
                    if not math.isfinite(val):
                        raise ValueError(
                            f"REAL inválido ({val}) em '{f.name}' — possível desalinhamento de bytes."
                        )
                    val = round(val, 4)
                result[f.name] = val
        return result

    def filter_changes(
        self, last_saved: dict[str, Any], current: dict[str, Any]
    ) -> list[tuple[str, Any, str]]:
        """
        Regra única de deadband:
        - deadband <= 0: somente tempo real (nunca grava no banco).
        - deadband > 0: grava na 1ª leitura e quando |atual - último_salvo| >= deadband.
        """
        changes: list[tuple[str, Any, str]] = []
        for f in self.fields:
            if f.deadband <= 0:
                continue
            new_val = current[f.name]
            old_val = last_saved.get(f.name)
            if old_val is None or abs(float(new_val) - float(old_val)) >= (f.deadband - 1e-9):
                changes.append((f.name, new_val, f.plc_type))
        return changes


def load_schemas(tipagens_dir: Path) -> dict[str, SchemaDecoder]:
    schemas: dict[str, SchemaDecoder] = {}
    for csv_file in sorted(tipagens_dir.glob("*.csv")):
        dec = SchemaDecoder(csv_file)
        schemas[dec.name] = dec
    if not schemas:
        raise FileNotFoundError(f"Nenhum CSV de tipagem encontrado em {tipagens_dir}")
    return schemas


def load_plcs(mapa_dir: Path, schemas: dict[str, SchemaDecoder]) -> dict[str, PlcInfo]:
    plcs: dict[str, PlcInfo] = {}
    csv_files = sorted(mapa_dir.glob("*.csv"))
    if not csv_files:
        raise FileNotFoundError(f"Nenhum CSV de mapa encontrado em {mapa_dir}")

    for csv_file in csv_files:
        lines = csv_file.read_text(encoding="utf-8-sig").splitlines()
        if not lines:
            continue
        delim = _detect_delimiter(lines[0])
        reader = csv.DictReader(lines, delimiter=delim)

        for line_no, row in enumerate(reader, start=2):
            if not row or not any((v or "").strip() for v in row.values()):
                continue
            ip = (row.get("ip") or "").strip()
            schema = (row.get("schema") or "").strip()
            if not ip:
                continue
            if ip in plcs:
                raise ValueError(f"{csv_file.name} (linha {line_no}): IP duplicado '{ip}'.")
            if schema not in schemas:
                raise ValueError(
                    f"{csv_file.name} (linha {line_no}): schema '{schema}' não existe em schemas/tipagens/."
                )

            plcs[ip] = PlcInfo(
                ip=ip,
                description=(row.get("description") or row.get("nome") or ip).strip(),
                factory=(row.get("factory") or "").strip(),
                sector=(row.get("setor") or row.get("sector") or "").strip(),
                schema=schema,
                active=_parse_bool(row.get("active") or row.get("ativo")),
            )
    return plcs