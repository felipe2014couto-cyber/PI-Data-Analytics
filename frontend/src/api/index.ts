import { httpClient } from "./http";
import type { DashboardItem } from "../utils/dashboardMenu";
import type {
  BoxPlotFilterRule,
  BoxPlotQualityFilter,
  BoxPlotRequest,
  BoxPlotResponse,
  ClassificationTag,
  Equipment,
  EquipmentCreate,
  EquipmentUpdate,
  ListParams,
  PaginatedResponse,
  PiHealth,
  PiTag,
  PiTagCreate,
  PiTagNormLimitsResponse,
  PiTagUpdate,
  PiTagValidationBatchResponse,
  PiTagValidationResult,
  SipSource,
  SipSourceCreate,
  SipSourceUpdate,
  SipDatabaseTag,
  SipDatabaseTagCreate,
  SipTableRowsResult,
  SipTableValidationResult,
  SipReloadJob,
  Section,
  SectionCreate,
  SectionUpdate,
  TimeSeries,
  TimeSeriesComparison,
  TimeSeriesComparisonRequest,
  TimeSeriesMode,
  DynamicAnalysisFilter,
  DataFilterConfiguration,
  VariableType,
  VariableTypeCreate,
  VariableTypeUpdate,
  AuthUser,
  AdminUserCreate,
  AdminUserUpdate,
  VisualConfiguration,
  VisualConfigurationDocument,
  VisualConfigurationVersion,
  CepAnalysisRequest,
  CepAnalysisAccepted,
  CepQueryResponse,
  CepQueryCancelled,
  CepVariableResult,
  CepVariableSeries,
  CepCursorPoint,
  HistoricalReloadCounts,
  HistoricalReloadJob,
  HistoricalReloadRequest,
  HistoricalReloadSummary,
  DatabaseHealthResponse,
  SectionDependenciesResponse,
  EquipmentDependenciesResponse,
  ExternalConnection,
  ExternalConnectionCreate,
  ExternalConnectionUpdate,
  ConnectionTestResult,
  QueryPolicy,
  AdminSession,
  AuditLogPage,
  SystemErrorItem,
  SystemErrorPage,
  AdminOpsOverview,
} from "../types";

export const authApi = {
  login(username: string, password: string) { return httpClient.post<AuthUser>("/auth/login", { username, password }); },
  logout() { return httpClient.post<void>("/auth/logout"); },
  me() { return httpClient.get<AuthUser>("/auth/me"); },
  changePassword(currentPassword: string, newPassword: string) { return httpClient.put<AuthUser>("/auth/change-password", { current_password: currentPassword, new_password: newPassword }); },
};

export const adminUsersApi = {
  list() { return httpClient.get<AuthUser[]>("/admin/users"); },
  create(payload: AdminUserCreate) { return httpClient.post<AuthUser>("/admin/users", payload); },
  update(id: string, payload: AdminUserUpdate) { return httpClient.put<AuthUser>(`/admin/users/${id}`, payload); },
  activate(id: string) { return httpClient.post<AuthUser>(`/admin/users/${id}/activate`); },
  deactivate(id: string) { return httpClient.post<AuthUser>(`/admin/users/${id}/deactivate`); },
  resetPassword(id: string, newPassword: string) { return httpClient.post<AuthUser>(`/admin/users/${id}/reset-password`, { new_password: newPassword }); },
};

export const historicalReloadApi = {
  create(payload: HistoricalReloadRequest) { return httpClient.post<HistoricalReloadJob[]>("/admin/historical-reloads", payload); },
  list(params?: { limit?: number; offset?: number; status_filter?: string }) {
    return httpClient.get<HistoricalReloadJob[]>("/admin/historical-reloads", {
      limit: params?.limit ?? 500,
      ...(params?.offset ? { offset: params.offset } : {}),
      ...(params?.status_filter && params.status_filter !== "all" ? { status_filter: params.status_filter } : {}),
    });
  },
  counts() { return httpClient.get<HistoricalReloadCounts>("/admin/historical-reloads/counts"); },
  summary() { return httpClient.get<HistoricalReloadSummary>("/admin/historical-reloads/summary"); },
  control(action: "pause" | "resume" | "prioritize" | "run-now" | "retry" | "focus", job_ids: number[]) {
    return httpClient.post<HistoricalReloadJob[]>(`/admin/historical-reloads/control/${action}`, { job_ids });
  },
  cancel(id: number) { return httpClient.post<HistoricalReloadJob>(`/admin/historical-reloads/${id}/cancel`); },
  cancelBatch(jobIds: number[]) {
    return httpClient.post<HistoricalReloadJob[]>("/admin/historical-reloads/cancel-batch", { job_ids: jobIds });
  },
  deleteJob(id: number) { return httpClient.delete<void>(`/admin/historical-reloads/${id}`); },
  clearTerminal(options?: { include_failed?: boolean; include_paused?: boolean }) {
    return httpClient.delete<{ deleted: number }>("/admin/historical-reloads/terminal", options);
  },
};

export const visualConfigurationsApi = {
  list() { return httpClient.get<VisualConfiguration[]>("/visual-configurations"); },
  get(id: string) { return httpClient.get<VisualConfiguration>(`/visual-configurations/${id}`); },
  create(name: string, document: VisualConfigurationDocument) { return httpClient.post<VisualConfiguration>("/visual-configurations", { name, document }); },
  update(id: string, expectedVersion: number, document: VisualConfigurationDocument) { return httpClient.put<VisualConfiguration>(`/visual-configurations/${id}`, { expected_version: expectedVersion, document }); },
  rename(id: string, expectedVersion: number, name: string) { return httpClient.post<VisualConfiguration>(`/visual-configurations/${id}/rename`, { expected_version: expectedVersion, name }); },
  history(id: string) { return httpClient.get<VisualConfigurationVersion[]>(`/visual-configurations/${id}/history`); },
  getVersion(id: string, version: number) { return httpClient.get<VisualConfigurationVersion>(`/visual-configurations/${id}/history/${version}`); },
  restore(id: string, expectedVersion: number, version: number) { return httpClient.post<VisualConfiguration>(`/visual-configurations/${id}/restore`, { expected_version: expectedVersion, version }); },
  remove(id: string) { return httpClient.delete<void>(`/visual-configurations/${id}`); },
};

function buildListQuery(params?: ListParams): Record<string, unknown> {
  if (!params) {
    return {};
  }
  return {
    page: params.page,
    page_size: params.page_size,
    search: params.search,
    active: params.active,
    equipment_id: params.equipment_id,
    section_id: params.section_id,
    variable_type_id: params.variable_type_id,
    validation_status: params.validation_status,
    include_dependencies: params.include_dependencies,
    process_type: params.process_type,
    group_code: params.group_code,
    classification_tag_id: params.classification_tag_id,
  };
}

export const equipmentsApi = {
  list(params?: ListParams, signal?: AbortSignal) {
    return httpClient.get<PaginatedResponse<Equipment>>("/equipments", buildListQuery(params), signal);
  },
  get(id: number) {
    return httpClient.get<Equipment>(`/equipments/${id}`);
  },
  create(payload: EquipmentCreate) {
    return httpClient.post<Equipment>("/equipments", payload);
  },
  update(id: number, payload: EquipmentUpdate) {
    return httpClient.put<Equipment>(`/equipments/${id}`, payload);
  },
  dependencies(id: number) {
    return httpClient.get<EquipmentDependenciesResponse>(`/equipments/${id}/dependencies`);
  },
  remove(id: number, cascade?: boolean) {
    return httpClient.delete<void>(`/equipments/${id}`, cascade ? { cascade: true } : undefined);
  },
};

export const sectionsApi = {
  list(params?: ListParams, signal?: AbortSignal) {
    return httpClient.get<PaginatedResponse<Section>>("/sections", buildListQuery(params), signal);
  },
  get(id: number) {
    return httpClient.get<Section>(`/sections/${id}`);
  },
  create(payload: SectionCreate) {
    return httpClient.post<Section>("/sections", payload);
  },
  update(id: number, payload: SectionUpdate) {
    return httpClient.put<Section>(`/sections/${id}`, payload);
  },
  dependencies(id: number) {
    return httpClient.get<SectionDependenciesResponse>(`/sections/${id}/dependencies`);
  },
  remove(id: number, cascade?: boolean) {
    return httpClient.delete<void>(`/sections/${id}`, cascade ? { cascade: true } : undefined);
  },
};

export const variableTypesApi = {
  list(params?: ListParams, signal?: AbortSignal) {
    return httpClient.get<PaginatedResponse<VariableType>>("/variable-types", buildListQuery(params), signal);
  },
  get(id: number) {
    return httpClient.get<VariableType>(`/variable-types/${id}`);
  },
  create(payload: VariableTypeCreate) {
    return httpClient.post<VariableType>("/variable-types", payload);
  },
  update(id: number, payload: VariableTypeUpdate) {
    return httpClient.put<VariableType>(`/variable-types/${id}`, payload);
  },
  remove(id: number) {
    return httpClient.delete<void>(`/variable-types/${id}`);
  },
};

export const classificationTagsApi = {
  list(params?: { search?: string }) {
    const query = params?.search ? `?search=${encodeURIComponent(params.search)}` : "";
    return httpClient.get<ClassificationTag[]>(`/classification-tags${query}`);
  },
  get(id: number) {
    return httpClient.get<ClassificationTag>(`/classification-tags/${id}`);
  },
  create(payload: { name: string }) {
    return httpClient.post<ClassificationTag>("/classification-tags", payload);
  },
  remove(id: number) {
    return httpClient.delete<void>(`/classification-tags/${id}`);
  },
};

export interface PiTagCsvRowError { row: number; column?: string | null; value?: string | null; message: string; }
export interface PiTagCsvRowPreview { row: number; values: Record<string, string | null>; valid: boolean; }
export interface PiTagReferenceMapping { column: "equipment_code" | "section_code" | "variable_type_code"; source: string; equipment_code?: string | null; target: string; name: string; action: "create" | "assign"; }
export interface PiTagCsvOptions { valid_only?: boolean; create_missing: boolean; mappings: PiTagReferenceMapping[]; }
export interface PiTagCsvValidationResponse { reference_mappings?: PiTagReferenceMapping[]; valid: boolean; total_rows: number; valid_count: number; invalid_count: number; ignored_example_rows: number; detected_encoding?: string | null; detected_delimiter?: string | null; had_bom?: boolean | null; errors: PiTagCsvRowError[]; preview: PiTagCsvRowPreview[]; }
export interface PiTagCsvImportResponse { imported_count: number; message: string; imported_rows?: number[]; skipped_count?: number; remaining_csv?: string | null; }

export interface ProductionUnitVariable {
  tag_id: number; tag_name: string; display_name: string; data_type: string; unit: string | null;
  sample_count: number; raw_sample_count: number; filtered_sample_count: number; excluded_quality_count: number;
  eligible_sample_count?: number | null; attended_sample_count?: number | null; attended_percent?: number | null;
  average: number | null; minimum: number | null;
  maximum: number | null; first_timestamp: string | null; last_timestamp: string | null;
  first_value: string | null; last_value: string | null;
}
export interface ProductionUnitSegment {
  segment_id: string; um_value: string | null; status: "ASSIGNED" | "UNASSIGNED";
  start_time: string; end_time: string; duration_seconds: number;
  start_reason: "QUERY_START" | "UM_TRANSITION" | "STATE_RECOVERED" | "UNKNOWN_STATE";
  end_reason: "NEXT_UM" | "QUERY_END" | "INVALID_UM_STATE";
  state_source_timestamp: string | null; variables: ProductionUnitVariable[];
}
export interface ProductionUnitAnalysisResponse {
  section_id: number | null; equipment_id: number; um_tag_id: number; um_tag_name: string; start_time: string; end_time: string;
  segments: ProductionUnitSegment[];
  strategy?: string; precomputed_segments?: number; runtime_segments?: number;
}

async function uploadPiTagCsv(path: string, file: File, options?: PiTagCsvOptions) {
  const form = new FormData(); form.append("file", file);
  if (options?.valid_only) form.append("valid_only", "true");
  if (options) { form.append("create_missing", String(options.create_missing)); form.append("mappings", JSON.stringify(options.mappings)); }
  const csrf = document.cookie.split("; ").find((entry) => entry.startsWith("pads_csrf="))?.split("=").slice(1).join("=");
  const response = await fetch(httpClient.buildUrl(path), { method: "POST", body: form, credentials: "include", headers: csrf ? { "X-CSRF-Token": decodeURIComponent(csrf) } : {} });
  const payload = await response.json();
  if (!response.ok) {
    const detail = payload?.error?.message ?? payload?.detail ?? "Erro ao processar arquivo CSV.";
    throw new Error(typeof detail === "string" ? detail : "Erro ao processar arquivo CSV.");
  }
  return payload;
}

export interface PiTagDeleteBatchResponse {
  deleted_count: number; pending_count: number; failed_count: number;
  results: { id: number; status: "deleted" | "pending" | "failed"; message?: string }[];
}

export const piTagsApi = {
  removeBatch(tag_ids: number[]) { return httpClient.post<PiTagDeleteBatchResponse>("/pi-tags/delete-batch", { tag_ids }); },
  async downloadCsvTemplate() {
    const response = await fetch(httpClient.buildUrl("/pi-tags/csv-template"), { credentials: "include" });
    if (!response.ok) throw new Error("Nao foi possivel baixar o modelo CSV.");
    return response.blob();
  },
  validateCsv(file: File, options?: PiTagCsvOptions) { return uploadPiTagCsv("/pi-tags/import-csv/validate", file, options) as Promise<PiTagCsvValidationResponse>; },
  importCsv(file: File, options?: PiTagCsvOptions) { return uploadPiTagCsv("/pi-tags/import-csv", file, options) as Promise<PiTagCsvImportResponse>; },
  list(params?: ListParams, signal?: AbortSignal) {
    return httpClient.get<PaginatedResponse<PiTag>>("/pi-tags", buildListQuery(params), signal);
  },
  get(id: number) {
    return httpClient.get<PiTag>(`/pi-tags/${id}`);
  },
  create(payload: PiTagCreate) {
    return httpClient.post<PiTag>("/pi-tags", payload);
  },
  update(id: number, payload: PiTagUpdate) {
    return httpClient.put<PiTag>(`/pi-tags/${id}`, payload);
  },
  remove(id: number) {
    return httpClient.delete<void>(`/pi-tags/${id}`);
  },
  validate(id: number) {
    return httpClient.post<PiTagValidationResult>(`/pi-tags/${id}/validate`);
  },
  validateBatch(tagIds?: number[]) {
    return httpClient.post<PiTagValidationBatchResponse>("/pi-tags/validate", { tag_ids: tagIds ?? null });
  },
  getNormLimits(
    id: number,
    params: {
      start_time: string;
      end_time: string;
      mode: TimeSeriesMode;
      interval?: string;
      max_count?: number;
    },
    signal?: AbortSignal,
  ) {
    const query: Record<string, unknown> = {
      start_time: params.start_time,
      end_time: params.end_time,
      mode: params.mode,
    };
    if (params.interval) query.interval = params.interval;
    if (params.max_count !== undefined) query.max_count = params.max_count;
    return httpClient.get<PiTagNormLimitsResponse>(`/pi-tags/${id}/norm-limits`, query, signal);
  },
  getDistinctValues(id: number, limit: number = 200, signal?: AbortSignal) {
    return httpClient.get<string[]>(`/pi-tags/${id}/distinct-values`, { limit }, signal);
  },
};

export const productionUnitsApi = {
  analyze(payload: { analysis_rule?: "OOC"; section_id?: number | null; equipment_id?: number; tag_ids: number[]; start_time: string; end_time: string;
    filter_configuration: DataFilterConfiguration & { filtersEnabled: boolean };
    analysis_filters: DynamicAnalysisFilter[] }, signal?: AbortSignal) {
    return httpClient.post<ProductionUnitAnalysisResponse>("/production-analysis/units", payload, signal);
  },
};

export const sipApi = {
  list(signal?: AbortSignal) {
    return httpClient.get<SipSource[]>("/sip/sources", undefined, signal);
  },
  inspectColumns(sql_text: string) {
    return httpClient.post<{ columns: string[] }>("/sip/columns", { sql_text });
  },
  create(payload: SipSourceCreate) {
    return httpClient.post<SipSource>("/sip/sources", payload);
  },
  update(id: number, payload: SipSourceUpdate) {
    return httpClient.put<SipSource>(`/sip/sources/${id}`, payload);
  },
  remove(id: number) {
    return httpClient.delete<void>(`/sip/sources/${id}`);
  },
};

export const sipDatabaseTagsApi = {
  list() { return httpClient.get<SipDatabaseTag[]>("/sip/database-tags"); },
  columns(id: number, signal?: AbortSignal) {
    return httpClient.get<{ columns: string[] }>(`/sip/database-tags/${id}/columns`, undefined, signal);
  },
  validate(payload: { sql_text: string; date_column?: string | null; preview_limit?: number }) {
    return httpClient.post<SipTableValidationResult>("/sip/database-tags/validate", payload);
  },
  create(payload: SipDatabaseTagCreate) { return httpClient.post<SipDatabaseTag>("/sip/database-tags", payload); },
  update(id: number, payload: SipDatabaseTagCreate) { return httpClient.put<SipDatabaseTag>(`/sip/database-tags/${id}`, payload); },
  remove(id: number) { return httpClient.delete<void>(`/sip/database-tags/${id}`); },
  rows(
    id: number,
    params?: { limit?: number; start_time?: string; end_time?: string; refresh?: boolean },
    signal?: AbortSignal,
  ) {
    return httpClient.get<SipTableRowsResult>(
      `/sip/database-tags/${id}/rows`,
      params
        ? {
            limit: params.limit,
            start_time: params.start_time,
            end_time: params.end_time,
            refresh: params.refresh ? "true" : undefined,
          }
        : undefined,
      signal,
    );
  },
  value(id: number) { return httpClient.get<{ id: number; value: string | number | boolean | null }>(`/sip/database-tags/${id}/value`); },
};

export const sipReloadApi = {
  list() { return httpClient.get<SipReloadJob[]>("/admin/sip-reloads"); },
  create(source_id: number, start_time: string, end_time: string) {
    return httpClient.post<SipReloadJob>("/admin/sip-reloads", { source_id, start_time, end_time });
  },
  cancel(id: number) { return httpClient.post<SipReloadJob>(`/admin/sip-reloads/${id}/cancel`); },
  clearTerminal() { return httpClient.delete<{ deleted: number }>("/admin/sip-reloads/terminal"); },
};

export const piApi = {
  health() {
    // The visualization reads the persisted worker state. It never pings PI.
    return httpClient.get<PiHealth>("/ingestion/health");
  },
};

export const timeSeriesApi = {
  compare(params: TimeSeriesComparisonRequest, signal?: AbortSignal) {
    return httpClient.post<TimeSeriesComparison>("/time-series/comparison", params, signal);
  },
  boxplot(params: BoxPlotRequest, signal?: AbortSignal) {
    return httpClient.post<BoxPlotResponse>("/time-series/boxplot", params, signal);
  },
  query(
    params: {
      tag_ids: number[];
      start_time: string;
      end_time: string;
      mode?: TimeSeriesMode;
      interval?: string;
      max_count?: number;
      resolution_mode?: string;
      target_points_per_tag?: number;
      relative_period?: boolean;
      query_id?: string;
      section_id?: number;
      analysis_filters?: DynamicAnalysisFilter[];
      filter_rules?: BoxPlotFilterRule[];
      quality_filter?: BoxPlotQualityFilter;
      timezone?: string;
      ignore_bad_quality?: boolean;
    },
    signal?: AbortSignal,
  ) {
    const query: Record<string, unknown> = {
      filter_rules: params.filter_rules && params.filter_rules.length > 0 ? JSON.stringify(params.filter_rules) : undefined,
      quality_filter: params.quality_filter ? JSON.stringify(params.quality_filter) : undefined,
      timezone: params.timezone,
      ignore_bad_quality: params.ignore_bad_quality,
      tag_ids: params.tag_ids,
      start_time: params.start_time,
      end_time: params.end_time,
      mode: params.mode,
      interval: params.interval,
      max_count: params.max_count,
      resolution_mode: params.resolution_mode,
      target_points_per_tag: params.target_points_per_tag,
      relative_period: params.relative_period,
      query_id: params.query_id,
      section_id: params.section_id,
      analysis_filters:
        params.analysis_filters && params.analysis_filters.length > 0
          ? JSON.stringify(params.analysis_filters)
          : undefined,
    };
    return httpClient.get<TimeSeries>("/time-series", query, signal);
  },
  cancelQuery(queryId: string) {
    return httpClient.post<{ query_id: string; cancelled: boolean }>(`/time-series/${queryId}/cancel`);
  },
  exportCsv(
    params: {
      tag_ids: number[];
      start_time: string;
      end_time: string;
      mode?: TimeSeriesMode;
      interval?: string;
      section_id?: number;
      analysis_filters?: DynamicAnalysisFilter[];
      filter_rules?: BoxPlotFilterRule[];
      quality_filter?: BoxPlotQualityFilter;
      timezone?: string;
      ignore_bad_quality?: boolean;
      layout?: "wide" | "long";
    },
    signal?: AbortSignal,
  ) {
    const query: Record<string, unknown> = {
      section_id: params.section_id,
      analysis_filters: params.analysis_filters && params.analysis_filters.length > 0 ? JSON.stringify(params.analysis_filters) : undefined,
      filter_rules: params.filter_rules && params.filter_rules.length > 0 ? JSON.stringify(params.filter_rules) : undefined,
      quality_filter: params.quality_filter ? JSON.stringify(params.quality_filter) : undefined,
      timezone: params.timezone,
      ignore_bad_quality: params.ignore_bad_quality,
      layout: params.layout,
      tag_ids: params.tag_ids,
      start_time: params.start_time,
      end_time: params.end_time,
      mode: params.mode,
      interval: params.interval,
    };
    const url = httpClient.buildUrl("/time-series/export", query);
    const csrf = document.cookie.split("; ").find((entry) => entry.startsWith("pads_csrf="))?.split("=").slice(1).join("=");
    return fetch(url, { method: "POST", signal, credentials: "include", headers: csrf ? { "X-CSRF-Token": decodeURIComponent(csrf) } : undefined });
  },
  exportXlsx(
    params: {
      tag_ids: number[];
      start_time: string;
      end_time: string;
      mode?: TimeSeriesMode;
      interval?: string;
      max_count?: number;
      section_id?: number;
      analysis_filters?: DynamicAnalysisFilter[];
      filter_rules?: BoxPlotFilterRule[];
      quality_filter?: BoxPlotQualityFilter;
      timezone?: string;
      ignore_bad_quality?: boolean;
    },
    signal?: AbortSignal,
  ) {
    const query: Record<string, unknown> = {
      section_id: params.section_id,
      analysis_filters: params.analysis_filters && params.analysis_filters.length > 0 ? JSON.stringify(params.analysis_filters) : undefined,
      filter_rules: params.filter_rules && params.filter_rules.length > 0 ? JSON.stringify(params.filter_rules) : undefined,
      quality_filter: params.quality_filter ? JSON.stringify(params.quality_filter) : undefined,
      timezone: params.timezone,
      ignore_bad_quality: params.ignore_bad_quality,
      max_count: params.max_count,
      tag_ids: params.tag_ids,
      start_time: params.start_time,
      end_time: params.end_time,
      mode: params.mode,
      interval: params.interval,
    };
    const url = httpClient.buildUrl("/time-series/export-xlsx", query);
    const csrf = document.cookie.split("; ").find((entry) => entry.startsWith("pads_csrf="))?.split("=").slice(1).join("=");
    return fetch(url, { method: "POST", signal, credentials: "include", headers: csrf ? { "X-CSRF-Token": decodeURIComponent(csrf) } : undefined });
  },
};

export const healthApi = {
  check() {
    return httpClient.get<{ status: string; application: string }>("/health");
  },
};

export const cepApi = {
  enablePanelSchedule(equipmentId: number) {
    return httpClient.put<{ enabled: boolean }>(`/cep/panel/${equipmentId}/schedule`);
  },
  getPanelSnapshot(equipmentId: number, period: number | "TM" | "TT" | "TN", after?: string) {
    return httpClient.get<{
      result: Extract<CepQueryResponse, { query_status: "completed" | "failed" }>;
      speed: CepVariableSeries | null;
      calculated_at: string;
    } | null>(`/cep/panel/${equipmentId}/snapshot`, {
      ...(typeof period === "number" ? { hours: period } : { shift: period }), after,
    });
  },
  getPanelSnapshotSegments(equipmentId: number, period: number | "TM" | "TT" | "TN", variableId?: number) {
    return httpClient.get<{
      segments?: NonNullable<CepVariableResult["specification_metrics"]>["capability_segments"];
      segments_by_variable?: Record<string, NonNullable<CepVariableResult["specification_metrics"]>["capability_segments"]>;
    }>(`/cep/panel/${equipmentId}/snapshot/segments`, {
      ...(typeof period === "number" ? { hours: period } : { shift: period }),
      ...(variableId !== undefined ? { variable_id: variableId } : {}),
    });
  },
  startAnalysis(payload: CepAnalysisRequest) {
    return httpClient.post<CepAnalysisAccepted>("/cep/analyze", payload);
  },
  getStatus(queryId: string) {
    return httpClient.get<CepQueryResponse>(`/cep/analyze/${queryId}`);
  },
  cancelAnalysis(queryId: string) {
    return httpClient.post<CepQueryCancelled>(`/cep/analyze/${queryId}/cancel`);
  },
  getVariableCursor(queryId: string, variableId: number, timestamp: string, signal?: AbortSignal) {
    return httpClient.get<CepCursorPoint>(`/cep/analyze/${queryId}/variables/${variableId}/cursor`, { timestamp, at_or_before: true }, signal);
  },
  getVariablePlot(queryId: string, variableId: number, start?: string, end?: string) {
    const params = new URLSearchParams({ target_points: "2000" });
    if (start) params.set("start_time", start);
    if (end) params.set("end_time", end);
    return httpClient.get<CepVariableSeries>(`/cep/analyze/${queryId}/variables/${variableId}/series?${params}`);
  },
  getVariableSeries(queryId: string, variableId: number) {
    return httpClient.get<CepVariableSeries>(`/cep/analyze/${queryId}/variables/${variableId}/series`);
  },
};

export const databaseHealthApi = {
  getHealth(refresh: boolean = false) {
    return httpClient.get<DatabaseHealthResponse>(`/database/health${refresh ? "?refresh=true" : ""}`);
  },
};

export const dashboardsApi = {
  getMenu() {
    return httpClient.get<{ items: DashboardItem[]; has_saved_menu: boolean }>("/dashboards/menu");
  },
  saveMenu(items: DashboardItem[]) {
    return httpClient.put<{ items: DashboardItem[]; has_saved_menu: boolean }>("/dashboards/menu", { items });
  },
  getLayout(dashboardId: string) {
    return httpClient.get<{
      placements: unknown[] | null;
      auto_refresh_seconds: number | null;
      updated_at?: string | null;
      updated_by?: string | null;
    }>(`/dashboards/${encodeURIComponent(dashboardId)}/layout`);
  },
  saveLayout(
    dashboardId: string,
    payload: { placements?: unknown[] | null; auto_refresh_seconds?: number | null },
  ) {
    return httpClient.put<{
      placements: unknown[] | null;
      auto_refresh_seconds: number | null;
      updated_at?: string | null;
      updated_by?: string | null;
    }>(`/dashboards/${encodeURIComponent(dashboardId)}/layout`, payload);
  },
};

export const adminOpsApi = {
  overview() {
    return httpClient.get<AdminOpsOverview>("/admin/ops/overview");
  },
  listConnections() {
    return httpClient.get<ExternalConnection[]>("/admin/ops/connections");
  },
  createConnection(payload: ExternalConnectionCreate) {
    return httpClient.post<ExternalConnection>("/admin/ops/connections", payload);
  },
  updateConnection(id: number, payload: ExternalConnectionUpdate) {
    return httpClient.put<ExternalConnection>(`/admin/ops/connections/${id}`, payload);
  },
  deleteConnection(id: number) {
    return httpClient.delete<void>(`/admin/ops/connections/${id}`);
  },
  testConnection(id: number, payload?: { config?: Record<string, unknown>; secret?: string | null }) {
    return httpClient.post<ConnectionTestResult>(`/admin/ops/connections/${id}/test`, payload ?? {});
  },
  getPolicy() {
    return httpClient.get<QueryPolicy>("/admin/ops/policy");
  },
  updatePolicy(payload: Omit<QueryPolicy, "updated_at" | "updated_by">) {
    return httpClient.put<QueryPolicy>("/admin/ops/policy", payload);
  },
  listSessions(params?: { include_revoked?: boolean; search?: string; limit?: number }) {
    return httpClient.get<AdminSession[]>("/admin/ops/sessions", params);
  },
  revokeSession(id: number) {
    return httpClient.post<AdminSession>(`/admin/ops/sessions/${id}/revoke`);
  },
  revokeUserSessions(userId: string) {
    return httpClient.post<{ revoked: number }>(`/admin/ops/sessions/revoke-user/${userId}`);
  },
  listAudit(params?: {
    action?: string;
    resource_type?: string;
    actor_username?: string;
    search?: string;
    limit?: number;
    offset?: number;
  }) {
    return httpClient.get<AuditLogPage>("/admin/ops/audit", params);
  },
  listErrors(params?: {
    resolved?: "open" | "resolved" | "all";
    source?: string;
    search?: string;
    limit?: number;
    offset?: number;
  }) {
    return httpClient.get<SystemErrorPage>("/admin/ops/errors", params);
  },
  resolveError(id: number) {
    return httpClient.post<SystemErrorItem>(`/admin/ops/errors/${id}/resolve`);
  },
  resolveAllErrors() {
    return httpClient.post<{ resolved: number }>("/admin/ops/errors/resolve-all");
  },
  clearResolvedErrors() {
    return httpClient.delete<{ deleted: number }>("/admin/ops/errors/resolved");
  },
};
