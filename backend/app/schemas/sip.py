"""Contracts for reusable SIP Oracle SELECT sources."""
from datetime import datetime
from typing import Any, Optional

from pydantic import BaseModel, ConfigDict, Field


MAX_TABLE_ROW_LIMIT = 5000
DEFAULT_TABLE_ROW_LIMIT = 500


class SipColumnsRequest(BaseModel):
    sql_text: str = Field(min_length=1, max_length=20000)


class SipColumnsResponse(BaseModel):
    columns: list[str]


class SipSourceCreate(BaseModel):
    equipment_id: int = Field(gt=0)
    section_id: Optional[int] = Field(default=None, gt=0)
    variable_type_id: int = Field(gt=0)
    name: str = Field(min_length=1, max_length=255)
    sql_text: str = Field(min_length=1, max_length=20000)
    timestamp_column: str = Field(min_length=1, max_length=128)
    value_column: str = Field(min_length=1, max_length=128)
    active: bool = True


class SipSourceUpdate(BaseModel):
    equipment_id: Optional[int] = Field(default=None, gt=0)
    section_id: Optional[int] = Field(default=None, gt=0)
    variable_type_id: Optional[int] = Field(default=None, gt=0)
    name: Optional[str] = Field(default=None, min_length=1, max_length=255)
    sql_text: Optional[str] = Field(default=None, min_length=1, max_length=20000)
    timestamp_column: Optional[str] = Field(default=None, min_length=1, max_length=128)
    value_column: Optional[str] = Field(default=None, min_length=1, max_length=128)
    active: Optional[bool] = None


class SipSourceResponse(SipSourceCreate):
    model_config = ConfigDict(from_attributes=True)
    id: int
    created_at: datetime
    updated_at: datetime


class SipDatabaseTagBase(BaseModel):
    equipment_id: int = Field(gt=0)
    section_id: Optional[int] = Field(default=None, gt=0)
    variable_type_id: Optional[int] = Field(default=None, gt=0)
    name: str = Field(min_length=1, max_length=128)
    description: Optional[str] = Field(default=None, max_length=500)
    sql_text: str = Field(min_length=1, max_length=20000)
    value_column: Optional[str] = Field(default=None, max_length=128)
    date_column: Optional[str] = Field(default=None, max_length=128)
    default_row_limit: int = Field(default=DEFAULT_TABLE_ROW_LIMIT, ge=1, le=MAX_TABLE_ROW_LIMIT)
    active: bool = True


class SipDatabaseTagCreate(SipDatabaseTagBase):
    pass


class SipDatabaseTagResponse(SipDatabaseTagBase):
    model_config = ConfigDict(from_attributes=True)
    id: int
    columns: list[str] = Field(default_factory=list)
    uses_period_binds: bool = False
    last_validated_at: Optional[datetime] = None
    created_at: datetime
    updated_at: datetime


class SipTableValidateRequest(BaseModel):
    sql_text: str = Field(min_length=1, max_length=20000)
    date_column: Optional[str] = Field(default=None, max_length=128)
    preview_limit: int = Field(default=5, ge=1, le=20)


class SipTableValidateResponse(BaseModel):
    valid: bool
    read_only_enforced: bool = True
    normalized_sql: Optional[str] = None
    columns: list[str] = Field(default_factory=list)
    preview_rows: list[dict[str, Any]] = Field(default_factory=list)
    row_count_preview: int = 0
    uses_period_binds: bool = False
    duration_ms: int = 0
    error: Optional[str] = None


class SipTableRowsResponse(BaseModel):
    id: int
    name: str
    columns: list[str]
    rows: list[dict[str, Any]]
    row_count: int
    truncated: bool
    limit: int
    duration_ms: int
    cached: bool
    fetched_at: datetime
