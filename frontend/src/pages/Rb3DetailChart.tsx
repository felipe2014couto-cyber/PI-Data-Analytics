import { useMemo, useState } from "react";
import { TimeSeriesChart } from "../components/TimeSeriesChart";
import { buildChartData } from "../utils/chartData";
import type { CepVariableSeries } from "../types";

export default function DetailChart({ series, start, end }: { series: CepVariableSeries; start: string; end: string }) {
  const [visible, setVisible] = useState<{ start: Date; end: Date } | null>(null);
  const { chart, limits, baseStart, baseEnd } = useMemo(() => {
    const result = buildChartData({
      start_time: start, end_time: end, mode: "recorded", errors: [],
      series: ([
        ["Medição", "value"], ["Limite inferior", "lower_limit"], ["Limite superior", "upper_limit"],
      ] as const).map(([label, field], index) => ({
        tag_id: index + 1, tag_name: label, display_name: label, equipment: null, section: null,
        variable_type: null, unit: null, data_type: "REAL",
        points: series.points.map(point => ({
          timestamp: point.timestamp, value: point[field] === -999 ? null : point[field],
          good: true, questionable: false, substituted: false,
        })),
      })),
    }, { ignoreBadQuality: false });
    const [measurement, ...limits] = result.series;
    return {
      chart: { ...result, series: measurement ? [measurement] : [] },
      limits: limits.map(limit => ({ ...limit, color: "#dc3545" })),
      baseStart: new Date(start), baseEnd: new Date(end),
    };
  }, [series, start, end]);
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
