import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Alert, Button } from "react-bootstrap";
import type { ECharts, EChartsOption } from "echarts";

import { cepApi } from "../api";
import type { CepVariableSeries } from "../types";
import { APPLICATION_TIMEZONE } from "../utils/timePeriod";
import { EChartsWrapper } from "./EChartsWrapper";
import { CepCursorOverlay } from "./CepCursorOverlay";

export function buildCepSeriesChartOption(series: CepVariableSeries): EChartsOption {
  const plotPoints = series.plot_context_points?.length
    ? [...series.points, ...series.plot_context_points].sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp))
    : series.points;
  const points = (field: "value" | "lower_limit" | "upper_limit") =>
    plotPoints.map((point) => [
      point.timestamp,
      point[field] === -999 ? null : point[field],
    ] as [string, number | null]);
  return {
    tooltip: { trigger: "axis", enterable: false, extraCssText: "pointer-events: none;" },
    legend: { data: ["Tag de análise", "Limite inferior", "Limite superior"] },
    grid: { left: 60, right: 24, top: 56, bottom: 40 },
    xAxis: {
      type: "time",
      min: series.period_start ? Date.parse(series.period_start) : undefined,
      max: series.period_end ? Date.parse(series.period_end) : undefined,
      axisLabel: {
        formatter: (value: number) =>
          new Date(value).toLocaleString("pt-BR", {
            timeZone: APPLICATION_TIMEZONE,
            day: "2-digit",
            month: "2-digit",
            hour: "2-digit",
            minute: "2-digit",
            hourCycle: "h23",
          }),
      },
    },
    yAxis: { type: "value" },
    animation: false,
    series: [
      { name: "Tag de análise", type: "line", showSymbol: false, connectNulls: false, data: points("value"), lineStyle: { color: "#1976d2" }, itemStyle: { color: "#1976d2" } },
      { name: "Limite inferior", type: "line", showSymbol: false, connectNulls: false, data: points("lower_limit"), lineStyle: { color: "#dc3545" }, itemStyle: { color: "#dc3545" } },
      { name: "Limite superior", type: "line", showSymbol: false, connectNulls: false, data: points("upper_limit"), lineStyle: { color: "#dc3545" }, itemStyle: { color: "#dc3545" } },
    ],
  };
}


type WindowRange = { start: string; end: string };
const windowKey = (range: WindowRange) => `${Date.parse(range.start)}:${Date.parse(range.end)}`;

export function CepSeriesChart({ series, queryId }: { series: CepVariableSeries; queryId: string }) {
  const [displayed, setDisplayed] = useState(series);
  const [history, setHistory] = useState<WindowRange[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [instance, setInstance] = useState<ECharts | null>(null);
  const [zoomReset, setZoomReset] = useState(0);
  const sequence = useRef(0);
  const windows = useRef(new Map<string, CepVariableSeries>());
  const inFlight = useRef<{ key: string; promise: Promise<CepVariableSeries> } | null>(null);
  const option = useMemo(() => buildCepSeriesChartOption(displayed), [displayed]);

  useEffect(() => {
    sequence.current += 1;
    windows.current.clear();
    inFlight.current = null;
    if (series.period_start && series.period_end) {
      windows.current.set(windowKey({ start: series.period_start, end: series.period_end }), series);
    }
    setDisplayed(series);
    setHistory([]);
    setLoading(false);
    setError(null);
    return () => { sequence.current += 1; };
  }, [series, queryId]);

  const loadWindow = useCallback(async (range: WindowRange, nextHistory: WindowRange[]) => {
    const request = ++sequence.current;
    const key = windowKey(range);
    const cached = windows.current.get(key);
    if (cached) {
      setDisplayed(cached);
      setHistory(nextHistory);
      setLoading(false);
      setError(null);
      return;
    }
    // A raw viewport already contains every event. Further zooms can be
    // resolved immediately in the browser, without another HTTP round trip.
    const start = Date.parse(range.start);
    const end = Date.parse(range.end);
    if (displayed.aggregated === false && displayed.source_point_count === displayed.points.length
      && displayed.period_start && displayed.period_end
      && start >= Date.parse(displayed.period_start) && end <= Date.parse(displayed.period_end)) {
      const candidates = [...displayed.points, ...(displayed.plot_context_points ?? [])]
        .sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
      const first = candidates.findIndex(point => Date.parse(point.timestamp) >= start);
      const last = candidates.findIndex(point => Date.parse(point.timestamp) >= end);
      const left = first < 0 ? candidates.length : first;
      const right = last < 0 ? candidates.length : last;
      const points = candidates.slice(left, right);
      const context = [...candidates.slice(Math.max(0, left - 1), left), ...candidates.slice(right, right + 1)];
      const local: CepVariableSeries = {
        ...displayed, points, plot_context_points: context, period_start: range.start, period_end: range.end,
        source_point_count: points.length,
        source_evaluated_point_count: points.filter(point =>
          [point.value, point.lower_limit, point.upper_limit].every(value => value !== null && value !== -999 && Number.isFinite(value))
          && point.lower_limit! <= point.upper_limit!).length,
      };
      windows.current.set(key, local);
      while (windows.current.size > 16 || [...windows.current.values()].reduce((count, item) => count + item.points.length, 0) > 100000) {
        windows.current.delete(windows.current.keys().next().value!);
      }
      setDisplayed(local);
      setHistory(nextHistory);
      setLoading(false);
      setError(null);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      let pending = inFlight.current;
      if (pending?.key !== key) {
        pending = { key, promise: cepApi.getVariablePlot(queryId, series.variable_id, range.start, range.end) };
        inFlight.current = pending;
      }
      const response = await pending.promise;
      if (sequence.current !== request) return;
      windows.current.set(key, response);
      while (windows.current.size > 16 || [...windows.current.values()].reduce((count, item) => count + item.points.length, 0) > 100000) {
        windows.current.delete(windows.current.keys().next().value!);
      }
      setDisplayed(response);
      setHistory(nextHistory);
    } catch {
      if (sequence.current === request) {
        setError("Não foi possível carregar o detalhe do zoom. A visão anterior foi mantida.");
        setZoomReset(value => value + 1);
      }
    } finally {
      if (sequence.current === request) {
        inFlight.current = null;
        setLoading(false);
      }
    }
  }, [queryId, series.variable_id, displayed]);

  const selectZoom = (start: number, end: number) => {
    if (!displayed.period_start || !displayed.period_end) return;
    if (start === Date.parse(displayed.period_start) && end === Date.parse(displayed.period_end)) return;
    void loadWindow({ start: new Date(start).toISOString(), end: new Date(end).toISOString() }, [
      ...history, { start: displayed.period_start, end: displayed.period_end },
    ]);
  };

  const restore = () => {
    sequence.current += 1;
    setZoomReset(value => value + 1);
    setDisplayed(series);
    setHistory([]);
    setError(null);
    setLoading(false);
  };

  return (
    <div onKeyDown={event => {
      const target = event.target as Element;
      if ((!event.ctrlKey && !event.metaKey) || event.key.toLowerCase() !== "z" || event.shiftKey || event.repeat
        || target.closest("input, textarea, select, [contenteditable='true']") || !history.length || loading) return;
      event.preventDefault();
      event.stopPropagation();
      void loadWindow(history[history.length - 1], history.slice(0, -1));
    }}>
      <div className="d-flex align-items-center gap-2 mb-2 flex-wrap">
        <Button size="sm" variant="outline-secondary" disabled={!history.length || loading}
          onClick={() => void loadWindow(history[history.length - 1], history.slice(0, -1))}>Voltar zoom</Button>
        <Button size="sm" variant="outline-secondary" disabled={!history.length && !loading} onClick={restore}>Restaurar período</Button>
        <span className="small text-muted">Arraste para ampliar; clique para marcar um instante. Ctrl+Z volta o zoom.</span>
      </div>
      {error && <Alert variant="warning">{error}</Alert>}
      <div className="small text-muted mb-1" aria-live="polite">
        {displayed.points.length.toLocaleString("pt-BR")} pontos exibidos de {(displayed.source_point_count ?? displayed.points.length).toLocaleString("pt-BR")} leituras no trecho
        {displayed.aggregated ? " · visão agrupada com extremos preservados" : " · eventos RECORDED"}
        {!displayed.points.length && !!displayed.plot_context_points?.length && " · Sem eventos novos no trecho. A linha usa os eventos vizinhos."}
      </div>
      <CepCursorOverlay instance={instance} queryId={queryId} variableId={series.variable_id}
        start={displayed.period_start} end={displayed.period_end} onZoom={selectZoom}>
        <EChartsWrapper option={option} height={360} loading={loading}
          onInit={setInstance} zoomKey={zoomReset} preserveDataZoom={false} />
      </CepCursorOverlay>
    </div>
  );
}
