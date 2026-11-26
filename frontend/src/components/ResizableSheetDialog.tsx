import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";
import ModalDialog from "react-bootstrap/ModalDialog";
import type { ModalDialogProps } from "react-bootstrap/ModalDialog";
import "./ResizableSheetDialog.css";

type Box = { x: number; y: number; width: number; height: number };
type Edge = "n" | "s" | "e" | "w" | "ne" | "nw" | "se" | "sw";
const EDGES: Array<[Edge, string]> = [["n", "superior"], ["s", "inferior"], ["e", "direita"], ["w", "esquerda"],
  ["ne", "superior direito"], ["nw", "superior esquerdo"], ["se", "inferior direito"], ["sw", "inferior esquerdo"]];
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
const viewport = () => ({ width: window.innerWidth, height: window.innerHeight });
const initialBox = (): Box => ({ x: 16, y: 24, width: window.innerWidth - 32, height: window.innerHeight - 48 });
const fit = (box: Box): Box => {
  const view = viewport();
  const width = clamp(box.width, Math.min(760, view.width - 16), view.width - 16);
  const height = clamp(box.height, Math.min(380, view.height - 16), view.height - 16);
  return { width, height, x: clamp(box.x, 8, view.width - width - 8), y: clamp(box.y, 8, view.height - height - 8) };
};

export const ResizableSheetDialog = forwardRef<HTMLDivElement, ModalDialogProps>(function ResizableSheetDialog({ children, className, style, ...props }, ref) {
  const dialog = useRef<HTMLDivElement>(null);
  const [box, setBox] = useState(initialBox);
  const gesture = useRef<{ edge: Edge | "move"; x: number; y: number; box: Box } | null>(null);
  useImperativeHandle(ref, () => dialog.current!);
  useEffect(() => {
    const resize = () => { gesture.current = null; setBox(current => fit(current)); };
    window.addEventListener("resize", resize);
    return () => window.removeEventListener("resize", resize);
  }, []);
  const begin = (event: ReactPointerEvent<HTMLElement>, edge: Edge | "move") => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    gesture.current = { edge, x: event.clientX, y: event.clientY, box };
    dialog.current?.setPointerCapture?.(event.pointerId);
  };
  const change = (original: Box, edge: Edge | "move", dx: number, dy: number): Box => {
    const view = viewport();
    const minWidth = Math.min(760, view.width - 16), minHeight = Math.min(380, view.height - 16);
    const next = { ...original };
    if (edge === "move") return fit({ ...next, x: next.x + dx, y: next.y + dy });
    if (edge.includes("e")) next.width = clamp(original.width + dx, minWidth, view.width - original.x - 8);
    if (edge.includes("s")) next.height = clamp(original.height + dy, minHeight, view.height - original.y - 8);
    if (edge.includes("w")) { next.x = clamp(original.x + dx, 8, original.x + original.width - minWidth); next.width = original.x + original.width - next.x; }
    if (edge.includes("n")) { next.y = clamp(original.y + dy, 8, original.y + original.height - minHeight); next.height = original.y + original.height - next.y; }
    return fit(next);
  };
  return <ModalDialog {...props} ref={dialog} className={`pi-tag-sheet-window ${className ?? ""}`}
    style={{ ...style, position: "fixed", margin: 0, maxWidth: "none", left: box.x, top: box.y, width: box.width, height: box.height }}
    onPointerDown={event => {
      const target = event.target as Element;
      if (target.closest(".modal-header") && !target.closest("button")) begin(event, "move");
    }}
    onPointerMove={event => {
      const active = gesture.current;
      if (!active) return;
      event.preventDefault();
      setBox(change(active.box, active.edge, event.clientX - active.x, event.clientY - active.y));
    }}
    onPointerUp={event => { gesture.current = null; dialog.current?.releasePointerCapture?.(event.pointerId); }}
    onPointerCancel={() => { gesture.current = null; }}>
    {children}
    {EDGES.map(([edge, label]) => <div key={edge} role="button" tabIndex={0}
      className={`pi-tag-sheet-resize pi-tag-sheet-resize--${edge}`} aria-label={`Redimensionar pela borda ${label}`}
      title="Arraste para redimensionar a janela"
      onPointerDown={event => begin(event, edge)}
      onKeyDown={event => {
        if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) return;
        event.preventDefault();
        event.stopPropagation();
        const step = event.shiftKey ? 40 : 10;
        setBox(current => change(current, edge,
          event.key === "ArrowLeft" ? -step : event.key === "ArrowRight" ? step : 0,
          event.key === "ArrowUp" ? -step : event.key === "ArrowDown" ? step : 0));
      }} />)}
  </ModalDialog>;
});
