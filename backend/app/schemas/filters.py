"""Shared Pydantic schemas for unified quality and rule-based sample filtering."""
from __future__ import annotations

from typing import Dict, List, Literal, Optional, Union

from pydantic import BaseModel


class QualityFilterRequest(BaseModel):
    exclude_bad: bool = True
    exclude_questionable: bool = True
    exclude_substituted: bool = True


class FilterRuleRequest(BaseModel):
    kind: Literal["numeric", "text", "weekday", "timeRange", "excludeValue"]
    tag_id: Optional[int] = None
    section_tag_map: Optional[Dict[int, int]] = None
    operator: Optional[str] = None
    value: Optional[Union[float, str, bool]] = None
    second_value: Optional[float] = None
    case_sensitive: bool = False
    value_type: Optional[Literal["number", "string", "boolean"]] = None
    days: Optional[List[str]] = None
    start_time: Optional[str] = None
    end_time: Optional[str] = None
    timezone: Optional[str] = None
