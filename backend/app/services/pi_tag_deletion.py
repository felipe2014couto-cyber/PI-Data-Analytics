"""Shared safeguards for synchronous and queued PI tag deletion."""
from sqlalchemy import or_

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
