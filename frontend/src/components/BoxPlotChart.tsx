import { useMemo } from "react";
import type { EChartsOption } from "echarts";

import { EChartsWrapper } from "./EChartsWrapper";
import type { BoxPlotBucket } from "../types";
import type { BoxPlotResult, BoxPlotUnitGroup } from "../utils/statistics";
import { buildBoxPlot, numericValuesFromSeries } from "../utils/statistics";
import { formatNumericValue } from "../utils/values";

export interface ServerBoxPlotItem {
  label: string;
  subtitle?: string;
  bucket: BoxPlotBucket;
}

export interface BuildServerBoxPlotParams {
  title: string;
  unit: string;
  categories: string[];
  items: ServerBoxPlotItem[];
  showOutliers: boolean;
  usedApproximatePercentiles?: boolean;
  simplified?: boolean;
}

type BoxPlotChartProps = (
  | { group: BoxPlotUnitGroup }
  | {
      group?: undefined;
      title: string;
      unit: string;
      items: ServerBoxPlotItem[];
      showOutliers: boolean;
      usedApproximatePercentiles?: boolean;
    }
) & { simplified?: boolean };

const INTEGER_FORMATTER = new Intl.NumberFormat("pt-BR");

function formatSimplifiedTooltip(
  label: string,
  stats: Omit<BoxPlotResult, "outliers">,
  iqr = stats.q3 - stats.q1,
): string {
  return [
    `Grupo: ${label}`,
    `Q1: ${formatNumericValue(stats.q1)}`,
    `Mediana: ${formatNumericValue(stats.median)}`,
    `Q3: ${formatNumericValue(stats.q3)}`,
    `Amplitude interquartil: ${formatNumericValue(iqr)}`,
    `Bigodes: ${formatNumericValue(stats.lowerWhisker)} a ${formatNumericValue(stats.upperWhisker)}`,
    `N: ${INTEGER_FORMATTER.format(stats.count)}`,
  ].join("\n");
}

export function buildBoxPlotChartOption(group: BoxPlotUnitGroup, simplified = false): EChartsOption {
  const entries = group.series
    .map((series) => ({ series, statistics: buildBoxPlot(numericValuesFromSeries(series)) }))
    .filter((entry) => entry.statistics !== null);
  const outliers = entries.flatMap((entry, index) =>
    entry.statistics?.outliers.map((value) => [index, value]) ?? [],
  );

  return {
    title: { text: `${simplified ? "Boxplot simplificado" : "Boxplot"} | ${group.unit}`, left: "center" },
    tooltip: {
      trigger: "item",
      renderMode: simplified ? "richText" : "auto",
      formatter: (params: unknown) => {
        const entry = params as { seriesType?: string; dataIndex?: number; value?: unknown[] };
        if (entry.seriesType === "scatter") {
          const value = Array.isArray(entry.value) ? entry.value[1] : null;
          return `Outlier: ${formatNumericValue(value as number)}`;
        }
        const item = entry.dataIndex === undefined ? null : entries[entry.dataIndex];
        const stats = item?.statistics;
        if (!item || !stats) return "";
        if (simplified) return formatSimplifiedTooltip(item.series.displayName, stats);
        return [
          `<strong>${item.series.displayName}</strong> (${item.series.tagName})`,
          `Unidade: ${group.unit}`,
          `Quantidade: ${stats.count}`,
          `Mínimo: ${formatNumericValue(stats.lowerWhisker)}`,
          `Q1: ${formatNumericValue(stats.q1)}`,
          `Mediana: ${formatNumericValue(stats.median)}`,
          `Q3: ${formatNumericValue(stats.q3)}`,
          `Máximo: ${formatNumericValue(stats.upperWhisker)}`,
          `Outliers: ${stats.outliers.length}`,
        ].join("<br/>");
      },
    },
    grid: { left: 72, right: 24, top: 60, bottom: 80 },
    xAxis: {
      type: "category",
      data: entries.map((entry) => entry.series.tagName),
      axisLabel: { interval: 0, rotate: entries.length > 4 ? 25 : 0 },
    },
    yAxis: { type: "value", name: group.unit, scale: true },
    toolbox: {
      right: 16,
      feature: {
        restore: { title: "Restaurar" },
        saveAsImage: { name: `boxplot-${group.unit}`, title: "Salvar imagem" },
      },
    },
    animation: false,
    series: [
      {
        name: "Distribuição",
        type: "boxplot",
        data: entries.map((entry) => {
          const stats = entry.statistics;
          return stats
            ? [stats.lowerWhisker, stats.q1, stats.median, stats.q3, stats.upperWhisker]
            : [];
        }),
      },
      {
        name: "Outliers",
        type: "scatter",
        data: outliers,
        symbolSize: 8,
      },
    ],
  };
}

export function buildServerBoxPlotChartOption(params: BuildServerBoxPlotParams): EChartsOption {
  const { title, unit, categories, items, showOutliers, usedApproximatePercentiles, simplified = false } = params;
  const hasZoom = categories.length > 14;

  const outlierPoints: Array<[number, number]> = showOutliers
    ? items.flatMap((item, index) =>
        item.bucket.outliers.map((value): [number, number] => [index, value]),
      )
    : [];

  const series: EChartsOption["series"] = [
    {
      name: "Distribuição",
      type: "boxplot",
      data: items.map(({ bucket }) => [
        bucket.lower_whisker,
        bucket.q1,
        bucket.median,
        bucket.q3,
        bucket.upper_whisker,
      ]),
    },
  ];

  if (!simplified) {
    const meanPoints = items.flatMap(({ bucket: { mean } }, index): Array<[number, number]> =>
      typeof mean === "number" && Number.isFinite(mean) ? [[index, mean]] : [],
    );
    series.push({
      name: "Média",
      type: "scatter",
      symbol: "diamond",
      symbolSize: 8,
      itemStyle: { color: "#d32f2f" },
      data: meanPoints,
    });
  }

  if (showOutliers) {
    series.push({
      name: "Outliers",
      type: "scatter",
      symbolSize: 6,
      itemStyle: { color: "#f57c00", opacity: 0.75 },
      data: outlierPoints,
    });
  }

  return {
    title: { text: title, left: "center" },
    legend: simplified ? { show: false } : {
      top: 28,
      left: "center",
      data: showOutliers ? ["Distribuição", "Média", "Outliers"] : ["Distribuição", "Média"],
    },
    tooltip: {
      trigger: "item",
      renderMode: simplified ? "richText" : "auto",
      formatter: (raw: unknown) => {
        const entry = raw as {
          seriesName?: string;
          seriesType?: string;
          dataIndex?: number;
          value?: unknown[];
        };
        if (entry.seriesType === "scatter" && entry.seriesName === "Outliers") {
          const idx = Array.isArray(entry.value) ? Number(entry.value[0]) : -1;
          const val = Array.isArray(entry.value) ? entry.value[1] : null;
          const label = idx >= 0 && items[idx] ? items[idx].label : "";
          const outlier = `Outlier: ${formatNumericValue(val as number)}`;
          if (!label) return outlier;
          return simplified ? `${label}\n${outlier}` : `<strong>${label}</strong><br/>${outlier}`;
        }
        const index =
          entry.seriesName === "Média" && Array.isArray(entry.value)
            ? Number(entry.value[0])
            : entry.dataIndex;
        const item = index === undefined || Number.isNaN(index) ? null : items[index];
        if (!item) return "";
        const { bucket } = item;
        if (simplified) {
          return formatSimplifiedTooltip(
            item.label,
            { ...bucket, lowerWhisker: bucket.lower_whisker, upperWhisker: bucket.upper_whisker },
            bucket.iqr,
          );
        }
        const header = item.subtitle
          ? `<strong>${item.label}</strong> (${item.subtitle})`
          : `<strong>${item.label}</strong>`;
        const lines = [
          header,
          `Unidade: ${unit}`,
          `Amostras reais: ${INTEGER_FORMATTER.format(bucket.count)}`,
          `Mínimo real: ${formatNumericValue(bucket.min)}`,
          `Bigode inferior: ${formatNumericValue(bucket.lower_whisker)}`,
          `Q1: ${formatNumericValue(bucket.q1)}`,
          `Mediana: ${formatNumericValue(bucket.median)}`,
          `Média: ${formatNumericValue(bucket.mean)}`,
        ];
        if (bucket.stddev !== null && bucket.stddev !== undefined) {
          lines.push(`Desvio padrão: ${formatNumericValue(bucket.stddev)}`);
        }
        lines.push(
          `Q3: ${formatNumericValue(bucket.q3)}`,
          `Bigode superior: ${formatNumericValue(bucket.upper_whisker)}`,
          `Máximo real: ${formatNumericValue(bucket.max)}`,
          `IQR: ${formatNumericValue(bucket.iqr)}`,
          `Outliers: ${INTEGER_FORMATTER.format(bucket.outlier_count)} (${formatNumericValue(bucket.outlier_percentage)}%)`,
        );
        if (bucket.outliers_truncated) {
          lines.push(
            usedApproximatePercentiles
              ? "<span style=\"font-size:11px;color:#666\">* Outliers amostrados/estimados via CAGG diária</span>"
              : "<span style=\"font-size:11px;color:#666\">* Outliers amostrados preservando extremos</span>",
          );
        }
        return lines.join("<br/>");
      },
    },
    grid: { left: 72, right: 24, top: simplified ? 54 : 72, bottom: hasZoom ? 100 : 80 },
    xAxis: {
      type: "category",
      data: categories,
      axisLabel: {
        interval: categories.length > 24 ? "auto" : 0,
        rotate: categories.length > 4 ? 25 : 0,
      },
    },
    yAxis: { type: "value", name: unit, scale: true },
    ...(hasZoom
      ? {
          dataZoom: [
            { type: "inside" },
            { type: "slider", bottom: 8, height: 20 },
          ],
        }
      : {}),
    toolbox: {
      right: 16,
      feature: {
        restore: { title: "Restaurar" },
        saveAsImage: { name: `boxplot-${unit}`, title: "Salvar imagem" },
      },
    },
    animation: false,
    series,
  };
}

export function BoxPlotChart(props: BoxPlotChartProps) {
  const option = useMemo(() => {
    if ("group" in props && props.group) {
      return buildBoxPlotChartOption(props.group, props.simplified);
    }
    const { title, unit, items, showOutliers, usedApproximatePercentiles, simplified } = props;
    return buildServerBoxPlotChartOption({
      title,
      unit,
      categories: items.map((item) => item.label),
      items,
      showOutliers,
      usedApproximatePercentiles,
      simplified,
    });
  }, [props]);

  return <EChartsWrapper option={option} height={420} />;
}
