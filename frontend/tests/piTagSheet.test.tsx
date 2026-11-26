import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { PI_TAG_SHEET_COLUMNS, parseSheetPaste, piTagSheetCsv } from "../src/components/PiTagSheet";

const api = vi.hoisted(() => ({ downloadCsvTemplate: vi.fn(), validateCsv: vi.fn(), importCsv: vi.fn() }));
vi.mock("../src/api", () => ({ piTagsApi: api }));
import { PiTagCsvImportModal } from "../src/components/PiTagCsvImportModal";

const valid = { valid: true, total_rows: 1, valid_count: 1, invalid_count: 0, ignored_example_rows: 0, errors: [], preview: [{ row: 2, valid: true, values: { equipment_code: "RB1", section_code: "FORNO", variable_type_code: "TEMPERATURE", pi_tag_name: "PV.NEW" } }] };
const row = ["RB1", "FORNO", "TEMPERATURE", "PV.NEW", "Temperatura", "PIMS", "LOW", "HIGH", "°C", "NUMERIC", "Descrição", "true"];
function setup() {
  const onSuccess = vi.fn();
  render(<PiTagCsvImportModal show mode="sheet" onHide={vi.fn()} onSuccess={onSuccess} />);
  return { onSuccess };
}
const paste = (content: string) => fireEvent.paste(screen.getByLabelText("Linha 1, codigo_equipamento"), {
  clipboardData: { getData: () => content },
});

describe("PI tag sheet", () => {
  it("uses exactly the twelve model CSV columns and escapes values losslessly", () => {
    expect(PI_TAG_SHEET_COLUMNS.join(";")).toBe("codigo_equipamento;codigo_secao;codigo_tipo_variavel;tag_pi;nome_amigavel;pi_server;tag_limite_inferior;tag_limite_superior;unidade_engenharia;tipo_dado;descricao;ativo");
    const values = [...row]; values[10] = 'A;B "ação"\nsegunda linha';
    const csv = piTagSheetCsv([values, PI_TAG_SHEET_COLUMNS.map(() => "")]);
    expect(csv.startsWith("\ufeffcodigo_equipamento;")).toBe(true);
    expect(csv).toContain('"A;B ""ação""\nsegunda linha"');
    expect(csv).not.toContain('"";"";""');
    expect(parseSheetPaste('RB1\t"Texto com\nquebra e ""aspas"""\r\nRB3\tOutro\r\n')).toEqual([
      ["RB1", 'Texto com\nquebra e "aspas"'], ["RB3", "Outro"],
    ]);
    expect(parseSheetPaste("A;B")).toEqual([["A;B"]]);
  });

  it("pastes a block with headers, validates, and imports the validated file", async () => {
    api.validateCsv.mockResolvedValueOnce(valid);
    api.importCsv.mockResolvedValueOnce({ imported_count: 1, message: "1 tag importada" });
    const { onSuccess } = setup();
    expect(screen.getByRole("button", { name: "Importar" })).toBeDisabled();
    paste(`${PI_TAG_SHEET_COLUMNS.join("\t")}\r\n${row.join("\t")}\r\n`);
    expect(screen.getByLabelText("Linha 1, tag_pi")).toHaveValue("PV.NEW");
    expect(screen.getByLabelText("Linha 1, unidade_engenharia")).toHaveValue("°C");
    fireEvent.click(screen.getByRole("button", { name: "Validar planilha" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Importar" })).toBeEnabled());
    const file = api.validateCsv.mock.calls[api.validateCsv.mock.calls.length - 1][0] as File;
    expect(file.name).toBe("tags_planilha.csv");
    fireEvent.click(screen.getByRole("button", { name: "Importar" }));
    await waitFor(() => expect(onSuccess).toHaveBeenCalledWith("1 tag importada"));
    expect(api.importCsv).toHaveBeenCalledWith(file, { create_missing: true, mappings: [], valid_only: true });
  });

  it("invalidates the previous validation when any cell changes", async () => {
    api.validateCsv.mockResolvedValueOnce(valid);
    setup(); paste(row.join("\t"));
    fireEvent.click(screen.getByRole("button", { name: "Validar planilha" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Importar" })).toBeEnabled());
    fireEvent.change(screen.getByLabelText("Linha 1, tag_pi"), { target: { value: "CHANGED" } });
    expect(screen.getByRole("button", { name: "Importar" })).toBeDisabled();
    expect(screen.queryByText(/Linhas: 1/)).not.toBeInTheDocument();
  });

  it("highlights backend validation errors using the corresponding sheet row and column", async () => {
    api.validateCsv.mockResolvedValueOnce({ ...valid, valid: false, valid_count: 0, invalid_count: 1,
      errors: [{ row: 2, column: "equipment_code", message: "Equipamento não encontrado", value: "BAD" }] });
    setup(); paste(row.join("\t"));
    fireEvent.click(screen.getByRole("button", { name: "Validar planilha" }));
    await screen.findByText("Equipamento não encontrado");
    expect(screen.getByLabelText("Linha 1, codigo_equipamento")).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByRole("button", { name: "Importar" })).toBeDisabled();
  });

  it("adds pasted rows automatically, deletes rows and refuses overflowing columns", () => {
    setup();
    paste(Array.from({ length: 7 }, (_, i) => [...row.slice(0, 3), `TAG${i}`, ...row.slice(4)].join("\t")).join("\n"));
    expect(screen.getByLabelText("Linha 7, tag_pi")).toHaveValue("TAG6");
    fireEvent.click(screen.getByLabelText("Excluir linha 1"));
    expect(screen.getByLabelText("Linha 1, tag_pi")).toHaveValue("TAG1");
    paste(Array.from({ length: 13 }, () => "X").join("\t"));
    expect(screen.getByText(/A colagem ultrapassa as 12 colunas/)).toBeInTheDocument();
    expect(screen.getByLabelText("Linha 1, tag_pi")).toHaveValue("TAG1");
  });
});

it("undoes a pasted block and cell edits with Ctrl+Z and restores with Ctrl+Shift+Z", () => {
  setup();
  paste(row.join("\t"));
  const tag = screen.getByLabelText("Linha 1, tag_pi");
  fireEvent.change(tag, { target: { value: "CHANGED" } });
  fireEvent.keyDown(tag, { key: "z", ctrlKey: true });
  expect(tag).toHaveValue("PV.NEW");
  fireEvent.keyDown(tag, { key: "z", ctrlKey: true });
  expect(tag).toHaveValue("");
  expect(screen.getByLabelText("Linha 1, codigo_equipamento")).toHaveValue("");
  fireEvent.keyDown(tag, { key: "Z", ctrlKey: true, shiftKey: true });
  expect(tag).toHaveValue("PV.NEW");
});

it("imports approved rows despite errors and keeps only pending rows for correction", async () => {
  const pending = { row: 3, valid: false, values: { equipment_code: "RB1", pi_tag_name: "BAD.TAG", variable_type_code: "TEMPERATURE" } };
  api.validateCsv.mockResolvedValueOnce({ ...valid, valid: false, total_rows: 2, valid_count: 1, invalid_count: 1,
    errors: [{ row: 3, column: "data_type", message: "Tipo inválido", value: "BAD" }], preview: [...valid.preview, pending] });
  api.importCsv.mockResolvedValueOnce({ imported_count: 1, skipped_count: 1, imported_rows: [2], remaining_csv: "remaining", message: "1 importada, 1 pendente" });
  api.validateCsv.mockResolvedValueOnce({ ...valid, valid: false, valid_count: 0, invalid_count: 1,
    errors: [{ row: 2, column: "data_type", message: "Tipo inválido", value: "BAD" }], preview: [{ ...pending, row: 2 }] });
  const { onSuccess } = setup();
  const bad = [...row]; bad[3] = "BAD.TAG"; bad[9] = "BAD";
  paste(`${row.join("\t")}\n${bad.join("\t")}`);
  fireEvent.click(screen.getByRole("button", { name: "Validar planilha" }));
  const importApproved = await screen.findByRole("button", { name: "Importar aprovadas (1)" });
  expect(importApproved).toBeEnabled();
  expect(screen.getByLabelText("Linha 1, tag_pi").closest("tr")).toHaveClass("table-success");
  fireEvent.click(screen.getByRole("tab", { name: /Pendentes \(1\)/ }));
  expect(screen.getByLabelText("Linha 2, tag_pi").closest("tr")).toHaveClass("table-danger");
  fireEvent.click(importApproved);
  await waitFor(() => expect(onSuccess).toHaveBeenCalledWith("1 importada, 1 pendente"));
  await waitFor(() => expect(screen.getByLabelText("Linha 1, tag_pi")).toHaveValue("BAD.TAG"));
  expect(screen.getByRole("button", { name: "Importar" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "Desfazer (Ctrl+Z)" })).toBeDisabled();
  expect(api.importCsv).toHaveBeenLastCalledWith(expect.any(File), { create_missing: true, mappings: [], valid_only: true });
  expect(screen.getByText("Tipo inválido")).toBeInTheDocument();
});
