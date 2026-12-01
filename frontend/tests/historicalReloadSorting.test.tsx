import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";

import { HistoricalReloadPage } from "../src/pages/HistoricalReloadPage";
import { equipmentsApi, historicalReloadApi, piTagsApi, sectionsApi } from "../src/api";

vi.mock("../src/api", () => ({
  equipmentsApi: {
    list: vi.fn(),
  },
  piTagsApi: {
    list: vi.fn(),
  },
  sectionsApi: {
    list: vi.fn(),
  },
  historicalReloadApi: {
    list: vi.fn(),
    summary: vi.fn(),
    create: vi.fn(),
    cancelBatch: vi.fn(),
    deleteJob: vi.fn(),
    clearTerminal: vi.fn(),
  },
}));

describe("HistoricalReloadPage Sorting", () => {
  beforeEach(() => {
    vi.clearAllMocks();

    vi.mocked(equipmentsApi.list).mockResolvedValue({
      items: [
        { id: 1, name: "Equipamento Alpha", code: "EQ_A", description: null, active: true, created_at: "", updated_at: "" },
        { id: 2, name: "Equipamento Zulu", code: "EQ_Z", description: null, active: true, created_at: "", updated_at: "" },
      ],
      page: 1,
      page_size: 200,
      total: 2,
      pages: 1,
    });

    vi.mocked(sectionsApi.list).mockResolvedValue({
      items: [
        {
          id: 1,
          equipment_id: 2,
          name: "Zona Sul",
          code: "ZS",
          description: null,
          active: true,
          process_type: null,
          group_code: null,
          classification_tag_ids: [],
          width_tag_id: null,
          um_tag_id: null,
          thickness_tag_id: null,
          steel_type_tag_id: null,
          created_at: "",
          updated_at: "",
        },
      ],
      page: 1,
      page_size: 200,
      total: 1,
      pages: 1,
    });

    vi.mocked(piTagsApi.list).mockResolvedValue({
      items: [
        {
          id: 10,
          equipment_id: 2,
          section_id: 1,
          variable_type_id: 1,
          pi_server: "PIMS",
          pi_tag_name: "TAG_BETA",
          pi_web_id: "W10",
          display_name: "Beta Sensor",
          description: null,
          engineering_unit: "C",
          data_type: "NUMERIC",
          active: true,
          validation_status: "VALID",
          validation_message: null,
          validated_at: null,
          created_at: "",
          updated_at: "",
        },
        {
          id: 20,
          equipment_id: 1,
          section_id: 1,
          variable_type_id: 1,
          pi_server: "PIMS",
          pi_tag_name: "TAG_ALPHA",
          pi_web_id: "W20",
          display_name: "Alpha Sensor",
          description: null,
          engineering_unit: "bar",
          data_type: "NUMERIC",
          active: true,
          validation_status: "VALID",
          validation_message: null,
          validated_at: null,
          created_at: "",
          updated_at: "",
        },
      ],
      page: 1,
      page_size: 200,
      total: 2,
      pages: 1,
    });

    vi.mocked(historicalReloadApi.summary).mockResolvedValue({
      total_active_tags: 2,
      tags_with_data: 2,
      tags_without_data: 0,
      partial_tags: 0,
      modes: [],
    });

    vi.mocked(historicalReloadApi.list).mockResolvedValue([
      {
        id: 101,
        tag_id: 10, // Beta Sensor, Equipamento Zulu
        status: "RUNNING",
        stage: "FETCHING",
        next_start: null,
        attempts: 1,
        lease_owner: null,
        lease_expires_at: null,
        next_attempt_at: null,
        progress_percent: 25,
        target_start: "2026-09-01T00:00:00Z",
        target_end: "2026-09-02T00:00:00Z",
        mode: "recorded",
        created_at: "2026-09-01T00:00:00Z",
        updated_at: "2026-09-01T00:00:00Z",
        heartbeat_at: "2026-09-01T00:01:00Z",
        error_message: null,
      },
      {
        id: 102,
        tag_id: 20, // Alpha Sensor, Equipamento Alpha
        status: "COMPLETED",
        stage: "DONE",
        next_start: null,
        attempts: 1,
        lease_owner: null,
        lease_expires_at: null,
        next_attempt_at: null,
        progress_percent: 100,
        target_start: "2026-09-10T00:00:00Z",
        target_end: "2026-09-11T00:00:00Z",
        mode: "recorded",
        created_at: "2026-09-10T00:00:00Z",
        updated_at: "2026-09-10T00:00:00Z",
        heartbeat_at: null,
        error_message: null,
      },
    ]);
  });

  it("renders sorting dropdown and clickable column headers", async () => {
    render(
      <MemoryRouter>
        <HistoricalReloadPage />
      </MemoryRouter>
    );

    const table = await screen.findByRole("table");
    await waitFor(() => {
      expect(screen.getByLabelText("Ordenar recargas")).toBeInTheDocument();
    });

    // Check table headers within table
    expect(within(table).getByRole("button", { name: /Recarga/i })).toBeInTheDocument();
    expect(within(table).getByRole("button", { name: /Equipamento/i })).toBeInTheDocument();
    expect(within(table).getByRole("button", { name: /Tag/i })).toBeInTheDocument();
    expect(within(table).getByRole("button", { name: /Progresso/i })).toBeInTheDocument();
    expect(within(table).getByRole("button", { name: /Modo/i })).toBeInTheDocument();
    expect(within(table).getByRole("button", { name: /Período/i })).toBeInTheDocument();
    expect(within(table).getByRole("button", { name: /Status/i })).toBeInTheDocument();
  });

  it("sorts by Equipamento A-Z and Z-A", async () => {
    render(
      <MemoryRouter>
        <HistoricalReloadPage />
      </MemoryRouter>
    );

    const table = await screen.findByRole("table");
    await waitFor(() => {
      expect(within(table).getByText("Equipamento Alpha")).toBeInTheDocument();
      expect(within(table).getByText("Equipamento Zulu")).toBeInTheDocument();
    });

    const sortSelect = screen.getByLabelText("Ordenar recargas") as HTMLSelectElement;

    // Change to Equipamento A - Z
    fireEvent.change(sortSelect, { target: { value: "equipment_asc" } });

    // Table rows
    let rows = within(table).getAllByRole("row");
    // Row 0 is thead, Row 1 is first item, Row 2 is second item
    expect(rows[1]).toHaveTextContent("Equipamento Alpha");
    expect(rows[2]).toHaveTextContent("Equipamento Zulu");

    // Click on Equipamento header to toggle to Z - A
    const eqHeader = within(table).getByRole("button", { name: /Equipamento/i });
    fireEvent.click(eqHeader);

    rows = within(table).getAllByRole("row");
    expect(rows[1]).toHaveTextContent("Equipamento Zulu");
    expect(rows[2]).toHaveTextContent("Equipamento Alpha");
  });

  it("sorts by Tag alphabetically", async () => {
    render(
      <MemoryRouter>
        <HistoricalReloadPage />
      </MemoryRouter>
    );

    const table = await screen.findByRole("table");
    await waitFor(() => {
      expect(within(table).getByText(/Alpha Sensor/i)).toBeInTheDocument();
      expect(within(table).getByText(/Beta Sensor/i)).toBeInTheDocument();
    });

    const tagHeader = within(table).getByRole("button", { name: /^Tag/i });
    // First click -> asc
    fireEvent.click(tagHeader);

    let rows = within(table).getAllByRole("row");
    expect(rows[1]).toHaveTextContent("Alpha Sensor");
    expect(rows[2]).toHaveTextContent("Beta Sensor");

    // Second click -> desc
    fireEvent.click(tagHeader);
    rows = within(table).getAllByRole("row");
    expect(rows[1]).toHaveTextContent("Beta Sensor");
    expect(rows[2]).toHaveTextContent("Alpha Sensor");
  });

  it("sorts by Progresso and Status", async () => {
    render(
      <MemoryRouter>
        <HistoricalReloadPage />
      </MemoryRouter>
    );

    const table = await screen.findByRole("table");
    await waitFor(() => {
      expect(within(table).getByText("100.0%")).toBeInTheDocument();
      expect(within(table).getByText("25.0%")).toBeInTheDocument();
    });

    // Sort by Progress (desc: highest first)
    const progressHeader = screen.getByRole("button", { name: /Progresso/i });
    fireEvent.click(progressHeader);

    let rows = within(table).getAllByRole("row");
    expect(rows[1]).toHaveTextContent("100.0%");
    expect(rows[2]).toHaveTextContent("25.0%");

    // Toggle Progress (asc: lowest first)
    fireEvent.click(progressHeader);
    rows = within(table).getAllByRole("row");
    expect(rows[1]).toHaveTextContent("25.0%");
    expect(rows[2]).toHaveTextContent("100.0%");

    // Sort by Status (asc: active first)
    const statusHeader = screen.getByRole("button", { name: /Status/i });
    fireEvent.click(statusHeader);
    rows = within(table).getAllByRole("row");
    // #101 is RUNNING (isActivelyProcessing), #102 is COMPLETED
    expect(rows[1]).toHaveTextContent("#101");
    expect(rows[2]).toHaveTextContent("#102");
  });

  it("sorts by Período and Recarga ID", async () => {
    render(
      <MemoryRouter>
        <HistoricalReloadPage />
      </MemoryRouter>
    );

    const table = await screen.findByRole("table");
    await waitFor(() => {
      expect(within(table).getByText(/#101/)).toBeInTheDocument();
      expect(within(table).getByText(/#102/)).toBeInTheDocument();
    });

    // Default sort: ID desc (#102 then #101)
    let rows = within(table).getAllByRole("row");
    expect(rows[1]).toHaveTextContent("#102");
    expect(rows[2]).toHaveTextContent("#101");

    // Click Recarga header -> toggle to ID asc (#101 then #102)
    const idHeader = within(table).getByRole("button", { name: /Recarga/i });
    fireEvent.click(idHeader);
    rows = within(table).getAllByRole("row");
    expect(rows[1]).toHaveTextContent("#101");
    expect(rows[2]).toHaveTextContent("#102");

    // Sort by Período (first click -> desc: newest date first -> #102 then #101)
    const periodHeader = within(table).getByRole("button", { name: /Período/i });
    fireEvent.click(periodHeader);
    rows = within(table).getAllByRole("row");
    expect(rows[1]).toHaveTextContent("#102");
    expect(rows[2]).toHaveTextContent("#101");

    // Toggle Período -> asc: oldest date first -> #101 then #102
    fireEvent.click(periodHeader);
    rows = within(table).getAllByRole("row");
    expect(rows[1]).toHaveTextContent("#101");
    expect(rows[2]).toHaveTextContent("#102");
  });

  it("removes an individual failed thickness reload record", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    vi.mocked(historicalReloadApi.deleteJob).mockResolvedValue(undefined);
    vi.mocked(historicalReloadApi.list).mockResolvedValue([{
      id: 19287,
      tag_id: 10,
      status: "FAILED",
      stage: "FAILED",
      next_start: null,
      attempts: 1,
      lease_owner: null,
      lease_expires_at: null,
      next_attempt_at: null,
      progress_percent: 0,
      target_start: "2026-01-01T00:00:00Z",
      target_end: "2026-09-30T17:07:00Z",
      mode: "recorded",
      created_at: "2026-09-30T20:08:06Z",
      updated_at: "2026-09-30T20:08:06Z",
      heartbeat_at: null,
      error_message: "Tag sem pi_web_id.",
    }]);
    vi.mocked(piTagsApi.list).mockResolvedValue({
      items: [{
        id: 10, equipment_id: 2, section_id: 1, variable_type_id: 1,
        pi_server: "PIMS", pi_tag_name: "LFI_RB3_FORNO_ESP", pi_web_id: null,
        display_name: "Espessura", description: null, engineering_unit: "mm",
        data_type: "NUMERIC", active: true, validation_status: "INVALID",
        validation_message: "Tag sem pi_web_id.", validated_at: null,
        created_at: "", updated_at: "",
      }],
      page: 1, page_size: 200, total: 1, pages: 1,
    });

    render(<MemoryRouter><HistoricalReloadPage /></MemoryRouter>);

    expect(await screen.findByText("Espessura (LFI_RB3_FORNO_ESP)")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Remover job #19287" }));

    await waitFor(() => {
      expect(historicalReloadApi.deleteJob).toHaveBeenCalledWith(19287);
      expect(screen.queryByText("#19287")).not.toBeInTheDocument();
    });
    expect(screen.getByText(/Amostras históricas e cobertura foram preservadas/)).toBeInTheDocument();
  });

  it("submits reload by equipment", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    vi.mocked(historicalReloadApi.create).mockResolvedValue([]);

    render(
      <MemoryRouter>
        <HistoricalReloadPage />
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(screen.getByText("Por Equipamento (Todas as Tags)")).toBeInTheDocument();
    });

    // Select scope: equipment
    fireEvent.click(screen.getByText("Por Equipamento (Todas as Tags)"));

    // Select equipment
    const equipmentSelect = screen.getByLabelText(/Equipamento/i);
    fireEvent.change(equipmentSelect, { target: { value: "2" } });

    // Set dates
    const startInput = screen.getByLabelText(/Início \(UTC\)/i);
    const endInput = screen.getByLabelText(/Fim \(UTC\)/i);
    fireEvent.change(startInput, { target: { value: "2026-09-01T00:00" } });
    fireEvent.change(endInput, { target: { value: "2026-09-02T00:00" } });

    // Submit
    const submitBtn = screen.getByRole("button", { name: /Recarregar período/i });
    fireEvent.click(submitBtn);

    await waitFor(() => {
      expect(historicalReloadApi.create).toHaveBeenCalledWith(
        expect.objectContaining({
          equipment_id: 2,
          mode: "recorded",
          all_active: false,
        })
      );
    });
  });

  it("submits reload by section", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    vi.mocked(historicalReloadApi.create).mockResolvedValue([]);

    render(
      <MemoryRouter>
        <HistoricalReloadPage />
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(screen.getByText("Por Zona / Seção")).toBeInTheDocument();
    });

    // Select scope: section
    fireEvent.click(screen.getByText("Por Zona / Seção"));

    // Select equipment
    const equipmentSelect = screen.getByLabelText(/Equipamento/i);
    fireEvent.change(equipmentSelect, { target: { value: "2" } });

    // Select section
    const sectionSelect = screen.getByLabelText(/Zona \/ Seção/i);
    fireEvent.change(sectionSelect, { target: { value: "1" } });

    // Set dates
    const startInput = screen.getByLabelText(/Início \(UTC\)/i);
    const endInput = screen.getByLabelText(/Fim \(UTC\)/i);
    fireEvent.change(startInput, { target: { value: "2026-09-01T00:00" } });
    fireEvent.change(endInput, { target: { value: "2026-09-02T00:00" } });

    // Submit
    const submitBtn = screen.getByRole("button", { name: /Recarregar período/i });
    fireEvent.click(submitBtn);

    await waitFor(() => {
      expect(historicalReloadApi.create).toHaveBeenCalledWith(
        expect.objectContaining({
          section_id: 1,
          mode: "recorded",
          all_active: false,
          start_time: "2026-09-01T00:00:00.000Z",
          end_time: "2026-09-02T00:00:00.000Z",
        })
      );
    });
  });

  it("displays FAILED job error messages and removes all terminal jobs in a grouped row", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    vi.mocked(historicalReloadApi.deleteJob).mockResolvedValue(undefined);
    vi.mocked(historicalReloadApi.list).mockResolvedValue([
      {
        id: 2001,
        tag_id: 10,
        mode: "recorded",
        target_start: "2026-09-01T00:00:00Z",
        target_end: "2026-09-01T06:00:00Z",
        next_start: "2026-09-01T00:00:00Z",
        status: "FAILED",
        stage: "FAILED",
        progress_percent: 0,
        attempts: 1,
        error_message: "PI_NOT_FOUND: Point not found on PIMS",
        lease_owner: null,
        lease_expires_at: null,
        heartbeat_at: null,
        next_attempt_at: null,
        created_at: "2026-09-02T00:00:00Z",
        updated_at: "2026-09-02T00:00:00Z",
      },
      {
        id: 2002,
        tag_id: 10,
        mode: "recorded",
        target_start: "2026-09-01T06:00:00Z",
        target_end: "2026-09-01T12:00:00Z",
        next_start: "2026-09-01T06:00:00Z",
        status: "FAILED",
        stage: "FAILED",
        progress_percent: 0,
        attempts: 1,
        error_message: "PI_NOT_FOUND: Point not found on PIMS",
        lease_owner: null,
        lease_expires_at: null,
        heartbeat_at: null,
        next_attempt_at: null,
        created_at: "2026-09-02T00:00:01Z",
        updated_at: "2026-09-02T00:00:01Z",
      },
    ]);

    render(<MemoryRouter><HistoricalReloadPage /></MemoryRouter>);

    expect(await screen.findByText(/PI_NOT_FOUND: Point not found on PIMS/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Remover job #2001" }));

    await waitFor(() => {
      expect(historicalReloadApi.deleteJob).toHaveBeenCalledTimes(2);
      expect(historicalReloadApi.deleteJob).toHaveBeenCalledWith(2001);
      expect(historicalReloadApi.deleteJob).toHaveBeenCalledWith(2002);
    });
  });

  it("renders metadata and Inativa badge for inactive tags and clears failed/partial jobs", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    vi.mocked(historicalReloadApi.clearTerminal).mockResolvedValue({ deleted: 1 });
    vi.mocked(historicalReloadApi.list).mockResolvedValue([
      {
        id: 19506,
        tag_id: 184,
        mode: "recorded",
        target_start: "2026-01-01T00:00:00Z",
        target_end: "2026-11-18T16:57:00Z",
        next_start: "2026-11-18T16:57:00Z",
        status: "PARTIAL",
        stage: "READY",
        progress_percent: 100,
        attempts: 1,
        error_message: "Trechos pulados por erro no PI:\n2026-03-27T15:00:00+00:00 até 2026-03-28T03:00:00+00:00",
        lease_owner: null,
        lease_expires_at: null,
        heartbeat_at: null,
        next_attempt_at: null,
        created_at: "2026-11-18T16:57:00Z",
        updated_at: "2026-11-18T16:57:00Z",
        tag_name: "LFI_RB3_PRE_FORN3",
        tag_display_name: "PRESSÃO DO FORNO 3 - RB3",
        tag_active: false,
        equipment_name: "RB3",
        section_name: "Forno",
      },
    ]);

    render(<MemoryRouter><HistoricalReloadPage /></MemoryRouter>);

    expect(await screen.findByText("PRESSÃO DO FORNO 3 - RB3 (LFI_RB3_PRE_FORN3)")).toBeInTheDocument();
    expect(screen.getByText("RB3")).toBeInTheDocument();
    expect(screen.getByText("Forno")).toBeInTheDocument();
    expect(screen.getByText("Inativa")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Limpar falhos/parciais" }));
    await waitFor(() => {
      expect(historicalReloadApi.clearTerminal).toHaveBeenCalledWith({ include_failed: true });
    });
  });
});
