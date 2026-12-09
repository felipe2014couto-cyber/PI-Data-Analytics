export type PiTagDataType = "NUMERIC" | "NON_NUMERIC";

export type HistoricalReloadMode = "recorded";
export type HistoricalReloadJobMode = "recorded";

export interface HistoricalReloadRequest {
  start_time: string;
  end_time: string;
  mode: HistoricalReloadMode;
  tag_id?: number;
  variable_id?: number;
  equipment_id?: number;
  section_id?: number;
  all_active?: boolean;
  missing_only?: boolean;
}

export interface HistoricalReloadJob {
  id: number;
  tag_id: number;
  mode: HistoricalReloadJobMode;
  target_start: string;
  target_end: string;
  next_start: string | null;
  status: string;
  stage: string;
  progress_percent: number;
  attempts: number;
  error_message: string | null;
  lease_owner: string | null;
  lease_expires_at: string | null;
  heartbeat_at: string | null;
  next_attempt_at: string | null;
  created_at: string;
  updated_at: string;
  materialization_status?: string;
  materialization_error?: string | null;
  tag_name?: string | null;
  tag_display_name?: string | null;
  tag_active?: boolean | null;
  equipment_name?: string | null;
  section_name?: string | null;
}

export interface HistoricalReloadCounts {
  total: number;
  active: number;
  paused: number;
  failed: number;
  completed: number;
  by_status: Record<string, number>;
}

export interface HistoricalReloadSummary {
  total_active_tags: number;
  tags_with_data: number;
  tags_without_data: number;
  partial_tags: number;
  modes: Array<Record<string, unknown>>;
}

export type PiTagValidationStatus = "PENDING" | "VALID" | "INVALID" | "ERROR";

export interface Equipment {
  cep_operating_tag_id?: number | null;
  cep_operating_operator?: "eq" | "ne" | "gt" | "gte" | "lt" | "lte" | "contains" | null;
  cep_um_exclusions?: string | null;
  cep_operating_value?: string | null;
  id: number;
  code: string;
  name: string;
  description: string | null;
  active: boolean;
  created_at: string;
  updated_at: string;
}

export interface EquipmentCreate {
  cep_operating_tag_id?: number | null;
  cep_operating_operator?: "eq" | "ne" | "gt" | "gte" | "lt" | "lte" | "contains" | null;
  cep_um_exclusions?: string | null;
  cep_operating_value?: string | null;
  code: string;
  name: string;
  description?: string | null;
  active?: boolean;
}

export interface EquipmentUpdate {
  cep_operating_tag_id?: number | null;
  cep_operating_operator?: "eq" | "ne" | "gt" | "gte" | "lt" | "lte" | "contains" | null;
  cep_um_exclusions?: string | null;
  cep_operating_value?: string | null;
  code?: string;
  name?: string;
  description?: string | null;
  active?: boolean;
}

export type VariableFilterDataType = "REAL" | "STRING" | "DIGITAL";

export type AnalysisFilterType = "SELECTION" | "MIN_MAX" | "TEXT";

export interface SectionAnalysisTag {
  id: number;
  variable_type_id: number;
  variable_type_code: string;
  variable_type_name: string;
  filter_data_type: VariableFilterDataType;
  pi_tag_id: number;
  pi_tag_name: string;
  filter_type: AnalysisFilterType;
  section_tag_map?: Record<number, number>;
  pi_tag_ids?: number[];
}

export interface ConflictedVariable {
  variableTypeId: number;
  variableTypeCode: string;
  variableTypeName: string;
  details: Array<{ sectionId: number; sectionName: string; filterType: AnalysisFilterType }>;
}

export interface SectionAnalysisTagInput {
  variable_type_id: number;
  pi_tag_id: number;
  filter_type?: AnalysisFilterType;
}

export interface Section {
  id: number;
  equipment_id: number;
  code: string;
  name: string;
  description: string | null;
  active: boolean;
  process_type: string | null;
  group_code: string | null;
  classification_tag_ids: number[];
  width_tag_id: number | null;
  um_tag_id: number | null;
  thickness_tag_id: number | null;
  steel_type_tag_id: number | null;
  analysis_tags?: SectionAnalysisTag[];
  created_at: string;
  updated_at: string;
}

export interface SectionCreate {
  equipment_id: number;
  code: string;
  name: string;
  description?: string | null;
  active?: boolean;
  process_type?: string | null;
  group_code?: string | null;
  classification_tag_ids?: number[];
  width_tag_id?: number | null;
  um_tag_id?: number | null;
  thickness_tag_id?: number | null;
  steel_type_tag_id?: number | null;
  analysis_tags?: SectionAnalysisTagInput[] | null;
}

export interface SectionUpdate {
  equipment_id?: number;
  code?: string;
  name?: string;
  description?: string | null;
  active?: boolean;
  process_type?: string | null;
  group_code?: string | null;
  classification_tag_ids?: number[];
  width_tag_id?: number | null;
  um_tag_id?: number | null;
  thickness_tag_id?: number | null;
  steel_type_tag_id?: number | null;
  analysis_tags?: SectionAnalysisTagInput[] | null;
}

export interface VariableType {
  id: number;
  code: string;
  name: string;
  description: string | null;
  default_unit: string | null;
  filter_data_type: VariableFilterDataType;
  active: boolean;
  created_at: string;
  updated_at: string;
}

export interface VariableTypeCreate {
  code: string;
  name: string;
  description?: string | null;
  default_unit?: string | null;
  filter_data_type: VariableFilterDataType;
  active?: boolean;
}

export interface VariableTypeUpdate {
  code?: string;
  name?: string;
  description?: string | null;
  default_unit?: string | null;
  filter_data_type?: VariableFilterDataType;
  active?: boolean;
}

export interface DynamicAnalysisFilter {
  variable_type_id: number;
  min?: number | null;
  max?: number | null;
  expression?: string;
  value?: "ALL" | "ON" | "OFF" | string;
}

export type PiTagLifecycleStatus = "ACTIVE" | "INACTIVE" | "DELETION_PENDING";
export type PiTagBackfillStatus = "PENDING" | "RUNNING" | "COMPLETED" | "FAILED";

export interface PiTag {
  id: number;
  equipment_id: number;
  section_id: number | null;
  variable_type_id: number;
  pi_server: string;
  pi_tag_name: string;
  lower_limit_tag?: string | null;
  upper_limit_tag?: string | null;
  pi_web_id: string | null;
  display_name: string;
  description: string | null;
  engineering_unit: string | null;
  data_type: PiTagDataType;
  active: boolean;
  lifecycle_status?: PiTagLifecycleStatus;
  backfill_status?: PiTagBackfillStatus;
  validation_status: PiTagValidationStatus;
  validation_message: string | null;
  validated_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface SipSource {
  id: number;
  equipment_id: number;
  section_id: number | null;
  variable_type_id: number;
  name: string;
  sql_text: string;
  timestamp_column: string;
  value_column: string;
  active: boolean;
  created_at: string;
  updated_at: string;
}

export type SipSourceCreate = Omit<SipSource, "id" | "created_at" | "updated_at">;
export type SipSourceUpdate = Partial<SipSourceCreate>;

export interface SipDatabaseTag {
  id: number;
  equipment_id: number;
  section_id: number | null;
  variable_type_id: number | null;
  name: string;
  description: string | null;
  sql_text: string;
  value_column: string | null;
  date_column: string | null;
  default_row_limit: number;
  columns: string[];
  uses_period_binds: boolean;
  last_validated_at: string | null;
  active: boolean;
  created_at: string;
  updated_at: string;
}

export interface SipDatabaseTagCreate {
  equipment_id: number;
  section_id: number | null;
  variable_type_id?: number | null;
  name: string;
  description?: string | null;
  sql_text: string;
  value_column?: string | null;
  date_column?: string | null;
  default_row_limit: number;
  active: boolean;
}

export interface SipTableValidationResult {
  valid: boolean;
  read_only_enforced: boolean;
  normalized_sql: string | null;
  columns: string[];
  preview_rows: Record<string, unknown>[];
  row_count_preview: number;
  uses_period_binds: boolean;
  duration_ms: number;
  error: string | null;
}

export interface SipTableRowsResult {
  id: number;
  name: string;
  columns: string[];
  rows: Record<string, unknown>[];
  row_count: number;
  truncated: boolean;
  limit: number;
  duration_ms: number;
  cached: boolean;
  fetched_at: string;
}

export interface SipReloadJob {
  id: number;
  source_id: number;
  target_start: string;
  target_end: string;
  status: string;
  progress_percent: number;
  rows_written: number;
  error_message: string | null;
}


export interface PiTagCreate {
  equipment_id: number;
  section_id?: number | null;
  variable_type_id: number;
  pi_server: string;
  pi_tag_name: string;
  lower_limit_tag?: string | null;
  upper_limit_tag?: string | null;
  display_name: string;
  description?: string | null;
  engineering_unit?: string | null;
  data_type?: PiTagDataType;
  active?: boolean;
}

export interface PiTagUpdate {
  equipment_id?: number;
  section_id?: number | null;
  variable_type_id?: number;
  pi_server?: string;
  pi_tag_name?: string;
  lower_limit_tag?: string | null;
  upper_limit_tag?: string | null;
  display_name?: string;
  description?: string | null;
  engineering_unit?: string | null;
  data_type?: PiTagDataType;
  active?: boolean;
}

export interface PaginatedResponse<T> {
  items: T[];
  page: number;
  page_size: number;
  total: number;
  pages: number;
}

export interface ApiErrorBody {
  code: string;
  message: string;
  details?: unknown;
}

export interface ApiError {
  error: ApiErrorBody;
}

export type UserRole = "superadmin" | "admin" | "operator" | "user";
export interface AuthUser { equipment_ids?: number[]; id: string; username: string; role: UserRole; is_active: boolean; must_change_password: boolean; created_at: string; updated_at: string; last_login_at: string | null; }
export interface AdminUserCreate { equipment_ids?: number[]; username: string; password: string; role: UserRole; is_active?: boolean; }
export interface AdminUserUpdate { equipment_ids?: number[]; username?: string; role?: UserRole; is_active?: boolean; }

export interface ListParams {
  page?: number;
  page_size?: number;
  search?: string;
  active?: boolean;
  equipment_id?: number;
  section_id?: number;
  variable_type_id?: number;
  validation_status?: PiTagValidationStatus;
  include_dependencies?: boolean;
  process_type?: string;
  group_code?: string;
  classification_tag_id?: number;
}

// PI Web API integration types (Phase 2)

export type PiConnectionStatus = "connected" | "unavailable" | "not_configured" | "verifying";

export interface ClassificationTag {
  id: number;
  name: string;
  created_at: string;
  updated_at: string;
}

export interface ClassificationTag {
  id: number;
  name: string;
  created_at: string;
  updated_at: string;
}

export interface PiHealth {
  status: PiConnectionStatus;
  base_url: string | null;
  data_server: string | null;
  response_time_ms: number | null;
  message: string | null;
  error_code: string | null;
}

export interface PiTagValidationResult {
  tag_id: number;
  status: PiTagValidationStatus;
  web_id: string | null;
  message: string | null;
  validated_at: string | null;
  error_code?: string | null;
  metadata?: Record<string, unknown> | null;
}

export interface PiTagValidationBatchResponse {
  total: number;
  valid: number;
  invalid: number;
  error: number;
  results: PiTagValidationResult[];
}

export type TimeSeriesMode = "recorded";
export type ProductionUnitLegacyRule = "MEDIA" | "MIN" | "MAXIMO" | "OOC";
export type ProductionUnitRule =
  | ProductionUnitLegacyRule
  | "cp"
  | "cpk"
  | "cpkError"
  | "count"
  | "standardDeviation"
  | "standardDeviationError"
  | "meanAbsoluteError"
  | "meanSquaredError"
  | "maximumError"
  | "meanError"
  | "minimumError"
  | "ooc"
  | "oocMaeMaximum"
  | "oocMaeMean"
  | "pc"
  | "rootMeanSquaredError"
  | "total";

export type TimeAnalysisRule = "DEFAULT" | ProductionUnitRule;
export type ComparisonType = "periods" | "equipments" | "categories";

export type TimezoneId = "America/Sao_Paulo";
export type TimePreset = "PT15M" | "PT1H" | "PT8H" | "P1D" | "P7D";
export type RelativeTimeUnit = "minute" | "hour" | "day" | "week";
export type RelativeTimeReference = "now" | "startOfDay" | "endOfDay";

export type TimePeriod =
  | { kind: "preset"; preset: TimePreset }
  | { kind: "absolute"; start: string; end: string; timezone: TimezoneId }
  | {
      kind: "relative";
      amount: number;
      unit: RelativeTimeUnit;
      reference: RelativeTimeReference;
      timezone: TimezoneId;
    };

export type VisualizationType =
  | "automatic"
  | "line"
  | "states"
  | "histogram"
  | "boxplot"
  | "boxplotSimplified"
  | "scatter"
  | "bars"
  | "singleValue";

export type AnalysisModel = "unit" | "cyclic" | "oee" | "downtime" | "quality";
export type SeriesAxis = "primary" | "secondary";
export type ScatterRole = "none" | "x" | "y";

export interface SeriesAssignment {
  tagId: number;
  seriesInstanceId?: string;
  order: number;
  lineAxis: SeriesAxis;
  scatterRole: ScatterRole;
}

export type VisualLineStyle = "solid" | "dashed" | "dotted";

export interface VisualLimitLine {
  id: string;
  value: number;
  label: string;
  color: string;
  lineStyle: VisualLineStyle;
  width: number;
  visible: boolean;
}

export interface VisualNormLimitConfiguration {
  enabled: boolean;
  lowerColor: string;
  upperColor: string;
  lineStyle: VisualLineStyle;
  width: number;
}

export type ScaleMode = "common" | "secondary" | "separate";

export interface AxisRangeConfig {
  auto: boolean;
  min: number | null;
  max: number | null;
}

export interface MetricLimits {
  lowerSpecification?: number | null;
  upperSpecification?: number | null;
  lowerControl?: number | null;
  upperControl?: number | null;
}

export interface SeriesVisualConfiguration {
  seriesInstanceId: string;
  limits: VisualLimitLine[];
  normLimit: VisualNormLimitConfiguration | null;
  axisRange?: AxisRangeConfig;
}

export interface PiTagNormLimitPoint {
  timestamp: string;
  value: number | null;
  good?: boolean;
  questionable?: boolean;
  substituted?: boolean;
}

export interface PiTagNormLimitSeries {
  tag_name: string | null;
  points: PiTagNormLimitPoint[];
  coverage_gaps?: Array<[string, string]>;
  error?: string | null;
}

export interface PiTagNormLimitsResponse {
  source_tag_id: number;
  start_time: string;
  end_time: string;
  mode: "recorded";
  interval: string | null;
  lower: PiTagNormLimitSeries;
  upper: PiTagNormLimitSeries;
  errors: string[];
}

export interface VisualRulesState {
  enabled: boolean;
  selectedSeriesInstanceId: string | null;
  bySeries: Record<string, SeriesVisualConfiguration>;
  queryMode?: TimeSeriesMode;
  scaleMode?: ScaleMode;
  yAxisRange?: AxisRangeConfig;
  secondaryYAxisRange?: AxisRangeConfig;
}

export interface VisualConfigurationSidebarState {
  filters: {
    analysisModel: AnalysisModel;
    equipmentId: number | null;
    sectionId: number | null;
    variableTypeId: number | null;
    timePeriod: TimePeriod;
    timezone: TimezoneId;
    mode: TimeSeriesMode;
    interval: string;
    maxCount?: number;
    resolutionMode: string;
    targetPointsPerTag?: number;
    ignoreBadQuality: boolean;
    visualization: VisualizationType;
    timeAnalysisRule?: TimeAnalysisRule;
    filtersEnabled?: boolean;
    filterConfiguration: DataFilterConfiguration;
  };
  dynamicFilters?: Record<number, DynamicAnalysisFilter>;
  boxPlot?: { groupBy: BoxPlotGroupBy; showOutliers: boolean };
  cyclicLimits?: { enabled: boolean; selectedSeriesInstanceIds: string[] };
  selectedTagIds: number[];
  seriesAssignments: SeriesAssignment[];
  metricConfiguration: MetricConfiguration;
  comparison: {
    type: ComparisonType | "disabled";
    contextBEquipmentId: number | null;
    contextBCategoryId: number | null;
    contextBTagIds: number[];
    contextBStart: string;
    contextBEnd: string;
  };
}
export interface VisualConfigurationDocument { schema_version: 1; visual_rules: VisualRulesState; sidebar_state?: VisualConfigurationSidebarState; }
export interface VisualConfiguration { id: string; name: string; description: string | null; current_version: number; created_at: string; updated_at: string; document: VisualConfigurationDocument | null; }
export interface VisualConfigurationVersion { id: string; version: number; document: VisualConfigurationDocument; operation: string; created_at: string; }

export type AnalysisMetric =
  | "cp"
  | "cpk"
  | "cpkError"
  | "count"
  | "standardDeviation"
  | "standardDeviationError"
  | "meanAbsoluteError"
  | "meanSquaredError"
  | "maximum"
  | "maximumError"
  | "mean"
  | "meanError"
  | "minimum"
  | "minimumError"
  | "ooc"
  | "oocMaeMaximum"
  | "oocMaeMean"
  | "pc"
  | "rootMeanSquaredError"
  | "total";

export type MetricConfiguration =
  | { kind: "none" }
  | { kind: "single"; metric: "count" | "standardDeviation" | "maximum" | "mean" | "minimum" | "total" }
  | { kind: "specification"; metric: "cp" | "cpk" | "pc"; lowerSpecification: number | null; upperSpecification: number | null }
  | { kind: "control"; metric: "ooc"; lowerControl: number | null; upperControl: number | null }
  | { kind: "error"; metric: "standardDeviationError" | "meanAbsoluteError" | "meanSquaredError" | "maximumError" | "meanError" | "minimumError" | "rootMeanSquaredError"; actualTagId: number | null; referenceTagId: number | null; actualSeriesInstanceId?: string | null; referenceSeriesInstanceId?: string | null }
  | { kind: "errorCapability"; metric: "cpkError"; actualTagId: number | null; referenceTagId: number | null; actualSeriesInstanceId?: string | null; referenceSeriesInstanceId?: string | null; lowerSpecification: number | null; upperSpecification: number | null }
  | { kind: "oocError"; metric: "oocMaeMaximum" | "oocMaeMean"; actualTagId: number | null; referenceTagId: number | null; actualSeriesInstanceId?: string | null; referenceSeriesInstanceId?: string | null; lowerControl: number | null; upperControl: number | null };

export type MetricResultStatus = "ok" | "insufficientData" | "invalidConfiguration" | "calculationError";

interface MetricResultBase {
  metric: AnalysisMetric;
  seriesTagId: number | null;
  referenceTagId: number | null;
  seriesInstanceId?: string | null;
  referenceSeriesInstanceId?: string | null;
  unit: string | null;
  sampleCount: number;
  excludedCount: number;
  oocCount?: number;
  message: string;
}

export type MetricResult = MetricResultBase & (
  | { status: "ok"; value: number }
  | { status: Exclude<MetricResultStatus, "ok">; value: null }
);

/** Visual aggregate intervals, not PI measurements. The end is exclusive. */
export interface ProductionUnitAggregateInterval {
  eligibleSampleCount?: number;
  attendedSampleCount?: number;
  oocCount?: number;
  message?: string;
  start: number;
  end: number;
  um: string | null;
  value: number | null;
  rawSampleCount: number;
  filteredSampleCount: number;
  sampleCount: number;
}

export interface ProductionUnitAggregation {
  rule: ProductionUnitRule;
  segments: ProductionUnitAggregateInterval[];
}

export interface TimeSeriesPoint {
  timestamp: string;
  value: number | string | boolean | null;
  plot_min?: number | null;
  plot_max?: number | null;
  plot_first?: number | null;
  plot_last?: number | null;
  plot_avg?: number | null;
  plot_min_ts?: string | null;
  plot_max_ts?: string | null;
  plot_first_ts?: string | null;
  plot_last_ts?: string | null;
  plot_sample_count?: number | null;
  is_gapfilled?: boolean;
  is_render_sentinel?: boolean;
  is_boundary_seed?: boolean;
  valid_until?: string | null;
  has_previous_value?: boolean | null;
  good: boolean;
  questionable: boolean;
  substituted: boolean;
  elapsed_ms?: number | null;
  filtered_out?: boolean;
}

export type TimeSeriesDataType = "REAL" | "DIGITAL" | "STRING";

export interface TimeSeriesSeries {
  tag_id: number;
  tag_name: string;
  display_name: string;
  equipment: string | null;
  section: string | null;
  variable_type: string | null;
  unit: string | null;
  data_type?: TimeSeriesDataType | null;
  /** PI Point Step metadata; null means the source has not supplied it. */
  step?: boolean | null;
  unit_aggregation?: ProductionUnitAggregation;
  points: TimeSeriesPoint[];
  source_point_count?: number | null;
  returned_point_count?: number | null;
  sampled?: boolean | null;
  truncated?: boolean | null;
  chunk_count?: number | null;
  context_id?: "A" | "B" | null;
  context_label?: string | null;
  comparison_type?: ComparisonType | null;
  series_instance_id?: string | null;
  category?: string | null;
  original_start_time?: string | null;
  original_end_time?: string | null;
  original_tag_id?: number | null;
}

export interface QueryExecutionMetadata {
  server_filters_applied?: boolean | null;
  production_unit_segment_count?: number;
  source?: "timescaledb" | "pi_web_api" | "hybrid" | "sip" | null;
  effective_source_mode?: string | null;
  strategy?: string | null;
  resolution_mode: string;
  requested_target_points_per_tag?: number | null;
  effective_target_points_per_tag?: number | null;
  raw_point_count?: number | null;
  dynamic_bucket_seconds?: number | null;
  effective_interval?: string | null;
  plot_aggregate?: string | null;
  chunk_count?: number | null;
  subdivided_chunk_count?: number | null;
  pi_request_count?: number | null;
  visual_total_points?: number | null;
  sampled: boolean;
  partial: boolean;
  duration_ms?: number | null;
  cache_hit?: boolean | null;
  cache_age_ms?: number | null;
  webid_cache_hits?: number | null;
  webid_cache_misses?: number | null;
  streamset_used?: boolean | null;
  streamset_mode?: string | null;
  batch_count?: number | null;
  batch_size?: number | null;
  individual_fallback_requests?: number | null;
  retry_count?: number | null;
  batch_used?: boolean | null;
  streamset_group_count?: number | null;
  batch_subrequest_count?: number | null;
  initial_window_count?: number | null;
  window_split_count?: number | null;
  pi_http_requests?: number | null;
  pi_points_received?: number | null;
  points_returned?: number | null;
  rate_limit_count?: number | null;
  complete?: boolean | null;
  status?: "COMPLETE" | "PARTIAL" | null;
  real_points?: number | null;
  null_points?: number | null;
  uncovered_intervals?: Array<{ tag_id: number; start: string; end: string; reason: string }>;
  source_segments?: Array<{ tag_id: number; start: string; end: string; source: string; interval: string }>;
  truncated?: boolean | null;
  queue_wait_ms?: number | null;
  resolve_ms?: number | null;
  fetch_ms?: number | null;
  processing_ms?: number | null;
  total_ms?: number | null;
  query_id?: string | null;
  requested_start?: string | null;
  effective_start?: string | null;
  requested_end?: string | null;
  effective_end?: string | null;
  data_available_until?: string | null;
  freshness_lag_seconds?: number | null;
  is_stale?: boolean | null;
}

export interface TimeSeriesError {
  tag_id: number;
  code: string;
  message: string;
}

export interface TimeSeries {
  start_time: string;
  end_time: string;
  mode: TimeSeriesMode;
  series: TimeSeriesSeries[];
  errors: TimeSeriesError[];
  query_execution?: QueryExecutionMetadata | null;
}

export interface ComparisonContextRequest {
  context_id: "A" | "B";
  context_label: string;
  tag_ids: number[];
  start_time: string;
  end_time: string;
}

export interface TimeSeriesComparisonRequest {
  quality_filter?: BoxPlotQualityFilter;
  filter_rules?: BoxPlotFilterRule[];
  timezone?: string;
  ignore_bad_quality?: boolean;
  comparison_type: ComparisonType;
  contexts: [ComparisonContextRequest, ComparisonContextRequest];
  mode: TimeSeriesMode;
  interval?: string;
  max_count?: number;
  resolution_mode: string;
  target_points_per_tag: number;
  query_id: string;
}

export interface ComparisonContextResult {
  context_id: "A" | "B";
  context_label: string;
  start_time: string;
  end_time: string;
  time_series: TimeSeries | null;
  error: { code: string; message: string } | null;
  complete: boolean;
}

export interface TimeSeriesComparison {
  comparison_enabled: boolean;
  comparison_type: ComparisonType;
  contexts: ComparisonContextResult[];
  metadata: {
    comparison_enabled: boolean;
    comparison_type: ComparisonType;
    context_count: number;
    series_instance_count: number;
    points_received_by_context: Record<string, number>;
    points_returned_by_context: Record<string, number>;
    duration_ms_by_context: Record<string, number>;
    strategy_by_context: Record<string, string | null>;
    cache_hit_by_context: Record<string, boolean | null>;
    pi_requests_by_context?: Record<string, number>;
    duration_ms: number;
    complete: boolean;
    partial: boolean;
    query_id: string | null;
  };
}

export type BoxPlotGroupBy = "none" | "day" | "week" | "month" | "quarter";

export interface BoxPlotQualityFilter {
  exclude_bad: boolean;
  exclude_questionable: boolean;
  exclude_substituted: boolean;
}

export interface BoxPlotFilterRule {
  kind: "numeric" | "text" | "weekday" | "timeRange" | "excludeValue";
  tag_id?: number;
  operator?: string;
  value?: number | string | boolean | null;
  second_value?: number | null;
  section_tag_map?: Record<number, number>;
  case_sensitive?: boolean;
  value_type?: "number" | "string" | "boolean";
  days?: Weekday[];
  start_time?: string;
  end_time?: string;
  timezone?: string;
}

export interface BoxPlotRequest {
  tag_ids: number[];
  start_time: string;
  end_time: string;
  group_by: BoxPlotGroupBy;
  ignore_bad_quality: boolean;
  timezone?: string;
  section_id?: number;
  analysis_filters?: DynamicAnalysisFilter[];
  quality_filter?: BoxPlotQualityFilter;
  filter_rules?: BoxPlotFilterRule[];
  max_outliers_per_bucket?: number;
}

export interface BoxPlotBucket {
  key: string;
  label: string;
  bucket_start: string;
  bucket_end: string;
  count: number;
  min: number;
  lower_whisker: number;
  q1: number;
  median: number;
  q3: number;
  upper_whisker: number;
  max: number;
  mean: number | null;
  stddev: number | null;
  iqr: number;
  lower_fence: number;
  upper_fence: number;
  outlier_count: number;
  outlier_percentage: number;
  outliers: number[];
  outliers_truncated: boolean;
}

export interface BoxPlotSeries {
  tag_id: number;
  tag_name: string;
  display_name: string;
  unit: string | null;
  buckets: BoxPlotBucket[];
}

export interface BoxPlotExecutionMetadata {
  source: "cagg_daily" | "raw_sql" | "sqlite_fallback" | "mixed";
  duration_ms: number;
  used_approximate_percentiles: boolean;
  total_samples: number;
}

export interface BoxPlotResponse {
  start_time: string;
  end_time: string;
  group_by: BoxPlotGroupBy;
  timezone: string;
  series: BoxPlotSeries[];
  query_execution: BoxPlotExecutionMetadata;
}

// Phase 5.4 – Advanced filter types

export type NumericFilterOperator =
  | "equal"
  | "notEqual"
  | "greaterThan"
  | "greaterThanOrEqual"
  | "lessThan"
  | "lessThanOrEqual"
  | "between"
  | "outside";

export type TextFilterOperator =
  | "equal"
  | "notEqual"
  | "contains"
  | "startsWith"
  | "endsWith"
  | "wildcard";

export type Weekday =
  | "monday"
  | "tuesday"
  | "wednesday"
  | "thursday"
  | "friday"
  | "saturday"
  | "sunday";

export interface QualityFilterConfiguration {
  excludeBad: boolean;
  excludeQuestionable: boolean;
  excludeSubstituted: boolean;
}

export type DataFilterRule =
  | {
      id: string;
      kind: "numeric";
      enabled: boolean;
      tagId: number;
      seriesInstanceId?: string;
      sectionTagMap?: Record<number, number>;
      operator: NumericFilterOperator;
      value: number | null;
      secondValue: number | null;
    }
  | {
      id: string;
      kind: "text";
      enabled: boolean;
      tagId: number;
      seriesInstanceId?: string;
      sectionTagMap?: Record<number, number>;
      operator: TextFilterOperator;
      value: string;
      caseSensitive: boolean;
    }
  | {
      id: string;
      kind: "weekday";
      enabled: boolean;
      days: Weekday[];
      timezone: "America/Sao_Paulo";
    }
  | {
      id: string;
      kind: "timeRange";
      enabled: boolean;
      startTime: string;
      endTime: string;
      timezone: "America/Sao_Paulo";
    }
  | {
      id: string;
      kind: "excludeValue";
      enabled: boolean;
      tagId: number;
      seriesInstanceId?: string;
      valueType: "number" | "string" | "boolean";
      value: number | string | boolean;
      caseSensitive: boolean;
    };

export interface DataFilterConfiguration {
  quality: QualityFilterConfiguration;
  rules: DataFilterRule[];
}

export interface FilterApplicationSummary {
  receivedPoints: number;
  remainingPoints: number;
  removedPoints: number;
  removedByQuality: number;
  removedByNumeric: number;
  removedByText: number;
  removedByDateTime: number;
  removedByExclusion: number;
}

export interface FilterRuleResult {
  ruleId: string;
  removedPoints: number;
}

export interface FilterRuleError {
  ruleId?: string;
  message: string;
}

export interface FilterApplicationResult {
  filteredTimeSeries: TimeSeries;
  timeSeries?: TimeSeries;
  summary: FilterApplicationSummary;
  ruleResults: FilterRuleResult[];
  errors: FilterRuleError[];
}

// ---------------------------------------------------------------------------
// CEP Analysis types
// ---------------------------------------------------------------------------

export type CepQueryStatus = "pending" | "running" | "completed" | "failed" | "cancelled";
export type CepAnalysisStatus = "completed" | "partial" | "failed";
export type CepVariableStatus = "processed" | "no_data" | "error";

export type CepAnalysisBase = "cyclic" | "unit";

export interface CepAnalysisRequest {
  analysis_base?: CepAnalysisBase;
  start_time: string;
  end_time: string;
  equipment_id?: number | null;
  section_id?: number | null;
  variable_ids?: number[] | null;
  tag_id?: number;
  include_recorded?: boolean;
  align_recent_coverage?: boolean;
  use_registered_tag_limits?: boolean;
}

export interface CepAnalysisAccepted {
  query_id: string;
  query_status: "pending";
  message: string;
  progress_percent: number;
  completed_variables: number;
  total_variables: number;
}

export interface CepQueryPending {
  phase?: string;
  query_id: string;
  query_status: "pending";
  progress_percent: number;
  completed_variables: number;
  total_variables: number;
}

export interface CepQueryRunning {
  phase?: string;
  query_id: string;
  query_status: "running";
  started_at: string;
  progress_percent: number;
  completed_variables: number;
  total_variables: number;
}

export interface CepQueryCancelled {
  query_id: string;
  query_status: "cancelled";
  message: string;
  progress_percent: number;
  completed_variables: number;
  total_variables: number;
}

export interface CepAnalysisSummary {
  analysis_status: CepAnalysisStatus;
  overall_pct: number | null;
  total_variables: number;
  conformant_variables: number;
  non_conformant_variables: number;
  no_data_variables: number;
  failed_variables: number;
  evaluated_points?: number;
  unevaluated_points?: number;
  evaluation_coverage_pct?: number | null;
  evaluated_seconds?: number;
  unevaluated_seconds?: number;
  period_start: string;
  period_end: string;
}

export interface CepVariableResult {
  specification_metrics?: {
    ooc_pct?: number | null;
    mean_error?: number | null;
    capability_segments_count?: number;
    capability_segments: Array<{
      start: string; end: string; lower: number; upper: number; samples: number; cp: number; cpk: number;
    }>;
  } | null;
  variable_id: number;
  code: string;
  name: string;
  equipment_id: number;
  section_id: number;
  variable_type_id: number;
  reading_tag_id?: number | null;
  reading_tag_name?: string | null;
  lower_limit_tag_id?: number | null;
  lower_limit_tag_name?: string | null;
  upper_limit_tag_id?: number | null;
  upper_limit_tag_name?: string | null;
  reading_samples_count?: number;
  lower_limit_samples_count?: number;
  upper_limit_samples_count?: number;
  lower_seed_found?: boolean;
  upper_seed_found?: boolean;
  has_configured_limits?: boolean;
  conformity_pct: number | null;
  total_points: number;
  conformant: number;
  non_conformant: number;
  no_data: number;
  evaluated_points?: number;
  unevaluated_points?: number;
  evaluation_coverage_pct?: number | null;
  conformant_seconds?: number;
  non_conformant_seconds?: number;
  evaluated_seconds?: number;
  unevaluated_seconds?: number;
  no_data_reasons?: Record<string, number>;
  status: CepVariableStatus;
}

export interface CepDiagnostic {
  tag_id: number;
  tag_name: string;
  variable_ids: number[];
  error_code: string;
  message: string;
}

export interface CepRecordedPoint {
  timestamp: string;
  value: number | null;
  good: boolean;
  questionable: boolean;
  substituted: boolean;
}

export interface CepRecordedSeries {
  tag_id: number;
  tag_name: string;
  variable_ids: number[];
  points: CepRecordedPoint[];
  truncated: boolean;
  source_point_count: number | null;
}

export interface CepAnalysisMetadata {
  pi_request_count: number | null;
  pi_points_received: number | null;
  points_returned: number | null;
  webid_cache_hits: number | null;
  webid_cache_misses: number | null;
  duration_ms: number | null;
  tags_processed: number | null;
  tags_failed: number | null;
  webid_resolved: number | null;
  recorded_total_point_limit: number;
  recorded_returned_point_count: number;
  recorded_total_limit_reached: boolean;
  recorded_tags_not_acquired: string[];
  recorded_reading_tags_not_acquired?: string[];
  recorded_auxiliary_tags_not_acquired?: string[];
}

export interface CepAnalysisResult {
  analysis_base?: CepAnalysisBase;
  query_id: string;
  query_status: "completed" | "failed";
  summary: CepAnalysisSummary;
  variables: CepVariableResult[];
  diagnostics: CepDiagnostic[];
  recorded_series?: CepRecordedSeries[] | null;
  metadata: CepAnalysisMetadata;
  dashboard_metrics?: {
    base_unit_by_variable?: Record<string, { conformity_sum: number; evaluated: number }>;
    by_shift: Array<{ label: string; conformant: number; evaluated: number }>;
    by_unit: Array<{ label: string; conformant: number; evaluated: number }>;
    production_by_shift: Record<string, number> | null;
  } | null;
  progress_percent: number;
  completed_variables: number;
  total_variables: number;
}

export interface CepVariableSeriesPoint {
  timestamp: string;
  value: number | null;
  lower_limit: number | null;
  upper_limit: number | null;
}

export interface CepCursorPoint extends CepVariableSeriesPoint {
  requested_timestamp: string;
  um: string | null;
  um_tag_name: string | null;
  um_status: string;
  um_message: string | null;
}

export interface CepNonConformingPoint {
  timestamp: string;
  value: number;
  lower_limit: number | null;
  upper_limit: number | null;
}

export interface CepVariableSeries {
  source_point_count?: number | null;
  source_evaluated_point_count?: number | null;
  aggregated?: boolean;
  period_start?: string | null;
  period_end?: string | null;
  variable_id: number;
  variable_name: string;
  analysis_tag: string;
  lower_limit: number | null;
  upper_limit: number | null;
  points: CepVariableSeriesPoint[];
  plot_context_points?: CepVariableSeriesPoint[];
  non_conforming_points: CepNonConformingPoint[];
}

export type CepQueryResponse =
  | CepQueryPending
  | CepQueryRunning
  | CepQueryCancelled
  | CepAnalysisResult;

export type DatabaseHealthStatus = "healthy" | "warning" | "critical" | "unavailable";

export interface DatabaseConnectionInfo {
  reachable: boolean;
  latency_ms: number | null;
  name: string | null;
  postgresql_version: string | null;
  timescaledb_version: string | null;
  uptime_seconds: number | null;
  alembic_revision: string | null;
}

export interface StorageRelationInfo {
  schema_name: string;
  relation_name: string;
  relation_type: string;
  data_bytes: number;
  index_bytes: number;
  total_bytes: number;
  data_human: string;
  index_human: string;
  total_human: string;
}

export interface StorageInfo {
  database_bytes: number;
  database_human: string;
  tables_bytes: number;
  tables_human: string;
  tables_heap_bytes?: number;
  tables_heap_human?: string;
  indexes_bytes: number;
  indexes_human: string;
  toast_bytes: number;
  toast_human: string;
  pi_samples_bytes: number | null;
  pi_samples_human: string | null;
  recent_rowstore_bytes?: number | null;
  recent_rowstore_human?: string | null;
  historical_delta_rowstore_bytes?: number | null;
  historical_delta_rowstore_human?: string | null;
  columnstore_bytes?: number | null;
  columnstore_human?: string | null;
  rowstore_indexes_bytes?: number | null;
  rowstore_indexes_human?: string | null;
  continuous_aggregates_bytes?: number | null;
  continuous_aggregates_human?: string | null;
  compression_before_bytes?: number | null;
  compression_before_human?: string | null;
  compression_after_bytes?: number | null;
  compression_after_human?: string | null;
  compression_ratio_pct?: number | null;
  pi_backfill_bytes: number | null;
  pi_backfill_human: string | null;
  pi_ingestion_bytes: number | null;
  pi_ingestion_human: string | null;
  filesystem_available: boolean;
  filesystem_reason: string | null;
  largest_relations: StorageRelationInfo[];
}

export interface ConnectionsInfo {
  current: number;
  maximum: number;
  usage_percent: number;
  active: number;
  idle: number;
  idle_in_transaction: number;
  waiting: number;
  worker_leader_connections: number;
  long_transactions_count: number;
  oldest_transaction_seconds: number | null;
  long_queries_count: number;
  oldest_query_seconds: number | null;
  commits: number | null;
  rollbacks: number | null;
  deadlocks: number | null;
  temp_files: number | null;
  temp_bytes: number | null;
  temp_human: string | null;
  stats_reset: string | null;
}

export interface LocksInfo {
  total: number;
  granted: number;
  waiting: number;
  advisory_locks: number;
  blocked_sessions: number;
  oldest_wait_seconds: number | null;
}

export interface TimescaleInfo {
  available: boolean;
  version: string | null;
  hypertables: number;
  chunks: number;
  continuous_aggregates: number;
  total_jobs: number;
  failed_jobs: number;
  operational_failed_jobs?: number;
  telemetry_failed?: boolean;
  last_run_status: string | null;
  last_successful_finish: string | null;
  compression_enabled: boolean | null;
  retention_configured: boolean | null;
  columnstore_maintenance?: Record<string, any> | null;
}

export interface FreshnessInfo {
  latest_sample_at: string | null;
  latest_recorded_sample_at: string | null;
  lag_seconds: number | null;
  oldest_watermark: string | null;
  newest_watermark: string | null;
  ingestion_states: number;
  tags_in_backoff: number;
  tags_with_failures: number;
  backfill_jobs_by_status: Record<string, number>;
  expired_backfill_leases: number;
  consecutive_backfill_failures: number;
  last_success_at: string | null;
}

export interface HealthCheckItem {
  name: string;
  status: DatabaseHealthStatus;
  message: string;
}

export interface DatabaseHealthResponse {
  status: DatabaseHealthStatus;
  checked_at: string;
  duration_ms: number;
  cached: boolean;
  database: DatabaseConnectionInfo;
  storage: StorageInfo;
  connections: ConnectionsInfo;
  locks: LocksInfo;
  timescale: TimescaleInfo;
  freshness: FreshnessInfo;
  checks: HealthCheckItem[];
  unavailable_metrics: string[];
}

export interface DeleteDependencyItem {
  id: number;
  code: string;
  name: string;
}

export interface SectionDependenciesResponse {
  section: DeleteDependencyItem;
  cep_variables: DeleteDependencyItem[];
  pi_tags: DeleteDependencyItem[];
  sip_sources: DeleteDependencyItem[];
  sip_database_tags: DeleteDependencyItem[];
}

export interface EquipmentDependenciesResponse {
  equipment: DeleteDependencyItem;
  sections: DeleteDependencyItem[];
  cep_variables: DeleteDependencyItem[];
  pi_tags: DeleteDependencyItem[];
  sip_sources: DeleteDependencyItem[];
  sip_database_tags: DeleteDependencyItem[];
}

export type ExternalConnectionType =
  | "pi_web_api"
  | "oracle"
  | "postgres"
  | "sqlserver"
  | "mysql"
  | "rest_api";

export interface ExternalConnection {
  id: number;
  slug: string;
  name: string;
  connection_type: ExternalConnectionType | string;
  is_system_default: boolean;
  is_active: boolean;
  description: string | null;
  config: Record<string, unknown>;
  has_secret: boolean;
  secret_updated_at: string | null;
  last_test_status: string | null;
  last_test_message: string | null;
  last_tested_at: string | null;
  updated_by: string | null;
  updated_at: string | null;
}

export interface ExternalConnectionCreate {
  slug: string;
  name: string;
  connection_type: ExternalConnectionType;
  description?: string | null;
  config: Record<string, unknown>;
  secret?: string | null;
  is_active?: boolean;
}

export interface ExternalConnectionUpdate {
  name?: string;
  description?: string | null;
  config?: Record<string, unknown>;
  secret?: string | null;
  clear_secret?: boolean;
  is_active?: boolean;
}

export interface ConnectionTestResult {
  ok: boolean;
  status: string;
  message: string;
  duration_ms: number;
  tested_at: string;
}

export interface QueryPolicy {
  pi_query_max_period_days: number;
  pi_query_visual_max_points_per_tag: number;
  timescaledb_query_cache_ttl_seconds: number;
  sip_oracle_timeout_seconds: number;
  sip_oracle_max_rows: number;
  updated_at?: string | null;
  updated_by?: string | null;
}

export interface AdminSession {
  id: number;
  user_id: string;
  username: string;
  role: string | null;
  ip_address: string | null;
  user_agent: string | null;
  created_at: string;
  last_seen_at: string;
  expires_at: string;
  revoked_at: string | null;
  revoked_by: string | null;
  is_active: boolean;
  is_current: boolean;
}

export interface AuditLogItem {
  id: number;
  created_at: string;
  actor_user_id: string | null;
  actor_username: string;
  action: string;
  resource_type: string;
  resource_id: string | null;
  summary: string;
  ip_address: string | null;
  metadata_json: Record<string, unknown> | null;
}

export interface AuditLogPage {
  items: AuditLogItem[];
  total: number;
  limit: number;
  offset: number;
}

export interface SystemErrorItem {
  id: number;
  created_at: string;
  source: string;
  severity: string;
  code: string | null;
  message: string;
  details: string | null;
  request_path: string | null;
  request_method: string | null;
  actor_username: string | null;
  resolved: boolean;
  resolved_at: string | null;
  resolved_by: string | null;
}

export interface SystemErrorPage {
  items: SystemErrorItem[];
  total: number;
  unresolved_count: number;
  limit: number;
  offset: number;
}

export interface AdminOpsOverview {
  unresolved_errors_count: number;
  active_sessions_count: number;
  services: {
    database?: {
      status?: string;
      pool?: { size?: number; checked_in?: number; checked_out?: number; overflow?: number };
    };
    pi_web_api?: {
      configured?: boolean;
      base_url?: string | null;
      data_server?: string | null;
      verify_ssl?: boolean;
      last_test_status?: string | null;
      last_test_message?: string | null;
      last_tested_at?: string | null;
    };
    sip_oracle?: {
      configured?: boolean;
      host?: string | null;
      port?: number | null;
      service_name?: string | null;
      last_test_status?: string | null;
      last_test_message?: string | null;
      last_tested_at?: string | null;
    };
    workers?: {
      ingestion?: string;
      backfill?: string;
      ingestion_failures?: number;
      backfill_failures?: number;
    };
  };
  query_policy: QueryPolicy;
}
