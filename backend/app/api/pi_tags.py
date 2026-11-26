"""PiTag API endpoints."""
from typing import List, Optional

from fastapi import APIRouter, Depends, Form, HTTPException, Query, Response, UploadFile, status
from sqlalchemy.orm import Session

from app.api.deps import get_db_session, get_norm_limits_service, get_pi_service
from app.api.pagination import build_paginated_response
from app.api.query_params import pagination_params
from app.models.pi_tag import PiTagDataType, PiTagKind, PiTagValidationStatus
from app.schemas.pi import (
    PiTagNormLimitsResponse,
    PiTagValidationBatchRequest,
    PiTagValidationBatchResponse,
    PiTagValidationResult,
    TimeSeriesMode,
)
from app.schemas.pi_tag import PiTagCreate, PiTagResponse, PiTagUpdate
from app.services.pi_norm_limits_service import PiNormLimitsService
from app.services.pi_service import PiService
from app.schemas.pi_tag_import import PiTagCsvImportResponse, PiTagCsvValidationResponse, PiTagReferenceOverride
from app.services.pi_tag_import_service import csv_template, import_csv, validate_csv
from app.services.pi_tag_service import PiTagService

from pydantic import BaseModel, Field, PositiveInt


class PiTagDeleteBatch(BaseModel):
    tag_ids: List[PositiveInt] = Field(min_length=1, max_length=500)


router = APIRouter(prefix="/pi-tags", tags=["pi-tags"])

MAX_CSV_SIZE_BYTES = 5 * 1024 * 1024  # 5 MB


def _validate_and_read_csv(file: UploadFile) -> bytes:
    if not (file.filename or "").lower().endswith((".csv", ".txt")):
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Arquivo inválido. Envie um arquivo .csv ou .txt.")
    content = file.file.read(MAX_CSV_SIZE_BYTES + 1)
    if len(content) > MAX_CSV_SIZE_BYTES:
        raise HTTPException(status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE, detail="O arquivo excede o tamanho maximo permitido de 5 MB.")
    return content


@router.get("", summary="Listar tags PI")
def list_pi_tags(
    search: Optional[str] = None,
    equipment_id: Optional[int] = None,
    section_id: Optional[int] = None,
    variable_type_id: Optional[int] = None,
    data_type: Optional[PiTagDataType] = None,
    active: Optional[bool] = None,
    validation_status: Optional[PiTagValidationStatus] = None,
    include_dependencies: bool = False,
    pagination: dict = Depends(pagination_params),
    db: Session = Depends(get_db_session),
):
    service = PiTagService(db)
    items, total = service.list(
        search=search,
        equipment_id=equipment_id,
        section_id=section_id,
        variable_type_id=variable_type_id,
        data_type=data_type,
        active=active,
        validation_status=validation_status,
        tag_kind=None if include_dependencies else PiTagKind.PRIMARY,
        page=pagination["page"],
        page_size=pagination["page_size"],
    )
    response_items = [PiTagResponse.model_validate(item).model_dump(mode="json") for item in items]
    return build_paginated_response(
        items=response_items,
        page=pagination["page"],
        page_size=pagination["page_size"],
        total=total,
    )


@router.get("/csv-template", summary="Baixar modelo CSV de tags PI")
def download_csv_template():
    return Response(
        content=csv_template(),
        media_type="text/csv; charset=utf-8",
        headers={"Content-Disposition": 'attachment; filename="pi_tags_template.csv"'},
    )


def _reference_overrides(value: str):
    import json
    from pydantic import TypeAdapter, ValidationError
    try:
        return TypeAdapter(list[PiTagReferenceOverride]).validate_python(json.loads(value))
    except (ValueError, ValidationError) as exc:
        raise HTTPException(status_code=422, detail="De/para inválido.") from exc


@router.post("/import-csv/validate", response_model=PiTagCsvValidationResponse, summary="Validar CSV de tags PI")
async def validate_pi_tag_csv(file: UploadFile, db: Session = Depends(get_db_session), create_missing: bool = Form(False), mappings: str = Form("[]")) -> PiTagCsvValidationResponse:
    try:
        result, _ = validate_csv(db, _validate_and_read_csv(file), create_missing=create_missing, mappings=_reference_overrides(mappings))
        return result
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc


@router.post("/import-csv", response_model=PiTagCsvImportResponse, summary="Importar tags PI de CSV")
async def import_pi_tag_csv(file: UploadFile, db: Session = Depends(get_db_session), create_missing: bool = Form(False), mappings: str = Form("[]"), valid_only: bool = Form(False)) -> PiTagCsvImportResponse:
    try:
        return import_csv(db, _validate_and_read_csv(file), create_missing=create_missing, mappings=_reference_overrides(mappings), valid_only=valid_only)
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail=str(exc)) from exc


@router.post("/delete-batch", summary="Excluir tags PI selecionadas")
def delete_pi_tags_batch(payload: PiTagDeleteBatch, db: Session = Depends(get_db_session)):
    from app.core.exceptions import AppError
    import logging
    results = []
    for tag_id in dict.fromkeys(payload.tag_ids):
        try:
            outcome = PiTagService(db).delete(tag_id)
            results.append({"id": tag_id, "status": outcome})
        except AppError as exc:
            db.rollback()
            results.append({"id": tag_id, "status": "failed", "message": exc.message})
        except Exception:
            db.rollback()
            logging.getLogger(__name__).exception("pi_tag_batch_delete_failed tag_id=%s", tag_id)
            results.append({"id": tag_id, "status": "failed", "message": "Não foi possível excluir esta tag. Tente novamente."})
    return {"results": results, "deleted_count": sum(r["status"] == "deleted" for r in results),
            "pending_count": sum(r["status"] == "pending" for r in results),
            "failed_count": sum(r["status"] == "failed" for r in results)}


@router.get("/{pi_tag_id}", summary="Obter tag PI")
def get_pi_tag(pi_tag_id: int, db: Session = Depends(get_db_session)) -> PiTagResponse:
    service = PiTagService(db)
    item = service.get(pi_tag_id)
    return PiTagResponse.model_validate(item)


@router.post("", status_code=status.HTTP_201_CREATED, summary="Criar tag PI")
def create_pi_tag(
    payload: PiTagCreate,
    db: Session = Depends(get_db_session),
) -> PiTagResponse:
    service = PiTagService(db)
    item = service.create(payload)
    return PiTagResponse.model_validate(item)


@router.put("/{pi_tag_id}", summary="Atualizar tag PI")
def update_pi_tag(
    pi_tag_id: int,
    payload: PiTagUpdate,
    db: Session = Depends(get_db_session),
) -> PiTagResponse:
    service = PiTagService(db)
    item = service.update(pi_tag_id, payload)
    return PiTagResponse.model_validate(item)


@router.delete("/{pi_tag_id}", status_code=status.HTTP_204_NO_CONTENT, summary="Excluir tag PI")
def delete_pi_tag(pi_tag_id: int, db: Session = Depends(get_db_session)) -> None:
    service = PiTagService(db)
    service.delete(pi_tag_id)
    return None


@router.post(
    "/validate",
    response_model=PiTagValidationBatchResponse,
    summary="Validar varias tags no PI Web API",
)
async def validate_tags(
    payload: Optional[PiTagValidationBatchRequest] = None,
    service: PiService = Depends(get_pi_service),
) -> PiTagValidationBatchResponse:
    tag_ids = payload.tag_ids if payload else None
    result = await service.validate_tags(tag_ids)
    return PiTagValidationBatchResponse(
        total=result["summary"]["total"],
        valid=result["summary"].get("valid", 0),
        invalid=result["summary"].get("invalid", 0),
        error=result["summary"].get("error", 0),
        results=result["results"],
    )


@router.post(
    "/{pi_tag_id}/validate",
    response_model=PiTagValidationResult,
    summary="Validar uma tag especifica no PI Web API",
)
async def validate_pi_tag(
    pi_tag_id: int,
    service: PiService = Depends(get_pi_service),
) -> PiTagValidationResult:
    return await service.validate_tag(pi_tag_id)


@router.get(
    "/{pi_tag_id}/norm-limits",
    response_model=PiTagNormLimitsResponse,
    summary="Consultar limites de norma (inferior e superior) da tag",
)
async def get_norm_limits(
    pi_tag_id: int,
    start_time: str = Query(..., description="Inicio do periodo (ISO 8601)."),
    end_time: str = Query(..., description="Fim do periodo (ISO 8601)."),
    mode: TimeSeriesMode = Query("recorded", description="Normas históricas consultadas com eventos RECORDED."),
    interval: Optional[str] = Query(None, description="Parâmetro legado; a consulta usa somente RECORDED."),
    max_count: Optional[int] = Query(None, ge=1, le=1_000_000),
    service: PiNormLimitsService = Depends(get_norm_limits_service),
) -> PiTagNormLimitsResponse:
    from datetime import datetime

    def _parse(value: str) -> datetime:
        text = value.strip()
        if text.endswith("Z"):
            text = text[:-1] + "+00:00"
        return datetime.fromisoformat(text)

    return await service.fetch_norm_limits(
        source_tag_id=pi_tag_id,
        start_time=_parse(start_time),
        end_time=_parse(end_time),
        mode=mode,
        interval=interval,
        max_count=max_count,
    )


@router.get(
    "/{pi_tag_id}/distinct-values",
    response_model=List[str],
    summary="Obter valores distintos de uma tag para filtro de seleção",
)
def get_distinct_values(
    pi_tag_id: int,
    limit: int = Query(200, ge=1, le=1000),
    db: Session = Depends(get_db_session),
) -> List[str]:
    service = PiTagService(db)
    return service.get_distinct_values(pi_tag_id=pi_tag_id, limit=limit)
