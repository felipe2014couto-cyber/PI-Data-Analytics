"""CEP data provider backed exclusively by the TimescaleDB hypertable."""
from __future__ import annotations

import asyncio
from datetime import UTC, datetime

from sqlalchemy import text
from sqlalchemy.orm import Session

from app.integrations.pi.provider import (
    PiDataProvider,
    PiPoint,
    PiRecordedValues,
    PiValue,
)
from app.schemas.cep_analysis import MaterializedTag


_NUMERIC_TYPES = frozenset(("double", "float", "int"))


class TimescaleCepProvider(PiDataProvider):
    """Adapt persisted PI samples to the CEP provider contract.

    ``resolve_point`` only resolves the local catalog; it never contacts PI.
    """

    def __init__(self, db: Session, tags: list[MaterializedTag], session_factory=None) -> None:
        self.db = db
        self.session_factory = session_factory
        self._by_path: dict[str, int] = {}
        self._by_web_id: dict[str, int] = {}
        for item in tags:
            row = db.execute(
                text("SELECT id, pi_web_id FROM pi_tags WHERE pi_server = :server AND pi_tag_name = :name"),
                {"server": item.pi_server, "name": item.pi_tag_name},
            ).mappings().first()
            if row is None:
                continue
            self._by_path[f"\\\\{item.pi_server}\\{item.pi_tag_name}"] = int(row["id"])
            if row["pi_web_id"]:
                self._by_web_id[str(row["pi_web_id"])] = int(row["id"])
            self._by_web_id[f"db:{int(row['id'])}"] = int(row["id"])

    async def ping(self) -> None:
        return None

    async def resolve_point(self, path: str) -> PiPoint | None:
        tag_id = self._by_path.get(path)
        if tag_id is None:
            return None
        return PiPoint(web_id=f"db:{tag_id}", name=path.rsplit("\\", 1)[-1])

    def _values(
        self,
        web_id: str,
        start: datetime,
        end: datetime,
        max_count: int | None,
        *,
        include_seed: bool = False,
    ) -> list[PiValue]:
        if start > end:
            start, end = end, start
        tag_id = self._by_web_id.get(web_id)
        if tag_id is None:
            return []

        start_utc = start.astimezone(UTC)
        end_utc = end.astimezone(UTC)

        query = """
            SELECT ts, value_double, value_boolean, value_text, value_type,
                   good, questionable, substituted
            FROM pi_samples_timescale
            WHERE tag_id = :tag_id AND source_mode = 'RECORDED'
              AND ts >= :start AND ts < :end
            ORDER BY ts ASC
        """
        params = {"tag_id": tag_id, "start": start_utc, "end": end_utc}
        if max_count is not None:
            query += " LIMIT :max_count"
            params["max_count"] = max_count

        seed_query = """
            SELECT ts, value_double, value_boolean, value_text, value_type,
                   good, questionable, substituted
            FROM pi_samples_timescale
            WHERE tag_id = :tag_id AND source_mode = 'RECORDED'
              AND ts < :start
            ORDER BY ts DESC
            LIMIT 1
        """
        seed_params = {"tag_id": tag_id, "start": start_utc}

        seed_row = None
        if self.session_factory is not None:
            with self.session_factory() as session:
                rows = session.execute(text(query), params).all()
                if include_seed:
                    seed_row = session.execute(text(seed_query), seed_params).first()
        else:
            rows = self.db.execute(text(query), params).all()
            if include_seed:
                seed_row = self.db.execute(text(seed_query), seed_params).first()

        all_rows = ([seed_row] + rows) if seed_row is not None else rows
        values: list[PiValue] = []
        append = values.append
        numeric_types = _NUMERIC_TYPES
        fromisoformat = datetime.fromisoformat
        utc = UTC
        for ts, v_dbl, v_bool, v_txt, v_type, good, questionable, substituted in all_rows:
            value = v_dbl if v_type in numeric_types else (v_bool if v_type == "boolean" else v_txt)
            if type(ts) is str:
                ts = fromisoformat(ts)
            if ts.tzinfo is None:
                ts = ts.replace(tzinfo=utc)
            append(PiValue(timestamp=ts, value=value, good=bool(good), questionable=bool(questionable), substituted=bool(substituted)))
        return values

    async def get_recorded_values(self, web_id: str, start_time: datetime, end_time: datetime, max_count: int | None = None) -> PiRecordedValues:
        values = await asyncio.to_thread(self._values, web_id, start_time, end_time, max_count, include_seed=False) if self.session_factory else self._values(web_id, start_time, end_time, max_count, include_seed=False)
        return PiRecordedValues(web_id=web_id, values=values)

    async def get_recorded_values_boundary(
        self,
        web_id: str,
        start_time: datetime,
        end_time: datetime,
        *,
        boundary_type: str,
        max_count: int | None = None,
    ) -> PiRecordedValues:
        include_seed = (boundary_type == "Outside")
        values = await asyncio.to_thread(self._values, web_id, start_time, end_time, max_count, include_seed=include_seed) if self.session_factory else self._values(web_id, start_time, end_time, max_count, include_seed=include_seed)
        return PiRecordedValues(web_id=web_id, values=values)
