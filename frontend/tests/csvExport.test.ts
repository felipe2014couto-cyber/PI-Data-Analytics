import { describe, expect, it } from "vitest";
import { buildTimeSeriesCsv, buildWideTimeSeriesCsv } from "../src/utils/csv";
import { buildTimeSeriesXlsx } from "../src/utils/xlsx";
import type { TimeSeries } from "../src/types";

describe("buildTimeSeriesCsv", () => {
  it("skips render sentinels, boundary seeds, and client-filtered points and formats PT-BR decimal comma", () => {
    const ts: TimeSeries = {
      start_time: "2026-06-01T10:00:00Z",
      end_time: "2026-06-01T12:00:00Z",
      mode: "recorded",
      series: [
        {
          tag_id: 1,
          tag_name: "RB3.TRAC",
          display_name: "Tracao",
          equipment: "RB3",
          section: "S1",
          variable_type: "FORCE",
          unit: "N",
          points: [
            { timestamp: "2026-06-01T09:59:00Z", value: 10, good: true, questionable: false, substituted: false, is_boundary_seed: true },
            { timestamp: "2026-06-01T10:00:00Z", value: 13.825, good: true, questionable: false, substituted: false },
            { timestamp: "2026-06-01T10:30:00Z", value: null, good: false, questionable: false, substituted: false, is_render_sentinel: true },
            { timestamp: "2026-06-01T11:00:00Z", value: 30, good: true, questionable: false, substituted: false, filtered_out: true },
            { timestamp: "2026-06-01T11:30:00Z", value: 40, good: true, questionable: false, substituted: false },
          ],
        },
      ],
      errors: [],
    };

    const csv = buildTimeSeriesCsv(ts).replace(/^\ufeff/, "");
    const lines = csv.trim().split(/\r?\n/);
    expect(lines).toHaveLength(3);
    expect(lines[1]).toContain(";13,825;number;");
    expect(lines[2]).toContain(";40;number;");
  });

  it("builds wide CSV with one column per variable and LOCF timestamp alignment", () => {
    const ts: TimeSeries = {
      start_time: "2026-06-01T10:00:00Z",
      end_time: "2026-06-01T12:00:00Z",
      mode: "recorded",
      series: [
        {
          tag_id: 1,
          tag_name: "RB3.VEL",
          display_name: "Velocidade",
          equipment: "RB3",
          section: "FORNO",
          variable_type: "SPEED",
          unit: "m/min",
          points: [
            { timestamp: "2026-06-01T10:00:00Z", value: 13.5, good: true, questionable: false, substituted: false },
          ],
        },
        {
          tag_id: 2,
          tag_name: "RB3.ESP",
          display_name: "Espessura",
          equipment: "RB3",
          section: "FORNO",
          variable_type: "THICKNESS",
          unit: "mm",
          points: [
            { timestamp: "2026-06-01T10:05:00Z", value: 4.02, good: true, questionable: false, substituted: false },
          ],
        },
      ],
      errors: [],
    };

    const wide = buildWideTimeSeriesCsv(ts, "America/Sao_Paulo").replace(/^\ufeff/, "");
    const lines = wide.trim().split(/\r?\n/);
    expect(lines[0]).toBe("timestamp_utc;timestamp_local;Velocidade (m/min);Espessura (mm)");
    expect(lines).toHaveLength(3);
    expect(lines[1]).toBe("2026-06-01T10:00:00Z;2026-06-01 07:00:00;13,5;");
    expect(lines[2]).toBe("2026-06-01T10:05:00Z;2026-06-01 07:05:00;13,5;4,02");
  });

  it("builds valid multi-sheet OOXML xlsx bytes with Consolidado and per-variable sheets", () => {
    const ts: TimeSeries = {
      start_time: "2026-06-01T10:00:00Z",
      end_time: "2026-06-01T12:00:00Z",
      mode: "recorded",
      series: [
        {
          tag_id: 1,
          tag_name: "RB3.VEL",
          display_name: "Velocidade",
          equipment: "RB3",
          section: "FORNO",
          variable_type: "SPEED",
          unit: "m/min",
          points: [
            { timestamp: "2026-06-01T10:00:00Z", value: 13.5, good: true, questionable: false, substituted: false },
          ],
        },
        {
          tag_id: 2,
          tag_name: "RB3.ESP",
          display_name: "Espessura",
          equipment: "RB3",
          section: "FORNO",
          variable_type: "THICKNESS",
          unit: "mm",
          points: [
            { timestamp: "2026-06-01T10:05:00Z", value: 4.02, good: true, questionable: false, substituted: false },
          ],
        },
      ],
      errors: [],
    };

    const bytes = buildTimeSeriesXlsx(ts, "America/Sao_Paulo");
    expect(bytes[0]).toBe(0x50); // 'P'
    expect(bytes[1]).toBe(0x4b); // 'K'
    const text = new TextDecoder().decode(bytes);
    expect(text).toContain("xl/workbook.xml");
    expect(text).toContain('name="Consolidado"');
    expect(text).toContain('name="Velocidade (m_min)"');
    expect(text).toContain('name="Espessura (mm)"');
    expect(text).toContain("<v>13.5</v>");
    expect(text).toContain("<v>4.02</v>");
  });
});
