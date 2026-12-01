import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { Rb3Dashboard } from "../src/pages/Rb3Dashboard";
import { cepApi, equipmentsApi, sectionsApi, sipDatabaseTagsApi } from "../src/api";

vi.mock("../src/api", () => ({
  cepApi: {
    getPanelSnapshot: vi.fn(),
    getPanelSnapshotSegments: vi.fn(),
    startAnalysis: vi.fn(),
    getStatus: vi.fn(),
    cancelAnalysis: vi.fn(),
    getVariablePlot: vi.fn(),
  },
  equipmentsApi: { list: vi.fn() },
  sectionsApi: { list: vi.fn() },
  sipDatabaseTagsApi: { list: vi.fn(), columns: vi.fn(), rows: vi.fn() },
  piTagsApi: { list: vi.fn() },
  timeSeriesApi: { query: vi.fn() },
}));

const DASHBOARD_ID = "rb3-test-refresh";

const tablePlacement = [
  {
    id: "indicator-table-1",
    size: 6,
    height: 220,
    indicatorId: "table-data",
    title: "Paradas",
    tableConfig: {
      equipmentId: 3,
      sectionFilter: "all",
      tableId: 99,
      tableName: "Paradas",
      rowLimit: 100,
      columns: ["LOTE"],
      followDashboardPeriod: true,
    },
  },
];

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  localStorage.setItem(`pi-rb3-grid:${DASHBOARD_ID}`, JSON.stringify(tablePlacement));
  Object.defineProperty(document, "hidden", { configurable: true, value: false });

  vi.mocked(equipmentsApi.list).mockResolvedValue({ items: [{ id: 3, code: "RB3", name: "RB3", active: true }], page: 1, page_size: 200, total: 1, pages: 1 } as never);
  vi.mocked(sectionsApi.list).mockResolvedValue({ items: [], page: 1, page_size: 200, total: 0, pages: 1 } as never);
  vi.mocked(cepApi.getPanelSnapshot).mockResolvedValue(null as never);
  vi.mocked(sipDatabaseTagsApi.rows).mockResolvedValue({
    id: 99,
    name: "Paradas",
    columns: ["LOTE"],
    rows: [{ LOTE: "L1" }],
    row_count: 1,
    truncated: false,
    limit: 100,
    duration_ms: 8,
    cached: false,
    fetched_at: "2026-12-01T10:00:00Z",
  });
});

afterEach(() => {
  vi.useRealTimers();
});

async function flushPromises() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe("Dashboard auto-refresh", () => {
  it("persists chosen auto-refresh interval per dashboard and restores it on remount", async () => {
    const { unmount } = render(
      <Rb3Dashboard dashboardId={DASHBOARD_ID} editable equipmentId={3} name="Painel RB3" />,
    );
    await flushPromises();

    const select = screen.getByLabelText("Atualização automática") as HTMLSelectElement;
    expect(select.value).toBe("0");

    fireEvent.change(select, { target: { value: "300" } });
    expect(localStorage.getItem(`pi-rb3-refresh:${DASHBOARD_ID}`)).toBe("300");

    unmount();
    render(<Rb3Dashboard dashboardId={DASHBOARD_ID} editable equipmentId={3} name="Painel RB3" />);
    await flushPromises();
    expect((screen.getByLabelText("Atualização automática") as HTMLSelectElement).value).toBe("300");
  });

  it("refreshes cards at the chosen interval, pauses when hidden or editing grid, and supports manual Atualizar", async () => {
    vi.useFakeTimers();
    localStorage.setItem(`pi-rb3-refresh:${DASHBOARD_ID}`, "60");

    render(<Rb3Dashboard dashboardId={DASHBOARD_ID} editable equipmentId={3} name="Painel RB3" />);
    await flushPromises();

    expect(sipDatabaseTagsApi.rows).toHaveBeenCalledTimes(1);
    expect(sipDatabaseTagsApi.rows).toHaveBeenLastCalledWith(
      99,
      expect.objectContaining({ refresh: false }),
      expect.any(AbortSignal),
    );

    // Advance 60s -> triggers refresh tick (refresh: true)
    await act(async () => {
      vi.advanceTimersByTime(60_000);
    });
    await flushPromises();
    expect(sipDatabaseTagsApi.rows).toHaveBeenCalledTimes(2);
    expect(sipDatabaseTagsApi.rows).toHaveBeenLastCalledWith(
      99,
      expect.objectContaining({ refresh: true }),
      expect.any(AbortSignal),
    );

    // Pause while hidden
    Object.defineProperty(document, "hidden", { configurable: true, value: true });
    await act(async () => {
      vi.advanceTimersByTime(60_000);
    });
    await flushPromises();
    expect(sipDatabaseTagsApi.rows).toHaveBeenCalledTimes(2);

    // Pause while editing grid
    Object.defineProperty(document, "hidden", { configurable: true, value: false });
    fireEvent.click(screen.getByRole("button", { name: "Editar grade" }));
    await act(async () => {
      vi.advanceTimersByTime(60_000);
    });
    await flushPromises();
    expect(sipDatabaseTagsApi.rows).toHaveBeenCalledTimes(2);

    // Manual Atualizar button triggers immediate refresh
    fireEvent.click(screen.getByTitle("Atualizar dados dos cartões agora"));
    await flushPromises();
    expect(sipDatabaseTagsApi.rows).toHaveBeenCalledTimes(3);
  });

  it("runs manual Calcular only once and does not recalculate again on rerender", async () => {
    vi.mocked(cepApi.startAnalysis).mockResolvedValue({ query_id: "q-manual-1" } as never);
    vi.mocked(cepApi.getStatus).mockResolvedValue({
      query_id: "q-manual-1",
      query_status: "completed",
      progress_percent: 100,
      summary: {
        period_start: "2026-11-30T11:32:00Z",
        period_end: "2026-12-01T11:32:00Z",
      },
      variables: [],
      dashboard_metrics: null,
    } as never);

    const { rerender } = render(
      <Rb3Dashboard dashboardId={DASHBOARD_ID} editable name="Painel RB3" />,
    );
    await flushPromises();
    expect(cepApi.startAnalysis).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Calcular" }));
    await flushPromises();
    expect(cepApi.startAnalysis).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/Calculado em:/i)).toBeInTheDocument();

    // Settling equipmentId prop or re-rendering for the same period must NOT recalculate again
    rerender(<Rb3Dashboard dashboardId={DASHBOARD_ID} editable equipmentId={3} name="Painel RB3" />);
    await flushPromises();
    expect(cepApi.startAnalysis).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/Calculado em:/i)).toBeInTheDocument();
  });
});
