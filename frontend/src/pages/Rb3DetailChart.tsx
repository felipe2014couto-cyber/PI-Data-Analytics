import { useEffect, useMemo, useState } from "react";
import { timeSeriesApi } from "../api";
import { TimeSeriesChart } from "../components/TimeSeriesChart";
import { buildChartData } from "../utils/chartData";
import type { CepVariableSeries, TimeSeriesSeries } from "../types";

const UM_SERIES_COLOR = "#7b1fa2";

export default function DetailChart({
  series,
  start,
  end,
  umTagId,
}: {
  series: CepVariableSeries;
  start: string;
  end: string;
  umTagId?: number | null;
}) {
  const [visible, setVisible] = useState<{ start: Date; end: Date } | null>(null);
  const [umSeries, setUmSeries] = useState<TimeSeriesSeries | null>(null);

  useEffect(() => {
    setUmSeries(null);
    if (!umTagId) return;
    const controller = new AbortController();
    const startMs = Date.parse(start);
    const seedStart = Number.isFinite(startMs) ? new Date(startMs - 30 * 60_000).toISOString() : start;
    void timeSeriesApi
      .query(
        {
          tag_ids: [umTagId],
          start_time: seedStart,
          end_time: end,
          mode: "recorded",
          target_points_per_tag: 1200,
        },
        controller.signal,
      )
      .then((res) => {
        if (controller.signal.aborted) return;
        const raw = res.series[0] ?? null;
        if (!raw || !Number.isFinite(startMs)) {
          setUmSeries(raw);
          return;
        }
        let seed: TimeSeriesSeries["points"][number] | null = null;
        const inside: TimeSeriesSeries["points"] = [];
        for (const pt of raw.points) {
          const ts = Date.parse(pt.timestamp);
          if (ts <= startMs) {
            seed = pt;
          } else {
            inside.push(pt);
          }
        }
        const normalized = seed
          ? [{ ...seed, timestamp: start, is_boundary_seed: true }, ...inside]
          : inside;
        setUmSeries({ ...raw, points: normalized });
      })
      .catch(() => {
        // Keep main CEP chart functional if UM series is unavailable.
      });
    return () => controller.abort();
  }, [umTagId, start, end]);

  const { chart, limits, baseStart, baseEnd } = useMemo(() => {
    const cepInputs: TimeSeriesSeries[] = ([
      ["Medição", "value", -1],
      ["Limite inferior", "lower_limit", -2],
      ["Limite superior", "upper_limit", -3],
    ] as const).map(([label, field, tagId]) => ({
      tag_id: tagId,
      tag_name: label,
      display_name: label,
      equipment: null,
      section: null,
      variable_type: null,
      unit: null,
      data_type: "REAL",
      points: series.points.map((point) => ({
        timestamp: point.timestamp,
        value: point[field] === -999 ? null : point[field],
        good: true,
        questionable: false,
        substituted: false,
      })),
    }));

    if (umSeries && umSeries.points.length > 0) {
      cepInputs.push({
        ...umSeries,
        tag_id: -4,
        display_name: "UM",
      });
    }

    const result = buildChartData(
      {
        start_time: start,
        end_time: end,
        mode: "recorded",
        errors: [],
        series: cepInputs,
      },
      { ignoreBadQuality: false },
    );

    const measurement = result.series.find((s) => s.tagId === -1);
    const umChart = result.series.find((s) => s.tagId === -4);
    const limitEntries = result.series.filter((s) => s.tagId === -2 || s.tagId === -3);

    const mainSeries = [
      ...(measurement ? [{ ...measurement, showSymbol: true }] : []),
      ...(umChart ? [{ ...umChart, color: UM_SERIES_COLOR, yAxisIndex: 1 }] : []),
    ];

    return {
      chart: { ...result, series: mainSeries },
      limits: limitEntries.map((limit) => ({ ...limit, color: "#dc3545" })),
      baseStart: new Date(start),
      baseEnd: new Date(end),
    };
  }, [series, umSeries, start, end]);

  return <TimeSeriesChart chart={chart} limitSeries={limits}
    equipment={null} start={visible?.start ?? baseStart} end={visible?.end ?? baseEnd}
    baseStart={baseStart} baseEnd={baseEnd} isZoomed={visible !== null}
    viewportControlled
    onVisibleWindowChange={(windowStart, windowEnd) => {
      setVisible({ start: windowStart, end: windowEnd });
      return "applied";
    }}
    onRestoreInitialZoom={() => setVisible(null)}
    mode="recorded" visualization="line" enableZoomKeyboardUndo titleLabel={series.variable_name} />;
}
