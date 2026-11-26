"""Schemas for PI tag CSV import."""
from typing import Optional, Literal

from pydantic import BaseModel, Field


class PiTagCsvRowError(BaseModel):
    row: int
    column: Optional[str] = None
    value: Optional[str] = None
    message: str


class PiTagCsvRowPreview(BaseModel):
    row: int
    values: dict[str, Optional[str]]
    valid: bool


class PiTagReferenceOverride(BaseModel):
    column: Literal["equipment_code", "section_code", "variable_type_code"]
    source: str = Field(min_length=1, max_length=255)
    equipment_code: Optional[str] = None
    target: str = Field(min_length=1, max_length=64)


class PiTagReferenceMapping(BaseModel):
    column: str
    source: str
    equipment_code: Optional[str] = None
    target: str
    name: str
    action: Literal["create", "assign"]


class PiTagCsvValidationResponse(BaseModel):
    valid: bool
    total_rows: int
    valid_count: int
    invalid_count: int
    ignored_example_rows: int = 0
    detected_encoding: Optional[str] = None
    detected_delimiter: Optional[str] = None
    had_bom: Optional[bool] = None
    errors: list[PiTagCsvRowError]
    preview: list[PiTagCsvRowPreview]
    reference_mappings: list[PiTagReferenceMapping] = Field(default_factory=list)


class PiTagCsvImportResponse(BaseModel):
    imported_count: int
    message: str
    imported_rows: list[int] = Field(default_factory=list)
    skipped_count: int = 0
    remaining_csv: Optional[str] = None
