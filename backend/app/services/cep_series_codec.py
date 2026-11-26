"""Lossless per-variable CEP persistence, compatible with legacy JSON records.

PostgreSQL limits the size of a single JSONB container. Compress each variable
before placing it in the container, retaining independent server-side lookup.
The public API continues to return the original, uncompressed schema.
"""
from __future__ import annotations

import base64
import zlib

from app.schemas.cep_analysis import CepVariableSeries

_FORMAT = "cep-series-zlib-v1"


def encode_series(series: CepVariableSeries) -> dict[str, str]:
    raw = series.model_dump_json().encode("utf-8")
    return {"format": _FORMAT, "data": base64.b64encode(zlib.compress(raw, level=1)).decode("ascii")}


def decode_series(payload: dict) -> CepVariableSeries:
    if "format" not in payload:
        return CepVariableSeries.model_validate(payload)
    if payload["format"] != _FORMAT:
        raise ValueError("Unsupported CEP series persistence format")
    raw = zlib.decompress(base64.b64decode(payload["data"], validate=True))
    return CepVariableSeries.model_validate_json(raw)
