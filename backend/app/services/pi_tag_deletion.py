"""Shared safeguards and cascade helpers for PI tag, section, and equipment deletion."""
from sqlalchemy import bindparam, inspect, or_, text

from app.core.exceptions import ConflictError
from app.models.equipment import Equipment
from app.models.section import Section


def assert_deletable(db, tag_id):
    from app.models.cep_variable import CepVariable
    from app.models.cep_variable_tag_dependency import CepVariableTagDependency
    from app.models.section_analysis_tag import SectionAnalysisTag

    variable = db.query(CepVariable).filter(or_(
        CepVariable.reading_tag_id == tag_id, CepVariable.lower_limit_tag_id == tag_id,
        CepVariable.upper_limit_tag_id == tag_id, CepVariable.target_tag_id == tag_id,
    )).first()
    if variable:
        raise ConflictError(f'A tag está em uso na variável CEP "{variable.name}" ({variable.code}). Remova ou altere esse vínculo antes de excluir.')
    if db.query(CepVariableTagDependency).filter(CepVariableTagDependency.tag_id == tag_id).first():
        raise ConflictError("A tag ainda é referenciada por uma variável CEP. Remova o vínculo antes de excluir.")
    if db.query(Equipment).filter(Equipment.cep_operating_tag_id == tag_id).first():
        raise ConflictError("A tag está configurada como condição de funcionamento no CEP. Remova o vínculo no equipamento antes de excluir.")
    if db.query(SectionAnalysisTag).filter(SectionAnalysisTag.pi_tag_id == tag_id).first():
        raise ConflictError("A tag está configurada como filtro de análise de uma seção. Remova o vínculo na seção antes de excluir.")


def clear_assignments(db, tag_id):
    # Clear only the matching field, preserving other configured tags.
    for field in (Section.width_tag_id, Section.um_tag_id, Section.thickness_tag_id, Section.steel_type_tag_id):
        db.query(Section).filter(field == tag_id).update({field: None}, synchronize_session=False)


def assert_no_external_cep_tag_refs(
    db,
    tag_ids: list[int],
    *,
    exclude_section_id: int | None = None,
    exclude_equipment_id: int | None = None,
) -> None:
    if not tag_ids:
        return
    from app.models.cep_variable import CepVariable

    query = db.query(CepVariable).filter(or_(
        CepVariable.reading_tag_id.in_(tag_ids),
        CepVariable.lower_limit_tag_id.in_(tag_ids),
        CepVariable.upper_limit_tag_id.in_(tag_ids),
        CepVariable.target_tag_id.in_(tag_ids),
    ))
    if exclude_section_id is not None:
        query = query.filter(CepVariable.section_id != exclude_section_id)
    if exclude_equipment_id is not None:
        query = query.filter(CepVariable.equipment_id != exclude_equipment_id)
    external = query.first()
    if external is not None:
        raise ConflictError(
            f'Uma tag vinculada esta em uso pela variavel CEP "{external.name}" ({external.code}) '
            f"de outro escopo. Remova esse vinculo antes de excluir."
        )


def delete_cep_variables_and_deps(db, cep_var_ids: list[int]) -> None:
    if not cep_var_ids:
        return
    from app.models.cep_variable import CepVariable
    from app.models.cep_variable_tag_dependency import CepVariableTagDependency

    db.query(CepVariableTagDependency).filter(
        CepVariableTagDependency.variable_id.in_(cep_var_ids)
    ).delete(synchronize_session=False)
    db.query(CepVariable).filter(CepVariable.id.in_(cep_var_ids)).delete(synchronize_session=False)


def delete_sip_resources(db, sip_source_ids: list[int], sip_db_tag_ids: list[int]) -> None:
    from app.models.sip_history import SipCoverage, SipDatabaseTag, SipReloadJob, SipSample
    from app.models.sip_source import SipSource

    if sip_source_ids:
        db.query(SipReloadJob).filter(SipReloadJob.source_id.in_(sip_source_ids)).delete(synchronize_session=False)
        db.query(SipCoverage).filter(SipCoverage.source_id.in_(sip_source_ids)).delete(synchronize_session=False)
        if inspect(db.get_bind()).has_table("sip_samples_timescale"):
            db.query(SipSample).filter(SipSample.source_id.in_(sip_source_ids)).delete(synchronize_session=False)
        db.query(SipSource).filter(SipSource.id.in_(sip_source_ids)).delete(synchronize_session=False)
    if sip_db_tag_ids:
        db.query(SipDatabaseTag).filter(SipDatabaseTag.id.in_(sip_db_tag_ids)).delete(synchronize_session=False)


def clear_tag_references(db, tag_ids: list[int], section_ids: list[int] | None = None) -> None:
    from app.models.cep_variable_tag_dependency import CepVariableTagDependency
    from app.models.pi_tag import PiTag
    from app.models.section_analysis_tag import SectionAnalysisTag

    if tag_ids:
        db.query(Equipment).filter(Equipment.cep_operating_tag_id.in_(tag_ids)).update(
            {
                Equipment.cep_operating_tag_id: None,
                Equipment.cep_operating_operator: None,
                Equipment.cep_operating_value: None,
            },
            synchronize_session=False,
        )
        for field in (Section.width_tag_id, Section.um_tag_id, Section.thickness_tag_id, Section.steel_type_tag_id):
            db.query(Section).filter(field.in_(tag_ids)).update({field: None}, synchronize_session=False)
        db.query(PiTag).filter(PiTag.lower_limit_tag_id.in_(tag_ids)).update(
            {PiTag.lower_limit_tag_id: None}, synchronize_session=False
        )
        db.query(PiTag).filter(PiTag.upper_limit_tag_id.in_(tag_ids)).update(
            {PiTag.upper_limit_tag_id: None}, synchronize_session=False
        )
        db.query(CepVariableTagDependency).filter(CepVariableTagDependency.tag_id.in_(tag_ids)).update(
            {CepVariableTagDependency.tag_id: None}, synchronize_session=False
        )
        db.query(SectionAnalysisTag).filter(SectionAnalysisTag.pi_tag_id.in_(tag_ids)).delete(synchronize_session=False)
    if section_ids:
        db.query(SectionAnalysisTag).filter(SectionAnalysisTag.section_id.in_(section_ids)).delete(synchronize_session=False)


def _delete_pi_tag_rows(db, tag_ids: list[int], *, delete_samples: bool) -> None:
    if not tag_ids:
        return
    from app.models.pi_tag import PiTag
    from app.models.postgres import (
        PiBackfillJob,
        PiCaggRefreshJob,
        PiIngestionCoverage,
        PiIngestionState,
        PiTagDeletionJob,
    )
    from app.models.production_unit import (
        ProductionUnitMaterialization,
        ProductionUnitStoredSegment,
        ProductionUnitTagStats,
    )

    binder = inspect(db.get_bind())
    if delete_samples and binder.has_table("pi_samples_timescale"):
        db.execute(
            text("DELETE FROM pi_samples_timescale WHERE tag_id IN :ids").bindparams(
                bindparam("ids", expanding=True)
            ),
            {"ids": tag_ids},
        )
    db.query(PiTagDeletionJob).filter(PiTagDeletionJob.tag_id.in_(tag_ids)).delete(synchronize_session=False)
    db.query(PiCaggRefreshJob).filter(PiCaggRefreshJob.tag_id.in_(tag_ids)).delete(synchronize_session=False)
    db.query(PiBackfillJob).filter(PiBackfillJob.tag_id.in_(tag_ids)).delete(synchronize_session=False)
    db.query(PiIngestionState).filter(PiIngestionState.tag_id.in_(tag_ids)).delete(synchronize_session=False)
    db.query(PiIngestionCoverage).filter(PiIngestionCoverage.tag_id.in_(tag_ids)).delete(synchronize_session=False)
    if binder.has_table("production_unit_materializations"):
        db.query(ProductionUnitMaterialization).filter(ProductionUnitMaterialization.um_tag_id.in_(tag_ids)).delete(synchronize_session=False)
    if binder.has_table("production_unit_segments"):
        db.query(ProductionUnitStoredSegment).filter(ProductionUnitStoredSegment.um_tag_id.in_(tag_ids)).delete(synchronize_session=False)
    if binder.has_table("production_unit_tag_stats"):
        db.query(ProductionUnitTagStats).filter(ProductionUnitTagStats.tag_id.in_(tag_ids)).delete(synchronize_session=False)
    db.query(PiTag).filter(PiTag.id.in_(tag_ids)).delete(synchronize_session=False)


def delete_or_queue_pi_tags(db, tag_ids: list[int], *, detach_section: bool, allow_queued: bool) -> None:
    if not tag_ids:
        return
    if not allow_queued:
        _delete_pi_tag_rows(db, tag_ids, delete_samples=True)
        return

    from app.models.pi_tag import PiTag
    from app.models.postgres import PiTagDeletionJob

    has_samples_table = inspect(db.get_bind()).has_table("pi_samples_timescale")
    immediate_ids: list[int] = []
    for tag_id in tag_ids:
        has_samples = False
        if has_samples_table:
            has_samples = db.execute(
                text("SELECT 1 FROM pi_samples_timescale WHERE tag_id = :id LIMIT 1"), {"id": tag_id}
            ).first() is not None
        if has_samples:
            tag = db.get(PiTag, tag_id)
            if tag is not None:
                if detach_section:
                    tag.section_id = None
                tag.lifecycle_status = "DELETION_PENDING"
                tag.active = False
                job = db.query(PiTagDeletionJob).filter(PiTagDeletionJob.tag_id == tag.id).first()
                if job is None:
                    db.add(PiTagDeletionJob(tag_id=tag.id, status="PENDING"))
                elif job.status not in {"PENDING", "RUNNING"}:
                    job.status = "PENDING"
                    job.last_error = None
        else:
            immediate_ids.append(tag_id)
    _delete_pi_tag_rows(db, immediate_ids, delete_samples=False)
