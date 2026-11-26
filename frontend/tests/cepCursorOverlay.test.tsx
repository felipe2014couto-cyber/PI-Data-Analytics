import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { ECharts } from "echarts";
import { cepApi } from "../src/api";
import { CepCursorOverlay } from "../src/components/CepCursorOverlay";
import type { CepCursorPoint } from "../src/types";

const start = Date.parse("2026-11-01T00:00:00Z");
const instance = { convertFromPixel: (_: unknown, x: number) => start + x * 1000,
  convertToPixel: (_: unknown, x: number) => (x - start) / 1000, dispatchAction: vi.fn() };
const response = (timestamp: string): CepCursorPoint => ({ timestamp, requested_timestamp: timestamp,
  value: 50, lower_limit: 40, upper_limit: 60, um: "000123", um_tag_name: "UM", um_status: "available", um_message: null });
function setup() {
  render(<CepCursorOverlay instance={instance as unknown as ECharts} queryId="q" variableId={1}
    start={new Date(start).toISOString()} end={new Date(start + 1000000).toISOString()}><div>Canvas</div></CepCursorOverlay>);
  const plot = screen.getByTestId("cep-cursor-plot");
  vi.spyOn(plot, "getBoundingClientRect").mockReturnValue({ width: 800, height: 360, left: 0, top: 0, right: 800, bottom: 360, x: 0, y: 0, toJSON: () => ({}) });
  return plot;
}
const clickAt = (plot: HTMLElement, x: number) => {
  fireEvent.pointerDown(plot, { pointerId: 1, button: 0, clientX: x, clientY: 100 });
  fireEvent.pointerUp(plot, { pointerId: 1, button: 0, clientX: x, clientY: 100 });
};

describe("CEP cursor", () => {
  it("shows values and material unit on click, and updates on marker drag", async () => {
    const fetch = vi.spyOn(cepApi, "getVariableCursor").mockImplementation(async (_q, _v, timestamp) => response(timestamp));
    const plot = setup();
    clickAt(plot, 100);
    await screen.findByText("000123");
    expect(screen.getByText("50")).toBeInTheDocument();
    expect(screen.getByText("40")).toBeInTheDocument();
    expect(screen.getByText("60")).toBeInTheDocument();
    const marker = screen.getByRole("button", { name: "Arrastar marcador temporal" });
    fireEvent.pointerDown(marker, { pointerId: 1, button: 0, clientX: 100, clientY: 100 });
    fireEvent.pointerMove(marker, { pointerId: 1, clientX: 200, clientY: 100 });
    fireEvent.pointerUp(marker, { pointerId: 1, clientX: 220, clientY: 100 });
    await waitFor(() => expect(fetch).toHaveBeenLastCalledWith("q", 1, new Date(start + 220000).toISOString(), expect.any(AbortSignal)));
  });

  it("compares two independently queried markers and clears both", async () => {
    vi.spyOn(cepApi, "getVariableCursor").mockImplementation(async (_q, _v, timestamp) => response(timestamp));
    clickAt(setup(), 100);
    await screen.findByText("000123");
    fireEvent.click(screen.getByRole("button", { name: "+ 2º Marcador" }));
    await waitFor(() => expect(screen.getAllByText("000123")).toHaveLength(2));
    expect(screen.getByText("Δt")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Limpar" }));
    expect(screen.queryByText("000123")).not.toBeInTheDocument();
  });

  it("keeps area selection separate from a simple click", () => {
    const fetch = vi.spyOn(cepApi, "getVariableCursor");
    const plot = setup();
    fireEvent.pointerDown(plot, { pointerId: 1, button: 0, clientX: 100, clientY: 100 });
    fireEvent.pointerUp(plot, { pointerId: 1, button: 0, clientX: 300, clientY: 100 });
    expect(fetch).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Arrastar marcador temporal" })).not.toBeInTheDocument();
  });

  it("discards a stale response after the marker is removed", async () => {
    let resolve!: (value: CepCursorPoint) => void;
    vi.spyOn(cepApi, "getVariableCursor").mockImplementation(() => new Promise(done => { resolve = done; }));
    const plot = setup();
    clickAt(plot, 100);
    await waitFor(() => expect(resolve).toBeDefined());
    fireEvent.click(screen.getByRole("button", { name: "Remover marcador" }));
    await act(async () => { resolve(response(new Date(start + 100000).toISOString())); });
    expect(screen.queryByText("000123")).not.toBeInTheDocument();
  });
});
