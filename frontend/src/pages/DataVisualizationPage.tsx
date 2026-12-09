import { startTransition, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Alert, Badge, Button, Card, Col, Form, Row, Spinner } from "react-bootstrap";
import { useNavigate } from "react-router-dom";
import { useAuth } from "../auth/AuthContext";

import { equipmentsApi, piApi, piTagsApi, productionUnitsApi, sectionsApi, sipApi, timeSeriesApi, variableTypesApi } from "../api";
import type { ProductionUnitAnalysisResponse } from "../api";
import { ApiError } from "../api/http";
import type {
  DataFilterConfiguration,
  Equipment,
  AnalysisModel,
  AnalysisMetric,
  TimeAnalysisRule,
  PiHealth,
  PiTag,
  Section,
  SectionAnalysisTag,
  ConflictedVariable,
  TimePeriod,
  TimeSeries,
  TimeSeriesMode,
  ComparisonType,
  SeriesAssignment,
  SeriesAxis,
  MetricConfiguration,
  DynamicAnalysisFilter,
  VariableType,
  VisualizationType,
  VisualRulesState,
  VisualConfigurationDocument,
  PiTagNormLimitsResponse,
  ScaleMode,
  AxisRangeConfig,
  BoxPlotFilterRule,
  BoxPlotGroupBy,
  BoxPlotQualityFilter,
  BoxPlotResponse,
  BoxPlotSeries,
  MetricLimits,
} from "../types";
import { DataFiltersPanel } from "../components/DataFiltersPanel";
import { DEFAULT_ANALYSIS_MODEL } from "../constants/analysisModels";
import { SeriesAssignmentsPanel, type SeriesConfigurationTag } from "../components/SeriesAssignmentsPanel";
import { QuerySummary } from "../components/QuerySummary";
import { ComparisonPanel } from "../components/ComparisonPanel";
import { TimeSeriesChart, type ZoomQueryOutcome } from "../components/TimeSeriesChart";
import { HistogramChart } from "../components/HistogramChart";
import { BoxPlotChart, type ServerBoxPlotItem } from "../components/BoxPlotChart";
import { ScatterPlotChart } from "../components/ScatterPlotChart";
import { LatestValuesBarChart } from "../components/LatestValuesBarChart";
import { SingleValueCards } from "../components/SingleValueCards";
import { VisualRulesPanel, type VisualSeriesOption } from "../components/VisualRulesPanel";
import { VisualConfigurationsPanel } from "../components/VisualConfigurationsPanel";
import { PageHeader } from "../components/PageHeader";
import { AdvancedFiltersPanel, isFixedAnalysisTag, stripRetiredNamedFilterRules } from "../components/AdvancedFiltersPanel";
import { CyclicFiltersModal, type CyclicLimitVariableOption } from "../components/CyclicFiltersModal";
import { applyLineAssignments, buildChartDataGroups, isBoxPlotVisualization, resolveVisualization } from "../utils/chartData";
import { downloadWideTimeSeriesCsv, buildCsvFilename, buildTimeSeriesCsv, buildWideTimeSeriesCsv, downloadBlob } from "../utils/csv";
import { downloadTimeSeriesXlsx } from "../utils/xlsx";
import { applyDataFilters, validateFilterConfiguration } from "../utils/dataFilters";
import { resolveRequiredAnalysisTagIds } from "../utils/requiredAnalysisTags";
import { groupSeriesByUnit } from "../utils/statistics";
import { alignSeriesByTimestamp, groupLatestValuesByUnit } from "../utils/comparison";
import { assignmentIdentity } from "../utils/seriesAssignments";
import { buildTagOption, type TagOption } from "../components/TagMultiSelect";
import {
  APPLICATION_TIMEZONE,
  formatDateTimeLocal,
  normalizeDateTimeInput,
  formatResolvedTimePeriod,
  resolveTimePeriod,
  type ResolvedTimePeriod,
} from "../utils/timePeriod";
import {
  initializeScatterAssignments,
  moveAssignment,
  reconcileAssignments,
  resolveSeriesOrder,
  setLineAxis,
  setScatterAxis,
  validateAssignments,
  type AssignmentTag,
} from "../utils/seriesAssignments";
import { createMetricConfiguration } from "../utils/analysisMetrics";
import { buildVisualConfigurationDocument, normalizeVisualConfigurationDocument, type PersistablePageState } from "../utils/visualConfiguration";
import { applyTimeAnalysisRule } from "../utils/timeAnalysisRule";
import { assignProductionUnitAxes, buildProductionUnitTimeSeries, isLegacyProductionUnitRule, isProductionUnitRule, productionUnitRuleLabel } from "../utils/productionUnitChart";
import { resolveProductionUnitScope } from "../utils/productionUnitScope";
import { normLimitErrorMessage, buildNormLimitSeries, type NormLimitSeries } from "../utils/normLimitSeries";
import { effectiveNormLimitEnd } from "../utils/effectiveNormLimitEnd";
import { buildUmChartSeries, type UmChartSeries } from "../utils/umChartSeries";
import { EMPTY_VISUAL_CONFIGURATION, defaultNormLimitConfig } from "../utils/visualRules";
import type { ChartSeries } from "../utils/chartData";

const TIME_CHART_SYNC_GROUP = "piad-data-visualization-time";

function _generateQueryId(): string {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return crypto.randomUUID();
    }
  } catch {
    // crypto.randomUUID may throw in non-secure contexts (HTTP)
  }
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === "x" ? r : (r & 0x3) | 0x8).toString(16);
  });
}

const NORM_LIMIT_CACHE_LIMIT = 50;

interface FiltersState {
  analysisModel: AnalysisModel;
  equipmentId: number | null;
  sectionId: number | null;
  variableTypeId: number | null;
  timePeriod: TimePeriod;
  timezone: "America/Sao_Paulo";
  mode: TimeSeriesMode;
  interval: string;
  resolutionMode: string;
  ignoreBadQuality: true;
  visualization: VisualizationType;
  timeAnalysisRule: TimeAnalysisRule;
  filtersEnabled: boolean;
  filterConfiguration: DataFilterConfiguration;
}

const INITIAL_FILTER_CONFIG: DataFilterConfiguration = {
  quality: { excludeBad: true, excludeQuestionable: false, excludeSubstituted: false },
  rules: [],
};

const INITIAL_FILTERS: FiltersState = {
  analysisModel: DEFAULT_ANALYSIS_MODEL,
  equipmentId: null,
  sectionId: null,
  variableTypeId: null,
  timePeriod: { kind: "preset", preset: "PT1H" },
  timezone: APPLICATION_TIMEZONE,
  mode: "recorded",
  interval: "10s",
  resolutionMode: "automatic",
  ignoreBadQuality: true,
  visualization: "automatic",
  timeAnalysisRule: "DEFAULT",
  filtersEnabled: true,
  filterConfiguration: INITIAL_FILTER_CONFIG,
};

const INITIAL_BOX_PLOT_GROUP_BY: BoxPlotGroupBy = "none";
const INITIAL_BOX_PLOT_SHOW_OUTLIERS = true;

function intervalToSeconds(value: string): number {
  const match = /^(\d+)([smhd])$/.exec(value);
  if (!match) return Number.POSITIVE_INFINITY;
  const amount = Number(match[1]);
  return amount * ({ s: 1, m: 60, h: 3600, d: 86400 } as const)[match[2] as "s" | "m" | "h" | "d"];
}

interface QueryState {
  timeSeries: TimeSeries | null;
  boxPlotOnly?: boolean;
  unitAnalysis?: ProductionUnitAnalysisResponse;
  unitTimeSeriesPoints?: TimeSeries | null;
  unitFiltersActive?: boolean;
  loading: boolean;
  errorMessage: string | null;
  partial: boolean;
  errorPerSeries: Array<{ tag_id: number; code: string; message: string }>;
  startedAt: number | null;
  finishedAt: number | null;
  resolvedPeriod: ResolvedTimePeriod | null;
  errorDetails: HistoricalErrorDetails | null;
  zoomContextKey?: string;
}

interface ZoomDatasetSnapshot {
  timeSeries: TimeSeries;
  unitAnalysis?: ProductionUnitAnalysisResponse;
  unitTimeSeriesPoints?: TimeSeries | null;
}

interface HistoricalErrorDetails {
  affected_tags?: Array<{ tag_id: number; intervals?: Array<{ start: string; end: string }> }>;
  mode?: string;
  resolution?: string;
  requested_period?: { start: string; end: string };
  data_available_until?: string;
  requested_end?: string;
  effective_end?: string;
  freshness_lag_seconds?: number;
  reload_available?: boolean;
}

const INITIAL_QUERY: QueryState = {
  timeSeries: null,
  loading: false,
  errorMessage: null,
  partial: false,
  errorPerSeries: [],
  startedAt: null,
  finishedAt: null,
  resolvedPeriod: null,
  errorDetails: null,
};

interface ZoomQueryState {
  loading: boolean;
  errorMessage: string | null;
  errorDetails: HistoricalErrorDetails | null;
}

const INITIAL_ZOOM_QUERY: ZoomQueryState = {
  loading: false,
  errorMessage: null,
  errorDetails: null,
};

function zoomCacheKey(start: Date, end: Date): string {
  return `${start.getTime()}:${end.getTime()}`;
}

const MAX_ZOOM_HISTORY = 50;

function cacheZoomSnapshot(
  cache: Map<string, ZoomDatasetSnapshot>,
  key: string,
  state: QueryState,
  baseKey: string | null,
): void {
  if (!state.timeSeries) return;
  cache.delete(key);
  cache.set(key, {
    timeSeries: state.timeSeries,
    ...(state.unitAnalysis ? { unitAnalysis: state.unitAnalysis } : {}),
  });
  const zoomKeys = [...cache.keys()].filter((entryKey) => entryKey !== baseKey);
  while (zoomKeys.length > MAX_ZOOM_HISTORY) {
    const oldest = zoomKeys.shift();
    if (oldest !== undefined) cache.delete(oldest);
  }
}

function hasSufficientZoomDetail(
  result: TimeSeries,
  visibleStart: Date,
  visibleEnd: Date,
  targetPointsPerTag: number,
): boolean {
  const loadedStart = Date.parse(result.start_time);
  const loadedEnd = Date.parse(result.end_time);
  if (
    !Number.isFinite(loadedStart) || !Number.isFinite(loadedEnd) ||
    visibleStart.getTime() < loadedStart || visibleEnd.getTime() > loadedEnd
  ) {
    return false;
  }
  const effectiveInterval = result.query_execution?.effective_interval?.toLowerCase();
  if (effectiveInterval === "recorded") return true;
  const currentBucketSeconds = effectiveInterval ? intervalToSeconds(effectiveInterval) : Number.POSITIVE_INFINITY;
  const visibleSeconds = Math.max(1, (visibleEnd.getTime() - visibleStart.getTime()) / 1000);
  const idealBucketSeconds = Math.max(1, Math.ceil(visibleSeconds / Math.max(1, targetPointsPerTag)));
  return currentBucketSeconds <= idealBucketSeconds;
}



interface ComparisonState {
  type: ComparisonType | "disabled";
  contextBEquipmentId: number | null;
  contextBCategoryId: number | null;
  contextBTagIds: number[];
  contextBStart: string;
  contextBEnd: string;
}

const INITIAL_COMPARISON: ComparisonState = {
  type: "disabled",
  contextBEquipmentId: null,
  contextBCategoryId: null,
  contextBTagIds: [],
  contextBStart: "",
  contextBEnd: "",
};

const INITIAL_VISUAL_RULES: VisualRulesState = {
  enabled: false,
  selectedSeriesInstanceId: null,
  bySeries: {},
  scaleMode: "common",
  yAxisRange: { auto: true, min: null, max: null },
  secondaryYAxisRange: { auto: true, min: null, max: null },
};

function readCepChartLink() {
  const params = new URLSearchParams(window.location.search);
  const equipmentId = Number(params.get("equipment"));
  const sectionId = Number(params.get("section"));
  const tagId = Number(params.get("tag"));
  const start = Date.parse(params.get("start") ?? "");
  const end = Date.parse(params.get("end") ?? "");
  if (![equipmentId, tagId].every(id => Number.isSafeInteger(id) && id > 0)
    || !Number.isFinite(start) || !Number.isFinite(end) || start >= end) return null;
  return { equipmentId, sectionId: sectionId > 0 ? sectionId : null, tagId, start, end };
}

export function DataVisualizationPage() {
  const chartContainerRef = useRef<HTMLDivElement | null>(null);
  const [chartWidth, setChartWidth] = useState<number>(1120);

  useEffect(() => {
    const el = chartContainerRef.current;
    if (!el) return;
    const updateWidth = () => {
      const width = el.getBoundingClientRect().width;
      if (width > 0) setChartWidth(Math.round(width));
    };
    updateWidth();
    if (typeof ResizeObserver !== "undefined") {
      const observer = new ResizeObserver((entries) => {
        for (const entry of entries) {
          if (entry.contentRect.width > 0) {
            setChartWidth(Math.round(entry.contentRect.width));
          }
        }
      });
      observer.observe(el);
      return () => observer.disconnect();
    }
    window.addEventListener("resize", updateWidth);
    return () => window.removeEventListener("resize", updateWidth);
  }, []);

  const dynamicPointsPerTag = useMemo(() => {
    const cardWidth = chartWidth || 1120;
    // Largura real da área plotável temporal: desconta margens de eixos Y e padding do card (~120px)
    const plotWidth = Math.max(100, cardWidth - 120);
    // Política equivalente ao PI Vision (1.5 intervalos por pixel de largura útil, min 100, max 2000)
    return Math.max(100, Math.min(2000, Math.round(plotWidth * 1.5)));
  }, [chartWidth]);

  const navigate = useNavigate();
  const { user } = useAuth();
  const [cepChartLink] = useState(readCepChartLink);
  const pendingCepQuery = useRef(Boolean(cepChartLink));
  const [filters, setFilters] = useState<FiltersState>(() => cepChartLink ? {
    ...INITIAL_FILTERS,
    equipmentId: cepChartLink.equipmentId,
    sectionId: cepChartLink.sectionId,
    analysisModel: "cyclic",
    visualization: "line",
    timePeriod: {
      kind: "absolute",
      timezone: APPLICATION_TIMEZONE,
      start: normalizeDateTimeInput(formatDateTimeLocal(new Date(cepChartLink.start))),
      end: normalizeDateTimeInput(formatDateTimeLocal(new Date(cepChartLink.end))),
    },
  } : INITIAL_FILTERS);
  const usesBoxPlot = isBoxPlotVisualization(filters.visualization);
  const simplifiedBoxPlot = filters.visualization === "boxplotSimplified";
  const boxPlotTitle = simplifiedBoxPlot ? "Boxplot simplificado" : "Boxplot";
  const [selectedTagIds, setSelectedTagIds] = useState<number[]>(cepChartLink ? [cepChartLink.tagId] : []);
  const [seriesAssignments, setSeriesAssignments] = useState<SeriesAssignment[]>([]);
  const [metricConfiguration, setMetricConfiguration] = useState<MetricConfiguration>({ kind: "none" });
  const [boxPlotGroupBy, setBoxPlotGroupBy] = useState<BoxPlotGroupBy>(INITIAL_BOX_PLOT_GROUP_BY);
  const [boxPlotShowOutliers, setBoxPlotShowOutliers] = useState(INITIAL_BOX_PLOT_SHOW_OUTLIERS);
  const [boxPlotData, setBoxPlotData] = useState<BoxPlotResponse | null>(null);
  const [boxPlotLoading, setBoxPlotLoading] = useState<boolean>(false);
  const [boxPlotError, setBoxPlotError] = useState<string | null>(null);
  const boxPlotAbortRef = useRef<AbortController | null>(null);
  const boxPlotSeqRef = useRef(0);
  const [query, setQuery] = useState<QueryState>(INITIAL_QUERY);
  const [zoomQuery, setZoomQuery] = useState<ZoomQueryState>(INITIAL_ZOOM_QUERY);
  const [zoomedRange, setZoomedRange] = useState<{ start: Date; end: Date } | null>(null);
  const [dynamicFilters, setDynamicFilters] = useState<Record<number, DynamicAnalysisFilter>>({});
  const [filterValidationError, setFilterValidationError] = useState<string | null>(null);
  const [comparison, setComparison] = useState<ComparisonState>(INITIAL_COMPARISON);
  const [visualRules, setVisualRules] = useState<VisualRulesState>(INITIAL_VISUAL_RULES);
  const [sharedMarkers, setSharedMarkers] = useState<number[]>([]);
  const [resolvedLimitSeries, setResolvedLimitSeries] = useState<ChartSeries[]>([]);
  const limitAbortRef = useRef<AbortController | null>(null);
  const [rawNormResponses, setRawNormResponses] = useState<
    Record<string, { tag: PiTag; response: PiTagNormLimitsResponse }>
  >({});
  const [normLimitErrors, setNormLimitErrors] = useState<Record<string, string>>({});
  const [normLimitLoading, setNormLimitLoading] = useState<Record<string, boolean>>({});
  const normLimitAbortRef = useRef<AbortController | null>(null);
  const normLimitCacheRef = useRef<Map<string, PiTagNormLimitsResponse>>(new Map());
  const normLimitInFlightRef = useRef<Map<string, Promise<PiTagNormLimitsResponse>>>(new Map());
  const normLimitRequestControllersRef = useRef<Map<string, AbortController>>(new Map());
  const activeNormContextKeyRef = useRef<string>("");
  const [showCyclicFiltersModal, setShowCyclicFiltersModal] = useState(false);
  const [cyclicLimitsEnabled, setCyclicLimitsEnabled] = useState(Boolean(cepChartLink));
  const [cyclicLimitSelectedSeries, setCyclicLimitSelectedSeries] = useState<Set<string>>(() => new Set(cepChartLink ? [`tag:${cepChartLink.tagId}`] : []));
  const tagSelectRef = useRef<HTMLDivElement>(null);
  const [lastQueriedState, setLastQueriedState] = useState<{
    equipmentId: number | null;
    equipmentTitle: string;
    sectionId: number | null;
    sectionTitle?: string;
    variableTypeId: number | null;
    analysisModel: AnalysisModel;
    timePeriod: TimePeriod;
    selectedTagIds: number[];
    timeAnalysisRule: TimeAnalysisRule;
    mode: TimeSeriesMode;
    interval: string;
    resolutionMode: string;
    filtersEnabled: boolean;
    filterConfiguration: DataFilterConfiguration;
    dynamicFilters: Record<number, DynamicAnalysisFilter>;
    comparison: ComparisonState;
  } | null>(null);

  const [equipments, setEquipments] = useState<Equipment[]>([]);
  const [sections, setSections] = useState<Section[]>([]);
  const [variableTypes, setVariableTypes] = useState<VariableType[]>([]);
  const [tags, setTags] = useState<PiTag[]>([]);
  const [lookupError, setLookupError] = useState<string | null>(null);
  const [lookupsLoaded, setLookupsLoaded] = useState(false);

  const [piHealth, setPiHealth] = useState<PiHealth | null>(null);
  const [csvCompleteLoading, setCsvCompleteLoading] = useState(false);
  const [xlsxCompleteLoading, setXlsxCompleteLoading] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState(false);

  const abortRef = useRef<AbortController | null>(null);
  const zoomAbortRef = useRef<AbortController | null>(null);
  const requestSeqRef = useRef(0);
  const zoomRequestSeqRef = useRef(0);
  const initialQueryRef = useRef<QueryState | null>(null);
  const activeQueryRef = useRef<QueryState>(INITIAL_QUERY);
  const zoomCacheRef = useRef<Map<string, ZoomDatasetSnapshot>>(new Map());
  const zoomRejectedRef = useRef<Set<string>>(new Set());
  const zoomInFlightRef = useRef<{ key: string; promise: Promise<ZoomQueryOutcome> } | null>(null);
  const queryIdRef = useRef<string | null>(null);
  const cancelledQueryIdsRef = useRef<Set<string>>(new Set());
  const scatterInitializedRef = useRef(false);
  activeQueryRef.current = query;

  const loadLookups = useCallback(async (signal: AbortSignal) => {
    try {
      const firstPage = { page: 1, page_size: 200 };
      const [eq, sec, vt, firstTags, sipSources] = await Promise.all([
        equipmentsApi.list(firstPage, signal),
        sectionsApi.list(firstPage, signal),
        variableTypesApi.list(firstPage, signal),
        piTagsApi.list(firstPage, signal),
        sipApi.list(signal),
      ]);
      if (signal.aborted) return;

      const tagList = [...(firstTags.items ?? [])];
      for (let page = 2; page <= firstTags.pages; page += 4) {
        const count = Math.min(4, firstTags.pages - page + 1);
        const pages = await Promise.all(Array.from({ length: count }, (_, offset) =>
          piTagsApi.list({ page: page + offset, page_size: firstPage.page_size }, signal),
        ));
        if (signal.aborted) return;
        for (const result of pages) tagList.push(...(result.items ?? []));
      }

      setEquipments(eq.items ?? []);
      setSections(sec.items ?? []);
      setVariableTypes(vt.items ?? []);
      const sipTags: PiTag[] = sipSources.filter((source) => source.active).map((source) => ({
        id: -source.id,
        equipment_id: source.equipment_id,
        section_id: source.section_id,
        variable_type_id: source.variable_type_id,
        pi_server: "SIP",
        pi_tag_name: `SIP SQL: ${source.name}`,
        pi_web_id: null,
        display_name: source.name,
        description: "Consulta Oracle SIP somente leitura",
        engineering_unit: vt.items.find((item) => item.id === source.variable_type_id)?.default_unit ?? null,
        data_type: vt.items.find((item) => item.id === source.variable_type_id)?.filter_data_type === "REAL" ? "NUMERIC" : "NON_NUMERIC",
        active: source.active,
        validation_status: "VALID",
        validation_message: null,
        validated_at: null,
        created_at: source.created_at,
        updated_at: source.updated_at,
      }));
      setTags([...tagList.filter((tag) => tag.active), ...sipTags]);
      setLookupsLoaded(true);
    } catch (err) {
      if (!signal?.aborted) {
        setLookupError(err instanceof Error ? err.message : "Falha ao carregar catalogos.");
      }
    }
  }, []);

  const loadPiHealth = useCallback(async () => {
    try {
      const data = await piApi.health();
      setPiHealth(data);
    } catch (err) {
      setPiHealth({
        status: "unavailable",
        base_url: null,
        data_server: null,
        response_time_ms: null,
        message: err instanceof Error ? err.message : "Falha ao consultar o estado da ingestão",
        error_code: "INGESTION_HEALTH_FAILED",
      });
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void loadLookups(controller.signal);
    void loadPiHealth();
    return () => controller.abort();
  }, [loadLookups, loadPiHealth]);

  const equipmentMap = useMemo(() => new Map(equipments.map((e) => [e.id, e])), [equipments]);

  const sectionMap = useMemo(() => new Map(sections.map((s) => [s.id, s])), [sections]);
  const variableTypeMap = useMemo(() => new Map(variableTypes.map((v) => [v.id, v])), [variableTypes]);
  const productionUnitScope = useMemo(
    () => filters.equipmentId === null
      ? { tagId: null, error: "Selecione uma máquina." }
      : resolveProductionUnitScope(filters.equipmentId, filters.sectionId, sections, tags, variableTypes),
    [filters.equipmentId, filters.sectionId, sections, tags, variableTypes],
  );

  // As tags vinculadas à seção/equipamento são séries auxiliares: entram na
  // consulta para que os filtros de largura e espessura possam mascarar
  // as demais séries. A UM é exibida no gráfico (não é ocultada).
  const analysisTagIds = useMemo(() => {
    const candidateSections = sections.filter((section) => {
      if (filters.sectionId) return section.id === filters.sectionId;
      return filters.equipmentId !== null && section.equipment_id === filters.equipmentId;
    });
    const resolveUniqueTagId = (tagIds: Array<number | null>) => {
      const uniqueTagIds = Array.from(new Set(
        tagIds.filter((tagId): tagId is number => tagId !== null && tags.some((tag) => tag.id === tagId)),
      ));
      return uniqueTagIds.length === 1 ? uniqueTagIds[0] : null;
    };

    return {
      width: resolveUniqueTagId(candidateSections.map((section) => section.width_tag_id)),
      um: resolveUniqueTagId(candidateSections.map((section) => section.um_tag_id)),
      thickness: resolveUniqueTagId(candidateSections.map((section) => section.thickness_tag_id)),
      steelType: resolveUniqueTagId(candidateSections.map((section) => section.steel_type_tag_id ?? null)),
    };
  }, [filters.equipmentId, filters.sectionId, sections, tags]);

  const piTagById = useMemo(() => new Map(tags.map((tag) => [tag.id, tag])), [tags]);

  const { extraAnalysisTags, conflictedVariables } = useMemo(() => {
    // Helper to exclude fixed tags by code, name, or if matching section's fixed tag IDs
    const isExtra = (t: SectionAnalysisTag, sec?: Section): boolean => {
      if (isFixedAnalysisTag(t)) return false;
      if (sec) {
        if (
          t.pi_tag_id &&
          (t.pi_tag_id === sec.width_tag_id ||
            t.pi_tag_id === sec.um_tag_id ||
            t.pi_tag_id === sec.thickness_tag_id ||
            t.pi_tag_id === sec.steel_type_tag_id)
        ) {
          return false;
        }
      }
      return true;
    };

    // 1. Specific section selected:
    if (filters.sectionId) {
      const section = sectionMap.get(filters.sectionId);
      if (!section) return { extraAnalysisTags: [], conflictedVariables: [] };
      const rawTags = section.analysis_tags ?? [];
      const extraTags: SectionAnalysisTag[] = rawTags
        .filter((t) => isExtra(t, section))
        .map((t) => ({
          ...t,
          section_tag_map: t.pi_tag_id ? { [filters.sectionId!]: t.pi_tag_id } : {},
          pi_tag_ids: t.pi_tag_id ? [t.pi_tag_id] : [],
        }));
      return { extraAnalysisTags: extraTags, conflictedVariables: [] };
    }

    // 2. "Todas as seções" with equipment selected:
    if (filters.equipmentId) {
      const equipSections = sections.filter((s) => s.equipment_id === filters.equipmentId);
      interface TagEntry {
        tag: SectionAnalysisTag;
        sectionId: number;
        sectionName: string;
      }
      const byVar = new Map<number, TagEntry[]>();

      for (const sec of equipSections) {
        for (const t of sec.analysis_tags ?? []) {
          if (!isExtra(t, sec)) continue;
          const varId = t.variable_type_id;
          if (!byVar.has(varId)) {
            byVar.set(varId, []);
          }
          byVar.get(varId)!.push({ tag: t, sectionId: sec.id, sectionName: sec.name });
        }
      }

      const consolidated: SectionAnalysisTag[] = [];
      const conflicts: ConflictedVariable[] = [];

      for (const [varId, entries] of byVar.entries()) {
        const types = new Set(entries.map((e) => e.tag.filter_type).filter(Boolean));
        if (types.size > 1) {
          // Filter type conflict across sections
          const first = entries[0].tag;
          conflicts.push({
            variableTypeId: varId,
            variableTypeCode: first.variable_type_code,
            variableTypeName: first.variable_type_name || `Variável #${varId}`,
            details: entries.map((e) => ({
              sectionId: e.sectionId,
              sectionName: e.sectionName,
              filterType: e.tag.filter_type,
            })),
          });
          continue;
        }

        const first = entries[0].tag;
        const section_tag_map: Record<number, number> = {};
        const piTagIdsSet = new Set<number>();

        for (const e of entries) {
          if (e.sectionId && e.tag.pi_tag_id) {
            section_tag_map[e.sectionId] = e.tag.pi_tag_id;
            piTagIdsSet.add(e.tag.pi_tag_id);
          }
        }

        consolidated.push({
          ...first,
          section_tag_map,
          pi_tag_ids: Array.from(piTagIdsSet),
        });
      }

      return { extraAnalysisTags: consolidated, conflictedVariables: conflicts };
    }

    // 3. No equipment selected
    return { extraAnalysisTags: [], conflictedVariables: [] };
  }, [filters.equipmentId, filters.sectionId, sectionMap, sections]);

  // IDs das tags internas que devem permanecer ocultas no gráfico
  // (largura, espessura, tipo de aço e tags dinâmicas). A UM é exibida em eixo próprio.
  const analysisContextTagIds = useMemo(
    () => {
      const ids = new Set<number>();
      if (analysisTagIds.width !== null) ids.add(analysisTagIds.width);
      if (analysisTagIds.thickness !== null) ids.add(analysisTagIds.thickness);
      if (analysisTagIds.steelType !== null) ids.add(analysisTagIds.steelType);
      for (const t of extraAnalysisTags) {
        if (t.pi_tag_ids && t.pi_tag_ids.length > 0) {
          for (const id of t.pi_tag_ids) {
            ids.add(id);
          }
        } else if (t.pi_tag_id) {
          ids.add(t.pi_tag_id);
        }
      }
      return ids;
    },
    [analysisTagIds, extraAnalysisTags],
  );
  // Keep a historical line stable while the user edits the next query.
  const keepsPlottedTags = filters.analysisModel === "cyclic"
    && (filters.visualization === "line" || filters.visualization === "automatic");
  const chartTagIds = keepsPlottedTags && query.timeSeries && lastQueriedState
    ? lastQueriedState.selectedTagIds
    : selectedTagIds;
  const analysisHiddenTagIds = useMemo(
    () => new Set(
      Array.from(analysisContextTagIds).filter((tagId) => !chartTagIds.includes(tagId)),
    ),
    [analysisContextTagIds, chartTagIds],
  );
  const requiredAnalysisTagIds = useMemo(() => {
    return resolveRequiredAnalysisTagIds({
      analysisTagIds,
      extraAnalysisTags,
      filtersEnabled: filters.filtersEnabled,
      filterRules: filters.filterConfiguration.rules,
      dynamicFilters,
      sectionId: filters.sectionId,
      seriesAssignments,
      analysisContextTagIds,
    });
  }, [
    analysisTagIds,
    extraAnalysisTags,
    filters.filtersEnabled,
    filters.filterConfiguration.rules,
    dynamicFilters,
    filters.sectionId,
    seriesAssignments,
    analysisContextTagIds,
  ]);

  const queryTagIds = useMemo(
    () => {
      // Tags selecionadas pelo usuário + tags fixas auxiliares e tags de análise realmente necessárias
      // A UM NÃO entra automaticamente: só entra se o usuário selecioná-la explicitamente em selectedTagIds.
      const set = new Set<number>(selectedTagIds);
      for (const id of requiredAnalysisTagIds) {
        set.add(id);
      }
      return Array.from(set);
    },
    [selectedTagIds, requiredAnalysisTagIds],
  );

  const tagOptions: TagOption[] = useMemo(() => {
    return tags
      .filter((tag) => tag.active)
      .map((tag) => buildTagOption(
        tag,
        equipmentMap.get(tag.equipment_id),
        tag.section_id === null ? undefined : sectionMap.get(tag.section_id),
        variableTypeMap.get(tag.variable_type_id),
      ));
  }, [tags, equipmentMap, sectionMap, variableTypeMap]);

  const filterTagOptions = useCallback((selection: Pick<FiltersState, "equipmentId" | "sectionId" | "variableTypeId">) => {
    return tagOptions.filter((option) => {
      if (selection.equipmentId) {
        const equipment = equipmentMap.get(selection.equipmentId);
        if (!equipment || option.equipmentCode !== equipment.code) return false;
      }
      if (selection.sectionId) {
        const section = sectionMap.get(selection.sectionId);
        if (!section || (option.sectionId !== null && option.sectionId !== selection.sectionId)) return false;
      }
      if (selection.variableTypeId) {
        const variableType = variableTypeMap.get(selection.variableTypeId);
        if (!variableType || option.variableTypeCode !== variableType.code) return false;
      }
      return true;
    });
  }, [tagOptions, equipmentMap, sectionMap, variableTypeMap]);
  const filteredTagOptions = useMemo(() => filterTagOptions(filters), [filterTagOptions, filters]);

  const activeDynamicFilters = useMemo<DynamicAnalysisFilter[]>(() => {
    if (!filters.filtersEnabled || !filters.sectionId) return [];
    return Object.values(dynamicFilters).filter((f) => {
      if (f.min !== null && f.min !== undefined) return true;
      if (f.max !== null && f.max !== undefined) return true;
      if (f.expression && f.expression.trim() && f.expression.trim() !== "ALL") return true;
      if (f.value && f.value !== "ALL" && f.value !== "") return true;
      return false;
    });
  }, [filters.filtersEnabled, filters.sectionId, dynamicFilters]);

  // Whenever equipment or section changes, prune selectedTagIds that no longer match.
  useEffect(() => {
    if (!lookupsLoaded) return;
    const allowed = new Set(filteredTagOptions.map((o) => o.id));
    setSelectedTagIds((prev) => {
      const next = prev.filter((id) => allowed.has(id));
      return next.length === prev.length ? prev : next;
    });
  }, [filteredTagOptions, lookupsLoaded]);

  const equipmentOptions = useMemo(
    () => equipments.map((eq) => ({ id: eq.id, code: eq.code, name: eq.name })),
    [equipments],
  );
  const sectionOptions = useMemo(
    () => sections.map((s) => ({ id: s.id, code: s.code, name: s.name, equipmentId: s.equipment_id })),
    [sections],
  );
  const variableTypeOptions = useMemo(
    () => variableTypes.map((v) => ({ id: v.id, code: v.code, name: v.name })),
    [variableTypes],
  );

  const periodPreview = useMemo(() => {
    const now = new Date();
    try {
      const resolved = resolveTimePeriod(filters.timePeriod, now);
      return { resolved, error: null };
    } catch (error) {
      return {
        resolved: null,
        error: error instanceof Error ? error.message : "Período inválido.",
      };
    }
  }, [filters.timePeriod]);

  const resolveAssignmentUnit = useCallback((tagId: number, seriesUnit?: string | null) => {
    const tag = piTagById.get(tagId);
    return seriesUnit?.trim() || tag?.engineering_unit?.trim() ||
      (tag ? variableTypeMap.get(tag.variable_type_id)?.default_unit?.trim() : null) || null;
  }, [piTagById, variableTypeMap]);

  const buildAssignmentTags = useCallback((tagIds: number[]): AssignmentTag[] => tagIds.flatMap((tagId) => {
    const tag = piTagById.get(tagId);
    return tag ? [{ tagId, unit: resolveAssignmentUnit(tagId), numeric: tag.data_type === "NUMERIC" }] : [];
  }), [piTagById, resolveAssignmentUnit]);

  const selectedAssignmentTags = useMemo<AssignmentTag[]>(() => {
    const visibleSeries = query.timeSeries?.series.filter((series) => !analysisHiddenTagIds.has(series.tag_id));
    if (visibleSeries?.some((series) => series.series_instance_id)) {
      return visibleSeries.map((series) => ({
        tagId: series.tag_id,
        seriesInstanceId: series.series_instance_id ?? undefined,
        unit: resolveAssignmentUnit(series.tag_id, series.unit),
        numeric: series.points.some((point) => typeof point.value === "number" && Number.isFinite(point.value)),
      }));
    }
    return buildAssignmentTags(chartTagIds);
  }, [analysisHiddenTagIds, chartTagIds, resolveAssignmentUnit, buildAssignmentTags, query.timeSeries]);

  useEffect(() => {
    if (!lookupsLoaded) return;
    setSeriesAssignments((current) => {
      if (comparison.type !== "disabled" && !query.timeSeries &&
        current.some((assignment) => assignmentIdentity(assignment) !== `tag:${assignment.tagId}`)) {
        return current;
      }
      return reconcileAssignments(current, selectedAssignmentTags);
    });
  }, [selectedAssignmentTags, lookupsLoaded, comparison.type, query.timeSeries]);

  const orderedTimeSeries = useMemo(() => {
    if (!query.timeSeries) return null;
    const source = query.unitAnalysis
      ? buildProductionUnitTimeSeries(
        query.unitAnalysis,
        filters.timeAnalysisRule,
        chartTagIds,
        zoomedRange,
        query.unitTimeSeriesPoints,
        metricConfiguration,
        filters.ignoreBadQuality,
      )
      : query.timeSeries;
    return {
      ...source,
      series: resolveSeriesOrder(source.series, seriesAssignments, (series) => series.tag_id, (series) => series.series_instance_id ?? undefined),
    };
  }, [
    query.timeSeries,
    query.unitAnalysis,
    query.unitTimeSeriesPoints,
    filters.timeAnalysisRule,
    chartTagIds,
    zoomedRange,
    seriesAssignments,
    metricConfiguration,
    filters.ignoreBadQuality,
  ]);

  const filterResult = useMemo(() => {
    if (query.unitAnalysis || !filters.filtersEnabled || !orderedTimeSeries || !query.timeSeries) return null;
    // Filters were already applied by the server (same engine as CSV and Box Plot);
    // re-filtering aggregated buckets on the client would be inconsistent.
    if (orderedTimeSeries.query_execution?.server_filters_applied) return null;
    const visibleSeriesKeys = new Set(
      orderedTimeSeries.series
        .filter((series) => !analysisHiddenTagIds.has(series.tag_id))
        .map((series) => series.series_instance_id ?? `tag:${series.tag_id}`),
    );
    const crossSeriesRuleIds = new Set(
      filters.filterConfiguration.rules
        .filter((rule) => rule.enabled && "tagId" in rule && analysisContextTagIds.has(rule.tagId))
        .map((rule) => rule.id),
    );
    const seriesSectionMap = new Map<string, number>();
    for (const s of orderedTimeSeries.series) {
      const piTag = piTagById.get(s.tag_id);
      if (piTag?.section_id !== null && piTag?.section_id !== undefined) {
        const key = s.series_instance_id ?? `tag:${s.tag_id}`;
        seriesSectionMap.set(key, piTag.section_id);
      }
    }
    return applyDataFilters(orderedTimeSeries, filters.filterConfiguration, {
      summarySeriesKeys: visibleSeriesKeys,
      crossSeriesRuleIds,
      seriesSectionMap,
    });
  }, [analysisContextTagIds, analysisHiddenTagIds, filters.filtersEnabled, orderedTimeSeries, query.timeSeries, query.unitAnalysis, filters.filterConfiguration, piTagById]);

  const filteredTimeSeries: TimeSeries | null = useMemo(() => {
    const source = filterResult?.filteredTimeSeries ?? orderedTimeSeries;
    if (!source) return null;
    return {
      ...source,
      series: source.series.filter((series) => !analysisHiddenTagIds.has(series.tag_id)),
    };
  }, [analysisHiddenTagIds, filterResult, orderedTimeSeries]);

  const chartTimeSeries: TimeSeries | null = useMemo(() => {
    let baseSeries: TimeSeries | null;
    if (!filteredTimeSeries || !filterResult || filterResult.summary.removedPoints === 0) {
      baseSeries = filteredTimeSeries;
    } else {
      const filteredBySeries = new Map(
        filteredTimeSeries.series.map((series) => [
          series.series_instance_id ?? `tag:${series.tag_id}`,
          new Map(series.points.map((point) => [point.timestamp, point])),
        ]),
      );
      baseSeries = {
        ...filteredTimeSeries,
        series: filteredTimeSeries.series.map((series) => {
          const seriesKey = series.series_instance_id ?? `tag:${series.tag_id}`;
          const keptPoints = filteredBySeries.get(seriesKey);
          const originalSeries = orderedTimeSeries?.series.find(
            (candidate) => (candidate.series_instance_id ?? `tag:${candidate.tag_id}`) === seriesKey,
          );
          if (!keptPoints || !originalSeries) return series;
          return {
            ...series,
            points: originalSeries.points.map((point) =>
              keptPoints.has(point.timestamp)
                ? keptPoints.get(point.timestamp)!
                : { ...point, value: null, filtered_out: true },
            ),
          };
        }),
      };
    }
    if (!baseSeries) return null;
    if (filters.analysisModel === "cyclic" || query.unitAnalysis) {
      return baseSeries;
    }
    return applyTimeAnalysisRule(baseSeries, filters.timeAnalysisRule);
  }, [filterResult, filteredTimeSeries, orderedTimeSeries, filters.timeAnalysisRule, filters.analysisModel, query.unitAnalysis]);

  // Extrai a série da UM antes do agrupamento para que ela não seja classificada
  // como textual e renderizada em gráfico de estados separado. A UM é
  // renderizada separadamente com eixo próprio dentro do mesmo TimeSeriesChart.
  const chartTimeSeriesWithoutUm: TimeSeries | null = useMemo(() => {
    if (!chartTimeSeries || analysisTagIds.um === null) return chartTimeSeries;
    return {
      ...chartTimeSeries,
      series: chartTimeSeries.series.filter((series) => series.tag_id !== analysisTagIds.um),
    };
  }, [chartTimeSeries, analysisTagIds.um]);

  const chartGroups = useMemo(() => {
    if (!chartTimeSeriesWithoutUm) return null;
    return buildChartDataGroups(chartTimeSeriesWithoutUm, {
      ignoreBadQuality: false,
      extendLastState: !filters.filtersEnabled,
    });
  }, [chartTimeSeriesWithoutUm, filters.filtersEnabled]);
  const chart = chartGroups?.summary ?? null;
  const visualizationPlan = useMemo(
    () => (chartGroups ? resolveVisualization(chartGroups, (query.unitAnalysis) ? "line" : filters.visualization) : null),
    [chartGroups, filters.visualization, query.unitAnalysis],
  );
  const numericChartRaw = visualizationPlan?.numeric ?? null;
  const effectiveScaleMode: ScaleMode = useMemo(() => {
    if (visualRules.scaleMode === "separate") return "separate";
    if (visualRules.scaleMode === "secondary") return "secondary";
    if (seriesAssignments.some((a) => a.lineAxis === "secondary")) return "secondary";
    return "common";
  }, [visualRules.scaleMode, seriesAssignments]);

  const numericChart = useMemo(
    () => (query.unitAnalysis)
      ? assignProductionUnitAxes(numericChartRaw)
      : applyLineAssignments(numericChartRaw, seriesAssignments, effectiveScaleMode),
    [numericChartRaw, seriesAssignments, query.unitAnalysis, effectiveScaleMode],
  );
  const textualChart = visualizationPlan?.textual ?? null;
  const incompatibleSeries = visualizationPlan?.incompatibleSeries ?? [];
  const excessTextualSeries = visualizationPlan?.excessTextualSeries ?? [];
  const mixedSeries = chartGroups?.mixedSeries ?? [];

  const actualNumericIds = useMemo(
    () => new Set(chartGroups?.numeric?.series.map((series) => series.seriesInstanceId ?? `tag:${series.tagId}`) ?? []),
    [chartGroups],
  );
  const effectiveAssignmentTags = useMemo<AssignmentTag[]>(
    () => selectedAssignmentTags.map((tag) => ({
      ...tag,
      numeric: chartGroups ? actualNumericIds.has(assignmentIdentity(tag)) : tag.numeric,
    })),
    [selectedAssignmentTags, chartGroups, actualNumericIds],
  );
  const assignmentValidation = useMemo(
    () => validateAssignments(seriesAssignments, effectiveAssignmentTags, filters.visualization === "scatter"),
    [seriesAssignments, effectiveAssignmentTags, filters.visualization],
  );

  useEffect(() => {
    if (filters.visualization !== "scatter" || scatterInitializedRef.current || actualNumericIds.size < 2) return;
    scatterInitializedRef.current = true;
    setSeriesAssignments((current) => initializeScatterAssignments(current, current.filter((item) => actualNumericIds.has(assignmentIdentity(item))).map((item) => item.tagId)));
  }, [actualNumericIds, filters.visualization]);
  const showBothCharts = numericChart !== null && textualChart !== null;
  const boxPlotGroups = useMemo(
    () => groupSeriesByUnit(numericChart?.series ?? []),
    [numericChart],
  );
  const originalNumericSeries = useMemo(() => {
    if (!filteredTimeSeries) return [];
    return filteredTimeSeries.series.filter((series) => actualNumericIds.has(series.series_instance_id ?? `tag:${series.tag_id}`));
  }, [filteredTimeSeries, actualNumericIds]);

  const metricNumericSeries = useMemo(
    () => (query.unitAnalysis) ? [] : filteredTimeSeries?.series.filter((entry) =>
      entry.points.some((point) =>
        typeof point.value === "number" && Number.isFinite(point.value),
      ),
    ) ?? [],
    [filteredTimeSeries, query.unitAnalysis],
  );

  const metricSeriesOptions = useMemo(() => {
    if (filters.analysisModel === "unit") {
      const selected = new Set(selectedTagIds);
      return tags.filter((tag) => selected.has(tag.id) && tag.data_type === "NUMERIC").map((tag) => ({
        tag_id: tag.id, tag_name: tag.pi_tag_name, display_name: tag.display_name,
        equipment: null, section: null, variable_type: null, unit: tag.engineering_unit, points: [],
      }));
    }
    if (filteredTimeSeries) return metricNumericSeries;
    const selected = new Set(selectedTagIds);
    return tags.filter((tag) => selected.has(tag.id) && tag.data_type === "NUMERIC").map((tag) => ({
      tag_id: tag.id, tag_name: tag.pi_tag_name, display_name: tag.display_name,
      equipment: null, section: null, variable_type: null, unit: tag.engineering_unit, points: [],
    }));
  }, [filters.analysisModel, filteredTimeSeries, metricNumericSeries, selectedTagIds, tags]);

  const scatterXSeries = useMemo(() => {
    const assignment = seriesAssignments.find((item) => item.scatterRole === "x");
    return assignment ? originalNumericSeries.find((series) => (series.series_instance_id ?? `tag:${series.tag_id}`) === assignmentIdentity(assignment)) ?? null : null;
  }, [seriesAssignments, originalNumericSeries]);
  const scatterYSeries = useMemo(() => {
    const assignment = seriesAssignments.find((item) => item.scatterRole === "y");
    return assignment ? originalNumericSeries.find((series) => (series.series_instance_id ?? `tag:${series.tag_id}`) === assignmentIdentity(assignment)) ?? null : null;
  }, [seriesAssignments, originalNumericSeries]);
  const latestValueGroups = useMemo(
    () => groupLatestValuesByUnit(originalNumericSeries, false),
    [originalNumericSeries],
  );
  const scatterPairs = useMemo(
    () =>
      scatterXSeries && scatterYSeries
        ? alignSeriesByTimestamp(
          scatterXSeries,
          scatterYSeries,
          false,
        )
        : [],
    [scatterXSeries, scatterYSeries],
  );

  const seriesConfigurationTags = useMemo<SeriesConfigurationTag[]>(() => {
    const visibleSeries = query.timeSeries?.series.filter((series) => !analysisHiddenTagIds.has(series.tag_id));
    if (visibleSeries?.some((series) => series.series_instance_id)) {
      return visibleSeries.map((series) => ({
        tagId: series.tag_id,
        seriesInstanceId: series.series_instance_id ?? undefined,
        displayName: series.display_name,
        tagName: series.tag_name,
        unit: series.unit,
        numeric: series.points.some((point) => typeof point.value === "number" && Number.isFinite(point.value)),
      }));
    }
    const optionsById = new Map(tagOptions.map((option) => [option.id, option]));
    return effectiveAssignmentTags.flatMap((tag) => {
      const option = optionsById.get(tag.tagId);
      return option ? [{ tagId: tag.tagId, displayName: option.displayName, tagName: option.tagName, unit: tag.unit, numeric: tag.numeric }] : [];
    });
  }, [analysisHiddenTagIds, tagOptions, effectiveAssignmentTags, query.timeSeries]);

  const visualSeriesOptions = useMemo<VisualSeriesOption[]>(() => {
    if (query.timeSeries) return query.timeSeries.series
      .filter((series) => !analysisHiddenTagIds.has(series.tag_id))
      .map((series) => ({
        seriesInstanceId: series.series_instance_id ?? `tag:${series.tag_id}`,
        label: `${series.display_name} (${series.tag_name})`,
        numeric: series.points.some((point) => typeof point.value === "number" && Number.isFinite(point.value)),
      }));
    const selected = new Set(selectedTagIds);
    return tags.filter((tag) => selected.has(tag.id)).map((tag) => ({
      seriesInstanceId: `tag:${tag.id}`,
      label: `${tag.display_name} (${tag.pi_tag_name})`,
      numeric: tag.data_type === "NUMERIC",
    }));
  }, [analysisHiddenTagIds, query.timeSeries, selectedTagIds, tags]);

  const seriesToPiTag = useMemo(() => {
    const map = new Map<string, PiTag>();
    if (query.timeSeries) {
      for (const s of query.timeSeries.series) {
        if (analysisHiddenTagIds.has(s.tag_id)) continue;
        const piTag = piTagById.get(s.tag_id);
        const instanceId = s.series_instance_id ?? `tag:${s.tag_id}`;
        if (piTag) map.set(instanceId, piTag);
      }
    } else {
      const selected = new Set(selectedTagIds);
      for (const tag of tags) {
        if (!selected.has(tag.id)) continue;
        map.set(`tag:${tag.id}`, tag);
      }
    }
    return map;
  }, [analysisHiddenTagIds, piTagById, query.timeSeries, selectedTagIds, tags]);

  const advancedFilterTagOptions = useMemo(() => {
    const visibleOptions = selectedAssignmentTags.map((tag) => {
      const piTag = tags.find((item) => item.id === tag.tagId);
      const resultSeries = query.timeSeries?.series.find((series) =>
        (series.series_instance_id ?? `tag:${series.tag_id}`) === assignmentIdentity(tag),
      );
      return {
        id: tag.tagId,
        seriesInstanceId: tag.seriesInstanceId,
        displayName: resultSeries?.display_name ?? piTag?.display_name ?? `Tag ${tag.tagId}`,
        tagName: resultSeries?.tag_name ?? piTag?.pi_tag_name ?? "",
        dataType: piTag?.data_type ?? "NUMERIC",
      };
    });
    const linkedOptions = (Object.entries(analysisTagIds) as Array<["width" | "um" | "thickness" | "steelType", number | null]>)
      .filter((entry): entry is ["width" | "um" | "thickness" | "steelType", number] => entry[1] !== null)
      .map(([analysisRole, tagId]) => {
        const piTag = tags.find((tag) => tag.id === tagId);
        const resultSeries = query.timeSeries?.series.find((series) => series.tag_id === tagId);
        if (!piTag && !resultSeries) return null;
        return {
          id: tagId,
          analysisRole,
          seriesInstanceId: resultSeries?.series_instance_id ?? undefined,
          displayName: resultSeries?.display_name ?? piTag?.display_name ?? `Tag ${tagId}`,
          tagName: resultSeries?.tag_name ?? piTag?.pi_tag_name ?? "",
          dataType: piTag?.data_type ?? "NUMERIC",
        };
      })
      .filter((option): option is NonNullable<typeof option> => option !== null);
    if (linkedOptions.length === 0) return visibleOptions;
    const linkedIds = new Set(linkedOptions.map((option) => option.id));
    return [
      ...linkedOptions,
      ...visibleOptions.filter((option) => !linkedIds.has(option.id)),
    ];
  }, [analysisTagIds, query.timeSeries, selectedAssignmentTags, tags]);

  const handleEquipmentChange = (id: number | null) => {
    if (id === filters.equipmentId) return;
    changeFilterContext(id, null);
    setRawNormResponses({});
    setNormLimitErrors({});
    setNormLimitLoading({});
    setCyclicLimitSelectedSeries(new Set());
  };



  const handleSectionChange = (id: number | null) => {
    if (id === filters.sectionId) return;
    changeFilterContext(filters.equipmentId, id);
  };

  const changeFilterContext = (equipmentId: number | null, sectionId: number | null) => {
    setDynamicFilters({});
    setFilters((prev) => ({
      ...prev,
      equipmentId,
      sectionId,
      filterConfiguration: {
        ...prev.filterConfiguration,
        rules: prev.filterConfiguration.rules.filter((rule) => !rule.id.startsWith("section-filter:")),
      },
    }));
  };

  const handleVariableTypeChange = (id: number | null) => {
    setFilters((prev) => ({ ...prev, variableTypeId: id }));
  };

  const handleTagsChange = (ids: number[]) => {
    // Links from CEP already use the chart's limit overlay for the original tag.
    // Keep the new selection limited to the tags the user actually chose.
    if (cepChartLink) {
      setSelectedTagIds(ids);
      return;
    }
    const tagsById = new Map(tags.map((tag) => [tag.id, tag]));
    const tagsByName = new Map(tags.map((tag) => [tag.pi_tag_name, tag]));
    const expanded = new Set(ids);
    for (const id of ids) {
      const tag = tagsById.get(id);
      if (!tag) continue;
      const lowerName = tag.lower_limit_tag?.trim();
      if (lowerName) {
        const lowerTag = tagsByName.get(lowerName);
        if (lowerTag) expanded.add(lowerTag.id);
      }
      const upperName = tag.upper_limit_tag?.trim();
      if (upperName) {
        const upperTag = tagsByName.get(upperName);
        if (upperTag) expanded.add(upperTag.id);
      }
    }
    const merged = Array.from(expanded);
    if (merged.length === ids.length && merged.every((id, index) => id === ids[index])) {
      setSelectedTagIds(ids);
    } else {
      setSelectedTagIds(merged);
    }
  };

  const handleFilterConfigurationChange = (filterConfiguration: DataFilterConfiguration) => {
    setFilters((prev) => ({
      ...prev,
      filterConfiguration: {
        ...filterConfiguration,
        quality: { ...filterConfiguration.quality, excludeBad: true },
      },
    }));
  };

  const handleCancel = () => {
    if (boxPlotLoading) {
      boxPlotAbortRef.current?.abort();
      setBoxPlotLoading(false);
      setBoxPlotError("Consulta cancelada.");
      return;
    }
    const qid = queryIdRef.current;
    if (!qid) return;
    if (cancelledQueryIdsRef.current.has(qid)) return;
    cancelledQueryIdsRef.current.add(qid);
    setCancelling(true);
    abortRef.current?.abort();
    if (filters.analysisModel !== "unit") void Promise.resolve(timeSeriesApi.cancelQuery(qid)).catch(() => { });
  };

  const handleAnalysisModelChange = (analysisModel: AnalysisModel) => {
    if (analysisModel === filters.analysisModel) return;

    if (abortRef.current) {
      abortRef.current.abort();
    }
    if (queryIdRef.current) {
      const qid = queryIdRef.current;
      if (!cancelledQueryIdsRef.current.has(qid)) {
        cancelledQueryIdsRef.current.add(qid);
        if (filters.analysisModel !== "unit") void Promise.resolve(timeSeriesApi.cancelQuery(qid)).catch(() => { });
      }
      queryIdRef.current = null;
    }
    requestSeqRef.current += 1;
    setCancelling(false);
    zoomAbortRef.current?.abort();
    zoomRequestSeqRef.current += 1;
    zoomInFlightRef.current = null;
    zoomCacheRef.current.clear();
    zoomRejectedRef.current.clear();
    initialQueryRef.current = null;
    setQuery(INITIAL_QUERY);
    setZoomQuery(INITIAL_ZOOM_QUERY);
    setZoomedRange(null);

    if (analysisModel !== "cyclic") {
      setShowCyclicFiltersModal(false);
    }

    setFilters((prev) => ({
      ...prev,
      analysisModel,
      timeAnalysisRule:
        analysisModel === "cyclic"
          ? "DEFAULT"
          : (prev.timeAnalysisRule === "DEFAULT")
            ? "MEDIA"
            : prev.timeAnalysisRule,
    }));
  };

  const handleTimeAnalysisRuleChange = (timeAnalysisRule: TimeAnalysisRule) => {
    if ((timeAnalysisRule === "OOC") !== (filters.timeAnalysisRule === "OOC")) {
      abortRef.current?.abort();
      zoomAbortRef.current?.abort();
      requestSeqRef.current += 1;
      zoomRequestSeqRef.current += 1;
      zoomInFlightRef.current = null;
      zoomCacheRef.current.clear();
      zoomRejectedRef.current.clear();
      initialQueryRef.current = null;
      setQuery(INITIAL_QUERY);
      setZoomQuery(INITIAL_ZOOM_QUERY);
      setZoomedRange(null);
    }
    setFilters((prev) => ({ ...prev, timeAnalysisRule }));
    if (!isLegacyProductionUnitRule(timeAnalysisRule)) {
      setMetricConfiguration((current) => {
        const next = createMetricConfiguration(timeAnalysisRule as AnalysisMetric);
        if ("lowerSpecification" in next && current && "lowerSpecification" in current) {
          next.lowerSpecification = current.lowerSpecification;
          next.upperSpecification = current.upperSpecification;
        }
        if ("lowerControl" in next && current && "lowerControl" in current) {
          next.lowerControl = current.lowerControl;
          next.upperControl = current.upperControl;
        }
        if ("actualTagId" in next && current && "actualTagId" in current) {
          next.actualTagId = current.actualTagId;
          next.referenceTagId = current.referenceTagId;
          next.actualSeriesInstanceId = current.actualSeriesInstanceId;
          next.referenceSeriesInstanceId = current.referenceSeriesInstanceId;
        }
        if ("actualTagId" in next && next.actualTagId === null && selectedTagIds.length >= 2) {
          next.actualTagId = selectedTagIds[0];
          next.referenceTagId = selectedTagIds[1];
          next.actualSeriesInstanceId = `tag:${selectedTagIds[0]}`;
          next.referenceSeriesInstanceId = `tag:${selectedTagIds[1]}`;
        }
        return next;
      });
    }
  };

  const resetQueryResult = () => {
    abortRef.current?.abort();
    boxPlotAbortRef.current?.abort();
    zoomAbortRef.current?.abort();
    requestSeqRef.current += 1;
    boxPlotSeqRef.current += 1;
    zoomRequestSeqRef.current += 1;
    zoomInFlightRef.current = null;
    zoomCacheRef.current.clear();
    zoomRejectedRef.current.clear();
    initialQueryRef.current = null;
    queryIdRef.current = null;
    setCancelling(false);
    setLastQueriedState(null);
    setQuery(INITIAL_QUERY);
    setZoomQuery(INITIAL_ZOOM_QUERY);
    setZoomedRange(null);
    setBoxPlotData(null);
    setBoxPlotLoading(false);
    setBoxPlotError(null);
    setFilterValidationError(null);
    setExportError(null);
    setSharedMarkers([]);
  };

  const handleClear = () => {
    resetQueryResult();
    setFilters(INITIAL_FILTERS);
    setDynamicFilters({});
    setBoxPlotGroupBy(INITIAL_BOX_PLOT_GROUP_BY);
    setBoxPlotShowOutliers(INITIAL_BOX_PLOT_SHOW_OUTLIERS);
    setCyclicLimitsEnabled(false);
    setCyclicLimitSelectedSeries(new Set());
    setSelectedTagIds([]);
    setSeriesAssignments([]);
    setMetricConfiguration({ kind: "none" });
    setComparison(INITIAL_COMPARISON);
    setVisualRules(INITIAL_VISUAL_RULES);
    scatterInitializedRef.current = false;
  };

  const handleScaleModeChange = (mode: ScaleMode) => {
    setVisualRules((prev) => ({ ...prev, scaleMode: mode }));
  };

  const handleYAxisRangeChange = (range: AxisRangeConfig) => {
    setVisualRules((prev) => ({ ...prev, yAxisRange: range }));
  };

  const handleSecondaryYAxisRangeChange = (range: AxisRangeConfig) => {
    setVisualRules((prev) => ({ ...prev, secondaryYAxisRange: range }));
  };

  const handleFitScaleToVisible = () => {
    if (!numericChart || numericChart.series.length === 0) return;
    const startMs = chartStart.getTime();
    const endMs = chartEnd.getTime();

    const computeRange = (targetSeries: ChartSeries[]): { min: number; max: number } | null => {
      let minVal: number | null = null;
      let maxVal: number | null = null;
      for (const s of targetSeries) {
        for (const pt of s.points) {
          if (pt[0] >= startMs && pt[0] <= endMs && typeof pt[1] === "number" && Number.isFinite(pt[1])) {
            const v = pt[1];
            if (minVal === null || v < minVal) minVal = v;
            if (maxVal === null || v > maxVal) maxVal = v;
          }
        }
      }
      if (minVal === null || maxVal === null) return null;
      if (minVal === maxVal) {
        const pad = Math.abs(minVal) * 0.1 || 1;
        return {
          min: Number((minVal - pad).toFixed(2)),
          max: Number((maxVal + pad).toFixed(2)),
        };
      }
      const pad = (maxVal - minVal) * 0.05;
      return {
        min: Number((minVal - pad).toFixed(2)),
        max: Number((maxVal + pad).toFixed(2)),
      };
    };

    if (visualRules.scaleMode === "secondary") {
      const leftSeries = numericChart.series.filter((s) => s.yAxisIndex === 0);
      const rightSeries = numericChart.series.filter((s) => s.yAxisIndex === 1);
      const leftRange = computeRange(leftSeries);
      const rightRange = computeRange(rightSeries);
      setVisualRules((prev) => ({
        ...prev,
        yAxisRange: leftRange ? { auto: false, min: leftRange.min, max: leftRange.max } : prev.yAxisRange,
        secondaryYAxisRange: rightRange ? { auto: false, min: rightRange.min, max: rightRange.max } : prev.secondaryYAxisRange,
      }));
    } else {
      const range = computeRange(numericChart.series);
      if (range) {
        setVisualRules((prev) => ({
          ...prev,
          yAxisRange: { auto: false, min: range.min, max: range.max },
        }));
      }
    }
  };

  const activeMetricLimits = useMemo<MetricLimits | null>(() => {
    if (metricConfiguration.kind === "specification" || metricConfiguration.kind === "errorCapability") {
      return {
        lowerSpecification: metricConfiguration.lowerSpecification,
        upperSpecification: metricConfiguration.upperSpecification,
      };
    }
    if (metricConfiguration.kind === "control" || metricConfiguration.kind === "oocError") {
      return {
        lowerControl: metricConfiguration.lowerControl,
        upperControl: metricConfiguration.upperControl,
      };
    }
    return null;
  }, [metricConfiguration]);

  const openHistoricalReload = (overrideDetails?: HistoricalErrorDetails | null) => {
    const details = overrideDetails ?? query.errorDetails;
    if (user?.role !== "superadmin" || !details?.reload_available) return;
    const tagIds = (details.affected_tags ?? []).map((entry) => entry.tag_id);
    const period = details.requested_period ?? (query.resolvedPeriod ? {
      start: query.resolvedPeriod.startTime,
      end: query.resolvedPeriod.endTime,
    } : null);
    if (!tagIds.length || !period) return;
    const params = new URLSearchParams({
      tag_ids: tagIds.join(","),
      start_time: period.start,
      end_time: period.end,
      mode: "recorded",
      interval: details.resolution ?? "recorded",
    });
    navigate(`/admin/recargas-historicas?${params.toString()}`);
  };

  const visualConfigurationDocument = buildVisualConfigurationDocument({
    filters,
    dynamicFilters,
    boxPlot: { groupBy: boxPlotGroupBy, showOutliers: boxPlotShowOutliers },
    cyclicLimits: { enabled: cyclicLimitsEnabled, selectedSeriesInstanceIds: Array.from(cyclicLimitSelectedSeries).sort() },
    selectedTagIds,
    seriesAssignments,
    metricConfiguration,
    comparison,
    visualRules,
  });

  const openVisualConfiguration = (document: VisualConfigurationDocument): VisualConfigurationDocument => {
    const defaults = {
      filters: INITIAL_FILTERS,
      boxPlot: { groupBy: INITIAL_BOX_PLOT_GROUP_BY, showOutliers: INITIAL_BOX_PLOT_SHOW_OUTLIERS },
      cyclicLimits: { enabled: false, selectedSeriesInstanceIds: [] },
      selectedTagIds: [],
      seriesAssignments: [],
      metricConfiguration: { kind: "none" },
      comparison: INITIAL_COMPARISON,
      visualRules: INITIAL_VISUAL_RULES,
    } satisfies PersistablePageState;
    const restored = normalizeVisualConfigurationDocument(document, defaults, APPLICATION_TIMEZONE);
    const baseFilterConfiguration = restored.filters.filterConfiguration ?? INITIAL_FILTER_CONFIG;
    const cleanedFilterConfiguration = {
      ...baseFilterConfiguration,
      quality: { ...baseFilterConfiguration.quality, excludeBad: true },
      rules: stripRetiredNamedFilterRules(baseFilterConfiguration.rules ?? []),
    };
    const nextFilters: FiltersState = {
      ...INITIAL_FILTERS,
      ...restored.filters,
      ignoreBadQuality: true,
      timeAnalysisRule: restored.filters.analysisModel === "unit" && (!restored.filters.timeAnalysisRule || restored.filters.timeAnalysisRule === "DEFAULT")
        ? "MEDIA"
        : restored.filters.timeAnalysisRule ?? INITIAL_FILTERS.timeAnalysisRule,
      filtersEnabled: restored.filters.filtersEnabled ?? true,
      filterConfiguration: cleanedFilterConfiguration,
    };
    const availableTags = lookupsLoaded ? new Set(filterTagOptions(nextFilters).map((tag) => tag.id)) : null;
    const nextTagIds = availableTags ? restored.selectedTagIds.filter((id) => availableTags.has(id)) : restored.selectedTagIds;
    const hasComparisonAssignments = restored.comparison.type !== "disabled" &&
      restored.seriesAssignments.some((assignment) => assignmentIdentity(assignment) !== `tag:${assignment.tagId}`);
    const nextAssignments = lookupsLoaded && !hasComparisonAssignments
      ? reconcileAssignments(restored.seriesAssignments, buildAssignmentTags(nextTagIds))
      : restored.seriesAssignments;
    const boxPlot = restored.boxPlot ?? defaults.boxPlot;
    const cyclicLimits = restored.cyclicLimits ?? defaults.cyclicLimits;

    resetQueryResult();
    setFilters(nextFilters);
    setDynamicFilters(restored.dynamicFilters ?? {});
    setBoxPlotGroupBy(boxPlot.groupBy);
    setBoxPlotShowOutliers(boxPlot.showOutliers);
    setCyclicLimitsEnabled(cyclicLimits.enabled);
    setCyclicLimitSelectedSeries(new Set(cyclicLimits.selectedSeriesInstanceIds));
    setSelectedTagIds(nextTagIds);
    setSeriesAssignments(nextAssignments);
    setMetricConfiguration(restored.metricConfiguration);
    setComparison(restored.comparison);
    setVisualRules(restored.visualRules);
    scatterInitializedRef.current = restored.seriesAssignments.some((item) => item.scatterRole !== "none") ||
      (nextFilters.visualization === "scatter" && restored.seriesAssignments.length > 0);
    return buildVisualConfigurationDocument({
      ...restored,
      filters: nextFilters,
      boxPlot,
      cyclicLimits: { ...cyclicLimits, selectedSeriesInstanceIds: Array.from(new Set(cyclicLimits.selectedSeriesInstanceIds)).sort() },
      selectedTagIds: nextTagIds,
      seriesAssignments: nextAssignments,
    });
  };

  const computeValidationError = (): string | null => {
    if (filters.analysisModel !== "unit" && filters.analysisModel !== "cyclic") return "O modelo selecionado ainda não está disponível.";
    if (!filters.equipmentId) return "Selecione uma máquina.";
    if (!selectedTagIds.length) return "Selecione ao menos uma tag.";
    if (filters.analysisModel === "unit") {
      if (productionUnitScope.error) return productionUnitScope.error;
      if (comparison.type !== "disabled") return "A comparação de contextos ainda não está disponível em Base Unidade.";
      if (!isProductionUnitRule(filters.timeAnalysisRule)) return "Base Unidade oferece Média, Mínimo, Máximo e OOC. A regra selecionada não possui agregado por UM.";
      if (filters.visualization !== "automatic" && filters.visualization !== "line") return "Selecione Linha temporal ou Automático para visualizar os segmentos de Base Unidade.";
    }
    if (comparison.type === "periods") {
      if (!comparison.contextBStart || !comparison.contextBEnd) return "Informe as datas inicial e final do Contexto B.";
      if (new Date(comparison.contextBStart).getTime() >= new Date(comparison.contextBEnd).getTime()) return "O período do Contexto B é inválido.";
    }
    if (comparison.type === "equipments" && !comparison.contextBEquipmentId) return "Selecione o equipamento do Contexto B.";
    if (comparison.type === "categories" && !comparison.contextBCategoryId) return "Selecione a categoria do Contexto B.";
    if ((comparison.type === "equipments" || comparison.type === "categories") && !comparison.contextBTagIds.length) {
      return "Selecione ao menos uma tag no Contexto B.";
    }
    return null;
  };

  const activeBoxPlotFilterRules = useMemo<BoxPlotFilterRule[]>(() => {
    if (!filters.filtersEnabled) return [];
    const rules = Array.isArray(filters.filterConfiguration?.rules)
      ? filters.filterConfiguration.rules
      : [];
    const errors = validateFilterConfiguration(filters.filterConfiguration);
    const invalidIds = new Set(errors.map((err) => err.ruleId).filter(Boolean));
    const result: BoxPlotFilterRule[] = [];
    for (const rule of rules) {
      if (!rule || !rule.enabled || invalidIds.has(rule.id)) continue;
      if (rule.kind === "weekday") {
        result.push({
          kind: "weekday",
          days: rule.days,
          timezone: rule.timezone,
        });
      } else if (rule.kind === "timeRange") {
        result.push({
          kind: "timeRange",
          start_time: rule.startTime,
          end_time: rule.endTime,
          timezone: rule.timezone,
        });
      } else if (rule.kind === "numeric") {
        const resolvedTagId =
          rule.sectionTagMap && filters.sectionId && rule.sectionTagMap[filters.sectionId]
            ? rule.sectionTagMap[filters.sectionId]
            : rule.tagId;
        result.push({
          kind: "numeric",
          tag_id: resolvedTagId,
          section_tag_map: rule.sectionTagMap,
          operator: rule.operator,
          value: rule.value,
          second_value: rule.secondValue,
        });
      } else if (rule.kind === "text") {
        const resolvedTagId =
          rule.sectionTagMap && filters.sectionId && rule.sectionTagMap[filters.sectionId]
            ? rule.sectionTagMap[filters.sectionId]
            : rule.tagId;
        result.push({
          kind: "text",
          tag_id: resolvedTagId,
          section_tag_map: rule.sectionTagMap,
          operator: rule.operator,
          value: rule.value,
          case_sensitive: rule.caseSensitive,
        });
      } else if (rule.kind === "excludeValue") {
        result.push({
          kind: "excludeValue",
          tag_id: rule.tagId,
          value_type: rule.valueType,
          value: rule.value,
          case_sensitive: rule.caseSensitive,
        });
      }
    }
    return result;
  }, [filters.filtersEnabled, filters.filterConfiguration, filters.sectionId]);

  const activeBoxPlotQualityFilter = useMemo<BoxPlotQualityFilter | undefined>(() => {
    if (!filters.filtersEnabled) return undefined;
    const q = filters.filterConfiguration?.quality;
    if (!q) return undefined;
    // Default (only bad quality excluded) maps to the server default, which keeps CAGGs usable.
    if (q.excludeBad && !q.excludeQuestionable && !q.excludeSubstituted) return undefined;
    return {
      exclude_bad: q.excludeBad,
      exclude_questionable: q.excludeQuestionable,
      exclude_substituted: q.excludeSubstituted,
    };
  }, [filters.filtersEnabled, filters.filterConfiguration]);

  const fetchTimeSeriesPeriod = useCallback(async (
    period: ResolvedTimePeriod,
    qid: string,
    signal: AbortSignal,
    zoomBasePeriod?: ResolvedTimePeriod,
  ): Promise<TimeSeries> => {
    if (comparison.type === "disabled") {
      return timeSeriesApi.query(
        {
          tag_ids: queryTagIds,
          start_time: period.startTime,
          end_time: period.endTime,
          mode: "recorded",
          resolution_mode: filters.resolutionMode,
          target_points_per_tag: dynamicPointsPerTag,
          relative_period: zoomBasePeriod ? false : filters.timePeriod.kind !== "absolute",
          query_id: qid,
          section_id: filters.sectionId ?? undefined,
          analysis_filters: filters.sectionId && activeDynamicFilters.length > 0 ? activeDynamicFilters : undefined,
          filter_rules: activeBoxPlotFilterRules.length > 0 ? activeBoxPlotFilterRules : undefined,
          quality_filter: activeBoxPlotQualityFilter,
          timezone: APPLICATION_TIMEZONE,
          ignore_bad_quality: filters.ignoreBadQuality,
        },
        signal,
      );
    }

    let contextBStart = comparison.type === "periods"
      ? new Date(comparison.contextBStart)
      : new Date(period.startTime);
    let contextBEnd = comparison.type === "periods"
      ? new Date(comparison.contextBEnd)
      : new Date(period.endTime);
    if (comparison.type === "periods" && zoomBasePeriod) {
      const baseAStart = Date.parse(zoomBasePeriod.startTime);
      const baseBStart = Date.parse(comparison.contextBStart);
      contextBStart = new Date(baseBStart + Date.parse(period.startTime) - baseAStart);
      contextBEnd = new Date(baseBStart + Date.parse(period.endTime) - baseAStart);
    }

    const comparisonResult = await timeSeriesApi.compare({
      comparison_type: comparison.type,
      contexts: [
        {
          context_id: "A",
          context_label: "Contexto A — Referência",
          tag_ids: queryTagIds,
          start_time: period.startTime,
          end_time: period.endTime,
        },
        {
          context_id: "B",
          context_label: "Contexto B — Comparação",
          tag_ids: comparison.type === "periods" ? queryTagIds : comparison.contextBTagIds,
          start_time: contextBStart.toISOString(),
          end_time: contextBEnd.toISOString(),
        },
      ],
      mode: "recorded",
      resolution_mode: filters.resolutionMode,
      target_points_per_tag: dynamicPointsPerTag,
      query_id: qid,
      filter_rules: activeBoxPlotFilterRules.length > 0 ? activeBoxPlotFilterRules : undefined,
      quality_filter: activeBoxPlotQualityFilter,
      timezone: APPLICATION_TIMEZONE,
      ignore_bad_quality: filters.ignoreBadQuality,
    }, signal);
    const series = comparisonResult.contexts.flatMap((context) =>
      (context.time_series?.series ?? []).map((entry) => ({
        ...entry,
        original_tag_id: entry.tag_id,
        display_name: `${entry.display_name} — ${context.context_label}`,
      })),
    );
    const errors = comparisonResult.contexts.flatMap((context) =>
      context.time_series?.errors ?? (context.error ? [{ tag_id: 0, ...context.error }] : []),
    );
    const executions = comparisonResult.contexts.flatMap((context) =>
      context.time_series?.query_execution ? [context.time_series.query_execution] : [],
    );
    const preserveRecordedPoints = executions.length > 0
      && executions.every((execution) => execution.strategy === "timescaledb_recorded");
    return {
      start_time: comparisonResult.contexts[0].start_time,
      end_time: comparisonResult.contexts[0].end_time,
      mode: filters.mode,
      series,
      errors,
      query_execution: {
        strategy: preserveRecordedPoints ? "timescaledb_recorded" : undefined,
        server_filters_applied: executions.length > 0
          && executions.every((execution) => execution.server_filters_applied === true),
        resolution_mode: filters.resolutionMode,
        sampled: false,
        partial: comparisonResult.metadata.partial,
        duration_ms: comparisonResult.metadata.duration_ms,
        complete: comparisonResult.metadata.complete,
        points_returned: Object.values(comparisonResult.metadata.points_returned_by_context).reduce((sum, count) => sum + count, 0),
        query_id: comparisonResult.metadata.query_id,
      },
    };
  }, [comparison, filters.interval, filters.mode, filters.resolutionMode, dynamicPointsPerTag, filters.timePeriod.kind, filters.ignoreBadQuality, queryTagIds, activeBoxPlotFilterRules, activeBoxPlotQualityFilter, activeDynamicFilters, filters.sectionId]);

  const runQuery = async (visualization = filters.visualization) => {
    const boxPlotOnly = isBoxPlotVisualization(visualization) && filters.analysisModel === "cyclic" && comparison.type === "disabled";
    const error = computeValidationError();
    if (error) {
      setFilterValidationError(error);
      if (!selectedTagIds.length) {
        tagSelectRef.current?.focus?.();
        if (typeof tagSelectRef.current?.scrollIntoView === "function") {
          tagSelectRef.current.scrollIntoView({ behavior: "smooth", block: "nearest" });
        }
      }
      return;
    }
    setFilterValidationError(null);
    const capturedNow = new Date();
    let resolvedPeriod: ResolvedTimePeriod;
    try {
      resolvedPeriod = resolveTimePeriod(filters.timePeriod, capturedNow);
    } catch (periodError) {
      setQuery((prev) => ({
        ...prev,
        errorMessage: periodError instanceof Error ? periodError.message : "Período inválido.",
        errorDetails: null,
      }));
      return;
    }
    if (!boxPlotOnly && filters.analysisModel !== "unit" && queryTagIds.some((id) => id > 0) && piHealth && piHealth.status !== "connected" && piHealth.status !== "unavailable") {
      setQuery((prev) => ({
        ...prev,
        errorMessage: "PI Web API nao esta disponivel. Verifique a conexao.",
        errorDetails: null,
      }));
      return;
    }
    setCancelling(false);
    abortRef.current?.abort();
    boxPlotAbortRef.current?.abort();
    setBoxPlotData(null);
    setBoxPlotError(null);
    setBoxPlotLoading(boxPlotOnly);
    zoomAbortRef.current?.abort();
    zoomRequestSeqRef.current += 1;
    zoomInFlightRef.current = null;
    zoomCacheRef.current.clear();
    zoomRejectedRef.current.clear();
    initialQueryRef.current = null;
    setZoomQuery(INITIAL_ZOOM_QUERY);
    setZoomedRange(null);
    const controller = new AbortController();
    abortRef.current = controller;
    const mySeq = ++requestSeqRef.current;
    const qid = _generateQueryId();
    cancelledQueryIdsRef.current.clear();
    queryIdRef.current = qid;
    const startedAt = Date.now();
    const pendingQuery: QueryState = {
      timeSeries: null,
      boxPlotOnly,
      loading: !boxPlotOnly,
      errorMessage: null,
      partial: false,
      errorPerSeries: [],
      startedAt,
      finishedAt: null,
      resolvedPeriod,
      errorDetails: null,
    };
    setQuery(pendingQuery);
    const queryContext = {
      equipmentId: filters.equipmentId,
      equipmentTitle: selectedEquipment?.code ?? "Máquina",
      sectionId: filters.sectionId,
      sectionTitle: filters.sectionId ? (sectionMap.get(filters.sectionId)?.name ?? `Seção ${filters.sectionId}`) : undefined,
      variableTypeId: filters.variableTypeId,
      analysisModel: filters.analysisModel,
      timePeriod: JSON.parse(JSON.stringify(filters.timePeriod)),
      selectedTagIds: [...selectedTagIds],
      timeAnalysisRule: filters.timeAnalysisRule,
      mode: filters.mode,
      interval: filters.interval,
      resolutionMode: filters.resolutionMode,
      filtersEnabled: filters.filtersEnabled,
      filterConfiguration: JSON.parse(JSON.stringify(filters.filterConfiguration)),
      dynamicFilters: JSON.parse(JSON.stringify(dynamicFilters)),
      comparison: JSON.parse(JSON.stringify(comparison)),
    };
    if (boxPlotOnly) {
      queryIdRef.current = null;
      setLastQueriedState(queryContext);
      return;
    }

    try {
      let unitAnalysis: ProductionUnitAnalysisResponse | undefined;
      let unitPoints: TimeSeries | null = null;
      if (filters.analysisModel === "unit") {
        unitAnalysis = await productionUnitsApi.analyze({
          section_id: filters.sectionId ?? undefined, equipment_id: filters.equipmentId!, tag_ids: selectedTagIds,
          analysis_rule: filters.timeAnalysisRule === "OOC" ? "OOC" : undefined,
          start_time: resolvedPeriod.startTime, end_time: resolvedPeriod.endTime,
          filter_configuration: {
            filtersEnabled: filters.filtersEnabled,
            quality: filters.filterConfiguration.quality,
            rules: filters.filtersEnabled ? (filters.filterConfiguration?.rules ?? []).filter((rule) => rule.enabled) : [],
          },
          analysis_filters: filters.filtersEnabled ? activeDynamicFilters : [],
        }, controller.signal);

        if (!isLegacyProductionUnitRule(filters.timeAnalysisRule)) {
          const raw = await fetchTimeSeriesPeriod(resolvedPeriod, qid, controller.signal);
          if (filters.filtersEnabled && !raw.query_execution?.server_filters_applied) {
            const filtered = applyDataFilters(
              raw,
              filters.filterConfiguration,
            );
            unitPoints = filtered.filteredTimeSeries;
          } else {
            unitPoints = raw;
          }
        }
      }
      const result = unitAnalysis
        ? buildProductionUnitTimeSeries(
          unitAnalysis,
          filters.timeAnalysisRule,
          selectedTagIds,
          null,
          unitPoints,
          metricConfiguration,
          filters.ignoreBadQuality,
        )
        : await fetchTimeSeriesPeriod(resolvedPeriod, qid, controller.signal);
      if (mySeq !== requestSeqRef.current) return;
      queryIdRef.current = null;
      const finishedAt = Date.now();
      const initialQueryState: QueryState = {
        timeSeries: result,
        unitAnalysis,
        unitTimeSeriesPoints: unitPoints,
        unitFiltersActive: unitAnalysis ? filters.filtersEnabled && (activeDynamicFilters.length > 0 || (filters.filterConfiguration?.rules ?? []).some((rule) => rule.enabled)) : undefined,
        loading: false,
        errorMessage: null,
        errorDetails: null,
        partial: result.errors.length > 0 || result.query_execution?.partial === true || result.query_execution?.complete === false,
        errorPerSeries: result.errors,
        startedAt,
        finishedAt,
        resolvedPeriod,
        zoomContextKey: qid,
      };
      initialQueryRef.current = initialQueryState;
      const resolvedKey = zoomCacheKey(new Date(resolvedPeriod.startTime), new Date(resolvedPeriod.endTime));
      cacheZoomSnapshot(zoomCacheRef.current, resolvedKey, initialQueryState, resolvedKey);
      if (result.query_execution?.effective_end || result.end_time) {
        const effEnd = result.query_execution?.effective_end ? new Date(result.query_execution.effective_end) : new Date(result.end_time);
        const effStart = result.query_execution?.effective_start ? new Date(result.query_execution.effective_start) : new Date(result.start_time);
        const effectiveKey = zoomCacheKey(effStart, effEnd);
        if (effectiveKey !== resolvedKey) {
          cacheZoomSnapshot(zoomCacheRef.current, effectiveKey, initialQueryState, effectiveKey);
        }
      }
      setQuery(initialQueryState);
      setLastQueriedState(queryContext);
    } catch (err) {
      if (mySeq !== requestSeqRef.current) return;
      if (err instanceof DOMException && err.name === "AbortError") {
        setQuery({
          timeSeries: null,
          loading: false,
          errorMessage: "Consulta cancelada.",
          partial: false,
          errorPerSeries: [],
          startedAt,
          finishedAt: Date.now(),
          resolvedPeriod,
          errorDetails: null,
        });
        return;
      }
      const message =
        err instanceof ApiError
          ? err.message
          : err instanceof Error
            ? err.message
            : "Falha na consulta.";
      setQuery({
        timeSeries: null,
        loading: false,
        errorMessage: message,
        errorDetails: err instanceof ApiError && err.details && typeof err.details === "object" ? err.details as HistoricalErrorDetails : null,
        partial: false,
        errorPerSeries: [],
        startedAt,
        finishedAt: Date.now(),
        resolvedPeriod,
      });
    }
  };

  const handleVisibleWindowChange = useCallback((
    visibleStart: Date,
    visibleEnd: Date,
    reason: "selection" | "undo",
    snapshotKey?: string,
  ): Promise<ZoomQueryOutcome> => {
    const initial = initialQueryRef.current;
    if (!initial?.timeSeries || !initial.resolvedPeriod) {
      return Promise.resolve("superseded");
    }

    const effectiveStart = visibleStart;
    const effectiveEnd = visibleEnd;
    const key = zoomCacheKey(effectiveStart, effectiveEnd);
    const activeResult = activeQueryRef.current.timeSeries;

    if (reason === "undo") {
      // Restore the graph-only dataset snapshot associated with this viewport.
      // This changes neither page filters nor the query parameters and never
      // starts another /api/time-series request.
      const targetKey = snapshotKey || key;
      const snapshot = zoomCacheRef.current.get(targetKey);
      if (!snapshot) return Promise.resolve("rejected");
      zoomAbortRef.current?.abort();
      zoomRequestSeqRef.current += 1;
      zoomInFlightRef.current = null;
      setZoomQuery(INITIAL_ZOOM_QUERY);
      const baseKey = zoomCacheKey(
        new Date(initial.resolvedPeriod.startTime),
        new Date(initial.resolvedPeriod.endTime),
      );
      const effectiveBaseKey = initial.timeSeries?.query_execution?.effective_end
        ? zoomCacheKey(
          new Date(initial.timeSeries.query_execution.effective_start ?? initial.resolvedPeriod.startTime),
          new Date(initial.timeSeries.query_execution.effective_end),
        )
        : baseKey;
      const isBase = targetKey === baseKey || targetKey === effectiveBaseKey;
      setZoomedRange(isBase ? null : { start: effectiveStart, end: effectiveEnd });
      setQuery((current) => ({
        ...current,
        timeSeries: snapshot.timeSeries,
        ...(snapshot.unitAnalysis ? { unitAnalysis: snapshot.unitAnalysis } : {}),
      }));
      return Promise.resolve("applied");
    }

    if (initial.unitAnalysis) {
      // A visual crop preserves the backend statistic for the entire UM.
      // No bucket/detail query is needed, even inside a long constant segment.
      const activeState = activeQueryRef.current;
      if (activeState.timeSeries) {
        cacheZoomSnapshot(zoomCacheRef.current, key, activeState, zoomCacheKey(
          new Date(initial.resolvedPeriod.startTime), new Date(initial.resolvedPeriod.endTime),
        ));
      }
      setZoomedRange({ start: effectiveStart, end: effectiveEnd });
      setQuery(initial);
      setZoomQuery(INITIAL_ZOOM_QUERY);
      return Promise.resolve("applied");
    }

    if (zoomRejectedRef.current.has(key)) {
      return Promise.resolve("rejected");
    }

    // Refuse sub-second zoom without sufficient points in the active series
    const rawWindowMs = visibleEnd.getTime() - visibleStart.getTime();
    if (rawWindowMs < 1000 && activeResult) {
      const sMs = visibleStart.getTime();
      const eMs = visibleEnd.getTime();
      const pointsInWindow = activeResult.series.reduce((sum, s) => {
        return (
          sum +
          (s.points?.filter((p) => {
            const t = Date.parse(p.timestamp);
            return t >= sMs && t <= eMs;
          }).length ?? 0)
        );
      }, 0);
      if (pointsInWindow < 2) {
        zoomRejectedRef.current.add(key);
        return Promise.resolve("rejected");
      }
    }

    // Cache hit: restore stored query state immediately
    const cached = zoomCacheRef.current.get(key);
    if (cached) {
      zoomAbortRef.current?.abort();
      zoomRequestSeqRef.current += 1;
      zoomInFlightRef.current = null;
      setZoomQuery(INITIAL_ZOOM_QUERY);
      setZoomedRange({ start: effectiveStart, end: effectiveEnd });
      setQuery((current) => ({
        ...current,
        timeSeries: cached.timeSeries,
        ...(cached.unitAnalysis ? { unitAnalysis: cached.unitAnalysis } : {}),
      }));
      return Promise.resolve("applied");
    }

    // Current resolution already covers this window with sufficient detail:
    // no re-fetch needed, just update the visible range.
    if (activeResult && hasSufficientZoomDetail(activeResult, effectiveStart, effectiveEnd, dynamicPointsPerTag)) {
      zoomAbortRef.current?.abort();
      zoomRequestSeqRef.current += 1;
      zoomInFlightRef.current = null;
      setZoomQuery(INITIAL_ZOOM_QUERY);
      const activeState = activeQueryRef.current;
      if (activeState.timeSeries) {
        cacheZoomSnapshot(zoomCacheRef.current, key, activeState, zoomCacheKey(
          new Date(initial.resolvedPeriod.startTime), new Date(initial.resolvedPeriod.endTime),
        ));
      }
      setZoomedRange({ start: effectiveStart, end: effectiveEnd });
      return Promise.resolve("applied");
    }

    // Terminal recorded resolution with no points in the requested sub-window:
    // cannot fetch finer recorded data, reject without firing redundant query.
    const isTerminalResolution =
      activeResult?.query_execution?.effective_interval?.toLowerCase() === "recorded" &&
      !activeResult?.query_execution?.sampled;
    if (isTerminalResolution && activeResult) {
      const startMs = visibleStart.getTime();
      const endMs = visibleEnd.getTime();
      const pointsInWindow = activeResult.series.reduce((sum, s) => {
        return (
          sum +
          (s.points?.filter((p) => {
            const t = Date.parse(p.timestamp);
            return t >= startMs && t <= endMs;
          }).length ?? 0)
        );
      }, 0);
      if (pointsInWindow === 0) {
        zoomRejectedRef.current.add(key);
        return Promise.resolve("rejected");
      }
    }

    // In-flight request for the exact same window: reuse the promise
    if (zoomInFlightRef.current?.key === key) {
      return zoomInFlightRef.current.promise;
    }

    // Fire a new zoom query
    zoomAbortRef.current?.abort();
    const controller = new AbortController();
    zoomAbortRef.current = controller;
    const mySeq = ++zoomRequestSeqRef.current;
    const qid = _generateQueryId();
    const startedAt = Date.now();
    setZoomQuery({ loading: true, errorMessage: null, errorDetails: null });
    const visiblePeriod: ResolvedTimePeriod = {
      startTime: effectiveStart.toISOString(),
      endTime: effectiveEnd.toISOString(),
      timezone: initial.resolvedPeriod.timezone,
      referenceTime: initial.resolvedPeriod.referenceTime,
    };

    const promise = (async (): Promise<ZoomQueryOutcome> => {
      try {
        const result = await fetchTimeSeriesPeriod(
          visiblePeriod,
          qid,
          controller.signal,
          initial.resolvedPeriod ?? undefined,
        );
        if (mySeq !== zoomRequestSeqRef.current) return "superseded";
        const totalPoints = result.series.reduce((sum, s) => sum + (s.points?.length ?? 0), 0);
        if (totalPoints === 0 || (result.query_execution?.points_returned ?? 0) === 0) {
          zoomRejectedRef.current.add(key);
          setZoomQuery(INITIAL_ZOOM_QUERY);
          return "rejected";
        }
        const next: QueryState = {
          ...initial,
          timeSeries: result,
          loading: false,
          errorMessage: null,
          errorDetails: null,
          partial: result.errors.length > 0 || result.query_execution?.partial === true,
          errorPerSeries: result.errors,
          startedAt,
          finishedAt: Date.now(),
        };
        cacheZoomSnapshot(zoomCacheRef.current, key, next, zoomCacheKey(
          new Date(initial.resolvedPeriod!.startTime), new Date(initial.resolvedPeriod!.endTime),
        ));
        setZoomedRange({ start: effectiveStart, end: effectiveEnd });
        setQuery(next);
        setZoomQuery(INITIAL_ZOOM_QUERY);
        return "applied";
      } catch (error) {
        if (mySeq !== zoomRequestSeqRef.current || controller.signal.aborted) {
          return "superseded";
        }
        const details = error instanceof ApiError && error.details && typeof error.details === "object"
          ? error.details as HistoricalErrorDetails
          : null;
        const coverageMissing = error instanceof ApiError && error.status === 409;
        setZoomQuery({
          loading: false,
          errorMessage: coverageMissing
            ? "Não há cobertura RECORDED completa na resolução necessária para este zoom. O detalhe agregado não será exibido como dado de segundos."
            : error instanceof Error ? error.message : "Falha ao carregar o detalhe do zoom.",
          errorDetails: details,
        });
        return "rejected";
      } finally {
        if (zoomInFlightRef.current?.key === key) zoomInFlightRef.current = null;
      }
    })();
    zoomInFlightRef.current = { key, promise };
    return promise;
  }, [fetchTimeSeriesPeriod, dynamicPointsPerTag]);

  const handleRestoreInitialZoom = useCallback(() => {
    zoomAbortRef.current?.abort();
    zoomRequestSeqRef.current += 1;
    zoomInFlightRef.current = null;
    setZoomQuery(INITIAL_ZOOM_QUERY);
    setZoomedRange(null);
    zoomCacheRef.current.clear();
    const initial = initialQueryRef.current;
    if (initial?.timeSeries && initial.resolvedPeriod) {
      const key = zoomCacheKey(new Date(initial.resolvedPeriod.startTime), new Date(initial.resolvedPeriod.endTime));
      cacheZoomSnapshot(zoomCacheRef.current, key, initial, key);
      setQuery(initial);
    }
  }, []);

  useEffect(() => () => {
    zoomAbortRef.current?.abort();
    zoomRequestSeqRef.current += 1;
  }, []);

  useEffect(() => {
    if (!pendingCepQuery.current || !lookupsLoaded || !cepChartLink) return;
    pendingCepQuery.current = false;
    if (filteredTagOptions.some(option => option.id === cepChartLink.tagId)) {
      void runQuery();
    } else {
      setFilterValidationError("A tag deste gráfico não está disponível para o equipamento e a seção informados.");
    }
  });

  const handleSubmit = () => void runQuery();

  const selectedEquipment = filters.equipmentId
    ? equipmentMap.get(filters.equipmentId) ?? null
    : null;

  const isResultOutdated = useMemo(() => {
    if (!lastQueriedState || (!query.timeSeries && !query.boxPlotOnly)) return false;
    if (filters.equipmentId !== lastQueriedState.equipmentId) return true;
    if (filters.sectionId !== lastQueriedState.sectionId) return true;
    if (filters.analysisModel !== lastQueriedState.analysisModel) return true;
    if (JSON.stringify(filters.timePeriod) !== JSON.stringify(lastQueriedState.timePeriod)) return true;
    const currentTags = [...selectedTagIds].sort((a, b) => a - b);
    const prevTags = [...lastQueriedState.selectedTagIds].sort((a, b) => a - b);
    if (currentTags.length !== prevTags.length || currentTags.some((id, idx) => id !== prevTags[idx])) return true;
    if (filters.timeAnalysisRule !== lastQueriedState.timeAnalysisRule) return true;
    if (filters.mode !== lastQueriedState.mode) return true;
    if (filters.interval !== lastQueriedState.interval) return true;
    if (filters.resolutionMode !== lastQueriedState.resolutionMode) return true;
    if (filters.filtersEnabled !== lastQueriedState.filtersEnabled) return true;
    if (JSON.stringify(filters.filterConfiguration) !== JSON.stringify(lastQueriedState.filterConfiguration)) return true;
    if (JSON.stringify(dynamicFilters) !== JSON.stringify(lastQueriedState.dynamicFilters)) return true;
    if (JSON.stringify(comparison) !== JSON.stringify(lastQueriedState.comparison)) return true;
    return false;
  }, [
    filters.equipmentId,
    filters.sectionId,
    filters.analysisModel,
    filters.timePeriod,
    selectedTagIds,
    filters.timeAnalysisRule,
    filters.mode,
    filters.interval,
    filters.resolutionMode,
    filters.filtersEnabled,
    filters.filterConfiguration,
    dynamicFilters,
    comparison,
    lastQueriedState,
    Boolean(query.timeSeries),
  ]);

  const previousQueryContext = useMemo(() => {
    if (!lastQueriedState) return "";
    const parts: string[] = [lastQueriedState.equipmentTitle];
    if (lastQueriedState.sectionTitle) {
      parts.push(lastQueriedState.sectionTitle);
    }
    parts.push(lastQueriedState.analysisModel === "unit" ? "Base Unidade" : "Geral");
    const count = lastQueriedState.selectedTagIds.length;
    if (count > 0) {
      parts.push(`${count} ${count === 1 ? "tag" : "tags"}`);
    }
    return parts.join(" · ");
  }, [lastQueriedState]);

  const piConfigured = (selectedTagIds.length > 0 && queryTagIds.every((id) => id < 0)) || piHealth?.status !== "not_configured";

  const durationMs =
    query.finishedAt && query.startedAt ? query.finishedAt - query.startedAt : null;

  const resolvedForResult = query.resolvedPeriod;

  const initialBase = initialQueryRef.current ?? query;
  const initialExecution = initialBase.timeSeries?.query_execution ?? query.timeSeries?.query_execution;

  const isDifferentInstant = (a?: string | null, b?: string | null): boolean => {
    if (!a || !b) return false;
    const tA = new Date(a).getTime();
    const tB = new Date(b).getTime();
    if (Number.isNaN(tA) || Number.isNaN(tB)) return false;
    return tA !== tB;
  };

  const requestedEndIso = initialExecution?.requested_end ?? resolvedForResult?.endTime;
  const effectiveEndIso = initialExecution?.effective_end ?? (initialExecution?.requested_end ? initialBase.timeSeries?.end_time : undefined);
  const requestedStartIso = initialExecution?.requested_start ?? resolvedForResult?.startTime;
  const effectiveStartIso = initialExecution?.effective_start ?? (initialExecution?.requested_start ? initialBase.timeSeries?.start_time : undefined);

  const isPeriodAdjusted = Boolean(
    (initialExecution?.requested_end && initialExecution?.effective_end && isDifferentInstant(initialExecution.requested_end, initialExecution.effective_end)) ||
    (initialExecution?.requested_start && initialExecution?.effective_start && isDifferentInstant(initialExecution.requested_start, initialExecution.effective_start)) ||
    (initialExecution?.data_available_until && initialBase.timeSeries?.end_time && isDifferentInstant(resolvedForResult?.endTime, initialBase.timeSeries.end_time))
  );

  const effectiveStartDate: Date | null = useMemo(() => {
    if (effectiveStartIso && isPeriodAdjusted) {
      return new Date(effectiveStartIso);
    }
    if (resolvedForResult) {
      return new Date(resolvedForResult.startTime);
    }
    if (initialBase.timeSeries?.start_time) {
      return new Date(initialBase.timeSeries.start_time);
    }
    return null;
  }, [effectiveStartIso, isPeriodAdjusted, resolvedForResult, initialBase.timeSeries]);

  const effectiveEndDate: Date | null = useMemo(() => {
    if (effectiveEndIso && isPeriodAdjusted) {
      return new Date(effectiveEndIso);
    }
    if (resolvedForResult) {
      return new Date(resolvedForResult.endTime);
    }
    if (initialBase.timeSeries?.end_time) {
      return new Date(initialBase.timeSeries.end_time);
    }
    return null;
  }, [effectiveEndIso, isPeriodAdjusted, resolvedForResult, initialBase.timeSeries]);

  const effectiveStartLocal = useMemo(() => {
    return effectiveStartDate ? formatDateTimeLocal(effectiveStartDate, APPLICATION_TIMEZONE) : "—";
  }, [effectiveStartDate]);

  const effectiveEndLocal = useMemo(() => {
    return effectiveEndDate ? formatDateTimeLocal(effectiveEndDate, APPLICATION_TIMEZONE) : "—";
  }, [effectiveEndDate]);

  const requestedStartLocal = useMemo(() => {
    if (requestedStartIso) {
      return formatDateTimeLocal(requestedStartIso, APPLICATION_TIMEZONE);
    }
    return resolvedForResult ? formatDateTimeLocal(resolvedForResult.startTime, APPLICATION_TIMEZONE) : "—";
  }, [requestedStartIso, resolvedForResult]);

  const requestedEndLocal = useMemo(() => {
    if (requestedEndIso) {
      return formatDateTimeLocal(requestedEndIso, APPLICATION_TIMEZONE);
    }
    return resolvedForResult ? formatDateTimeLocal(resolvedForResult.endTime, APPLICATION_TIMEZONE) : "—";
  }, [requestedEndIso, resolvedForResult]);

  const baseStart = useMemo(
    () => effectiveStartDate ?? new Date(resolvedForResult?.startTime ?? 0),
    [effectiveStartDate, resolvedForResult?.startTime],
  );
  const baseEnd = useMemo(
    () => effectiveEndDate ?? new Date(resolvedForResult?.endTime ?? 0),
    [effectiveEndDate, resolvedForResult?.endTime],
  );

  const chartStart = zoomedRange ? zoomedRange.start : baseStart;
  const chartEnd = zoomedRange ? zoomedRange.end : baseEnd;
  const zoomedLabels = zoomedRange
    ? [
      formatDateTimeLocal(zoomedRange.start, APPLICATION_TIMEZONE),
      formatDateTimeLocal(zoomedRange.end, APPLICATION_TIMEZONE),
    ]
    : null;

  const boxPlotTargetTagIds = useMemo(() => {
    const baseIds = lastQueriedState?.selectedTagIds ?? selectedTagIds;
    return baseIds.filter((id) => !analysisHiddenTagIds.has(id));
  }, [lastQueriedState?.selectedTagIds, selectedTagIds, analysisHiddenTagIds]);

  useEffect(() => {
    if (
      !usesBoxPlot ||
      comparison.type !== "disabled" ||
      Boolean(query.unitAnalysis) ||
      query.loading ||
      !resolvedForResult ||
      boxPlotTargetTagIds.length === 0
    ) {
      boxPlotAbortRef.current?.abort();
      setBoxPlotLoading(false);
      if (!usesBoxPlot || comparison.type !== "disabled") {
        setBoxPlotData(null);
        setBoxPlotError(null);
      }
      return;
    }

    const startIso = baseStart.toISOString();
    const endIso = baseEnd.toISOString();
    if (Date.parse(startIso) >= Date.parse(endIso)) {
      return;
    }

    boxPlotAbortRef.current?.abort();
    const controller = new AbortController();
    boxPlotAbortRef.current = controller;
    const seq = ++boxPlotSeqRef.current;

    setBoxPlotLoading(true);
    setBoxPlotError(null);

    timeSeriesApi
      .boxplot(
        {
          tag_ids: boxPlotTargetTagIds,
          start_time: startIso,
          end_time: endIso,
          group_by: boxPlotGroupBy,
          ignore_bad_quality: filters.ignoreBadQuality,
          timezone: resolvedForResult.timezone || APPLICATION_TIMEZONE,
          section_id: filters.sectionId ?? undefined,
          analysis_filters:
            filters.sectionId && activeDynamicFilters.length > 0 ? activeDynamicFilters : undefined,
          quality_filter: activeBoxPlotQualityFilter,
          filter_rules: activeBoxPlotFilterRules.length > 0 ? activeBoxPlotFilterRules : undefined,
        },
        controller.signal,
      )
      .then((response) => {
        if (controller.signal.aborted || seq !== boxPlotSeqRef.current) return;
        setBoxPlotData(response);
        setBoxPlotLoading(false);
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted || seq !== boxPlotSeqRef.current) return;
        const message =
          error instanceof Error ? error.message : "Falha ao calcular Box Plot no servidor.";
        setBoxPlotError(message);
        setBoxPlotLoading(false);
      });

    return () => {
      controller.abort();
    };
  }, [
    usesBoxPlot,
    filters.ignoreBadQuality,
    filters.sectionId,
    comparison.type,
    query.unitAnalysis,
    query.loading,
    resolvedForResult,
    baseStart,
    baseEnd,
    boxPlotTargetTagIds,
    boxPlotGroupBy,
    activeDynamicFilters,
    activeBoxPlotQualityFilter,
    activeBoxPlotFilterRules,
  ]);

  const serverBoxPlotUnitGroups = useMemo(() => {
    if (!boxPlotData || boxPlotGroupBy !== "none") return [];
    const groups = new Map<string, { unit: string; items: ServerBoxPlotItem[] }>();
    for (const entry of boxPlotData.series) {
      if (entry.buckets.length === 0) continue;
      const unit = entry.unit?.trim() || "Sem unidade";
      const key = unit.toLocaleLowerCase("pt-BR");
      const item: ServerBoxPlotItem = {
        label: entry.tag_name,
        subtitle: entry.display_name,
        bucket: entry.buckets[0],
      };
      const existing = groups.get(key);
      if (existing) {
        existing.items.push(item);
      } else {
        groups.set(key, { unit, items: [item] });
      }
    }
    return Array.from(groups.values());
  }, [boxPlotData, boxPlotGroupBy]);

  const serverBoxPlotSeriesList = useMemo<BoxPlotSeries[]>(() => {
    if (!boxPlotData || boxPlotGroupBy === "none") return [];
    return boxPlotData.series.filter((entry) => entry.buckets.length > 0);
  }, [boxPlotData, boxPlotGroupBy]);

  const selectedSeriesInstanceId = visualRules.selectedSeriesInstanceId;
  const selectedPiTagForNorm = selectedSeriesInstanceId ? seriesToPiTag.get(selectedSeriesInstanceId) ?? null : null;

  const handleFiltersEnabledChange = useCallback((enabled: boolean) => {
    setFilters((prev) => ({ ...prev, filtersEnabled: enabled }));
    if (enabled && filters.analysisModel === "cyclic") {
      setShowCyclicFiltersModal(true);
    }
  }, [filters.analysisModel]);

  const cyclicLimitVariables = useMemo<CyclicLimitVariableOption[]>(() => {
    if (filters.analysisModel !== "cyclic") return [];

    if (numericChart && numericChart.series.length > 0) {
      return numericChart.series.map((s) => {
        const instanceId = s.seriesInstanceId ?? `tag:${s.tagId}`;
        const piTag = seriesToPiTag.get(instanceId) ?? piTagById.get(s.tagId);
        const axisIndex = s.yAxisIndex ?? 0;
        const axisUnit = numericChart.yAxisLabels[axisIndex] ?? s.unit ?? "";
        const axisText = `Eixo ${axisIndex + 1}${axisUnit ? ` (${axisUnit})` : ""}`;
        const lowerLimitTag = piTag?.lower_limit_tag?.trim() || null;
        const upperLimitTag = piTag?.upper_limit_tag?.trim() || null;
        const hasLimits = Boolean(lowerLimitTag || upperLimitTag);
        return {
          seriesInstanceId: instanceId,
          tagId: s.tagId,
          displayName: s.displayName || piTag?.display_name || `Tag ${s.tagId}`,
          unit: s.unit || piTag?.engineering_unit || undefined,
          axisIndex,
          axisText,
          lowerLimitTag,
          upperLimitTag,
          hasLimits,
        };
      });
    }

    const tagsById = new Map(tags.map((t) => [t.id, t]));
    const distinctUnits: string[] = [];
    return selectedTagIds.map((tagId) => {
      const tag = tagsById.get(tagId);
      const unit = tag?.engineering_unit?.trim() || (tag ? variableTypeMap.get(tag.variable_type_id)?.default_unit?.trim() : "") || "";
      let axisIndex = 0;
      if (unit) {
        let uIdx = distinctUnits.indexOf(unit);
        if (uIdx === -1) {
          distinctUnits.push(unit);
          uIdx = distinctUnits.length - 1;
        }
        axisIndex = uIdx;
      }
      const axisText = `Eixo ${axisIndex + 1}${unit ? ` (${unit})` : ""}`;
      const lowerLimitTag = tag?.lower_limit_tag?.trim() || null;
      const upperLimitTag = tag?.upper_limit_tag?.trim() || null;
      const hasLimits = Boolean(lowerLimitTag || upperLimitTag);
      return {
        seriesInstanceId: `tag:${tagId}`,
        tagId,
        displayName: tag?.display_name || `Tag ${tagId}`,
        unit: unit || undefined,
        axisIndex,
        axisText,
        lowerLimitTag,
        upperLimitTag,
        hasLimits,
      };
    });
  }, [filters.analysisModel, numericChart, seriesToPiTag, piTagById, tags, selectedTagIds, variableTypeMap]);

  const handleToggleCyclicLimitSeries = useCallback((instanceId: string, enabled: boolean) => {
    setCyclicLimitSelectedSeries((prev) => {
      const next = new Set(prev);
      if (enabled) {
        next.add(instanceId);
      } else {
        next.delete(instanceId);
      }
      return next;
    });
    if (enabled) {
      setVisualRules((current) => {
        const cfg = current.bySeries[instanceId] ?? EMPTY_VISUAL_CONFIGURATION(instanceId);
        if (cfg.normLimit?.enabled) return current;
        return {
          ...current,
          bySeries: {
            ...current.bySeries,
            [instanceId]: { ...cfg, normLimit: defaultNormLimitConfig() },
          },
        };
      });
    }
  }, []);

  const handleSelectAllCyclicLimits = useCallback(() => {
    const allWithLimits = cyclicLimitVariables
      .filter((v) => v.hasLimits)
      .map((v) => v.seriesInstanceId);
    setCyclicLimitSelectedSeries(new Set(allWithLimits));
    for (const id of allWithLimits) {
      setVisualRules((current) => {
        const cfg = current.bySeries[id] ?? EMPTY_VISUAL_CONFIGURATION(id);
        if (cfg.normLimit?.enabled) return current;
        return {
          ...current,
          bySeries: {
            ...current.bySeries,
            [id]: { ...cfg, normLimit: defaultNormLimitConfig() },
          },
        };
      });
    }
  }, [cyclicLimitVariables]);

  const handleClearAllCyclicLimits = useCallback(() => {
    setCyclicLimitSelectedSeries(new Set());
  }, []);

  const cyclicNormEnabledList = useMemo(() => {
    if (filters.analysisModel !== "cyclic" || !filters.filtersEnabled || !cyclicLimitsEnabled) {
      return [];
    }
    const list: string[] = [];
    for (const instanceId of cyclicLimitSelectedSeries) {
      if (seriesToPiTag.has(instanceId)) {
        list.push(instanceId);
      }
    }
    return list.sort();
  }, [filters.analysisModel, filters.filtersEnabled, cyclicLimitsEnabled, cyclicLimitSelectedSeries, seriesToPiTag]);

  const normEnabledSeriesKey = useMemo(() => {
    if (!visualRules.enabled) return "";
    const list: string[] = [];
    for (const [instanceId, cfg] of Object.entries(visualRules.bySeries)) {
      if (cfg.normLimit?.enabled && seriesToPiTag.has(instanceId)) list.push(instanceId);
    }
    return list.sort().join(",");
  }, [visualRules.enabled, visualRules.bySeries, seriesToPiTag]);

  // Conjunto final de séries com limites de norma ativos.
  const effectiveNormEnabledKey = useMemo(() => {
    if (filters.analysisModel === "unit" && filters.timeAnalysisRule === "OOC") {
      return "";
    }
    if (filters.analysisModel === "cyclic") {
      const set = new Set<string>();
      if (filters.filtersEnabled && cyclicLimitsEnabled) {
        for (const id of cyclicNormEnabledList) set.add(id);
      }
      if (normEnabledSeriesKey) {
        for (const id of normEnabledSeriesKey.split(",").filter(Boolean)) set.add(id);
      }
      return Array.from(set).sort().join(",");
    }
    return normEnabledSeriesKey;
  }, [filters.analysisModel, filters.timeAnalysisRule, cyclicNormEnabledList, filters.filtersEnabled, cyclicLimitsEnabled, normEnabledSeriesKey]);

  const effectiveNormEnabledSeries = useMemo(() => {
    if ((filters.analysisModel === "unit" && filters.timeAnalysisRule === "OOC") || !effectiveNormEnabledKey) return new Set<string>();
    const valid = effectiveNormEnabledKey
      .split(",")
      .filter((id) => seriesToPiTag.has(id) && numericChart?.series.some((s) => (s.seriesInstanceId ?? `tag:${s.tagId}`) === id));
    return new Set<string>(valid);
  }, [effectiveNormEnabledKey, filters.analysisModel, filters.timeAnalysisRule, seriesToPiTag, numericChart]);

  // Constrói a série da UM a partir do chartTimeSeries original somente quando
  // a tag da UM estiver explicitamente marcada/selecionada pelo usuário em selectedTagIds.
  const unitContext = query.unitAnalysis;
  const isUmSelected = useMemo(() => {
    if (analysisTagIds.um === null) return false;
    return selectedTagIds.includes(analysisTagIds.um);
  }, [analysisTagIds.um, selectedTagIds]);

  const umChartSeries: UmChartSeries | null = useMemo(() => {
    if (query.unitAnalysis || filters.analysisModel === "unit" || !isUmSelected || !chartTimeSeries || analysisTagIds.um === null) return null;
    const umTimeSeries = chartTimeSeries.series.find((series) => series.tag_id === analysisTagIds.um);
    if (!umTimeSeries) return null;
    const color = "#0288d1";
    const endIso = new Date(chartEnd.getTime() + 1).toISOString();
    return buildUmChartSeries({
      seriesInstanceId: umTimeSeries.series_instance_id ?? `tag:${umTimeSeries.tag_id}`,
      tagId: umTimeSeries.tag_id,
      tagName: umTimeSeries.tag_name,
      displayName: `UM (${umTimeSeries.tag_name})`,
      unit: umTimeSeries.unit,
      color,
      points: umTimeSeries.points.map((point) => ({
        timestamp: point.timestamp,
        value: point.value,
        good: point.good,
        questionable: point.questionable,
        substituted: point.substituted,
      })),
      endTimeIso: endIso,
    });
  }, [isUmSelected, chartTimeSeries, analysisTagIds.um, chartEnd, query.unitAnalysis, filters.analysisModel]);

  const handleAddNormLimit = useCallback((seriesInstanceId: string) => {
    setVisualRules((current) => {
      const cfg = current.bySeries[seriesInstanceId] ?? EMPTY_VISUAL_CONFIGURATION(seriesInstanceId);
      if (cfg.normLimit?.enabled) return current;
      return {
        ...current,
        bySeries: {
          ...current.bySeries,
          [seriesInstanceId]: { ...cfg, normLimit: defaultNormLimitConfig() },
        },
      };
    });
  }, []);

  const handleRemoveNormLimit = useCallback((seriesInstanceId: string) => {
    setVisualRules((current) => {
      const cfg = current.bySeries[seriesInstanceId];
      if (!cfg) return current;
      const nextCfg: typeof cfg = { ...cfg, normLimit: null };
      return {
        ...current,
        bySeries: { ...current.bySeries, [seriesInstanceId]: nextCfg },
      };
    });
    setRawNormResponses((current) => {
      if (!(seriesInstanceId in current)) return current;
      const { [seriesInstanceId]: _drop, ...rest } = current;
      return rest;
    });
    setNormLimitErrors((current) => {
      const { [seriesInstanceId]: _drop, ...rest } = current;
      return rest;
    });
  }, []);

  const normStartTimeIso = chartStart.toISOString();
  const requestedNormEndTimeIso = chartEnd.toISOString();
  const normEndTimeIso = effectiveNormLimitEnd(
    requestedNormEndTimeIso,
    query.timeSeries?.query_execution?.effective_end,
    query.timeSeries?.query_execution?.data_available_until,
  ) || requestedNormEndTimeIso;
  const effectiveNormQuery = useMemo(() => {
    if (!resolvedForResult || !query.timeSeries || !effectiveNormEnabledKey) {
      return {
        key: "",
        startTimeIso: "",
        endTimeIso: "",
        mode: "recorded" as const,
        interval: undefined,
        items: [] as Array<{
          instanceId: string;
          tagId: number;
          displayName: string;
          cacheKey: string;
        }>,
      };
    }

    const startTimeIso = normStartTimeIso;
    const endTimeIso = normEndTimeIso;
    const interval = (filters.mode as string) === "interpolated" ? filters.interval : undefined;
    const sortedIds = effectiveNormEnabledKey.split(",").filter(Boolean);
    const hasUsableWindow = Date.parse(endTimeIso) > Date.parse(startTimeIso);

    const items = (hasUsableWindow ? sortedIds : [])
      .map((instanceId) => {
        const piTag = seriesToPiTag.get(instanceId);
        const tagId = piTag?.id ?? 0;
        const lowerRef = piTag?.lower_limit_tag ?? "";
        const upperRef = piTag?.upper_limit_tag ?? "";
        const cacheKey = `${filters.analysisModel}|${tagId}|${lowerRef}|${upperRef}|${startTimeIso}|${endTimeIso}|${filters.mode}|${interval ?? ""}`;
        return {
          instanceId,
          tagId,
          displayName: piTag?.display_name ?? instanceId,
          cacheKey,
        };
      })
      .filter((item) => {
        const tag = seriesToPiTag.get(item.instanceId);
        return item.tagId > 0 && Boolean(tag?.lower_limit_tag?.trim() || tag?.upper_limit_tag?.trim());
      });

    const key =
      `${filters.mode}|${interval ?? ""}|${startTimeIso}|${endTimeIso}|` +
      items.map((it) => `${it.instanceId}:${it.cacheKey}`).join(";");

    return {
      key,
      startTimeIso,
      endTimeIso,
      mode: "recorded" as const,
      interval,
      items,
    };
  }, [
    resolvedForResult,
    effectiveNormEnabledKey,
    seriesToPiTag,
    normStartTimeIso,
    normEndTimeIso,
    Boolean(query.timeSeries),
    query.timeSeries?.query_execution?.effective_end,
    query.timeSeries?.query_execution?.data_available_until,
    filters.analysisModel,
    filters.mode,
  ]);

  useEffect(() => () => {
    for (const request of normLimitRequestControllersRef.current.values()) request.abort();
    normLimitRequestControllersRef.current.clear();
    normLimitInFlightRef.current.clear();
  }, []);

  useEffect(() => {
    normLimitAbortRef.current?.abort();
    const wanted = new Set(effectiveNormQuery.items.map((item) => item.cacheKey));
    for (const [key, request] of normLimitRequestControllersRef.current) {
      if (!wanted.has(key)) {
        request.abort();
        normLimitRequestControllersRef.current.delete(key);
        normLimitInFlightRef.current.delete(key);
      }
    }
    if (!effectiveNormQuery.key || effectiveNormQuery.items.length === 0) {
      setRawNormResponses((prev) => (Object.keys(prev).length === 0 ? prev : {}));
      setNormLimitErrors((prev) => (Object.keys(prev).length === 0 ? prev : {}));
      setNormLimitLoading((prev) => (Object.keys(prev).length === 0 ? prev : {}));
      return;
    }

    const currentKey = effectiveNormQuery.key;
    activeNormContextKeyRef.current = currentKey;

    const controller = new AbortController();
    normLimitAbortRef.current = controller;

    const loadingMap: Record<string, boolean> = {};
    for (const item of effectiveNormQuery.items) {
      if (!normLimitCacheRef.current.has(item.cacheKey)) {
        loadingMap[item.instanceId] = true;
      }
    }
    setNormLimitLoading(loadingMap);

    void (async () => {
      try {
        const nextData: Record<string, { tag: PiTag; response: PiTagNormLimitsResponse }> = {};
        const nextErrors: Record<string, string> = {};

        await Promise.all(
          effectiveNormQuery.items.map(async (item) => {
            if (controller.signal.aborted || activeNormContextKeyRef.current !== currentKey) {
              return;
            }
            try {
              let response: PiTagNormLimitsResponse | undefined = normLimitCacheRef.current.get(item.cacheKey);
              if (!response) {
                let inFlight = normLimitInFlightRef.current.get(item.cacheKey);
                if (!inFlight) {
                  const requestController = new AbortController();
                  normLimitRequestControllersRef.current.set(item.cacheKey, requestController);
                  inFlight = piTagsApi
                    .getNormLimits(
                      item.tagId,
                      {
                        start_time: effectiveNormQuery.startTimeIso,
                        end_time: effectiveNormQuery.endTimeIso,
                        mode: effectiveNormQuery.mode,
                        interval: effectiveNormQuery.interval,
                      },
                      requestController.signal,
                    )
                    .then((res) => {
                      if (requestController.signal.aborted) throw new DOMException("Consulta cancelada", "AbortError");
                      const cache = normLimitCacheRef.current;
                      if (cache.has(item.cacheKey)) {
                        cache.delete(item.cacheKey);
                      } else if (cache.size >= NORM_LIMIT_CACHE_LIMIT) {
                        const oldestKey = cache.keys().next().value;
                        if (oldestKey !== undefined) cache.delete(oldestKey);
                      }
                      cache.set(item.cacheKey, res);
                      return res;
                    })
                    .finally(() => {
                      if (normLimitRequestControllersRef.current.get(item.cacheKey) === requestController) {
                        normLimitRequestControllersRef.current.delete(item.cacheKey);
                        normLimitInFlightRef.current.delete(item.cacheKey);
                      }
                    });
                  normLimitInFlightRef.current.set(item.cacheKey, inFlight);
                }
                response = await inFlight;
              }

              if (controller.signal.aborted || activeNormContextKeyRef.current !== currentKey) {
                return;
              }

              const tag = seriesToPiTag.get(item.instanceId);
              if (tag) {
                nextData[item.instanceId] = { tag, response };
              }
              if (response.errors?.length) {
                nextErrors[item.instanceId] = `${item.displayName}: ${response.errors.join(" ")}`;
              }
            } catch (err) {
              if (controller.signal.aborted || activeNormContextKeyRef.current !== currentKey) {
                return;
              }
              nextErrors[item.instanceId] = `${item.displayName}: ${normLimitErrorMessage(err)
                }`;
            }
          }),
        );

        if (controller.signal.aborted || activeNormContextKeyRef.current !== currentKey) {
          return;
        }

        setRawNormResponses(nextData);
        setNormLimitErrors(nextErrors);
        setNormLimitLoading({});
      } catch {
        // already handled per-entry
      }
    })();

    return () => {
      controller.abort();
    };
  }, [effectiveNormQuery, seriesToPiTag]);

  const normLimitSeries = useMemo<NormLimitSeries[]>(() => {
    if (effectiveNormEnabledSeries.size === 0) return [];
    const out: NormLimitSeries[] = [];
    for (const instanceId of effectiveNormEnabledSeries) {
      const entry = rawNormResponses[instanceId];
      if (!entry) continue;
      const { tag, response } = entry;
      const cfg = visualRules.bySeries[instanceId];
      const configNorm = cfg?.normLimit ?? defaultNormLimitConfig();
      const targetSeries = numericChart?.series.find(
        (s) => (s.seriesInstanceId ?? `tag:${s.tagId}`) === instanceId,
      );
      if (!targetSeries) continue;
      const yAxisIndex = targetSeries.yAxisIndex ?? 0;
      out.push(
        buildNormLimitSeries({
          seriesInstanceId: instanceId,
          tagName: tag.pi_tag_name,
          mainDisplayName: tag.display_name,
          lowerTagName: response.lower.tag_name ?? tag.lower_limit_tag ?? null,
          upperTagName: response.upper.tag_name ?? tag.upper_limit_tag ?? null,
          yAxisIndex,
          lineStyle: configNorm.lineStyle,
          width: configNorm.width,
          lowerColor: configNorm.lowerColor,
          upperColor: configNorm.upperColor,
          lowerPoints: response.lower.points,
          upperPoints: response.upper.points,
          lowerCoverageGaps: response.lower.coverage_gaps,
          upperCoverageGaps: response.upper.coverage_gaps,
          startTimeIso: chartStart.toISOString(),
          endTimeIso: chartEnd.toISOString(),
        }),
      );
    }
    return out;
  }, [
    effectiveNormEnabledSeries,
    rawNormResponses,
    visualRules.bySeries,
    numericChart,
    chartStart,
    chartEnd,
  ]);

  const normLimitRuntime = useMemo(() => {
    const map: Record<
      string,
      {
        status: "idle" | "loading" | "ready" | "error";
        error: string | null;
        lowerTagName: string | null;
        upperTagName: string | null;
      }
    > = {};
    for (const s of normLimitSeries) {
      map[s.seriesInstanceId] = { status: "ready", error: null, lowerTagName: s.tagName, upperTagName: s.tagName };
    }
    for (const [instanceId, message] of Object.entries(normLimitErrors)) {
      const existing = map[instanceId] ?? {
        status: "error" as const,
        error: null,
        lowerTagName: null,
        upperTagName: null,
      };
      map[instanceId] = { ...existing, status: "error", error: message };
    }
    for (const [instanceId, loading] of Object.entries(normLimitLoading)) {
      if (loading && !map[instanceId]) {
        map[instanceId] = { status: "loading", error: null, lowerTagName: null, upperTagName: null };
      }
    }
    return map;
  }, [normLimitSeries, normLimitErrors, normLimitLoading]);

  const displayedNormLimitSeries = normLimitSeries;

  const allPimsTagLimits = useMemo(() => {
    return [];
  }, [visualRules]);

  useEffect(() => {
    // Pims-tag legacy limits were replaced by norm limits; nothing to resolve here.
    if (allPimsTagLimits.length === 0) {
      limitAbortRef.current?.abort();
      setResolvedLimitSeries([]);
    }
  }, [allPimsTagLimits]);

  const equipmentTitle = selectedEquipment?.code ?? "Máquina";
  const chartEquipmentTitle = isResultOutdated && lastQueriedState ? lastQueriedState.equipmentTitle : equipmentTitle;
  const boxPlotExportData =
    query.boxPlotOnly && !boxPlotLoading && !boxPlotError && !isResultOutdated &&
    boxPlotData && boxPlotData.query_execution.total_samples > 0
      ? boxPlotData
      : null;
  const xlsxTargetSeries = filteredTimeSeries ?? query.timeSeries;

  const handleCompleteExport = async (format: "csv" | "xlsx") => {
    if (!query.resolvedPeriod || selectedTagIds.length === 0) return;
    const label = format === "csv" ? "CSV" : "Excel";
    const setLoading = format === "csv" ? setCsvCompleteLoading : setXlsxCompleteLoading;
    setLoading(true);
    setExportError(null);
    try {
      const params = {
        tag_ids: boxPlotExportData ? boxPlotTargetTagIds : selectedTagIds,
        start_time: boxPlotExportData?.start_time ?? query.resolvedPeriod.startTime,
        end_time: boxPlotExportData?.end_time ?? query.resolvedPeriod.endTime,
        mode: "recorded" as const,
        section_id: filters.sectionId ?? undefined,
        analysis_filters: filters.sectionId && activeDynamicFilters.length > 0 ? activeDynamicFilters : undefined,
        filter_rules: activeBoxPlotFilterRules.length > 0 ? activeBoxPlotFilterRules : undefined,
        quality_filter: activeBoxPlotQualityFilter,
        timezone: boxPlotExportData?.timezone ?? APPLICATION_TIMEZONE,
        ignore_bad_quality: filters.ignoreBadQuality,
      };
      const response = format === "csv"
        ? await timeSeriesApi.exportCsv({ ...params, layout: boxPlotExportData ? "long" : undefined })
        : await timeSeriesApi.exportXlsx(params);
      if (!response.ok) {
        const failure = await response.json().catch(() => null);
        const message = failure?.error?.message ?? failure?.detail;
        setExportError(typeof message === "string" && message
          ? message
          : `Falha ao baixar o ${label} (HTTP ${response.status}). Tente novamente.`);
        return;
      }
      downloadBlob(await response.blob(), `exportacao_completa_pi.${format}`);
    } catch {
      setExportError(`Não foi possível baixar o ${label}. Tente novamente.`);
    } finally {
      setLoading(false);
    }
  };

  const errorByTagId = useMemo(() => {
    const map = new Map<number, { code: string; message: string }>();
    for (const entry of query.errorPerSeries) {
      map.set(entry.tag_id, { code: entry.code, message: entry.message });
    }
    return map;
  }, [query.errorPerSeries]);

  return (
    <div data-testid="data-visualization-page">
      <PageHeader
        title="Visualização de Dados"
        subtitle="Dados históricos do TimescaleDB"
        toolbar
        center={
          <VisualConfigurationsPanel
            document={visualConfigurationDocument}
            onOpen={openVisualConfiguration}
            hideDraftStatus
          />
        }
        actions={
          <div className="d-flex flex-wrap gap-2 align-items-center">
            <Button
              variant="primary"
              size="sm"
              className="btn-piad-primary"
              onClick={handleSubmit}
              disabled={query.loading || boxPlotLoading || Boolean(periodPreview.error) || (filters.analysisModel !== "unit" && filters.analysisModel !== "cyclic")}
              data-testid="filters-submit-top"
            >
              <i className="bi bi-search me-1" /> {query.loading || boxPlotLoading ? "Consultando..." : "Consultar"}
            </Button>
            <Button
              variant="outline-primary"
              size="sm"
              onClick={() => query.timeSeries && downloadWideTimeSeriesCsv(query.timeSeries, "original", APPLICATION_TIMEZONE)}
              disabled={Boolean(query.unitAnalysis) || !query.timeSeries || query.timeSeries.series.length === 0}
              title={query.unitAnalysis ? "Os segmentos agregados por UM não são medições PI originais." : undefined}
              data-testid="download-csv"
            >
              <i className="bi bi-filetype-csv me-1" /> Baixar CSV original
            </Button>
            <Button
              variant="outline-success"
              size="sm"
              onClick={() => {
                if (boxPlotExportData) {
                  void handleCompleteExport("csv");
                  return;
                }
                if (filteredTimeSeries) {
                  setExportError(null);
                  const csv = filteredTimeSeries.query_execution?.strategy === "timescaledb_recorded"
                    ? buildTimeSeriesCsv(filteredTimeSeries)
                    : buildWideTimeSeriesCsv(filteredTimeSeries, APPLICATION_TIMEZONE);
                  const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
                  downloadBlob(blob, buildCsvFilename(filteredTimeSeries, "filtrado").replace("pi-analytics-data", "dados_pi_filtrados"));
                }
              }}
              disabled={Boolean(query.unitAnalysis) || csvCompleteLoading || xlsxCompleteLoading || (!boxPlotExportData && !filteredTimeSeries?.series.length)}
              data-testid="download-csv-filtered"
            >
              <i className="bi bi-filetype-csv me-1" /> {csvCompleteLoading ? "Gerando CSV..." : "Baixar CSV filtrado"}
            </Button>
            <Button
              variant="outline-success"
              size="sm"
              onClick={() => {
                if (boxPlotExportData) {
                  void handleCompleteExport("xlsx");
                } else if (xlsxTargetSeries) {
                  setExportError(null);
                  downloadTimeSeriesXlsx(xlsxTargetSeries, filteredTimeSeries ? "filtrado" : "original", APPLICATION_TIMEZONE);
                }
              }}
              disabled={Boolean(query.unitAnalysis) || csvCompleteLoading || xlsxCompleteLoading || (!boxPlotExportData && !xlsxTargetSeries?.series.length)}
              data-testid="download-xlsx-filtered"
            >
              <i className="bi bi-file-earmark-excel me-1" /> {xlsxCompleteLoading ? "Gerando Excel..." : "Baixar Excel (.xlsx)"}
            </Button>
          </div>
        }
      />

      {exportError ? (
        <Alert variant="danger" dismissible onClose={() => setExportError(null)}>
          {exportError}
        </Alert>
      ) : null}

      {lookupError ? (
        <Alert variant="warning" className="mb-3">
          Falha ao carregar catalogos: {lookupError}
        </Alert>
      ) : null}

      <Row className="g-3">
        <Col xs={12} lg={4} xl={3}>
          <Card className="piad-card">
            <Card.Body>
              <DataFiltersPanel
                equipmentOptions={equipmentOptions}
                sectionOptions={sectionOptions}
                variableTypeOptions={variableTypeOptions}
                tagOptions={filteredTagOptions}
                selectedEquipmentId={filters.equipmentId}
                onEquipmentChange={handleEquipmentChange}

                selectedSectionId={filters.sectionId}
                onSectionChange={handleSectionChange}
                selectedVariableTypeId={filters.variableTypeId}
                onVariableTypeChange={handleVariableTypeChange}
                selectedTagIds={selectedTagIds}
                onTagsChange={ids => startTransition(() => handleTagsChange(ids))}
                timePeriod={filters.timePeriod}
                onTimePeriodChange={(timePeriod) => setFilters((prev) => ({ ...prev, timePeriod }))}
                timePeriodError={periodPreview.error}
                timePeriodSummary={
                  query.resolvedPeriod && !isResultOutdated
                    ? formatResolvedTimePeriod(query.resolvedPeriod)
                    : periodPreview.resolved
                      ? formatResolvedTimePeriod(periodPreview.resolved)
                      : null
                }
                tagSelectRef={tagSelectRef}
                filtersEnabled={filters.filtersEnabled}
                onFiltersEnabledChange={handleFiltersEnabledChange}
                onOpenCyclicFiltersModal={() => setShowCyclicFiltersModal(true)}
                isCyclicModalOpen={showCyclicFiltersModal}
                analysisModel={filters.analysisModel}
                onAnalysisModelChange={handleAnalysisModelChange}
                timeAnalysisRule={filters.timeAnalysisRule}
                onTimeAnalysisRuleChange={handleTimeAnalysisRuleChange}
                metricConfigurationState={metricConfiguration}
                onMetricConfigurationChange={setMetricConfiguration}
                metricSeriesOptions={metricSeriesOptions}
                mode={filters.mode}
                onModeChange={(mode) => setFilters((prev) => ({ ...prev, mode }))}
                interval={filters.interval}
                onIntervalChange={(value) => setFilters((prev) => ({ ...prev, interval: value }))}
                resolutionMode={filters.resolutionMode}
                onResolutionModeChange={(value) => setFilters((prev) => ({ ...prev, resolutionMode: value }))}
                onCancel={handleCancel}
                csvCompleteLoading={csvCompleteLoading}
                xlsxCompleteLoading={xlsxCompleteLoading}
                hasActiveFilters={
                  activeBoxPlotFilterRules.length > 0 ||
                  Boolean(activeBoxPlotQualityFilter) ||
                  (Boolean(filters.sectionId) && activeDynamicFilters.length > 0)
                }
                onCsvComplete={() => void handleCompleteExport("csv")}
                onXlsxComplete={() => void handleCompleteExport("xlsx")}
                visualization={filters.visualization}
                onVisualizationChange={(visualization) => {
                  setFilters((prev) => ({ ...prev, visualization }));
                  if (query.boxPlotOnly && !isBoxPlotVisualization(visualization)) void runQuery(visualization);
                }}
                seriesConfiguration={
                  <SeriesAssignmentsPanel
                    assignments={seriesAssignments}
                    tags={seriesConfigurationTags}
                    showScatter={filters.visualization === "scatter"}
                    automaticUnitAxes={filters.analysisModel === "unit"}
                    errors={filters.visualization === "scatter" ? assignmentValidation.scatterErrors : []}
                    onMove={(tagId, direction) =>
                      setSeriesAssignments((current) => moveAssignment(current, tagId, direction))
                    }
                    onLineAxisChange={(tagId, axis: SeriesAxis) =>
                      setSeriesAssignments((current) => setLineAxis(current, tagId, axis))
                    }
                    onScatterAxisChange={(role, tagId) => {
                      scatterInitializedRef.current = true;
                      setSeriesAssignments((current) => setScatterAxis(current, role, tagId));
                    }}
                  />
                }
                visualConfiguration={
                  <VisualRulesPanel
                    state={visualRules}
                    series={visualSeriesOptions}
                    onChange={setVisualRules}
                    onAddNormLimit={handleAddNormLimit}
                    onRemoveNormLimit={handleRemoveNormLimit}
                    normLimits={normLimitRuntime}
                    selectedPiTag={
                      selectedPiTagForNorm
                        ? {
                          id: selectedPiTagForNorm.id,
                          lowerLimitTag: selectedPiTagForNorm.lower_limit_tag ?? null,
                          upperLimitTag: selectedPiTagForNorm.upper_limit_tag ?? null,
                        }
                        : null
                    }
                  />
                }
                metricConfiguration={
                  filters.analysisModel === "unit" ? (
                    <div className="small text-muted">
                      As estatísticas por UM são apresentadas no gráfico. Para alterar os filtros, execute novamente a análise.
                    </div>
                  ) : null
                }
                advancedFilters={
                  <AdvancedFiltersPanel
                    initialExpanded={false}
                    configuration={filters.filterConfiguration}
                    enabled={filters.filtersEnabled}
                    tagOptions={advancedFilterTagOptions}
                    summary={filterResult?.summary ?? null}
                    ruleResults={filterResult?.ruleResults ?? []}
                    hasData={query.timeSeries !== null}
                    onChange={handleFilterConfigurationChange}
                    analysisTags={extraAnalysisTags}
                    conflictedVariables={conflictedVariables}
                    dynamicFilters={dynamicFilters}
                    onDynamicFilterChange={setDynamicFilters}
                  />
                }
                comparisonConfiguration={
                  <ComparisonPanel
                    type={comparison.type}
                    onTypeChange={(type) => setComparison((current) => ({ ...current, type, contextBTagIds: [] }))}
                    contextBEquipmentId={comparison.contextBEquipmentId}
                    onContextBEquipmentChange={(contextBEquipmentId) => setComparison((current) => ({ ...current, contextBEquipmentId, contextBTagIds: [] }))}
                    contextBCategoryId={comparison.contextBCategoryId}
                    onContextBCategoryChange={(contextBCategoryId) => setComparison((current) => ({ ...current, contextBCategoryId, contextBTagIds: [] }))}
                    contextBTagIds={comparison.contextBTagIds}
                    onContextBTagsChange={(contextBTagIds) => setComparison((current) => ({ ...current, contextBTagIds }))}
                    contextBStart={comparison.contextBStart}
                    contextBEnd={comparison.contextBEnd}
                    onContextBStartChange={(contextBStart) => setComparison((current) => ({ ...current, contextBStart }))}
                    onContextBEndChange={(contextBEnd) => setComparison((current) => ({ ...current, contextBEnd }))}
                    equipmentOptions={equipmentOptions}
                    categoryOptions={variableTypeOptions}
                    tagOptions={tagOptions}
                  />
                }
                piConfigured={piConfigured}
                onClear={handleClear}
                onSubmit={handleSubmit}
                submitting={query.loading || boxPlotLoading}
                cancelling={cancelling}
                errorMessage={filterValidationError}
              />
            </Card.Body>
          </Card>
        </Col>
        <Col xs={12} lg={8} xl={9}>
          <Card className="piad-card mb-3">
            <Card.Body ref={chartContainerRef}>
              {isResultOutdated && lastQueriedState ? (
                <Alert variant="warning" data-testid="outdated-result-warning" className="py-2 mb-3">
                  <div className="fw-semibold">Resultado da consulta anterior ({previousQueryContext})</div>
                  <div>
                    Os parâmetros foram alterados. Os dados e indicadores exibidos pertencem à consulta anterior. Clique em <strong>Consultar</strong> para atualizar a visualização.
                  </div>
                </Alert>
              ) : null}
              {query.timeSeries?.query_execution?.data_available_until && isPeriodAdjusted ? (
                <Alert variant="info" data-testid="data-available-until">
                  O período solicitado foi ajustado até o limite dos dados disponíveis ({formatDateTimeLocal(query.timeSeries.query_execution.data_available_until, APPLICATION_TIMEZONE)}). Intervalo efetivo: {effectiveStartLocal} até {effectiveEndLocal}.
                </Alert>
              ) : null}
              {zoomQuery.errorMessage && query.timeSeries ? (
                <Alert variant="warning" data-testid="zoom-coverage-error">
                  <div className="fw-semibold mb-1">Detalhamento do zoom indisponível</div>
                  <div>{zoomQuery.errorMessage}</div>
                  {zoomQuery.errorDetails?.requested_period ? (
                    <div className="small mt-1">
                      Janela solicitada: {new Date(zoomQuery.errorDetails.requested_period.start).toLocaleString("pt-BR", { timeZone: APPLICATION_TIMEZONE })} até {new Date(zoomQuery.errorDetails.requested_period.end).toLocaleString("pt-BR", { timeZone: APPLICATION_TIMEZONE })}
                    </div>
                  ) : null}
                  {zoomQuery.errorDetails?.reload_available && user?.role === "superadmin" ? (
                    <Button
                      variant="warning"
                      size="sm"
                      className="mt-2"
                      onClick={() => openHistoricalReload(zoomQuery.errorDetails)}
                      data-testid="zoom-historical-reload-button"
                    >
                      Recarregar período
                    </Button>
                  ) : zoomQuery.errorDetails?.reload_available ? (
                    <div className="small mt-2">A cobertura precisa ser carregada por um administrador.</div>
                  ) : null}
                </Alert>
              ) : null}
              {query.loading ? (
                <div className="piad-loading" data-testid="chart-loading">
                  <span className="spinner-border spinner-border-sm me-2" /> {filters.analysisModel === "unit" ? "Calculando agregados por UM..." : "Carregando serie temporal..."}
                </div>
              ) : query.errorMessage ? (
                <Alert variant="danger" className="mb-0" data-testid="chart-error">
                  <div className="fw-semibold mb-1">Falha na consulta</div>
                  <div>{query.errorMessage}</div>
                  {query.errorDetails?.mode || query.errorDetails?.resolution ? (
                    <div className="small mt-2">
                      Modo: {query.errorDetails.mode ?? filters.mode} · Resolução: {query.errorDetails.resolution ?? "automática"}
                    </div>
                  ) : null}
                  {query.errorDetails?.requested_period ? (
                    <div className="small">
                      Período: {new Date(query.errorDetails.requested_period.start).toLocaleString("pt-BR", { timeZone: APPLICATION_TIMEZONE })} até {new Date(query.errorDetails.requested_period.end).toLocaleString("pt-BR", { timeZone: APPLICATION_TIMEZONE })}
                    </div>
                  ) : null}
                  {query.errorDetails?.data_available_until ? (
                    <div className="small">Dados disponíveis até: {new Date(query.errorDetails.data_available_until).toLocaleString("pt-BR", { timeZone: APPLICATION_TIMEZONE })}</div>
                  ) : null}
                  {query.errorDetails?.reload_available && user?.role === "superadmin" ? (
                    <Button variant="warning" size="sm" className="mt-2 me-2" onClick={() => openHistoricalReload()} data-testid="historical-reload-button">
                      Recarregar período
                    </Button>
                  ) : query.errorDetails?.reload_available ? (
                    <div className="small mt-2">A cobertura precisa ser carregada por um administrador.</div>
                  ) : null}
                  <Button
                    variant="outline-danger"
                    size="sm"
                    className="mt-2"
                    onClick={() => void runQuery()}
                  >
                    Tentar novamente
                  </Button>
                </Alert>
              ) : !query.timeSeries && !query.boxPlotOnly ? (
                <div className="piad-empty" data-testid="chart-empty">
                  <i className="bi bi-graph-up" aria-hidden="true" />
                  <h5 className="mt-3">Selecione os filtros e clique em Consultar</h5>
                  <p className="mb-0">
                    O grafico sera gerado a partir dos valores retornados pelo PI Web API.
                    Os horários são configurados em America/Sao_Paulo e enviados ao
                    backend como instantes UTC.
                  </p>
                </div>
              ) : chartGroups || query.boxPlotOnly ? (
                <div data-testid="chart-groups" className="position-relative">
                  {query.unitAnalysis && !isProductionUnitRule(filters.timeAnalysisRule) ? (
                    <Alert variant="warning">Base Unidade oferece Média, Mínimo, Máximo e OOC. A regra selecionada não possui agregado por UM.</Alert>
                  ) : null}
                  {query.unitAnalysis?.segments.some((segment) => segment.variables.some((item) => selectedTagIds.includes(item.tag_id) && item.tag_id !== query.unitAnalysis?.um_tag_id && item.data_type !== "NUMERIC")) ? (
                    <Alert variant="info">Média, Mínimo e Máximo são exibidos apenas para variáveis numéricas. Tags STRING e DIGITAL não possuem esses agregados numéricos.</Alert>
                  ) : null}
                  {numericChart &&
                    (query.unitAnalysis || (filters.visualization !== "histogram" &&
                      !usesBoxPlot &&
                      filters.visualization !== "scatter" &&
                      filters.visualization !== "bars" &&
                      filters.visualization !== "singleValue")) ? (
                    <div
                      className={showBothCharts ? "mb-4" : undefined}
                      data-testid="numeric-chart"
                    >
                      {showBothCharts ? (
                        <h5 className="mb-2">Séries numéricas</h5>
                      ) : null}
                      {Object.keys(normLimitErrors).length > 0 ? (
                        <Alert variant="warning" className="py-2 mb-2" data-testid="limit-errors">
                          <div className="fw-semibold mb-1">Limites com problema</div>
                          <ul className="mb-0 ps-3">
                            {Object.entries(normLimitErrors).map(([limitId, message]) => (
                              <li key={limitId}>{message}</li>
                            ))}
                          </ul>
                        </Alert>
                      ) : null}

                      {/* Alerta de unidades distintas na escala comum */}
                      {numericChart.series.length > 1 &&
                        (visualRules.scaleMode ?? "common") === "common" &&
                        new Set(numericChart.series.map((s) => s.unit?.trim() || "Sem unidade")).size > 1 ? (
                        <Alert variant="warning" className="py-2 mb-2 small" data-testid="distinct-units-warning">
                          <strong>Atenção:</strong> As séries selecionadas possuem unidades de medida diferentes ({Array.from(new Set(numericChart.series.map((s) => s.unit?.trim() || "Sem unidade"))).join(", ")}). A escala comum compartilha o mesmo eixo Y, mas não torna as grandezas diretamente comparáveis.
                        </Alert>
                      ) : null}

                      {/* Notificação de eixos independentes no modo secundário */}
                      {numericChart.series.length > 1 &&
                        (visualRules.scaleMode ?? "common") === "secondary" ? (
                        <Alert variant="info" className="py-2 mb-2 small" data-testid="secondary-scale-info">
                          <strong>Eixos independentes:</strong> O gráfico utiliza eixos distintos (Eixo esquerdo e Eixo direito) com escalas e unidades identificadas para cada série.
                        </Alert>
                      ) : null}

                      {/* Painéis separados ou gráfico unificado */}
                      {numericChart.series.length > 1 && visualRules.scaleMode === "separate" ? (
                        <div data-testid="separate-panels" className="d-flex flex-column gap-3">
                          <Alert variant="info" className="py-2 mb-0 small" data-testid="separate-scale-info">
                            <strong>Painéis separados:</strong> Cada série é exibida em seu próprio painel com escala e eixo Y independentes.
                          </Alert>
                          {numericChart.series.map((singleSeries) => {
                            const seriesKey = singleSeries.seriesInstanceId ?? `tag:${singleSeries.tagId}`;
                            const seriesConfig = visualRules.bySeries[seriesKey];
                            const seriesRange: AxisRangeConfig = seriesConfig?.axisRange ?? {
                              auto: true,
                              min: null,
                              max: null,
                            };

                            const handleSeriesRangeChange = (newRange: AxisRangeConfig) => {
                              setVisualRules((prev) => ({
                                ...prev,
                                bySeries: {
                                  ...prev.bySeries,
                                  [seriesKey]: {
                                    ...(prev.bySeries[seriesKey] || EMPTY_VISUAL_CONFIGURATION(seriesKey)),
                                    axisRange: newRange,
                                  },
                                },
                              }));
                            };

                            const handleSeriesFitToVisible = () => {
                              const startMs = chartStart.getTime();
                              const endMs = chartEnd.getTime();
                              let minVal: number | null = null;
                              let maxVal: number | null = null;
                              for (const pt of singleSeries.points) {
                                if (
                                  pt[0] >= startMs &&
                                  pt[0] <= endMs &&
                                  typeof pt[1] === "number" &&
                                  Number.isFinite(pt[1])
                                ) {
                                  const v = pt[1];
                                  if (minVal === null || v < minVal) minVal = v;
                                  if (maxVal === null || v > maxVal) maxVal = v;
                                }
                              }
                              if (minVal === null || maxVal === null) return;
                              const pad =
                                minVal === maxVal ? Math.abs(minVal) * 0.1 || 1 : (maxVal - minVal) * 0.05;
                              const fitMin = Number((minVal - pad).toFixed(2));
                              const fitMax = Number((maxVal + pad).toFixed(2));
                              handleSeriesRangeChange({ auto: false, min: fitMin, max: fitMax });
                            };

                            const singleResolvedLimits = resolvedLimitSeries.filter(
                              (s) => (s.seriesInstanceId ?? `tag:${s.tagId}`) === seriesKey
                            );
                            const singleNormLimits = displayedNormLimitSeries.filter(
                              (s) => s.seriesInstanceId === seriesKey
                            );

                            const singleChart = {
                              ...numericChart,
                              series: [{ ...singleSeries, yAxisIndex: 0 }],
                              units: [singleSeries.unit?.trim() || "Sem unidade"],
                              yAxisLabels: [singleSeries.unit?.trim() || "Sem unidade"],
                              totalSeries: 1,
                            };
                            return (
                              <Card
                                key={singleSeries.seriesInstanceId ?? singleSeries.tagId}
                                className="border"
                                data-testid={`series-panel-${singleSeries.tagId}`}
                              >
                                <Card.Header className="bg-light d-flex justify-content-between align-items-center py-2 px-3">
                                  <div>
                                    <strong>{singleSeries.displayName}</strong>
                                    <span className="text-muted ms-2 small">{singleSeries.tagName}</span>
                                  </div>
                                  <div className="d-flex align-items-center gap-2">
                                    <span className="badge bg-secondary">
                                      {singleSeries.unit?.trim() || "Sem unidade"}
                                    </span>
                                    <span className="badge bg-info text-dark">
                                      {seriesRange &&
                                        !seriesRange.auto &&
                                        seriesRange.min !== null &&
                                        seriesRange.max !== null
                                        ? `Escala manual: [${seriesRange.min}, ${seriesRange.max}]`
                                        : "Escala independente (Automática)"}
                                    </span>
                                  </div>
                                </Card.Header>
                                <Card.Body className="p-0 pt-2">
                                  <TimeSeriesChart
                                    chart={singleChart}
                                    equipment={chartEquipmentTitle}
                                    start={chartStart}
                                    end={chartEnd}
                                    baseStart={baseStart}
                                    baseEnd={baseEnd}
                                    isZoomed={Boolean(zoomedRange)}
                                    mode={filters.mode}
                                    scaleMode="separate"
                                    onScaleModeChange={handleScaleModeChange}
                                    yAxisRange={seriesRange}
                                    onYAxisRangeChange={handleSeriesRangeChange}
                                    secondaryYAxisRange={undefined}
                                    onSecondaryYAxisRangeChange={undefined}
                                    onFitScaleToVisible={handleSeriesFitToVisible}
                                    scaleSeries={seriesConfigurationTags.filter(
                                      (t) =>
                                        (t.seriesInstanceId ?? t.tagId) ===
                                        (singleSeries.seriesInstanceId ?? singleSeries.tagId)
                                    )}
                                    seriesAssignments={seriesAssignments}
                                    onSeriesAxisChange={(tagId, axis) =>
                                      setSeriesAssignments((current) => setLineAxis(current, tagId, axis))
                                    }
                                    visualization={filters.visualization}
                                    metricLimits={activeMetricLimits}
                                    metricLabel={filters.timeAnalysisRule ? productionUnitRuleLabel(filters.timeAnalysisRule) : null}
                                    titleLabel={
                                      query.unitAnalysis && filters.timeAnalysisRule === "OOC"
                                        ? "Atendido (%) por UM"
                                        : query.unitAnalysis
                                          ? "Agregados por UM"
                                          : filters.visualization === "line"
                                            ? "Linha temporal"
                                            : undefined
                                    }
                                    limitSeries={query.unitAnalysis && filters.timeAnalysisRule === "OOC" ? [] : singleResolvedLimits}
                                    normLimitSeries={query.unitAnalysis && filters.timeAnalysisRule === "OOC" ? [] : singleNormLimits}
                                    hidePhysicalNormLimits={filters.analysisModel === "unit" && filters.timeAnalysisRule === "OOC"}
                                    umSeries={umChartSeries}
                                    unitBands={
                                      unitContext && selectedTagIds.includes(unitContext.um_tag_id)
                                        ? unitContext.segments.map((segment) => ({
                                          start: Date.parse(segment.start_time),
                                          end: Date.parse(segment.end_time),
                                          label: segment.um_value ?? "Sem UM",
                                        }))
                                        : undefined
                                    }
                                    syncGroup={TIME_CHART_SYNC_GROUP}
                                    markers={sharedMarkers}
                                    onMarkersChange={setSharedMarkers}
                                    enableZoomKeyboardUndo
                                    zoomSnapshotKey={zoomCacheKey(chartStart, chartEnd)}
                                    zoomDataContextKey={query.zoomContextKey ?? null}
                                    onVisibleWindowChange={handleVisibleWindowChange}
                                    onRestoreInitialZoom={handleRestoreInitialZoom}
                                  />
                                </Card.Body>
                              </Card>
                            );
                          })}
                        </div>
                      ) : (
                        <TimeSeriesChart
                          chart={numericChart}
                          equipment={chartEquipmentTitle}
                          start={chartStart}
                          end={chartEnd}
                          baseStart={baseStart}
                          baseEnd={baseEnd}
                          isZoomed={Boolean(zoomedRange)}
                          mode={filters.mode}
                          scaleMode={visualRules.scaleMode ?? "common"}
                          onScaleModeChange={handleScaleModeChange}
                          yAxisRange={visualRules.yAxisRange}
                          onYAxisRangeChange={handleYAxisRangeChange}
                          secondaryYAxisRange={visualRules.secondaryYAxisRange}
                          onSecondaryYAxisRangeChange={handleSecondaryYAxisRangeChange}
                          onFitScaleToVisible={handleFitScaleToVisible}
                          scaleSeries={seriesConfigurationTags}
                          seriesAssignments={seriesAssignments}
                          onSeriesAxisChange={(tagId, axis) =>
                            setSeriesAssignments((current) => setLineAxis(current, tagId, axis))
                          }
                          visualization={filters.visualization}
                          metricLimits={activeMetricLimits}
                          metricLabel={filters.timeAnalysisRule ? productionUnitRuleLabel(filters.timeAnalysisRule) : null}
                          titleLabel={
                            query.unitAnalysis && filters.timeAnalysisRule === "OOC" ? "Atendido (%) por UM" : query.unitAnalysis ? "Agregados por UM" : filters.visualization === "line" ? "Linha temporal" : undefined
                          }
                          visualRules={query.unitAnalysis && filters.timeAnalysisRule === "OOC" ? undefined : visualRules}
                          limitSeries={query.unitAnalysis && filters.timeAnalysisRule === "OOC" ? [] : resolvedLimitSeries}
                          normLimitSeries={query.unitAnalysis && filters.timeAnalysisRule === "OOC" ? [] : displayedNormLimitSeries}
                          hidePhysicalNormLimits={filters.analysisModel === "unit" && filters.timeAnalysisRule === "OOC"}
                          umSeries={umChartSeries}
                          unitBands={unitContext && selectedTagIds.includes(unitContext.um_tag_id) ? unitContext.segments.map(segment => ({ start: Date.parse(segment.start_time), end: Date.parse(segment.end_time), label: segment.um_value ?? "Sem UM" })) : undefined}
                          syncGroup={TIME_CHART_SYNC_GROUP}
                          markers={sharedMarkers}
                          onMarkersChange={setSharedMarkers}
                          enableZoomKeyboardUndo
                          zoomSnapshotKey={zoomCacheKey(chartStart, chartEnd)}
                          zoomDataContextKey={query.zoomContextKey ?? null}
                          onVisibleWindowChange={handleVisibleWindowChange}
                          onRestoreInitialZoom={handleRestoreInitialZoom}
                        />
                      )}
                    </div>
                  ) : null}
                  {!query.unitAnalysis && numericChart && filters.visualization === "histogram" ? (
                    <div data-testid="histogram-charts" className="d-flex flex-column gap-4">
                      {numericChart.series.map((series) => (
                        <div key={series.tagId} data-testid="histogram-chart">
                          <HistogramChart series={series} />
                        </div>
                      ))}
                    </div>
                  ) : null}
                  {!query.unitAnalysis && usesBoxPlot && comparison.type !== "disabled" && numericChart ? (
                    <div data-testid="boxplot-charts" className="d-flex flex-column gap-4">
                      {boxPlotGroups.map((group) => (
                        <div key={group.unit.toLocaleLowerCase("pt-BR")} data-testid="boxplot-chart">
                          <BoxPlotChart group={group} simplified={simplifiedBoxPlot} />
                        </div>
                      ))}
                    </div>
                  ) : null}
                  {!query.unitAnalysis && usesBoxPlot && comparison.type === "disabled" && resolvedForResult ? (
                    <div data-testid="boxplot-charts" className="d-flex flex-column gap-3">
                      <div className="d-flex flex-wrap align-items-center justify-content-between gap-3 p-2 bg-light border rounded">
                        <div className="d-flex flex-wrap align-items-center gap-3">
                          <Form.Group controlId="boxplot-group-by" className="d-flex align-items-center gap-2 mb-0">
                            <Form.Label className="mb-0 small fw-semibold text-nowrap">
                              Agrupamento:
                            </Form.Label>
                            <Form.Select
                              size="sm"
                              value={boxPlotGroupBy}
                              onChange={(event) => setBoxPlotGroupBy(event.target.value as BoxPlotGroupBy)}
                              style={{ minWidth: 165 }}
                            >
                              <option value="none">Período inteiro</option>
                              <option value="day">Diário</option>
                              <option value="week">Semanal</option>
                              <option value="month">Mensal</option>
                              <option value="quarter">Trimestral</option>
                            </Form.Select>
                          </Form.Group>
                          <Form.Check
                            id="boxplot-show-outliers"
                            type="switch"
                            label="Mostrar outliers"
                            checked={boxPlotShowOutliers}
                            onChange={(event) => setBoxPlotShowOutliers(event.target.checked)}
                            className="mb-0 small"
                          />
                        </div>
                        {boxPlotData ? (
                          <div className="d-flex flex-wrap align-items-center gap-2 small">
                            <Badge bg={boxPlotData.query_execution.used_approximate_percentiles ? "info" : "success"}>
                              {boxPlotData.query_execution.source === "cagg_daily"
                                ? "CAGG diária (approx.)"
                                : boxPlotData.query_execution.source === "raw_sql"
                                  ? boxPlotData.query_execution.used_approximate_percentiles
                                    ? "Dados brutos (percentis aproximados)"
                                    : "Dados brutos"
                                  : "Fallback local"}
                            </Badge>
                            <span className="text-muted">
                              {new Intl.NumberFormat("pt-BR").format(boxPlotData.query_execution.total_samples)} amostras reais · {Math.round(boxPlotData.query_execution.duration_ms)} ms
                            </span>
                          </div>
                        ) : null}
                      </div>
                      {boxPlotLoading ? (
                        <div className="d-flex align-items-center justify-content-center gap-2 py-5 text-muted">
                          <Spinner animation="border" size="sm" />
                          <span>Calculando estatísticas de Box Plot no servidor...</span>
                        </div>
                      ) : boxPlotError ? (
                        <Alert variant="warning" className="mb-0">
                          {boxPlotError}
                        </Alert>
                      ) : boxPlotGroupBy === "none" ? (
                        serverBoxPlotUnitGroups.length > 0 ? (
                          serverBoxPlotUnitGroups.map((group) => (
                            <div key={group.unit.toLocaleLowerCase("pt-BR")} data-testid="boxplot-chart">
                              <BoxPlotChart
                                title={`${boxPlotTitle} | ${group.unit}`}
                                unit={group.unit}
                                items={group.items}
                                simplified={simplifiedBoxPlot}
                                showOutliers={boxPlotShowOutliers}
                                usedApproximatePercentiles={boxPlotData?.query_execution.used_approximate_percentiles}
                              />
                            </div>
                          ))
                        ) : boxPlotData ? (
                          <Alert variant="info" className="mb-0">
                            Nenhuma amostra numérica atende aos filtros no período selecionado.
                          </Alert>
                        ) : null
                      ) : serverBoxPlotSeriesList.length > 0 ? (
                        serverBoxPlotSeriesList.map((series) => {
                          const unit = series.unit?.trim() || "Sem unidade";
                          return (
                            <div key={series.tag_id} data-testid="boxplot-chart">
                              <BoxPlotChart
                                title={`${boxPlotTitle} | ${series.display_name} (${unit})`}
                                unit={unit}
                                items={series.buckets.map((bucket) => ({
                                  label: bucket.label,
                                  subtitle: series.tag_name,
                                  bucket,
                                }))}
                                simplified={simplifiedBoxPlot}
                                showOutliers={boxPlotShowOutliers}
                                usedApproximatePercentiles={boxPlotData?.query_execution.used_approximate_percentiles}
                              />
                            </div>
                          );
                        })
                      ) : boxPlotData ? (
                        <Alert variant="info" className="mb-0">
                          Nenhuma amostra numérica atende aos filtros no período selecionado.
                        </Alert>
                      ) : null}
                    </div>
                  ) : null}
                  {!query.unitAnalysis && filters.visualization === "scatter" &&
                    scatterXSeries && scatterYSeries &&
                    scatterPairs.length >= 2 ? (
                    <div data-testid="scatter-chart">
                      <ScatterPlotChart
                        xSeries={scatterXSeries}
                        ySeries={scatterYSeries}
                        ignoreBadQuality={filters.ignoreBadQuality}
                      />
                    </div>
                  ) : null}
                  {!query.unitAnalysis && filters.visualization === "scatter" &&
                    (!scatterXSeries || !scatterYSeries) ? (
                    <Alert variant="info" className="mb-0" data-testid="scatter-series-guidance">
                      {originalNumericSeries.length === 0
                        ? "A dispersão exige duas séries numéricas; selecione explicitamente os eixos X e Y."
                        : originalNumericSeries.length === 1
                          ? "Selecione mais uma tag numérica e atribua explicitamente os eixos X e Y."
                          : `Foram encontradas ${originalNumericSeries.length} séries numéricas; selecione explicitamente tags diferentes para os eixos X e Y.`}
                    </Alert>
                  ) : null}
                  {!query.unitAnalysis && filters.visualization === "scatter" &&
                    scatterXSeries && scatterYSeries &&
                    scatterPairs.length < 2 ? (
                    <Alert variant="info" className="mb-0" data-testid="scatter-pairs-guidance">
                      Não há pontos temporais coincidentes suficientes para a dispersão. Use
                      “Valores interpolados” para alinhar as tags.
                    </Alert>
                  ) : null}
                  {filters.visualization === "bars" && latestValueGroups.length > 0 ? (
                    <div data-testid="latest-bars-charts" className="d-flex flex-column gap-4">
                      {latestValueGroups.map((group) => (
                        <div key={group.unit.toLocaleLowerCase("pt-BR")} data-testid="latest-bars-chart">
                          <LatestValuesBarChart group={group} />
                        </div>
                      ))}
                    </div>
                  ) : null}
                  {!query.unitAnalysis && filters.visualization === "singleValue" ? (
                    <SingleValueCards
                      series={filteredTimeSeries?.series ?? []}
                      ignoreBadQuality={false}
                    />
                  ) : null}
                  {textualChart ? (
                    <div data-testid="textual-chart">
                      {showBothCharts ? (
                        <h5 className="mb-2">Estados</h5>
                      ) : null}
                      <TimeSeriesChart
                        chart={textualChart}
                        equipment={chartEquipmentTitle}
                        start={chartStart}
                        end={chartEnd}
                        baseStart={baseStart}
                        baseEnd={baseEnd}
                        isZoomed={Boolean(zoomedRange)}
                        mode={filters.mode}
                        visualRules={visualRules}
                        enableScaleControl={false}
                        syncGroup={TIME_CHART_SYNC_GROUP}
                        markers={sharedMarkers}
                        onMarkersChange={setSharedMarkers}
                        enableZoomKeyboardUndo={!numericChart || filters.visualization === "states"}
                        zoomSnapshotKey={zoomCacheKey(chartStart, chartEnd)}
                        zoomDataContextKey={query.zoomContextKey ?? null}
                        onVisibleWindowChange={handleVisibleWindowChange}
                        onRestoreInitialZoom={handleRestoreInitialZoom}
                      />
                    </div>
                  ) : null}
                  {excessTextualSeries.length > 0 ? (
                    <Alert
                      variant="warning"
                      className={numericChart ? "mt-3 mb-0" : "mb-0"}
                      data-testid="chart-multiple-textual"
                    >
                      O gráfico de estados aceita uma tag textual. Selecione somente uma tag textual;
                      não exibida{excessTextualSeries.length > 1 ? "s" : ""}: {" "}
                      <strong>
                        {excessTextualSeries.map((series) => series.displayName).join(", ")}
                      </strong>.
                    </Alert>
                  ) : null}
                  {incompatibleSeries.length > 0 ? (
                    <Alert
                      variant="info"
                      className={numericChart || textualChart ? "mt-3 mb-0" : "mb-0"}
                      data-testid="chart-incompatible-visualization"
                    >
                      {filters.visualization === "states" ? (
                        <>
                          Séries numéricas não são compatíveis com “Estados”: {" "}
                          <strong>
                            {incompatibleSeries.map((series) => series.displayName).join(", ")}
                          </strong>. Escolha “Linha temporal” ou “Automática” para visualizá-las.
                        </>
                      ) : (
                        <>
                          Séries textuais não são compatíveis com “
                          {filters.visualization === "histogram"
                            ? "Histograma"
                            : usesBoxPlot
                              ? boxPlotTitle
                              : filters.visualization === "scatter"
                                ? "Dispersão"
                                : filters.visualization === "bars"
                                  ? "Barras — último valor"
                                  : "Linha temporal"}
                          ”: {" "}
                          <strong>
                            {incompatibleSeries.map((series) => series.displayName).join(", ")}
                          </strong>. Escolha “Estados” ou “Automática” para visualizá-las.
                        </>
                      )}
                    </Alert>
                  ) : null}
                  {mixedSeries.length > 0 && filters.visualization !== "singleValue" ? (
                    <Alert
                      variant="warning"
                      className={numericChart || textualChart ? "mt-3 mb-0" : "mb-0"}
                      data-testid="chart-mixed-series"
                    >
                      {mixedSeries.length === 1 ? "A tag" : "As tags"}{" "}
                      <strong>{mixedSeries.map((series) => series.displayName).join(", ")}</strong>{" "}
                      {mixedSeries.length === 1 ? "possui" : "possuem"} valores numericos e
                      textuais na mesma serie e nao foi exibida.
                    </Alert>
                  ) : null}
                  {filters.visualization !== "singleValue" &&
                    !(usesBoxPlot && comparison.type === "disabled" && (boxPlotLoading || boxPlotData || boxPlotError)) &&
                    !numericChart && !textualChart && mixedSeries.length === 0 &&
                    incompatibleSeries.length === 0 && excessTextualSeries.length === 0 ? (
                    <div className="piad-empty" data-testid="chart-no-data">
                      <i className="bi bi-emoji-neutral" aria-hidden="true" />
                      <h5 className="mt-3">Nenhum valor encontrado</h5>
                      <p className="mb-0">
                        Nenhuma medição válida corresponde ao período e aos filtros selecionados.
                        Ajuste o período ou os filtros e consulte novamente.
                      </p>
                    </div>
                  ) : null}
                </div>
              ) : null}
            </Card.Body>
          </Card>
          {query.timeSeries || (query.boxPlotOnly && boxPlotData) ? (
            <div className="mb-3">
              <QuerySummary
                chart={chart}
                startLocal={effectiveStartLocal}
                endLocal={effectiveEndLocal}
                requestedStartLocal={requestedStartLocal}
                requestedEndLocal={requestedEndLocal}
                isAdjusted={isPeriodAdjusted}
                zoomedStartLocal={zoomedLabels ? zoomedLabels[0] : undefined}
                zoomedEndLocal={zoomedLabels ? zoomedLabels[1] : undefined}
                durationMs={durationMs}
                seriesCount={filteredTimeSeries?.series.length ?? query.timeSeries?.series.length ?? 0}
                partial={query.partial}
                mode={filters.mode}
                filterSummary={filterResult?.summary ?? null}
                queryExecution={filteredTimeSeries?.query_execution ?? query.timeSeries?.query_execution ?? null}
                seriesMeta={filteredTimeSeries?.series ?? []}
                boxPlotData={
                  !query.unitAnalysis && usesBoxPlot && comparison.type === "disabled"
                    ? boxPlotData
                    : null
                }
              />
            </div>
          ) : null}
          {query.partial && query.errorPerSeries.length > 0 ? (
            <Card className="piad-card mb-3" data-testid="partial-results">
              <Card.Header>Resultado parcial</Card.Header>
              <Card.Body>
                <p className="mb-2">
                  Algumas series nao puderam ser carregadas. O grafico apresenta apenas
                  as series obtidas com sucesso.
                </p>
                <ul className="mb-0">
                  {query.errorPerSeries.map((entry) => (
                    <li key={entry.tag_id}>
                      <strong>Tag {entry.tag_id}</strong>: {errorByTagId.get(entry.tag_id)?.message ?? entry.message}{" "}
                      <code className="ms-2">({entry.code})</code>
                    </li>
                  ))}
                </ul>
              </Card.Body>
            </Card>
          ) : null}
        </Col>
      </Row>

      <CyclicFiltersModal
        show={showCyclicFiltersModal}
        onClose={() => setShowCyclicFiltersModal(false)}
        filterConfiguration={filters.filterConfiguration}
        onFilterConfigurationChange={handleFilterConfigurationChange}
        filterTagOptions={advancedFilterTagOptions}
        filterSummary={filterResult?.summary ?? null}
        ruleResults={filterResult?.ruleResults ?? []}
        hasData={query.timeSeries !== null}
        analysisTags={extraAnalysisTags}
        conflictedVariables={conflictedVariables}
        dynamicFilters={dynamicFilters}
        onDynamicFilterChange={setDynamicFilters}
        limitsEnabled={cyclicLimitsEnabled}
        onLimitsEnabledChange={setCyclicLimitsEnabled}
        selectedLimitSeriesIds={cyclicLimitSelectedSeries}
        onToggleLimitSeries={handleToggleCyclicLimitSeries}
        onSelectAllLimits={handleSelectAllCyclicLimits}
        onClearAllLimits={handleClearAllCyclicLimits}
        limitVariables={cyclicLimitVariables}
        onSubmit={handleSubmit}
        queryLoading={query.loading || boxPlotLoading}
      />
    </div>
  );
}
