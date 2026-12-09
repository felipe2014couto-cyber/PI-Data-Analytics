import type {
  MetricConfiguration,
  SeriesAssignment,
  TimezoneId,
  VisualConfigurationDocument,
  VisualConfigurationSidebarState,
  VisualRulesState,
} from "../types";

export interface PersistablePageState {
  filters: VisualConfigurationSidebarState["filters"];
  dynamicFilters?: VisualConfigurationSidebarState["dynamicFilters"];
  boxPlot?: VisualConfigurationSidebarState["boxPlot"];
  cyclicLimits?: VisualConfigurationSidebarState["cyclicLimits"];
  selectedTagIds: number[];
  seriesAssignments: SeriesAssignment[];
  metricConfiguration: MetricConfiguration;
  comparison: VisualConfigurationSidebarState["comparison"];
  visualRules: VisualRulesState;
}

const copy = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

export function serializeVisualConfiguration(document: VisualConfigurationDocument): string {
  return JSON.stringify(document, (_key, value: unknown) => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
    return Object.fromEntries(Object.entries(value).sort(([left], [right]) => left.localeCompare(right)));
  });
}

export function buildVisualConfigurationDocument(state: PersistablePageState): VisualConfigurationDocument {
  return copy({
    schema_version: 1,
    visual_rules: { ...state.visualRules, queryMode: "recorded" },
    sidebar_state: {
      filters: state.filters,
      ...(state.dynamicFilters && Object.keys(state.dynamicFilters).length > 0
        ? { dynamicFilters: state.dynamicFilters }
        : {}),
      boxPlot: state.boxPlot,
      cyclicLimits: state.cyclicLimits,
      selectedTagIds: state.selectedTagIds,
      seriesAssignments: state.seriesAssignments,
      metricConfiguration: state.metricConfiguration,
      comparison: state.comparison,
    },
  });
}

export function normalizeVisualConfigurationDocument(
  document: VisualConfigurationDocument,
  defaults: PersistablePageState,
  timezone: TimezoneId,
): PersistablePageState {
  const saved = document.sidebar_state;
  const visualRules = {
    ...document.visual_rules,
    queryMode: "recorded" as const,
    ...(document.visual_rules?.scaleMode !== undefined || defaults.visualRules?.scaleMode !== undefined
      ? { scaleMode: document.visual_rules?.scaleMode ?? defaults.visualRules?.scaleMode ?? "common" }
      : {}),
    ...(document.visual_rules?.yAxisRange !== undefined || defaults.visualRules?.yAxisRange !== undefined
      ? { yAxisRange: document.visual_rules?.yAxisRange ?? defaults.visualRules?.yAxisRange ?? { auto: true, min: null, max: null } }
      : {}),
    ...(document.visual_rules?.secondaryYAxisRange !== undefined || defaults.visualRules?.secondaryYAxisRange !== undefined
      ? { secondaryYAxisRange: document.visual_rules?.secondaryYAxisRange ?? defaults.visualRules?.secondaryYAxisRange ?? { auto: true, min: null, max: null } }
      : {}),
  };
  if (!saved) {
    return copy({
      ...defaults,
      filters: { ...defaults.filters, mode: "recorded" },
      visualRules,
    });
  }
  const savedModel = saved.filters?.analysisModel;
  const analysisModel =
    savedModel === "unit" || savedModel === "cyclic" || savedModel === "oee" || savedModel === "downtime" || savedModel === "quality"
      ? savedModel
      : (defaults.filters.analysisModel ?? "unit");

  return copy({
    filters: {
      ...defaults.filters,
      ...saved.filters,
      mode: "recorded",
      analysisModel,
      ...(analysisModel === "cyclic"
        ? { timeAnalysisRule: "DEFAULT" }
        : saved.filters?.timeAnalysisRule && saved.filters.timeAnalysisRule !== "DEFAULT"
        ? { timeAnalysisRule: saved.filters.timeAnalysisRule }
        : defaults.filters.timeAnalysisRule !== undefined
        ? { timeAnalysisRule: defaults.filters.timeAnalysisRule }
        : {}),
      timezone,
      timePeriod: saved.filters.timePeriod ?? defaults.filters.timePeriod,
      filterConfiguration: saved.filters.filterConfiguration
        ? {
            ...saved.filters.filterConfiguration,
            quality: saved.filters.filterConfiguration.quality ?? defaults.filters.filterConfiguration.quality,
            rules: Array.isArray(saved.filters.filterConfiguration.rules)
              ? saved.filters.filterConfiguration.rules
              : [],
          }
        : defaults.filters.filterConfiguration,
    },
    ...(saved.dynamicFilters ? { dynamicFilters: saved.dynamicFilters } : {}),
    boxPlot: saved.boxPlot ?? defaults.boxPlot,
    cyclicLimits: saved.cyclicLimits ?? defaults.cyclicLimits,
    selectedTagIds: saved.selectedTagIds ?? defaults.selectedTagIds,
    seriesAssignments: saved.seriesAssignments ?? defaults.seriesAssignments,
    metricConfiguration: saved.metricConfiguration ?? defaults.metricConfiguration,
    comparison: { ...defaults.comparison, ...saved.comparison },
    visualRules,
  });
}
