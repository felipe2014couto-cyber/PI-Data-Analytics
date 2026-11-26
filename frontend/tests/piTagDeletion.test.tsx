import { beforeEach, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";

const api = vi.hoisted(() => ({ list: vi.fn(), remove: vi.fn(), removeBatch: vi.fn() }));
vi.mock("../src/api", () => ({
  piTagsApi: api,
  equipmentsApi: { list: async () => ({ items: [] }) },
  sectionsApi: { list: async () => ({ items: [] }) },
  variableTypesApi: { list: async () => ({ items: [] }) },
  sipApi: { list: async () => [] },
}));
vi.mock("../src/components/PiConnectionStatus", () => ({
  usePiHealth: () => ({ health: { status: "connected" }, loading: false }),
  PiConnectionStatusBadge: () => null,
}));
vi.mock("../src/components/PiTagCsvImportModal", () => ({ PiTagCsvImportModal: () => null }));
import { PiTagsPage } from "../src/pages/PiTagsPage";

const tags = [1, 2].map(id => ({ id, pi_tag_name: `TAG.${id}`, display_name: `Tag ${id}`, equipment_id: 1, section_id: null,
  variable_type_id: 1, active: true, pi_server: "PIMS", validation_status: "PENDING", lifecycle_status: "ACTIVE" }));
beforeEach(() => {
  vi.clearAllMocks();
  api.list.mockResolvedValue({ items: tags, total: 2, pages: 1 });
});

it("shows an individual deletion error inside the confirmation dialog", async () => {
  api.remove.mockRejectedValueOnce(new Error("A tag está em uso no CEP"));
  render(<PiTagsPage />);
  const row = await screen.findByTestId("pi-tag-row-1");
  fireEvent.click(within(row).getByTitle("Excluir"));
  const dialog = await screen.findByRole("dialog");
  fireEvent.click(within(dialog).getByRole("button", { name: "Excluir" }));
  expect(await within(dialog).findByText("A tag está em uso no CEP")).toBeInTheDocument();
  expect(api.remove).toHaveBeenCalledWith(1);
});

it("deletes selected tags in a single batch and keeps failures selected", async () => {
  api.removeBatch.mockResolvedValueOnce({ deleted_count: 1, pending_count: 0, failed_count: 1,
    results: [{ id: 1, status: "deleted" }, { id: 2, status: "failed", message: "Vínculo com CEP" }] });
  render(<PiTagsPage />);
  fireEvent.click(await screen.findByLabelText("Selecionar todas"));
  fireEvent.click(screen.getByRole("button", { name: "Excluir selecionadas (2)" }));
  const dialog = await screen.findByRole("dialog");
  fireEvent.click(within(dialog).getByRole("button", { name: "Excluir" }));
  await waitFor(() => expect(api.removeBatch).toHaveBeenCalledWith([1, 2]));
  expect(await screen.findByText(/TAG.2: Vínculo com CEP/)).toBeInTheDocument();
  expect(screen.getByLabelText("Selecionar tag 2")).toBeChecked();
  expect(screen.getByLabelText("Selecionar tag 1")).not.toBeChecked();
});

it("allows retrying a pending deletion", async () => {
  api.list.mockResolvedValueOnce({ items: [{ ...tags[0], lifecycle_status: "DELETION_PENDING" }], total: 1, pages: 1 });
  render(<PiTagsPage />);
  expect(await screen.findByTitle("Tentar exclusão novamente")).toBeEnabled();
});
