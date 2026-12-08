import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { EChartsOption, ECharts } from "echarts";
import { Overlay, Popover } from "react-bootstrap";

import { EChartsWrapper } from "./EChartsWrapper";
import { ScaleConfigurationPanel, type ScaleSeriesInfo } from "./ScaleConfigurationPanel";
import type { ChartBuildResult, ChartSeries } from "../utils/chartData";
import { resolveNormLimitStateAtTimestamp, type NormLimitSeries } from "../utils/normLimitSeries";
import type { UmChartSeries } from "../utils/umChartSeries";
import type {
  AxisRangeConfig,
  MetricLimits,
  ScaleMode,
  SeriesAssignment,
  SeriesAxis,
  SeriesVisualConfiguration,
  TimeSeriesMode,
  VisualizationType,
  VisualRulesState,
} from "../types";
import { formatNumericValue } from "../utils/values";
import { resolveNumericCursorValue } from "../utils/cursorValue";
import { findProductionUnitSegment, formatOocValue, formatProductionUnitValue, productionUnitRuleLabel, productionUnitTooltip } from "../utils/productionUnitChart";

const SAMPLE_THRESHOLD = 1200;
const AREA_ZOOM_DRAG_THRESHOLD_PX = 6;

interface ZoomRange {
  start: number;
  end: number;
  startValue?: number;
  endValue?: number;
  snapshotKey?: string;
}

function isEditableKeyboardTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLSelectElement ||
    target.isContentEditable
  ) return true;
  return target.closest('[contenteditable="true"], [contenteditable=""]') !== null;
}


export type ZoomQueryOutcome = "applied" | "rejected" | "superseded";
export type ZoomChangeReason = "selection" | "undo";

type InteractionState = "idle" | "zoomSelecting" | "markerDragging";

interface AreaPointerCandidate {
  pointerId: number;
  startX: number;
  startY: number;
  lastY: number;
  moved: boolean;
}

function formatElapsed(value: number): string {
  const totalSeconds = Math.max(0, Math.round(value / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

function buildStringCategoryIndex(chart: ChartBuildResult): { labels: string[]; index: Map<string, number> } {
  const labels: string[] = [];
  const index = new Map<string, number>();
  const hasStringSeries = chart.series.some((series) => series.dataType === "STRING");
  for (const series of chart.series) {
    if (series.dataType !== "STRING" && !(hasStringSeries && series.dataType === "DIGITAL")) continue;
    const seriesKey = series.seriesInstanceId ?? `tag:${series.tagId}`;
    for (const value of series.stateValues) {
      const key = `${seriesKey}\u0000${value}`;
      if (index.has(key)) continue;
      index.set(key, labels.length);
      labels.push(`${series.displayName} (${series.tagName}): ${value === "" ? "(vazio)" : value}`);
    }
  }
  return { labels, index };
}

interface TooltipSeries {
  seriesId: string;
  displayName: string;
  tagName: string;
  unit: string | null;
  dataType?: ChartSeries["dataType"];
  stateValues?: string[];
  step?: boolean | null;
  points?: Array<[number, number | null]>;
  qualitySeries?: Array<[number, number]>;
  /** Series principal numérica (processa value) */
  value: (point: TimeSeriesPoint) => string;
  /** Para pontos textuais (UM) */
  categoricalCode?: (point: TimeSeriesPoint, umCategories?: string[]) => string;
}

interface TimeSeriesPoint {
  timestamp: string;
  value: unknown;
  good?: boolean;
  questionable?: boolean;
  substituted?: boolean;
}

interface TooltipSeriesState {
  main: TooltipSeries[];
  limits: TooltipSeries[];
  um: TooltipSeries | null;
  umCategories: string[];
}

export interface TimeSeriesChartProps {
  chart: ChartBuildResult;
  equipment: string | null;
  start: Date;
  end: Date;
  baseStart?: Date;
  baseEnd?: Date;
  isZoomed?: boolean;
  viewportControlled?: boolean;
  mode: TimeSeriesMode;
  loading?: boolean;
  titleLabel?: string;
  visualRules?: VisualRulesState;
  scaleMode?: ScaleMode;
  onScaleModeChange?: (mode: ScaleMode) => void;
  yAxisRange?: AxisRangeConfig;
  onYAxisRangeChange?: (range: AxisRangeConfig) => void;
  secondaryYAxisRange?: AxisRangeConfig;
  onSecondaryYAxisRangeChange?: (range: AxisRangeConfig) => void;
  onFitScaleToVisible?: () => void;
  onSeriesAxisChange?: (seriesId: string | number, axis: SeriesAxis) => void;
  scaleSeries?: ScaleSeriesInfo[];
  seriesAssignments?: SeriesAssignment[];
  visualization?: VisualizationType;
  metricLimits?: MetricLimits | null;
  metricLabel?: string | null;
  enableScaleControl?: boolean;
  limitSeries?: ChartSeries[];
  normLimitSeries?: NormLimitSeries[];
  hidePhysicalNormLimits?: boolean;
  umSeries?: UmChartSeries | null;
  unitBands?: Array<{ start: number; end: number; label: string }>;
  pinnedCursorTs?: number | null;
  onClearCursor?: () => void;
  onPinnedCursorChange?: (ts: number | null) => void;
  markers?: number[];
  onMarkersChange?: (markers: number[]) => void;
  syncGroup?: string;
  enableZoomKeyboardUndo?: boolean;
  zoomUndoAvailable?: boolean;
  onZoomUndo?: () => void;
  zoomSnapshotKey?: string;
  zoomDataContextKey?: string | null;
  onVisibleWindowChange?: (
    start: Date,
    end: Date,
    reason: ZoomChangeReason,
    snapshotKey?: string,
  ) => Promise<ZoomQueryOutcome> | ZoomQueryOutcome;
  onRestoreInitialZoom?: () => void;

}

const QUALITY_LABELS: Record<number, string> = {
  1: "Substituido",
  2: "Questionavel",
  3: "Ruim",
};

function qualityText(quality: number | null | undefined): string {
  if (quality === undefined || quality === null || quality === 0) return "";
  return QUALITY_LABELS[Number(quality)] ?? "Ruim";
}

function escapeHtml(value: unknown): string {
  if (value === null || value === undefined) return "";
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const SAO_PAULO_DATE_TIME_FORMATTER = new Intl.DateTimeFormat("pt-BR", {
  timeZone: "America/Sao_Paulo",
  day: "2-digit",
  month: "2-digit",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
});

const SAO_PAULO_TIME_FORMATTER = new Intl.DateTimeFormat("pt-BR", {
  timeZone: "America/Sao_Paulo",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
});

function formatDateTimeSaoPaulo(dateOrMs: number | Date): string {
  try {
    const date = typeof dateOrMs === "number" ? new Date(dateOrMs) : dateOrMs;
    if (Number.isNaN(date.getTime())) return "";
    const parts = SAO_PAULO_DATE_TIME_FORMATTER.formatToParts(date);
    const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
    return `${get("day")}/${get("month")}/${get("year")} ${get("hour")}:${get("minute")}:${get("second")}`;
  } catch {
    return "";
  }
}

function formatTimeSaoPaulo(dateOrMs: number | Date): string {
  try {
    const date = typeof dateOrMs === "number" ? new Date(dateOrMs) : dateOrMs;
    if (Number.isNaN(date.getTime())) return "";
    const parts = SAO_PAULO_TIME_FORMATTER.formatToParts(date);
    const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
    return `${get("hour")}:${get("minute")}:${get("second")}`;
  } catch {
    return "";
  }
}

function findActiveUmStep(
  steps: Array<[number, number, string]>,
  timestampMs: number,
): [number, number, string] | null {
  if (steps.length === 0) return null;
  if (timestampMs < steps[0][0]) return null;
  let low = 0;
  let high = steps.length - 1;
  let result: [number, number, string] | null = null;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (steps[mid][0] <= timestampMs) {
      result = steps[mid];
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return result;
}

function buildTooltip(
  chart: ChartBuildResult,
  state: TooltipSeriesState,
  _startLocal: string,
  _endLocal: string,
  umSeries?: UmChartSeries | null,
  stringCategoryIndex?: Map<string, number>,
  getUnitHoverTimestamp?: () => number | null,
) {
  const qualityBySeries = new Map<string, Map<number, number>>();
  for (const s of chart.series) {
    const id = s.seriesInstanceId ?? `tag:${s.tagId}`;
    const qMap = new Map<number, number>();
    if (Array.isArray(s.qualitySeries)) {
      for (const item of s.qualitySeries) {
        if (Array.isArray(item)) {
          qMap.set(item[0], item[1]);
        }
      }
    }
    qualityBySeries.set(id, qMap);
  }
  if (umSeries) {
    const id = `um:${umSeries.seriesInstanceId}`;
    const qMap = new Map<number, number>();
    if (Array.isArray(umSeries.qualitySeries)) {
      for (const item of umSeries.qualitySeries) {
        if (Array.isArray(item)) {
          qMap.set(item[0], item[1]);
        }
      }
    }
    qualityBySeries.set(id, qMap);
  }

  const bySeriesId = new Map<string, TooltipSeries>();
  for (const s of state.main) bySeriesId.set(s.seriesId, s);
  for (const s of state.limits) bySeriesId.set(s.seriesId, s);
  if (state.um) bySeriesId.set(state.um.seriesId, state.um);

  return (params: unknown) => {
    try {
      if (!Array.isArray(params) || params.length === 0) {
        return "";
      }
      const first = params[0] as {
        axisValue?: number | string;
        axisValueLabel?: string;
        value?: [number, unknown] | number;
      };

      let hoveredTs: number | null = null;
      if (typeof first.axisValue === "number" && Number.isFinite(first.axisValue)) {
        hoveredTs = first.axisValue;
      } else if (
        Array.isArray(first.value) &&
        typeof first.value[0] === "number" &&
        Number.isFinite(first.value[0])
      ) {
        hoveredTs = first.value[0];
      }

      if (chart.series.some((series) => series.unitAggregation)) {
        hoveredTs = getUnitHoverTimestamp?.() ?? hoveredTs;
      }
      const lines: string[] = [];
      if (chart.comparisonType === "periods" && hoveredTs !== null) {
        lines.push(
          `<div style="font-weight:600;margin-bottom:4px">Decorrido ${escapeHtml(formatElapsed(hoveredTs))}</div>`,
        );
      } else if (hoveredTs !== null) {
        const formattedDate = formatDateTimeSaoPaulo(hoveredTs);
        lines.push(
          `<div style="font-weight:600;margin-bottom:4px">Data e hora: ${escapeHtml(formattedDate || first.axisValueLabel || "")}</div>`,
        );
      } else {
        lines.push(
          `<div style="font-weight:600;margin-bottom:4px">${escapeHtml(first.axisValueLabel ?? "")}</div>`,
        );
      }

      const seen = new Set<string>();
      if (hoveredTs !== null && chart.series.some((series) => series.unitAggregation)) {
        for (const series of chart.series) {
          if (series.unitAggregation) lines.push(productionUnitTooltip(series.unitAggregation, hoveredTs, series.displayName, series.unit));
        }
        return lines.join("");
      }
      for (const entry of params as Array<{
        seriesId?: string;
        seriesName: string;
        value?: [number, unknown] | number;
        dataIndex?: number;
        marker?: string;
      }>) {
        let series = (entry.seriesId ? bySeriesId.get(entry.seriesId) : undefined) ||
          Array.from(bySeriesId.values()).find((s) => s.displayName === entry.seriesName);
        if (!series) continue;
        const seriesId = series.seriesId;
        if (seen.has(seriesId)) continue;
        seen.add(seriesId);

        if (series.categoricalCode && umSeries) {
          let umText = "(sem dado)";
          let umQuality: number | null = null;
          if (hoveredTs !== null && Number.isFinite(hoveredTs)) {
            const activeStep = findActiveUmStep(umSeries.steps, hoveredTs);
            if (activeStep) {
              umText = activeStep[2] || "(sem dado)";
              umQuality = qualityBySeries.get(seriesId)?.get(activeStep[0]) ?? null;
            }
          } else if (Array.isArray(entry.value)) {
            const v = entry.value[1];
            if (typeof v === "number" && v >= 0 && v < state.umCategories.length) {
              umText = state.umCategories[v];
            } else if (v !== null && v !== undefined) {
              umText = String(v);
            }
          }
          const qText = qualityText(umQuality);
          const qualitySuffix = qText ? ` - ${escapeHtml(qText)}` : "";
          const marker = entry.marker ?? "";
          lines.push(
            `<div>${marker} <strong>${escapeHtml(series.displayName)}</strong>: ${escapeHtml(umText)}${qualitySuffix}</div>`,
          );
          continue;
        }

        let sampleTs: number | null = null;
        let rawVal: unknown = null;
        if (Array.isArray(entry.value)) {
          sampleTs = typeof entry.value[0] === "number" ? entry.value[0] : null;
          rawVal = entry.value[1];
        } else if (typeof entry.value === "number") {
          rawVal = entry.value;
        }

        let cursorValueSource: string | null = null;
        if (series.dataType === "REAL" && hoveredTs !== null && series.points) {
          const cursorValue = resolveNumericCursorValue(
            series.points, hoveredTs, series.step, series.qualitySeries,
          );
          if (cursorValue.source === "GAP") {
            rawVal = null;
            sampleTs = hoveredTs;
          } else if (cursorValue.value !== null) {
            rawVal = cursorValue.value;
            sampleTs = hoveredTs;
            cursorValueSource = cursorValue.source;
          }
        }

        if (
          seriesId.startsWith("limit:") &&
          (rawVal === null || rawVal === undefined || (typeof rawVal === "number" && !Number.isFinite(rawVal)))
        ) {
          continue;
        }

        let quality: number | null = null;
        if (sampleTs !== null) {
          const q = qualityBySeries.get(seriesId)?.get(sampleTs);
          if (typeof q === "number") quality = q;
        }

        let valueText = "(sem dado)";
        // STRING series carry their categorical index as a number in statePoints;
        // resolve it back to the original text so the tooltip shows the real value.
        if (series.dataType === "STRING" || series.dataType === "DIGITAL") {
          if (typeof rawVal === "number" && Number.isInteger(rawVal)) {
            const matchedState = (series.stateValues ?? []).find((state) =>
              stringCategoryIndex?.get(`${seriesId}\u0000${state}`) === rawVal,
            );
            if (matchedState !== undefined) valueText = matchedState === "" ? "(texto vazio)" : matchedState;
          } else if (rawVal !== null && rawVal !== undefined && rawVal !== "") {
            valueText = String(rawVal);
          }
        } else if (rawVal !== null && rawVal !== undefined && rawVal !== "") {
          if (typeof rawVal === "number") {
            const formatted = Number.isFinite(rawVal) ? formatNumericValue(rawVal) : "(sem dado)";
            valueText = rawVal <= -999 && (series.displayName.toLowerCase().includes("limite") || String(series.tagName).toLowerCase().includes("lim"))
              ? `${formatted} (Sem limite ativo / Parada)`
              : formatted;
          } else {
            valueText = formatNumericValue(String(rawVal));
          }
        }

        const unitSuffix = series.unit && valueText !== "(sem dado)" && series.dataType !== "STRING" ? ` ${escapeHtml(series.unit)}` : "";
        const qText = qualityText(quality);
        const qualitySuffix = qText ? ` - ${escapeHtml(qText)}` : "";
        const stateNotice = (series.dataType === "STRING" || series.dataType === "DIGITAL") && valueText !== "(sem dado)"
          ? ` <span style="color:#888;font-size:0.85em">(estado mantido em degraus até o próximo evento)</span>`
          : "";
        const derivedNotice = cursorValueSource === "LINEAR_BETWEEN_RECORDED"
          ? ` <span style="color:#888;font-size:0.85em">(valor visual derivado entre eventos RECORDED; não é uma amostra)</span>`
          : cursorValueSource === "STEP_STATE"
            ? ` <span style="color:#888;font-size:0.85em">(último estado RECORDED)</span>`
            : "";

        let sampleNotice = "";
        if (
          sampleTs !== null &&
          hoveredTs !== null &&
          Math.abs(sampleTs - hoveredTs) >= 1000 &&
          !seriesId.startsWith("norm-") &&
          !seriesId.startsWith("limit")
        ) {
          const sampleTimeStr = formatTimeSaoPaulo(sampleTs);
          if (sampleTimeStr) {
            sampleNotice = ` <span style="color:#888;font-size:0.85em">(amostra: ${escapeHtml(sampleTimeStr)})</span>`;
          }
        }

        const marker = entry.marker ?? "";
        lines.push(
          `<div>${marker} <strong>${escapeHtml(series.displayName)}</strong>: ${escapeHtml(valueText)}${unitSuffix}${sampleNotice}${qualitySuffix}${stateNotice}${derivedNotice}</div>`,
        );
      }

      return lines.join("");
    } catch (err) {
      console.error("Erro no formatador do tooltip:", err);
      return "";
    }
  };
}

function buildStateTooltip(chart: ChartBuildResult) {
  return (params: unknown) => {
    if (!Array.isArray(params) || params.length === 0) {
      return "";
    }
    const entry = params[0] as {
      axisValueLabel?: string;
      dataIndex: number;
      marker: string;
      seriesIndex: number;
      seriesName: string;
    };
    const series = chart.series[entry.seriesIndex];
    if (!series) return "";
    const stateIndex = series.statePoints[entry.dataIndex]?.[1];
    const rawState = stateIndex === null || stateIndex === undefined
      ? "(sem dado)"
      : series.stateValues[stateIndex] ?? "-";
    const state = rawState === "" ? "(texto vazio)" : rawState;
    const quality = series.stateQualitySeries[entry.dataIndex]?.[1];
    return [
      `<div style="font-weight:600">${entry.axisValueLabel ?? ""}</div>`,
      `<div>${entry.marker} <strong>${entry.seriesName}</strong> (${series.tagName}): ${state}` +
        (quality !== undefined ? ` - ${QUALITY_LABELS[quality] ?? "Ruim"}` : "") +
        `</div>`,
    ].join("");
  };
}

function isolatedPointSymbols(points: Array<[number, number | null]>) {
  return (_value: unknown, { dataIndex }: { dataIndex: number }) =>
    points[dataIndex]?.[1] != null &&
    points[dataIndex - 1]?.[1] == null &&
    points[dataIndex + 1]?.[1] == null ? 5 : 0;
}

function buildStateOption(props: TimeSeriesChartProps): EChartsOption {
  const { chart, equipment, start, end, pinnedCursorTs, onClearCursor } = props;
  const series = chart.series[0];
  const markLine =
    pinnedCursorTs !== null && pinnedCursorTs !== undefined && Number.isFinite(pinnedCursorTs)
      ? {
          silent: true,
          symbol: ["none", "none"],
          data: [
            {
              name: "Cursor",
              xAxis: pinnedCursorTs,
              lineStyle: { color: "#0d3b66", width: 2, type: "dashed" as const },
              label: {
                show: true,
                formatter: () => formatTimeSaoPaulo(pinnedCursorTs),
                position: "insideEndTop" as const,
                backgroundColor: "#0d3b66",
                color: "#ffffff",
                borderRadius: 3,
                padding: [2, 6],
                fontSize: 11,
                fontWeight: "bold" as const,
              },
              emphasis: { disabled: true },
            },
          ],
        }
      : undefined;

  return {
    title: {
      text: `${equipment ?? "Equipamento"} | Estados registrados`,
      subtext: `${start.toLocaleString("pt-BR")} ate ${end.toLocaleString("pt-BR")}`,
      left: "center",
    },
    tooltip: {
      triggerOn: "none",
      trigger: "axis",
      alwaysShowContent: Boolean(pinnedCursorTs),
      axisPointer: { type: "cross", label: { backgroundColor: "#0d3b66" } },
      formatter: buildStateTooltip(chart),
    },
    legend: { type: "scroll", bottom: 24, data: series ? [series.displayName] : [] },
    grid: { left: 100, right: 24, top: 70, bottom: 56 },
    xAxis: {
      type: chart.comparisonType === "periods" ? "value" : "time",
      min: chart.comparisonType === "periods" ? undefined : start.getTime(),
      max: chart.comparisonType === "periods" ? undefined : end.getTime(),
      name: chart.comparisonType === "periods" ? "Tempo decorrido" : undefined,
      axisLabel: {
        color: "#1f2d3d",
        formatter: chart.comparisonType === "periods" ? (value: number) => formatElapsed(value) : undefined,
      } as Record<string, unknown>,
    },
    yAxis: {
      type: "category",
      data: chart.categories,
      axisLabel: { color: "#1f2d3d" },
    },
    toolbox: {
      right: 16,
      top: 8,
      itemSize: 15,
      itemGap: 10,
      feature: {
        dataZoom: {
          yAxisIndex: "none",
          title: { zoom: "Zoom", back: "" },
          // ECharts keeps a separate toolbox-only history that misses inside
          // dataZoom events. The visible back control below uses our viewport
          // history instead; leave the native back icon inert and invisible.
          // A transparent 1×1 image reserves a valid icon box for ECharts.
          // A degenerate vector path produces NaN transforms for the whole toolbox.
          icon: { back: "image://data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=" },
          brushStyle: {
            borderColor: "#1976d2",
            borderWidth: 1,
            color: "rgba(25, 118, 210, 0.14)",
          },
        },
        myZoomBack: {
          show: true,
          title: "Voltar zoom",
          icon: "path://M22,1.4L9.9,13.5l12.3,12.3 M10.3,13.5H54.9v44.6 H10.3v-26",
          iconStyle: {
            borderColor: props.zoomUndoAvailable ? "#555" : "#b7b7b7",
            opacity: props.zoomUndoAvailable ? 1 : 0.38,
          },
          onclick: () => {
            if (props.zoomUndoAvailable) props.onZoomUndo?.();
          },
        },
        restore: { title: "Restaurar" },
        saveAsImage: { name: "pi-analytics-data-grafico-estados", title: "Salvar imagem" },
        ...(pinnedCursorTs !== null && pinnedCursorTs !== undefined && onClearCursor
          ? {
              myClearCursor: {
                show: true,
                title: "Limpar cursor (duplo clique)",
                icon: "path://M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z",
                onclick: onClearCursor,
              },
            }
          : {}),
      },
    },
    dataZoom: [
      {
        type: "inside",
        xAxisIndex: 0,
        start: 0,
        end: 100,
        moveOnMouseMove: false,
        moveOnMouseWheel: false,
        zoomOnMouseWheel: false,
        filterMode: "weakFilter",
      },
    ],
    animation: false,
    series: series
      ? [
          {
            id: series.seriesInstanceId ?? `tag:${series.tagId}`,
            name: series.displayName,
            type: "line",
            step: "end",
            showSymbol: series.hasRenderGaps || series.statePoints.length <= SAMPLE_THRESHOLD,
            symbol: "circle",
            symbolSize: series.hasRenderGaps && series.statePoints.length > SAMPLE_THRESHOLD
              ? isolatedPointSymbols(series.statePoints) : 6,
            connectNulls: false,
            lineStyle: { color: series.color, width: 2 },
            itemStyle: { color: series.color },
            emphasis: { focus: "series" },
            data: series.statePoints,
            markLine,
          },
        ]
      : [],
  };
}

function normLimitDisplayName(entry: NormLimitSeries, kind: "lower" | "upper"): string {
  const base = entry.mainDisplayName?.trim() || entry.tagName?.trim() || "Principal";
  const gaps = kind === "lower" ? entry.lowerCoverageGaps : entry.upperCoverageGaps;
  const isPartial = Boolean(gaps && gaps.length > 0);
  const suffix = isPartial ? " (cobertura parcial)" : "";
  return kind === "lower" ? `Limite inferior — ${base}${suffix}` : `Limite superior — ${base}${suffix}`;
}

/** Categorical strip: identifiers have no Y value or numeric mapping. */
function buildUnitBandOption(bands: NonNullable<TimeSeriesChartProps["unitBands"]>, formatter: ReturnType<typeof buildTooltip>) {
  return {
    id: "production-unit-band", name: "UM", type: "custom", clip: false,
    dimensions: [{ name: "start", type: "time" }, { name: "end", type: "time" }, { name: "UM", type: "ordinal" }], encode: { x: [0, 1] },
    tooltip: { show: true, trigger: "item", triggerOn: "none", formatter: (param: any) => formatter([{ axisValue: param.value?.[0] }]) },
    data: bands.map(band => [band.start, band.end, band.label]),
    renderItem: (params: any, api: any) => {
      const grid = params.coordSys;
      const left = Math.max(grid.x, api.coord([api.value(0), 0])[0]);
      const right = Math.min(grid.x + grid.width, api.coord([api.value(1), 0])[0]);
      const width = right - left;
      if (width <= 0) return null;
      return { type: "group", children: [
        { type: "rect", shape: { x: left, y: grid.y - 32, width, height: 26 },
          style: { fill: params.dataIndex % 2 ? "#d8e9f6" : "#eaf3fa", stroke: "#6e9ab7", lineWidth: 1 } },
        { type: "text", style: { x: left + width / 2, y: grid.y - 19,
          text: bands[params.dataIndex]?.label ?? String(api.value(2)), fill: "#174c70", align: "center", verticalAlign: "middle",
          fontSize: 11, width: Math.max(0, width - 8), overflow: "truncate" } },
      ] };
    },
  };
}

export function buildTimeSeriesChartOption(props: TimeSeriesChartProps, getUnitHoverTimestamp?: () => number | null): EChartsOption {
  const { chart, equipment, start, end } = props;
  // OOC values are percentages. Keep manual norm selections in page state,
  // but never place their physical limits on the 0–100% axis.
  const isOocChart = chart.series.some((series) => series.unitAggregation?.rule === "OOC");
  const rawNormLimits = props.hidePhysicalNormLimits || isOocChart ? [] : props.normLimitSeries ?? [];
  const visibleNormLimits = rawNormLimits.filter((entry) =>
    chart.series.some((s) => (s.seriesInstanceId ?? `tag:${s.tagId}`) === entry.seriesInstanceId)
  );
  // Pure-textual/categorical charts without any numeric or STRING-typed series
  // still use the dedicated state renderer. Mixed charts with STRING series
  // are handled below as combined numeric+categorical charts.
  const hasStringSeries = chart.series.some((s) => s.dataType === "STRING");
  if (!hasStringSeries && (chart.valueKind === "textual" || chart.valueKind === "categorical")) {
    return buildStateOption(props);
  }
  const titleText = `${equipment ?? "Equipamento"} | ${props.titleLabel ?? "Histórico PI Recorded"}`;
  const subtitle = `${start.toLocaleString("pt-BR")} ate ${end.toLocaleString("pt-BR")}`;

  const umSeries = props.umSeries;
  const hasUm = !!umSeries && umSeries.steps.length > 0;
  const hasNumericAxes = chart.yAxisLabels.length > 0;

  const { labels: stringCategories, index: stringCategoryIndex } = buildStringCategoryIndex(chart);

  let yAxis: Array<Record<string, unknown>>;
  let umYAxisIndex = -1;
  let stringYAxisIndex = -1;

  if (hasNumericAxes) {
    const effectiveScaleMode = props.scaleMode ?? props.visualRules?.scaleMode ?? "common";
    yAxis = chart.yAxisLabels.map((label, index) => {
      const isSecondary = index === 1;
      const primaryRange = props.yAxisRange ?? props.visualRules?.yAxisRange;
      const secondaryRange = props.secondaryYAxisRange ?? props.visualRules?.secondaryYAxisRange;
      const range = isSecondary ? secondaryRange : primaryRange;
      const isManual = Boolean(range && !range.auto && (range.min !== null || range.max !== null));
      const isOocPercent = chart.series.some((series) => series.unitAggregation?.rule === "OOC");

      let axisName = label;
      if (effectiveScaleMode === "secondary" && !label.toLowerCase().includes("eixo")) {
        axisName = index === 0 ? `Eixo esquerdo (${label})` : `Eixo direito (${label})`;
      }

      return {
        type: "value" as const,
        name: axisName,
        nameTextStyle: { padding: [0, 0, 0, 24] },
        position: (index === 0 ? "left" : "right") as "left" | "right",
        ...(chart.series.some((series) => series.unitAggregation) ? { offset: Math.max(0, index - 1) * 60 } : {}),
        ...(isOocPercent
          ? { min: 0, max: 100, axisLabel: { formatter: "{value}%" } }
          : isManual
          ? {
              min: range?.min !== null && range?.min !== undefined ? range.min : undefined,
              max: range?.max !== null && range?.max !== undefined ? range.max : undefined,
            }
          : {}),
        alignTicks: true,
        scale: !isManual,
        axisPointer: { show: false },
      };
    });
    if (stringCategories.length > 0) {
      yAxis.push({
        type: "category" as const,
        data: stringCategories,
        show: false,
        name: "",
        axisLabel: { show: false },
        axisTick: { show: false },
        axisLine: { show: false },
        splitLine: { show: false },
        splitArea: { show: false },
        axisPointer: { show: false },
      });
      stringYAxisIndex = yAxis.length - 1;
    }
    if (hasUm && umSeries) {
      yAxis.push({
        type: "category" as const,
        data: umSeries.categories,
        show: false,
        name: "",
        axisLabel: { show: false },
        axisTick: { show: false },
        axisLine: { show: false },
        splitLine: { show: false },
        splitArea: { show: false },
        axisPointer: { show: false },
      });
      umYAxisIndex = yAxis.length - 1;
    }
  } else {
    // No numeric axes: create hidden categorical axis for STRING or UM rendering.
    if (stringCategories.length > 0) {
      yAxis = [
        {
          type: "category" as const,
          data: stringCategories,
          show: false,
          name: "",
          axisLabel: { show: false },
          axisTick: { show: false },
          axisLine: { show: false },
          splitLine: { show: false },
          splitArea: { show: false },
          axisPointer: { show: false },
        },
      ];
      stringYAxisIndex = 0;
      if (hasUm && umSeries) {
        yAxis.push({
          type: "category" as const,
          data: umSeries.categories,
          show: false,
          name: "",
          axisLabel: { show: false },
          axisTick: { show: false },
          axisLine: { show: false },
          splitLine: { show: false },
          splitArea: { show: false },
          axisPointer: { show: false },
        });
        umYAxisIndex = yAxis.length - 1;
      }
    } else if (hasUm && umSeries) {
      yAxis = [
        {
          type: "category" as const,
          data: umSeries.categories,
          show: false,
          name: "",
          axisLabel: { show: false },
          axisTick: { show: false },
          axisLine: { show: false },
          splitLine: { show: false },
          splitArea: { show: false },
          axisPointer: { show: false },
        },
      ];
      umYAxisIndex = 0;
    } else {
      yAxis = [{ type: "value" as const, show: false, axisPointer: { show: false } }];
    }
  }

  const tooltipState = buildTooltipState(chart, props, visibleNormLimits);
  const seriesOption = chart.series.map((series, idx) =>
    buildSeriesOption(
      series,
      props.visualRules,
      props.pinnedCursorTs,
      idx === 0,
      stringYAxisIndex >= 0 ? stringYAxisIndex : undefined,
      stringCategoryIndex,
    ),
  ) as EChartsOption["series"];
  const limitSeriesOption = (props.limitSeries ?? []).map((series) => buildLimitSeriesOption(series)) as EChartsOption["series"];
  const normLimitSeriesOption = visibleNormLimits.flatMap((entry, idx) => {
    const targetMainSeries = chart.series.find(
      (s) => (s.seriesInstanceId ?? `tag:${s.tagId}`) === entry.seriesInstanceId,
    );
    const effectiveYAxisIndex = targetMainSeries?.yAxisIndex ?? entry.yAxisIndex ?? 0;
    const seriesList: Array<Record<string, unknown>> = [];
    if (entry.lowerPoints.length > 0) {
      seriesList.push(buildNormLimitSeriesOption(entry, "lower", idx, effectiveYAxisIndex));
    }
    if (entry.upperPoints.length > 0) {
      seriesList.push(buildNormLimitSeriesOption(entry, "upper", idx, effectiveYAxisIndex));
    }
    return seriesList;
  }) as unknown as EChartsOption["series"];
  const umSeriesOption = umSeries
    ? [buildUmSeriesOption(umSeries, umYAxisIndex, chart.series.length === 0 ? props.pinnedCursorTs : null)]
    : [];

  const normLimitLegend: string[] = [];
  for (const entry of visibleNormLimits) {
    if (entry.lowerPoints.length > 0) {
      normLimitLegend.push(normLimitDisplayName(entry, "lower"));
    }
    if (entry.upperPoints.length > 0) {
      normLimitLegend.push(normLimitDisplayName(entry, "upper"));
    }
  }

  const metricLimitsSeriesOption: Array<Record<string, unknown>> = [];
  const metricLimitsLegend: string[] = [];

  if (props.metricLimits) {
    const { lowerSpecification, upperSpecification, lowerControl, upperControl } = props.metricLimits;
    const startMs = start.getTime();
    const endMs = end.getTime();

    if (lowerSpecification != null && Number.isFinite(lowerSpecification)) {
      const name = `LIE (${formatNumericValue(lowerSpecification)})`;
      metricLimitsLegend.push(name);
      metricLimitsSeriesOption.push({
        id: "metric-limit:lie",
        name,
        type: "line" as const,
        yAxisIndex: 0,
        showSymbol: false,
        symbol: "none",
        sampling: undefined,
        connectNulls: true,
        lineStyle: { color: "#1976d2", width: 2, type: "dashed" as const, opacity: 0.9 },
        itemStyle: { color: "#1976d2" },
        emphasis: { focus: "none" as const },
        z: 6,
        data: [[startMs, lowerSpecification], [endMs, lowerSpecification]],
      });
    }

    if (upperSpecification != null && Number.isFinite(upperSpecification)) {
      const name = `LSE (${formatNumericValue(upperSpecification)})`;
      metricLimitsLegend.push(name);
      metricLimitsSeriesOption.push({
        id: "metric-limit:lse",
        name,
        type: "line" as const,
        yAxisIndex: 0,
        showSymbol: false,
        symbol: "none",
        sampling: undefined,
        connectNulls: true,
        lineStyle: { color: "#1976d2", width: 2, type: "dashed" as const, opacity: 0.9 },
        itemStyle: { color: "#1976d2" },
        emphasis: { focus: "none" as const },
        z: 6,
        data: [[startMs, upperSpecification], [endMs, upperSpecification]],
      });
    }

    if (lowerControl != null && Number.isFinite(lowerControl)) {
      const name = `LIC (${formatNumericValue(lowerControl)})`;
      metricLimitsLegend.push(name);
      metricLimitsSeriesOption.push({
        id: "metric-limit:lic",
        name,
        type: "line" as const,
        yAxisIndex: 0,
        showSymbol: false,
        symbol: "none",
        sampling: undefined,
        connectNulls: true,
        lineStyle: { color: "#d32f2f", width: 2, type: "dotted" as const, opacity: 0.9 },
        itemStyle: { color: "#d32f2f" },
        emphasis: { focus: "none" as const },
        z: 6,
        data: [[startMs, lowerControl], [endMs, lowerControl]],
      });
    }

    if (upperControl != null && Number.isFinite(upperControl)) {
      const name = `LSC (${formatNumericValue(upperControl)})`;
      metricLimitsLegend.push(name);
      metricLimitsSeriesOption.push({
        id: "metric-limit:lsc",
        name,
        type: "line" as const,
        yAxisIndex: 0,
        showSymbol: false,
        symbol: "none",
        sampling: undefined,
        connectNulls: true,
        lineStyle: { color: "#d32f2f", width: 2, type: "dotted" as const, opacity: 0.9 },
        itemStyle: { color: "#d32f2f" },
        emphasis: { focus: "none" as const },
        z: 6,
        data: [[startMs, upperControl], [endMs, upperControl]],
      });
    }
  }

  const legendData: string[] = [
    ...chart.series.map((s) => s.displayName),
    ...(props.limitSeries ?? []).map((s) => s.displayName),
    ...normLimitLegend,
    ...metricLimitsLegend,
  ];
  if (umSeries) legendData.push(umSeries.displayName);

  return {
    title: { text: titleText, subtext: subtitle, left: "center" },
    tooltip: {
      triggerOn: "none",
      trigger: "axis",
      alwaysShowContent: Boolean(props.pinnedCursorTs),
      axisPointer: {
        type: "line",
        lineStyle: { color: "#888", type: "dashed" },
        snap: false,
      },
      confine: true,
      extraCssText: "pointer-events: none;",
      formatter: buildTooltip(
        chart,
        tooltipState,
        start.toLocaleString("pt-BR"),
        end.toLocaleString("pt-BR"),
        umSeries,
        stringCategoryIndex,
        getUnitHoverTimestamp,
      ),
    },
    legend: { type: "scroll", bottom: 12, data: legendData },
    grid: {
      left: chart.yAxisLabels.length > 1 ? 60 : 45,
      right: chart.yAxisLabels.length > 1 ? 60 + (chart.series.some((series) => series.unitAggregation) ? Math.max(0, chart.yAxisLabels.length - 2) * 60 : 0) : 24,
      top: props.unitBands?.length ? 106 : 70,
      bottom: 72,
    },
    xAxis: {
      type: "time",
      min: start.getTime(),
      max: end.getTime(),
      axisLabel: { color: "#1f2d3d" },
    },
    yAxis: yAxis as EChartsOption["yAxis"],
    toolbox: {
      right: 16,
      top: 8,
      itemSize: 15,
      itemGap: 10,
      feature: {
        dataZoom: {
          yAxisIndex: "none",
          title: { zoom: "Zoom", back: "" },
          // Keep the native dataZoom back slot valid while our custom action
          // delegates to the same viewport stack as Ctrl+Z.
          icon: { back: "image://data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=" },
          brushStyle: {
            borderColor: "#1976d2",
            borderWidth: 1,
            color: "rgba(25, 118, 210, 0.14)",
          },
        },
        myZoomBack: {
          show: true,
          title: "Voltar zoom",
          icon: "path://M22,1.4L9.9,13.5l12.3,12.3 M10.3,13.5H54.9v44.6 H10.3v-26",
          iconStyle: {
            borderColor: props.zoomUndoAvailable ? "#555" : "#b7b7b7",
            opacity: props.zoomUndoAvailable ? 1 : 0.38,
          },
          onclick: () => {
            if (props.zoomUndoAvailable) props.onZoomUndo?.();
          },
        },
        restore: { title: "Restaurar" },
        saveAsImage: { name: "pi-analytics-data-grafico-linha", title: "Salvar imagem" },
        ...(props.pinnedCursorTs !== null && props.pinnedCursorTs !== undefined && props.onClearCursor
          ? {
              myClearCursor: {
                show: true,
                title: "Limpar cursor (duplo clique)",
                icon: "path://M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z",
                onclick: props.onClearCursor,
              },
            }
          : {}),
      },
    },
    dataZoom: [
      {
        type: "inside",
        xAxisIndex: 0,
        start: 0,
        end: 100,
        moveOnMouseMove: false,
        moveOnMouseWheel: false,
        zoomOnMouseWheel: false,
        filterMode: "weakFilter",
      },
    ],
    animation: false,
    series: [
      ...((seriesOption ?? []) as unknown[]),
      ...((limitSeriesOption ?? []) as unknown[]),
      ...((normLimitSeriesOption ?? []) as unknown[]),
      ...((metricLimitsSeriesOption ?? []) as unknown[]),
      ...(umSeriesOption as unknown[]),
      ...(props.unitBands?.length ? [buildUnitBandOption(props.unitBands, buildTooltip(chart, tooltipState, start.toLocaleString("pt-BR"), end.toLocaleString("pt-BR"), undefined, stringCategoryIndex))] : []),
    ] as EChartsOption["series"],
  };
}

function buildTooltipState(
  chart: ChartBuildResult,
  props: TimeSeriesChartProps,
  visibleNormLimits: NormLimitSeries[] = props.normLimitSeries ?? [],
): TooltipSeriesState {
  const main: TooltipSeries[] = chart.series.map((series) => ({
    seriesId: series.seriesInstanceId ?? `tag:${series.tagId}`,
    displayName: series.displayName,
    tagName: series.tagName,
    unit: series.unit,
    dataType: series.dataType,
    stateValues: series.stateValues,
    step: series.step,
    points: series.points,
    qualitySeries: series.qualitySeries,
    value: (point) => {
      const v = point.value;
      if (v === null || v === undefined || v === "") return "(sem dado)";
      return formatNumericValue(typeof v === "number" ? v : String(v));
    },
  }));

  const limits: TooltipSeries[] = [];
  for (const s of props.limitSeries ?? []) {
    limits.push({
      seriesId: s.seriesInstanceId ?? `limit:${s.tagId}`,
      displayName: s.displayName,
      tagName: s.tagName,
      unit: s.unit,
      value: (point) => {
        const v = point.value;
        if (v === null || v === undefined || v === "") return "(sem dado)";
        return formatNumericValue(typeof v === "number" ? v : String(v));
      },
    });
  }

  for (const entry of visibleNormLimits) {
    const mainTarget = chart.series.find(
      (s) => (s.seriesInstanceId ?? `tag:${s.tagId}`) === entry.seriesInstanceId,
    );
    const unit = mainTarget?.unit ?? null;
    if (entry.lowerPoints.length > 0) {
      limits.push({
        seriesId: `norm-lower:${entry.seriesInstanceId}`,
        displayName: normLimitDisplayName(entry, "lower"),
        tagName: entry.lowerTagName ?? entry.tagName ?? "",
        unit,
        value: (point) => {
          const v = point.value;
          if (v === null || v === undefined || v === "") return "(sem dado)";
          const formatted = formatNumericValue(typeof v === "number" ? v : String(v));
          return typeof v === "number" && v <= -999 ? `${formatted} (Sem limite ativo / Parada)` : formatted;
        },
      });
    }
    if (entry.upperPoints.length > 0) {
      limits.push({
        seriesId: `norm-upper:${entry.seriesInstanceId}`,
        displayName: normLimitDisplayName(entry, "upper"),
        tagName: entry.upperTagName ?? entry.tagName ?? "",
        unit,
        value: (point) => {
          const v = point.value;
          if (v === null || v === undefined || v === "") return "(sem dado)";
          const formatted = formatNumericValue(typeof v === "number" ? v : String(v));
          return typeof v === "number" && v <= -999 ? `${formatted} (Sem limite ativo / Parada)` : formatted;
        },
      });
    }
  }

  return {
    main,
    limits,
    um: props.umSeries
      ? {
          seriesId: `um:${props.umSeries.seriesInstanceId}`,
          displayName: props.umSeries.displayName ?? "UM",
          tagName: props.umSeries.tagName ?? "",
          unit: null,
          value: () => "",
          categoricalCode: (point, umCategories) => {
            const v = point.value;
            if (v === null || v === undefined || v === "") return "(sem dado)";
            if (typeof v === "number" && umCategories && v >= 0 && v < umCategories.length) {
              return umCategories[v];
            }
            return String(v);
          },
        }
      : null,
    umCategories: props.umSeries?.categories ?? [],
  };
}

function buildSeriesOption(
  series: ChartSeries,
  visualRules?: VisualRulesState,
  pinnedCursorTs?: number | null,
  isPrimarySeries: boolean = false,
  stringYAxisIndex?: number,
  stringCategoryIndex?: Map<string, number>,
) {
  const config: SeriesVisualConfiguration | undefined = visualRules?.enabled
    ? visualRules.bySeries[series.seriesInstanceId ?? `tag:${series.tagId}`]
    : undefined;

  // STRING-typed series render as categorical step bands on their own hidden
  // Y axis so they share the time axis with numeric measurements without
  // polluting the numeric scale or requiring float conversion.
  const seriesKey = series.seriesInstanceId ?? `tag:${series.tagId}`;
  const isCategoricalBandSeries = (series.dataType === "STRING" || series.dataType === "DIGITAL") &&
    series.stateValues.some((state) => stringCategoryIndex?.has(`${seriesKey}\u0000${state}`));
  if (isCategoricalBandSeries && stringYAxisIndex !== undefined && stringYAxisIndex >= 0) {
    return {
      id: series.seriesInstanceId ?? `tag:${series.tagId}`,
      name: series.displayName,
      type: "line" as const,
      yAxisIndex: stringYAxisIndex,
      step: "end" as const,
      showSymbol: series.hasRenderGaps || series.statePoints.length <= SAMPLE_THRESHOLD,
      symbol: "circle",
      symbolSize: series.hasRenderGaps && series.statePoints.length > SAMPLE_THRESHOLD
        ? isolatedPointSymbols(series.statePoints) : 6,
      connectNulls: false,
      sampling: undefined,
      lineStyle: { color: series.color, width: 2 },
      itemStyle: { color: series.color },
      emphasis: { focus: "series" as const },
      data: series.statePoints.map(([timestamp, stateIndex]) => {
        if (stateIndex === null) return [timestamp, null];
        const state = series.stateValues[stateIndex];
        return [timestamp, stringCategoryIndex?.get(`${seriesKey}\u0000${state}`) ?? null];
      }),
      markLine: undefined,
    };
  }

  const markLineData: Array<Record<string, unknown>> = [];
  if (config) {
    for (const limit of config.limits) {
      if (limit.visible) {
        markLineData.push({
          name: limit.label,
          yAxis: limit.value,
          lineStyle: { color: limit.color, type: limit.lineStyle, width: limit.width },
          label: { show: Boolean(limit.label), formatter: limit.label, position: "insideEndTop" as const },
        });
      }
    }
  }

  if (
    isPrimarySeries &&
    pinnedCursorTs !== null &&
    pinnedCursorTs !== undefined &&
    Number.isFinite(pinnedCursorTs)
  ) {
    markLineData.push({
      name: "Cursor",
      xAxis: pinnedCursorTs,
      lineStyle: { color: "#0d3b66", width: 2, type: "dashed" as const },
      label: {
        show: true,
        formatter: () => formatTimeSaoPaulo(pinnedCursorTs),
        position: "insideEndTop" as const,
        backgroundColor: "#0d3b66",
        color: "#ffffff",
        borderRadius: 3,
        padding: [2, 6],
        fontSize: 11,
        fontWeight: "bold" as const,
      },
      emphasis: { disabled: true },
    });
  }

  return {
    id: series.seriesInstanceId ?? `tag:${series.tagId}`,
    name: series.displayName,
    type: "line" as const,
    yAxisIndex: series.yAxisIndex,
    showSymbol: series.showSymbol || series.hasRenderGaps || false,
    symbol: "circle",
    symbolSize: series.showSymbol ? 5 : series.hasRenderGaps ? isolatedPointSymbols(series.points) : 6,
    // The backend already reduced PI Plot buckets to significant ordered
    // vertices. A second LTTB pass can discard the very extrema we preserved.
    sampling: series.showSymbol || series.unitAggregation || series.comparisonType
      || series.isPlotSeries || series.hasRenderGaps || series.preserveRecordedPoints ? undefined : ("lttb" as const),
    connectNulls: false,
    ...(series.step === true ? { step: "end" as const } : {}),
    lineStyle: { color: series.color, width: 2, type: (series.contextId === "B" ? "dashed" : "solid") as "dashed" | "solid" },
    itemStyle: { color: series.color },
    emphasis: { focus: "none" as const },
    // Keep an entirely ineligible OOC variable in chart metadata for its UM
    // tooltip/marker context, but give ECharts no numeric vertices to draw.
    // In particular, null percentages must never become an apparent 0% line.
    data: series.unitAggregation?.rule === "OOC" &&
      !series.points.some(([, value]) => typeof value === "number" && Number.isFinite(value))
      ? []
      : series.points,
    markLine: markLineData.length > 0
      ? {
          silent: true,
          symbol: ["none", "none"],
          data: markLineData,
        }
      : undefined,
  };
}

function buildLimitSeriesOption(series: ChartSeries) {
  return {
    id: series.seriesInstanceId ?? `limit:${series.tagId}`,
    name: series.displayName,
    type: "line" as const,
    yAxisIndex: series.yAxisIndex,
    showSymbol: false,
    symbol: "none",
    sampling: undefined,
    connectNulls: false,
    lineStyle: { color: series.color, width: 2, type: "solid" as const, opacity: 0.85 },
    itemStyle: { color: series.color },
    emphasis: { focus: "none" as const },
    z: 5,
    data: series.points,
  };
}

function buildNormLimitSeriesOption(
  entry: NormLimitSeries,
  kind: "lower" | "upper",
  _index: number,
  effectiveYAxisIndex: number,
): Record<string, unknown> {
  const color = kind === "lower" ? entry.lowerColor : entry.upperColor;
  const seriesId = `norm-${kind}:${entry.seriesInstanceId}`;
  return {
    id: seriesId,
    name: normLimitDisplayName(entry, kind),
    type: "line" as const,
    yAxisIndex: effectiveYAxisIndex,
    showSymbol: false,
    symbol: "none",
    sampling: undefined,
    connectNulls: false,
    step: "end" as const,
    lineStyle: { color, width: entry.width, type: "solid" as const },
    itemStyle: { color },
    emphasis: { focus: "none" as const },
    z: 5,
    data: kind === "lower" ? entry.lowerPoints : entry.upperPoints,
  };
}

function buildUmSeriesOption(
  um: UmChartSeries,
  yAxisIndex: number,
  pinnedCursorTs?: number | null,
): EChartsOption["series"] {
  const seriesId = `um:${um.seriesInstanceId}`;
  // Converte pontos para pares [ts, idx] sem o code (ECharts não usa o terceiro elemento)
  const data = um.steps.map(([ts, idx]) => [ts, idx] as [number, number]);
  const markLine =
    pinnedCursorTs !== null && pinnedCursorTs !== undefined && Number.isFinite(pinnedCursorTs)
      ? {
          silent: true,
          symbol: ["none", "none"],
          data: [
            {
              name: "Cursor",
              xAxis: pinnedCursorTs,
              lineStyle: { color: "#0d3b66", width: 2, type: "dashed" as const },
              label: {
                show: true,
                formatter: () => formatTimeSaoPaulo(pinnedCursorTs),
                position: "insideEndTop" as const,
                backgroundColor: "#0d3b66",
                color: "#ffffff",
                borderRadius: 3,
                padding: [2, 6],
                fontSize: 11,
                fontWeight: "bold" as const,
              },
              emphasis: { disabled: true },
            },
          ],
        }
      : undefined;

  return {
    id: seriesId,
    name: um.displayName,
    type: "line" as const,
    yAxisIndex,
    step: "end" as const,
    showSymbol: false,
    connectNulls: false,
    lineStyle: { color: um.color, width: 2 },
    itemStyle: { color: um.color },
    emphasis: { focus: "none" as const },
    z: 4,
    data,
    markLine,
  };
}

function formatMarkerHeader(dateOrMs: number | Date): string {
  try {
    const date = typeof dateOrMs === "number" ? new Date(dateOrMs) : dateOrMs;
    if (Number.isNaN(date.getTime())) return "";
    const parts = SAO_PAULO_DATE_TIME_FORMATTER.formatToParts(date);
    const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
    return `${get("day")}/${get("month")}, ${get("hour")}:${get("minute")}:${get("second")}`;
  } catch {
    return "";
  }
}

function getSeriesValueAtTimestamp(
  points: Array<[number, unknown]>,
  timestampMs: number,
  respectGaps = false,
): { value: number | null } {
  if (!points || points.length === 0) return { value: null };
  if (respectGaps && (timestampMs < points[0][0] || timestampMs > points[points.length - 1][0])) {
    return { value: null };
  }
  if (timestampMs <= points[0][0]) {
    const v = typeof points[0][1] === "number" ? points[0][1] : null;
    return { value: v };
  }
  if (timestampMs >= points[points.length - 1][0]) {
    const last = points[points.length - 1];
    const v = typeof last[1] === "number" ? last[1] : null;
    return { value: v };
  }

  let low = 0;
  let high = points.length - 1;
  let idx = 0;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (points[mid][0] <= timestampMs) {
      idx = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }

  const p1 = points[idx];
  const p2 = idx + 1 < points.length ? points[idx + 1] : null;

  if (!p2 || p1[0] === timestampMs) {
    const v = typeof p1[1] === "number" ? p1[1] : null;
    return { value: v };
  }

  if (respectGaps && (p1[1] == null || p2[1] == null)) return { value: null };
  const dist1 = Math.abs(timestampMs - p1[0]);
  const dist2 = Math.abs(p2[0] - timestampMs);
  const chosen = dist1 <= dist2 ? p1 : p2;
  const v = typeof chosen[1] === "number" ? chosen[1] : null;
  return { value: v };
}

function getStepSeriesValueAtTimestamp(
  points: Array<[number, unknown]>,
  timestampMs: number,
  respectGaps = false,
): { value: number | null } {
  if (!points || points.length === 0 || timestampMs < points[0][0]) return { value: null };
  let low = 0;
  let high = points.length - 1;
  let idx = 0;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (points[mid][0] <= timestampMs) {
      idx = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  if (respectGaps && points[idx][0] !== timestampMs) {
    const next = points[idx + 1];
    if (!next || next[1] == null) return { value: null };
  }
  const v = points[idx][1];
  return { value: typeof v === "number" ? v : null };
}

function getLimitValueAtTimestamp(
  points: Array<[number, unknown]>,
  timestampMs: number,
): { value: number | null } {
  if (!points || points.length === 0) return { value: null };
  if (timestampMs <= points[0][0]) {
    return { value: typeof points[0][1] === "number" ? points[0][1] : null };
  }
  if (timestampMs >= points[points.length - 1][0]) {
    const last = points[points.length - 1][1];
    return { value: typeof last === "number" ? last : null };
  }

  let low = 0;
  let high = points.length - 1;
  let idx = 0;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (points[mid][0] <= timestampMs) {
      idx = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }

  const p1 = points[idx];
  const p2 = idx + 1 < points.length ? points[idx + 1] : null;
  if (p1[0] === timestampMs) {
    return { value: typeof p1[1] === "number" ? p1[1] : null };
  }
  if (typeof p1[1] !== "number" || (p2 && typeof p2[1] !== "number")) {
    return { value: null };
  }
  if (!p2) {
    return { value: p1[1] };
  }
  const dist1 = Math.abs(timestampMs - p1[0]);
  const dist2 = Math.abs(p2[0] - timestampMs);
  return { value: (dist1 <= dist2 ? p1[1] : p2[1]) as number };
}

export function TimeSeriesChart(props: TimeSeriesChartProps) {
  const { chart, equipment, start, end, mode, loading, titleLabel, umSeries } = props;
  const hasUnitAggregates = chart.series.some((series) => series.unitAggregation);
  const stringCategoryIndex = useMemo(() => buildStringCategoryIndex(chart).index, [chart]);

  const [localMarkers, setLocalMarkers] = useState<number[]>(() => {
    if (props.markers !== undefined) {
      return props.markers;
    }
    if (props.pinnedCursorTs !== null && props.pinnedCursorTs !== undefined) {
      return [props.pinnedCursorTs];
    }
    return [];
  });
  const markers = props.markers !== undefined ? props.markers : localMarkers;
  const markersRef = useRef<number[]>(markers);
  markersRef.current = markers;

  const updateMarkers = useCallback(
    (action: number[] | ((prev: number[]) => number[])) => {
      const nextMarkers = typeof action === "function" ? action(markersRef.current) : action;
      if (props.onMarkersChange) {
        props.onMarkersChange(nextMarkers);
      } else {
        setLocalMarkers(nextMarkers);
      }
    },
    [props.onMarkersChange],
  );
  const [, setRenderTick] = useState(0);
  const [hasZoomHistory, setHasZoomHistory] = useState(false);
  const [isDraggingState, setIsDraggingState] = useState(false);

  const scaleButtonRef = useRef<HTMLButtonElement | null>(null);
  const [showScalePopover, setShowScalePopover] = useState(false);

  useEffect(() => {
    if (!showScalePopover) return;
    const handleEscape = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setShowScalePopover(false);
      }
    };
    window.addEventListener("keydown", handleEscape);
    return () => window.removeEventListener("keydown", handleEscape);
  }, [showScalePopover]);

  const hasScaleControl =
    props.enableScaleControl !== false &&
    Boolean(props.onScaleModeChange || props.onYAxisRangeChange);

  const scaleSeries = useMemo<ScaleSeriesInfo[]>(() => {
    if (props.scaleSeries) return props.scaleSeries;
    return chart.series.map((s) => ({
      tagId: s.tagId,
      seriesInstanceId: s.seriesInstanceId ?? undefined,
      displayName: s.displayName,
      tagName: s.tagName,
      unit: s.unit ?? null,
      numeric: s.dataType !== "STRING",
    }));
  }, [props.scaleSeries, chart.series]);

  const assignments = useMemo<SeriesAssignment[]>(() => {
    if (props.seriesAssignments) return props.seriesAssignments;
    return chart.series.map((s, idx) => ({
      tagId: s.tagId,
      seriesInstanceId: s.seriesInstanceId ?? undefined,
      order: idx,
      lineAxis: s.yAxisIndex === 1 ? ("secondary" as const) : ("primary" as const),
      scatterRole: "none" as const,
    }));
  }, [props.seriesAssignments, chart.series]);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const unitHoverTimestampRef = useRef<number | null>(null);
  const [instance, setInstance] = useState<ECharts | null>(null);
  const instanceRef = useRef<ECharts | null>(null);
  const isDraggingRef = useRef(false);
  const draggingMarkerIdxRef = useRef<number | null>(null);
  const areaPointerRef = useRef<AreaPointerCandidate | null>(null);
  // Synchronous source of truth for interaction arbitration: pointerdown and
  // pointerup can land before React commits a state update, so closures over
  // state are stale mid-gesture. Handlers must consult this ref instead.
  const interactionStateRef = useRef<InteractionState>("idle");
  const zoomHistoryRef = useRef<ZoomRange[]>([]);
  const zoomContextKey = `${props.zoomDataContextKey ?? "implicit-query"}-${props.baseStart?.getTime() ?? "implicit-base"}-${props.baseEnd?.getTime() ?? "implicit-base"}`;
  const previousZoomContextRef = useRef(zoomContextKey);
  const currentZoomRef = useRef<ZoomRange>({
    start: 0,
    end: 100,
    startValue: (props.baseStart ?? start).getTime(),
    endValue: (props.baseEnd ?? end).getTime(),
    snapshotKey: props.zoomSnapshotKey ?? "",
  });
  // Keep the current level associated with the exact rendered data snapshot.
  // This is a key only; snapshot arrays remain owned by the page cache.
  if (currentZoomRef.current.snapshotKey !== (props.zoomSnapshotKey ?? "")) {
    currentZoomRef.current = { ...currentZoomRef.current, snapshotKey: props.zoomSnapshotKey ?? "" };
  }
  const undoZoomHandlerRef = useRef<() => void>(() => {});
  const triggerZoomUndo = useCallback(() => undoZoomHandlerRef.current(), []);
  const suppressZoomHistoryRef = useRef(false);
  const isProgrammaticUpdateRef = useRef(false);
  const lastDispatchedWindowRef = useRef<{ start: number; end: number; at: number } | null>(null);
  markersRef.current = markers;

  // Sync external pinnedCursorTs if changed
  useEffect(() => {
    if (props.pinnedCursorTs !== undefined && props.pinnedCursorTs !== null) {
      updateMarkers((prev) => (prev.length > 0 && prev[0] === props.pinnedCursorTs ? prev : [props.pinnedCursorTs!]));
    }
  }, [props.pinnedCursorTs, updateMarkers]);

  const handleClearAllMarkers = useCallback(() => {
    updateMarkers([]);
    props.onClearCursor?.();
  }, [props.onClearCursor, updateMarkers]);

  const handleRemoveMarker = useCallback(
    (idx: number) => {
      updateMarkers((prev) => {
        const next = prev.filter((_, i) => i !== idx);
        if (next.length === 0) {
          props.onClearCursor?.();
          props.onPinnedCursorChange?.(null);
        } else {
          props.onPinnedCursorChange?.(next[0]);
        }
        return next;
      });
    },
    [props.onClearCursor, props.onPinnedCursorChange, updateMarkers],
  );

  const handleInit = useCallback((inst: ECharts) => {
    instanceRef.current = inst;
    setInstance(inst);
  }, []);

  const handleBeforeSetOption = useCallback(() => {
    isProgrammaticUpdateRef.current = true;
  }, []);
  const handleAfterSetOption = useCallback(() => {
    requestAnimationFrame(() => {
      isProgrammaticUpdateRef.current = false;
    });
  }, []);

  useEffect(() => {
    if (previousZoomContextRef.current === zoomContextKey) return;
    previousZoomContextRef.current = zoomContextKey;
    zoomHistoryRef.current = [];
    currentZoomRef.current = {
      start: 0,
      end: 100,
      startValue: (props.baseStart ?? start).getTime(),
      endValue: (props.baseEnd ?? end).getTime(),
      snapshotKey: props.zoomSnapshotKey ?? "",
    };
    lastDispatchedWindowRef.current = null;
    setHasZoomHistory(false);
  }, [end, props.baseEnd, props.baseStart, props.zoomSnapshotKey, start, zoomContextKey]);

  // Compute exact plot grid bounds (including during zoom)
  const getGridBounds = useCallback(() => {
    const inst = instanceRef.current;
    if (inst) {
      const coordSys = (inst as any).getModel?.()?.getComponent("grid")?.coordinateSystem;
      const rect = coordSys?.getRect?.();
      if (rect) {
        return {
          left: rect.x,
          right: rect.x + rect.width,
          top: rect.y,
          bottom: rect.y + rect.height,
          height: rect.height,
        };
      }
    }
    const width = containerRef.current?.clientWidth ?? inst?.getWidth() ?? 800;
    const height = containerRef.current?.clientHeight ?? inst?.getHeight() ?? 420;
    const left = chart.yAxisLabels.length > 1 ? 60 : 45;
    const right = width - (chart.yAxisLabels.length > 1 ? 60 + (hasUnitAggregates ? Math.max(0, chart.yAxisLabels.length - 2) * 60 : 0) : 24);
    const top = 70;
    const bottom = height - 96;
    return { left, right, top, bottom, height: Math.max(0, bottom - top) };
  }, [chart.yAxisLabels.length, hasUnitAggregates]);



  const handleAddFirstMarker = useCallback(() => {
    updateMarkers((prev) => {
      if (prev.length > 0) return prev;
      const centerTs = Math.round((start.getTime() + end.getTime()) / 2);
      return [centerTs];
    });
  }, [start, end, updateMarkers]);

  const handleAddSecondMarker = useCallback(() => {
    updateMarkers((prev) => {
      if (prev.length >= 2) return prev;
      const base = prev[0] ?? (start.getTime() + end.getTime()) / 2;
      const offset = (end.getTime() - start.getTime()) * 0.15;
      let secondTs = base + offset;
      if (secondTs > end.getTime()) {
        secondTs = base - offset;
      }
      secondTs = Math.max(start.getTime(), Math.min(end.getTime(), Math.round(secondTs)));
      return [base, secondTs];
    });
  }, [start, end, updateMarkers]);

  // option DOES NOT depend on real-time dragging markers, keeping ECharts canvas completely stationary and performant
  const option = useMemo(
    () =>
      buildTimeSeriesChartOption({
        chart,
        equipment,
        start,
        end,
        zoomUndoAvailable: hasZoomHistory,
        onZoomUndo: triggerZoomUndo,
        baseStart: props.baseStart,
        baseEnd: props.baseEnd,
        isZoomed: props.isZoomed,
        mode,
        titleLabel,
        visualRules: props.visualRules,
        limitSeries: props.limitSeries,
        normLimitSeries: props.normLimitSeries,
        umSeries: props.umSeries,
        unitBands: props.unitBands,
        pinnedCursorTs: props.pinnedCursorTs ?? null,
        onClearCursor: props.onClearCursor,
      }, () => unitHoverTimestampRef.current),
    [
      chart,
      equipment,
      start,
      end,
      props.baseStart,
      props.baseEnd,
      props.isZoomed,
      mode,
      titleLabel,
      props.visualRules,
      props.limitSeries,
      props.normLimitSeries,
      props.umSeries,
      props.unitBands,
      props.pinnedCursorTs,
      props.onClearCursor,
      hasZoomHistory,
      triggerZoomUndo,
    ],
  );

  const cancelAreaSelection = useCallback(() => {
    const candidate = areaPointerRef.current;
    const inst = instanceRef.current;
    areaPointerRef.current = null;
    interactionStateRef.current = "idle";
    if (!candidate || !inst) return;
    const previous = currentZoomRef.current;
    try {
      // Finish ECharts' native brush so the later physical pointerup cannot
      // commit a cancelled range. The synthetic end may emit dataZoom, so
      // suppress it from history and restore the pre-drag domain immediately.
      suppressZoomHistoryRef.current = true;
      inst.getZr().trigger("mouseup", {
        offsetX: candidate.startX,
        offsetY: candidate.startY,
        event: { preventDefault: () => {} },
      } as never);
      suppressZoomHistoryRef.current = true;
      currentZoomRef.current = previous;
      inst.dispatchAction({
        type: "dataZoom",
        dataZoomIndex: 0,
        start: previous.start,
        end: previous.end,
      } as never);
    } catch {
      // The visual domain has not changed yet, so clearing the candidate is sufficient.
    }
  }, []);

  // ECharts updates the selection locally while dragging. Its dataZoom event
  // is emitted after release; only then do we ask the page for finer data.
  useEffect(() => {
    if (!instance) return;
    let active = true;
    const dispatchZoom = (range: ZoomRange, includeValues = false) => {
      suppressZoomHistoryRef.current = true;
      currentZoomRef.current = range;
      const action: Record<string, unknown> = {
        type: "dataZoom",
        dataZoomIndex: 0,
        start: range.start,
        end: range.end,
        ...(includeValues && range.startValue !== undefined ? { startValue: range.startValue } : {}),
        ...(includeValues && range.endValue !== undefined ? { endValue: range.endValue } : {}),
      };
      instance.dispatchAction(action as never);
    };
    const requestVisibleWindow = (
      range: ZoomRange,
      rollback: ZoomRange,
      reason: ZoomChangeReason,
      explicitStartMs?: number,
      explicitEndMs?: number,
      snapshotKey?: string,
    ) => {
      const callback = props.onVisibleWindowChange;
      if (!callback) return;
      let visibleStart: number;
      let visibleEnd: number;
      if (explicitStartMs !== undefined && explicitEndMs !== undefined) {
        visibleStart = explicitStartMs;
        visibleEnd = explicitEndMs;
      } else {
        const domainStart = start.getTime();
        const domainEnd = end.getTime();
        const duration = domainEnd - domainStart;
        if (!Number.isFinite(duration) || duration <= 0) return;
        visibleStart = domainStart + (duration * range.start) / 100;
        visibleEnd = domainStart + (duration * range.end) / 100;
      }
      if (!Number.isFinite(visibleStart) || !Number.isFinite(visibleEnd) || visibleEnd <= visibleStart) return;
      const promise = snapshotKey
        ? callback(new Date(visibleStart), new Date(visibleEnd), reason, snapshotKey)
        : callback(new Date(visibleStart), new Date(visibleEnd), reason);
      void Promise.resolve(promise).then((outcome) => {
        if (!active || outcome !== "rejected") return;
        const current = currentZoomRef.current;
        if (Math.abs(current.start - range.start) > 0.0001 || Math.abs(current.end - range.end) > 0.0001) return;
        if (reason === "selection") {
          const last = zoomHistoryRef.current[zoomHistoryRef.current.length - 1];
          if (last && Math.abs(last.start - rollback.start) < 0.0001 && Math.abs(last.end - rollback.end) < 0.0001) {
            zoomHistoryRef.current.pop();
          }
        } else {
          zoomHistoryRef.current.push(range);
        }
        dispatchZoom(rollback);
      }).catch(() => {});
    };
    const undoZoom = () => {
      const previous = zoomHistoryRef.current.pop();
      if (!previous) {
        setHasZoomHistory(false);
        return;
      }
      const current = currentZoomRef.current;
      setHasZoomHistory(zoomHistoryRef.current.length > 0);
      dispatchZoom(previous, true);
      const startValue = previous.startValue;
      const endValue = previous.endValue;
      requestVisibleWindow(
        previous,
        current,
        "undo",
        Number.isFinite(startValue) ? startValue : undefined,
        Number.isFinite(endValue) ? endValue : undefined,
        previous.snapshotKey,
      );
      setRenderTick((t) => t + 1);
    };
    undoZoomHandlerRef.current = undoZoom;
    const handleDataZoom = (event?: any) => {
      setRenderTick((t) => t + 1);

      if (isProgrammaticUpdateRef.current) {
        return;
      }
      if (suppressZoomHistoryRef.current) {
        suppressZoomHistoryRef.current = false;
        return;
      }

      const raw = Array.isArray(event?.batch) && event.batch.length > 0 ? event.batch[0] : event;
      let targetStartMs: number | null = null;
      let targetEndMs: number | null = null;
      let startPct: number | null = null;
      let endPct: number | null = null;

      if (raw?.startValue !== undefined && raw?.endValue !== undefined) {
        const sv = typeof raw.startValue === "number" ? raw.startValue : Number(raw.startValue);
        const ev = typeof raw.endValue === "number" ? raw.endValue : Number(raw.endValue);
        if (Number.isFinite(sv) && Number.isFinite(ev) && ev > sv) {
          targetStartMs = sv;
          targetEndMs = ev;
        }
      }

      if (raw?.start !== undefined && raw?.end !== undefined) {
        const s = Number(raw.start);
        const e = Number(raw.end);
        if (Number.isFinite(s) && Number.isFinite(e)) {
          startPct = s;
          endPct = e;
        }
      }

      if (targetStartMs === null || targetEndMs === null) {
        const optDz = (instance.getOption() as any)?.dataZoom?.[0];
        if (optDz?.startValue !== undefined && optDz?.endValue !== undefined) {
          const sv = Number(optDz.startValue);
          const ev = Number(optDz.endValue);
          if (Number.isFinite(sv) && Number.isFinite(ev) && ev > sv) {
            targetStartMs = sv;
            targetEndMs = ev;
          }
        }
        if (startPct === null && optDz?.start !== undefined && optDz?.end !== undefined) {
          startPct = Number(optDz.start);
          endPct = Number(optDz.end);
        }
      }

      const domainStart = start.getTime();
      const domainEnd = end.getTime();
      const domainDuration = domainEnd - domainStart;

      if ((targetStartMs === null || targetEndMs === null) && startPct !== null && endPct !== null) {
        if (Number.isFinite(domainDuration) && domainDuration > 0) {
          targetStartMs = domainStart + (domainDuration * startPct) / 100;
          targetEndMs = domainStart + (domainDuration * endPct) / 100;
        }
      }

      if (targetStartMs === null || targetEndMs === null || targetEndMs <= targetStartMs) {
        return;
      }

      // If the selection covers 100% of the current window, it's not a zoom-in gesture
      if (
        startPct !== null &&
        endPct !== null &&
        Math.abs(startPct) < 0.01 &&
        Math.abs(endPct - 100) < 0.01
      ) {
        return;
      }

      // Deduplicate against the last requested window (< 100ms difference)
      if (lastDispatchedWindowRef.current) {
        const diffStart = Math.abs(lastDispatchedWindowRef.current.start - targetStartMs);
        const diffEnd = Math.abs(lastDispatchedWindowRef.current.end - targetEndMs);
        if (Date.now() - lastDispatchedWindowRef.current.at < 100 && diffStart < 100 && diffEnd < 100) {
          return;
        }
      }

      const nextRange: ZoomRange = {
        start: startPct ?? ((targetStartMs - domainStart) / domainDuration) * 100,
        end: endPct ?? ((targetEndMs - domainStart) / domainDuration) * 100,
        snapshotKey: props.zoomSnapshotKey ?? "",
      };

      const current = currentZoomRef.current;
      zoomHistoryRef.current.push({ ...current });
      if (zoomHistoryRef.current.length > 50) zoomHistoryRef.current.shift();
      setHasZoomHistory(true);
      currentZoomRef.current = {
        ...nextRange,
        startValue: targetStartMs,
        endValue: targetEndMs,
        snapshotKey: props.zoomSnapshotKey ?? "",
      };

      lastDispatchedWindowRef.current = { start: targetStartMs, end: targetEndMs, at: Date.now() };
      requestVisibleWindow(nextRange, current, "selection", targetStartMs, targetEndMs);
    };
    const handleRestore = () => {
      zoomHistoryRef.current = [];
      currentZoomRef.current = {
        start: 0,
        end: 100,
        startValue: (props.baseStart ?? start).getTime(),
        endValue: (props.baseEnd ?? end).getTime(),
        snapshotKey: props.zoomSnapshotKey ?? "",
      };
      setHasZoomHistory(false);
      lastDispatchedWindowRef.current = null;
      props.onRestoreInitialZoom?.();
      setRenderTick((t) => t + 1);
      window.requestAnimationFrame(() => {
        instance.dispatchAction({
          type: "takeGlobalCursor",
          key: "dataZoomSelect",
          dataZoomSelectActive: true,
        } as never);
      });
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && areaPointerRef.current) {
        event.preventDefault();
        cancelAreaSelection();
        return;
      }
      if (!(props.enableZoomKeyboardUndo ?? true)) return;
      if (event.repeat) return;
      if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== "z") return;
      // Prefer the event target, but also inspect the active element because
      // synthetic/window-routed keyboard events may not retain the field target.
      if (isEditableKeyboardTarget(event.target) || isEditableKeyboardTarget(document.activeElement)) return;
      // Outside an editor, this shortcut belongs to the chart even when its
      // zoom history is empty; suppress browser/page undo in either case.
      event.preventDefault();
      undoZoom();
    };
    const forceUpdate = () => setRenderTick((t) => t + 1);

    instance.on("dataZoom", handleDataZoom);
    instance.on("restore", handleRestore);
    window.addEventListener("resize", forceUpdate);
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      active = false;
      instance.off("dataZoom", handleDataZoom);
      instance.off("restore", handleRestore);
      window.removeEventListener("resize", forceUpdate);
      window.removeEventListener("keydown", handleKeyDown);
      if (undoZoomHandlerRef.current === undoZoom) undoZoomHandlerRef.current = () => {};
    };
  }, [cancelAreaSelection, end, getGridBounds, instance, props.enableZoomKeyboardUndo, props.onRestoreInitialZoom, props.onVisibleWindowChange, props.zoomSnapshotKey, start]);

  const handleGlobalPointerMove = useCallback(
    (e: PointerEvent) => {
      if (!isDraggingRef.current || draggingMarkerIdxRef.current === null) return;
      const container = containerRef.current;
      const inst = instanceRef.current;
      if (!container || !inst) return;

      const rect = container.getBoundingClientRect();
      const offsetX = e.clientX - rect.left;
      const bounds = getGridBounds();
      const clampedX = Math.max(bounds.left, Math.min(bounds.right, offsetX));

      const rawTs = inst.convertFromPixel({ xAxisIndex: 0 }, clampedX);
      if (typeof rawTs !== "number" || !Number.isFinite(rawTs)) return;

      const targetIdx = draggingMarkerIdxRef.current;
      const clampedTs = Math.round(rawTs);

      updateMarkers((prev) => {
        if (targetIdx >= prev.length) return prev;
        if (prev[targetIdx] === clampedTs) return prev;
        const next = [...prev];
        next[targetIdx] = clampedTs;
        return next;
      });
    },
    [getGridBounds, updateMarkers],
  );

  const handleGlobalPointerUp = useCallback(() => {
    if (isDraggingRef.current) {
      isDraggingRef.current = false;
      const activeIdx = draggingMarkerIdxRef.current;
      draggingMarkerIdxRef.current = null;
      setIsDraggingState(false);

      // Notify the pinned cursor change with the final timestamp
      if (activeIdx !== null && markersRef.current.length > 0 && activeIdx < markersRef.current.length) {
        props.onPinnedCursorChange?.(markersRef.current[activeIdx]);
      }

      // Reset interaction state to idle
      interactionStateRef.current = "idle";

      window.removeEventListener("pointermove", handleGlobalPointerMove);
      window.removeEventListener("pointerup", handleGlobalPointerUp);
      window.removeEventListener("pointercancel", handleGlobalPointerUp);
      window.removeEventListener("blur", handleGlobalPointerUp);
    }
  }, [handleGlobalPointerMove, props.onPinnedCursorChange]);

  const startDrag = useCallback(
    (targetIdx: number) => {
      // Do not allow marker dragging during zoom selection
      if (interactionStateRef.current === "zoomSelecting") return;

      isDraggingRef.current = true;
      draggingMarkerIdxRef.current = targetIdx;
      setIsDraggingState(true);
      interactionStateRef.current = "markerDragging";

      if (instanceRef.current) {
        instanceRef.current.dispatchAction({ type: "hideTip" });
      }

      window.addEventListener("pointermove", handleGlobalPointerMove);
      window.addEventListener("pointerup", handleGlobalPointerUp);
      window.addEventListener("pointercancel", handleGlobalPointerUp);
      window.addEventListener("blur", handleGlobalPointerUp);
    },
    [handleGlobalPointerMove, handleGlobalPointerUp],
  );

  useEffect(() => {
    const clearAreaPointer = () => {
      areaPointerRef.current = null;
      interactionStateRef.current = "idle";
    };
    window.addEventListener("pointerup", clearAreaPointer);
    window.addEventListener("pointercancel", cancelAreaSelection);
    window.addEventListener("blur", cancelAreaSelection);
    return () => {
      areaPointerRef.current = null;
      interactionStateRef.current = "idle";
      isDraggingRef.current = false;
      draggingMarkerIdxRef.current = null;
      window.removeEventListener("pointermove", handleGlobalPointerMove);
      window.removeEventListener("pointerup", handleGlobalPointerUp);
      window.removeEventListener("pointercancel", handleGlobalPointerUp);
      window.removeEventListener("blur", handleGlobalPointerUp);
      window.removeEventListener("pointerup", clearAreaPointer);
      window.removeEventListener("pointercancel", cancelAreaSelection);
      window.removeEventListener("blur", cancelAreaSelection);
    };
  }, [cancelAreaSelection, handleGlobalPointerMove, handleGlobalPointerUp]);

  const handleCanvasPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== undefined && e.button !== 0) return;
    const container = containerRef.current;
    const inst = instanceRef.current;
    if (!container || !inst) return;

    const rect = container.getBoundingClientRect();
    const offsetX = e.clientX - rect.left;
    const offsetY = e.clientY - rect.top;
    const bounds = getGridBounds();
    if (
      offsetX < bounds.left ||
      offsetX > bounds.right ||
      offsetY < bounds.top ||
      offsetY > bounds.bottom
    ) {
      return;
    }

    areaPointerRef.current = {
      pointerId: e.pointerId,
      startX: offsetX,
      startY: offsetY,
      lastY: offsetY,
      moved: false,
    };
  };

  const handleCanvasPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const candidate = areaPointerRef.current;
    areaPointerRef.current = null;

    if (interactionStateRef.current === "markerDragging") {
      return;
    }

    if (!candidate || candidate.pointerId !== e.pointerId) {
      return;
    }

    const container = containerRef.current;
    if (!container) return;
    const rect = container.getBoundingClientRect();
    const distance = Math.hypot(
      e.clientX - rect.left - candidate.startX,
      e.clientY - rect.top - candidate.startY,
    );
    if (distance >= AREA_ZOOM_DRAG_THRESHOLD_PX) {
      return;
    }

    interactionStateRef.current = "idle";
    const inst = instanceRef.current;
    if (!inst || !candidate) return;
    const rawTs = inst.convertFromPixel({ xAxisIndex: 0 }, candidate.startX);
    if (typeof rawTs !== "number" || !Number.isFinite(rawTs)) return;
    const clickedTs = Math.round(rawTs);

    if (markersRef.current.length < 2) {
      updateMarkers([clickedTs]);
      props.onPinnedCursorChange?.(clickedTs);
      return;
    }
    const px0 = inst.convertToPixel({ xAxisIndex: 0 }, markersRef.current[0]);
    const px1 = inst.convertToPixel({ xAxisIndex: 0 }, markersRef.current[1]);
    const targetIdx = Math.abs(candidate.startX - px0) <= Math.abs(candidate.startX - px1) ? 0 : 1;
    updateMarkers((prev) => {
      const next = [...prev];
      next[targetIdx] = clickedTs;
      return next;
    });
  };

  const handleDoubleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const container = containerRef.current;
    if (!container) return;
    const rect = container.getBoundingClientRect();
    const offsetX = e.clientX - rect.left;
    const offsetY = e.clientY - rect.top;
    const bounds = getGridBounds();
    if (
      offsetX >= bounds.left &&
      offsetX <= bounds.right &&
      offsetY >= bounds.top &&
      offsetY <= bounds.bottom
    ) {
      handleClearAllMarkers();
    }
  };

  const bounds = getGridBounds();
  const gridTop = bounds.top;
  const gridHeight = bounds.height;
  const gridLeft = bounds.left;
  const gridRight = bounds.right;

  // Find UM series index in chart series list if present
  const umSeriesIndex = useMemo(() => {
    if (!umSeries) return -1;
    return chart.series.length;
  }, [umSeries, chart.series.length]);

  return (
    <div
      ref={containerRef}
      onMouseMoveCapture={(event) => {
        if (!chart.series.some((series) => series.unitAggregation)) return;
        const inst = instanceRef.current;
        if (!inst) return;
        const rect = event.currentTarget.getBoundingClientRect();
        const x = event.clientX - rect.left;
        const y = event.clientY - rect.top;
        const bounds = getGridBounds();
        const value = x >= bounds.left && x <= bounds.right && y >= bounds.top && y <= bounds.bottom
          ? inst.convertFromPixel({ xAxisIndex: 0 }, x) : null;
        unitHoverTimestampRef.current = typeof value === "number" && Number.isFinite(value) ? value : null;
      }}
      onMouseLeave={() => { unitHoverTimestampRef.current = null; }}
      onPointerDown={handleCanvasPointerDown}
      onPointerUp={handleCanvasPointerUp}
      onPointerCancel={cancelAreaSelection}
      onLostPointerCapture={cancelAreaSelection}
      onDoubleClick={handleDoubleClick}
      style={{
        position: "relative",
        width: "100%",
        height: 420,
        overflow: "hidden",
        userSelect: isDraggingState ? "none" : undefined,
        cursor: isDraggingState ? "ew-resize" : "crosshair",
      }}
    >
      {/* Invisible full-cover backdrop during active dragging to guarantee zero event loss */}
      {isDraggingState && (
        <div
          data-testid="drag-backdrop"
          style={{
            position: "absolute",
            inset: 0,
            zIndex: 25,
            cursor: "ew-resize",
            backgroundColor: "transparent",
          }}
        />
      )}
      {/* Markers Toolbar */}
      {markers.length > 0 && (
        <div
          data-testid="markers-toolbar"
          onPointerDown={(e) => e.stopPropagation()}
          style={{
            position: "absolute",
            top: 8,
            left: 16,
            zIndex: 10,
            display: "inline-flex",
            alignItems: "center",
            gap: 8,
            backgroundColor: "rgba(255, 255, 255, 0.95)",
            border: "1px solid rgba(0, 0, 0, 0.15)",
            padding: "3px 10px",
            borderRadius: 4,
            fontSize: "0.8rem",
            boxShadow: "0 2px 4px rgba(0,0,0,0.1)",
            pointerEvents: "auto",
          }}
        >
          <span style={{ fontWeight: 600, color: "#222" }}>Marcador:</span>
          <span>{formatMarkerHeader(markers[0])}</span>
          {markers.length === 2 && (
            <>
              <span style={{ color: "#bbb" }}>|</span>
              <span style={{ fontWeight: 600, color: "#555" }}>M2:</span>
              <span>{formatMarkerHeader(markers[1])}</span>
              <span style={{ color: "#bbb" }}>|</span>
              <span style={{ fontWeight: 600, color: "#0d3b66" }}>
                Δt: {formatElapsed(Math.abs(markers[1] - markers[0]))}
              </span>
            </>
          )}
          {markers.length < 2 && (
            <button
              type="button"
              onClick={handleAddSecondMarker}
              className="btn btn-sm btn-outline-secondary py-0 px-2"
              style={{ fontSize: "0.75rem", lineHeight: 1.3 }}
              title="Adicionar segundo marcador para comparação"
            >
              + 2º Marcador
            </button>
          )}
          <button
            type="button"
            onClick={handleClearAllMarkers}
            className="btn btn-sm btn-outline-danger py-0 px-2"
            style={{ fontSize: "0.75rem", lineHeight: 1.3 }}
            title="Remover marcadores"
          >
            Limpar
          </button>
        </div>
      )}
      {markers.length === 0 && (
        <div
          data-testid="markers-toolbar-empty"
          style={{
            position: "absolute",
            top: 8,
            left: 16,
            zIndex: 10,
            pointerEvents: "auto",
          }}
        >
          <button
            type="button"
            onClick={handleAddFirstMarker}
            className="btn btn-sm btn-outline-secondary py-0 px-2"
            style={{ fontSize: "0.75rem", lineHeight: 1.3 }}
            title="Adicionar marcador temporal"
          >
            + Marcador
          </button>
        </div>
      )}

      {/* Scale and Limits Button and Popover */}
      {hasScaleControl && (
        <div
          data-testid="chart-scale-control-container"
          onPointerDown={(e) => e.stopPropagation()}
          style={{
            position: "absolute",
            top: 13,
            right: props.pinnedCursorTs !== null && props.pinnedCursorTs !== undefined && props.onClearCursor ? 160 : 135,
            zIndex: 15,
            pointerEvents: "auto",
            display: "inline-flex",
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <button
            ref={scaleButtonRef}
            type="button"
            style={{
              height: 18,
              width: 18,
              padding: 0,
              margin: 0,
              border: "none",
              background: "transparent",
              boxShadow: "none",
              outline: "none",
              color: showScalePopover || (props.yAxisRange && !props.yAxisRange.auto) ? "#1976d2" : "#555555",
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              fontSize: "14px",
              lineHeight: 1,
              cursor: "pointer",
              transition: "color 0.15s ease",
            }}
            onMouseEnter={(e) => {
              e.currentTarget.style.color = "#1976d2";
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.color =
                showScalePopover || (props.yAxisRange && !props.yAxisRange.auto) ? "#1976d2" : "#555555";
            }}
            onClick={(e) => {
              e.stopPropagation();
              setShowScalePopover((prev) => !prev);
            }}
            data-testid="chart-scale-button"
            aria-label="Configurar escala e limites do gráfico"
            title={
              props.yAxisRange && !props.yAxisRange.auto && props.yAxisRange.min !== null && props.yAxisRange.max !== null
                ? `Escala manual: [${props.yAxisRange.min}, ${props.yAxisRange.max}]`
                : "Escala e limites: Modo Automático"
            }
          >
            <i className="bi bi-sliders" aria-hidden="true" />
          </button>
          <Overlay
            target={scaleButtonRef.current}
            show={showScalePopover}
            placement="bottom-end"
            rootClose
            transition={false}
            onHide={() => setShowScalePopover(false)}
          >
            <Popover
              id="chart-scale-popover"
              data-testid="chart-scale-popover"
              style={{
                maxWidth: 380,
                width: "min(380px, calc(100vw - 32px))",
                zIndex: 1060,
                boxShadow: "0 6px 18px rgba(0,0,0,0.18)",
              }}
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => e.stopPropagation()}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  setShowScalePopover(false);
                }
              }}
            >
              <Popover.Header className="d-flex justify-content-between align-items-center py-2 px-3 bg-light">
                <span className="fw-semibold">
                  <i className="bi bi-sliders me-2 text-primary" />
                  Escala e Limites
                </span>
                <button
                  type="button"
                  className="btn-close btn-close-sm"
                  aria-label="Fechar"
                  onClick={() => setShowScalePopover(false)}
                  data-testid="close-scale-popover-btn"
                />
              </Popover.Header>
              <Popover.Body className="p-3" style={{ maxHeight: "calc(100vh - 120px)", overflowY: "auto" }}>
                <ScaleConfigurationPanel
                  compact
                  onClose={() => setShowScalePopover(false)}
                  scaleMode={props.scaleMode ?? "common"}
                  onScaleModeChange={(mode) => {
                    props.onScaleModeChange?.(mode);
                  }}
                  yAxisRange={props.yAxisRange ?? { auto: true, min: null, max: null }}
                  onYAxisRangeChange={(range) => {
                    props.onYAxisRangeChange?.(range);
                  }}
                  secondaryYAxisRange={props.secondaryYAxisRange}
                  onSecondaryYAxisRangeChange={props.onSecondaryYAxisRangeChange}
                  onFitScaleToVisible={() => {
                    props.onFitScaleToVisible?.();
                  }}
                  series={scaleSeries}
                  assignments={assignments}
                  onLineAxisChange={props.onSeriesAxisChange}
                  visualization={props.visualization ?? "line"}
                  metricLimits={props.metricLimits}
                  metricLabel={props.metricLabel}
                />
              </Popover.Body>
            </Popover>
          </Overlay>
        </div>
      )}

      {/* Markers Visual Elements (Line, Dots, Box, Handles) */}
      {instance &&
        markers.map((markerTs, mIdx) => {
          const pixelX = instance.convertToPixel({ xAxisIndex: 0 }, markerTs);
          if (typeof pixelX !== "number" || !Number.isFinite(pixelX)) return null;
          // When marker is outside visible zoom window, hide it without altering stored timestamp
          if (pixelX < gridLeft - 5 || pixelX > gridRight + 5) return null;

          const markerColor = mIdx === 0 ? "#222222" : "#555555";
          const boxWidth = 185;
          const boxLeft = pixelX + boxWidth + 4 > gridRight ? pixelX - boxWidth - 4 : pixelX + 4;

          // Compute values and dot positions for each series
          const seriesData = chart.series.map((s, sIdx) => {
            // Categorical bands use statePoints; DIGITAL joins the band when
            // a STRING series is present so all state lanes share this time axis.
            const isCategoricalBand = s.dataType === "STRING" ||
              (s.dataType === "DIGITAL" && chart.series.some((item) => item.dataType === "STRING"));
            const lookupPoints = isCategoricalBand ? s.statePoints : s.points;
            let { value } = isCategoricalBand
              ? getStepSeriesValueAtTimestamp(lookupPoints, markerTs, s.hasRenderGaps)
              : getSeriesValueAtTimestamp(lookupPoints, markerTs, s.hasRenderGaps);
            if (s.unitAggregation) {
              value = findProductionUnitSegment(s.unitAggregation.segments, markerTs)?.value ?? null;
            } else if (!isCategoricalBand && s.dataType === "REAL" && s.step !== null && s.step !== undefined) {
              const resolved = resolveNumericCursorValue(s.points, markerTs, s.step, s.qualitySeries);
              if (resolved.source === "GAP") value = null;
              else if (resolved.value !== null) value = resolved.value;
            }
            let dotY: number | null = null;
            if (value !== null && Number.isFinite(value)) {
              const seriesKey = s.seriesInstanceId ?? `tag:${s.tagId}`;
              const stateValue = isCategoricalBand ? s.stateValues[value] : undefined;
              const pixelValue = stateValue === undefined
                ? value
                : stringCategoryIndex.get(`${seriesKey}\u0000${stateValue}`) ?? value;
              const pt = instance.convertToPixel({ seriesIndex: sIdx }, [markerTs, pixelValue]);
              if (pt && Number.isFinite(pt[1]) && pt[1] >= gridTop - 4 && pt[1] <= gridTop + gridHeight + 4) {
                dotY = pt[1];
              }
            }
            let valueFormatted: string;
            if (s.unitAggregation?.rule === "OOC") {
              valueFormatted = `Atendido: ${formatOocValue(findProductionUnitSegment(s.unitAggregation.segments, markerTs))}`;
            } else if (s.unitAggregation) {
              valueFormatted = formatProductionUnitValue(value) + (value !== null && s.unit ? ` ${s.unit}` : "");
            } else if (isCategoricalBand) {
              // Resolve original state text using the state event's local index
              if (value !== null && Number.isInteger(value) && value >= 0 && value < s.stateValues.length) {
                valueFormatted = s.stateValues[value];
              } else {
                valueFormatted = "(sem dado)";
              }
            } else {
              valueFormatted =
                value !== null
                  ? `${formatNumericValue(value)}${s.unit ? " " + s.unit : ""}`
                  : "(sem dado)";
            }
            const normEntry = !props.hidePhysicalNormLimits && s.unitAggregation?.rule !== "OOC"
              ? (props.normLimitSeries ?? []).find((entry) => entry.seriesInstanceId === (s.seriesInstanceId ?? `tag:${s.tagId}`))
              : undefined;
            const normLimitValues: Array<{ kind: "lower" | "upper"; text: string; color: string }> = [];
            if (normEntry?.lowerTagName) {
              const limitValue = resolveNormLimitStateAtTimestamp(
                normEntry.lowerStatePoints ?? normEntry.lowerPoints.map(([timestamp, value]) => ({ timestamp, value })),
                markerTs,
                normEntry.lowerCoverageGaps,
              );
              normLimitValues.push({
                kind: "lower",
                text: limitValue === null
                  ? "indisponível"
                  : `${formatNumericValue(limitValue)}${s.unit ? ` ${s.unit}` : ""}${limitValue <= -999 ? " (Sem limite ativo / Parada)" : ""}`,
                color: normEntry.lowerColor,
              });
            }
            if (normEntry?.upperTagName) {
              const limitValue = resolveNormLimitStateAtTimestamp(
                normEntry.upperStatePoints ?? normEntry.upperPoints.map(([timestamp, value]) => ({ timestamp, value })),
                markerTs,
                normEntry.upperCoverageGaps,
              );
              normLimitValues.push({
                kind: "upper",
                text: limitValue === null
                  ? "indisponível"
                  : `${formatNumericValue(limitValue)}${s.unit ? ` ${s.unit}` : ""}${limitValue <= -999 ? " (Sem limite ativo / Parada)" : ""}`,
                color: normEntry.upperColor,
              });
            }
            return {
              id: s.seriesInstanceId ?? `tag:${s.tagId}`,
              displayName: s.unitAggregation ? `${s.displayName} (${productionUnitRuleLabel(s.unitAggregation.rule)} da UM)` : s.displayName,
              color: s.color,
              valueText: valueFormatted,
              dotY,
              normLimitValues,
            };
          });

          const limitData = (props.limitSeries ?? []).flatMap((limit) => {
            const { value } = getLimitValueAtTimestamp(limit.points, markerTs);
            if (value === null || !Number.isFinite(value)) return [];
            const valueText = `${formatNumericValue(value)}${limit.unit ? ` ${limit.unit}` : ""}${value <= -999 ? " (Sem limite ativo / Parada)" : ""}`;
            return [{
              id: limit.seriesInstanceId ?? `limit:${limit.tagId}`,
              displayName: limit.displayName,
              color: limit.color,
              valueText,
            }];
          });

          const unitContext = chart.series.find(s => s.unitAggregation)?.unitAggregation;
          const markerUnit = unitContext ? findProductionUnitSegment(unitContext.segments, markerTs) : null;

          // UM Series (if selected)
          let umData: { displayName: string; color: string; valueText: string; dotY: number | null } | null = null;
          if (umSeries && umSeriesIndex !== -1) {
            const activeStep = findActiveUmStep(umSeries.steps, markerTs);
            const umCode = activeStep ? activeStep[2] : "(sem dado)";
            let dotY: number | null = null;
            if (activeStep) {
              const pt = instance.convertToPixel({ seriesIndex: umSeriesIndex }, [markerTs, activeStep[1]]);
              if (pt && Number.isFinite(pt[1]) && pt[1] >= gridTop - 4 && pt[1] <= gridTop + gridHeight + 4) {
                dotY = pt[1];
              }
            }
            umData = {
              displayName: umSeries.displayName,
              color: umSeries.color,
              valueText: umCode,
              dotY,
            };
          }

          return (
            <div key={`marker-group-${mIdx}`}>
              {/* Vertical Line with wide grab hit area */}
              <div
                data-testid={`marker-line-${mIdx}`}
                style={{
                  position: "absolute",
                  left: pixelX - 5,
                  top: gridTop,
                  height: gridHeight,
                  width: 11,
                  cursor: "ew-resize",
                  zIndex: 10,
                  display: "flex",
                  justifyContent: "center",
                }}
                onPointerDown={(e) => {
                  e.stopPropagation();
                  startDrag(mIdx);
                }}
              >
                <div
                  style={{
                    width: 1.5,
                    height: "100%",
                    backgroundColor: markerColor,
                  }}
                />
              </div>

              {/* Curve Intersection Dots */}
              {seriesData.map(
                (sd) =>
                  sd.dotY !== null && (
                    <div
                      key={`dot-${sd.id}`}
                      style={{
                        position: "absolute",
                        left: pixelX - 4,
                        top: sd.dotY - 4,
                        width: 8,
                        height: 8,
                        borderRadius: "50%",
                        backgroundColor: sd.color,
                        border: "2px solid #ffffff",
                        boxShadow: "0 0 2px rgba(0,0,0,0.5)",
                        pointerEvents: "none",
                        zIndex: 4,
                      }}
                    />
                  ),
              )}
              {umData && umData.dotY !== null && (
                <div
                  key="dot-um"
                  style={{
                    position: "absolute",
                    left: pixelX - 4,
                    top: umData.dotY - 4,
                    width: 8,
                    height: 8,
                    borderRadius: "50%",
                    backgroundColor: umData.color,
                    border: "2px solid #ffffff",
                    boxShadow: "0 0 2px rgba(0,0,0,0.5)",
                    pointerEvents: "none",
                    zIndex: 4,
                  }}
                />
              )}

              {/* Marker Top Box */}
              <div
                data-testid={`marker-box-${mIdx}`}
                onPointerDown={(e) => {
                  e.stopPropagation();
                  startDrag(mIdx);
                }}
                style={{
                  position: "absolute",
                  left: boxLeft,
                  top: gridTop + 2,
                  width: boxWidth,
                  backgroundColor: "rgba(255, 255, 255, 0.92)",
                  border: "1px solid rgba(0, 0, 0, 0.18)",
                  borderRadius: 3,
                  padding: "5px 8px",
                  boxShadow: "0 2px 6px rgba(0, 0, 0, 0.12)",
                  userSelect: "none",
                  zIndex: 10,
                  cursor: "ew-resize",
                  fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif',
                }}
              >
                <div
                  style={{
                    fontWeight: 700,
                    color: "#111111",
                    fontSize: "11px",
                    borderBottom: "1px solid rgba(0, 0, 0, 0.1)",
                    paddingBottom: 2,
                    marginBottom: 4,
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                  }}
                >
                  <span>{formatMarkerHeader(markerTs)}</span>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      handleRemoveMarker(mIdx);
                    }}
                    onPointerDown={(e) => e.stopPropagation()}
                    title="Remover marcador"
                    style={{
                      background: "none",
                      border: "none",
                      color: "#888",
                      fontSize: "13px",
                      lineHeight: 1,
                      cursor: "pointer",
                      padding: "0 2px",
                    }}
                  >
                    ×
                  </button>
                </div>

                {unitContext ? <div data-testid="marker-unit">UM: {markerUnit?.um ?? "Sem UM"}</div> : null}
                {seriesData.map((sd) => (
                  <div key={sd.id} style={{ marginBottom: 3 }}>
                    <div
                      style={{
                        color: sd.color,
                        fontWeight: 600,
                        fontSize: "10.5px",
                        lineHeight: "13px",
                        whiteSpace: "nowrap",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                      }}
                      title={sd.displayName}
                    >
                      {sd.displayName}
                    </div>
                    <div
                      style={{
                        color: sd.color,
                        fontWeight: 700,
                        fontSize: "11px",
                        lineHeight: "14px",
                      }}
                    >
                      {sd.valueText}
                    </div>
                    {sd.normLimitValues.map((limit) => (
                      <div
                        key={`norm-${limit.kind}-${sd.id}`}
                        data-testid={`marker-norm-${limit.kind}-${sd.id}`}
                        style={{ color: limit.color, fontSize: "10px", lineHeight: "13px" }}
                      >
                        Limite {limit.kind === "lower" ? "inferior" : "superior"}: {limit.text}
                      </div>
                    ))}
                  </div>
                ))}

                {limitData.map((ld) => (
                  <div
                    key={`limit-${ld.id}`}
                    data-testid={`marker-limit-${ld.id}`}
                    style={{ color: ld.color, fontSize: "10px", lineHeight: "13px", marginBottom: 2 }}
                  >
                    {ld.displayName}: {ld.valueText}
                  </div>
                ))}

                {umData && (
                  <div key="um-data" style={{ marginBottom: 3 }}>
                    <div
                      style={{
                        color: umData.color,
                        fontWeight: 600,
                        fontSize: "10.5px",
                        lineHeight: "13px",
                      }}
                      title={umData.displayName}
                    >
                      {umData.displayName}
                    </div>
                    <div
                      style={{
                        color: umData.color,
                        fontWeight: 700,
                        fontSize: "11px",
                        lineHeight: "14px",
                      }}
                    >
                      {umData.valueText}
                    </div>
                  </div>
                )}
              </div>
            </div>
          );
        })}

      <EChartsWrapper
        option={option}
        loading={loading}
        height={420}
        onInit={handleInit}
        preserveDataZoom={!props.viewportControlled}
        activateAreaZoom
        syncGroup={props.syncGroup}
        zoomKey={
          props.chart.comparisonType === "periods"
            ? undefined
            : `${(props.baseStart ?? props.start).getTime()}-${(props.baseEnd ?? props.end).getTime()}`
        }
        onBeforeSetOption={handleBeforeSetOption}
        onAfterSetOption={handleAfterSetOption}
      />
    </div>
  );
}
