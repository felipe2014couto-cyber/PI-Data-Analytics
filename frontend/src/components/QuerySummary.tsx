import { Card, Col, Row } from "react-bootstrap";
import type { ChartBuildResult } from "../utils/chartData";
import type { BoxPlotResponse, FilterApplicationSummary, QueryExecutionMetadata, TimeSeriesSeries } from "../types";
import type { TimeSeriesMode } from "../types";

interface QuerySummaryProps {
  chart: ChartBuildResult | null;
  startLocal: string;
  endLocal: string;
  requestedStartLocal?: string;
  requestedEndLocal?: string;
  isAdjusted?: boolean;
  zoomedStartLocal?: string;
  zoomedEndLocal?: string;
  durationMs: number | null;
  seriesCount: number;
  partial: boolean;
  mode: TimeSeriesMode;
  filterSummary?: FilterApplicationSummary | null;
  queryExecution?: QueryExecutionMetadata | null;
  seriesMeta?: TimeSeriesSeries[];
  boxPlotData?: BoxPlotResponse | null;
}

const BOXPLOT_GROUP_LABELS: Record<BoxPlotResponse["group_by"], string> = {
  none: "Período inteiro",
  day: "Diário",
  week: "Semanal",
  month: "Mensal",
  quarter: "Trimestral",
};

const INTEGER_FORMATTER = new Intl.NumberFormat("pt-BR");

function Metric({
  label,
  value,
  note,
  badge,
  testId,
}: {
  label: string;
  value: string;
  note?: string;
  badge?: string;
  testId?: string;
}) {
  return (
    <Card className="piad-card h-100" data-testid={testId}>
      <Card.Body>
        <div className="d-flex justify-content-between align-items-center mb-1">
          <div className="text-muted small">{label}</div>
          {badge ? (
            <span className="badge bg-info text-dark" style={{ fontSize: "0.68rem" }}>
              {badge}
            </span>
          ) : null}
        </div>
        <div className="fs-5 fw-semibold">{value}</div>
        {note ? (
          <div className="text-muted small mt-1" style={{ fontSize: "0.75rem" }} data-testid={testId ? `${testId}-note` : undefined}>
            {note}
          </div>
        ) : null}
      </Card.Body>
    </Card>
  );
}

export function QuerySummary({
  chart,
  startLocal,
  endLocal,
  requestedStartLocal,
  requestedEndLocal,
  isAdjusted,
  zoomedStartLocal,
  zoomedEndLocal,
  durationMs,
  seriesCount,
  partial,
  mode,
  filterSummary,
  queryExecution,
  seriesMeta,
  boxPlotData,
}: QuerySummaryProps) {
  const periodAdjusted = Boolean(
    isAdjusted ||
    (requestedStartLocal &&
      requestedEndLocal &&
      (requestedStartLocal !== startLocal || requestedEndLocal !== endLocal))
  );
  const totalSeries = chart?.totalSeries ?? seriesCount;
  const totalPoints = filterSummary?.receivedPoints ?? chart?.totalPoints ?? 0;
  const numericPoints = chart?.totalNumericPoints ?? 0;
  const droppedPoints = (chart?.totalDroppedPoints ?? 0) + (filterSummary?.removedPoints ?? 0);
  const renderGaps = chart?.totalRenderSentinels ?? 0;
  const nonNumericPoints = chart?.totalNonNumericPoints ?? 0;
  const duration = durationMs === null ? "-" : durationMs + " ms";

  const anySampled = seriesMeta?.some((s) => s.sampled) ?? false;
  const anyTruncated = seriesMeta?.some((s) => s.truncated) ?? false;
  const effectiveInterval = queryExecution?.effective_interval;
  const chunkCount = queryExecution?.chunk_count;
  const piRequestCount = queryExecution?.pi_request_count;
  const visualTotal = queryExecution?.visual_total_points;

  const cacheHit = queryExecution?.cache_hit;
  const streamsetUsed = queryExecution?.streamset_used;
  const batchCount = queryExecution?.batch_count;
  const resolveMs = queryExecution?.resolve_ms;
  const fetchMs = queryExecution?.fetch_ms;
  const totalMs = queryExecution?.total_ms;
  const webidCacheHits = queryExecution?.webid_cache_hits;
  const webidCacheMisses = queryExecution?.webid_cache_misses;
  const individualFallback = queryExecution?.individual_fallback_requests;
  const strategy = queryExecution?.strategy;
  const subrequests = queryExecution?.batch_subrequest_count;
  const windowSplits = queryExecution?.window_split_count;
  const pointsReceived = queryExecution?.pi_points_received;
  const pointsReturned = queryExecution?.points_returned;
  const recordedMode = mode === "recorded";
  const source = queryExecution?.source;
  const isPostgres = source === "timescaledb" || source === "hybrid" || strategy?.startsWith("postgresql") || strategy?.startsWith("timescaledb");
  const strategyLabel = strategy === "timescaledb_direct"
    ? "TimescaleDB Direto"
    : strategy === "postgresql_direct"
      ? "PostgreSQL Direto"
      : strategy === "streamset-recorded-batch"
        ? "StreamSet Recorded + Batch"
        : strategy === "batch-recorded-fallback"
          ? "Batch Recorded (fallback)"
          : strategy ?? (streamsetUsed ? "StreamSet" : "Streams Recorded");

  const sourceLabel = source === "sip"
    ? "SIP Oracle"
    : source === "hybrid"
      ? "Banco + PI Web API"
      : source === "timescaledb" || isPostgres
        ? "TimescaleDB"
        : source === "pi_web_api"
          ? "PI Web API"
          : cacheHit
            ? "Cache"
            : streamsetUsed
              ? "StreamSet"
              : "PI Web API";

  if (boxPlotData) {
    const bpExec = boxPlotData.query_execution;
    const bpSourceLabel =
      bpExec.source === "cagg_daily"
        ? "CAGG diária (timescaledb_toolkit)"
        : bpExec.source === "raw_sql"
          ? bpExec.used_approximate_percentiles
            ? "TimescaleDB SQL (dados brutos, percentis aproximados)"
            : "TimescaleDB SQL (dados brutos)"
          : bpExec.source === "mixed"
            ? "Híbrido (TimescaleDB + SIP)"
            : "Fallback local";
    const bpBadge = bpExec.used_approximate_percentiles ? "Aprox." : "Exato";
    const totalOutliers = boxPlotData.series.reduce(
      (sum, s) => sum + s.buckets.reduce((bSum, b) => bSum + b.outlier_count, 0),
      0,
    );
    const maxBuckets = boxPlotData.series.reduce(
      (max, s) => Math.max(max, s.buckets.length),
      0,
    );

    return (
      <div data-testid="query-summary">
        <Row className="g-2">
          <Col xs={6} md={4} lg={2}>
            <Metric label="Séries (Box Plot)" value={String(boxPlotData.series.length)} testId="metric-series" />
          </Col>
          <Col xs={6} md={4} lg={2}>
            <Metric
              label="Amostras reais (Box Plot)"
              value={INTEGER_FORMATTER.format(bpExec.total_samples)}
              badge={bpBadge}
              testId="metric-boxplot-samples"
            />
          </Col>
          <Col xs={6} md={4} lg={2}>
            <Metric
              label="Agrupamento"
              value={BOXPLOT_GROUP_LABELS[boxPlotData.group_by] ?? boxPlotData.group_by}
              note={`${maxBuckets} ${maxBuckets === 1 ? "grupo" : "grupos"}`}
              testId="metric-boxplot-grouping"
            />
          </Col>
          <Col xs={6} md={4} lg={2}>
            <Metric
              label="Outliers detectados"
              value={INTEGER_FORMATTER.format(totalOutliers)}
              testId="metric-boxplot-outliers"
            />
          </Col>
          <Col xs={6} md={4} lg={2}>
            <Metric
              label="Duração (Box Plot)"
              value={`${Math.round(bpExec.duration_ms)} ms`}
              testId="metric-duration"
            />
          </Col>
          <Col xs={6} md={4} lg={2}>
            <Metric
              label="Pontos visuais (linha)"
              value={INTEGER_FORMATTER.format(totalPoints)}
              note="Amostragem visual apenas para o gráfico de linha"
              testId="metric-points"
            />
          </Col>
          <Col xs={12} md={6} lg={periodAdjusted ? 4 : 3}>
            <Metric
              label="Período"
              value={startLocal + " -> " + endLocal}
              badge={periodAdjusted ? "Efetivo" : undefined}
              note={periodAdjusted && requestedStartLocal && requestedEndLocal ? `Solicitado: ${requestedStartLocal} -> ${requestedEndLocal}` : undefined}
              testId="metric-period"
            />
          </Col>
          <Col xs={12} md={6} lg={5}>
            <Metric label="Fonte do Box Plot" value={bpSourceLabel} testId="metric-strategy" />
          </Col>
          <Col xs={6} md={4} lg={2}>
            <Metric label="Status" value={partial ? "Parcial" : "Completo"} testId="metric-status" />
          </Col>
        </Row>
        <div className="mt-2 p-2 border rounded bg-success bg-opacity-10 small" data-testid="boxplot-source-info">
          Estatísticas do Box Plot calculadas diretamente no servidor sobre{" "}
          <strong>{INTEGER_FORMATTER.format(bpExec.total_samples)}</strong> amostras reais válidas
          ({bpSourceLabel}), independentemente dos {INTEGER_FORMATTER.format(totalPoints)} pontos reduzidos usados apenas para renderizar o gráfico de linha.
        </div>
      </div>
    );
  }

  if ((strategy?.startsWith("production_unit_"))) {
    return (
      <div data-testid="query-summary">
        <Row className="g-2">
          <Col xs={6} md={3}><Metric label="Séries agregadas" value={String(totalSeries)} testId="metric-series" /></Col>
          <Col xs={6} md={3}><Metric label="Segmentos de UM" value={String(queryExecution?.production_unit_segment_count ?? 0)} testId="metric-unit-segments" /></Col>
          <Col xs={6} md={3}><Metric label="Pontos de renderização" value={String(totalPoints)} testId="metric-points" /></Col>
          <Col xs={6} md={3}><Metric label="Modo" value="recorded" testId="metric-mode" /></Col>
          <Col xs={12} md={6}><Metric label="Estratégia" value={strategy} testId="metric-strategy" /></Col>
          <Col xs={6} md={3}><Metric label="Fonte" value="Agregados por UM sobre RECORDED" testId="metric-source" /></Col>
          <Col xs={6} md={3}><Metric label="Duração" value={duration} testId="metric-duration" /></Col>
          <Col xs={12} md={6}>
            <Metric
              label="Período"
              value={startLocal + " -> " + endLocal}
              badge={periodAdjusted ? "Efetivo" : undefined}
              note={periodAdjusted && requestedStartLocal && requestedEndLocal ? `Solicitado: ${requestedStartLocal} -> ${requestedEndLocal}` : undefined}
              testId="metric-period"
            />
          </Col>
          {zoomedStartLocal && zoomedEndLocal ? <Col xs={12} md={6}><Metric label="Janela zoom" value={zoomedStartLocal + " -> " + zoomedEndLocal} testId="metric-zoomed-period" /></Col> : null}
        </Row>
        <div className="mt-2 p-2 border rounded bg-success bg-opacity-10 small" data-testid="unit-source-info">
          Estatísticas por UM calculadas no servidor após os filtros por amostra. Cada valor é constante em [início, fim); os pontos desenhados são fronteiras visuais do agregado.
        </div>
      </div>
    );
  }

  return (
    <div data-testid="query-summary">
      <Row className="g-2">
        <Col xs={6} md={4} lg={2}>
          <Metric label="Series" value={String(totalSeries)} testId="metric-series" />
        </Col>
        <Col xs={6} md={4} lg={2}>
          <Metric label="Pontos recebidos" value={String(totalPoints)} testId="metric-points" />
        </Col>
        <Col xs={6} md={4} lg={2}>
          <Metric label="Numericos" value={String(numericPoints)} testId="metric-numeric" />
        </Col>
        <Col xs={6} md={4} lg={2}>
          <Metric label="Descartados" value={String(droppedPoints)} testId="metric-dropped" />
        </Col>
        <Col xs={6} md={4} lg={2}>
          <Metric label="Lacunas de renderização" value={String(renderGaps)} testId="metric-render-gaps" />
        </Col>
        <Col xs={6} md={4} lg={2}>
          <Metric label="Nao numericos" value={String(nonNumericPoints)} testId="metric-nonnumeric" />
        </Col>
        <Col xs={6} md={4} lg={periodAdjusted ? 3 : 2}>
          <Metric
            label="Periodo"
            value={startLocal + " -> " + endLocal}
            badge={periodAdjusted ? "Efetivo" : undefined}
            note={periodAdjusted && requestedStartLocal && requestedEndLocal ? `Solicitado: ${requestedStartLocal} -> ${requestedEndLocal}` : undefined}
            testId="metric-period"
          />
        </Col>
        {zoomedStartLocal && zoomedEndLocal ? (
          <Col xs={6} md={4} lg={2}>
            <Metric label="Janela zoom" value={zoomedStartLocal + " -> " + zoomedEndLocal} testId="metric-zoomed-period" />
          </Col>
        ) : null}
        <Col xs={6} md={4} lg={2}>
          <Metric label="Duracao" value={duration} testId="metric-duration" />
        </Col>
        <Col xs={6} md={4} lg={2}>
          <Metric label="Modo" value={mode} testId="metric-mode" />
        </Col>
        {strategy ? (
          <Col xs={12} md={8} lg={4}>
            <Metric label="Estratégia" value={strategyLabel} testId="metric-strategy" />
          </Col>
        ) : null}
        <Col xs={6} md={4} lg={2}>
          <Metric
            label="Status"
            value={partial ? "Parcial" : "Completo"}
            testId="metric-status"
          />
        </Col>
        {effectiveInterval ? (
          <Col xs={6} md={4} lg={2}>
            <Metric label="Intervalo efetivo" value={effectiveInterval} testId="metric-effective-interval" />
          </Col>
        ) : null}
        {chunkCount != null ? (
          <Col xs={6} md={4} lg={2}>
            <Metric label="Blocos" value={String(chunkCount)} testId="metric-chunks" />
          </Col>
        ) : null}
        {piRequestCount != null ? (
          <Col xs={6} md={4} lg={2}>
            <Metric label="Req. PI" value={String(piRequestCount)} testId="metric-pi-requests" />
          </Col>
        ) : null}
        {visualTotal != null ? (
          <Col xs={6} md={4} lg={2}>
            <Metric label="Pontos visuais" value={String(visualTotal)} testId="metric-visual-points" />
          </Col>
        ) : null}
        <Col xs={6} md={4} lg={2}>
          <Metric label="Fonte" value={sourceLabel} testId="metric-source" />
        </Col>
        {streamsetUsed ? (
          <Col xs={6} md={4} lg={2}>
            <Metric label="StreamSet" value={queryExecution?.streamset_mode ?? mode} testId="metric-streamset-mode" />
          </Col>
        ) : null}
        {batchCount != null ? (
          <Col xs={6} md={4} lg={2}>
            <Metric label="Batches" value={String(batchCount)} testId="metric-batch-count" />
          </Col>
        ) : null}
        {subrequests != null ? (
          <Col xs={6} md={4} lg={2}>
            <Metric label="Subconsultas" value={String(subrequests)} testId="metric-batch-subrequests" />
          </Col>
        ) : null}
        {windowSplits != null ? (
          <Col xs={6} md={4} lg={2}>
            <Metric label="Janelas divididas" value={String(windowSplits)} testId="metric-window-splits" />
          </Col>
        ) : null}
        {pointsReceived != null ? (
          <Col xs={6} md={4} lg={2}>
            <Metric label="Eventos recebidos" value={String(pointsReceived)} testId="metric-events-received" />
          </Col>
        ) : null}
        {pointsReturned != null ? (
          <Col xs={6} md={4} lg={2}>
            <Metric label="Eventos retornados" value={String(pointsReturned)} testId="metric-events-returned" />
          </Col>
        ) : null}
        {webidCacheHits != null ? (
          <Col xs={6} md={4} lg={2}>
            <Metric label="Cache WebId" value={String(webidCacheHits) + "H/" + String(webidCacheMisses ?? 0) + "M"} testId="metric-webid-cache" />
          </Col>
        ) : null}
        {individualFallback != null && individualFallback > 0 ? (
          <Col xs={6} md={4} lg={2}>
            <Metric label="Fallback ind." value={String(individualFallback)} testId="metric-fallback" />
          </Col>
        ) : null}
        {resolveMs != null ? (
          <Col xs={6} md={4} lg={2}>
            <Metric label="Resolucao" value={String(resolveMs) + "ms"} testId="metric-resolve-ms" />
          </Col>
        ) : null}
        {fetchMs != null ? (
          <Col xs={6} md={4} lg={2}>
            <Metric label="Busca PI" value={String(fetchMs) + "ms"} testId="metric-fetch-ms" />
          </Col>
        ) : null}
        {totalMs != null ? (
          <Col xs={6} md={3} lg={2}>
            <Metric label="Total" value={String(totalMs) + "ms"} testId="metric-total-ms" />
          </Col>
        ) : null}
      </Row>
      {recordedMode ? (
        <div className="mt-2 p-2 border rounded bg-success bg-opacity-10 small" data-testid="recorded-source-info">
          Histórico PI RECORDED. Em janelas amplas, o servidor pode usar CAGGs derivadas exclusivamente desses eventos.
        </div>
      ) : anySampled ? (
        <div className="mt-2 p-2 border rounded bg-warning bg-opacity-10 small" data-testid="sampling-warning">
          Esta visualizacao utiliza uma amostra de {totalPoints} pontos dentre os pontos recuperados.
          Filtros e metricas exibidos na tela sao calculados sobre os pontos retornados
          para visualizacao.
        </div>
      ) : (
        <div className="mt-2 p-2 border rounded bg-success bg-opacity-10 small" data-testid="no-sampling-info">
          Todos os pontos recuperados foram utilizados.
        </div>
      )}
      {queryExecution?.status === "PARTIAL" ? (
        <div className="mt-2 p-2 border rounded bg-warning bg-opacity-10 small" data-testid="partial-coverage-warning">
          Cobertura parcial: trechos sem fonte confirmada foram mantidos como lacunas e nenhum valor foi inventado.
        </div>
      ) : null}
      {anyTruncated || queryExecution?.truncated ? (
        <div className="mt-1 p-2 border rounded bg-danger bg-opacity-10 small" data-testid="truncated-warning">
          A consulta atingiu o limite de segurança e pode não conter todos os eventos.
        </div>
      ) : null}
      {recordedMode && ((pointsReceived ?? 0) >= 10000 || (windowSplits ?? 0) > 0) ? (
        <div className="mt-1 p-2 border rounded bg-warning bg-opacity-10 small" data-testid="recorded-volume-warning">
          A consulta contém muitos eventos RECORDED e pode demorar.
        </div>
      ) : null}
    </div>
  );
}
