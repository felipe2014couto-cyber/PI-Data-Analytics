"""Equipment business rules."""
from math import isfinite
from typing import Optional

from sqlalchemy import inspect, select
from sqlalchemy.orm import Session

from app.core.exceptions import (
    DependencyExistsError,
    DuplicateCodeError,
    NotFoundError,
    ValidationError,
)
from app.models.equipment import Equipment
from app.models.pi_tag import PiTag, PiTagDataType
from app.repositories.equipment_repository import EquipmentRepository
from app.schemas.equipment import EquipmentCreate, EquipmentUpdate


class EquipmentService:
    def __init__(self, db: Session) -> None:
        self.db = db
        self.repo = EquipmentRepository(db)

    def get(self, equipment_id: int) -> Equipment:
        equipment = self.repo.get(equipment_id)
        if equipment is None:
            raise NotFoundError(
                "Equipamento nao encontrado.",
                details={"equipment_id": equipment_id},
            )
        return equipment

    def list(
        self,
        search: Optional[str],
        active: Optional[bool],
        page: int,
        page_size: int,
    ):
        return self.repo.list(
            search=search,
            active=active,
            page=page,
            page_size=page_size,
        )

    def create(self, payload: EquipmentCreate) -> Equipment:
        existing = self.repo.get_by_code(payload.code)
        if existing is not None:
            raise DuplicateCodeError(
                "Ja existe um equipamento com este codigo.",
                details={"code": payload.code},
            )
        equipment = Equipment(
            code=payload.code,
            name=payload.name,
            description=payload.description,
            active=payload.active,
        )
        self.repo.add(equipment)
        if "cep_um_exclusions" in payload.model_fields_set:
            equipment.cep_um_exclusions = (payload.cep_um_exclusions or "").strip() or None
        self._apply_operating_condition(equipment, payload)
        self.db.commit()
        self.db.refresh(equipment)
        return equipment

    def update(self, equipment_id: int, payload: EquipmentUpdate) -> Equipment:
        equipment = self.get(equipment_id)
        if payload.code is not None and payload.code != equipment.code:
            existing = self.repo.get_by_code(payload.code)
            if existing is not None and existing.id != equipment.id:
                raise DuplicateCodeError(
                    "Ja existe um equipamento com este codigo.",
                    details={"code": payload.code},
                )
            equipment.code = payload.code
        if payload.name is not None:
            equipment.name = payload.name
        if payload.description is not None:
            equipment.description = payload.description
        if payload.active is not None:
            equipment.active = payload.active
        if "cep_um_exclusions" in payload.model_fields_set:
            equipment.cep_um_exclusions = (payload.cep_um_exclusions or "").strip() or None
        self._apply_operating_condition(equipment, payload)
        self.db.commit()
        self.db.refresh(equipment)
        return equipment

    def _apply_operating_condition(self, equipment: Equipment, payload: EquipmentCreate | EquipmentUpdate) -> None:
        fields = ("cep_operating_tag_id", "cep_operating_operator", "cep_operating_value")
        changes = payload.model_dump(include=set(fields), exclude_unset=True)
        if not changes:
            return
        tag_id, operator, value = (changes.get(field, getattr(equipment, field)) for field in fields)
        self._validate_operating_condition(tag_id, operator, value, equipment.id)
        for field, setting in changes.items():
            setattr(equipment, field, setting)

    def _validate_operating_condition(self, tag_id, operator, value, equipment_id):
        if tag_id is None:
            if operator is not None or value is not None:
                raise ValidationError("Informe a tag de funcionamento junto com o operador e valor.")
            return
        if operator is None or value is None or not str(value).strip():
            raise ValidationError("Configure o operador e o valor da condição de funcionamento.")
        tag = self.db.get(PiTag, tag_id)
        if tag is None or not tag.active:
            raise ValidationError("A tag de funcionamento não existe ou está inativa.")
        if tag.equipment_id != equipment_id:
            raise ValidationError("A tag de funcionamento deve pertencer ao equipamento.")
        numeric_operators = {"eq", "ne", "gt", "gte", "lt", "lte"}
        string_operators = {"eq", "contains"}
        allowed = numeric_operators if tag.data_type == PiTagDataType.NUMERIC else string_operators
        if operator not in allowed:
            raise ValidationError("O operador não é compatível com o tipo da tag de funcionamento.")
        if tag.data_type == PiTagDataType.NUMERIC:
            try:
                if not isfinite(float(value)):
                    raise ValueError()
            except (TypeError, ValueError):
                raise ValidationError("O valor da condição numérica precisa ser um número.")

    def list_dependencies(self, equipment_id: int) -> dict:
        from app.models.cep_variable import CepVariable
        from app.models.section import Section
        from app.models.sip_history import SipDatabaseTag
        from app.models.sip_source import SipSource

        equipment = self.get(equipment_id)
        sections = self.db.scalars(
            select(Section)
            .where(Section.equipment_id == equipment_id)
            .order_by(Section.code, Section.id)
        ).all()
        cep_variables = self.db.scalars(
            select(CepVariable)
            .where(CepVariable.equipment_id == equipment_id)
            .order_by(CepVariable.code, CepVariable.id)
        ).all()
        pi_tags = self.db.scalars(
            select(PiTag)
            .where(PiTag.equipment_id == equipment_id)
            .order_by(PiTag.pi_tag_name, PiTag.id)
        ).all()
        sip_sources = self.db.scalars(
            select(SipSource)
            .where(SipSource.equipment_id == equipment_id)
            .order_by(SipSource.name, SipSource.id)
        ).all()
        sip_database_tags = self.db.scalars(
            select(SipDatabaseTag)
            .where(SipDatabaseTag.equipment_id == equipment_id)
            .order_by(SipDatabaseTag.name, SipDatabaseTag.id)
        ).all()
        return {
            "equipment": {"id": equipment.id, "code": equipment.code, "name": equipment.name},
            "sections": [{"id": item.id, "code": item.code, "name": item.name} for item in sections],
            "cep_variables": [{"id": item.id, "code": item.code, "name": item.name} for item in cep_variables],
            "pi_tags": [{"id": item.id, "code": item.pi_tag_name, "name": item.display_name} for item in pi_tags],
            "sip_sources": [{"id": item.id, "code": item.name, "name": item.name} for item in sip_sources],
            "sip_database_tags": [{"id": item.id, "code": item.name, "name": item.name} for item in sip_database_tags],
        }

    def delete(self, equipment_id: int, *, cascade: bool = False) -> None:
        equipment = self.get(equipment_id)
        if not cascade:
            sections_count = self.repo.count_sections(equipment_id)
            tags_count = self.repo.count_tags(equipment_id)
            if sections_count > 0 or tags_count > 0:
                raise DependencyExistsError(
                    "Nao e possivel excluir o equipamento pois existem secoes ou tags relacionadas. "
                    "Utilize a desativacao logica.",
                    details={
                        "equipment_id": equipment_id,
                        "sections": sections_count,
                        "pi_tags": tags_count,
                    },
                )
            self.repo.delete(equipment)
            self.db.commit()
            return

        from app.models.cep_panel_snapshot import CepPanelShiftSnapshot, CepPanelSnapshot
        from app.models.cep_variable import CepVariable
        from app.models.classification_tag import SectionClassificationTag
        from app.models.production_unit import ProductionUnitMaterialization, ProductionUnitStoredSegment
        from app.models.section import Section
        from app.models.sip_history import SipDatabaseTag
        from app.models.sip_source import SipSource
        from app.services.pi_tag_deletion import (
            assert_no_external_cep_tag_refs,
            clear_tag_references,
            delete_cep_variables_and_deps,
            delete_or_queue_pi_tags,
            delete_sip_resources,
        )

        section_ids = list(self.db.scalars(select(Section.id).where(Section.equipment_id == equipment_id)).all())
        cep_var_ids = list(self.db.scalars(select(CepVariable.id).where(CepVariable.equipment_id == equipment_id)).all())
        tag_ids = list(self.db.scalars(select(PiTag.id).where(PiTag.equipment_id == equipment_id)).all())
        sip_source_ids = list(self.db.scalars(select(SipSource.id).where(SipSource.equipment_id == equipment_id)).all())
        sip_db_tag_ids = list(self.db.scalars(select(SipDatabaseTag.id).where(SipDatabaseTag.equipment_id == equipment_id)).all())

        assert_no_external_cep_tag_refs(self.db, tag_ids, exclude_equipment_id=equipment_id)

        equipment.cep_operating_tag_id = None
        equipment.cep_operating_operator = None
        equipment.cep_operating_value = None
        self.db.flush()

        delete_cep_variables_and_deps(self.db, cep_var_ids)
        delete_sip_resources(self.db, sip_source_ids, sip_db_tag_ids)
        clear_tag_references(self.db, tag_ids, section_ids=section_ids)

        if section_ids:
            self.db.query(SectionClassificationTag).filter(
                SectionClassificationTag.section_id.in_(section_ids)
            ).delete(synchronize_session=False)
        binder = inspect(self.db.get_bind())
        if binder.has_table("production_unit_materializations"):
            self.db.query(ProductionUnitMaterialization).filter(
                ProductionUnitMaterialization.equipment_id == equipment_id
            ).delete(synchronize_session=False)
        if binder.has_table("production_unit_segments"):
            self.db.query(ProductionUnitStoredSegment).filter(
                ProductionUnitStoredSegment.equipment_id == equipment_id
            ).delete(synchronize_session=False)
        if section_ids:
            self.db.query(Section).filter(Section.id.in_(section_ids)).delete(synchronize_session=False)

        delete_or_queue_pi_tags(self.db, tag_ids, detach_section=False, allow_queued=False)

        if binder.has_table("cep_panel_snapshots"):
            self.db.query(CepPanelSnapshot).filter(CepPanelSnapshot.equipment_id == equipment_id).delete(synchronize_session=False)
        if binder.has_table("cep_panel_shift_snapshots"):
            self.db.query(CepPanelShiftSnapshot).filter(CepPanelShiftSnapshot.equipment_id == equipment_id).delete(synchronize_session=False)

        self.db.flush()
        self.db.expire_all()
        equipment = self.get(equipment_id)
        self.repo.delete(equipment)
        self.db.commit()
