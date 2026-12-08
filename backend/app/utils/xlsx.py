"""Zero-dependency OOXML (.xlsx) multi-sheet workbook builder."""
from __future__ import annotations

import io
import math
import re
import zipfile
from dataclasses import dataclass
from typing import Any, Sequence
from xml.sax.saxutils import escape

_INVALID_SHEET_CHARS_RE = re.compile(r"[\\/?*\[\]:]")
_INVALID_XML_CHARS_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f]")
_EXCEL_MAX_ROWS = 1_048_576


@dataclass
class WorkbookSheet:
    name: str
    headers: Sequence[str]
    rows: Sequence[Sequence[Any]]


def _col_letter(index: int) -> str:
    """Convert 0-based column index to Excel column letters (A, B, ..., AA)."""
    n = index + 1
    parts: list[str] = []
    while n > 0:
        n, rem = divmod(n - 1, 26)
        parts.append(chr(65 + rem))
    return "".join(reversed(parts))


def sanitize_sheet_name(raw: str, used: set[str]) -> str:
    cleaned = _INVALID_SHEET_CHARS_RE.sub("_", (raw or "Dados").strip()).strip("'")
    if not cleaned:
        cleaned = "Dados"
    base = cleaned[:31]
    candidate = base
    suffix_num = 2
    while candidate.lower() in used:
        suffix = f" ({suffix_num})"
        candidate = base[: max(1, 31 - len(suffix))] + suffix
        suffix_num += 1
    used.add(candidate.lower())
    return candidate


def _clean_xml_text(value: str) -> str:
    return escape(_INVALID_XML_CHARS_RE.sub("", value))


def _render_cell(ref: str, value: Any, style_attr: str = "") -> str:
    if value is None or value == "":
        return f'<c r="{ref}"{style_attr}/>'
    if isinstance(value, bool):
        bval = "1" if value else "0"
        return f'<c r="{ref}"{style_attr} t="b"><v>{bval}</v></c>'
    if isinstance(value, (int, float)) and math.isfinite(float(value)):
        return f'<c r="{ref}"{style_attr}><v>{value}</v></c>'
    text = _clean_xml_text(str(value))
    preserve = ' xml:space="preserve"' if text.startswith(" ") or text.endswith(" ") else ""
    return f'<c r="{ref}"{style_attr} t="inlineStr"><is><t{preserve}>{text}</t></is></c>'


def _render_sheet_xml(sheet: WorkbookSheet) -> bytes:
    parts: list[str] = [
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
        '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">',
        "<sheetViews><sheetView workbookViewId=\"0\">",
        '<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>',
        "</sheetView></sheetViews>",
        "<sheetData>",
    ]

    # Row 1: bold header (style s="1")
    header_cells = "".join(
        _render_cell(f"{_col_letter(c_idx)}1", header, ' s="1"')
        for c_idx, header in enumerate(sheet.headers)
    )
    parts.append(f'<row r="1">{header_cells}</row>')

    max_data_rows = _EXCEL_MAX_ROWS - 1
    for r_offset, row in enumerate(sheet.rows[:max_data_rows]):
        r_num = r_offset + 2
        row_cells = "".join(
            _render_cell(f"{_col_letter(c_idx)}{r_num}", val)
            for c_idx, val in enumerate(row)
        )
        parts.append(f'<row r="{r_num}">{row_cells}</row>')

    parts.append("</sheetData></worksheet>")
    return "".join(parts).encode("utf-8")


_STYLES_XML = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <fonts count="2">
    <font><sz val="11"/><name val="Calibri"/></font>
    <font><b/><sz val="11"/><name val="Calibri"/></font>
  </fonts>
  <fills count="2">
    <fill><patternFill patternType="none"/></fill>
    <fill><patternFill patternType="gray125"/></fill>
  </fills>
  <borders count="1">
    <border><left/><right/><top/><bottom/><diagonal/></border>
  </borders>
  <cellStyleXfs count="1">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0"/>
  </cellStyleXfs>
  <cellXfs count="2">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
    <xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>
  </cellXfs>
</styleSheet>""".encode("utf-8")


_RELS_XML = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>""".encode("utf-8")


def build_xlsx_bytes(sheets: Sequence[WorkbookSheet]) -> bytes:
    if not sheets:
        sheets = [WorkbookSheet(name="Dados", headers=("info",), rows=(("Sem dados.",),))]

    used_names: set[str] = set()
    normalized_sheets = [
        WorkbookSheet(
            name=sanitize_sheet_name(sheet.name, used_names),
            headers=sheet.headers,
            rows=sheet.rows,
        )
        for sheet in sheets
    ]

    content_types_overrides = "".join(
        f'<Override PartName="/xl/worksheets/sheet{idx}.xml" '
        'ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'
        for idx in range(1, len(normalized_sheets) + 1)
    )
    content_types_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
        '<Default Extension="xml" ContentType="application/xml"/>'
        '<Override PartName="/xl/workbook.xml" '
        'ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
        '<Override PartName="/xl/styles.xml" '
        'ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>'
        f"{content_types_overrides}</Types>"
    ).encode("utf-8")

    workbook_sheets_xml = "".join(
        f'<sheet name="{_clean_xml_text(sheet.name)}" sheetId="{idx}" r:id="rId{idx}"/>'
        for idx, sheet in enumerate(normalized_sheets, start=1)
    )
    workbook_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
        'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
        f"<sheets>{workbook_sheets_xml}</sheets></workbook>"
    ).encode("utf-8")

    wb_rels_items = "".join(
        f'<Relationship Id="rId{idx}" '
        'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" '
        f'Target="worksheets/sheet{idx}.xml"/>'
        for idx in range(1, len(normalized_sheets) + 1)
    )
    styles_rid = len(normalized_sheets) + 1
    wb_rels_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        f"{wb_rels_items}"
        f'<Relationship Id="rId{styles_rid}" '
        'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" '
        'Target="styles.xml"/></Relationships>'
    ).encode("utf-8")

    buf = io.BytesIO()
    with zipfile.ZipFile(buf, mode="w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("[Content_Types].xml", content_types_xml)
        zf.writestr("_rels/.rels", _RELS_XML)
        zf.writestr("xl/workbook.xml", workbook_xml)
        zf.writestr("xl/_rels/workbook.xml.rels", wb_rels_xml)
        zf.writestr("xl/styles.xml", _STYLES_XML)
        for idx, sheet in enumerate(normalized_sheets, start=1):
            zf.writestr(f"xl/worksheets/sheet{idx}.xml", _render_sheet_xml(sheet))
    return buf.getvalue()
