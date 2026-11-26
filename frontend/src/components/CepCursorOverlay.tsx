import { useEffect, useRef, useState } from "react";
import type { ReactNode, PointerEvent as ReactPointerEvent } from "react";
import type { ECharts } from "echarts";
import { cepApi } from "../api";
import type { CepCursorPoint } from "../types";
import { APPLICATION_TIMEZONE } from "../utils/timePeriod";

const formatValue = (value: number | null) => value === null || value === -999 || !Number.isFinite(value)
  ? "Sem dado" : value.toLocaleString("pt-BR", { maximumFractionDigits: 6 });

const AREA_ZOOM_DRAG_THRESHOLD_PX = 6;

type Marker = { timestamp: number; snapshot?: CepCursorPoint; error?: string };
type MarkerRequest = { timer?: ReturnType<typeof setTimeout>; controller: AbortController };

const formatTime = (timestamp: number) => new Date(timestamp).toLocaleString("pt-BR", {
  timeZone: APPLICATION_TIMEZONE, day: "2-digit", month: "2-digit",
  hour: "2-digit", minute: "2-digit", second: "2-digit",
});

export function CepCursorOverlay({ instance, queryId, variableId, start, end, children, onZoom }: {
  instance: ECharts | null; queryId: string; variableId: number;
  start?: string | null; end?: string | null; children: ReactNode;
  onZoom?: (start: number, end: number) => void;
}) {
  const root = useRef<HTMLDivElement>(null);
  const click = useRef<{ x: number; y: number; pointerId: number } | null>(null);
  const dragging = useRef<number | null>(null);
  const [selection, setSelection] = useState<{ left: number; width: number } | null>(null);
  const requests = useRef(new Map<number, MarkerRequest>());
  const [markers, setMarkers] = useState<Record<number, Marker>>({});
  const [, resize] = useState(0);

  const cancelRequest = (id: number) => {
    const request = requests.current.get(id);
    if (request) {
      clearTimeout(request.timer);
      request.controller.abort();
      requests.current.delete(id);
    }
  };
  const clear = () => {
    requests.current.forEach((_, id) => cancelRequest(id));
    setMarkers({});
  };
  useEffect(() => {
    clear();
    return () => { requests.current.forEach((_, id) => cancelRequest(id)); };
  }, [queryId, variableId]);
  useEffect(() => { resize(value => value + 1); }, [instance, start, end]);
  useEffect(() => {
    if (!root.current || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => resize(value => value + 1));
    observer.observe(root.current);
    return () => observer.disconnect();
  }, []);

  const bounds = () => {
    const rect = root.current?.getBoundingClientRect();
    return { width: rect?.width ?? 800, height: rect?.height || 360, left: rect?.left ?? 0, top: rect?.top ?? 0 };
  };
  const timeAt = (clientX: number) => {
    if (!start || !end) return null;
    const box = bounds();
    const x = Math.max(60, Math.min(box.width - 24, clientX - box.left));
    const converted = instance?.convertFromPixel?.({ xAxisIndex: 0 }, x);
    const timestamp = typeof converted === "number" ? converted
      : Date.parse(start) + (Date.parse(end) - Date.parse(start)) * (x - 60) / Math.max(1, box.width - 84);
    return Number.isFinite(timestamp) ? Math.max(Date.parse(start), Math.min(Date.parse(end) - 1, Math.round(timestamp))) : null;
  };
  const select = (id: number, timestamp: number, immediate = false) => {
    cancelRequest(id);
    setMarkers(current => ({ ...current, [id]: { timestamp } }));
    const controller = new AbortController();
    const request: MarkerRequest = { controller };
    requests.current.set(id, request);
    request.timer = setTimeout(async () => {
      const update = (result: Partial<Marker>) => {
        if (requests.current.get(id) !== request) return;
        requests.current.delete(id);
        setMarkers(current => ({ ...current, [id]: { timestamp, ...result } }));
      };
      try {
        const snapshot = await cepApi.getVariableCursor(queryId, variableId, new Date(timestamp).toISOString(), controller.signal);
        update({ snapshot });
      } catch {
        update({ error: "Não foi possível consultar o instante selecionado." });
      }
    }, immediate ? 0 : 120);
  };
  const remove = (id: number) => {
    cancelRequest(id);
    setMarkers(current => {
      const next = { ...current };
      delete next[id];
      return next;
    });
  };
  const dragHandlers = (id: number) => ({
    onPointerDown: (event: ReactPointerEvent<HTMLElement>) => {
      if (event.button !== 0) return;
      event.preventDefault();
      event.stopPropagation();
      root.current?.focus({ preventScroll: true });
      dragging.current = id;
      event.currentTarget.setPointerCapture?.(event.pointerId);
    },
    onPointerMove: (event: ReactPointerEvent<HTMLElement>) => {
      if (dragging.current !== id) return;
      event.stopPropagation();
      const timestamp = timeAt(event.clientX);
      if (timestamp !== null) select(id, timestamp);
    },
    onPointerUp: (event: ReactPointerEvent<HTMLElement>) => {
      if (dragging.current !== id) return;
      event.stopPropagation();
      dragging.current = null;
      event.currentTarget.releasePointerCapture?.(event.pointerId);
      const timestamp = timeAt(event.clientX);
      if (timestamp !== null) select(id, timestamp, true);
    },
    onPointerCancel: () => { dragging.current = null; },
    onLostPointerCapture: () => { dragging.current = null; },
  });

  const box = bounds();
  const entries = Object.entries(markers);
  const first = entries[0]?.[1];
  const second = entries[1]?.[1];
  const addSecond = () => {
    if (!first || !start || !end) return;
    const left = Date.parse(start);
    const right = Date.parse(end) - 1;
    const offset = Math.round((right - left) / 10);
    const origin = Math.max(left, Math.min(right, first.timestamp));
    const timestamp = origin + offset <= right ? origin + offset : Math.max(left, origin - offset);
    select(markers[0] ? 1 : 0, timestamp, true);
  };

  return (
    <div ref={root} tabIndex={0} role="group" aria-label="Gráfico CEP interativo" data-testid="cep-cursor-plot"
      style={{ position: "relative", height: 360, cursor: "crosshair" }}
      onKeyDown={event => {
        if (event.key === "Escape" && click.current) {
          click.current = null;
          setSelection(null);
          event.preventDefault();
        }
      }}
      onPointerDown={event => {
        if (event.button !== 0 || (event.target as Element).closest?.("[data-cep-marker]")) return;
        root.current?.focus({ preventScroll: true });
        const rect = bounds();
        const x = event.clientX - rect.left, y = event.clientY - rect.top;
        click.current = x >= 60 && x <= rect.width - 24 && y >= 56 && y <= rect.height - 40 ? { x: event.clientX, y: event.clientY, pointerId: event.pointerId } : null;
        if (click.current) event.currentTarget.setPointerCapture?.(event.pointerId);
      }}
      onPointerMove={event => {
        if (!click.current || click.current.pointerId !== event.pointerId || !onZoom) return;
        const rect = bounds();
        const first = click.current.x - rect.left;
        const last = Math.max(60, Math.min(rect.width - 24, event.clientX - rect.left));
        const width = Math.abs(first - last);
        setSelection(width >= AREA_ZOOM_DRAG_THRESHOLD_PX ? { left: Math.min(first, last), width } : null);
      }}
      onPointerUp={event => {
        const candidate = click.current;
        if (!candidate || candidate.pointerId !== event.pointerId || dragging.current !== null) return;
        click.current = null;
        setSelection(null);
        if (Math.abs(event.clientX - candidate.x) >= AREA_ZOOM_DRAG_THRESHOLD_PX && start && end && onZoom) {
          const rect = bounds();
          const startMs = Date.parse(start);
          const endMs = Date.parse(end);
          const toTime = (x: number) => {
            const ratio = (x - rect.left - 60) / Math.max(1, rect.width - 84);
            return Math.round(startMs + (endMs - startMs) * Math.max(0, Math.min(1, ratio)));
          };
          const left = toTime(Math.min(candidate.x, event.clientX));
          const right = toTime(Math.max(candidate.x, event.clientX));
          if (left < right) onZoom(left, right);
          return;
        }
        if (Math.hypot(event.clientX - candidate.x, event.clientY - candidate.y) >= AREA_ZOOM_DRAG_THRESHOLD_PX) return;
        const timestamp = timeAt(event.clientX);
        if (timestamp !== null && !second) select(markers[1] ? 1 : 0, timestamp, true);
      }}
      onPointerCancel={() => { click.current = null; setSelection(null); }}
      onLostPointerCapture={() => { click.current = null; setSelection(null); }}>
      {children}
      {first && (
        <div data-cep-marker="true" className="position-absolute d-inline-flex flex-wrap align-items-center gap-2 bg-white border rounded shadow-sm px-2 small"
          style={{ top: 5, left: 16, zIndex: 18 }}>
          <span><strong>Marcador</strong> {formatTime(first.timestamp)}</span>
          {second ? <span><strong>M2</strong> {formatTime(second.timestamp)} · <strong>Δt</strong> {((Math.abs(second.timestamp - first.timestamp)) / 1000).toLocaleString("pt-BR")} s</span>
            : <button type="button" className="btn btn-sm btn-outline-secondary py-0" onClick={addSecond}>+ 2º Marcador</button>}
          <button type="button" className="btn btn-sm btn-outline-danger py-0" onClick={clear}>Limpar</button>
        </div>
      )}
      {selection && <div aria-hidden="true" style={{
        position: "absolute", top: 56, bottom: 40, ...selection,
        backgroundColor: "rgba(13, 110, 253, 0.30)", border: "3px solid #084298",
        pointerEvents: "none", zIndex: 17,
      }} />}
      {entries.map(([key, { timestamp, snapshot, error }]) => {
        if (!start || !end || timestamp < Date.parse(start) || timestamp >= Date.parse(end)) return null;
        const id = Number(key);
        const converted = instance?.convertToPixel?.({ xAxisIndex: 0 }, timestamp);
        const pixel = typeof converted === "number" && Number.isFinite(converted) ? converted
          : 60 + (timestamp - Date.parse(start)) / Math.max(1, Date.parse(end) - Date.parse(start)) * Math.max(1, box.width - 84);
        const x = Math.max(60, Math.min(box.width - 24, pixel));
        const panelWidth = Math.min(250, Math.max(180, box.width - 8));
        const panelLeft = id === 1 && x >= panelWidth + 12 ? x - panelWidth - 8 : x + 8;
        return <div key={key}>
          <div aria-hidden="true" style={{ position: "absolute", left: x - 1, top: 56, bottom: 40, borderLeft: id === 0 ? "1px solid #222" : "1px dashed #555", pointerEvents: "none", zIndex: 15 }} />
          <button type="button" data-cep-marker="true" aria-label={id === 0 ? "Arrastar marcador temporal" : "Arrastar segundo marcador temporal"} {...dragHandlers(id)}
            style={{ position: "absolute", left: x - 9, top: 56, width: 18, height: 20, padding: 0, border: 0, background: "#084298", color: "white", borderRadius: 3, cursor: "ew-resize", zIndex: 15, touchAction: "none" }}>
            ↔
          </button>
          <div data-cep-marker="true" className="bg-white border rounded shadow-sm p-2 small" role="status" aria-live="polite"
            style={{ position: "absolute", left: Math.max(4, Math.min(box.width - panelWidth - 4, panelLeft)), top: id === 0 ? 78 : 180, width: panelWidth, zIndex: 16, pointerEvents: "none" }}>
            <div className="d-flex justify-content-between align-items-center">
              <strong {...dragHandlers(id)} style={{ cursor: "ew-resize", touchAction: "none", pointerEvents: "auto" }} aria-label="Arrastar painel do marcador">{formatTime(timestamp)}</strong>
              <button type="button" className="btn-close" style={{ pointerEvents: "auto" }} aria-label="Remover marcador" onClick={() => remove(id)} />
            </div>
            {error ? <div className="text-danger">{error}</div> : snapshot ? <>
              <div><strong>Variável:</strong> {formatValue(snapshot.value)}</div>
              <div><strong>Limite inferior:</strong> {formatValue(snapshot.lower_limit)}</div>
              <div><strong>Limite superior:</strong> {formatValue(snapshot.upper_limit)}</div>
              <div title={snapshot.um_message ?? snapshot.um_tag_name ?? undefined}><strong>UM:</strong> {snapshot.um ?? (snapshot.um_status === "not_configured" ? "Não configurada" : "Sem dado")}</div>
              <div className="text-muted">
                {Date.parse(snapshot.timestamp) < Date.parse(snapshot.requested_timestamp)
                  ? `Último evento registrado: ${new Date(snapshot.timestamp).toLocaleString("pt-BR", { timeZone: APPLICATION_TIMEZONE })}`
                  : "Leitura no instante selecionado."}
              </div>
            </> : <div>Consultando instante...</div>}
          </div>
        </div>;
      })}
    </div>
  );
}
