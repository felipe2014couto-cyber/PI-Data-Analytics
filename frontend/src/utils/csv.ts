import type { TimeSeries } from "../types";

const SEPARATOR = ";";

function escapeField(value: unknown): string {
  if (value === null || value === undefined) {
    return "";
  }
  let text: string;
  if (typeof value === "boolean") {
    text = value ? "true" : "false";
  } else if (typeof value === "number" && Number.isFinite(value)) {
    text = String(value).replace(".", ",");
  } else {
    text = String(value);
  }
  const needsQuoting = /["\n\r;]/.test(text);
  if (needsQuoting) {
    text = `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

export function formatLocalTimestamp(isoUtc: string, timezone = "America/Sao_Paulo"): string {
  const dt = new Date(isoUtc);
  if (isNaN(dt.getTime())) {
    return isoUtc;
  }
  try {
    const parts = new Intl.DateTimeFormat("sv-SE", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    }).formatToParts(dt);
    const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "00";
    return `${get("year")}-${get("month")}-${get("day")} ${get("hour")}:${get("minute")}:${get("second")}`;
  } catch {
    return dt.toISOString();
  }
}

export function getSeriesColumnLabels(timeSeries: TimeSeries): string[] {
  const baseLabels = timeSeries.series.map((s) => {
    const base = s.unit ? `${s.display_name} (${s.unit})` : (s.display_name || s.tag_name);
    return s.context_label ? `${base} [${s.context_label}]` : base;
  });
  const counts = new Map<string, number>();
  for (const label of baseLabels) {
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  return baseLabels.map((label, idx) =>
    (counts.get(label) ?? 0) > 1 ? `${label} [${timeSeries.series[idx].tag_name}]` : label,
  );
}

export interface WideTableData {
  headers: string[];
  rows: Array<Array<string | number | boolean | null>>;
}

export function buildWideTimeSeriesTable(
  timeSeries: TimeSeries,
  timezone = "America/Sao_Paulo",
): WideTableData {
  const seriesLabels = getSeriesColumnLabels(timeSeries);
  const headers = ["timestamp_utc", "timestamp_local", ...seriesLabels];

  const sortedPointsPerSeries = timeSeries.series.map((series) =>
    series.points
      .filter((point) => !point.is_render_sentinel && !point.is_boundary_seed && !point.filtered_out)
      .slice()
      .sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime()),
  );

  const tsByMs = new Map<number, string>();
  for (const pts of sortedPointsPerSeries) {
    for (const point of pts) {
      const ms = new Date(point.timestamp).getTime();
      if (!Number.isNaN(ms) && !tsByMs.has(ms)) {
        tsByMs.set(ms, point.timestamp);
      }
    }
  }
  const sortedTimestamps = Array.from(tsByMs.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([ms, iso]) => ({ ms, iso }));

  const pointers = new Array<number>(sortedPointsPerSeries.length).fill(0);
  const lastValues: Array<string | number | boolean | null> = new Array(sortedPointsPerSeries.length).fill(null);
  const rows: Array<Array<string | number | boolean | null>> = [];

  for (const { ms, iso } of sortedTimestamps) {
    for (let i = 0; i < sortedPointsPerSeries.length; i += 1) {
      const pts = sortedPointsPerSeries[i];
      while (pointers[i] < pts.length) {
        const ptMs = new Date(pts[pointers[i]].timestamp).getTime();
        if (ptMs <= ms) {
          lastValues[i] = pts[pointers[i]].value ?? null;
          pointers[i] += 1;
        } else {
          break;
        }
      }
    }
    rows.push([iso, formatLocalTimestamp(iso, timezone), ...lastValues]);
  }

  return { headers, rows };
}

export function buildWideTimeSeriesCsv(
  timeSeries: TimeSeries,
  timezone = "America/Sao_Paulo",
): string {
  const { headers, rows } = buildWideTimeSeriesTable(timeSeries, timezone);
  const lines: string[] = [headers.map(escapeField).join(SEPARATOR)];
  for (const row of rows) {
    lines.push(row.map(escapeField).join(SEPARATOR));
  }
  return "\ufeff" + lines.join("\r\n") + "\r\n";
}

const COLUMNS = [
  "timestamp_utc",
  "timestamp_local",
  "tag_id",
  "tag_name",
  "display_name",
  "equipment",
  "section",
  "variable_type",
  "unit",
  "value",
  "value_type",
  "good",
  "questionable",
  "substituted",
] as const;

const COMPARISON_COLUMNS = [
  "comparison_type",
  "context_id",
  "context_label",
  "series_instance_id",
  "category",
  "elapsed_ms",
] as const;

export function buildTimeSeriesCsv(timeSeries: TimeSeries): string {
  const lines: string[] = [];
  const isComparison = timeSeries.series.some((series) => Boolean(series.comparison_type));
  lines.push([...COLUMNS, ...(isComparison ? COMPARISON_COLUMNS : [])].join(SEPARATOR));
  for (const series of timeSeries.series) {
    for (const point of series.points) {
      if (point.is_render_sentinel || point.is_boundary_seed || point.filtered_out) continue;
      const utc = point.timestamp;
      const local = new Date(utc);
      const row = [
        utc,
        isNaN(local.getTime()) ? utc : local.toString(),
        series.original_tag_id ?? series.tag_id,
        series.tag_name,
        series.display_name,
        series.equipment ?? "",
        series.section ?? "",
        series.variable_type ?? "",
        series.unit ?? "",
        point.value ?? "",
        point.value === null || point.value === undefined ? "null" : typeof point.value,
        point.good ? "true" : "false",
        point.questionable ? "true" : "false",
        point.substituted ? "true" : "false",
        ...(isComparison
          ? [
              series.comparison_type ?? "",
              series.context_id ?? "",
              series.context_label ?? "",
              series.series_instance_id ?? "",
              series.category ?? "",
              point.elapsed_ms ?? "",
            ]
          : []),
      ];
      lines.push(row.map(escapeField).join(SEPARATOR));
    }
  }
  // CRLF helps Excel detect line breaks.
  return "\ufeff" + lines.join("\r\n") + "\r\n";
}

export function buildCsvFilename(timeSeries: TimeSeries, fallback: string): string {
  const equipment = timeSeries.series[0]?.equipment ?? fallback;
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp =
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}` +
    `_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const safe = (equipment || fallback).replace(/[^A-Za-z0-9._-]+/g, "_");
  return `pi-analytics-data_${safe}_${stamp}.csv`;
}

export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

export function downloadTimeSeriesCsv(timeSeries: TimeSeries): void {
  const csv = buildTimeSeriesCsv(timeSeries);
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
  downloadBlob(blob, buildCsvFilename(timeSeries, "consulta"));
}

export function downloadWideTimeSeriesCsv(
  timeSeries: TimeSeries,
  prefix = "consulta",
  timezone = "America/Sao_Paulo",
): void {
  const csv = buildWideTimeSeriesCsv(timeSeries, timezone);
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
  downloadBlob(blob, buildCsvFilename(timeSeries, prefix));
}
