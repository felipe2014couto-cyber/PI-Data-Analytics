import { useEffect, useRef, useState } from "react";
import { Button, Form } from "react-bootstrap";
import type { EChartsOption } from "echarts";
import { equipmentsApi, piTagsApi, sectionsApi, timeSeriesApi } from "../api";
import type { BoxPlotGroupBy, BoxPlotResponse, Equipment, PiTag, Section, TimeSeries, TimeSeriesPoint, TimeSeriesSeries, VisualizationType } from "../types";
import { alignSeriesByTimestamp } from "../utils/comparison";
import { buildBoxPlot, buildHistogram } from "../utils/statistics";
import { buildServerBoxPlotChartOption, type ServerBoxPlotItem } from "./BoxPlotChart";
import { LazyDashboardChart } from "./LazyDashboardChart";

type DashboardVisualizationType = Exclude<VisualizationType, "boxplotSimplified">;

export const dashboardVisualizations: Record<DashboardVisualizationType, string> = {
  automatic: "Automática", line: "Linha temporal", states: "Estados", histogram: "Histograma",
  boxplot: "Boxplot", scatter: "Dispersão", bars: "Barras — último valor", singleValue: "Valor único",
};

export type TagVisualization = {
  kind: DashboardVisualizationType;
  equipmentId: number;
  sectionId: number;
  tagId: number;
  secondaryTagId: number;
  extraTagIds?: number[];
  boxPlotGroupBy?: BoxPlotGroupBy;
  boxPlotShowOutliers?: boolean;
};

export const emptyTagVisualization: TagVisualization = {
  kind: "automatic", equipmentId: 0, sectionId: 0, tagId: 0, secondaryTagId: 0,
};

async function allPages<T>(load: (page: number) => Promise<{ items: T[]; pages: number }>) {
  const first = await load(1);
  const items = [...first.items];
  for (let page = 2; page <= first.pages; page += 1) items.push(...(await load(page)).items);
  return items;
}

export function DashboardTagFields({ value, onChange }: {
  value: TagVisualization;
  onChange: (value: TagVisualization) => void;
}) {
  const [equipments, setEquipments] = useState<Equipment[]>([]);
  const [catalog, setCatalog] = useState<{ id: number; sections: Section[]; tags: PiTag[] } | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    void allPages(page => equipmentsApi.list({ page, page_size: 200, active: true }))
      .then(items => { if (active) setEquipments(items); })
      .catch(() => { if (active) setError("Não foi possível carregar os equipamentos."); });
    return () => { active = false; };
  }, []);
  useEffect(() => {
    const id = value.equipmentId;
    if (!id) return;
    let active = true;
    setError("");
    const params = { equipment_id: id, page_size: 200, active: true };
    void Promise.all([
      allPages(page => sectionsApi.list({ ...params, page })),
      allPages(page => piTagsApi.list({ ...params, page })),
    ]).then(([sections, tags]) => { if (active) setCatalog({ id, sections, tags }); })
      .catch(() => { if (active) setError("Não foi possível carregar as seções e variáveis."); });
    return () => { active = false; };
  }, [value.equipmentId]);

  const current = catalog?.id === value.equipmentId ? catalog : null;
  const numeric = ["histogram", "boxplot", "scatter", "bars"].includes(value.kind);
  const tags = current?.tags.filter(tag => (!value.sectionId || tag.section_id === value.sectionId || tag.section_id === null)
    && (!numeric || tag.data_type === "NUMERIC")
    && (value.kind !== "states" || tag.data_type === "NON_NUMERIC")) ?? [];
  const scatter = value.kind === "scatter";
  const selected = [value.tagId, ...(scatter ? [value.secondaryTagId] : value.extraTagIds ?? [])];
  function updateVariables(ids: number[]) {
    onChange(scatter
      ? { ...value, tagId: ids[0], secondaryTagId: ids[1] }
      : { ...value, tagId: ids[0] ?? 0, extraTagIds: ids.slice(1) });
  }
  return <>
    <Form.Group controlId="rb3-tag-equipment" className="mb-2">
      <Form.Label>Equipamento</Form.Label>
      <Form.Select value={value.equipmentId} required onChange={event => onChange({
        ...value, equipmentId: Number(event.target.value), sectionId: 0, tagId: 0, secondaryTagId: 0, extraTagIds: [],
      })}>
        <option value="">Selecione o equipamento</option>
        {equipments.map(item => <option key={item.id} value={item.id}>{item.code} · {item.name}</option>)}
      </Form.Select>
    </Form.Group>
    {value.equipmentId > 0 && <Form.Group controlId="rb3-tag-section" className="mb-2">
      <Form.Label>Seção</Form.Label>
      <Form.Select value={value.sectionId} onChange={event => onChange({
        ...value, sectionId: Number(event.target.value), tagId: 0, secondaryTagId: 0, extraTagIds: [],
      })}>
        <option value={0}>Todas</option>
        {current?.sections.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
      </Form.Select>
    </Form.Group>}
    {value.equipmentId > 0 && selected.map((id, index) =>
      <Form.Group key={index} controlId={`rb3-tag-variable-${index}`} className="mb-2">
        <Form.Label>{scatter ? (index === 0 ? "Variável X" : "Variável Y")
          : index === 0 ? "Variável" : `Variável ${index + 1}`}</Form.Label>
        <div className="d-flex gap-2">
          <Form.Select required disabled={!current} value={id || ""}
            onChange={event => updateVariables(selected.map((entry, position) =>
              position === index ? Number(event.target.value) : entry,
            ))}>
            <option value="">{current ? "Selecione a variável" : "Carregando variáveis..."}</option>
            {tags.filter(tag => !selected.includes(tag.id) || tag.id === id).map(tag => <option key={tag.id} value={tag.id}>
              {tag.display_name} · {tag.pi_tag_name}
            </option>)}
          </Form.Select>
          {!scatter && index > 0 && <Button size="sm" variant="outline-danger" aria-label={`Remover variável ${index + 1}`}
            onClick={() => updateVariables(selected.filter((_, position) => position !== index))}>×</Button>}
        </div>
      </Form.Group>,
    )}
    {current && !scatter && selected.every(Boolean) && tags.some(tag => !selected.includes(tag.id))
      && <Button size="sm" variant="outline-primary" onClick={() => updateVariables([...selected, 0])}>Adicionar variável</Button>}
    {value.kind === "boxplot" && <>
      <Form.Group controlId="rb3-tag-boxplot-group-by" className="mt-2 mb-2">
        <Form.Label>Agrupamento</Form.Label>
        <Form.Select value={value.boxPlotGroupBy ?? "none"} onChange={event => onChange({
          ...value, boxPlotGroupBy: event.target.value as BoxPlotGroupBy,
        })}>
          <option value="none">Período inteiro</option>
          <option value="day">Diário</option>
          <option value="week">Semanal</option>
          <option value="month">Mensal</option>
          <option value="quarter">Trimestral</option>
        </Form.Select>
      </Form.Group>
      <Form.Check
        id="rb3-tag-boxplot-outliers"
        type="switch"
        className="mb-2"
        label="Mostrar outliers"
        checked={value.boxPlotShowOutliers !== false}
        onChange={event => onChange({ ...value, boxPlotShowOutliers: event.target.checked })}
      />
    </>}
    {error && <p role="alert" className="text-danger small mb-0">{error}</p>}
  </>;
}

const isNumeric = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value !== -999;
const dateLabel = new Intl.DateTimeFormat("pt-BR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", timeZone: "America/Sao_Paulo" });
const formatted = new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 3 });

function buildDashboardBoxPlotOption(params: {
  unit: string;
  items: ServerBoxPlotItem[];
  showOutliers: boolean;
  usedApproximatePercentiles?: boolean;
  compact: boolean;
}): EChartsOption {
  const base = buildServerBoxPlotChartOption({
    title: "",
    unit: params.unit,
    categories: params.items.map(item => item.label),
    items: params.items,
    showOutliers: params.showOutliers,
    usedApproximatePercentiles: params.usedApproximatePercentiles,
  });
  const hasZoom = params.items.length > 14;
  return {
    ...base,
    title: undefined,
    toolbox: undefined,
    legend: {
      top: 0,
      left: "center",
      data: params.showOutliers ? ["Distribuição", "Média", "Outliers"] : ["Distribuição", "Média"],
    },
    grid: {
      left: params.compact ? 8 : 20,
      right: params.compact ? 8 : 16,
      top: 32,
      bottom: hasZoom ? 44 : 16,
      containLabel: true,
    },
  };
}

export function DashboardTagVisualization({ config, start, end, relativePeriod, height, refreshTick = 0 }: {
  config: TagVisualization; start: string; end: string; relativePeriod: boolean; height: number; refreshTick?: number;
}) {
  const { kind, tagId, secondaryTagId, extraTagIds } = config;
  const boxPlotGroupBy: BoxPlotGroupBy = config.boxPlotGroupBy ?? "none";
  const boxPlotShowOutliers = config.boxPlotShowOutliers !== false;
  const [data, setData] = useState<TimeSeries | null>(null);
  const [boxPlotData, setBoxPlotData] = useState<BoxPlotResponse | null>(null);
  const [error, setError] = useState("");
  const prevConfigKeyRef = useRef("");
  const configKey = `${kind}:${tagId}:${secondaryTagId}:${(extraTagIds ?? []).join(",")}:${boxPlotGroupBy}`;
  useEffect(() => {
    if (!tagId) return;
    const controller = new AbortController();
    if (prevConfigKeyRef.current !== configKey) {
      prevConfigKeyRef.current = configKey;
      setData(null);
      setBoxPlotData(null);
    }
    setError("");
    if (kind === "boxplot") {
      void timeSeriesApi.boxplot({
        tag_ids: [tagId, ...(extraTagIds ?? [])],
        start_time: start,
        end_time: end,
        group_by: boxPlotGroupBy,
        ignore_bad_quality: true,
        timezone: "America/Sao_Paulo",
      }, controller.signal).then(result => { if (!controller.signal.aborted) setBoxPlotData(result); })
        .catch(reason => { if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : "Falha ao consultar a variável."); });
    } else {
      void timeSeriesApi.query({
        tag_ids: kind === "scatter" ? [tagId, secondaryTagId] : [tagId, ...(extraTagIds ?? [])],
        start_time: start, end_time: end, mode: "recorded", relative_period: relativePeriod,
        resolution_mode: "automatic", target_points_per_tag: 2000,
      }, controller.signal).then(result => { if (!controller.signal.aborted) setData(result); })
        .catch(reason => { if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : "Falha ao consultar a variável."); });
    }
    return () => controller.abort();
  }, [configKey, tagId, secondaryTagId, extraTagIds, kind, boxPlotGroupBy, start, end, relativePeriod, refreshTick]);

  if (!tagId) return <p className="text-muted mb-0">Selecione uma variável.</p>;
  if (error) return <p className="text-danger mb-0" role="alert">{error}</p>;
  if (kind === "boxplot") {
    if (!boxPlotData) return <p className="text-muted mb-0" role="status">Carregando dados...</p>;
    if (boxPlotGroupBy === "none") {
      const groups = new Map<string, { unit: string; items: ServerBoxPlotItem[] }>();
      for (const entry of boxPlotData.series) {
        if (!entry.buckets.length) continue;
        const unit = entry.unit?.trim() || "Sem unidade";
        const key = unit.toLocaleLowerCase("pt-BR");
        const item: ServerBoxPlotItem = {
          label: entry.tag_name,
          subtitle: entry.display_name,
          bucket: entry.buckets[0],
        };
        const current = groups.get(key);
        if (current) current.items.push(item);
        else groups.set(key, { unit, items: [item] });
      }
      const groupList = Array.from(groups.values());
      if (!groupList.length) return <p className="text-muted mb-0">Sem dados no período.</p>;
      const compact = groupList.length > 1;
      return <div className={compact ? "rb3-tag-views" : undefined}>
        {groupList.map(group => <div key={group.unit.toLocaleLowerCase("pt-BR")} className="rb3-tag-views__item">
          {compact && <div className="small fw-semibold mb-1">{group.unit}</div>}
          <LazyDashboardChart
            height={compact ? Math.max(120, height - 25) : height}
            option={buildDashboardBoxPlotOption({
              unit: group.unit,
              items: group.items,
              showOutliers: boxPlotShowOutliers,
              usedApproximatePercentiles: boxPlotData.query_execution.used_approximate_percentiles,
              compact,
            })}
          />
        </div>)}
      </div>;
    }
    const validSeries = boxPlotData.series.filter(entry => entry.buckets.length > 0);
    if (!validSeries.length) return <p className="text-muted mb-0">Sem dados no período.</p>;
    const compact = validSeries.length > 1;
    return <div className={compact ? "rb3-tag-views" : undefined}>
      {validSeries.map(entry => {
        const unit = entry.unit?.trim() || "Sem unidade";
        return <div key={entry.tag_id} className="rb3-tag-views__item">
          {compact && <div className="small fw-semibold mb-1">{entry.display_name}</div>}
          <LazyDashboardChart
            height={compact ? Math.max(120, height - 25) : height}
            option={buildDashboardBoxPlotOption({
              unit,
              items: entry.buckets.map(bucket => ({
                label: bucket.label,
                subtitle: entry.tag_name,
                bucket,
              })),
              showOutliers: boxPlotShowOutliers,
              usedApproximatePercentiles: boxPlotData.query_execution.used_approximate_percentiles,
              compact,
            })}
          />
        </div>;
      })}
    </div>;
  }
  if (!data) return <p className="text-muted mb-0" role="status">Carregando dados...</p>;
  const ids = [tagId, ...(kind === "scatter" ? [] : extraTagIds ?? [])];
  const series = ids.map(id => data.series.find(entry => entry.tag_id === id));
  const lines = (kind === "automatic" || kind === "line")
    ? series.filter((entry): entry is TimeSeriesSeries =>
      Boolean(entry?.points.some(point => isUsable(point) && isNumeric(point.value))))
    : [];
  const combined = lines.length > 1 ? buildCombinedLineOption(lines) : null;
  const plottedIds = new Set(combined ? lines.map(entry => entry.tag_id) : []);
  const showSeparate = ids.filter(id => !plottedIds.has(id)).length;
  const compact = showSeparate > 1;
  return <div className={compact ? "rb3-tag-views" : undefined}>
    {combined && <div className="rb3-tag-views__combined"><LazyDashboardChart height={height} option={combined} /></div>}
    {series.map((entry, index) => {
      const id = ids[index];
      if (plottedIds.has(id)) return null;
      return <div key={id} className="rb3-tag-views__item">
        {ids.length > 1 && <div className="small fw-semibold mb-1">{entry?.display_name ?? `Tag #${id}`}</div>}
        <TagSeriesView kind={kind} series={entry} height={compact ? Math.max(100, height - 25) : height} compact={compact}
          secondary={data.series.find(item => item.tag_id === secondaryTagId)}
          error={data.errors.find(item => item.tag_id === id)?.message} />
      </div>;
    })}
  </div>;
}

export function buildCombinedLineOption(lines: TimeSeriesSeries[]): EChartsOption {
  const units = [...new Set(lines.map(line => line.unit?.trim() ?? ""))];
  const axisSpacing = 56;
  return {
    tooltip: { trigger: "axis", renderMode: "richText" },
    legend: { top: 0, type: "scroll" },
    grid: { left: 12 + Math.floor((units.length - 1) / 2) * axisSpacing,
      right: 12 + Math.floor(units.length / 2) * axisSpacing, top: 47, bottom: 26, containLabel: true },
    xAxis: { type: "time", axisLabel: { formatter: (value: number) => dateLabel.format(value) } },
    yAxis: units.map((unit, index) => ({
      type: "value", name: unit, nameGap: 8, scale: true,
      position: index % 2 === 0 ? "left" : "right",
      offset: Math.floor(index / 2) * axisSpacing,
      splitLine: { show: index === 0 },
    })),
    series: lines.map(line => ({
      type: "line",
      name: lines.some(other => other !== line && other.display_name === line.display_name) ? line.tag_name : line.display_name,
      yAxisIndex: units.indexOf(line.unit?.trim() ?? ""),
      showSymbol: false,
      step: line.step ? "end" : false,
      data: orderedPoints(line).map(point => [Date.parse(point.timestamp),
        isUsable(point) && isNumeric(point.value) ? point.value : null]),
    })),
  };
}

function orderedPoints(series?: TimeSeriesSeries) {
  return [...(series?.points ?? [])].sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
}

function isUsable(point: TimeSeriesPoint) {
  return point.good && !point.questionable && point.value !== null && point.value !== -999
    && !point.is_render_sentinel && !point.is_boundary_seed;
}

function TagSeriesView({ kind, series, secondary, error, height, compact }: {
  kind: DashboardVisualizationType; series?: TimeSeriesSeries; secondary?: TimeSeriesSeries; error?: string; height: number; compact: boolean;
}) {
  const points = orderedPoints(series);
  const usable = points.filter(isUsable);
  if (!usable.length) return <p className="text-muted mb-0">{error ?? "Sem dados no período."}</p>;
  const numeric = usable.map(point => point.value).filter(isNumeric);
  const unit = series?.unit ?? "";
  const actual = kind === "automatic" ? (numeric.length ? "line" : "states") : kind;
  if (actual === "singleValue") {
    const last = usable[usable.length - 1];
    return <div className="rb3-kpi"><strong>{isNumeric(last.value) ? formatted.format(last.value) : String(last.value)} {unit}</strong>
      <span>{dateLabel.format(new Date(last.timestamp))}</span></div>;
  }
  const option: EChartsOption = {
    tooltip: { trigger: "axis", renderMode: "richText" },
    grid: { left: compact ? 4 : 24, top: 22, right: compact ? 5 : 16, bottom: compact ? 8 : 24, containLabel: true },
    animation: false,
  };
  if (actual === "histogram") {
    const { bins } = buildHistogram(numeric);
    option.xAxis = { type: "category", data: bins.map(bin => formatted.format(bin.lower)) };
    option.yAxis = { type: "value", name: "Frequência" };
    option.series = [{ type: "bar", data: bins.map(bin => bin.frequency) }];
  } else if (actual === "boxplot") {
    const stats = buildBoxPlot(numeric);
    if (!stats) return <p className="text-muted">Sem valores numéricos.</p>;
    option.xAxis = { type: "category", data: [series?.display_name ?? "Variável"] };
    option.yAxis = { type: "value", name: unit, scale: true };
    option.series = [{ type: "boxplot", data: [[stats.lowerWhisker, stats.q1, stats.median, stats.q3, stats.upperWhisker]] },
      { type: "scatter", data: stats.outliers.map(value => [0, value]) }];
  } else if (actual === "scatter") {
    const pairs = series && secondary ? alignSeriesByTimestamp(series, secondary, true)
      .filter(pair => isNumeric(pair.x.value) && isNumeric(pair.y.value)) : [];
    if (!pairs.length) return <p className="text-muted">Sem pares numéricos no mesmo instante.</p>;
    option.xAxis = { type: "value", name: series?.display_name, scale: true };
    option.yAxis = { type: "value", name: secondary?.display_name, scale: true };
    option.series = [{ type: "scatter", data: pairs.map(pair => [pair.x.value, pair.y.value]) }];
  } else if (actual === "bars") {
    if (!numeric.length) return <p className="text-muted">Sem valores numéricos.</p>;
    option.xAxis = { type: "category", data: [series?.display_name ?? "Variável"] };
    // ECharts draws the axis name vertically beside the scale. In compact
    // dashboard cards that collides with the variable heading, so show the
    // unit as ordinary text above the plot instead.
    option.yAxis = { type: "value", scale: true };
    option.series = [{ type: "bar", data: [numeric[numeric.length - 1]] }];
    const chart = <LazyDashboardChart option={option} height={height} />;
    return <div className="rb3-bar-view">
      {unit.trim() && unit.trim() !== "—" && <span className="rb3-bar-view__unit">Unidade: {unit.trim()}</span>}
      {chart}
    </div>;
  } else {
    const states = actual === "states" ? [...new Set(usable.map(point => String(point.value)))] : null;
    if (!states && !numeric.length) return <p className="text-muted">Sem valores numéricos. Use a visualização Estados.</p>;
    const validPoints = new Set(usable);
    option.xAxis = { type: "time", axisLabel: { formatter: (value: number) => dateLabel.format(value) } };
    option.yAxis = states ? { type: "category", data: states } : { type: "value", name: unit, scale: true };
    option.series = [{ type: "line", showSymbol: false, step: states || series?.step ? "end" : false,
      data: points.map(point => [Date.parse(point.timestamp),
        validPoints.has(point) ? (states ? String(point.value) : isNumeric(point.value) ? point.value : null) : null]) }];
  }
  return <LazyDashboardChart option={option} height={height} />;
}
