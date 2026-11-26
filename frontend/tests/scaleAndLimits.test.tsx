import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockApiModule } from "./mocks/api";
import { buildTimeSeriesChartOption, TimeSeriesChart } from "../src/components/TimeSeriesChart";
import { ScaleConfigurationPanel } from "../src/components/ScaleConfigurationPanel";
import { applyLineAssignments, buildChartData } from "../src/utils/chartData";
import type { ChartBuildResult } from "../src/utils/chartData";
import type { TimeSeries, SeriesAssignment } from "../src/types";

vi.mock("../src/api", () => mockApiModule());
vi.mock("../src/components/EChartsWrapper");

const sampleTimeSeries: TimeSeries = {
  start_time: "2026-07-15T00:00:00Z",
  end_time: "2026-07-15T01:00:00Z",
  mode: "recorded",
  series: [
    {
      tag_id: 1,
      tag_name: "TEMP_01",
      display_name: "Temperatura Forno",
      equipment: "FORNO_1",
      section: "SEC_1",
      variable_type: "TEMP",
      unit: "°C",
      points: [
        { timestamp: "2026-07-15T00:10:00Z", value: 100, good: true, questionable: false, substituted: false },
        { timestamp: "2026-07-15T00:30:00Z", value: 120, good: true, questionable: false, substituted: false },
        { timestamp: "2026-07-15T00:50:00Z", value: 110, good: true, questionable: false, substituted: false },
      ],
    },
    {
      tag_id: 2,
      tag_name: "PRESS_01",
      display_name: "Pressão Câmara",
      equipment: "FORNO_1",
      section: "SEC_1",
      variable_type: "PRESS",
      unit: "bar",
      points: [
        { timestamp: "2026-07-15T00:10:00Z", value: 2.5, good: true, questionable: false, substituted: false },
        { timestamp: "2026-07-15T00:30:00Z", value: 3.0, good: true, questionable: false, substituted: false },
        { timestamp: "2026-07-15T00:50:00Z", value: 2.8, good: true, questionable: false, substituted: false },
      ],
    },
  ],
  errors: [],
};

describe("Scale and limits improvements", () => {
  let chartData: ChartBuildResult;

  beforeEach(() => {
    vi.clearAllMocks();
    chartData = buildChartData(sampleTimeSeries, { ignoreBadQuality: false });
  });

  describe("1. Three visualization modes for numeric series", () => {
    it("common scale mode shares a single Y axis for all series", () => {
      const assignments: SeriesAssignment[] = [
        { tagId: 1, order: 0, lineAxis: "primary", scatterRole: "none" },
        { tagId: 2, order: 1, lineAxis: "secondary", scatterRole: "none" },
      ];
      const assigned = applyLineAssignments(chartData, assignments, "common");

      expect(assigned).not.toBeNull();
      // All series must share yAxisIndex 0 in common mode
      expect(assigned?.series[0].yAxisIndex).toBe(0);
      expect(assigned?.series[1].yAxisIndex).toBe(0);
      expect(assigned?.yAxisLabels.length).toBe(1);

      const option = buildTimeSeriesChartOption({
        chart: assigned!,
        equipment: "FORNO_1",
        mode: "recorded",
        start: new Date("2026-07-15T00:00:00Z"),
        end: new Date("2026-07-15T01:00:00Z"),
        scaleMode: "common",
      });

      const yAxes = option.yAxis as Array<Record<string, unknown>>;
      expect(yAxes.length).toBe(1);
      expect(yAxes[0].position).toBe("left");
    });

    it("secondary Y axis mode separates series into left and right axes and labels them", () => {
      const assignments: SeriesAssignment[] = [
        { tagId: 1, order: 0, lineAxis: "primary", scatterRole: "none" },
        { tagId: 2, order: 1, lineAxis: "secondary", scatterRole: "none" },
      ];
      const assigned = applyLineAssignments(chartData, assignments, "secondary");

      expect(assigned).not.toBeNull();
      expect(assigned?.series[0].yAxisIndex).toBe(0);
      expect(assigned?.series[1].yAxisIndex).toBe(1);
      expect(assigned?.yAxisLabels.length).toBe(2);

      const option = buildTimeSeriesChartOption({
        chart: assigned!,
        equipment: "FORNO_1",
        mode: "recorded",
        start: new Date("2026-07-15T00:00:00Z"),
        end: new Date("2026-07-15T01:00:00Z"),
        scaleMode: "secondary",
      });

      const yAxes = option.yAxis as Array<Record<string, unknown>>;
      expect(yAxes.length).toBe(2);
      expect(yAxes[0].position).toBe("left");
      expect(yAxes[0].name).toContain("Eixo esquerdo");
      expect(yAxes[1].position).toBe("right");
      expect(yAxes[1].name).toContain("Eixo direito");
    });

    it("separate mode prepares each series for independent scaling", () => {
      const assignments: SeriesAssignment[] = [
        { tagId: 1, order: 0, lineAxis: "primary", scatterRole: "none" },
        { tagId: 2, order: 1, lineAxis: "primary", scatterRole: "none" },
      ];
      const assigned = applyLineAssignments(chartData, assignments, "separate");

      expect(assigned).not.toBeNull();
      expect(assigned?.series[0].yAxisIndex).toBe(0);
      expect(assigned?.series[1].yAxisIndex).toBe(1);
      expect(assigned?.yAxisLabels.length).toBe(2);
      expect(assigned?.yAxisLabels[0]).toBe("°C");
      expect(assigned?.yAxisLabels[1]).toBe("bar");
    });
  });

  describe("2. Visible units, manual min/max and validation", () => {
    it("renders unit of measure on Y axes", () => {
      const assignments: SeriesAssignment[] = [
        { tagId: 1, order: 0, lineAxis: "primary", scatterRole: "none" },
        { tagId: 2, order: 1, lineAxis: "secondary", scatterRole: "none" },
      ];
      const assigned = applyLineAssignments(chartData, assignments, "secondary");
      const option = buildTimeSeriesChartOption({
        chart: assigned!,
        equipment: "FORNO_1",
        mode: "recorded",
        start: new Date("2026-07-15T00:00:00Z"),
        end: new Date("2026-07-15T01:00:00Z"),
        scaleMode: "secondary",
      });

      const yAxes = option.yAxis as Array<Record<string, unknown>>;
      expect(yAxes[0].name).toContain("°C");
      expect(yAxes[1].name).toContain("bar");
    });

    it("applies manual min and max to the Y axis when configured", () => {
      const option = buildTimeSeriesChartOption({
        chart: chartData,
        equipment: "FORNO_1",
        mode: "recorded",
        start: new Date("2026-07-15T00:00:00Z"),
        end: new Date("2026-07-15T01:00:00Z"),
        scaleMode: "common",
        yAxisRange: { auto: false, min: 50, max: 200 },
      });

      const yAxes = option.yAxis as Array<Record<string, unknown>>;
      expect(yAxes[0].min).toBe(50);
      expect(yAxes[0].max).toBe(200);
      expect(yAxes[0].scale).toBe(false);
    });

    it("validates manual limits: shows error if min is greater than or equal to max", () => {
      const onRangeChange = vi.fn();
      render(
        <ScaleConfigurationPanel
          scaleMode="common"
          onScaleModeChange={vi.fn()}
          yAxisRange={{ auto: false, min: 100, max: 50 }}
          onYAxisRangeChange={onRangeChange}
          onFitScaleToVisible={vi.fn()}
          series={[
            { tagId: 1, displayName: "Temp", tagName: "T1", unit: "°C", numeric: true },
          ]}
          assignments={[]}
          visualization="line"
        />
      );

      expect(screen.getByTestId("axis-range-error")).toBeInTheDocument();
      expect(screen.getByTestId("axis-range-error")).toHaveTextContent(
        "O valor mínimo deve ser menor que o valor máximo"
      );
    });

    it("shows warning when common scale is used with distinct units", () => {
      render(
        <ScaleConfigurationPanel
          scaleMode="common"
          onScaleModeChange={vi.fn()}
          yAxisRange={{ auto: true, min: null, max: null }}
          onYAxisRangeChange={vi.fn()}
          onFitScaleToVisible={vi.fn()}
          series={[
            { tagId: 1, displayName: "Temp", tagName: "T1", unit: "°C", numeric: true },
            { tagId: 2, displayName: "Press", tagName: "P1", unit: "bar", numeric: true },
          ]}
          assignments={[]}
          visualization="line"
        />
      );

      expect(screen.getByTestId("distinct-units-warning")).toBeInTheDocument();
      expect(screen.getByTestId("distinct-units-warning")).toHaveTextContent("unidades de medida diferentes");
    });
  });

  describe("3. Specification limits (LIE/LSE) vs Control limits (LIC/LSC)", () => {
    it("renders specification limits with dashed blue lines and distinct legend", () => {
      const option = buildTimeSeriesChartOption({
        chart: chartData,
        equipment: "FORNO_1",
        mode: "recorded",
        start: new Date("2026-07-15T00:00:00Z"),
        end: new Date("2026-07-15T01:00:00Z"),
        metricLimits: {
          lowerSpecification: 80,
          upperSpecification: 150,
        },
      });

      const seriesList = option.series as Array<Record<string, any>>;
      const lieSeries = seriesList.find((s) => s.id === "metric-limit:lie");
      const lseSeries = seriesList.find((s) => s.id === "metric-limit:lse");

      expect(lieSeries).toBeDefined();
      expect(lieSeries?.lineStyle?.type).toBe("dashed");
      expect(lieSeries?.lineStyle?.color).toBe("#1976d2");
      expect(lieSeries?.data[0][1]).toBe(80);

      expect(lseSeries).toBeDefined();
      expect(lseSeries?.lineStyle?.type).toBe("dashed");
      expect(lseSeries?.lineStyle?.color).toBe("#1976d2");
      expect(lseSeries?.data[0][1]).toBe(150);

      const legend = option.legend as { data: string[] };
      expect(legend.data.some((name) => name.startsWith("LIE"))).toBe(true);
      expect(legend.data.some((name) => name.startsWith("LSE"))).toBe(true);
    });

    it("renders control limits with dotted red lines and distinct legend", () => {
      const option = buildTimeSeriesChartOption({
        chart: chartData,
        equipment: "FORNO_1",
        mode: "recorded",
        start: new Date("2026-07-15T00:00:00Z"),
        end: new Date("2026-07-15T01:00:00Z"),
        metricLimits: {
          lowerControl: 90,
          upperControl: 130,
        },
      });

      const seriesList = option.series as Array<Record<string, any>>;
      const licSeries = seriesList.find((s) => s.id === "metric-limit:lic");
      const lscSeries = seriesList.find((s) => s.id === "metric-limit:lsc");

      expect(licSeries).toBeDefined();
      expect(licSeries?.lineStyle?.type).toBe("dotted");
      expect(licSeries?.lineStyle?.color).toBe("#d32f2f");
      expect(licSeries?.data[0][1]).toBe(90);

      expect(lscSeries).toBeDefined();
      expect(lscSeries?.lineStyle?.type).toBe("dotted");
      expect(lscSeries?.lineStyle?.color).toBe("#d32f2f");
      expect(lscSeries?.data[0][1]).toBe(130);

      const legend = option.legend as { data: string[] };
      expect(legend.data.some((name) => name.startsWith("LIC"))).toBe(true);
      expect(legend.data.some((name) => name.startsWith("LSC"))).toBe(true);
    });

    it("displays active specification and control limits in the configuration panel", () => {
      render(
        <ScaleConfigurationPanel
          scaleMode="common"
          onScaleModeChange={vi.fn()}
          yAxisRange={{ auto: true, min: null, max: null }}
          onYAxisRangeChange={vi.fn()}
          onFitScaleToVisible={vi.fn()}
          series={[
            { tagId: 1, displayName: "Temp", tagName: "T1", unit: "°C", numeric: true },
          ]}
          assignments={[]}
          visualization="line"
          metricLimits={{
            lowerSpecification: 70,
            upperSpecification: 140,
            lowerControl: 85,
            upperControl: 125,
          }}
        />
      );

      expect(screen.getByTestId("active-spec-limits")).toBeInTheDocument();
      expect(screen.getByTestId("active-spec-limits")).toHaveTextContent("LIE: 70 | LSE: 140");
      expect(screen.getByTestId("active-spec-limits")).toHaveTextContent("Linha tracejada azul");

      expect(screen.getByTestId("active-control-limits")).toBeInTheDocument();
      expect(screen.getByTestId("active-control-limits")).toHaveTextContent("LIC: 85 | LSC: 125");
      expect(screen.getByTestId("active-control-limits")).toHaveTextContent("Linha pontilhada vermelha");
    });
  });

  describe("4. Automatic adjustment and Fit scale to visible data action", () => {
    it("indicates automatic mode with badge and description", () => {
      render(
        <ScaleConfigurationPanel
          scaleMode="common"
          onScaleModeChange={vi.fn()}
          yAxisRange={{ auto: true, min: null, max: null }}
          onYAxisRangeChange={vi.fn()}
          onFitScaleToVisible={vi.fn()}
          series={[
            { tagId: 1, displayName: "Temp", tagName: "T1", unit: "°C", numeric: true },
          ]}
          assignments={[]}
          visualization="line"
        />
      );

      expect(screen.getByTestId("axis-mode-indicator")).toHaveTextContent("Automático");
      expect(screen.getByTestId("axis-auto-description")).toBeInTheDocument();
    });

    it("calls onFitScaleToVisible when the action button is clicked", () => {
      const onFit = vi.fn();
      render(
        <ScaleConfigurationPanel
          scaleMode="common"
          onScaleModeChange={vi.fn()}
          yAxisRange={{ auto: true, min: null, max: null }}
          onYAxisRangeChange={vi.fn()}
          onFitScaleToVisible={onFit}
          series={[
            { tagId: 1, displayName: "Temp", tagName: "T1", unit: "°C", numeric: true },
          ]}
          assignments={[]}
          visualization="line"
        />
      );

      const fitButton = screen.getByTestId("fit-scale-to-visible-data");
      fireEvent.click(fitButton);
      expect(onFit).toHaveBeenCalledTimes(1);
    });

    it("allows switching between automatic and manual modes", () => {
      const onRangeChange = vi.fn();
      render(
        <ScaleConfigurationPanel
          scaleMode="common"
          onScaleModeChange={vi.fn()}
          yAxisRange={{ auto: true, min: null, max: null }}
          onYAxisRangeChange={onRangeChange}
          onFitScaleToVisible={vi.fn()}
          series={[
            { tagId: 1, displayName: "Temp", tagName: "T1", unit: "°C", numeric: true },
          ]}
          assignments={[]}
          visualization="line"
        />
      );

      fireEvent.click(screen.getByTestId("axis-mode-manual"));
      expect(onRangeChange).toHaveBeenCalledWith(
        expect.objectContaining({ auto: false })
      );
    });
  });

  describe("5. Unsupported visualization types", () => {
    it("explains scale unavailability for states mode without throwing", () => {
      render(
        <ScaleConfigurationPanel
          scaleMode="common"
          onScaleModeChange={vi.fn()}
          yAxisRange={{ auto: true, min: null, max: null }}
          onYAxisRangeChange={vi.fn()}
          onFitScaleToVisible={vi.fn()}
          series={[]}
          assignments={[]}
          visualization="states"
        />
      );

      expect(screen.getByTestId("scale-unsupported-message")).toHaveTextContent(
        "visualização de estados"
      );
      expect(screen.queryByTestId("scale-mode-select")).toBeNull();
    });

    it("explains scale unavailability for singleValue mode without throwing", () => {
      render(
        <ScaleConfigurationPanel
          scaleMode="common"
          onScaleModeChange={vi.fn()}
          yAxisRange={{ auto: true, min: null, max: null }}
          onYAxisRangeChange={vi.fn()}
          onFitScaleToVisible={vi.fn()}
          series={[]}
          assignments={[]}
          visualization="singleValue"
        />
      );

      expect(screen.getByTestId("scale-unsupported-message")).toHaveTextContent(
        "visualização de valor único"
      );
      expect(screen.queryByTestId("scale-mode-select")).toBeNull();
    });
  });

  describe("6. Chart scale button and compact popover over chart", () => {
    it("renders the scale button in the top right corner of the chart", () => {
      render(
        <TimeSeriesChart
          chart={chartData}
          equipment="FORNO_1"
          start={new Date("2026-07-15T00:00:00Z")}
          end={new Date("2026-07-15T01:00:00Z")}
          mode="recorded"
          scaleMode="common"
          onScaleModeChange={vi.fn()}
          yAxisRange={{ auto: true, min: null, max: null }}
          onYAxisRangeChange={vi.fn()}
          onFitScaleToVisible={vi.fn()}
        />
      );

      const button = screen.getByTestId("chart-scale-button");
      expect(button).toBeInTheDocument();
      expect(button).toHaveAttribute("aria-label", "Configurar escala e limites do gráfico");
      expect(button).toHaveAttribute("title", "Escala e limites: Modo Automático");
      expect(screen.getByTestId("chart-scale-control-container")).toBeInTheDocument();
    });

    it("displays manual range indication in the button title when manual limits are configured", () => {
      render(
        <TimeSeriesChart
          chart={chartData}
          equipment="FORNO_1"
          start={new Date("2026-07-15T00:00:00Z")}
          end={new Date("2026-07-15T01:00:00Z")}
          mode="recorded"
          scaleMode="common"
          onScaleModeChange={vi.fn()}
          yAxisRange={{ auto: false, min: 20, max: 80 }}
          onYAxisRangeChange={vi.fn()}
          onFitScaleToVisible={vi.fn()}
        />
      );

      const button = screen.getByTestId("chart-scale-button");
      expect(button).toHaveAttribute("title", "Escala manual: [20, 80]");
    });

    it("opens the compact popover anchored over the chart when the scale button is clicked", () => {
      render(
        <TimeSeriesChart
          chart={chartData}
          equipment="FORNO_1"
          start={new Date("2026-07-15T00:00:00Z")}
          end={new Date("2026-07-15T01:00:00Z")}
          mode="recorded"
          scaleMode="common"
          onScaleModeChange={vi.fn()}
          yAxisRange={{ auto: true, min: null, max: null }}
          onYAxisRangeChange={vi.fn()}
          onFitScaleToVisible={vi.fn()}
        />
      );

      expect(screen.queryByTestId("chart-scale-popover")).not.toBeInTheDocument();

      fireEvent.click(screen.getByTestId("chart-scale-button"));

      const popover = screen.getByTestId("chart-scale-popover");
      expect(popover).toBeInTheDocument();
      expect(screen.getByTestId("scale-mode-select")).toBeInTheDocument();
      expect(screen.getByTestId("axis-mode-auto")).toBeInTheDocument();
      expect(screen.getByTestId("axis-mode-manual")).toBeInTheDocument();
      expect(screen.getByTestId("fit-scale-to-visible-data")).toBeInTheDocument();
    });

    it("closes the popover when the close button is clicked", () => {
      render(
        <TimeSeriesChart
          chart={chartData}
          equipment="FORNO_1"
          start={new Date("2026-07-15T00:00:00Z")}
          end={new Date("2026-07-15T01:00:00Z")}
          mode="recorded"
          scaleMode="common"
          onScaleModeChange={vi.fn()}
          yAxisRange={{ auto: true, min: null, max: null }}
          onYAxisRangeChange={vi.fn()}
          onFitScaleToVisible={vi.fn()}
        />
      );

      fireEvent.click(screen.getByTestId("chart-scale-button"));
      expect(screen.getByTestId("chart-scale-popover")).toBeInTheDocument();

      fireEvent.click(screen.getByTestId("close-scale-popover-btn"));
      expect(screen.queryByTestId("chart-scale-popover")).not.toBeInTheDocument();
    });

    it("closes the popover when Escape key is pressed", () => {
      render(
        <TimeSeriesChart
          chart={chartData}
          equipment="FORNO_1"
          start={new Date("2026-07-15T00:00:00Z")}
          end={new Date("2026-07-15T01:00:00Z")}
          mode="recorded"
          scaleMode="common"
          onScaleModeChange={vi.fn()}
          yAxisRange={{ auto: true, min: null, max: null }}
          onYAxisRangeChange={vi.fn()}
          onFitScaleToVisible={vi.fn()}
        />
      );

      fireEvent.click(screen.getByTestId("chart-scale-button"));
      expect(screen.getByTestId("chart-scale-popover")).toBeInTheDocument();

      fireEvent.keyDown(window, { key: "Escape" });
      expect(screen.queryByTestId("chart-scale-popover")).not.toBeInTheDocument();
    });

    it("interacts with options inside the popover and calls handlers", () => {
      const onScaleModeChange = vi.fn();
      const onYAxisRangeChange = vi.fn();
      const onFit = vi.fn();

      render(
        <TimeSeriesChart
          chart={chartData}
          equipment="FORNO_1"
          start={new Date("2026-07-15T00:00:00Z")}
          end={new Date("2026-07-15T01:00:00Z")}
          mode="recorded"
          scaleMode="common"
          onScaleModeChange={onScaleModeChange}
          yAxisRange={{ auto: true, min: null, max: null }}
          onYAxisRangeChange={onYAxisRangeChange}
          onFitScaleToVisible={onFit}
        />
      );

      fireEvent.click(screen.getByTestId("chart-scale-button"));

      fireEvent.change(screen.getByTestId("scale-mode-select"), {
        target: { value: "secondary" },
      });
      expect(onScaleModeChange).toHaveBeenCalledWith("secondary");

      fireEvent.click(screen.getByTestId("axis-mode-manual"));
      expect(onYAxisRangeChange).toHaveBeenCalledWith(
        expect.objectContaining({ auto: false })
      );

      fireEvent.click(screen.getByTestId("fit-scale-to-visible-data"));
      expect(onFit).toHaveBeenCalledTimes(1);
    });

    it("does not render scale button when enableScaleControl is false", () => {
      render(
        <TimeSeriesChart
          chart={chartData}
          equipment="FORNO_1"
          start={new Date("2026-07-15T00:00:00Z")}
          end={new Date("2026-07-15T01:00:00Z")}
          mode="recorded"
          enableScaleControl={false}
          onScaleModeChange={vi.fn()}
          onYAxisRangeChange={vi.fn()}
        />
      );

      expect(screen.queryByTestId("chart-scale-button")).not.toBeInTheDocument();
    });

    it("ensures no duplicate scale controls are open before clicking the chart button", () => {
      render(
        <TimeSeriesChart
          chart={chartData}
          equipment="FORNO_1"
          start={new Date("2026-07-15T00:00:00Z")}
          end={new Date("2026-07-15T01:00:00Z")}
          mode="recorded"
          scaleMode="common"
          onScaleModeChange={vi.fn()}
          onYAxisRangeChange={vi.fn()}
        />
      );

      // The popover panel is not rendered until clicked, guaranteeing a single source of UI
      expect(screen.queryByTestId("chart-scale-popover")).not.toBeInTheDocument();
      expect(screen.queryByTestId("scale-configuration-panel")).not.toBeInTheDocument();
    });

    it("renders single series in separate panel with reset yAxisIndex: 0 to prevent ECharts axis index crash", () => {
      // Simulate series 1 extracted from multi-series chart where originally yAxisIndex was 1
      const singleSeries = { ...chartData.series[1], yAxisIndex: 0 };
      const singleChart = {
        ...chartData,
        series: [singleSeries],
        units: [singleSeries.unit?.trim() || "Sem unidade"],
        yAxisLabels: [singleSeries.unit?.trim() || "Sem unidade"],
        totalSeries: 1,
      };

      const option = buildTimeSeriesChartOption({
        chart: singleChart,
        equipment: "FORNO_1",
        mode: "recorded",
        start: new Date("2026-07-15T00:00:00Z"),
        end: new Date("2026-07-15T01:00:00Z"),
        scaleMode: "separate",
        yAxisRange: { auto: true, min: null, max: null },
      });

      const yAxes = option.yAxis as Array<Record<string, unknown>>;
      expect(yAxes.length).toBe(1);
      const seriesOpt = option.series as Array<Record<string, unknown>>;
      expect(seriesOpt[0].yAxisIndex).toBe(0);
    });

    it("synchronizes markers across separate chart instances when markers prop is provided", () => {
      const markers = [new Date("2026-07-15T00:30:00Z").getTime()];
      const onMarkersChange = vi.fn();

      render(
        <div>
          <div data-testid="panel-1">
            <TimeSeriesChart
              chart={{
                ...chartData,
                series: [{ ...chartData.series[0], yAxisIndex: 0 }],
                totalSeries: 1,
              }}
              equipment="FORNO_1"
              mode="recorded"
              start={new Date("2026-07-15T00:00:00Z")}
              end={new Date("2026-07-15T01:00:00Z")}
              markers={markers}
              onMarkersChange={onMarkersChange}
            />
          </div>
          <div data-testid="panel-2">
            <TimeSeriesChart
              chart={{
                ...chartData,
                series: [{ ...chartData.series[1], yAxisIndex: 0 }],
                totalSeries: 1,
              }}
              equipment="FORNO_1"
              mode="recorded"
              start={new Date("2026-07-15T00:00:00Z")}
              end={new Date("2026-07-15T01:00:00Z")}
              markers={markers}
              onMarkersChange={onMarkersChange}
            />
          </div>
        </div>
      );

      // Both chart panels render the marker toolbar with the shared timestamp
      const toolbars = screen.getAllByTestId("markers-toolbar");
      expect(toolbars.length).toBe(2);

      // Clicking Limpar on panel 1 calls onMarkersChange to clear markers across all panels
      const clearButtons = screen.getAllByRole("button", { name: "Limpar" });
      fireEvent.click(clearButtons[0]);
      expect(onMarkersChange).toHaveBeenCalledWith([]);
    });
  });
});
