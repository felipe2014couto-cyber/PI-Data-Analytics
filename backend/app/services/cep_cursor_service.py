"""Historical material unit state for a CEP cursor at a real RECORDED event."""
from datetime import datetime

from sqlalchemy import select

from app.core.exceptions import NotFoundError, ValidationError
from app.models.cep_variable import CepVariable
from app.models.postgres import PiSample
from app.services.production_unit_service import ProductionUnitService, _valid_um_value


def cursor_um_state(db, variable_id: int, timestamp: datetime) -> dict:
    scope = db.execute(select(CepVariable.equipment_id, CepVariable.section_id).where(CepVariable.id == variable_id)).first()
    if scope is None:
        return {"um_status": "unavailable", "um_message": "Configuração da variável não encontrada."}
    try:
        tag = ProductionUnitService(db).resolve_um_tag(scope.equipment_id, scope.section_id)
    except (ValidationError, NotFoundError) as exc:
        return {"um_status": "not_configured", "um_message": exc.message}
    event = db.scalar(select(PiSample).where(
        PiSample.tag_id == tag.id,
        PiSample.source_mode == "RECORDED",
        PiSample.ts <= timestamp,
    ).order_by(PiSample.ts.desc()).limit(1))
    if event is None:
        return {"um_tag_name": tag.pi_tag_name, "um_status": "no_history", "um_message": "Sem histórico de UM neste instante."}
    # A bad latest event invalidates the state. Never fall back to an older
    # good UM or borrow a future value across a material transition.
    value = _valid_um_value(event)
    return {"um": value, "um_tag_name": tag.pi_tag_name,
            "um_status": "available" if value is not None else "invalid",
            "um_message": None if value is not None else "UM sem estado válido neste instante."}
