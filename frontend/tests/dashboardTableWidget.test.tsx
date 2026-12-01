import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import {
  DashboardTableFields,
  DashboardTableView,
  emptyDashboardTableConfig,
  isValidDashboardTableConfig,
  type DashboardTableConfig,
} from "../src/components/DashboardTableWidget";
import { equipmentsApi, sectionsApi, sipDatabaseTagsApi } from "../src/api";

vi.mock("../src/api", () => ({
  equipmentsApi: { list: vi.fn() },
  sectionsApi: { list: vi.fn() },
  sipDatabaseTagsApi: { list: vi.fn(), columns: vi.fn(), rows: vi.fn() },
}));

const page = (items: unknown[]) => ({ items, page: 1, page_size: 200, total: items.length, pages: 1 });
const eq = { id: 3, name: "RB3", code: "RB3", active: true };
const sec = { id: 7, equipment_id: 3, name: "Forno", code: "FORNO", active: true };
const table = {
  id: 12,
  equipment_id: 3,
  section_id: 7,
  variable_type_id: null,
  name: "Paradas RB3",
  description: null,
  sql_text: "SELECT LOTE, MOTIVO, DTH_INICIO FROM PARADAS",
  value_column: null,
  date_column: "DTH_INICIO",
  default_row_limit: 500,
  columns: ["LOTE", "MOTIVO", "DTH_INICIO"],
  uses_period_binds: false,
  last_validated_at: "2026-12-01T10:00:00Z",
  active: true,
  created_at: "2026-12-01T10:00:00Z",
  updated_at: "2026-12-01T10:00:00Z",
};

function FieldsHarness() {
  const [config, setConfig] = useState<DashboardTableConfig>(emptyDashboardTableConfig);
  return (
    <>
      <DashboardTableFields value={config} onChange={setConfig} />
      <div data-testid="valid-flag">{String(isValidDashboardTableConfig(config))}</div>
      <div data-testid="selected-cols">{config.columns.join(",")}</div>
      <div data-testid="row-limit">{String(config.rowLimit)}</div>
    </>
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(equipmentsApi.list).mockResolvedValue(page([eq]) as never);
  vi.mocked(sectionsApi.list).mockResolvedValue(page([sec]) as never);
  vi.mocked(sipDatabaseTagsApi.list).mockResolvedValue([table]);
  vi.mocked(sipDatabaseTagsApi.columns).mockResolvedValue({ columns: ["LOTE", "MOTIVO", "DTH_INICIO"] });
  vi.mocked(sipDatabaseTagsApi.rows).mockResolvedValue({
    id: 12,
    name: "Paradas RB3",
    columns: ["LOTE", "MOTIVO", "DTH_INICIO"],
    rows: [
      { LOTE: "L20", MOTIVO: "Troca guia", DTH_INICIO: "2026-12-01T08:00:00-03:00" },
      { LOTE: "L10", MOTIVO: "Inspeção", DTH_INICIO: "2026-12-01T09:00:00-03:00" },
    ],
    row_count: 2,
    truncated: false,
    limit: 250,
    duration_ms: 15,
    cached: false,
    fetched_at: "2026-12-01T10:15:00Z",
  });
});

describe("DashboardTableWidget", () => {
  it("configures table, custom row limit, and selected columns with Selecionar todas", async () => {
    render(<FieldsHarness />);

    expect(await screen.findByRole("option", { name: "RB3" })).toBeInTheDocument();
    expect(screen.getByTestId("valid-flag")).toHaveTextContent("false");

    fireEvent.change(screen.getByLabelText("Equipamento"), { target: { value: "3" } });
    fireEvent.change(screen.getByLabelText("Tabela cadastrada"), { target: { value: "12" } });

    expect(screen.getByTestId("valid-flag")).toHaveTextContent("true");
    expect(screen.getByTestId("selected-cols")).toHaveTextContent("LOTE,MOTIVO,DTH_INICIO");

    // Choose custom row limit
    fireEvent.change(screen.getByLabelText("Número de linhas"), { target: { value: "custom" } });
    fireEvent.change(screen.getByLabelText("Número de linhas personalizado"), { target: { value: "250" } });
    expect(screen.getByTestId("row-limit")).toHaveTextContent("250");

    // Uncheck MOTIVO
    fireEvent.click(screen.getByLabelText("MOTIVO"));
    expect(screen.getByTestId("selected-cols")).toHaveTextContent("LOTE,DTH_INICIO");
    expect(screen.getByTestId("valid-flag")).toHaveTextContent("true");

    // Clicking partial Selecionar todas selects all -> clicking again clears all -> invalid
    const selectAll = screen.getByLabelText("Selecionar todas");
    fireEvent.click(selectAll);
    expect(screen.getByTestId("selected-cols")).toHaveTextContent("LOTE,MOTIVO,DTH_INICIO");
    fireEvent.click(selectAll);
    expect(screen.getByTestId("valid-flag")).toHaveTextContent("false");
  });

  it("fetches rows honoring followDashboardPeriod, renders only selected columns, sorts, and refreshes", async () => {
    const baseConfig: DashboardTableConfig = {
      equipmentId: 3,
      sectionFilter: "7",
      tableId: 12,
      tableName: "Paradas RB3",
      rowLimit: 250,
      columns: ["LOTE", "MOTIVO"],
      followDashboardPeriod: true,
    };

    const { rerender } = render(
      <DashboardTableView
        config={baseConfig}
        start="2026-12-01T00:00:00.000Z"
        end="2026-12-01T12:00:00.000Z"
        height={240}
      />,
    );

    await waitFor(() =>
      expect(sipDatabaseTagsApi.rows).toHaveBeenCalledWith(
        12,
        {
          limit: 250,
          start_time: "2026-12-01T00:00:00.000Z",
          end_time: "2026-12-01T12:00:00.000Z",
          refresh: false,
        },
        expect.any(AbortSignal),
      ),
    );

    expect(await screen.findByText("Troca guia")).toBeInTheDocument();
    expect(screen.queryByText("DTH_INICIO")).not.toBeInTheDocument();

    // Sort by LOTE ascending -> L10 first
    fireEvent.click(screen.getByRole("button", { name: /LOTE/i }));
    const cellsAfterSort = screen.getAllByRole("cell");
    expect(cellsAfterSort[0]).toHaveTextContent("L10");

    // Manual refresh sends refresh: true
    fireEvent.click(screen.getByRole("button", { name: "Atualizar" }));
    await waitFor(() =>
      expect(sipDatabaseTagsApi.rows).toHaveBeenLastCalledWith(
        12,
        expect.objectContaining({ limit: 250, refresh: true }),
        expect.any(AbortSignal),
      ),
    );

    // When refreshTick increments, rows are refreshed with refresh: true without blanking existing cells
    rerender(
      <DashboardTableView
        config={baseConfig}
        start="2026-12-01T00:00:00.000Z"
        end="2026-12-01T12:00:00.000Z"
        height={240}
        refreshTick={1}
      />,
    );
    expect(screen.getByText("Troca guia")).toBeInTheDocument();
    await waitFor(() =>
      expect(sipDatabaseTagsApi.rows).toHaveBeenLastCalledWith(
        12,
        expect.objectContaining({ limit: 250, refresh: true }),
        expect.any(AbortSignal),
      ),
    );

    // When followDashboardPeriod is false, start/end are omitted
    rerender(
      <DashboardTableView
        config={{ ...baseConfig, followDashboardPeriod: false }}
        start="2026-12-01T00:00:00.000Z"
        end="2026-12-01T12:00:00.000Z"
        height={240}
        refreshTick={1}
      />,
    );
    await waitFor(() =>
      expect(sipDatabaseTagsApi.rows).toHaveBeenLastCalledWith(
        12,
        {
          limit: 250,
          start_time: undefined,
          end_time: undefined,
          refresh: false,
        },
        expect.any(AbortSignal),
      ),
    );
  });
});
