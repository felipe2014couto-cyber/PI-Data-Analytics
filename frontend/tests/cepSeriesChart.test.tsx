import { useEffect } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cepApi } from "../src/api";
import { CepSeriesChart } from "../src/components/CepSeriesChart";
import type { CepVariableSeries } from "../src/types";

const chart = vi.hoisted(() => ({
  options: [] as unknown[],
  zoomKeys: [] as unknown[],
}));
vi.mock("../src/components/EChartsWrapper", () => ({
  EChartsWrapper: ({ onInit, option, zoomKey }: { onInit: (instance: unknown) => void; option: unknown; zoomKey: unknown }) => {
    chart.options.push(option);
    chart.zoomKeys.push(zoomKey);
    useEffect(() => { onInit(chart); }, []);
    return <div data-testid="cep-chart" />;
  },
}));
const initial: CepVariableSeries = {
  variable_id: 7, variable_name: "Zona", analysis_tag: "PV", lower_limit: 5, upper_limit: 15,
  non_conforming_points: [], aggregated: true, source_point_count: 10000,
  period_start: "2026-11-01T00:00:00Z", period_end: "2026-11-02T00:00:00Z",
  points: [{ timestamp: "2026-11-01T00:00:00Z", value: 10, lower_limit: 5, upper_limit: 15 }],
};
const detail = { ...initial, aggregated: false, source_point_count: 1,
  period_start: "2026-11-01T01:00:00.000Z", period_end: "2026-11-01T02:00:00.000Z" };

beforeEach(() => {
  chart.options = [];
  chart.zoomKeys = [];
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

async function selectArea() {
  const plot = screen.getByTestId("cep-cursor-plot");
  vi.spyOn(plot, "getBoundingClientRect").mockReturnValue({
    width: 804, height: 360, left: 0, top: 0, right: 804, bottom: 360, x: 0, y: 0, toJSON: () => ({}),
  });
  fireEvent.pointerDown(plot, { pointerId: 1, button: 0, clientX: 90, clientY: 100 });
  fireEvent.pointerMove(plot, { pointerId: 1, clientX: 120, clientY: 100 });
  fireEvent.pointerUp(plot, { pointerId: 1, button: 0, clientX: 120, clientY: 100 });
}

describe("CEP plot detail", () => {
  it("fetches detail for the selected area and supports back and restore", async () => {
    const fetch = vi.spyOn(cepApi, "getVariablePlot").mockResolvedValueOnce(detail);
    render(<CepSeriesChart queryId="query" series={initial} />);
    await selectArea();
    await waitFor(() => expect(fetch).toHaveBeenCalledWith("query", 7, detail.period_start, detail.period_end));
    await screen.findByText(/eventos RECORDED/);
    fireEvent.click(screen.getByText("Voltar zoom"));
    expect(fetch).toHaveBeenCalledTimes(1);
    await screen.findByText(/visão agrupada/);
    expect(screen.getByText("Voltar zoom")).toBeDisabled();
    await selectArea();
    await screen.findByText(/eventos RECORDED/);
    expect(fetch).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(screen.getByTestId("cep-cursor-plot"), { key: "z", ctrlKey: true });
    await screen.findByText(/visão agrupada/);
    expect(screen.getByText("Voltar zoom")).toBeDisabled();
  });

  it("ignores a delayed zoom response after restoring the full period", async () => {
    let resolve!: (value: CepVariableSeries) => void;
    vi.spyOn(cepApi, "getVariablePlot").mockImplementation(() => new Promise(done => { resolve = done; }));
    render(<CepSeriesChart queryId="query" series={initial} />);
    await selectArea();
    // Showing the loading overlay must not rebuild or reset the chart.
    expect(new Set(chart.options).size).toBe(1);
    const previousZoomKey = chart.zoomKeys[chart.zoomKeys.length - 1];
    fireEvent.click(screen.getByText("Restaurar período"));
    expect(chart.zoomKeys[chart.zoomKeys.length - 1]).not.toBe(previousZoomKey);
    await act(async () => { resolve(detail); });
    expect(screen.getByText(/visão agrupada/)).toBeInTheDocument();
    expect(screen.getByText("Voltar zoom")).toBeDisabled();
  });

  it("zooms locally when the current viewport already has all raw events", async () => {
    const fetch = vi.spyOn(cepApi, "getVariablePlot");
    const raw: CepVariableSeries = {
      ...initial, aggregated: false, source_point_count: 2,
      points: [
        { timestamp: "2026-11-01T01:15:00Z", value: 10, lower_limit: 5, upper_limit: 15 },
        { timestamp: "2026-11-01T01:16:00Z", value: -999, lower_limit: 5, upper_limit: 15 },
      ],
    };
    render(<CepSeriesChart queryId="query" series={raw} />);
    await selectArea();
    expect(fetch).not.toHaveBeenCalled();
    expect(screen.getByText("Voltar zoom")).not.toBeDisabled();
    expect(screen.getByText(/2 pontos exibidos de 2/)).toBeInTheDocument();
  });

  it("keeps the exact selected hours when the line has no events inside", async () => {
    const raw: CepVariableSeries = {
      ...initial, aggregated: false, source_point_count: 2,
      points: [
        { timestamp: "2026-11-01T00:30:00Z", value: 0, lower_limit: 5, upper_limit: 15 },
        { timestamp: "2026-11-01T02:30:00Z", value: 0, lower_limit: 5, upper_limit: 15 },
      ],
    };
    render(<CepSeriesChart queryId="query" series={raw} />);
    await selectArea();
    expect(screen.getByText(/Sem eventos novos no trecho/)).toBeInTheDocument();
    expect(chart.options[chart.options.length - 1]).toMatchObject({
      xAxis: { min: Date.parse(detail.period_start), max: Date.parse(detail.period_end) },
      series: [{ data: raw.points.map(point => [point.timestamp, point.value]) }, {}, {}],
    });
  });

  it("keeps the previous data visible when a detail query fails", async () => {
    vi.spyOn(cepApi, "getVariablePlot").mockRejectedValue(new Error("expired"));
    render(<CepSeriesChart queryId="query" series={initial} />);
    await selectArea();
    await screen.findByText(/A visão anterior foi mantida/);
    expect(screen.getByText(/visão agrupada/)).toBeInTheDocument();
  });
});
