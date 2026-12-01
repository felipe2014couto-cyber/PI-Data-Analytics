import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { DatabaseTagsPage } from "../src/pages/DatabaseTagsPage";
import { SipReloadPanel } from "../src/pages/SipReloadPanel";
import { equipmentsApi, sectionsApi, sipApi, sipDatabaseTagsApi, sipReloadApi, variableTypesApi } from "../src/api";

vi.mock("../src/api", () => ({
  equipmentsApi: { list: vi.fn() },
  sectionsApi: { list: vi.fn() },
  variableTypesApi: { list: vi.fn() },
  sipApi: { list: vi.fn(), inspectColumns: vi.fn() },
  sipDatabaseTagsApi: { list: vi.fn(), validate: vi.fn(), create: vi.fn(), update: vi.fn(), remove: vi.fn(), rows: vi.fn() },
  sipReloadApi: { list: vi.fn(), create: vi.fn(), cancel: vi.fn(), clearTerminal: vi.fn() },
}));

const page = (items: unknown[]) => ({ items, page: 1, page_size: 200, total: items.length, pages: 1 });
const equipment = { id: 1, name: "RB1", code: "RB1", active: true };
const variable = { id: 2, name: "Aço", code: "ACO", active: true };
const source = {
  id: 3,
  equipment_id: 1,
  section_id: null,
  variable_type_id: 2,
  name: "Aço SIP",
  sql_text: "SELECT TS, PV FROM T",
  timestamp_column: "TS",
  value_column: "PV",
  active: true,
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(equipmentsApi.list).mockResolvedValue(page([equipment]) as never);
  vi.mocked(sectionsApi.list).mockResolvedValue(page([]) as never);
  vi.mocked(variableTypesApi.list).mockResolvedValue(page([variable]) as never);
  vi.mocked(sipApi.list).mockResolvedValue([source] as never);
  vi.mocked(sipDatabaseTagsApi.list).mockResolvedValue([]);
  vi.mocked(sipReloadApi.list).mockResolvedValue([]);
});

describe("SIP pages", () => {
  it("validates SQL read-only, shows preview, and saves a multi-column database table", async () => {
    vi.mocked(sipDatabaseTagsApi.validate).mockResolvedValue({
      valid: true,
      read_only_enforced: true,
      normalized_sql: "SELECT EVENTO, DTH_EVENTO FROM PARADAS",
      columns: ["EVENTO", "DTH_EVENTO"],
      preview_rows: [{ EVENTO: "Troca de cilindro", DTH_EVENTO: "2026-12-01T10:00:00" }],
      row_count_preview: 1,
      uses_period_binds: false,
      duration_ms: 14,
      error: null,
    });
    vi.mocked(sipDatabaseTagsApi.create).mockResolvedValue({ id: 4 } as never);

    render(<DatabaseTagsPage />);
    fireEvent.click(await screen.findByRole("button", { name: /\+ Nova Tabela/ }));

    fireEvent.change(screen.getByLabelText("Equipamento"), { target: { value: "1" } });
    fireEvent.change(screen.getByLabelText("Nome da Tabela"), { target: { value: "Paradas RB1" } });
    fireEvent.change(screen.getByLabelText("SQL de leitura (SELECT)"), {
      target: { value: "SELECT EVENTO, DTH_EVENTO FROM PARADAS" },
    });

    fireEvent.click(screen.getByRole("button", { name: "Validar SQL" }));
    await waitFor(() => expect(sipDatabaseTagsApi.validate).toHaveBeenCalledWith({
      sql_text: "SELECT EVENTO, DTH_EVENTO FROM PARADAS",
      date_column: null,
      preview_limit: 5,
    }));

    expect(await screen.findByText(/SQL válido em modo somente leitura/i)).toBeInTheDocument();
    expect(screen.getByText("Troca de cilindro")).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("Coluna de Data/Hora (opcional)"), { target: { value: "DTH_EVENTO" } });
    fireEvent.change(screen.getByLabelText("Limite padrão de linhas"), { target: { value: "custom" } });
    fireEvent.change(screen.getByLabelText("Limite padrão personalizado"), { target: { value: "350" } });
    fireEvent.click(screen.getByRole("button", { name: "Salvar" }));

    await waitFor(() => expect(sipDatabaseTagsApi.create).toHaveBeenCalledWith(expect.objectContaining({
      equipment_id: 1,
      section_id: null,
      name: "Paradas RB1",
      date_column: "DTH_EVENTO",
      default_row_limit: 350,
      active: true,
    })));
  });

  it("shows exact SQL/Oracle error when validation fails", async () => {
    vi.mocked(sipDatabaseTagsApi.validate).mockResolvedValue({
      valid: false,
      read_only_enforced: true,
      normalized_sql: null,
      columns: [],
      preview_rows: [],
      row_count_preview: 0,
      uses_period_binds: false,
      duration_ms: 8,
      error: "ORA-00942: table or view does not exist",
    });

    render(<DatabaseTagsPage />);
    fireEvent.click(await screen.findByRole("button", { name: /\+ Nova Tabela/ }));
    fireEvent.change(screen.getByLabelText("SQL de leitura (SELECT)"), {
      target: { value: "SELECT * FROM TABELA_ERRADA" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Validar SQL" }));

    expect(await screen.findByText(/ORA-00942: table or view does not exist/)).toBeInTheDocument();
  });

  it("submits the chosen SIP period in UTC", async () => {
    vi.mocked(sipReloadApi.create).mockResolvedValue({ id: 1 } as never);
    render(<SipReloadPanel />);
    await screen.findByRole("option", { name: "Aço SIP" });
    const selects = screen.getAllByRole("combobox");
    fireEvent.change(selects[1], { target: { value: "3" } });
    const dates = document.querySelectorAll('input[type="datetime-local"]');
    fireEvent.change(dates[0], { target: { value: "2026-09-20T12:00" } });
    fireEvent.change(dates[1], { target: { value: "2026-09-20T13:00" } });
    fireEvent.click(screen.getByRole("button", { name: "Recarregar período SIP" }));
    await waitFor(() => expect(sipReloadApi.create).toHaveBeenCalledWith(3, "2026-09-20T12:00:00.000Z", "2026-09-20T13:00:00.000Z"));
  });
});
