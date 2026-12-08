import { Accordion, Form, Row, Col, Button, Alert, Collapse } from "react-bootstrap";
import { useState, type ReactNode } from "react";

import { TagMultiSelect, type TagOption } from "./TagMultiSelect";
import { APPLICATION_TIMEZONE, TIME_PRESET_OPTIONS, normalizeDateTimeInput } from "../utils/timePeriod";
import type { AnalysisModel, AnalysisMetric, MetricConfiguration, TimeAnalysisRule, TimePeriod, TimePreset, TimeSeriesMode, TimeSeriesSeries, VisualizationType } from "../types";
import { ANALYSIS_MODEL_OPTIONS } from "../constants/analysisModels";
import { isLegacyProductionUnitRule } from "../utils/productionUnitChart";
import { METRIC_BY_ID, validateMetricConfiguration } from "../utils/analysisMetrics";

export type { TagOption };

export const INTERVAL_OPTIONS: Array<{ value: string; label: string }> = [
  { value: "10s", label: "10 segundos" },
  { value: "30s", label: "30 segundos" },
  { value: "1m", label: "1 minuto" },
  { value: "5m", label: "5 minutos" },
  { value: "10m", label: "10 minutos" },
  { value: "15m", label: "15 minutos" },
  { value: "30m", label: "30 minutos" },
  { value: "1h", label: "1 hora" },
  { value: "2h", label: "2 horas" },
  { value: "4h", label: "4 horas" },
  { value: "8h", label: "8 horas" },
  { value: "12h", label: "12 horas" },
  { value: "1d", label: "1 dia" },
];

interface DataFiltersPanelProps {
  equipmentOptions: Array<{ id: number; code: string; name: string }>;
  sectionOptions: Array<{ id: number; code: string; name: string; equipmentId: number }>;
  variableTypeOptions: Array<{ id: number; code: string; name: string }>;
  tagOptions: TagOption[];

  selectedEquipmentId: number | null;
  onEquipmentChange: (id: number | null) => void;


  selectedSectionId: number | null;
  onSectionChange: (id: number | null) => void;

  selectedVariableTypeId: number | null;
  onVariableTypeChange: (id: number | null) => void;

  selectedTagIds: number[];
  onTagsChange: (ids: number[]) => void;

  timePeriod: TimePeriod;
  onTimePeriodChange: (period: TimePeriod) => void;
  timePeriodError: string | null;
  timePeriodSummary: string | null;

  analysisModel: AnalysisModel;
  onAnalysisModelChange: (model: AnalysisModel) => void;

  timeAnalysisRule: TimeAnalysisRule;
  onTimeAnalysisRuleChange: (rule: TimeAnalysisRule) => void;

  mode: TimeSeriesMode;
  onModeChange: (mode: TimeSeriesMode) => void;
  interval: string;
  onIntervalChange: (value: string) => void;

  resolutionMode: string;
  onResolutionModeChange: (value: string) => void;

  onCancel: () => void;

  csvCompleteLoading: boolean;
  xlsxCompleteLoading?: boolean;
  hasActiveFilters?: boolean;
  onCsvComplete: () => void;
  onXlsxComplete?: () => void;

  ignoreBadQuality: boolean;
  onIgnoreBadQualityChange: (value: boolean) => void;

  visualization: VisualizationType;
  onVisualizationChange: (value: VisualizationType) => void;
  seriesConfiguration: ReactNode;
  metricConfiguration: ReactNode;
  advancedFilters: ReactNode;
  comparisonConfiguration: ReactNode;
  visualConfiguration: ReactNode;

  piConfigured: boolean;

  metricConfigurationState?: MetricConfiguration | null;
  onMetricConfigurationChange?: (config: MetricConfiguration) => void;
  metricSeriesOptions?: readonly TimeSeriesSeries[];

  filtersEnabled?: boolean;
  onFiltersEnabledChange?: (enabled: boolean) => void;
  onOpenCyclicFiltersModal?: () => void;
  isCyclicModalOpen?: boolean;

  onClear: () => void;
  onSubmit: () => void;
  submitting: boolean;
  cancelling?: boolean;
  errorMessage?: string | null;
  tagSelectRef?: React.Ref<HTMLDivElement>;
}

export function DataFiltersPanel(props: DataFiltersPanelProps) {
  const [graphConfigurationExpanded, setGraphConfigurationExpanded] = useState(false);
  const {
    equipmentOptions,
    sectionOptions,
    variableTypeOptions,
    tagOptions,
    selectedEquipmentId,
    onEquipmentChange,
    selectedSectionId,
    onSectionChange,
    selectedVariableTypeId,
    onVariableTypeChange,
    selectedTagIds,
    onTagsChange,
    timePeriod,
    onTimePeriodChange,
    timePeriodError,
    timePeriodSummary,
    analysisModel,
    onAnalysisModelChange,
    timeAnalysisRule,
    onTimeAnalysisRuleChange,
    ignoreBadQuality,
    onIgnoreBadQualityChange,
    visualization,
    onVisualizationChange,
    seriesConfiguration,
    metricConfiguration,
    advancedFilters,
    comparisonConfiguration,
    visualConfiguration,
    piConfigured,
    metricConfigurationState,
    onMetricConfigurationChange,
    metricSeriesOptions,
    filtersEnabled,
    onFiltersEnabledChange,
    onOpenCyclicFiltersModal,
    isCyclicModalOpen,
    onClear,
    onSubmit,
    submitting,
    cancelling,
    errorMessage,
    tagSelectRef,
    onCancel,
    csvCompleteLoading,
    xlsxCompleteLoading,
    hasActiveFilters,
    onCsvComplete,
    onXlsxComplete,
  } = props;

  const sectionsForEquipment = selectedEquipmentId
    ? sectionOptions.filter((section) => section.equipmentId === selectedEquipmentId)
    : [];

  const unitMetricKey = !isLegacyProductionUnitRule(timeAnalysisRule) ? (timeAnalysisRule as AnalysisMetric) : null;
  const unitMetricDefinition = unitMetricKey ? METRIC_BY_ID.get(unitMetricKey) : null;
  const unitMetricErrors =
    metricConfigurationState && !isLegacyProductionUnitRule(timeAnalysisRule) && metricConfigurationState.kind !== "none"
      ? validateMetricConfiguration(metricConfigurationState, metricSeriesOptions ?? [])
      : [];

  const selectUnitSeries = (role: "actual" | "reference", selectedIdentity: string) => {
    if (!metricConfigurationState || !("actualTagId" in metricConfigurationState) || !onMetricConfigurationChange) return;
    const selected = metricSeriesOptions?.find((entry) => (entry.series_instance_id ?? `tag:${entry.tag_id}`) === selectedIdentity);
    if (role === "actual") {
      onMetricConfigurationChange({
        ...metricConfigurationState,
        actualTagId: selected?.tag_id ?? null,
        actualSeriesInstanceId: selected ? (selected.series_instance_id ?? `tag:${selected.tag_id}`) : null,
      });
    } else {
      onMetricConfigurationChange({
        ...metricConfigurationState,
        referenceTagId: selected?.tag_id ?? null,
        referenceSeriesInstanceId: selected ? (selected.series_instance_id ?? `tag:${selected.tag_id}`) : null,
      });
    }
  };

  return (
    <div data-testid="data-filters-panel" className="d-flex flex-column gap-3">
      {!piConfigured ? (
        <Alert variant="warning" className="mb-0" data-testid="pi-not-configured-warning">
          PI Web API nao configurado no backend. Configure as variaveis
          <code> PI_WEB_API_* </code> e <code> PI_DATA_SERVER_NAME </code>
          no servidor para habilitar a consulta.
        </Alert>
      ) : null}
      {errorMessage ? <Alert variant="danger" className="mb-0" data-testid="filters-error">{errorMessage}</Alert> : null}
      <Accordion defaultActiveKey={["period", "context"]} alwaysOpen className="filter-accordion">
        <Accordion.Item eventKey="period">
          <Accordion.Header>Período</Accordion.Header>
          <Accordion.Body className="d-flex flex-column gap-3" data-testid="period-filters">
      <Form.Group controlId="period-kind">
        <Form.Label>Tipo de período</Form.Label>
        <Form.Select
          value={timePeriod.kind}
          onChange={(event) => {
            const kind = event.target.value;
            if (kind === "preset") onTimePeriodChange({ kind, preset: "PT1H" });
            if (kind === "absolute") onTimePeriodChange({ kind, start: "", end: "", timezone: APPLICATION_TIMEZONE });
            if (kind === "relative") onTimePeriodChange({ kind, amount: 1, unit: "hour", reference: "now", timezone: APPLICATION_TIMEZONE });
          }}
          data-testid="period-kind"
        >
          <option value="preset">Predefinido</option>
          <option value="absolute">Absoluto</option>
          <option value="relative">Relativo</option>
        </Form.Select>
      </Form.Group>

      {timePeriod.kind === "preset" ? (
        <Form.Group controlId="period-preset">
          <Form.Label>Período predefinido</Form.Label>
          <Form.Select
            value={timePeriod.preset}
            onChange={(event) => onTimePeriodChange({ kind: "preset", preset: event.target.value as TimePreset })}
            data-testid="period-preset"
          >
            {TIME_PRESET_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
          </Form.Select>
        </Form.Group>
      ) : null}

      {timePeriod.kind === "absolute" ? (
        <Row className="g-2">
          <Col xs={6}>
            <Form.Group controlId="absolute-start">
              <Form.Label>Data e hora inicial</Form.Label>
              <Form.Control
                type="datetime-local"
                step="1"
                value={timePeriod.start}
                onChange={(event) => {
                  const val = event.target.value;
                  const normalized = normalizeDateTimeInput(val) || val;
                  onTimePeriodChange({ ...timePeriod, start: normalized });
                }}
                onBlur={(event) => {
                  const val = event.target.value;
                  if (val) {
                    const normalized = normalizeDateTimeInput(val) || val;
                    if (normalized !== timePeriod.start) {
                      onTimePeriodChange({ ...timePeriod, start: normalized });
                    }
                  }
                }}
                onPaste={(event) => {
                  const text = event.clipboardData?.getData("text");
                  if (text) {
                    const normalized = normalizeDateTimeInput(text);
                    if (normalized) {
                      event.preventDefault();
                      onTimePeriodChange({ ...timePeriod, start: normalized });
                    }
                  }
                }}
                data-testid="absolute-start"
                aria-describedby="time-period-help time-period-error"
                aria-invalid={Boolean(timePeriodError)}
              />
            </Form.Group>
          </Col>
          <Col xs={6}>
            <Form.Group controlId="absolute-end">
              <Form.Label>Data e hora final</Form.Label>
              <Form.Control
                type="datetime-local"
                step="1"
                value={timePeriod.end}
                onChange={(event) => {
                  const val = event.target.value;
                  const normalized = normalizeDateTimeInput(val) || val;
                  onTimePeriodChange({ ...timePeriod, end: normalized });
                }}
                onBlur={(event) => {
                  const val = event.target.value;
                  if (val) {
                    const normalized = normalizeDateTimeInput(val) || val;
                    if (normalized !== timePeriod.end) {
                      onTimePeriodChange({ ...timePeriod, end: normalized });
                    }
                  }
                }}
                onPaste={(event) => {
                  const text = event.clipboardData?.getData("text");
                  if (text) {
                    const normalized = normalizeDateTimeInput(text);
                    if (normalized) {
                      event.preventDefault();
                      onTimePeriodChange({ ...timePeriod, end: normalized });
                    }
                  }
                }}
                data-testid="absolute-end"
                aria-describedby="time-period-help time-period-error"
                aria-invalid={Boolean(timePeriodError)}
              />
            </Form.Group>
          </Col>
        </Row>
      ) : null}

      {timePeriod.kind === "relative" ? (
        <Row className="g-2">
          <Col xs={12} sm={4}>
            <Form.Group controlId="relative-amount">
              <Form.Label>Quantidade</Form.Label>
              <Form.Control type="number" min={1} step={1} value={timePeriod.amount}
                onChange={(event) => onTimePeriodChange({ ...timePeriod, amount: Number(event.target.value) })}
                data-testid="relative-amount" aria-describedby="time-period-help time-period-error"
                aria-invalid={Boolean(timePeriodError)} />
            </Form.Group>
          </Col>
          <Col xs={12} sm={4}>
            <Form.Group controlId="relative-unit">
              <Form.Label>Unidade</Form.Label>
              <Form.Select value={timePeriod.unit} data-testid="relative-unit"
                onChange={(event) => onTimePeriodChange({ ...timePeriod, unit: event.target.value as "minute" | "hour" | "day" | "week" })}>
                <option value="minute">Minutos</option><option value="hour">Horas</option>
                <option value="day">Dias</option><option value="week">Semanas</option>
              </Form.Select>
            </Form.Group>
          </Col>
          <Col xs={12} sm={4}>
            <Form.Group controlId="relative-reference">
              <Form.Label>Referência</Form.Label>
              <Form.Select value={timePeriod.reference} data-testid="relative-reference"
                onChange={(event) => onTimePeriodChange({ ...timePeriod, reference: event.target.value as "now" | "startOfDay" | "endOfDay" })}>
                <option value="now">Agora</option><option value="startOfDay">Início do dia</option>
                <option value="endOfDay">Fim do dia</option>
              </Form.Select>
            </Form.Group>
          </Col>
        </Row>
      ) : null}

      <Form.Text id="time-period-help" className="text-muted" data-testid="time-period-timezone">
        Fuso: {APPLICATION_TIMEZONE}
      </Form.Text>
      {timePeriodError ? <div id="time-period-error" className="text-danger small" role="alert" data-testid="time-period-error">{timePeriodError}</div> : null}
      {timePeriodSummary ? <div className="small border rounded p-2" data-testid="time-period-summary">{timePeriodSummary}<br />Fuso: {APPLICATION_TIMEZONE}</div> : null}

          </Accordion.Body>
        </Accordion.Item>

        <Accordion.Item eventKey="context">
          <Accordion.Header>Contexto</Accordion.Header>
          <Accordion.Body className="d-flex flex-column gap-3" data-testid="context-filters">
      <Form.Group controlId="analysis-model">
        <Form.Label>Modelo</Form.Label>
        <Form.Select value={analysisModel}
          onChange={(event) => onAnalysisModelChange(event.target.value as AnalysisModel)}
          data-testid="analysis-model">
          {ANALYSIS_MODEL_OPTIONS.map((opt) => (
            <option key={opt.value} value={opt.value} disabled={opt.disabled}>
              {opt.label}
            </option>
          ))}
        </Form.Select>
        <Form.Text className="text-muted">Modelos disponíveis: Base Cíclica e Base Unidade.</Form.Text>
      </Form.Group>

      {analysisModel === "cyclic" && onFiltersEnabledChange ? (
        <div className="border rounded p-2 bg-light d-flex flex-column gap-2" data-testid="cyclic-filters-controls">
          <div className="d-flex align-items-center justify-content-between">
            <Form.Check id="cyclic-filters-switch">
              <Form.Check.Input
                type="checkbox"
                checked={Boolean(filtersEnabled)}
                onChange={(event) => onFiltersEnabledChange(event.target.checked)}
                data-testid="cyclic-filters-switch"
              />
              <Form.Check.Label className="fw-semibold">Ativar filtros</Form.Check.Label>
            </Form.Check>
            {filtersEnabled && onOpenCyclicFiltersModal ? (
              <Button
                variant="outline-primary"
                size="sm"
                onClick={onOpenCyclicFiltersModal}
                data-testid="open-cyclic-filters-modal-btn"
                className="py-0 px-2"
              >
                <i className="bi bi-sliders me-1" /> Configurar
              </Button>
            ) : null}
          </div>
          <div className="small text-muted" style={{ fontSize: "0.8rem" }}>
            {filtersEnabled
              ? "Filtros e limites configuráveis via pop-up."
              : "Ative para configurar filtros de consulta e limites das tags."}
          </div>
        </div>
      ) : null}

      {analysisModel === "unit" ? (
        <>
          <Form.Group controlId="time-analysis-rule">
            <Form.Label>Regra de análise</Form.Label>
            <Form.Select
              value={timeAnalysisRule}
              onChange={(event) =>
                onTimeAnalysisRuleChange(event.target.value as TimeAnalysisRule)
              }
              data-testid="time-analysis-rule-select"
            >
              <optgroup label="Regras Básicas da Base Unidade">
                <option value="MEDIA">Média</option>
                <option value="MAXIMO">Máximo</option>
                <option value="MIN">Mínimo</option>
                <option value="OOC">OOC</option>
              </optgroup>
              <optgroup label="Estatísticas Gerais">
                <option value="count">Contagem</option>
                <option value="total">Total</option>
                <option value="standardDeviation">Desvio-padrão</option>
              </optgroup>
              <optgroup label="Capacidade e Controle">
                <option value="cp">Cp</option>
                <option value="cpk">Cpk</option>
                <option value="pc">Percentual conforme</option>
                <option value="ooc">Fora de controle</option>
              </optgroup>
              <optgroup label="Métricas de Erro (Duas Séries)">
                <option value="meanError">Erro médio</option>
                <option value="minimumError">Erro mínimo</option>
                <option value="maximumError">Erro máximo</option>
                <option value="meanAbsoluteError">Erro absoluto médio</option>
                <option value="meanSquaredError">Erro quadrático médio</option>
                <option value="rootMeanSquaredError">Raiz do erro quadrático médio</option>
                <option value="standardDeviationError">Desvio-padrão do erro</option>
                <option value="cpkError">Cpk do erro</option>
                <option value="oocMaeMaximum">Erro absoluto máximo fora de controle</option>
                <option value="oocMaeMean">Erro absoluto médio fora de controle</option>
              </optgroup>
            </Form.Select>
          </Form.Group>

          {unitMetricDefinition ? (
            <Form.Text className="d-block mt-1 text-muted" data-testid="metric-description">
              {unitMetricDefinition.description} Requisito: {unitMetricDefinition.requirements}.
            </Form.Text>
          ) : null}

          {metricConfigurationState && metricConfigurationState.kind !== "none" && !isLegacyProductionUnitRule(timeAnalysisRule) ? (
            <div className="border rounded p-2 mt-2 bg-light d-flex flex-column gap-2" data-testid="unit-metric-parameters">
              {"actualTagId" in metricConfigurationState ? (
                <Row className="g-2">
                  <Form.Group as={Col} xs={12} sm={6} controlId="metric-actual-series">
                    <Form.Label>Série real</Form.Label>
                    <Form.Select
                      value={metricConfigurationState.actualSeriesInstanceId ?? (metricConfigurationState.actualTagId === null ? "" : `tag:${metricConfigurationState.actualTagId}`)}
                      data-testid="metric-actual-series"
                      onChange={(event) => selectUnitSeries("actual", event.target.value)}
                    >
                      <option value="">Selecione...</option>
                      {metricSeriesOptions?.map((entry) => (
                        <option key={entry.series_instance_id ?? `tag:${entry.tag_id}`} value={entry.series_instance_id ?? `tag:${entry.tag_id}`}>
                          {entry.display_name} ({entry.tag_name})
                        </option>
                      ))}
                    </Form.Select>
                  </Form.Group>
                  <Form.Group as={Col} xs={12} sm={6} controlId="metric-reference-series">
                    <Form.Label>Série de referência</Form.Label>
                    <Form.Select
                      value={metricConfigurationState.referenceSeriesInstanceId ?? (metricConfigurationState.referenceTagId === null ? "" : `tag:${metricConfigurationState.referenceTagId}`)}
                      data-testid="metric-reference-series"
                      onChange={(event) => selectUnitSeries("reference", event.target.value)}
                    >
                      <option value="">Selecione...</option>
                      {metricSeriesOptions?.map((entry) => (
                        <option key={entry.series_instance_id ?? `tag:${entry.tag_id}`} value={entry.series_instance_id ?? `tag:${entry.tag_id}`}>
                          {entry.display_name} ({entry.tag_name})
                        </option>
                      ))}
                    </Form.Select>
                  </Form.Group>
                </Row>
              ) : null}

              {metricConfigurationState.kind === "specification" || metricConfigurationState.kind === "errorCapability" ? (
                <Row className="g-2">
                  <Form.Group as={Col} xs={6} controlId="metric-lie">
                    <Form.Label>LIE</Form.Label>
                    <Form.Control
                      type="number"
                      step="any"
                      value={metricConfigurationState.lowerSpecification ?? ""}
                      data-testid="metric-lie"
                      onChange={(event) =>
                        onMetricConfigurationChange?.({
                          ...metricConfigurationState,
                          lowerSpecification: event.target.value === "" ? null : Number(event.target.value),
                        })
                      }
                    />
                  </Form.Group>
                  <Form.Group as={Col} xs={6} controlId="metric-lse">
                    <Form.Label>LSE</Form.Label>
                    <Form.Control
                      type="number"
                      step="any"
                      value={metricConfigurationState.upperSpecification ?? ""}
                      data-testid="metric-lse"
                      onChange={(event) =>
                        onMetricConfigurationChange?.({
                          ...metricConfigurationState,
                          upperSpecification: event.target.value === "" ? null : Number(event.target.value),
                        })
                      }
                    />
                  </Form.Group>
                </Row>
              ) : null}

              {metricConfigurationState.kind === "control" || metricConfigurationState.kind === "oocError" ? (
                <Row className="g-2">
                  <Form.Group as={Col} xs={6} controlId="metric-lic">
                    <Form.Label>LIC</Form.Label>
                    <Form.Control
                      type="number"
                      step="any"
                      value={metricConfigurationState.lowerControl ?? ""}
                      data-testid="metric-lic"
                      onChange={(event) =>
                        onMetricConfigurationChange?.({
                          ...metricConfigurationState,
                          lowerControl: event.target.value === "" ? null : Number(event.target.value),
                        })
                      }
                    />
                  </Form.Group>
                  <Form.Group as={Col} xs={6} controlId="metric-lsc">
                    <Form.Label>LSC</Form.Label>
                    <Form.Control
                      type="number"
                      step="any"
                      value={metricConfigurationState.upperControl ?? ""}
                      data-testid="metric-lsc"
                      onChange={(event) =>
                        onMetricConfigurationChange?.({
                          ...metricConfigurationState,
                          upperControl: event.target.value === "" ? null : Number(event.target.value),
                        })
                      }
                    />
                  </Form.Group>
                </Row>
              ) : null}

              {unitMetricErrors.length > 0 ? (
                <Alert variant="warning" className="mt-2 mb-0 py-2" role="alert" data-testid="metric-validation">
                  {unitMetricErrors.join(" ")}
                </Alert>
              ) : null}
            </div>
          ) : null}
        </>
      ) : null}

      <Form.Group controlId="equipment-select">
        <Form.Label>Máquina</Form.Label>
        <Form.Select
          value={selectedEquipmentId === null ? "" : String(selectedEquipmentId)}
          onChange={(event) => onEquipmentChange(event.target.value ? Number(event.target.value) : null)}
          data-testid="equipment-select"
        >
          <option value="">Selecione...</option>
          {equipmentOptions.map((equipment) => (
            <option key={equipment.id} value={equipment.id}>
              {equipment.code} - {equipment.name}
            </option>
          ))}
        </Form.Select>
      </Form.Group>


      <Form.Group controlId="section-select">
        <Form.Label>Secao</Form.Label>
        <Form.Select
          value={selectedSectionId === null ? "" : String(selectedSectionId)}
          onChange={(event) => onSectionChange(event.target.value ? Number(event.target.value) : null)}
          disabled={!selectedEquipmentId}
          data-testid="section-select"
        >
          <option value="">Todas</option>
          {sectionsForEquipment.map((section) => (
            <option key={section.id} value={section.id}>
              {section.code} - {section.name}
            </option>
          ))}
        </Form.Select>
      </Form.Group>
          </Accordion.Body>
        </Accordion.Item>
      </Accordion>

      <Form.Group controlId="variable-type-select">
        <Form.Label>Tipo de variavel</Form.Label>
        <Form.Select
          value={selectedVariableTypeId === null ? "" : String(selectedVariableTypeId)}
          onChange={(event) =>
            onVariableTypeChange(event.target.value ? Number(event.target.value) : null)
          }
          data-testid="variable-type-select"
        >
          <option value="">Todos</option>
          {variableTypeOptions.map((vt) => (
            <option key={vt.id} value={vt.id}>
              {vt.code} - {vt.name}
            </option>
          ))}
        </Form.Select>
      </Form.Group>

      <div>
        <Form.Label>Tags</Form.Label>
        <TagMultiSelect
          options={tagOptions}
          selectedIds={selectedTagIds}
          onChange={onTagsChange}
          testId="tag-multi-select"
          isInvalid={Boolean(errorMessage && !selectedTagIds.length && errorMessage.toLowerCase().includes("tag"))}
          errorMessage={errorMessage && !selectedTagIds.length && errorMessage.toLowerCase().includes("tag") ? errorMessage : null}
          inputRef={tagSelectRef}
        />
        <Form.Text className="text-muted">
          Apenas tags ativas com validacao <strong>VALID</strong> ou <strong>PENDING</strong> podem ser
          selecionadas.
        </Form.Text>
      </div>

      <hr className="my-2" />

      <div>
        <Button
          variant="outline-info"
          size="sm"
          className="w-100 mb-2"
          onClick={() => setGraphConfigurationExpanded((expanded) => !expanded)}
          aria-expanded={graphConfigurationExpanded}
          aria-controls="graph-configuration-content"
          data-testid="graph-configuration-toggle"
        >
          {graphConfigurationExpanded ? "▲" : "▼"} Configurações do gráfico
        </Button>
        <Collapse in={graphConfigurationExpanded}>
          <div id="graph-configuration-content" data-testid="graph-configuration-content">
            <div className="border rounded p-3 mb-2 d-flex flex-column gap-3">
              <Form.Group controlId="visualization-select">
                <Form.Label>Visualização</Form.Label>
                <Form.Select
                  value={visualization}
                  onChange={(event) =>
                    onVisualizationChange(event.target.value as VisualizationType)
                  }
                  data-testid="visualization-select"
                >
                  <option value="automatic">Automática</option>
                  <option value="line">Linha temporal</option>
                  <option value="states">Estados</option>
                  <option value="histogram">Histograma</option>
                  <option value="boxplot">Boxplot</option>
                  <option value="scatter">Dispersão</option>
                  <option value="bars">Barras — último valor</option>
                  <option value="singleValue">Valor único</option>
                </Form.Select>
              </Form.Group>

              <div hidden aria-hidden="true" data-testid="temporarily-hidden-comparison">
                {comparisonConfiguration}
              </div>

              <div hidden aria-hidden="true" data-testid="temporarily-hidden-axis-configuration">
                {seriesConfiguration}
              </div>

              {visualConfiguration}

              {metricConfiguration}
            </div>
          </div>
        </Collapse>
      </div>

      {(!isCyclicModalOpen || analysisModel !== "cyclic") ? advancedFilters : null}

      <div className="d-flex flex-column gap-1 mb-2">
        <Form.Check
          type="switch"
          id="ignore-bad-quality"
          label="Ignorar qualidade ruim"
          checked={ignoreBadQuality}
          onChange={(event) => onIgnoreBadQualityChange(event.target.checked)}
          data-testid="ignore-bad-quality"
        />
        {!ignoreBadQuality ? (
          <Form.Text className="text-warning small" data-testid="ignore-bad-quality-warning">
            Modo de investigação de instrumentação ativo: a exibição de dados com qualidade ruim consulta eventos brutos e pode levar mais tempo em períodos extensos.
          </Form.Text>
        ) : null}
      </div>

      <div className="d-flex gap-2">
        <Button
          variant="outline-secondary"
          onClick={onClear}
          type="button"
          data-testid="filters-clear"
        >
          Limpar
        </Button>
        {submitting ? (
          <Button
            variant="danger"
            onClick={onCancel}
            type="button"
            disabled={cancelling}
            data-testid="filters-cancel"
          >
            {cancelling ? "Cancelando..." : "Cancelar"}
          </Button>
        ) : (
          <Button
            variant="primary"
            className="btn-piad-primary"
            onClick={onSubmit}
            disabled={submitting || Boolean(timePeriodError) || (analysisModel !== "unit" && analysisModel !== "cyclic")}
            type="button"
            data-testid="filters-submit"
          >
            Consultar
          </Button>
        )}
        <Button
          variant="outline-info"
          size="sm"
          onClick={onCsvComplete}
          disabled={csvCompleteLoading || Boolean(xlsxCompleteLoading)}
          data-testid="csv-complete"
        >
          {csvCompleteLoading
            ? "Exportando..."
            : hasActiveFilters
            ? "CSV completo (com filtros)"
            : "CSV completo"}
        </Button>
        {onXlsxComplete ? (
          <Button
            variant="outline-success"
            size="sm"
            onClick={onXlsxComplete}
            disabled={csvCompleteLoading || Boolean(xlsxCompleteLoading)}
            data-testid="xlsx-complete"
          >
            {xlsxCompleteLoading
              ? "Gerando Excel..."
              : hasActiveFilters
              ? "Excel completo (com filtros)"
              : "Excel completo"}
          </Button>
        ) : null}
      </div>
    </div>
  );
}
