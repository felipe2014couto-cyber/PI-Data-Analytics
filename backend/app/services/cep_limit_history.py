"""Identify CEP auxiliary tags and preserve their real archive boundary event."""
from datetime import UTC

from sqlalchemy import or_, select, func

from app.models.cep_variable import CepVariable
from app.models.cep_variable_tag_dependency import CepVariableTagDependency
from app.models.pi_tag import PiTag, PiTagKind


def needs_limit_seed(db, tag: PiTag) -> bool:
    if tag.tag_kind == PiTagKind.DEPENDENCY:
        return True
    if db.scalar(select(PiTag.id).where(or_(
        PiTag.lower_limit_tag_id == tag.id,
        PiTag.upper_limit_tag_id == tag.id,
        (PiTag.pi_server == tag.pi_server) & or_(
            func.trim(PiTag.lower_limit_tag) == tag.pi_tag_name,
            func.trim(PiTag.upper_limit_tag) == tag.pi_tag_name,
        ),
    )).limit(1)) is not None:
        return True
    if db.scalar(select(CepVariable.id).where(or_(
        CepVariable.lower_limit_tag_id == tag.id,
        CepVariable.upper_limit_tag_id == tag.id,
        CepVariable.target_tag_id == tag.id,
    )).limit(1)) is not None:
        return True
    return db.scalar(select(CepVariableTagDependency.id).where(
        CepVariableTagDependency.tag_id == tag.id,
        CepVariableTagDependency.status == "RESOLVED",
    ).limit(1)) is not None


def retain_boundary_seed(points, start, end):
    """Keep [start, end) plus the latest raw event before start, even if bad.

    Never carry a future value backwards or skip a bad event for an older
    good limit. Preserve original timestamps and quality flags.
    """
    prior = [point for point in points if point.timestamp.astimezone(UTC) < start]
    inside = [point for point in points if start <= point.timestamp.astimezone(UTC) < end]
    return ([max(prior, key=lambda point: point.timestamp)] if prior else []) + inside
