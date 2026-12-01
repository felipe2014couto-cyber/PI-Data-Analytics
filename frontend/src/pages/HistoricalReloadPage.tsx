import { FormEvent, useEffect, useMemo, useRef, useState } from "react";
import { Alert, Badge, Button, ButtonGroup, Card, Form, ProgressBar, Table } from "react-bootstrap";
import { useSearchParams } from "react-router-dom";

import { equipmentsApi, historicalReloadApi, piTagsApi, sectionsApi } from "../api";
import { ApiError } from "../api/http";
import { SipReloadPanel } from "./SipReloadPanel";
import type { HistoricalReloadCounts, HistoricalReloadJob, HistoricalReloadRequest, HistoricalReloadSummary, PiTag, Section } from "../types";

const SELECTABLE_STATUSES = ["PENDING", "RUNNING", "PAUSED", "FAILED"];

const ETA_WINDOW_MS = 5 * 60_000;
const ETA_MIN_SAMPLE_MS = 30_000;
const ETA_STALE_MS = 60_000;

async function loadAllPages<T>(
  loadPage: (page: number) => Promise<{ items: T[]; pages: number }>,
): Promise<T[]> {
  const first = await loadPage(1);
  const items = [...first.items];
  for (let page = 2; page <= first.pages; page += 1) {
    items.push(...(await loadPage(page)).items);
  }
  return items;
}

function isRunnable(job: HistoricalReloadJob) {
  return job.status === "PENDING" || job.status === "RUNNING";
}

function remainingHistoryMs(job: HistoricalReloadJob) {
  const duration = Date.parse(job.target_end) - Date.parse(job.target_start);
  return Math.max(0, duration * (1 - Math.min(100, Math.max(0, job.progress_percent ?? 0)) / 100));
}

function useReloadEta(jobs: HistoricalReloadJob[], scope: Set<number>) {
  const history = useRef<{
    scope: Set<number>;
    previous: Map<number, HistoricalReloadJob>;
    samples: { at: number; advanced: number }[];
  } | null>(null);
  const [minutes, setMinutes] = useState<number | null>(null);

  useEffect(() => {
    const now = Date.now();
    const current = new Map(jobs.filter(job => !scope.size || scope.has(job.id)).map(job => [job.id, job]));
    const previous = history.current;
    const runnable = [...current.values()].filter(isRunnable);
    const reset = !previous || previous.scope !== scope ||
      runnable.some(job => {
        const old = previous.previous.get(job.id);
        return !old || !isRunnable(old) || remainingHistoryMs(job) > remainingHistoryMs(old);
      });
    let samples = reset ? [{ at: now, advanced: 0 }] : previous.samples;
    if (!reset && previous) {
      let advanced = 0;
      for (const old of previous.previous.values()) {
        const job = current.get(old.id);
        if (job && isRunnable(old) && (isRunnable(job) || job.status === "COMPLETED" || job.status === "PARTIAL")) {
          advanced += Math.max(0, remainingHistoryMs(old) - remainingHistoryMs(job));
        }
      }
      samples = [...samples.filter(sample => now - sample.at <= ETA_WINDOW_MS), { at: now, advanced }];
    }
    history.current = { scope, previous: current, samples };

    const elapsed = now - samples[0].at;
    const advanced = samples.slice(1).reduce((sum, sample) => sum + sample.advanced, 0);
    const hasRecentProgress = samples.some(sample => sample.advanced > 0 && now - sample.at <= ETA_STALE_MS);
    const remaining = runnable.reduce((sum, job) => sum + remainingHistoryMs(job), 0);
    setMinutes(elapsed >= ETA_MIN_SAMPLE_MS && advanced > 0 && hasRecentProgress && remaining > 0
      ? Math.max(1, Math.ceil(remaining * elapsed / advanced / 60_000))
      : null);
  }, [jobs, scope]);

  return minutes;
}

function formatReloadEta(minutes: number) {
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor(minutes % 1440 / 60);
  const rest = minutes % 60;
  return [days && `${days} d`, hours && `${hours} h`, rest && `${rest} min`].filter(Boolean).join(" ");
}

type SortField = "id" | "equipment" | "tag" | "progress" | "mode" | "period" | "status";
type SortDirection = "asc" | "desc";
type ReloadScope = "equipment" | "section" | "tag";

type HistoricalReloadGroup = {
  jobs: HistoricalReloadJob[];
  representative: HistoricalReloadJob;
  cancellableJobs: HistoricalReloadJob[];
  start: string;
  end: string;
  status: string;
  progressPercent: number;
  isActivelyProcessing?: boolean;
};

function groupReloadJobs(jobs: HistoricalReloadJob[]): HistoricalReloadGroup[] {
  const now = Date.now();
  const activeJobIds = new Set(jobs.filter(job => {
    const heartbeat = Date.parse(job.heartbeat_at ?? "");
    const leaseExpires = Date.parse(job.lease_expires_at ?? "");
    // Ignore stale RUNNING rows left behind after a worker restart.
    return job.status === "RUNNING" && leaseExpires > now && now - heartbeat <= 90_000;
  }).map(job => job.id));

  const groups: HistoricalReloadGroup[] = [];
  const ordered = [...jobs].sort((left, right) => left.id - right.id);
  for (const job of ordered) {
    const createdAt = new Date(job.created_at).getTime();
    const group = groups.find((candidate) => {
      const latest = candidate.jobs[candidate.jobs.length - 1];
      return latest
        && latest.tag_id === job.tag_id
        && latest.mode === job.mode
        && Math.abs(createdAt - new Date(latest.created_at).getTime()) <= 2_000;
    });
    if (group) {
      group.jobs.push(job);
      group.start = new Date(group.start).getTime() <= new Date(job.target_start).getTime() ? group.start : job.target_start;
      group.end = new Date(group.end).getTime() >= new Date(job.target_end).getTime() ? group.end : job.target_end;
      continue;
    }
    groups.push({
      jobs: [job],
      representative: job,
      cancellableJobs: [],
      start: job.target_start,
      end: job.target_end,
      status: job.status,
      progressPercent: job.status === "COMPLETED" ? 100 : (job.progress_percent ?? 0),
    });
  }
  for (const group of groups) {
    group.cancellableJobs = group.jobs.filter((job) => ["PENDING", "RUNNING", "PAUSED"].includes(job.status));
    group.status = group.jobs.some((job) => job.status === "RUNNING")
      ? "RUNNING"
      : group.jobs.some((job) => job.status === "PENDING")
        ? "PENDING"
        : group.jobs.some((job) => job.status === "PAUSED") ? "PAUSED"
        : group.jobs.every((job) => job.status === "COMPLETED")
          ? "COMPLETED"
          : group.jobs.some(job => job.status === "PARTIAL") ? "PARTIAL" : group.jobs[0].status;
    group.isActivelyProcessing = group.status === "RUNNING" && group.jobs.some((job) => activeJobIds.has(job.id));
    group.progressPercent = group.status === "COMPLETED"
      ? 100
      : Math.min(100, Math.max(0, group.jobs.reduce((total, job) => total + (job.status === "COMPLETED" ? 100 : (job.progress_percent || 0)), 0) / group.jobs.length));
  }
  return groups.sort((a, b) => b.representative.id - a.representative.id);
}

function isoFromInput(value: string): string {
  if (!value) return "";
  const normalized = value.endsWith("Z") || /[+-]\d{2}:?\d{2}$/.test(value) ? value : `${value}Z`;
  return new Date(normalized).toISOString();
}

function inputFromIso(value: string | null): string {
  if (!value) return "";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "" : date.toISOString().slice(0, 16);
}

export function HistoricalReloadPage() {
  const [searchParams] = useSearchParams();
  const [reloadScope, setReloadScope] = useState<ReloadScope>("tag");
  const [server, setServer] = useState<"PIMS" | "SIP">("PIMS");
  const [equipmentId, setEquipmentId] = useState("");
  const [sectionId, setSectionId] = useState("");
  const [tagId, setTagId] = useState("");
  const [start, setStart] = useState("");
  const [end, setEnd] = useState("");
  const [missingOnly, setMissingOnly] = useState(true);
  const [statusFilter, setStatusFilter] = useState<"all" | "active" | "paused" | "failed" | "completed">("all");
  const [tags, setTags] = useState<PiTag[]>([]);
  const [sections, setSections] = useState<Section[]>([]);
  const [equipmentNames, setEquipmentNames] = useState<Record<number, string>>({});
  const [tagsLoading, setTagsLoading] = useState(false);
  const [jobs, setJobs] = useState<HistoricalReloadJob[]>([]);
  const [counts, setCounts] = useState<HistoricalReloadCounts | null>(null);
  const [selectedJobIds, setSelectedJobIds] = useState<Set<number>>(new Set());
  const [currentReloadJobIds, setCurrentReloadJobIds] = useState<Set<number>>(new Set());
  const [summary, setSummary] = useState<HistoricalReloadSummary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [sortField, setSortField] = useState<SortField>("id");
  const [sortDirection, setSortDirection] = useState<SortDirection>("desc");
  const summaryTickRef = useRef(0);

  const [menu, setMenu] = useState<{ ids: number[]; x: number; y: number } | null>(null);
  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") close(); };
    window.addEventListener("click", close);
    window.addEventListener("keydown", escape);
    return () => {
      window.removeEventListener("click", close);
      window.removeEventListener("keydown", escape);
    };
  }, [menu]);

  const load = async (includeSummary = true) => {
    try {
      const listPromise = historicalReloadApi.list(
        statusFilter === "all" ? undefined : { limit: 500, status_filter: statusFilter },
      );
      const countsPromise = typeof historicalReloadApi.counts === "function"
        ? historicalReloadApi.counts()
        : Promise.resolve(null);
      const summaryPromise = includeSummary
        ? historicalReloadApi.summary()
        : Promise.resolve(null);
      const [nextJobs, nextCounts, nextSummary] = await Promise.all([listPromise, countsPromise, summaryPromise]);
      setJobs(nextJobs);
      if (nextCounts) setCounts(nextCounts);
      if (nextSummary) setSummary(nextSummary);
      setError(null);
      setSelectedJobIds((previous) => new Set([...previous].filter((id) => nextJobs.some((job) => job.id === id && SELECTABLE_STATUSES.includes(job.status)))));
    } catch { setError("Não foi possível carregar o estado das recargas."); }
  };
  useEffect(() => {
    summaryTickRef.current = 0;
    void load(true);
    const timer = window.setInterval(() => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      summaryTickRef.current = (summaryTickRef.current + 1) % 6;
      void load(summaryTickRef.current === 0);
    }, 10000);
    return () => window.clearInterval(timer);
  }, [statusFilter]);

  useEffect(() => {
    setTagsLoading(true);
    void Promise.all([
      loadAllPages(page => piTagsApi.list({ active: true, include_dependencies: true, page, page_size: 200 })),
      loadAllPages(page => equipmentsApi.list({ active: true, page, page_size: 200 })),
      loadAllPages(page => sectionsApi.list({ page, page_size: 200 })),
    ])
      .then(([loadedTags, loadedEquipments, loadedSections]) => {
        setTags(loadedTags);
        setEquipmentNames(Object.fromEntries(loadedEquipments.map((equipment) => [equipment.id, equipment.name || equipment.code])));
        setSections(loadedSections);
      })
      .catch(() => setError("Não foi possível carregar as tags e zonas ativas."))
      .finally(() => setTagsLoading(false));
  }, []);

  useEffect(() => {
    const tagIds = searchParams.get("tag_ids");
    if (tagIds) {
      setReloadScope("tag");
      setTagId(tagIds.split(",")[0].trim());
      setMissingOnly(true);
    }
    setStart(inputFromIso(searchParams.get("start_time")));
    setEnd(inputFromIso(searchParams.get("end_time")));
  }, [searchParams]);

  useEffect(() => {
    if (!tagId || !tags.length) return;
    const selected = tags.find((tag) => tag.id === Number(tagId));
    if (selected) {
      setEquipmentId(String(selected.equipment_id));
      if (selected.section_id) {
        setSectionId(String(selected.section_id));
      }
    }
  }, [tagId, tags]);

  const tagsById = useMemo(() => new Map(tags.map((item) => [item.id, item])), [tags]);
  const sectionsById = useMemo(() => new Map(sections.map((item) => [item.id, item])), [sections]);

  const filteredSections = useMemo(() => {
    return sections.filter((sec) => !equipmentId || sec.equipment_id === Number(equipmentId));
  }, [sections, equipmentId]);

  const filteredTags = useMemo(() => {
    return tags.filter((tag) => !equipmentId || tag.equipment_id === Number(equipmentId));
  }, [tags, equipmentId]);
  const jobGroups = useMemo(() => groupReloadJobs(jobs), [jobs]);

function resolveEquipmentLabel(
  job: HistoricalReloadJob,
  tag: PiTag | undefined,
  equipmentNames: Record<number, string>,
): string {
  if (tag) return equipmentNames[tag.equipment_id] ?? `#${tag.equipment_id}`;
  return job.equipment_name || "—";
}

function resolveSectionLabel(
  job: HistoricalReloadJob,
  tag: PiTag | undefined,
  sectionsById: Map<number, Section>,
): string {
  if (tag?.section_id) return sectionsById.get(tag.section_id)?.name || "";
  return job.section_name || "";
}

function resolveTagLabel(job: HistoricalReloadJob, tag: PiTag | undefined): string {
  if (tag) return `${tag.display_name} (${tag.pi_tag_name})`;
  if (job.tag_display_name && job.tag_name) return `${job.tag_display_name} (${job.tag_name})`;
  return job.tag_display_name || job.tag_name || String(job.tag_id);
}

  const sortedJobGroups = useMemo(() => {
    return [...jobGroups].sort((a, b) => {
      let cmp = 0;
      switch (sortField) {
        case "equipment": {
          const tagA = tagsById.get(a.representative.tag_id);
          const tagB = tagsById.get(b.representative.tag_id);
          const eqA = resolveEquipmentLabel(a.representative, tagA, equipmentNames);
          const eqB = resolveEquipmentLabel(b.representative, tagB, equipmentNames);
          cmp = (eqA === "—" ? "" : eqA).localeCompare(eqB === "—" ? "" : eqB, "pt-BR", { sensitivity: "base", numeric: true });
          break;
        }
        case "tag": {
          const tagA = tagsById.get(a.representative.tag_id);
          const tagB = tagsById.get(b.representative.tag_id);
          const nameA = resolveTagLabel(a.representative, tagA);
          const nameB = resolveTagLabel(b.representative, tagB);
          cmp = nameA.localeCompare(nameB, "pt-BR", { sensitivity: "base", numeric: true });
          break;
        }
        case "progress": {
          cmp = a.progressPercent - b.progressPercent;
          break;
        }
        case "mode": {
          const modeA = a.representative.mode;
          const modeB = b.representative.mode;
          cmp = modeA.localeCompare(modeB, "pt-BR", { sensitivity: "base" });
          break;
        }
        case "period": {
          cmp = new Date(a.start).getTime() - new Date(b.start).getTime();
          break;
        }
        case "status": {
          const getStatusRank = (group: HistoricalReloadGroup): number => {
            if (group.isActivelyProcessing) return 0;
            if (group.status === "RUNNING") return 1;
            if (group.status === "PENDING") return 2;
            if (group.status === "COMPLETED") return 3;
            if (group.status === "FAILED") return 4;
            if (group.status === "CANCELLED") return 5;
            return 6;
          };
          cmp = getStatusRank(a) - getStatusRank(b);
          break;
        }
        case "id":
        default: {
          cmp = a.representative.id - b.representative.id;
          break;
        }
      }

      if (cmp !== 0) {
        return sortDirection === "asc" ? cmp : -cmp;
      }

      // Tiebreaker: always order by id descending to guarantee stable rows
      return b.representative.id - a.representative.id;
    });
  }, [jobGroups, sortField, sortDirection, tags, equipmentNames]);

  const handleSort = (field: SortField) => {
    if (sortField === field) {
      setSortDirection((prev) => (prev === "asc" ? "desc" : "asc"));
    } else {
      setSortField(field);
      if (["id", "progress", "period"].includes(field)) {
        setSortDirection("desc");
      } else {
        setSortDirection("asc");
      }
    }
  };

  const renderSortIcon = (field: SortField) => {
    if (sortField !== field) {
      return <i className="bi bi-arrow-down-up text-muted ms-1" style={{ fontSize: "0.75rem", opacity: 0.35 }} />;
    }
    return sortDirection === "asc" ? (
      <i className="bi bi-arrow-up text-primary ms-1" style={{ fontSize: "0.8rem" }} />
    ) : (
      <i className="bi bi-arrow-down text-primary ms-1" style={{ fontSize: "0.8rem" }} />
    );
  };

  const activeJobs = jobs.filter((job) => ["PENDING", "RUNNING", "PAUSED"].includes(job.status));
  const activeGroups = jobGroups.filter((group) => group.cancellableJobs.length > 0);
  const processingGroups = jobGroups.filter(group => group.isActivelyProcessing);
  const processingLabels = processingGroups.map(({ representative }) => {
    const tag = tagsById.get(representative.tag_id);
    const label = tag?.display_name || representative.tag_display_name || representative.tag_name;
    return label ? `#${representative.id} ${label}` : `#${representative.id}`;
  });
  const selectableJobs = jobs.filter(job => SELECTABLE_STATUSES.includes(job.status));
  const pauseIds = activeJobs.filter(job => job.status !== "PAUSED" && selectedJobIds.has(job.id)).map(job => job.id);
  const resumeIds = activeJobs.filter(job => job.status === "PAUSED" && selectedJobIds.has(job.id)).map(job => job.id);
  const retryIds = selectableJobs.filter(job => job.status === "FAILED" && selectedJobIds.has(job.id)).map(job => job.id);
  const cancellableSelectedIds = activeJobs.filter(job => selectedJobIds.has(job.id)).map(job => job.id);
  const allSelected = selectableJobs.length > 0 && selectableJobs.every(job => selectedJobIds.has(job.id));
  const hasPausedJobs = (counts?.paused ?? 0) > 0 || jobs.some((job) => job.status === "PAUSED");
  const hasFailedOrPartialJobs = (counts?.failed ?? 0) > 0 || jobs.some((job) => job.status === "FAILED" || job.status === "PARTIAL");
  const progressJobs = currentReloadJobIds.size
    ? jobs.filter((job) => currentReloadJobIds.has(job.id))
    : activeJobs;
  const etaMinutes = useReloadEta(jobs, currentReloadJobIds);
  const hasRunnableProgressJobs = progressJobs.some(isRunnable);
  const hasPausedProgressJobs = progressJobs.some(job => job.status === "PAUSED");
  const progressPercent = progressJobs.length
    ? Math.min(100, Math.max(0, progressJobs.reduce((total, job) => total + (job.status === "COMPLETED" ? 100 : (job.progress_percent || 0)), 0) / progressJobs.length))
    : 0;

  const toggleGroupSelection = (selectable: HistoricalReloadJob[]) => {
    setSelectedJobIds((previous) => {
      const next = new Set(previous);
      const selected = selectable.every((job) => next.has(job.id));
      selectable.forEach((job) => {
        if (selected) next.delete(job.id); else next.add(job.id);
      });
      return next;
    });
  };

  const toggleSelectAll = () => {
    setSelectedJobIds(allSelected ? new Set() : new Set(selectableJobs.map(job => job.id)));
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setError(null);
    setMessage(null);
    if (!start || !end) {
      setError("Informe o período em UTC.");
      return;
    }
    const startMs = Date.parse(isoFromInput(start));
    const endMs = Date.parse(isoFromInput(end));
    const nowMs = Date.now() + 60000;
    if (Number.isNaN(startMs) || Number.isNaN(endMs)) {
      setError("Informe datas válidas em UTC.");
      return;
    }
    if (startMs > nowMs) {
      setError("A data de início não pode ser no futuro.");
      return;
    }
    if (endMs > nowMs) {
      setError("A data de término não pode ser no futuro.");
      return;
    }
    if (startMs >= endMs) {
      setError("A data inicial deve ser anterior à data final.");
      return;
    }
    if (!equipmentId) {
      setError("Selecione um equipamento.");
      return;
    }
    if (reloadScope === "section" && !sectionId) {
      setError("Selecione uma zona / seção.");
      return;
    }
    if (reloadScope === "tag" && !tagId) {
      setError("Selecione uma tag.");
      return;
    }

    const eqName = equipmentNames[Number(equipmentId)] || `#${equipmentId}`;
    let confirmPrompt = "";
    if (reloadScope === "equipment") {
      const count = tags.filter((t) => t.equipment_id === Number(equipmentId)).length;
      confirmPrompt = `Confirmar a criação da recarga histórica para TODAS as ${count} tags do equipamento "${eqName}"?`;
    } else if (reloadScope === "section") {
      const sec = sections.find((s) => s.id === Number(sectionId));
      const secName = sec ? (sec.name || sec.code) : `#${sectionId}`;
      const count = tags.filter((t) => t.section_id === Number(sectionId) && t.equipment_id === Number(equipmentId)).length;
      confirmPrompt = `Confirmar a criação da recarga histórica para as ${count} tags da zona/seção "${secName}" (${eqName})?`;
    } else {
      const tg = tags.find((t) => t.id === Number(tagId));
      const tgName = tg ? `${tg.display_name} (${tg.pi_tag_name})` : `#${tagId}`;
      confirmPrompt = `Confirmar a criação da recarga histórica para a tag "${tgName}"?`;
    }

    if (!window.confirm(confirmPrompt)) return;

    const payload: HistoricalReloadRequest = {
      start_time: isoFromInput(start),
      end_time: isoFromInput(end),
      mode: "recorded",
      all_active: false,
      missing_only: missingOnly,
      ...(reloadScope === "equipment" ? { equipment_id: Number(equipmentId) } : {}),
      ...(reloadScope === "section" ? { section_id: Number(sectionId) } : {}),
      ...(reloadScope === "tag" ? { tag_id: Number(tagId) } : {}),
    };

    try {
      const created = await historicalReloadApi.create(payload);
      setCurrentReloadJobIds(new Set(created.map((job) => job.id)));
      setMessage(created.length
        ? `${created.length} intervalo(s) na fila para ${new Set(created.map((job) => job.tag_id)).size} tag(s).`
        : "O período selecionado já tem cobertura completa.");
      await load(true);
    } catch (reason) {
      setError(
        reason instanceof ApiError && reason.message
          ? reason.message
          : "Recarga rejeitada. Verifique o período UTC, a seleção e o limite de um ano."
      );
    }
  };

  const [pausing, setPausing] = useState(false);
  const [resuming, setResuming] = useState(false);
  const [retryingJobId, setRetryingJobId] = useState<number | null>(null);
  const controlReload = async (action: "pause" | "resume" | "prioritize" | "run-now" | "retry" | "focus", ids: number[]) => {
    setMenu(null);
    if (action === "pause") setPausing(true);
    if (action === "resume") setResuming(true);
    if (action === "retry") setRetryingJobId(ids[0]);
    try {
      await historicalReloadApi.control(action, ids);
      if (action === "retry") {
        const retried = new Set(ids);
        setSelectedJobIds(previous => new Set([...previous].filter(id => !retried.has(id))));
      }
      await load();
      setMessage({ pause: "Recarga pausada.", resume: "Recarga recolocada na fila.", prioritize: "Prioridade aplicada à recarga.", "run-now": "Início imediato solicitado.", retry: "Recarga recolocada na fila a partir do progresso salvo.", focus: "Recarga reservada para execução até concluir." }[action]);
    } catch {
      setError("Não foi possível alterar a recarga. Atualize a lista e tente novamente.");
    } finally {
      if (action === "pause") setPausing(false);
      if (action === "resume") setResuming(false);
      if (action === "retry") setRetryingJobId(null);
    }
  };

  const cancelGroup = async (group: HistoricalReloadGroup) => {
    const ids = group.cancellableJobs.map((job) => job.id);
    if (!ids.length) return;
    if (!window.confirm("Cancelar esta recarga?")) return;
    try {
      await historicalReloadApi.cancelBatch(ids);
      setSelectedJobIds((previous) => new Set([...previous].filter((id) => !ids.includes(id))));
      await load();
    } catch { setError("Não foi possível cancelar a recarga."); }
  };

  const cancelSelected = async () => {
    const ids = activeJobs.filter(job => selectedJobIds.has(job.id)).map(job => job.id);
    if (!ids.length) return;
    if (!window.confirm(`Cancelar ${ids.length} job(s) selecionado(s)?`)) return;
    setError(null); setMessage(null);
    try {
      const cancelled = await historicalReloadApi.cancelBatch(ids);
      const count = cancelled.filter((job) => job.status === "CANCELLED").length;
      const cancelledIds = new Set(cancelled.filter(job => job.status === "CANCELLED").map(job => job.id));
      setSelectedJobIds(previous => new Set([...previous].filter(id => !cancelledIds.has(id))));
      setMessage(`${count} job(s) cancelado(s).`);
      await load();
    } catch { setError("Não foi possível cancelar os jobs selecionados."); }
  };

  const clearTerminal = async () => {
    if (!window.confirm("Remover todos os jobs COMPLETED e CANCELLED? Amostras e coverage não serão alterados.")) return;
    setError(null); setMessage(null);
    try {
      const result = await historicalReloadApi.clearTerminal();
      setMessage(`${result.deleted} job(s) concluído(s)/cancelado(s) removido(s).`);
      await load(true);
    } catch { setError("Não foi possível limpar os jobs finalizados."); }
  };

  const clearPaused = async () => {
    if (!window.confirm("Remover todos os jobs PAUSED da fila (além de concluídos e cancelados)? Amostras e cobertura não serão alterados.")) return;
    setError(null); setMessage(null);
    try {
      const result = await historicalReloadApi.clearTerminal({ include_paused: true });
      setMessage(`${result.deleted} job(s) removido(s) da fila.`);
      await load(true);
    } catch { setError("Não foi possível limpar os jobs pausados."); }
  };

  const clearFailedAndPartial = async () => {
    if (!window.confirm("Remover todos os jobs FAILED e PARTIAL (além de concluídos e cancelados)? Amostras e cobertura já gravados serão preservados.")) return;
    setError(null); setMessage(null);
    try {
      const result = await historicalReloadApi.clearTerminal({ include_failed: true });
      setMessage(`${result.deleted} job(s) falho(s)/parcial(is) removido(s).`);
      await load(true);
    } catch { setError("Não foi possível limpar os jobs falhos/parciais."); }
  };

  const removeGroup = async (group: HistoricalReloadGroup) => {
    const removable = group.jobs.filter((item) => !["PENDING", "RUNNING", "PAUSED"].includes(item.status));
    if (!removable.length) return;
    const rep = group.representative;
    const prompt = removable.length === 1
      ? `Remover somente o registro da recarga #${rep.id}? As amostras históricas e a cobertura serão preservadas.`
      : `Remover os ${removable.length} registros deste grupo (a partir de #${rep.id})? As amostras históricas e a cobertura serão preservadas.`;
    if (!window.confirm(prompt)) return;
    setError(null); setMessage(null);
    try {
      await Promise.all(removable.map((item) => historicalReloadApi.deleteJob(item.id)));
      const removedIds = new Set(removable.map((item) => item.id));
      setJobs((previous) => previous.filter((item) => !removedIds.has(item.id)));
      setSelectedJobIds((previous) => {
        const next = new Set(previous);
        removedIds.forEach((id) => next.delete(id));
        return next;
      });
      setMessage(
        removable.length === 1
          ? `Registro da recarga #${rep.id} removido. Amostras históricas e cobertura foram preservadas.`
          : `${removable.length} registros removidos. Amostras históricas e cobertura foram preservadas.`
      );
    } catch { setError(`Não foi possível remover o registro da recarga #${rep.id}.`); }
  };

  return <>
    <div className="mb-3"><Form.Label className="me-2">Servidor</Form.Label><ButtonGroup size="sm"><Button variant={server === "PIMS" ? "primary" : "outline-primary"} onClick={() => setServer("PIMS")}>PIMS</Button><Button variant={server === "SIP" ? "primary" : "outline-primary"} onClick={() => setServer("SIP")}>SIP</Button></ButtonGroup></div>
    {server === "SIP" ? <SipReloadPanel /> : <>
    <Card className="piad-card mb-3"><Card.Header>Recarga histórica TimescaleDB</Card.Header><Card.Body>
      <Alert variant="info">As datas são convertidas para UTC. O período máximo é de um ano civil; a recarga não altera o banco original.</Alert>
      {error ? <Alert variant="danger">{error}</Alert> : null}{message ? <Alert variant="success">{message}</Alert> : null}
      <Form onSubmit={submit} className="row g-2">
        <div className="col-12 mb-1">
          <Form.Label className="d-block fw-semibold mb-1">Escopo da Recarga</Form.Label>
          <ButtonGroup size="sm">
            <Button
              type="button"
              variant={reloadScope === "tag" ? "primary" : "outline-primary"}
              onClick={() => setReloadScope("tag")}
            >
              <i className="bi bi-tag me-1" />
              Por Tag Específica
            </Button>
            <Button
              type="button"
              variant={reloadScope === "section" ? "primary" : "outline-primary"}
              onClick={() => setReloadScope("section")}
            >
              <i className="bi bi-diagram-3 me-1" />
              Por Zona / Seção
            </Button>
            <Button
              type="button"
              variant={reloadScope === "equipment" ? "primary" : "outline-primary"}
              onClick={() => setReloadScope("equipment")}
            >
              <i className="bi bi-cpu me-1" />
              Por Equipamento (Todas as Tags)
            </Button>
          </ButtonGroup>
        </div>

        <Form.Group controlId="reload-equipment" className={reloadScope === "section" ? "col-md-3" : reloadScope === "tag" ? "col-md-3" : "col-md-4"}>
          <Form.Label>Equipamento</Form.Label>
          <Form.Select
            value={equipmentId}
            onChange={(e) => {
              setEquipmentId(e.target.value);
              setSectionId("");
              setTagId("");
            }}
            required
            disabled={tagsLoading}
          >
            <option value="">{tagsLoading ? "Carregando equipamentos..." : "Selecione um equipamento"}</option>
            {Object.entries(equipmentNames)
              .sort(([, left], [, right]) => left.localeCompare(right))
              .map(([id, name]) => (
                <option key={id} value={id}>
                  {name}
                </option>
              ))}
          </Form.Select>
          {reloadScope === "equipment" && equipmentId && (
            <Form.Text className="text-muted d-block mt-1">
              {tags.filter((t) => t.equipment_id === Number(equipmentId)).length} tag(s) ativas neste equipamento.
            </Form.Text>
          )}
        </Form.Group>

        {reloadScope === "section" && (
          <Form.Group controlId="reload-section" className="col-md-3">
            <Form.Label>Zona / Seção</Form.Label>
            <Form.Select
              value={sectionId}
              onChange={(e) => {
                setSectionId(e.target.value);
                setTagId("");
              }}
              required
              disabled={tagsLoading || !equipmentId}
            >
              <option value="">
                {!equipmentId ? "Selecione primeiro o equipamento" : "Selecione uma seção/zona"}
              </option>
              {filteredSections.map((sec) => (
                <option key={sec.id} value={sec.id}>
                  {sec.name} ({sec.code})
                </option>
              ))}
            </Form.Select>
            {sectionId && (
              <Form.Text className="text-muted d-block mt-1">
                {tags.filter((t) => t.section_id === Number(sectionId) && t.equipment_id === Number(equipmentId)).length} tag(s) ativas nesta seção.
              </Form.Text>
            )}
          </Form.Group>
        )}

        {reloadScope === "tag" && (
          <Form.Group controlId="reload-tag" className="col-md-3">
            <Form.Label>Tag</Form.Label>
            <Form.Select
              value={tagId}
              onChange={(e) => setTagId(e.target.value)}
              required
              disabled={tagsLoading || !equipmentId}
            >
              <option value="">
                {!equipmentId ? "Selecione primeiro o equipamento" : tagsLoading ? "Carregando tags..." : "Selecione uma tag"}
              </option>
              {filteredTags.map((tag) => (
                <option key={tag.id} value={tag.id}>
                  {tag.display_name} · {tag.pi_tag_name} (#{tag.id})
                </option>
              ))}
            </Form.Select>
          </Form.Group>
        )}

        <Form.Group controlId="reload-start" className="col-md-3">
          <Form.Label>Início (UTC)</Form.Label>
          <Form.Control
            type="datetime-local"
            value={start}
            max={new Date().toISOString().slice(0, 16)}
            onChange={(e) => setStart(e.target.value)}
            required
          />
        </Form.Group>

        <Form.Group controlId="reload-end" className="col-md-3">
          <Form.Label>Fim (UTC)</Form.Label>
          <Form.Control
            type="datetime-local"
            value={end}
            max={new Date().toISOString().slice(0, 16)}
            onChange={(e) => setEnd(e.target.value)}
            required
          />
        </Form.Group>

        <Form.Group controlId="reload-mode" className="col-md-4">
          <Form.Label>Modo</Form.Label>
          <Form.Select value={missingOnly ? "missing" : "reconcile"} onChange={(event) => setMissingOnly(event.target.value === "missing")}>
            <option value="reconcile">Sincronizar período com o PI</option>
            <option value="missing">Preencher apenas lacunas</option>
          </Form.Select>
          <Form.Text>{missingOnly
            ? "Carrega os intervalos sem cobertura, com prioridade para as últimas 24 horas do período."
            : "Relê o período e aplica as inclusões, alterações e remoções do histórico PI."}</Form.Text>
        </Form.Group>

        <div className="col-12 mt-2">
          <Button type="submit">
            Recarregar período
          </Button>
        </div>
      </Form>
    </Card.Body></Card>
    {summary ? <Card className="piad-card mb-3"><Card.Body><strong>Resumo:</strong> {summary.total_active_tags} ativas, {summary.tags_with_data} com cobertura, {summary.tags_without_data} sem dados, {summary.partial_tags} parciais.</Card.Body></Card> : null}
    <Card className="piad-card"><Card.Header className="d-flex justify-content-between align-items-center flex-wrap gap-2">
      <div className="d-flex align-items-center gap-3 flex-wrap">
        <span className="fw-semibold">Recargas recentes</span>
        <div className="d-flex align-items-center gap-1">
          <Form.Label htmlFor="sort-select" className="mb-0 text-muted small text-nowrap">
            <i className="bi bi-sort-down me-1" />
            Ordenar por:
          </Form.Label>
          <Form.Select
            id="sort-select"
            size="sm"
            value={`${sortField}_${sortDirection}`}
            onChange={(e) => {
              const [field, direction] = e.target.value.split("_") as [SortField, SortDirection];
              setSortField(field);
              setSortDirection(direction);
            }}
            style={{ width: "auto", minWidth: "210px", fontSize: "0.85rem" }}
            aria-label="Ordenar recargas"
          >
            <option value="id_desc">Recarga (# mais recente)</option>
            <option value="id_asc">Recarga (# mais antiga)</option>
            <option value="equipment_asc">Equipamento (A – Z)</option>
            <option value="equipment_desc">Equipamento (Z – A)</option>
            <option value="tag_asc">Tag (A – Z alfabética)</option>
            <option value="tag_desc">Tag (Z – A alfabética)</option>
            <option value="progress_desc">Progresso (Maior primeiro)</option>
            <option value="progress_asc">Progresso (Menor primeiro)</option>
            <option value="mode_asc">Modo (A – Z)</option>
            <option value="mode_desc">Modo (Z – A)</option>
            <option value="period_desc">Período (Mais recente)</option>
            <option value="period_asc">Período (Mais antigo)</option>
            <option value="status_asc">Status (Ativos primeiro)</option>
            <option value="status_desc">Status (Finalizados primeiro)</option>
          </Form.Select>
        </div>
        <Form.Label htmlFor="status-filter-select" className="mb-0 text-muted small text-nowrap ms-2">
          Status:
        </Form.Label>
        <Form.Select
          id="status-filter-select"
          size="sm"
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value as typeof statusFilter)}
          style={{ width: "auto", fontSize: "0.85rem" }}
          aria-label="Filtrar recargas por status"
        >
          <option value="all">{counts ? `Todos (${counts.total})` : "Todos"}</option>
          <option value="active">{counts ? `Ativos (${counts.active})` : "Ativos"}</option>
          <option value="paused">{counts ? `Pausados (${counts.paused})` : "Pausados"}</option>
          <option value="failed">{counts ? `Falhos/Parciais (${counts.failed})` : "Falhos/Parciais"}</option>
          <option value="completed">{counts ? `Finalizados (${counts.completed})` : "Finalizados"}</option>
        </Form.Select>
      </div>
      <div className="d-flex gap-2 flex-wrap justify-content-end">
        <Button size="sm" variant="outline-secondary" onClick={toggleSelectAll} disabled={!selectableJobs.length}>{allSelected ? "Desmarcar todos" : "Selecionar todos"}</Button>
        {menu && <div role="group" aria-label="Ações da recarga" className="dropdown-menu show shadow"
          style={{ position: "fixed", left: menu.x, top: menu.y, zIndex: 1060 }}>
          {(["pause", "resume", "prioritize", "run-now", "focus"] as const).map(action => (
            <button key={action} type="button" className="dropdown-item"
              disabled={!jobs.some(job => menu.ids.includes(job.id) && (action === "resume"
                ? job.status === "PAUSED" : action === "run-now"
                  ? ["PENDING", "PAUSED"].includes(job.status) : ["PENDING", "RUNNING"].includes(job.status)))}
              onClick={() => void controlReload(action, menu.ids)}>
              {{ pause: "Pausar", resume: "Continuar", prioritize: "Dar prioridade", "run-now": "Executar agora", focus: "Recarregar até concluir" }[action]}
            </button>
          ))}
        </div>}
        <Button size="sm" variant="outline-secondary" onClick={() => void controlReload("pause", pauseIds)}
          disabled={!pauseIds.length || pausing}>
          {pausing ? "Pausando…" : `Pausar selecionadas (${pauseIds.length})`}
        </Button>
        <Button size="sm" variant="outline-secondary" onClick={() => void controlReload("resume", resumeIds)}
          disabled={!resumeIds.length || resuming}>
          {resuming ? "Retomando…" : `Continuar selecionadas (${resumeIds.length})`}
        </Button>
        <Button size="sm" variant="outline-danger" onClick={() => void cancelSelected()} disabled={!cancellableSelectedIds.length}>Cancelar selecionados ({cancellableSelectedIds.length})</Button>
        <Button size="sm" variant="outline-primary" onClick={() => void controlReload("retry", retryIds)}
          disabled={!retryIds.length || retryingJobId !== null}>
          {retryingJobId !== null ? "Reenfileirando…" : `Tentar novamente (${retryIds.length})`}
        </Button>
        <Button size="sm" variant="outline-secondary" onClick={() => void clearTerminal()}>Limpar concluídos/cancelados</Button>
        {hasFailedOrPartialJobs && (
          <Button size="sm" variant="outline-secondary" onClick={() => void clearFailedAndPartial()}>Limpar falhos/parciais</Button>
        )}
        {hasPausedJobs && (
          <Button size="sm" variant="outline-warning" onClick={() => void clearPaused()}>Limpar pausados</Button>
        )}
      </div>
    </Card.Header><Card.Body>
      {progressJobs.length ? (
        <div className="border rounded px-3 py-2 mb-3 bg-light" data-testid="reload-progress-line">
          <div className="d-flex justify-content-between align-items-center mb-1 flex-wrap gap-2">
            <div>
              <span>Progresso da recarga: </span>
              <strong>{progressPercent.toFixed(1)}% concluída</strong>
              {processingLabels.length > 0 && (
                <span className="ms-2 text-primary fw-semibold small">
                  <span className="spinner-grow spinner-grow-sm text-primary me-1" role="status" aria-hidden="true" style={{ width: "0.55rem", height: "0.55rem" }} />
                  Processando agora: {processingLabels.join(" · ")}
                </span>
              )}
            </div>
            {activeGroups.length > 1 && (
              <span className="text-muted small">
                {activeGroups.length} recargas no lote
              </span>
            )}
          </div>
          {(hasRunnableProgressJobs || hasPausedProgressJobs) && (
            <div className="small text-muted mb-1" title="Estimativa baseada no avanço recente das recargas em fila ou em execução.">
              {hasRunnableProgressJobs
                ? (etaMinutes === null ? "Estimativa de término em cálculo…" : `Tempo restante estimado: ${formatReloadEta(etaMinutes)}`)
                : "Recargas pausadas"}
              {hasRunnableProgressJobs && hasPausedProgressJobs && " · Recargas pausadas fora da estimativa"}
            </div>
          )}
          <ProgressBar
            now={progressPercent}
            variant={progressPercent >= 100 ? "success" : "primary"}
            animated={progressPercent > 0 && progressPercent < 100}
            style={{ height: "6px" }}
          />
        </div>
      ) : (
        <div className="text-muted mb-3">Nenhuma recarga ativa.</div>
      )}
      <Table responsive size="sm" className="align-middle">
        <thead>
          <tr>
            <th><Form.Check type="checkbox" checked={allSelected} onChange={toggleSelectAll} disabled={!selectableJobs.length} aria-label="Selecionar todas as recargas disponíveis" /></th>
            <th role="button" style={{ cursor: "pointer", userSelect: "none" }} onClick={() => handleSort("id")} title="Clique para ordenar por Recarga">Recarga {renderSortIcon("id")}</th>
            <th role="button" style={{ cursor: "pointer", userSelect: "none" }} onClick={() => handleSort("equipment")} title="Clique para ordenar por Equipamento">Equipamento {renderSortIcon("equipment")}</th>
            <th role="button" style={{ cursor: "pointer", userSelect: "none" }} onClick={() => handleSort("tag")} title="Clique para ordenar por Tag (ordem alfabética)">Tag {renderSortIcon("tag")}</th>
            <th role="button" style={{ minWidth: "150px", cursor: "pointer", userSelect: "none" }} onClick={() => handleSort("progress")} title="Clique para ordenar por Progresso">Progresso {renderSortIcon("progress")}</th>
            <th role="button" style={{ cursor: "pointer", userSelect: "none" }} onClick={() => handleSort("mode")} title="Clique para ordenar por Modo">Modo {renderSortIcon("mode")}</th>
            <th role="button" style={{ cursor: "pointer", userSelect: "none" }} onClick={() => handleSort("period")} title="Clique para ordenar por Período">Período {renderSortIcon("period")}</th>
            <th role="button" style={{ cursor: "pointer", userSelect: "none" }} onClick={() => handleSort("status")} title="Clique para ordenar por Status">Status {renderSortIcon("status")}</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {sortedJobGroups.map((group) => {
            const job = group.representative;
            const tag = tagsById.get(job.tag_id);
            const cancellable = group.cancellableJobs.length > 0;
            const percent = Math.max(0, Math.min(100, group.progressPercent));
            const isActivelyProcessing = Boolean(group.isActivelyProcessing);
            const isCompleted = group.status === "COMPLETED";
            const isQueued = group.status === "RUNNING" && !isActivelyProcessing;
            const isPending = group.status === "PENDING";
            const isFailed = group.status === "FAILED";
            const selectable = group.jobs.filter(item => SELECTABLE_STATUSES.includes(item.status));
            const isCancelled = group.status === "CANCELLED";
            const errorDetails = group.jobs.map(item => item.error_message).filter(Boolean).join("\n");
            const nextAttempt = group.jobs.find(item => item.next_attempt_at && Date.parse(item.next_attempt_at) > Date.now())?.next_attempt_at ?? null;
            const matStatus = job.materialization_status;
            const variant = isCompleted
              ? "success"
              : isActivelyProcessing
                ? "primary"
                : isFailed
                  ? "danger"
                  : isCancelled
                    ? "secondary"
                    : isQueued
                      ? "info"
                      : "secondary";

            return (
              <tr
                key={job.id}
                onContextMenu={(event) => {
                  if (!cancellable) { setMenu(null); return; }
                  event.preventDefault();
                  window.getSelection()?.removeAllRanges();
                  setMenu({ ids: group.cancellableJobs.map(item => item.id),
                    x: Math.max(0, Math.min(event.clientX, window.innerWidth - 190)),
                    y: Math.max(0, Math.min(event.clientY, window.innerHeight - 195)) });
                }}
                className={isActivelyProcessing ? "table-primary" : undefined}
              >
                <td>{selectable.length > 0 ? <Form.Check type="checkbox" checked={selectable.every((item) => selectedJobIds.has(item.id))} onChange={() => toggleGroupSelection(selectable)} aria-label={`Selecionar recarga ${job.id}`} /> : null}</td>
                <td>#{job.id}</td>
                <td>
                  {resolveEquipmentLabel(job, tag, equipmentNames)}
                  {(() => {
                    const secLabel = resolveSectionLabel(job, tag, sectionsById);
                    return secLabel ? (
                      <div className="text-muted" style={{ fontSize: "0.75rem" }}>
                        {secLabel}
                      </div>
                    ) : null;
                  })()}
                </td>
                <td>
                  {resolveTagLabel(job, tag)}
                  {(job.tag_active === false || (!tag && Boolean(job.tag_name || job.tag_display_name))) && (
                    <Badge bg="secondary" className="ms-1">Inativa</Badge>
                  )}
                </td>
                <td>
                  <div className="d-flex align-items-center gap-2" style={{ minWidth: "130px" }}>
                    <ProgressBar
                      now={percent}
                      variant={variant}
                      animated={isActivelyProcessing}
                      striped={isActivelyProcessing}
                      className="flex-grow-1 mb-0"
                      style={{ height: "10px", borderRadius: "5px" }}
                      aria-label={`Progresso: ${percent.toFixed(1)}%`}
                    />
                    <span
                      className={`small font-monospace ${isCompleted ? "fw-bold text-success" : isActivelyProcessing ? "fw-bold text-primary" : "text-muted"}`}
                      style={{ minWidth: "44px", textAlign: "right", fontSize: "0.8rem" }}
                    >
                      {percent.toFixed(1)}%
                    </span>
                  </div>
                </td>
                <td>{job.mode}</td>
                <td>{new Date(group.start).toLocaleString()} – {new Date(group.end).toLocaleString()}</td>
                <td>
                  {isCompleted ? (
                    <Badge bg="success">Concluído</Badge>
                  ) : isActivelyProcessing ? (
                    <Badge bg="primary" className="d-inline-flex align-items-center gap-1">
                      <span className="spinner-border spinner-border-sm" role="status" aria-hidden="true" style={{ width: "0.55rem", height: "0.55rem" }} />
                      Executando agora
                    </Badge>
                  ) : isQueued ? (
                    <Badge bg="info" text="dark">Aguardando recuperação</Badge>
                  ) : isPending ? (
                    <Badge bg="warning" text="dark">Na fila</Badge>
                  ) : group.status === "PAUSED" ? (
                    <Badge bg="secondary">Pausada</Badge>
                  ) : isFailed ? (
                    <Badge bg="danger">Falhou</Badge>
                  ) : group.status === "PARTIAL" ? (
                    <Badge bg="warning" text="dark">Concluído com lacunas</Badge>
                  ) : isCancelled ? (
                    <Badge bg="secondary">Cancelado</Badge>
                  ) : (
                    <Badge bg="secondary">{group.status}</Badge>
                  )}
                  {matStatus && !["NOT_REQUESTED", "COMPLETED"].includes(matStatus) && (
                    <Badge
                      bg={matStatus === "FAILED" ? "danger" : "light"}
                      text={matStatus === "FAILED" ? undefined : "dark"}
                      className="ms-1 border"
                      title={job.materialization_error ?? undefined}
                    >
                      CAGG: {matStatus}
                    </Badge>
                  )}
                  {isFailed && errorDetails && (
                    <div className="text-danger small mt-1" style={{ maxWidth: 260, whiteSpace: "pre-wrap" }}>
                      {errorDetails}
                    </div>
                  )}
                  {nextAttempt && (
                    <div className="text-muted small">
                      Próxima tentativa: {new Date(nextAttempt).toLocaleTimeString()}
                    </div>
                  )}
                </td>
                <td>{group.status === "PARTIAL" && <details className="mb-1">
                  <summary>Ver trechos pulados (UTC)</summary>
                  <pre className="small mb-0" style={{ whiteSpace: "pre-wrap" }}>{errorDetails}</pre>
                </details>}{group.jobs.some(item => item.stage === "FOCUS") && <Badge bg="info" className="me-2">Até concluir</Badge>}{group.jobs.some(item => item.stage === "RUN_NOW") && <Badge bg="primary" className="me-2">Início imediato</Badge>}{group.jobs.some(item => item.stage === "PRIORITY") && <Badge bg="info" className="me-2">Prioridade</Badge>}{cancellable ? <span className="d-inline-flex gap-1">
                  <Button
                    size="sm"
                    variant="outline-secondary"
                    aria-label={`Opções do job #${job.id}`}
                    title="Opções do job"
                    onClick={(event) => {
                      event.stopPropagation();
                      const rect = event.currentTarget.getBoundingClientRect();
                      setMenu({
                        ids: group.cancellableJobs.map((item) => item.id),
                        x: Math.max(0, Math.min(rect.left, window.innerWidth - 190)),
                        y: Math.max(0, Math.min(rect.bottom + 4, window.innerHeight - 195)),
                      });
                    }}
                  >
                    ⋮
                  </Button>
                  <Button size="sm" variant="outline-danger" onClick={() => void cancelGroup(group)}>Cancelar</Button>
                </span> : <Button size="sm" variant="outline-secondary" aria-label={`Remover job #${job.id}`} onClick={() => void removeGroup(group)}>Remover</Button>}</td>
              </tr>
            );
          })}
        </tbody>
      </Table>
    </Card.Body></Card>
    </>}
  </>;
}
