"""Pydantic schemas for server-side Box Plot statistical summaries."""
from __future__ import annotations

from datetime import datetime, timezone
from typing import List, Literal, Optional

from pydantic import BaseModel, Field, field_validator

from app.schemas.filters import FilterRuleRequest, QualityFilterRequest
from app.schemas.pi import AnalysisFilterRequest

BoxPlotGroupBy = Literal["none", "day", "week", "month", "quarter"]
BoxPlotSource = Literal["cagg_daily", "raw_sql", "sqlite_fallback", "mixed"]
BoxPlotQualityFilter = QualityFilterRequest
BoxPlotFilterRule = FilterRuleRequest


class BoxPlotRequest(BaseModel):
    tag_ids: List[int] = Field(..., min_length=1)
    start_time: datetime
    end_time: datetime
    group_by: BoxPlotGroupBy = "none"
    ignore_bad_quality: bool = True
    timezone: str = Field(default="America/Sao_Paulo", max_length=64)
    section_id: Optional[int] = None
    analysis_filters: Optional[List[AnalysisFilterRequest]] = None
    quality_filter: Optional[BoxPlotQualityFilter] = None
    filter_rules: Optional[List[BoxPlotFilterRule]] = None
    max_outliers_per_bucket: int = Field(default=200, ge=0, le=1000)

    @field_validator("start_time", "end_time")
    @classmethod
    def _ensure_utc(cls, value: datetime) -> datetime:
        if value.tzinfo is None:
            return value.replace(tzinfo=timezone.utc)
        return value.astimezone(timezone.utc)


class BoxPlotBucket(BaseModel):
    key: str
    label: str
    bucket_start: datetime
    bucket_end: datetime
    count: int
    min: float
    lower_whisker: float
    q1: float
    median: float
    q3: float
    upper_whisker: float
    max: float
    mean: Optional[float] = None
    stddev: Optional[float] = None
    iqr: float
    lower_fence: float
    upper_fence: float
    outlier_count: int
    outlier_percentage: float
    outliers: List[float]
    outliers_truncated: bool


class BoxPlotSeries(BaseModel):
    tag_id: int
    tag_name: str
    display_name: str
    unit: Optional[str] = None
    buckets: List[BoxPlotBucket]


class BoxPlotExecutionMetadata(BaseModel):
    source: BoxPlotSource
    duration_ms: float
    used_approximate_percentiles: bool
    total_samples: int


class BoxPlotResponse(BaseModel):
    start_time: datetime
    end_time: datetime
    group_by: BoxPlotGroupBy
    timezone: str
    series: List[BoxPlotSeries]
    query_execution: BoxPlotExecutionMetadata
