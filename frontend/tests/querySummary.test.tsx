import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { QuerySummary } from "../src/components/QuerySummary";

describe("QuerySummary recorded", () => {
  const metadata = {
    resolution_mode: "manual",
    sampled: false,
    partial: false,
    strategy: "streamset-recorded-batch",
    streamset_used: true,
    batch_used: true,
    batch_count: 2,
    batch_subrequest_count: 7,
    window_split_count: 3,
    pi_points_received: 12000,
    points_returned: 11998,
    complete: true,
    truncated: false,
  };

  it("exibe estrategia, metadados, status completo e aviso de volume", () => {
    render(
      <QuerySummary
        chart={null}
        startLocal="2026-07-01"
        endLocal="2026-07-02"
        durationMs={100}
        seriesCount={2}
        partial={false}
        mode="recorded"
        queryExecution={metadata}
      />,
    );
    expect(screen.getByTestId("metric-strategy")).toHaveTextContent("StreamSet Recorded + Batch");
    expect(screen.getByTestId("metric-batch-subrequests")).toHaveTextContent("7");
    expect(screen.getByTestId("metric-window-splits")).toHaveTextContent("3");
    expect(screen.getByTestId("metric-status")).toHaveTextContent("Completo");
    expect(screen.getByTestId("recorded-source-info")).toHaveTextContent("Histórico PI RECORDED");
    expect(screen.getByTestId("recorded-volume-warning")).toBeInTheDocument();
  });

  it("exibe parcial e aviso de truncamento", () => {
    render(
      <QuerySummary
        chart={null}
        startLocal="2026-07-01"
        endLocal="2026-07-02"
        durationMs={100}
        seriesCount={1}
        partial
        mode="recorded"
        queryExecution={{ ...metadata, partial: true, complete: false, truncated: true }}
      />,
    );
    expect(screen.getByTestId("metric-status")).toHaveTextContent("Parcial");
    expect(screen.getByTestId("truncated-warning")).toHaveTextContent("pode não conter todos os eventos");
  });

  it("separa sentinelas de renderização de medições descartadas", () => {
    render(
      <QuerySummary
        chart={{
          series: [], units: [], yAxisLabels: [], totalSeries: 1, totalPoints: 1370,
          totalNumericPoints: 1366, totalDroppedPoints: 0, totalRenderSentinels: 4,
          totalNonNumericPoints: 0, valueKind: "numeric", categories: [], comparisonType: null,
        }}
        startLocal="2026-09-29"
        endLocal="2026-09-30"
        durationMs={100}
        seriesCount={1}
        partial={false}
        mode="recorded"
        queryExecution={metadata}
      />,
    );
    expect(screen.getByTestId("metric-points")).toHaveTextContent("1370");
    expect(screen.getByTestId("metric-numeric")).toHaveTextContent("1366");
    expect(screen.getByTestId("metric-dropped")).toHaveTextContent("0");
    expect(screen.getByTestId("metric-render-gaps")).toHaveTextContent("4");
  });

  it("exibe TimescaleDB como fonte e TimescaleDB Direto como estrategia", () => {
    render(
      <QuerySummary
        chart={null}
        startLocal="2026-09-03"
        endLocal="2026-09-10"
        durationMs={25}
        seriesCount={1}
        partial={false}
        mode="recorded"
        queryExecution={{
          ...metadata,
          strategy: "timescaledb_direct",
          streamset_used: false,
          cache_hit: false,
        }}
      />,
    );
    expect(screen.getByTestId("metric-source")).toHaveTextContent("TimescaleDB");
    expect(screen.getByTestId("metric-strategy")).toHaveTextContent("TimescaleDB Direto");
  });

  it("explicita cobertura parcial sem sugerir preenchimento artificial", () => {
    render(
      <QuerySummary
        chart={null}
        startLocal="2026-07-01"
        endLocal="2026-07-02"
        durationMs={25}
        seriesCount={1}
        partial
        mode="recorded"
        queryExecution={{
          ...metadata,
          status: "PARTIAL",
          complete: false,
          real_points: 42,
          null_points: 3,
        }}
      />,
    );
    expect(screen.getByTestId("partial-coverage-warning")).toHaveTextContent("mantidos como lacunas");
    expect(screen.getByTestId("partial-coverage-warning")).toHaveTextContent("nenhum valor foi inventado");
  });

  it("exibe amostras reais do servidor quando boxPlotData esta presente", () => {
    render(
      <QuerySummary
        chart={{
          series: [],
          units: [],
          yAxisLabels: [],
          totalSeries: 2,
          totalPoints: 1134,
          totalNumericPoints: 1133,
          totalDroppedPoints: 0,
          totalRenderSentinels: 1,
          totalNonNumericPoints: 0,
          valueKind: "numeric",
          categories: [],
          comparisonType: null,
        }}
        startLocal="2026-05-01"
        endLocal="2026-12-04"
        durationMs={2200}
        seriesCount={2}
        partial={false}
        mode="recorded"
        queryExecution={metadata}
        boxPlotData={{
          start_time: "2026-05-01T00:00:00Z",
          end_time: "2026-12-04T00:00:00Z",
          group_by: "month",
          timezone: "America/Sao_Paulo",
          series: [
            {
              tag_id: 1,
              tag_name: "ESP",
              display_name: "Espessura",
              unit: "mm",
              buckets: [
                {
                  key: "2026-05",
                  label: "Mai/2026",
                  bucket_start: "2026-05-01T00:00:00Z",
                  bucket_end: "2026-06-01T00:00:00Z",
                  count: 500000,
                  min: 3.9,
                  lower_whisker: 3.95,
                  q1: 3.99,
                  median: 4.0,
                  q3: 4.01,
                  upper_whisker: 4.05,
                  max: 4.1,
                  mean: 4.0,
                  stddev: 0.01,
                  iqr: 0.02,
                  lower_fence: 3.96,
                  upper_fence: 4.04,
                  outlier_count: 12,
                  outlier_percentage: 0.01,
                  outliers: [3.9, 4.1],
                  outliers_truncated: true,
                },
              ],
            },
          ],
          query_execution: {
            source: "raw_sql",
            duration_ms: 412,
            used_approximate_percentiles: false,
            total_samples: 500000,
          },
        }}
      />,
    );

    expect(screen.getByTestId("metric-boxplot-samples")).toHaveTextContent("500.000");
    expect(screen.getByTestId("metric-boxplot-grouping")).toHaveTextContent("Mensal");
    expect(screen.getByTestId("metric-boxplot-outliers")).toHaveTextContent("12");
    expect(screen.getByTestId("metric-points")).toHaveTextContent("1.134");
    expect(screen.getByTestId("boxplot-source-info")).toHaveTextContent("500.000 amostras reais válidas");
  });
});
