import { useEffect, useId, useRef, useState } from "react";
import type { ClipboardEvent } from "react";
import { Alert, Button, Form, Modal, Table } from "react-bootstrap";

import { equipmentsApi, piTagsApi, sectionsApi, variableTypesApi } from "../api";
import type { Equipment, PiTag, Section, SectionAnalysisTagInput, SectionCreate, SectionUpdate, VariableType } from "../types";
import { parseSheetPaste } from "./PiTagSheet";
import { ResizableSheetDialog } from "./ResizableSheetDialog";

const columns = ["Equipamento", "Código", "Nome", "Descrição", "Status", "Largura", "UM", "Espessura", "Tipo de aço"];
const tagFields = ["width_tag_id", "um_tag_id", "thickness_tag_id", "steel_type_tag_id"] as const;
const normalize = (value: string) => value.trim().toUpperCase();
const errorText = (error: unknown) => error instanceof Error ? error.message : "Falha ao salvar.";

interface Row {
  key: number;
  original?: Section;
  cells: string[];
  analysisTags: SectionAnalysisTagInput[];
  feedback?: { success: boolean; message: string };
}

function toCells(section: Section, equipmentById: Map<number, string>, tagById: Map<number, string>) {
  return [
    equipmentById.get(section.equipment_id) ?? String(section.equipment_id),
    section.code, section.name, section.description ?? "", section.active ? "Ativo" : "Inativo",
    ...tagFields.map(field => {
      const id = section[field];
      return id == null ? "" : tagById.get(id) ?? String(id);
    }),
  ];
}

async function listAll<T>(list: (page: number) => Promise<{ items: T[]; pages: number }>) {
  const first = await list(1);
  const items = [...first.items];
  for (let page = 2; page <= first.pages; page += 1) items.push(...(await list(page)).items);
  return items;
}

export function SectionSheetModal({ equipmentFilter, onClose, onSaved }: {
  equipmentFilter: string;
  onClose: () => void;
  onSaved: (count: number) => void;
}) {
  const listId = useId();
  const grid = useRef<HTMLDivElement>(null);
  const focusNewRow = useRef<number | null>(null);
  const [rows, setRows] = useState<Row[]>([]);
  const [equipments, setEquipments] = useState<Equipment[]>([]);
  const [tags, setTags] = useState<PiTag[]>([]);
  const [types, setTypes] = useState<VariableType[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [tagRowKey, setTagRowKey] = useState<number | null>(null);
  const [expanded, setExpanded] = useState<number | null>(null);
  const equipmentById = new Map(equipments.map(item => [item.id, item.code]));
  const tagById = new Map(tags.map(item => [item.id, item.pi_tag_name]));
  const defaultEquipment = equipmentById.get(Number(equipmentFilter)) ?? "";

  useEffect(() => {
    let current = true;
    const params = (page: number) => ({ page, page_size: 200 });
    void Promise.all([
      listAll(page => sectionsApi.list({ ...params(page), equipment_id: Number(equipmentFilter) || undefined })),
      listAll(page => equipmentsApi.list(params(page))),
      listAll(page => piTagsApi.list(params(page))),
      listAll(page => variableTypesApi.list(params(page))),
    ]).then(([sections, equipmentItems, tagItems, variableTypes]) => {
      if (!current) return;
      const equipmentCodes = new Map(equipmentItems.map(item => [item.id, item.code]));
      const tagNames = new Map(tagItems.map(item => [item.id, item.pi_tag_name]));
      setEquipments(equipmentItems);
      setTags(tagItems);
      setTypes(variableTypes);
      setRows([...sections.map(section => ({
        key: section.id, original: section, cells: toCells(section, equipmentCodes, tagNames),
        analysisTags: section.analysis_tags ?? [],
      })), blank(-1, equipmentCodes.get(Number(equipmentFilter)) ?? "")]);
    }).catch(reason => {
      if (current) { setError(errorText(reason)); setLoadFailed(true); }
    }).finally(() => { if (current) setLoading(false); });
    return () => { current = false; };
  }, [equipmentFilter]);

  const blank = (key: number, equipment = defaultEquipment): Row => ({
    key, cells: [equipment, ...columns.slice(1).map(() => "")], analysisTags: [],
  });
  const nextKey = (entries: Row[]) => entries.reduce((key, row) => Math.min(key, row.key), 0) - 1;
  useEffect(() => {
    if (focusNewRow.current === null) return;
    grid.current?.querySelector<HTMLElement>(`[data-new-row="${focusNewRow.current}"]`)?.focus();
    focusNewRow.current = null;
  }, [rows]);
  const change = (row: Row, patch: Partial<Row>) => setRows(current =>
    current.map(item => item.key === row.key ? { ...item, feedback: undefined, ...patch } : item),
  );
  const paste = (event: ClipboardEvent, rowIndex: number, col: number) => {
    const text = event.clipboardData.getData("text/plain");
    if (!/[\t\r\n]/.test(text)) return;
    event.preventDefault();
    try {
      const block = parseSheetPaste(text);
      if (col === 0 && block[0]?.length === columns.length
        && block[0].every((value, index) => normalize(value) === normalize(columns[index]))) block.shift();
      if (block.some(line => col + line.length > columns.length)) throw new Error("A colagem ultrapassa as colunas da planilha.");
      setRows(current => {
        const next = [...current];
        let key = nextKey(next);
        block.forEach((values, offset) => {
          const index = rowIndex + offset;
          const row = next[index] ?? blank(key--);
          const cells = [...row.cells];
          values.forEach((value, x) => { cells[col + x] = value; });
          next[index] = { ...row, cells, feedback: undefined };
        });
        return next;
      });
      setError("");
    } catch (reason) { setError(errorText(reason)); }
  };

  const originalCells = (row: Row) => row.original ? toCells(row.original, equipmentById, tagById) : blank(0).cells;
  const pending = rows.filter(row => row.cells.some((cell, col) => cell.trim() !== originalCells(row)[col])
    || (row.original?.analysis_tags ? row.analysisTags !== row.original.analysis_tags : row.analysisTags.length > 0));
  const resolveEquipment = (value: string) => equipments.find(item =>
    normalize(item.code) === normalize(value) || String(item.id) === value.trim(),
  );
  const scopedTags = (row: Row, equipmentId?: number) => tags.filter(tag => tag.active
    && tag.equipment_id === equipmentId && (tag.section_id == null || tag.section_id === row.original?.id));
  const focusedRow = rows.find(row => row.key === tagRowKey);
  const suggestions = focusedRow ? scopedTags(focusedRow, resolveEquipment(focusedRow.cells[0])?.id) : [];
  const save = async () => {
    setBusy(true);
    setError("");
    let saved = 0;
    try {
      for (const row of pending) {
        try {
          const [equipmentCode, code, name, description, status] = row.cells.map(cell => cell.trim());
          const equipment = resolveEquipment(equipmentCode);
          if (!equipment || !code || !name) throw new Error("Preencha equipamento, código e nome.");
          const statusValue = normalize(status);
          if ((!status && row.original) || (status && !["ATIVO", "INATIVO", "TRUE", "FALSE", "1", "0"].includes(statusValue))) {
            throw new Error("Use Ativo ou Inativo para o status.");
          }
          const baseline = originalCells(row);
          const payload: SectionCreate = { equipment_id: equipment.id, code, name };
          const patch: SectionUpdate = {};
          if (row.analysisTags.some(tag => tag.pi_tag_id <= 0)) throw new Error("Selecione as tags de análise adicionais.");
          if (equipmentCode !== baseline[0]) patch.equipment_id = equipment.id;
          if (code !== baseline[1]) patch.code = code;
          if (name !== baseline[2]) patch.name = name;
          if (description !== baseline[3]) patch.description = description || null;
          if (status && status !== baseline[4]) patch.active = ["ATIVO", "TRUE", "1"].includes(statusValue);
          const availableTags = scopedTags(row, equipment.id);
          tagFields.forEach((field, position) => {
            const index = position + 5;
            const value = row.cells[index].trim();
            if (value === baseline[index]) return;
            const matches = availableTags.filter(tag => normalize(tag.pi_tag_name) === normalize(value) || String(tag.id) === value);
            if (value && matches.length !== 1) throw new Error(`${columns[index]}: informe uma tag PI válida para esta seção ou seu ID.`);
            patch[field] = matches[0]?.id ?? null;
          });
          if (row.analysisTags !== row.original?.analysis_tags && (row.original?.analysis_tags?.length || row.analysisTags.length)) {
            patch.analysis_tags = row.analysisTags.map(({ variable_type_id, pi_tag_id, filter_type }) => ({
              variable_type_id, pi_tag_id, filter_type,
            }));
          }
          const result = row.original ? await sectionsApi.update(row.original.id, patch) : await sectionsApi.create({ ...payload, ...patch });
          const original = { ...result, analysis_tags: result.analysis_tags ?? [] };
          change(row, {
            original, cells: toCells(original, equipmentById, tagById), analysisTags: original.analysis_tags,
            feedback: { success: true, message: "Salva" },
          });
          saved += 1;
        } catch (reason) {
          change(row, { feedback: { success: false, message: errorText(reason) } });
        }
      }
      if (saved) onSaved(saved);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal show onHide={busy ? undefined : onClose} backdrop="static" keyboard={!busy} dialogAs={ResizableSheetDialog}>
      <Modal.Header closeButton={!busy}><Modal.Title>Editar seções em planilha</Modal.Title></Modal.Header>
      <Modal.Body>
        <p className="small mb-2">Edite as seções exibidas ou adicione linhas para cadastrar novas. Cole células do Excel a partir da coluna correspondente. Informe o código do equipamento e o nome PI ou ID da tag.</p>
        {error && <Alert variant="danger">{error}</Alert>}
        {loading ? <p role="status">Carregando seções e tags…</p> : !loadFailed && <>
          <div className="mb-2">
            <Button size="sm" variant="outline-secondary" disabled={busy} onClick={() => {
              const key = nextKey(rows);
              focusNewRow.current = key;
              setRows([...rows, ...Array.from({ length: 10 }, (_, index) => blank(key - index))]);
            }}>Adicionar 10 linhas</Button>
            <span className="small ms-2">{pending.length} com alterações</span>
          </div>
          <datalist id={`${listId}-equipments`}>{equipments.map(item => <option key={item.id} value={item.code} />)}</datalist>
          <datalist id={`${listId}-status`}><option value="Ativo" /><option value="Inativo" /></datalist>
          <datalist id={`${listId}-tags`}>
            {suggestions.map(tag => <option key={tag.id} value={tag.pi_tag_name}>{tag.display_name}</option>)}
          </datalist>
          <div className="pi-tag-sheet-grid" ref={grid}>
            <Table size="sm" bordered className="mb-0">
              <thead className="table-light sticky-top"><tr>{columns.map(label => <th key={label}>{label}</th>)}<th>Outras tags</th></tr></thead>
              {rows.map((row, index) => {
                const equipment = resolveEquipment(row.cells[0]);
                const options = expanded === row.key ? scopedTags(row, equipment?.id) : [];
                return <tbody key={row.key}>
                  <tr className={row.feedback ? row.feedback.success ? "table-success" : "table-danger" : undefined}>
                    {row.cells.map((cell, col) => <td key={col} className="p-0">
                      <Form.Control size="sm" className="rounded-0 border-0" aria-label={`${columns[col]}, linha ${index + 1}`}
                        value={cell} title={cell} disabled={busy} data-new-row={col === 0 ? row.key : undefined}
                        list={col === 0 ? `${listId}-equipments` : col === 4 ? `${listId}-status` : col >= 5 ? `${listId}-tags` : undefined}
                        onFocus={col >= 5 ? () => setTagRowKey(row.key) : undefined}
                        onChange={event => change(row, { cells: row.cells.map((value, position) => position === col ? event.target.value : value) })}
                        onPaste={event => paste(event, index, col)} />
                    </td>)}
                    <td><Button size="sm" variant="outline-secondary" disabled={busy} aria-expanded={expanded === row.key}
                      onClick={() => setExpanded(expanded === row.key ? null : row.key)}>Tags ({row.analysisTags.length})</Button></td>
                  </tr>
                  {row.feedback && <tr><td colSpan={columns.length + 1} className={row.feedback.success ? "text-success" : "text-danger"}>
                    Linha {index + 1} · {row.feedback.message}
                  </td></tr>}
                  {expanded === row.key && <tr><td colSpan={columns.length + 1}>
                    {row.analysisTags.map(item => <div key={item.variable_type_id} className="d-flex flex-wrap align-items-center gap-2 mb-2">
                      <span>{types.find(type => type.id === item.variable_type_id)?.name ?? item.variable_type_id}</span>
                      <Form.Select size="sm" className="w-auto" aria-label="Tag PI adicional" disabled={busy} value={item.pi_tag_id}
                        onChange={event => change(row, { analysisTags: row.analysisTags.map(entry => entry === item ? { ...entry, pi_tag_id: Number(event.target.value) } : entry) })}>
                        <option value={0}>Selecione a tag</option>
                        {!options.some(tag => tag.id === item.pi_tag_id) && item.pi_tag_id !== 0 && <option value={item.pi_tag_id}>{tagById.get(item.pi_tag_id) ?? item.pi_tag_id}</option>}
                        {options.filter(tag => tag.variable_type_id === item.variable_type_id).map(tag => <option key={tag.id} value={tag.id}>{tag.pi_tag_name}</option>)}
                      </Form.Select>
                      <Form.Select size="sm" className="w-auto" aria-label="Tipo de filtro" disabled={busy} value={item.filter_type ?? "SELECTION"}
                        onChange={event => change(row, { analysisTags: row.analysisTags.map(entry => entry === item ? { ...entry, filter_type: event.target.value as SectionAnalysisTagInput["filter_type"] } : entry) })}>
                        <option value="SELECTION">Seleção</option><option value="TEXT">Digitável</option>
                        <option value="MIN_MAX" disabled={types.find(type => type.id === item.variable_type_id)?.filter_data_type !== "REAL"}>Valor mínimo / máximo</option>
                      </Form.Select>
                      <Button size="sm" variant="outline-danger" disabled={busy}
                        onClick={() => change(row, { analysisTags: row.analysisTags.filter(entry => entry !== item) })}>Remover tag</Button>
                    </div>)}
                    <Form.Select size="sm" className="w-auto" aria-label="Adicionar tag por tipo de variável" value="" disabled={busy}
                      onChange={event => change(row, { analysisTags: [...row.analysisTags, { variable_type_id: Number(event.target.value), pi_tag_id: 0, filter_type: "SELECTION" }] })}>
                      <option value="">Adicionar tag de análise</option>
                      {types.filter(type => type.active && !row.analysisTags.some(item => item.variable_type_id === type.id))
                        .map(type => <option key={type.id} value={type.id}>{type.name}</option>)}
                    </Form.Select>
                  </td></tr>}
                </tbody>;
              })}
            </Table>
          </div>
        </>}
      </Modal.Body>
      <Modal.Footer>
        <Button variant="outline-secondary" onClick={onClose} disabled={busy}>Fechar</Button>
        <Button onClick={() => void save()} disabled={busy || loading || !pending.length}>
          {busy ? "Salvando…" : `Salvar alterações (${pending.length})`}
        </Button>
      </Modal.Footer>
    </Modal>
  );
}
