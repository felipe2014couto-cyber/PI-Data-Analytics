import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ResizableSheetDialog } from "../src/components/ResizableSheetDialog";

const originalWidth = window.innerWidth, originalHeight = window.innerHeight;
afterEach(() => {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: originalWidth });
  Object.defineProperty(window, "innerHeight", { configurable: true, value: originalHeight });
});
function setup() {
  const { container } = render(<ResizableSheetDialog><div className="modal-header">Janela da planilha</div><div className="modal-body">Células</div></ResizableSheetDialog>);
  return container.querySelector<HTMLDivElement>(".modal-dialog")!;
}
const number = (value: string) => parseFloat(value);

describe("resizable sheet window", () => {
  it("opens near full viewport size and provides all eight resize handles", () => {
    const dialog = setup();
    expect(number(dialog.style.width)).toBe(window.innerWidth - 32);
    expect(number(dialog.style.height)).toBe(window.innerHeight - 48);
    expect(screen.getAllByRole("button", { name: /Redimensionar pela borda/ })).toHaveLength(8);
    expect(dialog.style.maxWidth).toBe("none");
  });

  it("resizes width and height from a corner and respects minimum size", () => {
    const dialog = setup();
    const initialWidth = number(dialog.style.width), initialHeight = number(dialog.style.height);
    fireEvent.pointerDown(screen.getByRole("button", { name: "Redimensionar pela borda inferior direito" }), { pointerId: 1, button: 0, clientX: 900, clientY: 700 });
    fireEvent.pointerMove(dialog, { pointerId: 1, clientX: 800, clientY: 600 });
    expect(number(dialog.style.width)).toBe(initialWidth - 100);
    expect(number(dialog.style.height)).toBe(initialHeight - 100);
    fireEvent.pointerMove(dialog, { pointerId: 1, clientX: -900, clientY: -700 });
    expect(number(dialog.style.width)).toBe(760);
    expect(number(dialog.style.height)).toBe(380);
    fireEvent.pointerUp(dialog, { pointerId: 1 });
  });

  it("moves from the title bar and remains inside the viewport", () => {
    const dialog = setup();
    fireEvent.pointerDown(screen.getByText("Janela da planilha"), { pointerId: 2, button: 0, clientX: 50, clientY: 50 });
    fireEvent.pointerMove(dialog, { pointerId: 2, clientX: -1000, clientY: -1000 });
    expect(number(dialog.style.left)).toBe(8);
    expect(number(dialog.style.top)).toBe(8);
    fireEvent.pointerUp(dialog, { pointerId: 2 });
  });

  it("supports keyboard resizing and fits a smaller viewport", () => {
    const dialog = setup();
    const width = number(dialog.style.width);
    fireEvent.keyDown(screen.getByRole("button", { name: "Redimensionar pela borda direita" }), { key: "ArrowLeft" });
    expect(number(dialog.style.width)).toBe(width - 10);
    act(() => {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: 640 });
      Object.defineProperty(window, "innerHeight", { configurable: true, value: 480 });
      window.dispatchEvent(new Event("resize"));
    });
    expect(number(dialog.style.width)).toBeLessThanOrEqual(624);
    expect(number(dialog.style.height)).toBeLessThanOrEqual(464);
    expect(number(dialog.style.left) + number(dialog.style.width)).toBeLessThanOrEqual(632);
  });
});
