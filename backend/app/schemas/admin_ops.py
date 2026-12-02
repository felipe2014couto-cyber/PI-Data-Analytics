"""Pydantic schemas for Administration & Operations endpoints."""
from __future__ import annotations

from datetime import datetime
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field


ConnectionType = Literal["pi_web_api", "oracle", "postgres", "sqlserver", "mysql", "rest_api"]


class ExternalConnectionCreate(BaseModel):
    slug: str = Field(..., min_length=2, max_length=64, pattern=r"^[a-zA-Z0-9][a-zA-Z0-9_-]*$")
    name: str = Field(..., min_length=2, max_length=128)
    connection_type: ConnectionType
    description: str | None = Field(default=None, max_length=500)
    config: dict[str, Any] = Field(default_factory=dict)
    secret: str | None = Field(default=None, max_length=512)
    is_active: bool = True


class ExternalConnectionUpdate(BaseModel):
    name: str | None = Field(default=None, min_length=2, max_length=128)
    description: str | None = Field(default=None, max_length=500)
    config: dict[str, Any] | None = None
    secret: str | None = Field(default=None, max_length=512)
    clear_secret: bool = False
    is_active: bool | None = None


class ExternalConnectionPublic(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    slug: str
    name: str
    connection_type: str
    is_system_default: bool
    is_active: bool
    description: str | None
    config: dict[str, Any]
    has_secret: bool
    secret_updated_at: datetime | None
    last_test_status: str | None
    last_test_message: str | None
    last_tested_at: datetime | None
    updated_by: str | None
    updated_at: datetime | None


class ExternalConnectionTestRequest(BaseModel):
    config: dict[str, Any] | None = None
    secret: str | None = Field(default=None, max_length=512)


class ExternalConnectionTestResponse(BaseModel):
    ok: bool
    status: str
    message: str
    duration_ms: int
    tested_at: datetime


class QueryPolicyPublic(BaseModel):
    pi_query_max_period_days: int
    pi_query_visual_max_points_per_tag: int
    timescaledb_query_cache_ttl_seconds: int
    sip_oracle_timeout_seconds: int
    sip_oracle_max_rows: int
    updated_at: datetime | None = None
    updated_by: str | None = None


class QueryPolicyUpdate(BaseModel):
    pi_query_max_period_days: int = Field(..., ge=1, le=3660)
    pi_query_visual_max_points_per_tag: int = Field(..., ge=100, le=5000)
    timescaledb_query_cache_ttl_seconds: int = Field(..., ge=1, le=300)
    sip_oracle_timeout_seconds: int = Field(..., ge=1, le=120)
    sip_oracle_max_rows: int = Field(..., ge=1, le=20000)


class UserSessionPublic(BaseModel):
    id: int
    user_id: str
    username: str
    role: str | None = None
    ip_address: str | None = None
    user_agent: str | None = None
    created_at: datetime
    last_seen_at: datetime
    expires_at: datetime
    revoked_at: datetime | None = None
    revoked_by: str | None = None
    is_active: bool
    is_current: bool = False


class AuditLogPublic(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    created_at: datetime
    actor_user_id: str | None = None
    actor_username: str
    action: str
    resource_type: str
    resource_id: str | None = None
    summary: str
    ip_address: str | None = None
    metadata_json: dict[str, Any] | None = None


class AuditLogPage(BaseModel):
    items: list[AuditLogPublic]
    total: int
    limit: int
    offset: int


class SystemErrorPublic(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    created_at: datetime
    source: str
    severity: str
    code: str | None = None
    message: str
    details: str | None = None
    request_path: str | None = None
    request_method: str | None = None
    actor_username: str | None = None
    resolved: bool
    resolved_at: datetime | None = None
    resolved_by: str | None = None


class SystemErrorPage(BaseModel):
    items: list[SystemErrorPublic]
    total: int
    unresolved_count: int
    limit: int
    offset: int


class AdminOpsOverview(BaseModel):
    unresolved_errors_count: int
    active_sessions_count: int
    services: dict[str, Any]
    query_policy: QueryPolicyPublic
