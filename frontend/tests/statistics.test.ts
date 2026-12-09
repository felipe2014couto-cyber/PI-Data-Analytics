import { describe, expect, it } from "vitest";

import {
  buildBoxPlot,
  buildHistogram,
  finiteNumbers,
  groupSeriesByUnit,
} from "../src/utils/statistics";
import { buildHistogramChartOption } from "../src/components/HistogramChart";
import { buildBoxPlotChartOption, buildServerBoxPlotChartOption } from "../src/components/BoxPlotChart";
import type { BoxPlotBucket } from "../src/types";
import type { ChartSeries } from "../src/utils/chartData";

function chartSeries(
  values: Array<number | string | boolean | null>,
  overrides: Partial<ChartSeries> = {},
): ChartSeries {
  return {
    tagId: 1,
    displayName: "Temperatura",
    tagName: "RB3.TEMP",
    equipment: "RB3",
    section: "ENTRADA",
    variableType: "TEMPERATURE",
    unit: "°C",
    yAxisIndex: 0,
    color: "#1976d2",
    total: values.length,
    numeric: values.filter((value) => typeof value === "number" && Number.isFinite(value)).length,
    dropped: 0,
    nonNumeric: 0,
    points: values.map((value, index) => [index, typeof value === "number" ? value : null]),
    qualitySeries: [],
    valueKind: "numeric",
    statePoints: [],
    stateValues: [],
    stateQualitySeries: [],
    ...overrides,
  };
}

describe("histogram statistics", () => {
  it("uses ceil square root classes and preserves total frequency", () => {
    const result = buildHistogram(Array.from({ length: 10 }, (_, index) => index + 1));
    expect(result.bins).toHaveLength(4);
    expect(result.bins.reduce((sum, bin) => sum + bin.frequency, 0)).toBe(10);
  });

  it("limits the histogram to 50 classes", () => {
    const result = buildHistogram(Array.from({ length: 10_000 }, (_, index) => index));
    expect(result.bins).toHaveLength(50);
  });

  it("creates one class for constant values and one observation", () => {
    expect(buildHistogram([7, 7, 7]).bins).toEqual([
      { lower: 7, upper: 7, frequency: 3, percentage: 100, includesUpper: true },
    ]);
    expect(buildHistogram([-2]).bins[0].frequency).toBe(1);
  });

  it("supports negative and decimal values and includes the maximum", () => {
    const result = buildHistogram([-2.5, -1.1, 0.2, 1.75]);
    expect(result.min).toBe(-2.5);
    expect(result.max).toBe(1.75);
    expect(result.bins[result.bins.length - 1]?.includesUpper).toBe(true);
    expect(result.bins.reduce((sum, bin) => sum + bin.frequency, 0)).toBe(4);
    expect(result.bins[result.bins.length - 1]?.frequency).toBeGreaterThan(0);
  });

  it("returns no classes for an empty numeric set", () => {
    expect(buildHistogram([])).toEqual({ count: 0, min: null, max: null, bins: [] });
  });

  it("excludes numeric strings, booleans, null and non-finite values", () => {
    expect(finiteNumbers([600, "600", "500.5", true, null, Infinity, -Infinity, NaN])).toEqual([
      600,
    ]);
  });

  it("builds a tooltip with interval, frequency and percentage", () => {
    const option = buildHistogramChartOption(chartSeries([1, 2, 3, 4]));
    const formatter = (option.tooltip as { formatter: (params: unknown) => string }).formatter;
    const text = formatter([{ dataIndex: 0 }]);
    expect(text).toContain("Intervalo");
    expect(text).toContain("Frequência");
    expect(text).toContain("Percentual");
  });
});

describe("boxplot statistics", () => {
  it("calculates five-number statistics for [1, 2, 3, 4, 5]", () => {
    expect(buildBoxPlot([1, 2, 3, 4, 5])).toEqual({
      count: 5,
      lowerWhisker: 1,
      q1: 2,
      median: 3,
      q3: 4,
      upperWhisker: 5,
      outliers: [],
    });
  });

  it("uses linear interpolation for two and three observations", () => {
    expect(buildBoxPlot([1, 5])).toMatchObject({ q1: 2, median: 3, q3: 4 });
    expect(buildBoxPlot([1, 3, 9])).toMatchObject({ q1: 2, median: 3, q3: 6 });
  });

  it("separates outliers and uses observed inliers as whiskers", () => {
    expect(buildBoxPlot([1, 2, 3, 4, 100])).toEqual({
      count: 5,
      lowerWhisker: 1,
      q1: 2,
      median: 3,
      q3: 4,
      upperWhisker: 4,
      outliers: [100],
    });
  });

  it("supports constants, one observation and negative values", () => {
    expect(buildBoxPlot([4])).toEqual({
      count: 1,
      lowerWhisker: 4,
      q1: 4,
      median: 4,
      q3: 4,
      upperWhisker: 4,
      outliers: [],
    });
    expect(buildBoxPlot([2, 2, 2])?.outliers).toEqual([]);
    expect(buildBoxPlot([-5, -3, -1])?.median).toBe(-3);
  });

  it("returns null when no valid numeric value exists", () => {
    expect(buildBoxPlot([])).toBeNull();
    expect(buildBoxPlot(["600", true, null, Infinity])).toBeNull();
  });

  it("groups equal units together and separates distinct and missing units", () => {
    const groups = groupSeriesByUnit([
      chartSeries([1], { tagId: 1, unit: "°C" }),
      chartSeries([2], { tagId: 2, unit: "°C" }),
      chartSeries([3], { tagId: 3, unit: "bar" }),
      chartSeries([4], { tagId: 4, unit: null }),
    ]);
    expect(groups.map((group) => [group.unit, group.series.length])).toEqual([
      ["°C", 2],
      ["bar", 1],
      ["Sem unidade", 1],
    ]);
  });

  it("builds box and outlier series with complete tooltip", () => {
    const group = groupSeriesByUnit([chartSeries([1, 2, 3, 4, 100])])[0];
    const option = buildBoxPlotChartOption(group);
    const formatter = (option.tooltip as { formatter: (params: unknown) => string }).formatter;
    const text = formatter({ seriesType: "boxplot", dataIndex: 0 });
    expect(text).toContain("Quantidade: 5");
    expect(text).toContain("Q1");
    expect(text).toContain("Mediana");
    expect(text).toContain("Outliers: 1");
    const series = option.series as Array<{ type: string; data: unknown[] }>;
    expect(series[1].type).toBe("scatter");
    expect(series[1].data).toEqual([[0, 100]]);

    const simpleOption = buildBoxPlotChartOption(group, true);
    const simpleFormatter = (simpleOption.tooltip as { formatter: (params: unknown) => string }).formatter;
    expect(simpleFormatter({ seriesType: "boxplot", dataIndex: 0 })).toContain("Amplitude interquartil: 2\nBigodes: 1 a 4\nN: 5");
  });

  it("builds server boxplot option with complete tooltip, outlier toggle, and conditional dataZoom", () => {
    const sampleBucket: BoxPlotBucket = {
      key: "2026-01",
      label: "Jan/2026",
      bucket_start: "2026-01-01T03:00:00Z",
      bucket_end: "2026-02-01T03:00:00Z",
      count: 1500,
      min: 2.5,
      lower_whisker: 10,
      q1: 20,
      median: 30,
      q3: 40,
      upper_whisker: 50,
      max: 98.5,
      mean: 31.2,
      stddev: 8.4,
      iqr: 20,
      lower_fence: -10,
      upper_fence: 70,
      outlier_count: 12,
      outlier_percentage: 0.8,
      outliers: [2.5, 98.5],
      outliers_truncated: true,
    };

    const withOutliers = buildServerBoxPlotChartOption({
      title: "Boxplot | Temperatura (°C)",
      unit: "°C",
      categories: ["Jan/2026"],
      items: [{ label: "Jan/2026", subtitle: "RB3.TEMP", bucket: sampleBucket }],
      showOutliers: true,
      usedApproximatePercentiles: true,
    });
    const formatter = (withOutliers.tooltip as { formatter: (params: unknown) => string }).formatter;
    const tip = formatter({ seriesType: "boxplot", seriesName: "Distribuição", dataIndex: 0 });
    expect(tip).toContain("Amostras reais: 1.500");
    expect(tip).toContain("Mínimo real: 2,5");
    expect(tip).toContain("Bigode inferior: 10");
    expect(tip).toContain("Média: 31,2");
    expect(tip).toContain("Bigode superior: 50");
    expect(tip).toContain("Máximo real: 98,5");
    expect(tip).toContain("Outliers: 12 (0,8%)");
    expect((withOutliers.series as Array<{ name: string }>).map((s) => s.name)).toEqual([
      "Distribuição",
      "Média",
      "Outliers",
    ]);
    expect(withOutliers.dataZoom).toBeUndefined();

    const withoutOutliers = buildServerBoxPlotChartOption({
      title: "Boxplot | Temperatura (°C)",
      unit: "°C",
      categories: Array.from({ length: 15 }, (_, idx) => `S${idx + 1}/2026`),
      items: Array.from({ length: 15 }, (_, idx) => ({
        label: `S${idx + 1}/2026`,
        bucket: sampleBucket,
      })),
      showOutliers: false,
    });
    expect((withoutOutliers.series as Array<{ name: string }>).map((s) => s.name)).toEqual([
      "Distribuição",
      "Média",
    ]);
    expect(Array.isArray(withoutOutliers.dataZoom)).toBe(true);

    const simpleOption = buildServerBoxPlotChartOption({
      title: "Boxplot simplificado | Temperatura (°C)",
      unit: "°C",
      categories: ["Jan/2026"],
      items: [{ label: "Jan/2026", bucket: sampleBucket }],
      showOutliers: true,
      simplified: true,
    });
    const simpleFormatter = (simpleOption.tooltip as { formatter: (params: unknown) => string }).formatter;
    expect(simpleFormatter({ seriesType: "boxplot", dataIndex: 0 }).split("\n")).toEqual([
      "Grupo: Jan/2026",
      "Q1: 20",
      "Mediana: 30",
      "Q3: 40",
      "Amplitude interquartil: 20",
      "Bigodes: 10 a 50",
      "N: 1.500",
    ]);
    expect((simpleOption.series as Array<{ name: string }>).map((s) => s.name)).toEqual(["Distribuição", "Outliers"]);
  });
});
