import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { equipmentsApi, piTagsApi, sectionsApi, variableTypesApi } from "../src/api";
import { SectionSheetModal } from "../src/components/SectionSheetModal";
import type { Equipment, PiTag, Section } from "../src/types";

const section = {
  id: 7, equipment_id: 1, code: "FORNO", name: "Forno", description: null, active: true,
  process_type: null, group_code: null, classification_tag_ids: [], width_tag_id: null, um_tag_id: null,
  thickness_tag_id: null, steel_type_tag_id: null, created_at: "", updated_at: "",
} satisfies Section;

function page<T>(items: T[], pages = 1) {
  return { items, pages, total: items.length, page: 1, page_size: 200 };
}

afterEach(() => { vi.restoreAllMocks(); });

it("updates existing rows, creates pasted rows, and retries only the rejected row", async () => {
  const list = vi.spyOn(sectionsApi, "list").mockResolvedValueOnce(page([], 2)).mockResolvedValueOnce(page([section]));
  vi.spyOn(equipmentsApi, "list").mockResolvedValue(page([{ id: 1, code: "RB1" } as Equipment]));
  vi.spyOn(piTagsApi, "list").mockResolvedValue(page([
    { id: 15, equipment_id: 1, section_id: null, active: true, pi_tag_name: "RB1.UM" } as PiTag,
  ]));
  vi.spyOn(variableTypesApi, "list").mockResolvedValue(page([]));
  const update = vi.spyOn(sectionsApi, "update").mockResolvedValue({ ...section, um_tag_id: 15 });
  const create = vi.spyOn(sectionsApi, "create")
    .mockResolvedValueOnce({ ...section, id: 8, code: "ENTRADA", name: "Entrada" })
    .mockRejectedValueOnce(new Error("Código duplicado"))
    .mockResolvedValueOnce({ ...section, id: 9, code: "SAIDA_2", name: "Saída" });
  const onSaved = vi.fn();
  render(<SectionSheetModal equipmentFilter="1" onClose={vi.fn()} onSaved={onSaved} />);

  fireEvent.change(await screen.findByLabelText("UM, linha 1"), { target: { value: "RB1.UM" } });
  fireEvent.paste(screen.getByLabelText("Equipamento, linha 2"), {
    clipboardData: { getData: () => "RB1\tENTRADA\tEntrada\nRB1\tSAIDA\tSaída" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Salvar alterações (3)" }));
  await screen.findByText(/Código duplicado/);
  expect(list).toHaveBeenCalledWith({ page: 2, page_size: 200, equipment_id: 1 });
  expect(update).toHaveBeenCalledWith(7, { um_tag_id: 15 });
  expect(onSaved).toHaveBeenCalledWith(2);

  fireEvent.change(screen.getByLabelText("Código, linha 3"), { target: { value: "SAIDA_2" } });
  fireEvent.click(screen.getByRole("button", { name: "Salvar alterações (1)" }));
  await waitFor(() => expect(onSaved).toHaveBeenLastCalledWith(1));
  expect(update).toHaveBeenCalledTimes(1);
  expect(create).toHaveBeenCalledTimes(3);
  expect(create).toHaveBeenLastCalledWith({ equipment_id: 1, code: "SAIDA_2", name: "Saída" });
});
