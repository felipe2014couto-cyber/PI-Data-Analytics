"""Indexed visual reduction over immutable completed CEP executions."""
from __future__ import annotations

import math
from bisect import bisect_left, bisect_right
from collections import OrderedDict
from datetime import datetime

from app.schemas.cep_analysis import CepVariableSeries

_FIELDS = ("value", "lower_limit", "upper_limit")


def _valid(value: float | None) -> bool:
    return value is not None and value != -999 and math.isfinite(value)


class CepPlotIndex:
    """Index timestamps, counts and gap edges once, then search zooms in O(log n)."""

    def __init__(self, series: CepVariableSeries):
        self.series = series
        self.timestamps = [point.timestamp for point in series.points]
        self.evaluated = [0]
        self.gap_edges: list[int] = []
        previous = None
        for index, point in enumerate(series.points):
            validity = tuple(_valid(getattr(point, field)) for field in _FIELDS)
            classified = all(validity) and point.lower_limit <= point.upper_limit
            self.evaluated.append(self.evaluated[-1] + classified)
            if previous is not None and validity != previous:
                self.gap_edges.extend((index - 1, index))
            previous = validity
        self.gap_edges = sorted(set(self.gap_edges))
        self.windows: OrderedDict[tuple[datetime, datetime, int], CepVariableSeries] = OrderedDict()

    def build(self, start: datetime, end: datetime, target_points: int) -> CepVariableSeries:
        key = (start, end, target_points)
        if key in self.windows:
            self.windows.move_to_end(key)
            return self.windows[key]
        left = bisect_left(self.timestamps, start)
        right = bisect_left(self.timestamps, end)
        points = self.series.points[left:right]
        selected = points
        if len(points) > max(5000, target_points):
            bucket_count = max(1, target_points // 8)
            duration = (end - start).total_seconds()
            buckets: dict[int, list[int]] = {}
            edge_start = bisect_left(self.gap_edges, left)
            edge_end = bisect_left(self.gap_edges, right)
            keep = {index - left for index in self.gap_edges[edge_start:edge_end]}
            for index, point in enumerate(points):
                bucket = min(bucket_count - 1, int((point.timestamp - start).total_seconds() / duration * bucket_count))
                buckets.setdefault(bucket, []).append(index)
            for indices in buckets.values():
                keep.update((indices[0], indices[-1]))
                for field in _FIELDS:
                    valid = [index for index in indices if _valid(getattr(points[index], field))]
                    if valid:
                        keep.add(min(valid, key=lambda index: getattr(points[index], field)))
                        keep.add(max(valid, key=lambda index: getattr(points[index], field)))
            selected = [points[index] for index in sorted(keep)]
        plot = self.series.model_copy(update={
            "points": selected,
            # Keep the line clipped at the viewport edges without counting
            # surrounding events as samples inside the selected interval.
            "plot_context_points": (
                self.series.points[max(0, left - 1):left] + self.series.points[right:right + 1]
            ),
            "non_conforming_points": [],
            "source_point_count": right - left,
            "source_evaluated_point_count": self.evaluated[right] - self.evaluated[left],
            "aggregated": len(selected) < len(points),
            "period_start": start,
            "period_end": end,
        })
        self.windows[key] = plot
        while len(self.windows) > 16 or sum(len(item.points) for item in self.windows.values()) > 100000:
            self.windows.popitem(last=False)
        return plot


class CepPlotCache:
    """Bounded cache; identities retain their source object to avoid stale ID reuse."""

    def __init__(self):
        self.indexes: OrderedDict[int, CepPlotIndex] = OrderedDict()

    def index(self, series: CepVariableSeries) -> CepPlotIndex:
        identity = id(series)
        index = self.indexes.get(identity)
        if index is None:
            index = CepPlotIndex(series)
            self.indexes[identity] = index
        else:
            self.indexes.move_to_end(identity)
        while len(self.indexes) > 8 or sum(len(item.timestamps) for item in self.indexes.values()) > 500000:
            self.indexes.popitem(last=False)
        return index

    def build(self, series: CepVariableSeries, start: datetime, end: datetime, target_points: int) -> CepVariableSeries:
        return self.index(series).build(start, end, target_points)

    def at_or_before(self, series: CepVariableSeries, timestamp: datetime):
        index = self.index(series)
        position = bisect_right(index.timestamps, timestamp) - 1
        return series.points[position] if position >= 0 else None

    def nearest(self, series: CepVariableSeries, timestamp: datetime):
        index = self.index(series)
        position = bisect_left(index.timestamps, timestamp)
        candidates = [item for item in (position - 1, position) if 0 <= item < len(series.points)]
        if not candidates:
            return None
        chosen = min(candidates, key=lambda item: abs((index.timestamps[item] - timestamp).total_seconds()))
        return series.points[chosen]


def build_cep_plot(series: CepVariableSeries, start: datetime, end: datetime, target_points: int) -> CepVariableSeries:
    """Uncached entry point for callers without a completed-execution cache."""
    return CepPlotIndex(series).build(start, end, target_points)
