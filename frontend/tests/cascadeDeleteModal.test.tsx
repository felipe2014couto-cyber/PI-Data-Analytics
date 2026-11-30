import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { CascadeDeleteModal } from "../src/components/CascadeDeleteModal";

describe("CascadeDeleteModal", () => {
  it("exige marcar todos os itens (ou Marcar tudo) antes de habilitar a exclusao", () => {
    const onConfirm = vi.fn();
    render(
      <CascadeDeleteModal
        show
        title="Excluir secao"
        targetLabel="DECAP"
        note="O equipamento vinculado nao sera excluido."
        groups={[
          { key: "cep_variables", label: "Variaveis CEP", items: [{ id: 1, code: "CV1", name: "Variavel 1" }] },
          { key: "pi_tags", label: "Tags PI", items: [{ id: 2, code: "TAG1", name: "Tag 1" }] },
        ]}
        onConfirm={onConfirm}
        onCancel={vi.fn()}
      />,
    );

    const confirmBtn = screen.getByRole("button", { name: "Excluir tudo" });
    expect(confirmBtn).toBeDisabled();
    expect(screen.getByText("O equipamento vinculado nao sera excluido.")).toBeInTheDocument();

    const item1 = screen.getByLabelText("CV1 — Variavel 1");
    const item2 = screen.getByLabelText("TAG1 — Tag 1");
    fireEvent.click(item1);
    expect(confirmBtn).toBeDisabled();

    fireEvent.click(item2);
    expect(confirmBtn).toBeEnabled();

    fireEvent.click(screen.getByLabelText(/Marcar tudo/));
    expect(confirmBtn).toBeDisabled();

    fireEvent.click(screen.getByLabelText(/Marcar tudo/));
    expect(confirmBtn).toBeEnabled();

    fireEvent.click(confirmBtn);
    expect(onConfirm).toHaveBeenCalledWith(true);
  });
});
