"""Schemas for shared dashboard menu tree and persisted dashboard layouts."""
from __future__ import annotations

from datetime import datetime
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field


class DashboardMenuItem(BaseModel):
    model_config = ConfigDict(extra="ignore")

    id: str = Field(..., min_length=1, max_length=128)
    name: str = Field(..., min_length=1, max_length=120)
    parentId: str | None = Field(default=None, max_length=128)
    equipmentId: int | None = None
    kind: Literal["folder", "rb3-process"] | None = None


class DashboardMenuResponse(BaseModel):
    items: list[DashboardMenuItem]
    has_saved_menu: bool = False


class DashboardMenuUpdate(BaseModel):
    items: list[DashboardMenuItem]


class DashboardLayoutResponse(BaseModel):
    placements: list[dict[str, Any]] | None = None
    auto_refresh_seconds: int | None = None
    updated_at: datetime | None = None
    updated_by: str | None = None


class DashboardLayoutUpdate(BaseModel):
    placements: list[dict[str, Any]] | None = None
    auto_refresh_seconds: int | None = Field(default=None, ge=0, le=86400)
