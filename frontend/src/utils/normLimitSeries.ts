import type { PiTagNormLimitPoint } from "../types";

export interface NormLimitSeries {
  seriesInstanceId: string;
  tagName: string | null;
  mainDisplayName?: string | null;
  lowerTagName?: string | null;
  upperTagName?: string | null;
  yAxisIndex: number;
  lineStyle: "solid" | "dashed" | "dotted";
  width: number;
  lowerColor: string;
  upperColor: string;
  lowerPoints: Array<[number, number | null]>;
  upperPoints: Array<[number, number | null]>;
  lowerStatePoints?: NormLimitStatePoint[];
  upperStatePoints?: NormLimitStatePoint[];
  lowerCoverageGaps?: Array<[NormLimitTimestamp, NormLimitTimestamp]>;
  upperCoverageGaps?: Array<[NormLimitTimestamp, NormLimitTimestamp]>;
}

export type NormLimitTimestamp = string | number | Date;

export interface NormLimitStatePoint {
  timestamp: NormLimitTimestamp;
  value: number | null;
  good?: boolean;
  questionable?: boolean;
}

export type NormLimitCoverageGap = [NormLimitTimestamp, NormLimitTimestamp];

function timestampToUtcMs(value: NormLimitTimestamp): number | null {
  const timestamp = value instanceof Date ? value.getTime() : typeof value === "number" ? value : Date.parse(value);
  return Number.isFinite(timestamp) ? timestamp : null;
}

type LimitEvent = [timestamp: number, value: number | null];

function buildLimitEvents(
  points: readonly NormLimitStatePoint[],
  coverageGaps: readonly NormLimitCoverageGap[],
): LimitEvent[] {
  const gaps = coverageGaps
    .map(([start, end]) => [timestampToUtcMs(start), timestampToUtcMs(end)] as const)
    .filter((gap): gap is readonly [number, number] => gap[0] !== null && gap[1] !== null && gap[0] < gap[1]);

  const events = new Map<number, number | null>();
  for (const point of points) {
    const timestamp = timestampToUtcMs(point.timestamp);
    if (timestamp === null || gaps.some(([start, end]) => timestamp >= start && timestamp < end)) continue;
    const valid = point.good !== false && point.questionable !== true
      && typeof point.value === "number" && Number.isFinite(point.value);
    // For duplicate timestamps, the last event in the response wins.
    events.set(timestamp, valid ? point.value : null);
  }
  // A gap clears the retained state until a new valid event is observed.
  for (const [start] of gaps) events.set(start, null);
  return Array.from(events).sort(([a], [b]) => a - b);
}

/** Uses the same retained state as the plotted limit line. */
export function resolveNormLimitStateAtTimestamp(
  points: readonly NormLimitStatePoint[],
  timestamp: NormLimitTimestamp,
  coverageGaps: readonly NormLimitCoverageGap[] = [],
): number | null {
  const targetMs = timestampToUtcMs(timestamp);
  if (targetMs === null) return null;

  const events = buildLimitEvents(points, coverageGaps);
  for (let index = events.length - 1; index >= 0; index--) {
    const [eventMs, value] = events[index];
    if (eventMs <= targetMs) return value;
  }
  return null;
}

export interface BuildNormLimitInput {
  seriesInstanceId: string;
  tagName: string | null;
  mainDisplayName?: string | null;
  lowerTagName?: string | null;
  upperTagName?: string | null;
  yAxisIndex: number;
  lineStyle: "solid" | "dashed" | "dotted";
  width: number;
  lowerColor: string;
  upperColor: string;
  lowerPoints: PiTagNormLimitPoint[];
  upperPoints: PiTagNormLimitPoint[];
  lowerCoverageGaps?: NormLimitCoverageGap[];
  upperCoverageGaps?: NormLimitCoverageGap[];
  startTimeIso?: string;
  endTimeIso?: string;
}

function toChartPoints(
  points: PiTagNormLimitPoint[],
  coverageGaps: NormLimitCoverageGap[] = [],
  startTimeIso?: string,
  endTimeIso?: string,
): Array<[number, number | null]> {
  const startTs = startTimeIso ? timestampToUtcMs(startTimeIso) : null;
  const endTs = endTimeIso ? timestampToUtcMs(endTimeIso) : null;
  const events = buildLimitEvents(points, coverageGaps);
  const out: LimitEvent[] = [];
  let current: number | null = null;
  let index = 0;
  if (startTs !== null) {
    while (index < events.length && events[index][0] <= startTs) {
      current = events[index++][1];
    }
    if (endTs !== null && startTs < endTs && current !== null) out.push([startTs, current]);
  }

  const appendChange = (timestamp: number, next: number | null) => {
    if (next === current) return;
    if (next === null && current !== null) out.push([timestamp, current]);
    out.push([timestamp, next]);
    current = next;
  };

  for (; index < events.length; index++) {
    const [timestamp, value] = events[index];
    if (endTs !== null && timestamp >= endTs) break;
    appendChange(timestamp, value);
  }
  if (endTs !== null) {
    const event = events[index];
    const atEnd = event?.[0] === endTs ? event[1] : current;
    if (atEnd !== current) appendChange(endTs, atEnd);
    else if (current !== null && out[out.length - 1]?.[0] !== endTs) out.push([endTs, current]);
  }

  return out;
}

export function buildNormLimitSeries(input: BuildNormLimitInput): NormLimitSeries {
  return {
    seriesInstanceId: input.seriesInstanceId,
    tagName: input.tagName,
    mainDisplayName: input.mainDisplayName ?? null,
    lowerTagName: input.lowerTagName ?? null,
    upperTagName: input.upperTagName ?? null,
    yAxisIndex: input.yAxisIndex,
    lineStyle: input.lineStyle,
    width: input.width,
    lowerColor: input.lowerColor,
    upperColor: input.upperColor,
    lowerPoints: toChartPoints(input.lowerPoints, input.lowerCoverageGaps, input.startTimeIso, input.endTimeIso),
    upperPoints: toChartPoints(input.upperPoints, input.upperCoverageGaps, input.startTimeIso, input.endTimeIso),
    lowerStatePoints: input.lowerPoints,
    upperStatePoints: input.upperPoints,
    lowerCoverageGaps: input.lowerCoverageGaps ?? [],
    upperCoverageGaps: input.upperCoverageGaps ?? [],
  };
}

/** Preserve the safe API diagnosis even when an adapter did not construct ApiError. */
export function normLimitErrorMessage(error: unknown): string {
  if (typeof error === "object" && error !== null) {
    const body = error as { error?: { message?: unknown }; message?: unknown; name?: unknown };
    const message = body.error?.message ?? body.message;
    if (typeof message === "string" && message.trim()) {
      if (body.name === "AbortError") return `Consulta do limite cancelada: ${message}`;
      return message.trim();
    }
  }
  if (typeof error === "string" && error.trim()) return error.trim();
  return "Falha de consulta do limite: resposta sem diagnóstico técnico.";
}
