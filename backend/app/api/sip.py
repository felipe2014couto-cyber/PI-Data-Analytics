"""Catalog of SIP Oracle SELECT sources and read-only database tables."""
from datetime import datetime, timezone
import hashlib
import json
from typing import Optional

from fastapi import APIRouter, Depends, Query, status
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api.deps import get_db_session, require_admin
from app.core.exceptions import InvalidEquipmentError, InvalidSectionError, InvalidVariableTypeError, NotFoundError, ValidationError
from app.models import Equipment, Section, SipSource, SipDatabaseTag, SipReloadJob, VariableType
from app.schemas.sip import (
    DEFAULT_TABLE_ROW_LIMIT,
    MAX_TABLE_ROW_LIMIT,
    SipColumnsRequest,
    SipColumnsResponse,
    SipDatabaseTagCreate,
    SipDatabaseTagResponse,
    SipSourceCreate,
    SipSourceResponse,
    SipSourceUpdate,
    SipTableRowsResponse,
    SipTableValidateRequest,
    SipTableValidateResponse,
)
from app.services.sip_oracle_service import (
    SipOracleService,
    get_cached_table_rows,
    invalidate_table_cache,
    set_cached_table_rows,
    uses_period_binds,
    validated_select,
)

router = APIRouter(prefix="/sip", tags=["sip"])


def _references(
    db: Session,
    equipment_id: int,
    section_id: int | None,
    variable_type_id: int | None = None,
) -> None:
    if db.get(Equipment, equipment_id) is None:
        raise InvalidEquipmentError()
    if variable_type_id is not None and db.get(VariableType, variable_type_id) is None:
        raise InvalidVariableTypeError()
    if section_id is not None:
        section = db.get(Section, section_id)
        if section is None or section.equipment_id != equipment_id:
            raise InvalidSectionError("A seção deve pertencer ao equipamento informado.")


def _parse_cached_columns(raw: str | None) -> list[str]:
    if not raw:
        return []
    try:
        parsed = json.loads(raw)
        return [str(item) for item in parsed] if isinstance(parsed, list) else []
    except (ValueError, TypeError):
        return []


def _serialize_database_tag(tag: SipDatabaseTag) -> SipDatabaseTagResponse:
    return SipDatabaseTagResponse(
        id=tag.id,
        equipment_id=tag.equipment_id,
        section_id=tag.section_id,
        variable_type_id=tag.variable_type_id,
        name=tag.name,
        description=tag.description,
        sql_text=tag.sql_text,
        value_column=tag.value_column,
        date_column=tag.date_column,
        default_row_limit=tag.default_row_limit or DEFAULT_TABLE_ROW_LIMIT,
        active=tag.active,
        columns=_parse_cached_columns(tag.cached_columns),
        uses_period_binds=uses_period_binds(tag.sql_text),
        last_validated_at=tag.last_validated_at,
        created_at=tag.created_at,
        updated_at=tag.updated_at,
    )


def _match_column_name(columns: list[str], target: str | None) -> str | None:
    cleaned = (target or "").strip()
    if not cleaned:
        return None
    for col in columns:
        if col.upper() == cleaned.upper():
            return col
    return cleaned


def _columns(sql: str) -> list[str]:
    return SipOracleService().inspect_columns(validated_select(sql))


def _validate_columns(sql: str, timestamp_column: str, value_column: str) -> str:
    safe_sql = validated_select(sql)
    columns = {name.upper() for name in _columns(safe_sql)}
    if timestamp_column.upper() not in columns or value_column.upper() not in columns or timestamp_column.upper() == value_column.upper():
        raise ValidationError("Escolha colunas distintas de Timestamp e Value retornadas pelo SQL.")
    return safe_sql


@router.post("/columns", response_model=SipColumnsResponse, dependencies=[Depends(require_admin)])
def inspect_sip_columns(payload: SipColumnsRequest) -> SipColumnsResponse:
    return SipColumnsResponse(columns=_columns(payload.sql_text))


@router.get("/sources", response_model=list[SipSourceResponse])
def list_sip_sources(db: Session = Depends(get_db_session)):
    return db.scalars(select(SipSource).order_by(SipSource.name, SipSource.id)).all()


@router.post("/sources", response_model=SipSourceResponse, status_code=status.HTTP_201_CREATED, dependencies=[Depends(require_admin)])
def create_sip_source(payload: SipSourceCreate, db: Session = Depends(get_db_session)):
    _references(db, payload.equipment_id, payload.section_id, payload.variable_type_id)
    values = payload.model_dump()
    values["sql_text"] = _validate_columns(payload.sql_text, payload.timestamp_column, payload.value_column)
    source = SipSource(**values)
    db.add(source)
    db.commit()
    db.refresh(source)
    return source


@router.put("/sources/{source_id}", response_model=SipSourceResponse, dependencies=[Depends(require_admin)])
def update_sip_source(source_id: int, payload: SipSourceUpdate, db: Session = Depends(get_db_session)):
    source = db.get(SipSource, source_id)
    if source is None:
        raise NotFoundError("Fonte SIP não encontrada.")
    values = payload.model_dump(exclude_unset=True)
    merged = {key: values.get(key, getattr(source, key)) for key in ("equipment_id", "section_id", "variable_type_id", "sql_text", "timestamp_column", "value_column")}
    _references(db, merged["equipment_id"], merged["section_id"], merged["variable_type_id"])
    if any(key in values for key in ("sql_text", "timestamp_column", "value_column")):
        values["sql_text"] = _validate_columns(merged["sql_text"], merged["timestamp_column"], merged["value_column"])
    for key, value in values.items():
        setattr(source, key, value)
    db.commit()
    db.refresh(source)
    return source


@router.delete("/sources/{source_id}", status_code=status.HTTP_204_NO_CONTENT, dependencies=[Depends(require_admin)])
def delete_sip_source(source_id: int, db: Session = Depends(get_db_session)):
    source = db.get(SipSource, source_id)
    if source is None:
        raise NotFoundError("Fonte SIP não encontrada.")
    if db.scalar(select(SipReloadJob.id).where(SipReloadJob.source_id == source_id).limit(1)) is not None:
        raise ValidationError("Remova primeiro os registros de recarga SIP desta consulta.")
    db.delete(source)
    db.commit()


@router.post("/database-tags/validate", response_model=SipTableValidateResponse, dependencies=[Depends(require_admin)])
def validate_database_table(payload: SipTableValidateRequest) -> SipTableValidateResponse:
    result = SipOracleService().validate_table_sql(
        payload.sql_text,
        date_column=payload.date_column,
        preview_limit=payload.preview_limit,
    )
    return SipTableValidateResponse(**result)


@router.get("/database-tags", response_model=list[SipDatabaseTagResponse])
def list_database_tags(db: Session = Depends(get_db_session)):
    rows = db.scalars(select(SipDatabaseTag).order_by(SipDatabaseTag.name, SipDatabaseTag.id)).all()
    return [_serialize_database_tag(tag) for tag in rows]


@router.post("/database-tags", response_model=SipDatabaseTagResponse, status_code=status.HTTP_201_CREATED, dependencies=[Depends(require_admin)])
def create_database_tag(payload: SipDatabaseTagCreate, db: Session = Depends(get_db_session)):
    _references(db, payload.equipment_id, payload.section_id, payload.variable_type_id)
    validation = SipOracleService().validate_table_sql(
        payload.sql_text,
        date_column=payload.date_column,
        preview_limit=1,
    )
    if not validation["valid"]:
        raise ValidationError(validation["error"] or "Consulta SQL inválida.")
    columns = validation["columns"]
    matched_date = _match_column_name(columns, payload.date_column)
    matched_value = _match_column_name(columns, payload.value_column)
    tag = SipDatabaseTag(
        equipment_id=payload.equipment_id,
        section_id=payload.section_id,
        variable_type_id=payload.variable_type_id,
        name=payload.name.strip(),
        description=(payload.description or "").strip() or None,
        sql_text=validation["normalized_sql"] or payload.sql_text.strip(),
        value_column=matched_value,
        date_column=matched_date,
        default_row_limit=payload.default_row_limit,
        cached_columns=json.dumps(columns),
        last_validated_at=datetime.now(timezone.utc),
        active=payload.active,
    )
    db.add(tag)
    db.commit()
    db.refresh(tag)
    return _serialize_database_tag(tag)


@router.put("/database-tags/{tag_id}", response_model=SipDatabaseTagResponse, dependencies=[Depends(require_admin)])
def update_database_tag(tag_id: int, payload: SipDatabaseTagCreate, db: Session = Depends(get_db_session)):
    tag = db.get(SipDatabaseTag, tag_id)
    if tag is None:
        raise NotFoundError("Tabela de Banco não encontrada.")
    _references(db, payload.equipment_id, payload.section_id, payload.variable_type_id)
    validation = SipOracleService().validate_table_sql(
        payload.sql_text,
        date_column=payload.date_column,
        preview_limit=1,
    )
    if not validation["valid"]:
        raise ValidationError(validation["error"] or "Consulta SQL inválida.")
    columns = validation["columns"]
    tag.equipment_id = payload.equipment_id
    tag.section_id = payload.section_id
    tag.variable_type_id = payload.variable_type_id
    tag.name = payload.name.strip()
    tag.description = (payload.description or "").strip() or None
    tag.sql_text = validation["normalized_sql"] or payload.sql_text.strip()
    tag.value_column = _match_column_name(columns, payload.value_column)
    tag.date_column = _match_column_name(columns, payload.date_column)
    tag.default_row_limit = payload.default_row_limit
    tag.cached_columns = json.dumps(columns)
    tag.last_validated_at = datetime.now(timezone.utc)
    tag.active = payload.active
    db.commit()
    db.refresh(tag)
    invalidate_table_cache(tag.id)
    return _serialize_database_tag(tag)


@router.get("/database-tags/{tag_id}/columns", response_model=SipColumnsResponse)
def read_database_table_columns(tag_id: int, db: Session = Depends(get_db_session)) -> SipColumnsResponse:
    tag = db.get(SipDatabaseTag, tag_id)
    if tag is None or not tag.active:
        raise NotFoundError("Tabela de Banco não encontrada.")
    cached = _parse_cached_columns(tag.cached_columns)
    if cached:
        return SipColumnsResponse(columns=cached)
    columns = SipOracleService().inspect_table_columns(tag.sql_text)
    return SipColumnsResponse(columns=columns)


@router.get("/database-tags/{tag_id}/rows", response_model=SipTableRowsResponse)
def read_database_table_rows(
    tag_id: int,
    limit: Optional[int] = Query(default=None, ge=1, le=MAX_TABLE_ROW_LIMIT),
    start_time: Optional[datetime] = Query(default=None),
    end_time: Optional[datetime] = Query(default=None),
    refresh: bool = Query(default=False),
    db: Session = Depends(get_db_session),
):
    tag = db.get(SipDatabaseTag, tag_id)
    if tag is None or not tag.active:
        raise NotFoundError("Tabela de Banco não encontrada.")
    effective_limit = min(
        max(limit if limit is not None else (tag.default_row_limit or DEFAULT_TABLE_ROW_LIMIT), 1),
        MAX_TABLE_ROW_LIMIT,
    )
    sql_digest = hashlib.sha256(tag.sql_text.encode("utf-8")).hexdigest()[:16]
    cache_key = (
        tag.id,
        sql_digest,
        effective_limit,
        (tag.date_column or "").upper(),
        start_time.isoformat() if start_time is not None else "",
        end_time.isoformat() if end_time is not None else "",
    )
    if not refresh:
        cached = get_cached_table_rows(cache_key)
        if cached is not None:
            return SipTableRowsResponse(**cached, cached=True)

    result = SipOracleService().fetch_table_rows(
        tag.sql_text,
        row_limit=effective_limit,
        date_column=tag.date_column,
        start_time=start_time,
        end_time=end_time,
    )
    payload = {
        "id": tag.id,
        "name": tag.name,
        "columns": result["columns"],
        "rows": result["rows"],
        "row_count": result["row_count"],
        "truncated": result["truncated"],
        "limit": result["limit"],
        "duration_ms": result["duration_ms"],
        "fetched_at": datetime.now(timezone.utc),
    }
    set_cached_table_rows(cache_key, payload)
    return SipTableRowsResponse(**payload, cached=False)


@router.get("/database-tags/{tag_id}/value")
def read_database_tag(tag_id: int, db: Session = Depends(get_db_session)):
    tag = db.get(SipDatabaseTag, tag_id)
    if tag is None or not tag.active:
        raise NotFoundError("Tabela de Banco não encontrada.")
    if not tag.value_column:
        raise ValidationError("Esta tabela não possui coluna escalar configurada.")
    return {"id": tag.id, "value": SipOracleService().fetch_value(tag.sql_text, tag.value_column)}


@router.delete("/database-tags/{tag_id}", status_code=status.HTTP_204_NO_CONTENT, dependencies=[Depends(require_admin)])
def delete_database_tag(tag_id: int, db: Session = Depends(get_db_session)):
    tag = db.get(SipDatabaseTag, tag_id)
    if tag is None:
        raise NotFoundError("Tabela de Banco não encontrada.")
    db.delete(tag)
    db.commit()
    invalidate_table_cache(tag_id)
