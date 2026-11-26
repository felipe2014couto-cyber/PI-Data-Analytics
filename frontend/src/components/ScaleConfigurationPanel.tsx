import { useState, useId } from "react";
import { Alert, Button, ButtonGroup, Col, Form, Row } from "react-bootstrap";
import type {
  AxisRangeConfig,
  MetricLimits,
  ScaleMode,
  SeriesAssignment,
  SeriesAxis,
  VisualizationType,
} from "../types";
import { assignmentIdentity } from "../utils/seriesAssignments";

export interface ScaleSeriesInfo {
  tagId: number;
  seriesInstanceId?: string;
  displayName: string;
  tagName: string;
  unit: string | null;
  numeric: boolean;
}

export interface ScaleConfigurationPanelProps {
  scaleMode: ScaleMode;
  onScaleModeChange: (mode: ScaleMode) => void;
  yAxisRange: AxisRangeConfig;
  onYAxisRangeChange: (range: AxisRangeConfig) => void;
  secondaryYAxisRange?: AxisRangeConfig;
  onSecondaryYAxisRangeChange?: (range: AxisRangeConfig) => void;
  onFitScaleToVisible: () => void;
  series: ScaleSeriesInfo[];
  assignments: SeriesAssignment[];
  onLineAxisChange?: (seriesId: string | number, axis: SeriesAxis) => void;
  visualization: VisualizationType;
  metricLimits?: MetricLimits | null;
  metricLabel?: string | null;
  compact?: boolean;
  onClose?: () => void;
}

export function ScaleConfigurationPanel({
  scaleMode,
  onScaleModeChange,
  yAxisRange,
  onYAxisRangeChange,
  secondaryYAxisRange = { auto: true, min: null, max: null },
  onSecondaryYAxisRangeChange,
  onFitScaleToVisible,
  series,
  assignments,
  onLineAxisChange,
  visualization,
  metricLimits,
  compact = false,
  onClose,
}: ScaleConfigurationPanelProps) {
  const panelId = useId();
  const [minInput, setMinInput] = useState<string>(
    yAxisRange.min !== null && yAxisRange.min !== undefined ? String(yAxisRange.min) : ""
  );
  const [maxInput, setMaxInput] = useState<string>(
    yAxisRange.max !== null && yAxisRange.max !== undefined ? String(yAxisRange.max) : ""
  );

  const [minSecondaryInput, setMinSecondaryInput] = useState<string>(
    secondaryYAxisRange.min !== null && secondaryYAxisRange.min !== undefined ? String(secondaryYAxisRange.min) : ""
  );
  const [maxSecondaryInput, setMaxSecondaryInput] = useState<string>(
    secondaryYAxisRange.max !== null && secondaryYAxisRange.max !== undefined ? String(secondaryYAxisRange.max) : ""
  );

  const isSupportedVisualization = visualization === "line" || visualization === "automatic";

  const numericSeries = series.filter((s) => s.numeric);

  // Map assignments
  const assignmentMap = new Map(assignments.map((a) => [assignmentIdentity(a), a]));

  const distinctUnits = Array.from(
    new Set(numericSeries.map((s) => s.unit?.trim() || "Sem unidade"))
  );
  const hasMultipleDistinctUnits = distinctUnits.length > 1;

  // Validation
  const parsedMin = minInput.trim() === "" ? null : Number(minInput);
  const parsedMax = maxInput.trim() === "" ? null : Number(maxInput);
  const isMinValid = parsedMin === null || Number.isFinite(parsedMin);
  const isMaxValid = parsedMax === null || Number.isFinite(parsedMax);
  const isRangeInverted =
    parsedMin !== null && parsedMax !== null && isMinValid && isMaxValid && parsedMin >= parsedMax;

  let validationError: string | null = null;
  if (!isMinValid || !isMaxValid) {
    validationError = "Informe valores numéricos válidos para os limites da escala.";
  } else if (isRangeInverted) {
    validationError = "O valor mínimo deve ser menor que o valor máximo.";
  }

  const handleMinChange = (value: string) => {
    setMinInput(value);
    const parsed = value.trim() === "" ? null : Number(value);
    if (parsed !== null && !Number.isFinite(parsed)) return;
    if (parsed !== null && parsedMax !== null && parsed >= parsedMax) return;
    onYAxisRangeChange({
      auto: false,
      min: parsed,
      max: parsedMax,
    });
  };

  const handleMaxChange = (value: string) => {
    setMaxInput(value);
    const parsed = value.trim() === "" ? null : Number(value);
    if (parsed !== null && !Number.isFinite(parsed)) return;
    if (parsedMin !== null && parsed !== null && parsedMin >= parsed) return;
    onYAxisRangeChange({
      auto: false,
      min: parsedMin,
      max: parsed,
    });
  };

  const handleSecondaryMinChange = (value: string) => {
    setMinSecondaryInput(value);
    const parsed = value.trim() === "" ? null : Number(value);
    if (parsed !== null && !Number.isFinite(parsed)) return;
    const currentMax = maxSecondaryInput.trim() === "" ? null : Number(maxSecondaryInput);
    if (parsed !== null && currentMax !== null && parsed >= currentMax) return;
    onSecondaryYAxisRangeChange?.({
      auto: false,
      min: parsed,
      max: currentMax,
    });
  };

  const handleSecondaryMaxChange = (value: string) => {
    setMaxSecondaryInput(value);
    const parsed = value.trim() === "" ? null : Number(value);
    if (parsed !== null && !Number.isFinite(parsed)) return;
    const currentMin = minSecondaryInput.trim() === "" ? null : Number(minSecondaryInput);
    if (currentMin !== null && parsed !== null && currentMin >= parsed) return;
    onSecondaryYAxisRangeChange?.({
      auto: false,
      min: currentMin,
      max: parsed,
    });
  };

  const handleToggleAuto = (auto: boolean) => {
    if (auto) {
      setMinInput("");
      setMaxInput("");
      setMinSecondaryInput("");
      setMaxSecondaryInput("");
      onYAxisRangeChange({ auto: true, min: null, max: null });
      onSecondaryYAxisRangeChange?.({ auto: true, min: null, max: null });
    } else {
      onYAxisRangeChange({ auto: false, min: parsedMin, max: parsedMax });
      if (scaleMode === "secondary") {
        const secMin = minSecondaryInput.trim() === "" ? null : Number(minSecondaryInput);
        const secMax = maxSecondaryInput.trim() === "" ? null : Number(maxSecondaryInput);
        onSecondaryYAxisRangeChange?.({ auto: false, min: secMin, max: secMax });
      }
    }
  };

  const handleFitClick = () => {
    onFitScaleToVisible();
  };

  if (!isSupportedVisualization) {
    let explanation = "A configuração de escala e limites numéricos não se aplica a este tipo de visualização.";
    if (visualization === "states") {
      explanation = "A visualização de estados utiliza faixas discretas ao longo do tempo e não possui escala Y numérica.";
    } else if (visualization === "singleValue") {
      explanation = "A visualização de valor único apresenta cartões com o último valor e não utiliza eixos ou escalas gráficas.";
    } else if (visualization === "histogram") {
      explanation = "No histograma, cada série é apresentada individualmente com seu próprio eixo de frequência.";
    }
    return (
      <div className={compact ? "p-1" : "border rounded p-3 mb-2"} data-testid="scale-configuration-panel">
        {!compact && <h6 className="mb-2">Escala e eixos do gráfico</h6>}
        <div className="small text-muted" data-testid="scale-unsupported-message">
          {explanation}
        </div>
        {onClose ? (
          <div className="mt-3 text-end pt-2 border-top">
            <Button
              size="sm"
              variant="outline-secondary"
              onClick={onClose}
              data-testid="close-scale-popover-footer"
            >
              Fechar
            </Button>
          </div>
        ) : null}
      </div>
    );
  }

  const hasSpecLimits =
    metricLimits &&
    (metricLimits.lowerSpecification != null || metricLimits.upperSpecification != null);
  const hasControlLimits =
    metricLimits &&
    (metricLimits.lowerControl != null || metricLimits.upperControl != null);

  return (
    <div className={compact ? "p-1" : "border rounded p-3 mb-2"} data-testid="scale-configuration-panel">
      {!compact && <h6 className="mb-2">Escala e eixos do gráfico</h6>}

      {/* 1. Modo de escala */}
      <Form.Group className="mb-3" controlId={`${panelId}-scale-mode`}>
        <Form.Label className="small mb-1">Modo de escala</Form.Label>
        <Form.Select
          size="sm"
          value={scaleMode}
          onChange={(e) => {
            const nextMode = e.target.value as ScaleMode;
            onScaleModeChange(nextMode);
            if (compact && onClose && (nextMode === "common" || nextMode === "separate")) {
              onClose();
            }
          }}
          data-testid="scale-mode-select"
        >
          <option value="common">Escala comum (mesmo eixo Y)</option>
          <option value="secondary">Eixo Y secundário (esquerdo e direito)</option>
          <option value="separate">Painéis separados (escalas independentes)</option>
        </Form.Select>
      </Form.Group>

      {/* Alerta de unidades distintas na escala comum */}
      {scaleMode === "common" && hasMultipleDistinctUnits ? (
        <Alert variant="warning" className="py-2 small mb-3" data-testid="distinct-units-warning">
          <strong>Atenção:</strong> As séries utilizam unidades de medida diferentes ({distinctUnits.join(", ")}). A escala comum compartilha o mesmo eixo Y, mas não torna as grandezas diretamente comparáveis.
        </Alert>
      ) : null}

      {/* Informação de escalas independentes */}
      {scaleMode === "secondary" ? (
        <Alert variant="info" className="py-2 small mb-3" data-testid="secondary-scale-info">
          <strong>Eixos independentes:</strong> O gráfico utiliza eixos distintos (Eixo esquerdo e Eixo direito) com escalas e unidades identificadas para cada série.
        </Alert>
      ) : null}

      {scaleMode === "separate" ? (
        <Alert variant="info" className="py-2 small mb-3" data-testid="separate-scale-info">
          <strong>Painéis separados:</strong> Cada série é exibida em seu próprio gráfico com escala e eixo Y independentes.
        </Alert>
      ) : null}

      {/* 2. Associação de séries aos eixos no modo secundário */}
      {scaleMode === "secondary" && numericSeries.length > 0 ? (
        <div className="border rounded p-2 mb-3 bg-light" data-testid="secondary-axis-assignments">
          <div className="small fw-semibold mb-2">Associação das séries aos eixos:</div>
          <div className="d-flex flex-column gap-2">
            {numericSeries.map((s) => {
              const id = assignmentIdentity(s);
              const controlId = s.seriesInstanceId ?? s.tagId;
              const assignment = assignmentMap.get(id);
              const currentAxis: SeriesAxis = assignment?.lineAxis === "secondary" ? "secondary" : "primary";

              return (
                <div key={id} className="d-flex justify-content-between align-items-center gap-2">
                  <div className="small text-truncate" style={{ maxWidth: "60%" }}>
                    <strong>{s.displayName}</strong>
                    <span className="text-muted ms-1">({s.unit?.trim() || "Sem unidade"})</span>
                  </div>
                  <Form.Select
                    size="sm"
                    style={{ width: "140px" }}
                    value={currentAxis}
                    data-testid={`series-axis-${s.tagId}`}
                    onChange={(e) => onLineAxisChange?.(controlId, e.target.value as SeriesAxis)}
                  >
                    <option value="primary">Eixo esquerdo</option>
                    <option value="secondary">Eixo direito</option>
                  </Form.Select>
                </div>
              );
            })}
          </div>
        </div>
      ) : null}

      {/* 3. Ajuste de escala e limites manuais */}
      <div className="border rounded p-2 mb-3">
        <div className="d-flex justify-content-between align-items-center mb-2">
          <span className="small fw-semibold">Limites do Eixo Y</span>
          <span
            className={`badge ${yAxisRange.auto ? "bg-secondary" : "bg-primary"}`}
            data-testid="axis-mode-indicator"
          >
            {yAxisRange.auto ? "Automático" : "Manual"}
          </span>
        </div>

        <div className="d-flex gap-2 align-items-center mb-2">
          <ButtonGroup size="sm" className="w-100">
            <Button
              variant={yAxisRange.auto ? "primary" : "outline-secondary"}
              data-testid="axis-mode-auto"
              onClick={() => handleToggleAuto(true)}
            >
              Automático
            </Button>
            <Button
              variant={!yAxisRange.auto ? "primary" : "outline-secondary"}
              data-testid="axis-mode-manual"
              onClick={() => handleToggleAuto(false)}
            >
              Manual
            </Button>
          </ButtonGroup>
        </div>

        <Button
          size="sm"
          variant="outline-primary"
          className="w-100 mb-2"
          data-testid="fit-scale-to-visible-data"
          onClick={handleFitClick}
        >
          <i className="bi bi-arrows-vertical me-1" /> Ajustar escala aos dados visíveis
        </Button>

        {!yAxisRange.auto ? (
          <div className="mt-2">
            {scaleMode === "secondary" ? (
              <>
                <div className="small fw-semibold text-muted mb-1">Eixo esquerdo:</div>
                <Row className="g-2 mb-2">
                  <Col xs={6}>
                    <Form.Group controlId={`${panelId}-min-left`}>
                      <Form.Label className="small mb-1">Mínimo (Esq)</Form.Label>
                      <Form.Control
                        size="sm"
                        type="number"
                        step="any"
                        placeholder="Mínimo"
                        value={minInput}
                        data-testid="y-axis-min-left"
                        onChange={(e) => handleMinChange(e.target.value)}
                      />
                    </Form.Group>
                  </Col>
                  <Col xs={6}>
                    <Form.Group controlId={`${panelId}-max-left`}>
                      <Form.Label className="small mb-1">Máximo (Esq)</Form.Label>
                      <Form.Control
                        size="sm"
                        type="number"
                        step="any"
                        placeholder="Máximo"
                        value={maxInput}
                        data-testid="y-axis-max-left"
                        onChange={(e) => handleMaxChange(e.target.value)}
                      />
                    </Form.Group>
                  </Col>
                </Row>

                <div className="small fw-semibold text-muted mb-1">Eixo direito:</div>
                <Row className="g-2 mb-2">
                  <Col xs={6}>
                    <Form.Group controlId={`${panelId}-min-right`}>
                      <Form.Label className="small mb-1">Mínimo (Dir)</Form.Label>
                      <Form.Control
                        size="sm"
                        type="number"
                        step="any"
                        placeholder="Mínimo"
                        value={minSecondaryInput}
                        data-testid="y-axis-min-right"
                        onChange={(e) => handleSecondaryMinChange(e.target.value)}
                      />
                    </Form.Group>
                  </Col>
                  <Col xs={6}>
                    <Form.Group controlId={`${panelId}-max-right`}>
                      <Form.Label className="small mb-1">Máximo (Dir)</Form.Label>
                      <Form.Control
                        size="sm"
                        type="number"
                        step="any"
                        placeholder="Máximo"
                        value={maxSecondaryInput}
                        data-testid="y-axis-max-right"
                        onChange={(e) => handleSecondaryMaxChange(e.target.value)}
                      />
                    </Form.Group>
                  </Col>
                </Row>
              </>
            ) : (
              <Row className="g-2 mb-2">
                <Col xs={6}>
                  <Form.Group controlId={`${panelId}-min`}>
                    <Form.Label className="small mb-1">Mínimo</Form.Label>
                    <Form.Control
                      size="sm"
                      type="number"
                      step="any"
                      placeholder="Mínimo"
                      value={minInput}
                      data-testid="y-axis-min"
                      onChange={(e) => handleMinChange(e.target.value)}
                    />
                  </Form.Group>
                </Col>
                <Col xs={6}>
                  <Form.Group controlId={`${panelId}-max`}>
                    <Form.Label className="small mb-1">Máximo</Form.Label>
                    <Form.Control
                      size="sm"
                      type="number"
                      step="any"
                      placeholder="Máximo"
                      value={maxInput}
                      data-testid="y-axis-max"
                      onChange={(e) => handleMaxChange(e.target.value)}
                    />
                  </Form.Group>
                </Col>
              </Row>
            )}

            {validationError ? (
              <div className="text-danger small mt-1" data-testid="axis-range-error">
                {validationError}
              </div>
            ) : null}

            <div className="mt-2 text-end">
              <Button
                variant="link"
                size="sm"
                className="p-0 text-muted small"
                data-testid="reset-axis-range"
                onClick={() => handleToggleAuto(true)}
              >
                Restaurar automático
              </Button>
            </div>
          </div>
        ) : (
          <div className="small text-muted mt-1" data-testid="axis-auto-description">
            Ajuste automático ativo: a escala Y é calculada dinamicamente conforme os dados visíveis.
          </div>
        )}
      </div>

      {/* 4. Limites de Capacidade e Controle (visuais e semânticos) */}
      {hasSpecLimits || hasControlLimits ? (
        <div className="border rounded p-2 bg-light" data-testid="metric-limits-info">
          <div className="small fw-semibold mb-1">Limites da métrica no gráfico:</div>
          {hasSpecLimits ? (
            <div className="small mb-1" data-testid="active-spec-limits">
              <span className="badge bg-primary me-1">Especificação</span>
              <span>
                LIE: <strong>{metricLimits?.lowerSpecification ?? "—"}</strong> | LSE:{" "}
                <strong>{metricLimits?.upperSpecification ?? "—"}</strong>
              </span>
              <div className="text-muted fst-italic" style={{ fontSize: "0.75rem" }}>
                Estilo no gráfico: Linha tracejada azul
              </div>
            </div>
          ) : null}

          {hasControlLimits ? (
            <div className="small" data-testid="active-control-limits">
              <span className="badge bg-danger me-1">Controle</span>
              <span>
                LIC: <strong>{metricLimits?.lowerControl ?? "—"}</strong> | LSC:{" "}
                <strong>{metricLimits?.upperControl ?? "—"}</strong>
              </span>
              <div className="text-muted fst-italic" style={{ fontSize: "0.75rem" }}>
                Estilo no gráfico: Linha pontilhada vermelha
              </div>
            </div>
          ) : null}
        </div>
      ) : null}

      {onClose ? (
        <div className="mt-3 text-end pt-2 border-top">
          <Button
            size="sm"
            variant="outline-secondary"
            onClick={onClose}
            data-testid="close-scale-popover-footer"
          >
            Fechar
          </Button>
        </div>
      ) : null}
    </div>
  );
}

