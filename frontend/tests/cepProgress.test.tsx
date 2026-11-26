import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { CepAnalysisPage } from "../src/pages/CepAnalysisPage";
import { cepApi } from "../src/api";

vi.mock("../src/api", () => ({
  equipmentsApi: { list: vi.fn().mockResolvedValue({ items: [] }) },
  sectionsApi: { list: vi.fn().mockResolvedValue({ items: [] }) },
  cepApi: { startAnalysis: vi.fn(), getStatus: vi.fn(), cancelAnalysis: vi.fn(), getVariablePlot: vi.fn() },
}));

describe("CEP progress", () => {
  it("shows tracking before acceptance and advances with real server progress", async () => {
    let accept!: (value: unknown) => void;
    vi.mocked(cepApi.startAnalysis).mockImplementation(() => new Promise(resolve => { accept = resolve as (value: unknown) => void; }));
    vi.mocked(cepApi.getStatus)
      .mockResolvedValueOnce({ query_id: "q", query_status: "running", started_at: "2026-11-13T12:00:00Z", phase: "loading", progress_percent: 15, completed_variables: 0, total_variables: 11 })
      .mockResolvedValue({ query_id: "q", query_status: "running", started_at: "2026-11-13T12:00:00Z", phase: "calculating", progress_percent: 55, completed_variables: 5, total_variables: 11 });
    render(<CepAnalysisPage />);
    fireEvent.click(screen.getByText("Iniciar Análise"));
    expect(screen.getByText("Acompanhamento")).toBeInTheDocument();
    expect(screen.getByText(/Verificando configuração e cobertura/)).toBeInTheDocument();
    expect(screen.queryByText("Configuração")).not.toBeInTheDocument();
    expect(screen.getByRole("progressbar")).not.toHaveAttribute("aria-valuenow");
    await act(async () => { accept({ query_id: "q", query_status: "pending", progress_percent: 0, completed_variables: 0, total_variables: 11, message: "accepted" }); });
    await screen.findByText("Carregando dados e limites...");
    expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "15");
    await waitFor(() => expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "55"));
    expect(screen.getByText("Calculando conformidade...")).toBeInTheDocument();
  });
});
