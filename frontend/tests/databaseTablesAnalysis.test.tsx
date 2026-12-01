import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { DatabaseTablesAnalysisPage } from "../src/pages/DatabaseTablesAnalysisPage";
import { equipmentsApi, sectionsApi, sipDatabaseTagsApi } from "../src/api";

vi.mock("../src/api", () => ({
  equipmentsApi: { list: vi.fn() },
  sectionsApi: { list: vi.fn() },
  sipDatabaseTagsApi: { list: vi.fn(), columns: vi.fn(), rows: vi.fn() },
}));

const page = (items: unknown[]) => ({ items, page: 1, page_size: 200, total: items.length, pages: 1 });

const eq = { id: 1, name: "RB3", code: "RB3", active: true };
const section = { id: 2, equipment_id: 1, name: "Forno", code: "FORNO", active: true };
const tableItem = {
  id: 10,
  equipment_id: 1,
  section_id: 2,
  variable_type_id: null,
  name: "Tabela de dados SIP",
  description: "Registros do forno",
  sql_text: "SELECT LOTE, CAUSA, DTH_INICIO FROM PARADAS",
  value_column: null,
  date_column: "DTH_INICIO",
  default_row_limit: 500,
  columns: ["LOTE", "CAUSA", "DTH_INICIO"],
  uses_period_binds: false,
  last_validated_at: "2026-12-01T10:00:00Z",
  active: true,
  created_at: "2026-12-01T10:00:00Z",
  updated_at: "2026-12-01T10:00:00Z",
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(equipmentsApi.list).mockResolvedValue(page([eq]) as never);
  vi.mocked(sectionsApi.list).mockResolvedValue(page([section]) as never);
  vi.mocked(sipDatabaseTagsApi.list).mockResolvedValue([tableItem]);
  vi.mocked(sipDatabaseTagsApi.columns).mockResolvedValue({ columns: ["LOTE", "CAUSA", "DTH_INICIO"] });
  vi.mocked(sipDatabaseTagsApi.rows).mockResolvedValue({
    id: 10,
    name: "Tabela de dados SIP",
    columns: ["LOTE", "CAUSA", "DTH_INICIO"],
    rows: [
      { LOTE: "L100", CAUSA: "Ajuste guia", DTH_INICIO: "2026-12-01T08:00:00-03:00" },
      { LOTE: "L101", CAUSA: "Troca rolo", DTH_INICIO: "2026-12-01T09:00:00-03:00" },
    ],
    row_count: 2,
    truncated: true,
    limit: 1000,
    duration_ms: 19,
    cached: false,
    fetched_at: "2026-12-01T10:05:00Z",
  });
});

describe("DatabaseTablesAnalysisPage", () => {
  it("does not query rows automatically and configures table inside a pop-up modal", async () => {
    render(
      <MemoryRouter initialEntries={["/analises/tabelas"]}>
        <DatabaseTablesAnalysisPage />
      </MemoryRouter>,
    );

    expect(await screen.findByText(/Nenhuma tabela exibida ainda/i)).toBeInTheDocument();
    expect(sipDatabaseTagsApi.rows).not.toHaveBeenCalled();

    // Open "+ Nova tabela" pop-up
    const addButtons = screen.getAllByRole("button", { name: "+ Nova tabela" });
    fireEvent.click(addButtons[0]);

    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Nova tabela")).toBeInTheDocument();

    // Select Equipamento -> Seção -> Nome da tabela -> Número de linhas (preset & custom)
    fireEvent.change(within(dialog).getByLabelText("Equipamento"), { target: { value: "1" } });
    fireEvent.change(within(dialog).getByLabelText("Seção (opcional)"), { target: { value: "2" } });
    fireEvent.change(within(dialog).getByLabelText("Nome da tabela"), { target: { value: "10" } });
    fireEvent.change(within(dialog).getByLabelText("Número de linhas"), { target: { value: "custom" } });
    const customInput = within(dialog).getByLabelText("Número de linhas personalizado");
    fireEvent.change(customInput, { target: { value: "6000" } });
    expect(within(dialog).getByRole("button", { name: "Exibir tabela" })).toBeDisabled();
    fireEvent.change(customInput, { target: { value: "250" } });

    // Columns appear inside modal with "Selecionar todas"
    const selectAll = within(dialog).getByLabelText("Selecionar todas") as HTMLInputElement;
    expect(selectAll.checked).toBe(true);

    // Uncheck "CAUSA"
    fireEvent.click(within(dialog).getByLabelText("CAUSA"));
    expect((within(dialog).getByLabelText("CAUSA") as HTMLInputElement).checked).toBe(false);

    // Clicking partial "Selecionar todas" selects all columns; clicking again clears all and disables submit
    fireEvent.click(selectAll);
    expect(selectAll.checked).toBe(true);
    fireEvent.click(selectAll);
    expect(within(dialog).getByRole("button", { name: "Exibir tabela" })).toBeDisabled();

    // Toggle back on, then uncheck CAUSA again
    fireEvent.click(selectAll);
    fireEvent.click(within(dialog).getByLabelText("CAUSA"));

    // Submit modal
    fireEvent.click(within(dialog).getByRole("button", { name: "Exibir tabela" }));

    await waitFor(() =>
      expect(sipDatabaseTagsApi.rows).toHaveBeenCalledWith(
        10,
        expect.objectContaining({ limit: 250, refresh: false }),
        expect.any(AbortSignal),
      ),
    );

    // Only LOTE & DTH_INICIO rendered; CAUSA is hidden
    expect(await screen.findByText("L100")).toBeInTheDocument();
    expect(screen.queryByText("Ajuste guia")).not.toBeInTheDocument();
    expect(screen.getByText(/Exibindo as primeiras/i)).toBeInTheDocument();

    // Refresh now keeps typed limit
    fireEvent.click(screen.getByRole("button", { name: "Atualizar agora" }));
    await waitFor(() =>
      expect(sipDatabaseTagsApi.rows).toHaveBeenLastCalledWith(
        10,
        expect.objectContaining({ limit: 250, refresh: true }),
        expect.any(AbortSignal),
      ),
    );

    // Configure reopens modal with current card settings
    fireEvent.click(screen.getByRole("button", { name: "Configurar" }));
    const editDialog = await screen.findByRole("dialog");
    expect(within(editDialog).getByText("Configurar tabela")).toBeInTheDocument();
    fireEvent.click(within(editDialog).getByRole("button", { name: "Cancelar" }));

    // Remove card
    fireEvent.click(screen.getByRole("button", { name: "Remover" }));
    expect(screen.getByText(/Nenhuma tabela exibida ainda/i)).toBeInTheDocument();
  });

  it("opens pre-filled pop-up without auto-querying when navigated with tableId param", async () => {
    render(
      <MemoryRouter initialEntries={["/analises/tabelas?tableId=10"]}>
        <DatabaseTablesAnalysisPage />
      </MemoryRouter>,
    );

    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByLabelText("Equipamento")).toHaveValue("1");
    expect(within(dialog).getByLabelText("Nome da tabela")).toHaveValue("10");
    expect(sipDatabaseTagsApi.rows).not.toHaveBeenCalled();
  });
});
