import { flushSync } from "react-dom";
import { ApiError } from "../api/http";
import { lazy, memo, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { PointerEvent } from "react";
import { Alert, Button, Form, Modal, ProgressBar } from "react-bootstrap";
import { cepApi, dashboardsApi, equipmentsApi, sectionsApi } from "../api";
import { DashboardTableFields, DashboardTableView, emptyDashboardTableConfig, isValidDashboardTableConfig } from "../components/DashboardTableWidget";
import type { DashboardTableConfig } from "../components/DashboardTableWidget";
import { DashboardTagFields, DashboardTagVisualization, dashboardVisualizations, emptyTagVisualization } from "../components/DashboardTagVisualization";
import type { TagVisualization } from "../components/DashboardTagVisualization";
import { LazyDashboardChart } from "../components/LazyDashboardChart";
import { PageHeader } from "../components/PageHeader";
import type { CepAnalysisResult, CepVariableResult, CepVariableSeries, Section } from "../types";
import { APPLICATION_TIMEZONE, formatDateTimeLocal, resolveTimePeriod } from "../utils/timePeriod";
import "./Rb3Dashboard.css";

const DetailChart = lazy(() => import("./Rb3DetailChart"));

const widgets = [
  { id: "overall", title: "Conformidade geral", size: 4, target: 90 },
  { id: "oven", title: "Forno", size: 2, target: 80, section: "FORNO" },
  { id: "blast", title: "Jatos de granalha", size: 2, target: 90, section: "JATOS DE GRANALHA" },
  { id: "chemical", title: "Decapagem química", size: 2, target: 90, section: "DECAPAGEM QUIMICA" },
  { id: "breaker", title: "Quebrador de carepa", size: 2, target: 80, section: "QUEBRADOR DE CAREPA" },
  { id: "acid1", title: "Decapagem sulfúrica 1", size: 3, target: 85, section: "DECAPAGEM SULFURICA 1" },
  { id: "acid2", title: "Decapagem sulfúrica 2", size: 3, target: 85, section: "DECAPAGEM SULFURICA 2" },
  { id: "brushes", title: "Escovadores", size: 3, target: 95, section: "ESCOVADORES" },
  { id: "speed", title: "Conformidade da velocidade", size: 3 },
  { id: "ranking", title: "Ranking CEP", size: 7 },
  { id: "speedTrend", title: "Tendência de velocidade", size: 5 },
  { id: "unit", title: "Conformidade por UM", size: 4 },
  { id: "shift", title: "Conformidade por turno", size: 4 },
  { id: "production", title: "Produção por turno", size: 4 },
];

type Rectangle = { x: number; y: number; width: number; height: number };
const newIndicatorId = "unconfigured";
const manualValueId = "manual-value";
const tagDataId = "tag-data";
const tableDataId = "table-data";
const sectionIndicatorId = (id: number) => `cep-section:${id}`;
const isSectionIndicator = (id: string) => /^cep-section:[1-9]\d*$/.test(id);
const lightBands = [
  { key: "below", label: "Abaixo do limite inferior" },
  { key: "within", label: "Entre os limites (inclusive)" },
  { key: "above", label: "Acima do limite superior" },
] as const;
const defaultLight = { enabled: false, lower: "50", upper: "80", below: "#dc3545", within: "#ffc107", above: "#198754" };
type CepBase = "cyclic" | "unit";
type CepCardSettings = { base?: CepBase; goal: string; light: typeof defaultLight };
const rankingColumns = [
  { id: "evaluated", label: "Avaliadas" },
  { id: "conformity", label: "Conformidade (%)" },
  { id: "ooc", label: "OOC (%)" },
  { id: "meanError", label: "Erro médio" },
  { id: "cp", label: "Cp" },
  { id: "cpk", label: "Cpk" },
] as const;
type RankingColumn = typeof rankingColumns[number]["id"];
const defaultRankingColumns: RankingColumn[] = rankingColumns.filter(column => column.id !== "conformity").map(column => column.id);
type Placement = { rankingColumns?: RankingColumn[]; id: string; size: number; height?: number; rect?: Rectangle; indicatorId?: string; title?: string; value?: string; unit?: string; tagVisualization?: TagVisualization; tableConfig?: DashboardTableConfig; cepSettings?: CepCardSettings };
type CardDraft = { rankingColumns: RankingColumn[]; id: string; title: string; contentId: string; value: string; unit: string; tagVisualization: TagVisualization; tableConfig: DashboardTableConfig; cepSettings: CepCardSettings };
const resizeEdges = ["n", "s", "e", "w", "ne", "nw", "se", "sw"] as const;
type ResizeEdge = typeof resizeEdges[number];
type Gesture = {
  mode: "move" | ResizeEdge;
  x: number; y: number; rect: Rectangle; canvasWidth: number;
  placements: Placement[];
  preview: Placement[];
  frame: number | null;
  elements: Map<string, HTMLElement>;
  body?: HTMLElement;
  canvas: HTMLDivElement;
};
type ShiftCode = "TM" | "TT" | "TN";
type Period = { hours: number; shift?: ShiftCode; start: string; end: string; fixed: boolean };
type Snapshot = { result: CepAnalysisResult; speed: CepVariableSeries | null; updatedAt: Date; scheduled?: boolean };
const defaults: Period = { hours: 24, start: "", end: "", fixed: false };
const AUTO_REFRESH_OPTIONS = [
  { seconds: 0, label: "Auto-refresh: Desligado" },
  { seconds: 60, label: "Auto-refresh: 1 min" },
  { seconds: 300, label: "Auto-refresh: 5 min" },
  { seconds: 600, label: "Auto-refresh: 10 min" },
  { seconds: 900, label: "Auto-refresh: 15 min" },
  { seconds: 1800, label: "Auto-refresh: 30 min" },
] as const;

function readAutoRefresh(key: string): number {
  try {
    const parsed = Number(localStorage.getItem(key) ?? "0");
    return AUTO_REFRESH_OPTIONS.some(option => option.seconds === parsed) ? parsed : 0;
  } catch {
    return 0;
  }
}

function computeRange(activePeriod: Period, now = new Date()): { startTime: string; endTime: string; relativePeriod: boolean } {
  const range = activePeriod.fixed
    ? resolveTimePeriod({ kind: "absolute", start: activePeriod.start, end: activePeriod.end, timezone: APPLICATION_TIMEZONE }, now)
    : activePeriod.shift
      ? shiftRange(activePeriod.shift, now)
      : { startTime: new Date(now.getTime() - activePeriod.hours * 3600000).toISOString(), endTime: now.toISOString() };
  return { ...range, relativePeriod: !activePeriod.fixed };
}
const layout = widgets.map(({ id, size }) => ({ id, size }));
const number = new Intl.NumberFormat("pt-BR");
const percent = new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 2 });
const dateTime = new Intl.DateTimeFormat("pt-BR", { dateStyle: "short", timeStyle: "short", timeZone: "America/Sao_Paulo" });
const saoPauloClock = new Intl.DateTimeFormat("en-CA", {
  timeZone: APPLICATION_TIMEZONE, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23",
});
function activeShift(now = new Date()): ShiftCode {
  const hour = Number(saoPauloClock.formatToParts(now).find(part => part.type === "hour")?.value ?? 0);
  return hour >= 7 && hour < 15 ? "TM" : hour >= 15 && hour < 23 ? "TT" : "TN";
}
function shiftRange(code: ShiftCode, now = new Date()) {
  const parts = Object.fromEntries(saoPauloClock.formatToParts(now).map(part => [part.type, part.value]));
  const localDate = `${parts.year}-${parts.month}-${parts.day}`;
  const hour = Number(parts.hour);
  const previousDay = (date: string) => {
    const previous = new Date(`${date}T00:00:00Z`);
    previous.setUTCDate(previous.getUTCDate() - 1);
    return previous.toISOString().slice(0, 10);
  };
  let startDate = localDate;
  let endDate = localDate;
  const startHour = code === "TM" ? 7 : code === "TT" ? 15 : 23;
  const endHour = code === "TM" ? 15 : code === "TT" ? 23 : 7;
  if (activeShift(now) === code) {
    if (code === "TN" && hour < 7) startDate = previousDay(localDate);
    return resolveTimePeriod({ kind: "absolute", start: `${startDate}T${String(startHour).padStart(2, "0")}:00`,
      end: formatDateTimeLocal(now), timezone: APPLICATION_TIMEZONE }, now);
  }
  if (code === "TM") {
    if (hour < 7) startDate = previousDay(localDate);
  } else if (code === "TT") {
    if (hour < 15) startDate = previousDay(localDate);
  } else {
    startDate = previousDay(localDate);
    if (hour >= 7) endDate = localDate;
    else endDate = localDate;
  }
  if (code !== "TN") endDate = startDate;
  return resolveTimePeriod({ kind: "absolute", start: `${startDate}T${String(startHour).padStart(2, "0")}:00`,
    end: `${endDate}T${String(endHour).padStart(2, "0")}:00`, timezone: APPLICATION_TIMEZONE }, now);
}
const normalize = (value: string) => value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/_/g, " ").toUpperCase();
const evaluated = (variable: CepVariableResult) => variable.conformant + variable.non_conformant;
const hasTimeMetrics = (variable: CepVariableResult) =>
  typeof variable.evaluated_seconds === "number" && variable.evaluated_seconds > 0;
const isVariableEvaluated = (variable: CepVariableResult) => hasTimeMetrics(variable) || evaluated(variable) > 0;
const variableOocPct = (variable: CepVariableResult): number => {
  if (variable.specification_metrics?.ooc_pct != null) return variable.specification_metrics.ooc_pct;
  if (variable.conformity_pct != null) return Math.max(0, 100 - variable.conformity_pct);
  if (hasTimeMetrics(variable)) return 100 * (variable.non_conformant_seconds ?? 0) / variable.evaluated_seconds!;
  const pts = evaluated(variable);
  return pts > 0 ? 100 * variable.non_conformant / pts : 0;
};
function formatDuration(seconds: number): string {
  const rounded = Math.max(0, Math.round(seconds));
  if (rounded === 0) return "0s";
  const hours = Math.floor(rounded / 3600);
  const minutes = Math.floor((rounded % 3600) / 60);
  const secs = rounded % 60;
  if (hours > 0) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  if (minutes > 0) return secs > 0 ? `${minutes}m ${secs}s` : `${minutes}m`;
  return `${secs}s`;
}
const isSpeed = (variable: CepVariableResult) => /VELOCIDADE|^VEL$/i.test(variable.name) || /(^|_)VEL(OCIDADE)?(_|$)/i.test(variable.code)
  || /_VEL_PROC_/i.test(variable.reading_tag_name ?? "");

const CARD_GAP = 8;
const emptyVariables: CepVariableResult[] = [];

function pushNeighbors(items: Placement[], id: string, rectangle: Rectangle, direction: 1 | -1): Placement[] {
  const occupied = [rectangle];
  const positions = new Map([[id, rectangle]]);
  const neighbors = items.filter(item => item.id !== id && item.rect)
    .sort((left, right) => direction * (left.rect!.y - right.rect!.y));

  for (const item of neighbors) {
    const rect = { ...item.rect! };
    // Move past each occupied rectangle until the entire card fits.
    while (true) {
      const collisions = occupied.filter(other =>
        rect.x < other.x + other.width - 0.001 && rect.x + rect.width > other.x + 0.001
        && rect.y < other.y + other.height + CARD_GAP && rect.y + rect.height + CARD_GAP > other.y,
      );
      if (!collisions.length) break;
      if (direction === 1) {
        rect.y = Math.max(...collisions.map(other => other.y + other.height + CARD_GAP));
      } else {
        rect.y = Math.min(...collisions.map(other => other.y - rect.height - CARD_GAP));
        if (rect.y < 0) return pushNeighbors(items, id, rectangle, 1);
      }
    }
    occupied.push(rect);
    positions.set(item.id, rect);
  }

  return items.map(item => positions.has(item.id) ? { ...item, rect: positions.get(item.id) } : item);
}

function parsePlacements(raw: unknown): Placement[] | null {
  if (!Array.isArray(raw)) return null;
  const stored: Placement[] = raw.filter(item => item && typeof item.id === "string" && !item.id.startsWith("shape-"));
  if (new Set(stored.map(item => item.id)).size === stored.length
    && stored.every(item => (widgets.some(widget => widget.id === item.id) || item.id.startsWith("indicator-"))
      && (item.indicatorId === undefined || item.indicatorId === newIndicatorId || item.indicatorId === manualValueId || item.indicatorId === tagDataId || item.indicatorId === tableDataId
        || isSectionIndicator(item.indicatorId) || widgets.some(widget => widget.id === item.indicatorId))
      && (item.title === undefined || typeof item.title === "string")
      && (item.value === undefined || typeof item.value === "string")
      && (item.unit === undefined || typeof item.unit === "string")
      && Number.isInteger(item.size) && item.size >= 2 && item.size <= 12
      && (item.height === undefined || Number.isFinite(item.height) && item.height >= 140)
      && (!item.rect || [item.rect.x, item.rect.y, item.rect.width, item.rect.height].every(Number.isFinite)
        && item.rect.x >= 0 && item.rect.y >= 0 && item.rect.width > 0
        && item.rect.x + item.rect.width <= 100.01 && item.rect.height >= 100))) return stored;
  return null;
}

function readLayout(key: string): Placement[] {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(key) ?? "null");
    return parsePlacements(raw) ?? layout;
  } catch {
    // Use the initial layout if storage is unavailable.
  }
  return layout;
}

export function Rb3Dashboard({ dashboardId, editable, equipmentId, name }: { dashboardId: string; editable: boolean; equipmentId?: number; name: string }) {
  const storageKey = `pi-rb3-grid:${dashboardId}`;
  const refreshStorageKey = `pi-rb3-refresh:${dashboardId}`;
  const [placements, setPlacements] = useState(() => readLayout(storageKey));
  const [autoRefreshSeconds, setAutoRefreshSeconds] = useState<number>(() => readAutoRefresh(refreshStorageKey));
  const [refreshTick, setRefreshTick] = useState(0);
  const lastRefreshAtRef = useRef<number>(Date.now());
  const snapshotRefreshRef = useRef<(() => void) | null>(null);
  const [gridDraft, setGridDraft] = useState<Placement[] | null>(null);
  const [cardMenu, setCardMenu] = useState<{ item: Placement; x: number; y: number } | null>(null);
  const [cardDraft, setCardDraft] = useState<CardDraft | null>(null);
  const grid = useRef<HTMLDivElement>(null);
  const newIndicator = useRef<string | null>(null);
  const gesture = useRef<Gesture | null>(null);
  const [period, setPeriod] = useState(defaults);
  const [filterDraft, setFilterDraft] = useState<Period | null>(null);
  const [filterError, setFilterError] = useState("");
  const [gridError, setGridError] = useState("");
  const [range, setRange] = useState<{ startTime: string; endTime: string; relativePeriod: boolean } | null>(null);
  const [catalogSections, setCatalogSections] = useState<Section[]>([]);
  const [resolvedEquipmentId, setResolvedEquipmentId] = useState<number | undefined>(equipmentId);
  const sectionsCache = useRef<Map<number, Section[]>>(new Map());
  const equipmentCache = useRef<number | undefined>(equipmentId);
  const [loadingSnapshot, setLoadingSnapshot] = useState(true);
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [error, setError] = useState("");
  const [progress, setProgress] = useState<number | null>(null);
  const [manual, setManual] = useState<{ id: number; period: Period } | null>(null);
  const consumedManualIdRef = useRef(0);
  const [notice, setNotice] = useState("");
  const [detail, setDetail] = useState<CepVariableResult | null>(null);
  const [detailPlot, setDetailPlot] = useState<CepVariableSeries | null>(null);
  const [detailError, setDetailError] = useState("");
  const [indicatorRanking, setIndicatorRanking] = useState<{ id: string; title: string; base?: CepBase } | null>(null);
  const dashboard = useRef<HTMLDivElement>(null);

  const updateAutoRefresh = useCallback((seconds: number) => {
    setAutoRefreshSeconds(seconds);
    lastRefreshAtRef.current = Date.now();
    try {
      localStorage.setItem(refreshStorageKey, String(seconds));
    } catch {
      // Ignore storage quota errors.
    }
    if (editable && typeof dashboardsApi?.saveLayout === "function") {
      void dashboardsApi.saveLayout(dashboardId, { auto_refresh_seconds: seconds }).catch(() => {});
    }
  }, [dashboardId, editable, refreshStorageKey]);

  useEffect(() => {
    if (typeof dashboardsApi?.getLayout !== "function") return;
    let disposed = false;
    void (async () => {
      try {
        const remote = await dashboardsApi.getLayout(dashboardId);
        if (disposed) return;
        const validRemote = parsePlacements(remote.placements);
        if (validRemote) {
          setPlacements(validRemote);
          try {
            localStorage.setItem(storageKey, JSON.stringify(validRemote));
          } catch {
            // Ignore storage errors.
          }
        } else if (editable && typeof dashboardsApi?.saveLayout === "function") {
          const localRaw = (() => {
            try {
              return JSON.parse(localStorage.getItem(storageKey) ?? "null");
            } catch {
              return null;
            }
          })();
          const localValid = parsePlacements(localRaw);
          if (localValid) {
            void dashboardsApi.saveLayout(dashboardId, {
              placements: localValid,
              auto_refresh_seconds: readAutoRefresh(refreshStorageKey),
            }).catch(() => {});
          }
        }
        if (typeof remote.auto_refresh_seconds === "number"
          && AUTO_REFRESH_OPTIONS.some(option => option.seconds === remote.auto_refresh_seconds)) {
          setAutoRefreshSeconds(remote.auto_refresh_seconds);
        }
      } catch {
        // Keep local fallback when server layout is not reachable.
      }
    })();
    return () => {
      disposed = true;
    };
  }, [dashboardId, editable, refreshStorageKey, storageKey]);

  const triggerCardsRefresh = useCallback(() => {
    lastRefreshAtRef.current = Date.now();
    if (!period.fixed) {
      setRange(computeRange(period, new Date()));
    }
    setRefreshTick(current => current + 1);
    snapshotRefreshRef.current?.();
  }, [period]);

  useEffect(() => {
    if (autoRefreshSeconds <= 0 || gridDraft !== null) return;
    const intervalMs = autoRefreshSeconds * 1000;
    const runIfVisible = () => {
      if (document.hidden) return;
      triggerCardsRefresh();
    };
    const timer = window.setInterval(runIfVisible, intervalMs);
    const onVisibilityChange = () => {
      if (!document.hidden && Date.now() - lastRefreshAtRef.current >= intervalMs) {
        triggerCardsRefresh();
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [autoRefreshSeconds, gridDraft, triggerCardsRefresh]);

  useEffect(() => {
    const alreadyConsumedManual = Boolean(manual && manual.period === period && manual.id === consumedManualIdRef.current);
    const sameResolvedEquipment = equipmentId === undefined || equipmentId === equipmentCache.current;
    if (alreadyConsumedManual && sameResolvedEquipment) {
      return;
    }
    let disposed = false;
    let queryId: string | null = null;
    let terminal = false;
    let wake: (() => void) | undefined;
    let pollingTimer: number | undefined;
    const calculate = Boolean(manual && manual.period === period && manual.id !== consumedManualIdRef.current);
    setProgress(calculate ? 0 : null);
    setLoadingSnapshot(!calculate && !period.fixed);
    setNotice("");
    setError("");
    if (!calculate) setSnapshot(null);
    setDetail(null);
    let cacheTimer: number | undefined;
    async function load() {
      try {
        const range = computeRange(period, new Date());
        setRange(range);
        const selectedId = equipmentId ?? equipmentCache.current ?? (await equipmentsApi.list({ search: "RB3", page: 1, page_size: 200 }))
          .items.find(item => item.code.toUpperCase() === "RB3")?.id;
        if (disposed) return;
        if (!selectedId) throw new Error("Equipamento indisponível para esta conta.");
        equipmentCache.current = selectedId;
        setResolvedEquipmentId(selectedId);
        const cachedSections = sectionsCache.current.get(selectedId);
        if (cachedSections) setCatalogSections(cachedSections.filter(section => section.active));
        const sectionsReady = cachedSections
          ? Promise.resolve(cachedSections)
          : (async () => {
              const first = await sectionsApi.list({ equipment_id: selectedId, page: 1, page_size: 200 });
              if (disposed) return [];
              const remaining = await Promise.all(Array.from({ length: Math.max(0, first.pages - 1) }, (_, index) =>
                sectionsApi.list({ equipment_id: selectedId, page: index + 2, page_size: 200 }),
              ));
              const sections = [first, ...remaining].flatMap(page => page.items);
              sectionsCache.current.set(selectedId, sections);
              if (!disposed) setCatalogSections(sections.filter(section => section.active));
              return sections;
            })().catch(() => {
              if (!disposed) setNotice("Não foi possível carregar os nomes das seções.");
              return [];
            });
        if (!calculate) {
          if (period.fixed) {
            setNotice("Clique em Calcular para consultar as datas selecionadas.");
            return;
          }
          let lastSaved: string | undefined;
          let lastCoveredEnd: string | undefined;
          let hasSavedSnapshot = false;
          async function readCached(id: number, reschedule = true) {
            try {
              const saved = await cepApi.getPanelSnapshot(id, period.shift ?? period.hours, lastSaved);
              if (disposed) return;
              setError("");
              if (saved) {
                lastSaved = saved.calculated_at;
                lastCoveredEnd = saved.result.summary.period_end;
                hasSavedSnapshot = true;
                setSnapshot({ result: saved.result, speed: saved.speed, updatedAt: new Date(saved.calculated_at), scheduled: true });
              }
              const quarterHour = 15 * 60 * 1000;
              const reference = Math.floor(Date.now() / quarterHour) * quarterHour;
              if (period.shift && period.shift !== activeShift()) {
                setNotice(hasSavedSnapshot
                  ? `Turno ${period.shift}: exibindo o último cálculo salvo. Será atualizado quando esse turno entrar em produção.`
                  : `O turno ${period.shift} ainda não tem cálculo salvo; ele será calculado quando entrar em produção.`);
              } else if (lastCoveredEnd && Date.parse(lastCoveredEnd) >= reference) {
                setNotice("");
              } else {
                setNotice(`Aguardando dados ou cálculo para a referência de ${dateTime.format(reference)}.`);
              }
            } catch (reason) {
              if (!disposed) setError(reason instanceof Error ? reason.message : "Não foi possível carregar o cálculo salvo.");
            } finally {
              if (!disposed) {
                setLoadingSnapshot(false);
                if (reschedule) {
                  cacheTimer = window.setTimeout(() => void readCached(id), 60000);
                }
              }
            }
          }
          snapshotRefreshRef.current = () => {
            if (!disposed) void readCached(selectedId, false);
          };
          await readCached(selectedId);
          return;
        }
        const request = {
          equipment_id: selectedId, start_time: range.startTime, end_time: range.endTime,
          align_recent_coverage: !period.fixed && !period.shift,
          use_registered_tag_limits: true,
        };
        const accepted = await cepApi.startAnalysis(request).catch(async reason => {
          if (disposed || period.fixed || !(reason instanceof ApiError) || reason.code !== "HISTORICAL_DATA_NOT_LOADED") {
            throw reason;
          }
          const saved = await cepApi.getPanelSnapshot(selectedId, period.shift ?? period.hours);
          if (disposed || !saved) throw reason;
          const { period_start, period_end } = saved.result.summary;
          setNotice(`O histórico ainda não cobre até agora. Recalculando o último intervalo disponível, até ${dateTime.format(new Date(period_end))}.`);
          return cepApi.startAnalysis({
            ...request, start_time: period_start, end_time: period_end, align_recent_coverage: false,
          });
        });
        queryId = accepted.query_id;
        if (disposed) {
          void cepApi.cancelAnalysis(queryId).catch(() => {});
          return;
        }
        if (manual) {
          consumedManualIdRef.current = manual.id;
        }
        while (!disposed) {
          const status = await cepApi.getStatus(queryId);
          if (disposed) return;
          if (status.query_status === "completed") {
            terminal = true;
            setNotice(current => current.startsWith("O histórico ainda")
              ? "CEP recalculado para o último intervalo com histórico disponível." : current);
            const updatedAt = new Date();
            setSnapshot({ result: status, speed: null, updatedAt });
            setProgress(null);
            const sections = await sectionsReady;
            if (disposed) return;
            const furnace = sections.find(section => section.active && normalize(section.code) === "FORNO");
            const speedVariable = status.variables.find(variable => variable.section_id === furnace?.id && isSpeed(variable))
              ?? status.variables.find(isSpeed);
            const speed = speedVariable
              ? await cepApi.getVariablePlot(queryId, speedVariable.variable_id).catch(() => null)
              : null;
            if (!disposed) setSnapshot({ result: status, speed, updatedAt });
            return;
          }
          if (status.query_status === "failed" || status.query_status === "cancelled") {
            terminal = true;
            throw new Error("A análise CEP não foi concluída para o período selecionado.");
          }
          setProgress(status.progress_percent);
          await new Promise<void>(resolve => {
            wake = resolve;
            pollingTimer = window.setTimeout(resolve, 1200);
          });
          wake = undefined;
        }
      } catch (reason) {
        if (!disposed) setError(reason instanceof Error ? reason.message : "Não foi possível atualizar o painel.");
      } finally {
        if (!disposed) {
          if (calculate && manual) {
            consumedManualIdRef.current = manual.id;
          }
          setProgress(null);
          setLoadingSnapshot(false);
        }
      }
    }
    void load();
    return () => {
      disposed = true;
      snapshotRefreshRef.current = null;
      window.clearTimeout(pollingTimer);
      window.clearTimeout(cacheTimer);
      wake?.();
      if (queryId && !terminal) void cepApi.cancelAnalysis(queryId).catch(() => {});
    };
  }, [period, manual, equipmentId]);

  useEffect(() => {
    if (!detail || !snapshot) return;
    let disposed = false;
    setDetailPlot(null);
    setDetailError("");
    if (snapshot.scheduled && snapshot.speed?.variable_id === detail.variable_id) return;
    let temporaryQuery: string | undefined;
    let completed = false;
    async function loadPlot(result: Snapshot, variable: CepVariableResult) {
      let queryId = result.result.query_id;
      const variableId = variable.variable_id;
      if (result.scheduled) {
        const { period_start, period_end } = result.result.summary;
        const accepted = await cepApi.startAnalysis({
          equipment_id: variable.equipment_id,
          section_id: variable.section_id,
          start_time: period_start,
          end_time: period_end,
          use_registered_tag_limits: true,
          ...(variableId > 0 ? { variable_ids: [variableId] } : { tag_id: -variableId }),
        });
        queryId = temporaryQuery = accepted.query_id;
        if (disposed) {
          void cepApi.cancelAnalysis(queryId).catch(() => {});
          return;
        }
        while (!disposed) {
          const status = await cepApi.getStatus(queryId);
          if (status.query_status === "completed") {
            completed = true;
            const match = status.variables.find(item => item.variable_id === variableId);
            if (!match) throw new Error("A variável não está mais disponível para este CEP.");
            break;
          }
          if (status.query_status === "failed" || status.query_status === "cancelled") {
            completed = true;
            throw new Error("Não foi possível calcular o detalhe da variável.");
          }
          await new Promise(resolve => window.setTimeout(resolve, 800));
        }
      }
      if (disposed) return;
      const plot = await cepApi.getVariablePlot(queryId, variableId);
      if (!disposed) setDetailPlot(plot);
    }
    void loadPlot(snapshot, detail).catch(reason => {
      if (!disposed) setDetailError(reason instanceof Error ? reason.message : "Não foi possível carregar o detalhe da variável.");
    });
    return () => {
      disposed = true;
      if (temporaryQuery && !completed) void cepApi.cancelAnalysis(temporaryQuery).catch(() => {});
    };
  }, [detail, snapshot]);

  const variables = snapshot?.result.variables ?? emptyVariables;
  const ranked = useMemo(() => variables.filter(isVariableEvaluated)
    .sort((a, b) => variableOocPct(b) - variableOocPct(a)), [variables]);
  const countsFor = (item: CepVariableResult, base?: CepBase) => {
    if (base === "unit") {
      const counts = snapshot?.result.dashboard_metrics?.base_unit_by_variable?.[item.variable_id];
      return { conformant: counts?.conformity_sum ?? 0, total: counts?.evaluated ?? 0 };
    }
    if (hasTimeMetrics(item)) {
      return { conformant: item.conformant_seconds ?? 0, total: item.evaluated_seconds! };
    }
    return { conformant: item.conformant, total: evaluated(item) };
  };
  const indicatorRankingRows = indicatorRanking
    ? variables.filter(item => indicatorRanking.id === "overall"
      || indicatorRanking.id === "speed" && isSpeed(item)
      || sectionIndicatorId(item.section_id) === indicatorRanking.id)
      .map(item => ({ item, ...countsFor(item, indicatorRanking.base) }))
      .filter(row => row.total > 0)
      .sort((a, b) => a.conformant / a.total - b.conformant / b.total)
    : [];
  const indicatorRankingEvaluated = indicatorRankingRows.reduce((sum, row) => sum + row.total, 0);
  const indicatorRankingConformant = indicatorRankingRows.reduce((sum, row) => sum + row.conformant, 0);
  const unitRanking = indicatorRanking?.base === "unit";
  const usesTimeRanking = !unitRanking && indicatorRankingRows.some(({ item }) => hasTimeMetrics(item));
  const indicatorRankingEvents = indicatorRankingRows.reduce((sum, { item }) => sum + evaluated(item), 0);
  const sectionNames = useMemo(() => new Map(catalogSections.map(section => [section.id, section.name])), [catalogSections]);
  const legacySections = new Map(widgets.flatMap(widget => {
    if (!widget.section) return [];
    const section = catalogSections.find(section => normalize(section.code) === widget.section
      || (widget.id === "acid1" && normalize(section.code) === "DECAPAGEM SULFURICA"));
    return section ? [[widget.id, section] as const] : [];
  }));
  const cepIndicators = [
    widgets[0],
    ...catalogSections.map(section => ({
      id: sectionIndicatorId(section.id), title: section.name, size: 3,
      target: widgets.find(widget => legacySections.get(widget.id)?.id === section.id)?.target,
    })),
    widgets[8],
  ];
  const resolveIndicator = (id: string) => {
    const section = legacySections.get(id);
    return section ? sectionIndicatorId(section.id) : id;
  };
  const availableWidgets = [...cepIndicators, ...widgets.slice(9)];
  const currentLayout = gridDraft ?? placements;

  const freeLayout = currentLayout.every(item => item.rect);
  const canvasHeight = freeLayout ? Math.max(320, ...currentLayout.map(item => item.rect!.y + item.rect!.height)) : undefined;

  function measureGrid(items: Placement[]) {
    const canvas = grid.current;
    if (!canvas?.clientWidth) return items;
    const origin = canvas.getBoundingClientRect();
    const cards = new Map(Array.from(canvas.querySelectorAll<HTMLElement>("[data-widget-id]"))
      .map(card => [card.dataset.widgetId, card.getBoundingClientRect()]));
    return items.map(item => {
      const card = cards.get(item.id);
      if (item.rect || !card) return item;
      return { ...item, rect: {
        x: 100 * (card.left - origin.left) / canvas.clientWidth,
        y: card.top - origin.top,
        width: 100 * card.width / canvas.clientWidth,
        height: Math.max(100, card.height),
      } };
    });
  }

  useEffect(() => {
    if (!newIndicator.current) return;
    const card = grid.current?.querySelector<HTMLElement>(`[data-widget-id="${newIndicator.current}"]`);
    if (!card) return;
    card.scrollIntoView?.({ block: "nearest" });
    card.querySelector<HTMLButtonElement>(".rb3-drag")?.focus({ preventScroll: true });
    newIndicator.current = null;
  }, [gridDraft]);

  function addIndicator() {
    const id = `indicator-${Array.from(crypto.getRandomValues(new Uint32Array(4)), part => part.toString(16).padStart(8, "0")).join("")}`;
    const existing = measureGrid(currentLayout);
    const width = grid.current?.clientWidth ?? 0;
    const item: Placement = { id, indicatorId: newIndicatorId, size: 3, height: 175 };
    if (width > 0 && existing.every(entry => entry.rect)) {
      const bottom = Math.max(0, ...existing.map(entry => entry.rect!.y + entry.rect!.height));
      item.rect = { x: 0, y: bottom + CARD_GAP, width: Math.min(100, 26000 / width), height: 175 };
    }
    newIndicator.current = id;
    setGridDraft([...existing, item]);
  }

  function openCardMenu(item: Placement, x: number, y: number) {
    setCardMenu({
      item, x: Math.max(0, Math.min(x, window.innerWidth - 156)),
      y: Math.max(0, Math.min(y, window.innerHeight - 50)),
    });
  }

  function editCard(item: Placement) {
    setCardMenu(null);
    const contentId = resolveIndicator(item.indicatorId ?? item.id);
    const indicator = cepIndicators.find(widget => widget.id === contentId);
    setCardDraft({
      rankingColumns: item.rankingColumns ?? defaultRankingColumns,
      cepSettings: item.cepSettings ?? { goal: String(indicator?.target ?? ""), light: defaultLight },
      id: item.id, title: item.title ?? "", contentId: availableWidgets.some(widget => widget.id === contentId) || [manualValueId, tagDataId, tableDataId].includes(contentId)
        ? contentId : newIndicatorId,
      value: item.value ?? "", unit: item.unit ?? "", tagVisualization: item.tagVisualization ?? emptyTagVisualization,
      tableConfig: item.tableConfig ?? emptyDashboardTableConfig,
    });
  }

  function changeRect(id: string, rect: Rectangle, positions: Placement[]) {
    setGridDraft(pushNeighbors(positions, id, rect, 1));
  }

  function startGesture(event: PointerEvent<HTMLButtonElement>, item: Placement, mode: Gesture["mode"]) {
    const canvas = grid.current;
    if (event.button !== 0 || !canvas?.clientWidth || gesture.current) return;
    const placements = freeLayout ? currentLayout : measureGrid(currentLayout);
    const rect = placements.find(entry => entry.id === item.id)?.rect;
    if (!rect) return;
    if (!freeLayout) flushSync(() => setGridDraft(placements));
    const elements = new Map(Array.from(canvas.querySelectorAll<HTMLElement>("[data-widget-id]"))
      .flatMap(card => card.dataset.widgetId ? [[card.dataset.widgetId, card] as const] : []));
    const active = elements.get(item.id);
    const body = mode === "move" ? undefined : active?.querySelector<HTMLElement>(".rb3-widget-body") ?? undefined;
    if (body) {
      const bounds = body.getBoundingClientRect();
      body.style.width = `${bounds.width}px`;
      body.style.height = `${bounds.height}px`;
      body.style.flex = "none";
    }
    active?.classList.add("rb3-widget--active");
    gesture.current = {
      mode, x: event.clientX, y: event.clientY, rect,
      canvasWidth: canvas.clientWidth, placements, preview: placements,
      frame: null, elements, body, canvas,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function paintGesture(start: Gesture, placements: Placement[]) {
    for (const { id, rect } of placements) {
      const card = start.elements.get(id);
      if (!card || !rect) continue;
      card.style.left = `${rect.x}%`;
      card.style.top = `${rect.y}px`;
      card.style.width = `${rect.width}%`;
      card.style.height = `${rect.height}px`;
    }
    const height = Math.max(320, ...placements.map(item => item.rect ? item.rect.y + item.rect.height : 0));
    start.canvas.style.height = `${height + 220}px`;
  }

  function previewGesture(start: Gesture, id: string, rect: Rectangle, direction: 1 | -1) {
    start.preview = pushNeighbors(start.placements, id, rect, direction);
    if (start.frame !== null) return;
    start.frame = requestAnimationFrame(() => {
      start.frame = null;
      paintGesture(start, start.preview);
    });
  }

  function moveGesture(event: PointerEvent<HTMLButtonElement>, id: string) {
    const start = gesture.current;
    if (!start || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
    const dx = (event.clientX - start.x) * 100 / start.canvasWidth;
    const dy = event.clientY - start.y;
    const rect = start.rect;
    if (start.mode === "move") {
      previewGesture(start, id, { ...rect, x: Math.max(0, Math.min(100 - rect.width, rect.x + dx)), y: Math.max(0, rect.y + dy) }, dy < 0 ? -1 : 1);
    } else {
      const minWidth = Math.min(rect.width, 12000 / start.canvasWidth);
      const minHeight = 100;
      let { x, y, width, height } = rect;
      if (start.mode.includes("w")) {
        x = Math.max(0, Math.min(rect.x + rect.width - minWidth, rect.x + dx));
        width = rect.x + rect.width - x;
      }
      if (start.mode.includes("e")) {
        width = Math.max(minWidth, Math.min(100 - rect.x, rect.width + dx));
      }
      if (start.mode.includes("n")) {
        y = Math.max(0, Math.min(rect.y + rect.height - minHeight, rect.y + dy));
        height = rect.y + rect.height - y;
      }
      if (start.mode.includes("s")) height = Math.max(minHeight, rect.height + dy);
      previewGesture(start, id, { x, y, width, height }, y < rect.y ? -1 : 1);
    }
  }

  function endGesture(event: PointerEvent<HTMLButtonElement>) {
    const start = gesture.current;
    if (!start) return;
    gesture.current = null;
    if (start.frame !== null) cancelAnimationFrame(start.frame);
    // Keep the last preview visible while React commits the final positions.
    paintGesture(start, start.preview);
    event.currentTarget.closest(".rb3-widget")?.classList.remove("rb3-widget--active");
    if (start.body) {
      start.body.style.removeProperty("width");
      start.body.style.removeProperty("height");
      start.body.style.removeProperty("flex");
    }
    setGridDraft(start.preview);
  }

  async function saveGrid() {
    if (!gridDraft) return;
    try {
      const saved = gridDraft.map(item => {
        const currentId = item.indicatorId ?? item.id;
        const resolvedId = resolveIndicator(currentId);
        return resolvedId === currentId ? item : { ...item, indicatorId: resolvedId };
      });
      if (typeof dashboardsApi?.saveLayout === "function") {
        await dashboardsApi.saveLayout(dashboardId, {
          placements: saved,
          auto_refresh_seconds: autoRefreshSeconds,
        });
      }
      localStorage.setItem(storageKey, JSON.stringify(saved));
      setPlacements(saved);
      setGridDraft(null);
      setGridError("");
    } catch (reason) {
      setGridError(reason instanceof Error ? reason.message : "Não foi possível salvar a grade.");
    }
  }

  const snapshotPeriodKey = !period.fixed && snapshot?.scheduled ? (period.shift ?? period.hours) : null;
  const snapshotUpdatedMs = snapshot?.updatedAt.getTime() ?? 0;

  const loadVariableSegments = useMemo(() => {
    if (!resolvedEquipmentId || snapshotPeriodKey === null) return undefined;
    return async (variableId: number) => {
      const response = await cepApi.getPanelSnapshotSegments(resolvedEquipmentId, snapshotPeriodKey, variableId);
      return response.segments ?? [];
    };
  }, [resolvedEquipmentId, snapshotPeriodKey, snapshotUpdatedMs]);

  const loadAllSegments = useMemo(() => {
    if (!resolvedEquipmentId || snapshotPeriodKey === null) return undefined;
    return async () => {
      const response = await cepApi.getPanelSnapshotSegments(resolvedEquipmentId, snapshotPeriodKey);
      return response.segments_by_variable ?? {};
    };
  }, [resolvedEquipmentId, snapshotPeriodKey, snapshotUpdatedMs]);

  function content(widget: typeof availableWidgets[number], height?: number, settings?: CepCardSettings, selectedColumns = defaultRankingColumns) {
    if (widget.id === "ranking") {
      return <RankingCard ranked={ranked} sectionNames={sectionNames} height={height}
        selectedColumns={selectedColumns} onDetail={setDetail}
        loadVariableSegments={loadVariableSegments} loadAllSegments={loadAllSegments} />;
    }
    if (widget.id === "speedTrend") {
      return snapshot?.speed ? <SpeedTrend series={snapshot.speed} height={height === undefined ? undefined : Math.max(100, height - 75)} /> : <p className="text-muted mb-0">Sem série de velocidade avaliada no CEP.</p>;
    }
    if (widget.id === "unit" || widget.id === "shift" || widget.id === "production") {
      return <DashboardMetricsChart kind={widget.id} metrics={snapshot?.result.dashboard_metrics}
        height={height === undefined ? 255 : Math.max(100, height - 90)} />;
    }
    const rows = widget.id === "overall" ? variables
      : widget.id === "speed" ? variables.filter(isSpeed)
      : variables.filter(item => sectionIndicatorId(item.section_id) === widget.id);
    const total = rows.reduce((sum, row) => sum + countsFor(row, settings?.base).total, 0);
    const totalEvents = rows.reduce((sum, row) => sum + evaluated(row), 0);
    const usesTimeKpi = settings?.base !== "unit" && rows.some(hasTimeMetrics);
    const value = total ? 100 * rows.reduce((sum, row) => sum + countsFor(row, settings?.base).conformant, 0) / total : null;
    const goal = settings?.goal ? Number(settings.goal) : widget.target;
    const light = settings?.light;
    const background = light?.enabled && value !== null
      ? value < Number(light.lower) ? light.below : value > Number(light.upper) ? light.above : light.within
      : undefined;
    const tone = value === null || goal === undefined ? "neutral" : value >= goal ? "met" : "missed";
    const foreground = background && (() => {
      const channels = [1, 3, 5].map(offset => parseInt(background.slice(offset, offset + 2), 16) / 255)
        .map(channel => channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4);
      return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2] > 0.179 ? "#000" : "#fff";
    })();
    return <div className={`rb3-kpi rb3-kpi--${tone}`} style={background ? { backgroundColor: background, color: foreground } : undefined}>
      <strong>{value === null ? "Sem dados" : `${percent.format(value)}%`}</strong>
      {settings?.base === "unit" && snapshot && !snapshot.result.dashboard_metrics?.base_unit_by_variable
        && <span>Aguardando um novo cálculo para a Base Unidade.</span>}
      <span>{number.format(usesTimeKpi ? totalEvents : total)} {settings?.base === "unit" ? "avaliações por UM e variável" : usesTimeKpi ? "eventos" : "avaliações"}</span>
      {goal !== undefined && <span>Meta {percent.format(goal)}%{value === null ? "" : value >= goal ? " · Atingida" : " · Abaixo"}</span>}
    </div>;
  }

  const visibleDetailPlot = snapshot?.scheduled && snapshot.speed?.variable_id === detail?.variable_id
    ? snapshot?.speed : detailPlot?.variable_id === detail?.variable_id ? detailPlot : null;

  return <div ref={dashboard} className="rb3-dashboard">
    <PageHeader title={name} subtitle={snapshot
      ? `${dateTime.format(new Date(snapshot.result.summary.period_start))} a ${dateTime.format(new Date(snapshot.result.summary.period_end))} · ${snapshot.scheduled ? "Referência automática" : "Calculado em"}: ${dateTime.format(snapshot.updatedAt)}`
      : period.shift ? `Turno ${period.shift} · ${period.shift === "TM" ? "07:00–15:00" : period.shift === "TT" ? "15:00–23:00" : "23:00–07:00"}`
        : period.fixed ? "Período fixo selecionado" : period.hours === 720 ? "Últimos 30 dias" : period.hours === 168 ? "Últimos 7 dias" : `Últimas ${period.hours} horas`}
      actions={<div className="d-flex flex-wrap align-items-center gap-2">
        <Form.Select
          size="sm"
          aria-label="Atualização automática"
          style={{ width: "auto" }}
          value={autoRefreshSeconds}
          onChange={event => updateAutoRefresh(Number(event.target.value))}
        >
          {AUTO_REFRESH_OPTIONS.map(option => (
            <option key={option.seconds} value={option.seconds}>{option.label}</option>
          ))}
        </Form.Select>
        <Button variant="outline-secondary" title="Atualizar dados dos cartões agora" onClick={triggerCardsRefresh}>Atualizar</Button>
        <Button variant="outline-secondary" disabled={progress !== null || Boolean(period.shift && period.shift !== activeShift())}
          title={period.shift && period.shift !== activeShift() ? "O turno só é calculado enquanto está em produção." : undefined}
          onClick={() => setManual(current => ({ id: (current?.id ?? 0) + 1, period }))}>Calcular</Button>
        <Button variant="outline-secondary" onClick={() => { setFilterError(""); setFilterDraft(period); }}>Filtrar</Button>
        {editable && !gridDraft && <Button variant="primary" onClick={() => setGridDraft(placements)}>Editar grade</Button>}
        <Button variant="outline-secondary" onClick={() => {
          const action = document.fullscreenElement ? document.exitFullscreen() : dashboard.current?.requestFullscreen?.();
          void action?.catch(() => setGridError("Tela cheia indisponível."));
        }}>Tela cheia</Button>
      </div>} />
    {loadingSnapshot && <p role="status" className="text-muted small">Carregando o último cálculo CEP…</p>}
    {notice && <Alert variant="info">{notice}</Alert>}
    {progress !== null && <ProgressBar className="mb-3" animated now={progress} label={`Calculando · ${progress}%`} />}
    {error && <Alert variant="warning">{error}{snapshot && " Exibindo a última atualização bem-sucedida."}</Alert>}
    {gridError && <Alert variant="warning" dismissible onClose={() => setGridError("")}>{gridError}</Alert>}
    {gridDraft && <div className="d-flex flex-wrap align-items-center gap-2 mb-3">
      <span className="small">Arraste pela alça para posicionar. Puxe uma borda ou um canto para redimensionar.</span>
      <Button size="sm" variant="primary" onClick={addIndicator}>Adicionar indicador</Button>
      <Button size="sm" onClick={saveGrid}>Salvar grade</Button>
      <Button size="sm" variant="outline-secondary" onClick={() => { setGridDraft(null); setGridError(""); }}>Cancelar</Button>
      <Button size="sm" variant="outline-secondary" onClick={() => setGridDraft(layout)}>Restaurar padrão</Button>
    </div>}
    <div className="rb3-canvas">
      <div className={`rb3-grid ${freeLayout ? "rb3-grid--free" : ""} ${gridDraft ? "rb3-grid--editing" : ""}`}
        ref={grid} style={{ height: canvasHeight === undefined ? undefined : canvasHeight + (gridDraft ? 220 : 0) }}>
        {currentLayout.map(item => {
          const widget = availableWidgets.find(entry => entry.id === resolveIndicator(item.indicatorId ?? item.id));
          const resolvedWidgetId = resolveIndicator(item.indicatorId ?? item.id);
          const isCepKpi = resolvedWidgetId === "overall" || resolvedWidgetId === "speed" || isSectionIndicator(resolvedWidgetId);
          const tagConfig = item.indicatorId === tagDataId ? item.tagVisualization : undefined;
          const tableConfig = item.indicatorId === tableDataId ? item.tableConfig : undefined;
          const title = item.title || widget?.title || tableConfig?.tableName || (tagConfig ? dashboardVisualizations[tagConfig.kind] : item.indicatorId === manualValueId ? "Valor" : "Indicador");
          const rect = freeLayout ? item.rect : undefined;
          return <section data-widget-id={item.id} className={`rb3-widget ${isCepKpi && !gridDraft ? "rb3-widget--clickable" : ""}`} key={item.id}
            role={isCepKpi && !gridDraft ? "button" : undefined}
            tabIndex={isCepKpi && !gridDraft ? 0 : undefined}
            aria-label={isCepKpi && !gridDraft ? `Abrir ranking de variáveis: ${title}` : undefined}
            onClick={isCepKpi && !gridDraft ? () => setIndicatorRanking({ id: resolvedWidgetId, title, base: item.cepSettings?.base }) : undefined}
            onKeyDown={isCepKpi && !gridDraft ? event => {
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                setIndicatorRanking({ id: resolvedWidgetId, title, base: item.cepSettings?.base });
              }
            } : undefined}
            onContextMenu={event => {
              if (!gridDraft) return;
              event.preventDefault();
              openCardMenu(item, event.clientX, event.clientY);
            }}
            style={rect ? { left: `${rect.x}%`, top: rect.y, width: `${rect.width}%`, height: rect.height }
              : { gridColumn: `span ${item.size}`, minHeight: item.height }}>
            <header className="rb3-widget-header">
              <h2>{title}</h2>
              {gridDraft && <button type="button" className="rb3-remove-indicator"
                aria-label={`Remover ${title.toLowerCase()}`} title="Remover indicador"
                onClick={() => setGridDraft(current => current?.filter(entry => entry.id !== item.id) ?? null)}>
                <i className="bi bi-x-lg" aria-hidden="true" />
              </button>}
              {gridDraft && <button type="button" className="rb3-drag" title="Arrastar componente"
                aria-label={`Arrastar ${title}`}
                onPointerDown={event => startGesture(event, item, "move")}
                onPointerMove={event => moveGesture(event, item.id)}
                onLostPointerCapture={endGesture}
                onKeyDown={event => {
                  if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
                  event.preventDefault();
                  const bounds = event.currentTarget.getBoundingClientRect();
                  openCardMenu(item, bounds.left, bounds.bottom);
                }}><i className="bi bi-grip-horizontal" aria-hidden="true" /></button>}
            </header>
            <div className="rb3-widget-body">{tagConfig && range ? <DashboardTagVisualization config={tagConfig}
              start={range.startTime} end={range.endTime} relativePeriod={range.relativePeriod} refreshTick={refreshTick} height={rect ? Math.max(100, rect.height - 65) : 235} />
              : tableConfig && (!tableConfig.followDashboardPeriod || range) ? <DashboardTableView config={tableConfig}
                start={range?.startTime} end={range?.endTime} refreshTick={refreshTick} height={rect ? Math.max(100, rect.height - 65) : 235} />
              : loadingSnapshot && !snapshot && (widget || isCepKpi)
                ? <div className="placeholder-glow" aria-hidden="true"><span className="placeholder col-7 rounded" /></div>
              : widget ? content(widget, rect?.height, item.cepSettings, item.rankingColumns)
              : <div className="rb3-kpi"><strong>{item.indicatorId === manualValueId && item.value
                ? `${number.format(Number(item.value))}${item.unit ? ` ${item.unit}` : ""}`
                : isSectionIndicator(item.indicatorId ?? item.id)
                  || widgets.some(entry => entry.id === (item.indicatorId ?? item.id) && entry.section)
                  ? "Seção indisponível" : "Sem dados"}</strong></div>}</div>
            {gridDraft && resizeEdges.map(edge => <button key={edge} type="button" className={`rb3-resize-handle rb3-resize-handle--${edge}`}
                tabIndex={edge === "se" ? 0 : -1}
                aria-label={`Redimensionar ${title}`} title="Puxe para redimensionar"
                onPointerDown={event => startGesture(event, item, edge)}
                onPointerMove={event => moveGesture(event, item.id)}
                onLostPointerCapture={endGesture}
                onKeyDown={event => {
                  if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) return;
                  const positions = freeLayout ? currentLayout : measureGrid(currentLayout);
                  const keyboardRect = positions.find(entry => entry.id === item.id)?.rect;
                  if (!keyboardRect) return;
                  event.preventDefault();
                  const widthChange = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
                  const heightChange = event.key === "ArrowDown" ? 10 : event.key === "ArrowUp" ? -10 : 0;
                  changeRect(item.id, {
                    ...keyboardRect, width: Math.max(Math.min(4, 100 - keyboardRect.x), Math.min(100 - keyboardRect.x, keyboardRect.width + widthChange)),
                    height: Math.max(100, keyboardRect.height + heightChange),
                  }, positions);
                }} />)}
          </section>;
        })}
      </div>
    </div>
    {cardMenu && gridDraft && <div className="rb3-card-menu-overlay" onPointerDown={() => setCardMenu(null)}>
      <div className="dropdown-menu show rb3-card-menu" style={{ left: cardMenu.x, top: cardMenu.y }}
        onPointerDown={event => event.stopPropagation()} onKeyDown={event => {
          if (event.key === "Escape") setCardMenu(null);
        }}>
        <button type="button" className="dropdown-item" ref={button => button?.focus({ preventScroll: true })}
          onClick={() => editCard(cardMenu.item)}>
          <i className="bi bi-pencil me-2" aria-hidden="true" />Editar
        </button>
      </div>
    </div>}
    {cardDraft && <CardEditor key={cardDraft.id} initialDraft={cardDraft}
      cepIndicators={cepIndicators} defaultEquipmentId={resolvedEquipmentId} onClose={() => setCardDraft(null)}
      onApply={draft => {
        setGridDraft(current => current?.map(item => item.id === draft.id ? {
          ...item, title: draft.title.trim() || undefined, indicatorId: draft.contentId,
          value: draft.contentId === manualValueId ? draft.value : undefined,
          unit: draft.contentId === manualValueId ? draft.unit.trim() : undefined,
          rankingColumns: draft.contentId === "ranking" ? draft.rankingColumns : item.rankingColumns,
          cepSettings: cepIndicators.some(widget => widget.id === draft.contentId) ? draft.cepSettings : undefined,
          tagVisualization: draft.contentId === tagDataId ? draft.tagVisualization : undefined,
          tableConfig: draft.contentId === tableDataId ? draft.tableConfig : undefined,
        } : item) ?? null);
        setCardDraft(null);
      }} />}
    <Modal animation={false} show={filterDraft !== null} onHide={() => setFilterDraft(null)}>
      {filterDraft && <Form onSubmit={event => {
        event.preventDefault();
        if (filterDraft.fixed) {
          try {
            resolveTimePeriod({ kind: "absolute", start: filterDraft.start, end: filterDraft.end, timezone: APPLICATION_TIMEZONE });
          } catch (reason) {
            setFilterError(reason instanceof Error ? reason.message : "Período inválido.");
            return;
          }
        }
        setPeriod(filterDraft);
        setFilterDraft(null);
      }}>
        <Modal.Header closeButton><Modal.Title>Filtrar painel</Modal.Title></Modal.Header>
        <Modal.Body>
          {filterError && <Alert variant="danger">{filterError}</Alert>}
          <Form.Group controlId="rb3-period" className="mb-3">
            <Form.Label>Período (São Paulo)</Form.Label>
            <Form.Select value={filterDraft.fixed ? "fixed" : filterDraft.shift ? `shift:${filterDraft.shift}` : filterDraft.hours} onChange={event => {
              const value = event.target.value;
              const now = new Date();
              setFilterDraft(value.startsWith("shift:")
                ? { ...filterDraft, fixed: false, shift: value.slice(6) as ShiftCode, start: "", end: "" }
                : value === "fixed"
                ? { ...filterDraft, fixed: true,
                    start: formatDateTimeLocal(new Date(now.getTime() - filterDraft.hours * 3600000)),
                    end: formatDateTimeLocal(now), shift: undefined }
                : { ...filterDraft, fixed: false, shift: undefined, hours: Number(value), start: "", end: "" });
            }}>
              <optgroup label="Turnos de produção">
                <option value="shift:TM">TM · 07:00–15:00</option><option value="shift:TT">TT · 15:00–23:00</option>
                <option value="shift:TN">TN · 23:00–07:00</option>
              </optgroup>
              <optgroup label="Períodos">
              <option value={24}>Últimas 24 horas</option><option value={168}>Últimos 7 dias</option>
              <option value={720}>Último mês (30 dias)</option><option value="fixed">Datas fixas</option>
              </optgroup>
            </Form.Select>
          </Form.Group>
          {filterDraft.fixed && <div className="row mb-3">
            <Form.Group className="col" controlId="rb3-start"><Form.Label>Início</Form.Label>
              <Form.Control type="datetime-local" required value={filterDraft.start} onChange={event => setFilterDraft({ ...filterDraft, start: event.target.value })} />
            </Form.Group>
            <Form.Group className="col" controlId="rb3-end"><Form.Label>Fim</Form.Label>
              <Form.Control type="datetime-local" required value={filterDraft.end} onChange={event => setFilterDraft({ ...filterDraft, end: event.target.value })} />
            </Form.Group>
          </div>}
          <p className="small text-muted mb-0">O turno em produção é recalculado a cada 15 minutos. Os demais turnos mantêm o último cálculo até entrarem em produção. Os períodos de 24h, 7 dias e 30 dias seguem atualização automática.</p>
        </Modal.Body>
        <Modal.Footer>
          <Button variant="outline-secondary" onClick={() => setFilterDraft(defaults)}>Restaurar padrão</Button>
          <Button type="submit">Aplicar</Button>
        </Modal.Footer>
      </Form>}
    </Modal>
    <Modal animation={false} show={detail !== null} size="lg" onHide={() => setDetail(null)}>
      <Modal.Header closeButton><Modal.Title>{detail?.name}</Modal.Title></Modal.Header>
      <Modal.Body>
        {detailError ? <Alert variant="warning">{detailError}</Alert> : visibleDetailPlot && snapshot && detail
          ? <Suspense fallback={<p role="status">Carregando gráfico…</p>}>
              <DetailChart key={detail.variable_id} series={visibleDetailPlot} start={snapshot.result.summary.period_start}
                end={snapshot.result.summary.period_end}
                umTagId={catalogSections.find(s => s.id === detail.section_id)?.um_tag_id ?? null} />
            </Suspense>
          : <p>Carregando detalhe...</p>}
      </Modal.Body>
      {detail?.reading_tag_id && snapshot && <Modal.Footer>
        <Button as="a" target="_blank" rel="noopener noreferrer" href={`/analises/visualizacao?${new URLSearchParams({
          equipment: String(detail.equipment_id), section: String(detail.section_id), tag: String(detail.reading_tag_id),
          start: snapshot.result.summary.period_start, end: snapshot.result.summary.period_end,
        })}`}>Abrir na Visualização de Dados ↗</Button>
      </Modal.Footer>}
    </Modal>
    <Modal animation={false} show={indicatorRanking !== null && detail === null} size="xl" onHide={() => setIndicatorRanking(null)}>
      <Modal.Header closeButton>
        <Modal.Title>Ranking CEP · {indicatorRanking?.title}</Modal.Title>
      </Modal.Header>
      <Modal.Body>
        {!snapshot ? <Alert variant="info" className="mb-0">Ainda não há cálculo CEP disponível para este período.</Alert>
          : unitRanking && !snapshot.result.dashboard_metrics?.base_unit_by_variable
            ? <Alert variant="info" className="mb-0">Aguardando um novo cálculo para a Base Unidade.</Alert>
          : indicatorRankingRows.length === 0 ? <Alert variant="light" className="mb-0">Nenhuma variável deste indicador foi avaliada no período selecionado.</Alert>
          : <>
            <div className="d-flex flex-wrap gap-4 mb-3">
              <span><strong>OOC do indicador:</strong> {percent.format(100 * (indicatorRankingEvaluated - indicatorRankingConformant) / indicatorRankingEvaluated)}%</span>
              <span><strong>Variáveis avaliadas:</strong> {number.format(indicatorRankingRows.length)}</span>
              <span><strong>{unitRanking ? "Avaliações por UM e variável:" : usesTimeRanking ? "Eventos avaliados:" : "Leituras avaliadas:"}</strong> {number.format(usesTimeRanking ? indicatorRankingEvents : indicatorRankingEvaluated)}</span>
            </div>
            <div className="table-responsive rb3-indicator-ranking">
              <table className="table table-sm table-hover align-middle mb-0">
                <thead><tr><th>Posição</th><th>Variável</th><th>Seção</th>{unitRanking ? <th>UMs avaliadas</th> : usesTimeRanking ? <><th>Tempo avaliado</th><th>Tempo conforme</th><th>Tempo não conforme</th><th>Eventos</th></> : <><th>Avaliadas</th><th>Conformes</th><th>Não conformes</th></>}<th>OOC</th></tr></thead>
                <tbody>{indicatorRankingRows.map(({ item, total, conformant }, index) => {
                  const ooc = 100 * (total - conformant) / total;
                  return <tr key={item.variable_id}>
                    <td>{index + 1}</td>
                    <td><Button variant="link" size="sm" className="p-0 text-start" onClick={() => setDetail(item)}>{item.name}</Button></td>
                    <td>{sectionNames.get(item.section_id) ?? "—"}</td>
                    {unitRanking
                      ? <td>{number.format(total)}</td>
                      : usesTimeRanking
                        ? <>
                          <td>{formatDuration(total)}</td>
                          <td>{formatDuration(conformant)}</td>
                          <td>{formatDuration(item.non_conformant_seconds ?? Math.max(0, total - conformant))}</td>
                          <td>{number.format(evaluated(item))}</td>
                        </>
                        : <>
                          <td>{number.format(total)}</td>
                          <td>{number.format(item.conformant)}</td>
                          <td>{number.format(item.non_conformant)}</td>
                        </>}
                    <td><div className="d-flex align-items-center gap-2">
                      <span className="text-nowrap">{percent.format(ooc)}%</span>
                      <ProgressBar className="rb3-conformity-progress" now={ooc} variant="danger"
                        aria-label={`Percentual fora dos limites de ${item.name}`} />
                    </div></td>
                  </tr>;
                })}</tbody>
              </table>
            </div>
          </>}
      </Modal.Body>
    </Modal>
  </div>;
}

type CapabilitySegmentList = NonNullable<CepVariableResult["specification_metrics"]>["capability_segments"];

function rankingValue(item: CepVariableResult, column: RankingColumn, resolvedSegments?: CapabilitySegmentList) {
  const metrics = item.specification_metrics;
  switch (column) {
    case "evaluated": return String(evaluated(item));
    case "conformity": return item.conformity_pct != null
      ? percent.format(item.conformity_pct)
      : percent.format(100 * item.conformant / evaluated(item));
    case "ooc": return percent.format(variableOocPct(item));
    case "meanError": return metrics?.mean_error == null ? "" : percent.format(metrics.mean_error);
    case "cp":
    case "cpk": {
      const segments = resolvedSegments ?? metrics?.capability_segments ?? [];
      if (segments.length === 1) return percent.format(segments[0][column]);
      if (!segments.length && (metrics?.capability_segments_count ?? 0) > 1) return `${metrics?.capability_segments_count} trechos`;
      return segments.map(segment => `${dateTime.format(new Date(segment.start))} a ${dateTime.format(new Date(segment.end))}: ${percent.format(segment[column])}`).join(" / ");
    }
  }
}

async function exportRanking(
  ranked: CepVariableResult[],
  sectionNames: Map<number, string>,
  columns: (typeof rankingColumns)[number][],
  loadAllSegments?: () => Promise<Record<string, CapabilitySegmentList>>,
) {
  const needsDeferredSegments = loadAllSegments && columns.some(c => c.id === "cp" || c.id === "cpk")
    && ranked.some(item => (item.specification_metrics?.capability_segments_count ?? 0) > 1
      && !(item.specification_metrics?.capability_segments?.length));
  const segmentsByVar = needsDeferredSegments ? await loadAllSegments().catch(() => ({} as Record<string, CapabilitySegmentList>)) : {};
  const quote = (value: string) => `"${value.replace(/"/g, '""')}"`;
  const csv = [["Seção", "Variável", ...columns.map(column => column.label)].join(";"),
    ...ranked.map(item => {
      const resolved = segmentsByVar[String(item.variable_id)];
      return [
        quote(sectionNames.get(item.section_id) ?? ""), quote(item.name),
        ...columns.map(column => quote(rankingValue(item, column.id, resolved))),
      ].join(";");
    })].join("\r\n");
  const url = URL.createObjectURL(new Blob(["\ufeff", csv], { type: "text/csv;charset=utf-8" }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = "rb3-ranking-cep.csv";
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const SEGMENTS_PAGE_SIZE = 200;

function CapabilitySegments({ count, segments, metric, loadSegments }: {
  count: number;
  segments: CapabilitySegmentList;
  metric: "cp" | "cpk";
  loadSegments?: () => Promise<CapabilitySegmentList>;
}) {
  const [open, setOpen] = useState(false);
  const [loaded, setLoaded] = useState<CapabilitySegmentList | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [limit, setLimit] = useState(SEGMENTS_PAGE_SIZE);

  useEffect(() => {
    setLoaded(null);
    setLoading(false);
    setLoadError("");
    setLimit(SEGMENTS_PAGE_SIZE);
  }, [loadSegments, segments]);

  const effectiveSegments = segments.length > 0 ? segments : (loaded ?? []);
  const visible = effectiveSegments.slice(0, limit);

  function handleToggle(isOpen: boolean) {
    setOpen(isOpen);
    if (!isOpen || segments.length > 0 || loaded !== null || loading || !loadSegments) return;
    setLoading(true);
    setLoadError("");
    void loadSegments()
      .then(items => setLoaded(items))
      .catch(() => setLoadError("Erro ao carregar trechos."))
      .finally(() => setLoading(false));
  }

  return <details onToggle={event => handleToggle(event.currentTarget.open)}>
    <summary>{count} trechos</summary>
    {open && <>
      {loading && <div className="small text-muted">Carregando trechos…</div>}
      {loadError && <div className="small text-danger">{loadError}</div>}
      {!loading && !loadError && <ul className="ps-3 mb-0">
        {visible.map(segment => <li key={segment.start}>
          {dateTime.format(new Date(segment.start))} a {dateTime.format(new Date(segment.end))} · {percent.format(segment[metric])}
        </li>)}
      </ul>}
      {effectiveSegments.length > limit && <Button size="sm" variant="link" className="p-0 mt-1"
        onClick={() => setLimit(current => current + SEGMENTS_PAGE_SIZE)}>
        Mostrar mais ({effectiveSegments.length - limit} restantes)
      </Button>}
    </>}
  </details>;
}

const RankingCard = memo(function RankingCard({ ranked, sectionNames, height, selectedColumns, onDetail, loadVariableSegments, loadAllSegments }: {
  ranked: CepVariableResult[];
  sectionNames: Map<number, string>;
  height?: number;
  selectedColumns: RankingColumn[];
  onDetail: (item: CepVariableResult) => void;
  loadVariableSegments?: (variableId: number) => Promise<CapabilitySegmentList>;
  loadAllSegments?: () => Promise<Record<string, CapabilitySegmentList>>;
}) {
  const columns = rankingColumns.filter(column => selectedColumns.includes(column.id));
  const [exporting, setExporting] = useState(false);
  if (!ranked.length) return <p className="text-muted mb-0">Sem variáveis avaliadas.</p>;
  return <>
    <div className="rb3-ranking" style={{ maxHeight: height === undefined ? undefined : Math.max(60, height - 100) }}>
      <table className="table table-sm align-middle mb-0">
        <thead><tr><th>Seção</th><th>Variável</th>{columns.map(column => <th key={column.id}>{column.label}</th>)}</tr></thead>
        <tbody>{ranked.map(item => {
          const ooc = variableOocPct(item);
          return <tr key={item.variable_id}>
            <td>{sectionNames.get(item.section_id) ?? "—"}</td>
            <td><Button variant="link" size="sm" className="p-0 text-start" onClick={() => onDetail(item)}>{item.name}</Button></td>
            {columns.map(({ id }) => {
              const segments = item.specification_metrics?.capability_segments ?? [];
              const segmentCount = item.specification_metrics?.capability_segments_count ?? segments.length;
              return <td key={id}>{id === "ooc" ? <>
                <span>{percent.format(ooc)}%</span>
                <ProgressBar now={ooc} variant="danger" aria-label="Percentual fora dos limites" />
              </> : (id === "cp" || id === "cpk") && segmentCount > 1
                ? <CapabilitySegments count={segmentCount} segments={segments} metric={id}
                    loadSegments={loadVariableSegments ? () => loadVariableSegments(item.variable_id) : undefined} />
                : id === "evaluated" ? number.format(evaluated(item))
                : id === "conformity" ? `${rankingValue(item, id)}%`
                : rankingValue(item, id) || "—"}</td>;
            })}
          </tr>;
        })}</tbody>
      </table>
    </div>
    <Button size="sm" variant="outline-secondary" className="mt-2" disabled={exporting} onClick={() => {
      setExporting(true);
      void exportRanking(ranked, sectionNames, columns, loadAllSegments).finally(() => setExporting(false));
    }}>{exporting ? "Exportando…" : "Baixar CSV"}</Button>
  </>;
});

function CardEditor({ initialDraft, cepIndicators, defaultEquipmentId, onApply, onClose }: {
  initialDraft: CardDraft;
  cepIndicators: Array<{ id: string; title: string; target?: number }>;
  defaultEquipmentId?: number;
  onApply: (draft: CardDraft) => void;
  onClose: () => void;
}) {
  const [cardDraft, setCardDraft] = useState(initialDraft);
  const processWidgets = widgets.slice(9);
  const isProcessPanel = processWidgets.some(widget => widget.id === cardDraft.contentId);
  const isCepIndicator = cepIndicators.some(widget => widget.id === cardDraft.contentId);
  const contentCategory = isProcessPanel ? "process-panel"
    : isCepIndicator ? "cep-indicator" : cardDraft.contentId;


  return <Modal show onHide={onClose} size={cardDraft.contentId === tableDataId ? "lg" : undefined}>
    <Form onSubmit={event => {
      event.preventDefault();
      const config = cardDraft.tagVisualization;
      if (cardDraft.contentId === tagDataId && (!config.equipmentId || !config.tagId
        || (config.kind !== "scatter" && config.extraTagIds?.some(id => !id))
        || (config.kind === "scatter" && (!config.secondaryTagId || config.tagId === config.secondaryTagId)))) return;
      if (cardDraft.contentId === tableDataId && !isValidDashboardTableConfig(cardDraft.tableConfig)) return;
      onApply(cardDraft);
    }}>
      <Modal.Header closeButton><Modal.Title>Editar cartão</Modal.Title></Modal.Header>
      <Modal.Body>
        <Form.Group controlId="rb3-card-title" className="mb-3">
          <Form.Label>Título</Form.Label>
          <Form.Control value={cardDraft.title} maxLength={120}
            onChange={event => setCardDraft({ ...cardDraft, title: event.target.value })} />
        </Form.Group>
        <Form.Group controlId="rb3-card-content" className="mb-3">
          <Form.Label>Conteúdo</Form.Label>
          <Form.Select value={contentCategory} onChange={event => {
            const category = event.target.value;
            const contentId = category === "cep-indicator" ? "overall"
              : category === "process-panel" ? processWidgets[0].id : category;
            setCardDraft({
              ...cardDraft,
              contentId,
              cepSettings: category === "cep-indicator"
                ? { ...cardDraft.cepSettings, goal: String(widgets[0].target) }
                : cardDraft.cepSettings,
            });
          }}>
            <option value={newIndicatorId}>Sem conteúdo</option>
            <option value={manualValueId}>Valor manual</option>
            <option value="cep-indicator">Indicador CEP</option>
            <option value={tagDataId}>Visualização de dados</option>
            <option value={tableDataId}>Tabela de banco</option>
            <option value="process-panel">Painel de processos</option>
          </Form.Select>
        </Form.Group>
        {cardDraft.contentId === tagDataId && <Form.Group controlId="rb3-card-visualization" className="mb-3">
          <Form.Label>Tipo de visualização</Form.Label>
          <Form.Select value={cardDraft.tagVisualization.kind} onChange={event => setCardDraft({
            ...cardDraft,
            tagVisualization: {
              ...cardDraft.tagVisualization,
              kind: event.target.value as TagVisualization["kind"],
              tagId: 0,
              secondaryTagId: 0,
              extraTagIds: [],
            },
          })}>
            {Object.entries(dashboardVisualizations).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </Form.Select>
        </Form.Group>}
        {isProcessPanel && <Form.Group controlId="rb3-card-process-panel" className="mb-3">
          <Form.Label>Indicador do painel</Form.Label>
          <Form.Select value={cardDraft.contentId} onChange={event => setCardDraft({
            ...cardDraft, contentId: event.target.value,
          })}>
            {processWidgets.map(widget => <option key={widget.id} value={widget.id}>{widget.title}</option>)}
          </Form.Select>
        </Form.Group>}
        {cardDraft.contentId === "ranking" && <fieldset>
          <legend className="fs-6">Colunas do Ranking CEP</legend>
          {rankingColumns.map(({ id, label }) => <Form.Check key={id}
            id={`rb3-ranking-column-${id}`} label={label} checked={cardDraft.rankingColumns.includes(id)}
            onChange={event => setCardDraft({
              ...cardDraft,
              rankingColumns: event.target.checked
                ? [...cardDraft.rankingColumns, id]
                : cardDraft.rankingColumns.filter(column => column !== id),
            })} />)}
        </fieldset>}
        {isCepIndicator && <Form.Group controlId="rb3-card-cep" className="mb-3">
          <Form.Label>Indicador CEP</Form.Label>
          <Form.Select value={cardDraft.contentId} onChange={event => setCardDraft({
            ...cardDraft, contentId: event.target.value,
            cepSettings: { ...cardDraft.cepSettings, goal: String(cepIndicators.find(widget => widget.id === event.target.value)?.target ?? "") },
          })}>
            {cepIndicators.map(widget => <option key={widget.id} value={widget.id}>{widget.title}</option>)}
          </Form.Select>
        </Form.Group>}
        {isCepIndicator && (() => {
          const { goal, light } = cardDraft.cepSettings;
          const update = (changes: Partial<typeof defaultLight>) =>
            setCardDraft({ ...cardDraft, cepSettings: { ...cardDraft.cepSettings, light: { ...light, ...changes } } });
          return <>
            <Form.Group controlId="rb3-cep-base" className="mb-3">
              <Form.Label>Base de análise</Form.Label>
              <Form.Select value={cardDraft.cepSettings.base ?? "cyclic"} onChange={event => setCardDraft({
                ...cardDraft, cepSettings: { ...cardDraft.cepSettings, base: event.target.value === "unit" ? "unit" : "cyclic" },
              })}>
                <option value="cyclic">Base Cíclica</option>
                <option value="unit">Base Unidade</option>
              </Form.Select>
            </Form.Group>
            <Form.Group controlId="rb3-cep-goal" className="mb-3">
              <Form.Label>Meta de conformidade (%)</Form.Label>
              <Form.Control type="number" min={0} max={100} step="any" required value={goal}
                onChange={event => setCardDraft({ ...cardDraft, cepSettings: { ...cardDraft.cepSettings, goal: event.target.value } })} />
            </Form.Group>
            <Form.Check id="rb3-cep-light" type="switch" label="Usar farol por faixa"
              checked={light.enabled} onChange={event => update({ enabled: event.target.checked })} />
            {light.enabled && <>
              <div className="row g-2 my-2">
                <Form.Group controlId="rb3-light-lower" className="col">
                  <Form.Label>Limite inferior (%)</Form.Label>
                  <Form.Control type="number" min={0} max={light.upper || 100} step="any" required
                    value={light.lower} onChange={event => update({ lower: event.target.value })} />
                </Form.Group>
                <Form.Group controlId="rb3-light-upper" className="col">
                  <Form.Label>Limite superior (%)</Form.Label>
                  <Form.Control type="number" min={light.lower || 0} max={100} step="any" required
                    value={light.upper} onChange={event => update({ upper: event.target.value })} />
                </Form.Group>
              </div>
              {lightBands.map(({ key, label }) => <Form.Group key={key} controlId={`rb3-light-${key}`}
                className="d-flex align-items-center justify-content-between gap-2 mb-2">
                <Form.Label className="mb-0">{label}</Form.Label>
                <Form.Control type="color" value={light[key]} onChange={event => update({ [key]: event.target.value })} />
              </Form.Group>)}
            </>}
          </>;
        })()}
        {cardDraft.contentId === tagDataId && <DashboardTagFields value={cardDraft.tagVisualization}
          onChange={tagVisualization => setCardDraft({ ...cardDraft, tagVisualization })} />}
        {cardDraft.contentId === tableDataId && <DashboardTableFields value={cardDraft.tableConfig}
          defaultEquipmentId={defaultEquipmentId}
          onChange={tableConfig => setCardDraft({ ...cardDraft, tableConfig })} />}
        {cardDraft.contentId === manualValueId && <div className="row g-2">
          <Form.Group className="col" controlId="rb3-card-value">
            <Form.Label>Valor</Form.Label>
            <Form.Control type="number" step="any" required value={cardDraft.value}
              onChange={event => setCardDraft({ ...cardDraft, value: event.target.value })} />
          </Form.Group>
          <Form.Group className="col" controlId="rb3-card-unit">
            <Form.Label>Unidade</Form.Label>
            <Form.Control value={cardDraft.unit} maxLength={24}
              onChange={event => setCardDraft({ ...cardDraft, unit: event.target.value })} />
          </Form.Group>
        </div>}
      </Modal.Body>
      <Modal.Footer>
        <Button variant="outline-secondary" onClick={onClose}>Cancelar</Button>
        <Button type="submit" disabled={cardDraft.contentId === tableDataId && !isValidDashboardTableConfig(cardDraft.tableConfig)}>
          Aplicar ao cartão
        </Button>
      </Modal.Footer>
    </Form>
  </Modal>;
}

function SpeedTrend({ series, height = 255 }: { series: CepVariableSeries; height?: number }) {
  const option = useMemo<NonNullable<Parameters<typeof LazyDashboardChart>[0]["option"]>>(() => ({
    tooltip: { trigger: "axis" },
    legend: { bottom: 0 },
    grid: { left: 48, right: 14, top: 20, bottom: 55 },
    xAxis: { type: "time", axisLabel: { formatter: (value: number) => dateTime.format(value) } },
    yAxis: { type: "value", scale: true },
    series: ([
      ["Medição", "value"], ["Limite inferior", "lower_limit"], ["Limite superior", "upper_limit"],
    ] as const).map(([name, field]) => ({
      name, type: "line", showSymbol: false, connectNulls: false,
      lineStyle: field === "value" ? undefined : { color: "#dc3545" },
      itemStyle: field === "value" ? undefined : { color: "#dc3545" },
      data: series.points.map(point => [Date.parse(point.timestamp), point[field] === -999 ? null : point[field]]),
    })),
  }), [series]);
  return <LazyDashboardChart height={height} option={option} />;
}

function DashboardMetricsChart({ kind, metrics, height }: {
  kind: "unit" | "shift" | "production";
  metrics: CepAnalysisResult["dashboard_metrics"];
  height: number;
}) {
  const option = useMemo<Parameters<typeof LazyDashboardChart>[0]["option"] | null>(() => {
    const production = kind === "production";
    const rows = kind === "unit" ? metrics?.by_unit : metrics?.by_shift;
    const items = production
      ? Object.entries(metrics?.production_by_shift ?? {}).map(([label, value]) => ({ label, value }))
      : (rows ?? []).map(row => ({
        label: row.label, value: row.evaluated ? 100 * row.conformant / row.evaluated : null,
      }));
    if (!items.length || items.every(item => item.value === null)) return null;
    const formatValue = (value: number) => production ? number.format(value) : `${percent.format(value)}%`;
    return {
        tooltip: { trigger: "axis", valueFormatter: (value: unknown) => typeof value === "number" ? formatValue(value) : "—" },
        grid: { left: 48, right: 20, top: 18, bottom: kind === "unit" ? 68 : 32 },
        xAxis: { type: "category", data: items.map(item => item.label) },
        yAxis: { type: "value", max: production ? undefined : 100, minInterval: 1 },
        dataZoom: kind === "unit" && items.length > 12
          ? [{ type: "slider", end: 1200 / items.length, bottom: 5 }] : undefined,
        series: [{ type: "bar", data: items.map(item => item.value) }],
    };
  }, [kind, metrics]);
  if (!option) return <p className="text-muted mb-0">{kind === "production"
    ? "Sem eventos válidos na tag UM do Forno."
    : "Sem avaliações associadas no período."}</p>;
  return <>
    {kind === "production" && <div className="small text-muted">UMs distintas pelo turno do primeiro registro na tag do Forno</div>}
    <LazyDashboardChart height={height} option={option} />
  </>;
}
