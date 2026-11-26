"""Read-only catalog resolution for CSV imports; creation happens at commit time."""
import unicodedata

from app.models.equipment import Equipment
from app.models.section import Section
from app.models.variable_type import VariableType

MODELS = {"equipment_code": Equipment, "section_code": Section, "variable_type_code": VariableType}


def key(value):
    return " ".join("".join(c for c in unicodedata.normalize("NFKD", value) if not unicodedata.combining(c)).casefold().split())


def resolve_references(db, rows, overrides):
    catalogs = {column: db.query(model).all() for column, model in MODELS.items()}
    planned = []
    mappings = []
    errors = []
    seen = {}
    resolution_errors = {}
    next_id = -1
    override_lookup = {}
    for item in overrides:
        identity = (item.column, item.source, item.equipment_code or "")
        if identity in override_lookup:
            raise ValueError("De/para duplicado para o mesmo valor de origem.")
        override_lookup[identity] = item.target

    def resolve(column, source, line, equipment_source="", equipment=None):
        nonlocal next_id
        identity = (column, source, equipment_source)
        if identity in seen:
            if identity in resolution_errors:
                errors.append((line, column, source, resolution_errors[identity]))
            return seen[identity]
        target = override_lookup.get(identity, source).strip()
        candidates = catalogs[column]
        if column == "section_code":
            candidates = [x for x in candidates if x.equipment_id == equipment.id]
        exact = [x for x in candidates if x.code == target.upper()]
        matches = exact or [x for x in candidates if key(x.code) == key(target)] or [x for x in candidates if key(x.name) == key(target)]
        if not target or len(target) > 64:
            resolution_errors[identity] = "Destino deve conter de 1 a 64 caracteres."
            errors.append((line, column, source, resolution_errors[identity]))
            seen[identity] = None
            return None
        if len(matches) > 1:
            resolution_errors[identity] = "Mais de um cadastro corresponde ao nome; informe o código de destino."
            errors.append((line, column, source, resolution_errors[identity]))
            seen[identity] = None
            return None
        if matches:
            obj = matches[0]
        else:
            values = dict(id=next_id, code=target.upper(), name=target, active=True)
            if column == "section_code":
                values["equipment_id"] = equipment.id
            if column == "variable_type_code":
                values["filter_data_type"] = "REAL"
            obj = MODELS[column](**values)
            next_id -= 1
            catalogs[column].append(obj)
            planned.append((column, obj))
        seen[identity] = obj
        mappings.append(dict(column=column, source=source, equipment_code=equipment_source or None,
                             target=obj.code, name=obj.name, action="create" if obj.id < 0 else "assign"))
        return obj

    resolved_rows = []
    for line, original in rows:
        row = dict(original)
        eq_source = row.get("equipment_code", "")
        equipment = resolve("equipment_code", eq_source, line) if eq_source else None
        if equipment:
            row["equipment_code"] = equipment.code
        variable = resolve("variable_type_code", row["variable_type_code"], line) if row.get("variable_type_code") else None
        if variable:
            row["variable_type_code"] = variable.code
        if equipment and row.get("section_code"):
            section = resolve("section_code", row["section_code"], line, eq_source, equipment)
            if section:
                row["section_code"] = section.code
        resolved_rows.append((line, row))
    return resolved_rows, catalogs, planned, mappings, errors


def create_references(db, planned):
    """Flush parents before children; caller owns the transaction and rollback."""
    ids = {}
    for column, virtual in planned:
        values = dict(code=virtual.code, name=virtual.name, active=True)
        if column == "section_code":
            values["equipment_id"] = ids.get(virtual.equipment_id, virtual.equipment_id)
        if column == "variable_type_code":
            values["filter_data_type"] = "REAL"
        obj = MODELS[column](**values)
        db.add(obj)
        db.flush()
        ids[virtual.id] = obj.id
    return ids
