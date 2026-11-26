import { useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import { Alert, Button, Form, Modal, Spinner, Tab, Table, Tabs } from "react-bootstrap";

import { piTagsApi } from "../api";
import type { PiTagCsvValidationResponse, PiTagReferenceMapping } from "../api";
import { PiTagSheet, initialSheetRows, piTagSheetCsv } from "./PiTagSheet";
import { ResizableSheetDialog } from "./ResizableSheetDialog";

interface Props { mode?: "file" | "sheet"; show: boolean; onHide: () => void; onSuccess: (message: string) => void; }
interface Snapshot {
  rows: string[][]; file: File | null; validation: PiTagCsvValidationResponse | null;
  mappings: PiTagReferenceMapping[]; mappingDirty: boolean; tab: string;
}

export function PiTagCsvImportModal({ show, onHide, onSuccess, mode = "file" }: Props) {
  const sheet = mode === "sheet";
  const editorRoot = useRef<HTMLDivElement>(null);
  const [rows, setRows] = useState(initialSheetRows);
  const [file, setFile] = useState<File | null>(null);
  const [mappings, setMappings] = useState<PiTagReferenceMapping[]>([]);
  const [mappingDirty, setMappingDirty] = useState(false);
  const [validation, setValidation] = useState<PiTagCsvValidationResponse | null>(null);
  const [tab, setTab] = useState("approved");
  const [busy, setBusy] = useState<"validate" | "import" | null>(null);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");
  const history = useRef<Snapshot[]>([]);
  const redoHistory = useRef<Snapshot[]>([]);
  const [, refreshHistory] = useState(0);
  const snapshot = (): Snapshot => ({ rows, file, mappings, mappingDirty, validation, tab });
  const remember = () => {
    history.current = [...history.current.slice(-99), snapshot()];
    redoHistory.current = [];
    refreshHistory(n => n + 1);
  };
  const clearHistory = () => { history.current = []; redoHistory.current = []; refreshHistory(n => n + 1); };
  const restore = (value: Snapshot) => {
    setRows(value.rows); setFile(value.file); setMappings(value.mappings); setMappingDirty(value.mappingDirty);
    setValidation(value.validation); setTab(value.tab); setError("");
  };
  const undo = (redo = false) => {
    if (busy) return;
    const source = redo ? redoHistory.current : history.current;
    const target = redo ? history.current : redoHistory.current;
    const previous = source.pop();
    if (!previous) return;
    target.push(snapshot()); restore(previous); refreshHistory(n => n + 1);
  };
  const handleUndo = (event: KeyboardEvent) => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "z") {
      event.preventDefault(); event.stopPropagation(); undo(event.shiftKey);
    }
  };
  const close = () => {
    setRows(initialSheetRows()); setFile(null); setValidation(null); setMappings([]); setMappingDirty(false);
    setError(""); setSuccess(""); setBusy(null); setTab("approved"); clearHistory(); onHide();
  };
  const sheetFile = (next: string[][]) => next.some(row => row.some(value => value.trim()))
    ? new File([piTagSheetCsv(next)], "tags_planilha.csv", { type: "text/csv;charset=utf-8" }) : null;
  const editSheet = (next: string[][]) => {
    const active = document.activeElement instanceof HTMLInputElement ? document.activeElement : null;
    const cell = active?.dataset.cell;
    const selection = [active?.selectionStart, active?.selectionEnd];
    remember(); setRows(next); setFile(sheetFile(next)); setValidation(null); setMappingDirty(false); setError("");
    // Leaving a filtered tab after editing must preserve the caret in the full grid.
    if (cell) requestAnimationFrame(() => {
      const input = editorRoot.current?.querySelector<HTMLInputElement>(`[data-cell="${cell}"]`);
      input?.focus();
      if (selection[0] != null && selection[1] != null) input?.setSelectionRange(selection[0], selection[1]);
    });
  };
  const selectFile = (next: File | null) => {
    if (next && !/\.(csv|txt)$/i.test(next.name)) {
      setError("Selecione um arquivo com extensão .csv ou .txt."); setFile(null); setValidation(null); setMappings([]); return;
    }
    remember(); setFile(next); setValidation(null); setMappings([]); setMappingDirty(false); setError(""); setSuccess("");
  };
  const downloadTemplate = async () => {
    try {
      const blob = await piTagsApi.downloadCsvTemplate();
      const url = URL.createObjectURL(blob); const anchor = document.createElement("a");
      anchor.href = url; anchor.download = "pi_tags_template.csv"; anchor.click(); URL.revokeObjectURL(url);
    } catch (err) { setError(err instanceof Error ? err.message : "Erro ao baixar modelo."); }
  };
  const acceptValidation = (result: PiTagCsvValidationResponse, nextTab?: string) => {
    setValidation(result); setMappings(result.reference_mappings ?? []); setMappingDirty(false);
    setTab(nextTab ?? (result.valid_count > 0 ? "approved" : "pending"));
  };
  const validate = async () => {
    if (!file) return; setBusy("validate"); setError("");
    try { acceptValidation(await piTagsApi.validateCsv(file, { create_missing: true, mappings })); }
    catch (err) { setError(err instanceof Error ? err.message : "Erro ao validar CSV."); }
    finally { setBusy(null); }
  };
  const importFile = async () => {
    if (!file || !validation || !validation.valid_count || mappingDirty) return;
    setBusy("import"); setError("");
    try {
      const result = await piTagsApi.importCsv(file, { create_missing: true, mappings, valid_only: true });
      // A committed import is an undo boundary: never restore rows already saved.
      clearHistory(); onSuccess(result.message);
      if (result.skipped_count && result.remaining_csv) {
        const imported = new Set(result.imported_rows ?? []);
        const remainingRows = rows.filter((_, index) => !imported.has(index + 2));
        const nextFile = sheet ? sheetFile(remainingRows)! : new File([result.remaining_csv], "tags_pendentes.csv", { type: "text/csv;charset=utf-8" });
        if (sheet) setRows(remainingRows);
        setFile(nextFile); setValidation(null); setSuccess(result.message); setTab("pending");
        acceptValidation(await piTagsApi.validateCsv(nextFile, { create_missing: true, mappings }), "pending");
      } else close();
    } catch (err) { setError(err instanceof Error ? err.message : "Erro ao importar CSV."); }
    finally { setBusy(null); }
  };

  const invalidRows = new Set(validation?.errors.map(item => item.row) ?? []);
  const rowStates = new Map(validation?.preview.map(item => [item.row, item.valid && !invalidRows.has(item.row)]) ?? []);
  // Error rows remain visible even for older servers that truncate the preview.
  invalidRows.forEach(row => rowStates.set(row, false));
  const approvedRows = new Set([...rowStates].filter(([, valid]) => valid).map(([row]) => row));
  const pendingRows = new Set([...rowStates].filter(([, valid]) => !valid).map(([row]) => row));
  const errorTable = validation && validation.errors.length > 0 && <Table responsive={!sheet} size="sm" className={sheet ? "pi-tag-sheet-errors" : undefined}>
    <thead><tr><th>Linha</th><th>Coluna</th><th>Valor</th><th>Erro</th></tr></thead>
    <tbody>{validation.errors.map((item, index) => <tr className="table-danger" key={`${item.row}-${item.column}-${index}`}><td>{sheet && item.row >= 2 ? item.row - 1 : item.row}</td><td>{item.column ?? "—"}</td><td>{item.value ?? "—"}</td><td>{item.message}</td></tr>)}</tbody>
  </Table>;
  const renderRows = (approved: boolean) => sheet
    ? <PiTagSheet rows={rows} onChange={editSheet} disabled={busy !== null} errors={validation?.errors ?? []} onError={setError} visibleRows={approved ? approvedRows : pendingRows} rowStates={rowStates} />
    : <Table size="sm" style={{ tableLayout: "fixed", overflowWrap: "anywhere" }}>
        <thead><tr><th>Linha</th><th>Tag PI</th><th>Nome</th><th>Equipamento</th><th>Seção</th><th>Tipo de variável</th></tr></thead>
        <tbody>{validation?.preview.filter(item => (item.valid && !invalidRows.has(item.row)) === approved).map(item => <tr key={item.row} className={approved ? "table-success" : "table-danger"}><td>{item.row}</td>{["pi_tag_name", "display_name", "equipment_code", "section_code", "variable_type_code"].map(column => <td key={column}>{item.values[column] || "—"}</td>)}</tr>)}</tbody>
      </Table>;
  const dePara = mappings.length > 0 && <div className="mt-3">
    <h6>De/para dos cadastros</h6>
    <p className="small">Informe o código ou nome de destino. Cadastros existentes serão atribuídos; os ausentes serão criados ao importar as linhas aprovadas. Seção vazia mantém a tag no equipamento inteiro.</p>
    <div className="row g-3">
      {([ ["equipment_code", "Equipamentos"], ["section_code", "Seções"], ["variable_type_code", "Tipos de variável"] ] as const).map(([column, label]) => <div className="col-12 col-xl-4" key={column}>
        <h6>{label}</h6>
        <Table size="sm" bordered style={{ tableLayout: "fixed", overflowWrap: "anywhere" }}>
          <thead><tr><th>De</th><th>Para (código ou nome)</th><th style={{ width: "22%" }}>Ação</th></tr></thead>
          <tbody>{mappings.map((item, index) => {
            if (item.column !== column) return null;
            const affected = validation?.preview.filter(row => row.values[column] === item.source && (!item.equipment_code || row.values.equipment_code === item.equipment_code)) ?? [];
            const hasApproved = affected.some(row => rowStates.get(row.row));
            return <tr key={index} className={mappingDirty ? undefined : hasApproved ? "table-success" : "table-danger"}>
              <td>{item.source}{item.equipment_code && <small className="d-block text-muted">{item.equipment_code}</small>}</td>
              <td><Form.Control size="sm" aria-label={`Destino ${label}: ${item.source}${item.equipment_code ? ` (${item.equipment_code})` : ""}`} value={item.target} maxLength={64} disabled={busy !== null} onChange={event => {
                remember(); const target = event.target.value;
                setMappings(current => current.map((entry, i) => i === index ? { ...entry, target } : entry)); setMappingDirty(true);
              }} /><small>{item.name}</small></td>
              <td>{mappingDirty ? "Revalidar" : item.action === "create" ? "Criar" : "Atribuir"}</td>
            </tr>;
          })}</tbody>
        </Table>
      </div>)}
    </div>
  </div>;

  return <Modal show={show} onHide={busy ? () => {} : close} size="lg" dialogAs={sheet ? ResizableSheetDialog : undefined} backdrop={busy ? "static" : true} keyboard={!busy} centered={!sheet}>
    <Modal.Header closeButton={!busy}><Modal.Title>{sheet ? "Cadastrar tags PI por planilha" : "Importar tags PI por CSV"}</Modal.Title></Modal.Header>
    <Modal.Body ref={editorRoot} onKeyDownCapture={handleUndo}>
      <div className="d-flex gap-2 mb-2 align-items-center">
        <Button size="sm" variant="outline-secondary" disabled={busy !== null || !history.current.length} onClick={() => undo()}>Desfazer (Ctrl+Z)</Button>
        <small className="text-muted">Desfaz edição, colagem e de/para. Dados já importados permanecem cadastrados.</small>
      </div>
      {!sheet && <>
        <p>Selecione um CSV para validar as tags antes da importação. A validação não grava dados.</p>
        <Button variant="outline-secondary" className="mb-3" onClick={() => void downloadTemplate()}>Baixar modelo CSV</Button>
        <Form.Group controlId="pi-tag-csv-file">
          <Form.Label>Arquivo CSV ou texto</Form.Label>
          <Form.Control type="file" accept=".csv,.txt,text/csv,text/plain" aria-label="Arquivo CSV" disabled={busy !== null} onChange={event => selectFile((event.currentTarget as HTMLInputElement).files?.[0] ?? null)} />
          {file && <Form.Text>{file.name}</Form.Text>}
        </Form.Group>
      </>}
      {success && <Alert variant="success" className="mt-2">{success}</Alert>}
      {error && <Alert variant="danger" className="mt-2">{error}</Alert>}
      {mappingDirty && <Alert variant="info" className="mt-2">Valide novamente para conferir as alterações do de/para.</Alert>}
      {sheet && !validation && <PiTagSheet rows={rows} onChange={editSheet} disabled={busy !== null} errors={[]} onError={setError} />}
      {validation && <div className="mt-3" aria-live="polite">
        <Alert variant={validation.valid ? "success" : "warning"}>Linhas: {validation.total_rows} · Validas: {validation.valid_count} · Invalidas: {validation.invalid_count}{validation.ignored_example_rows > 0 ? ` · Exemplos ignorados: ${validation.ignored_example_rows}` : ""}
          {validation.detected_encoding && validation.detected_delimiter && <div className="small mt-1">Formato reconhecido: {validation.detected_encoding} · {validation.detected_delimiter.toUpperCase()}</div>}
          {validation.valid_count > 0 && validation.invalid_count > 0 && <div className="mt-1">Você pode importar as {validation.valid_count} linhas aprovadas agora. As {validation.invalid_count} pendentes ficam para correção.</div>}
        </Alert>
        <Tabs activeKey={tab} onSelect={key => key && setTab(key)} mountOnEnter unmountOnExit className="mb-3">
          <Tab eventKey="approved" title={<span className="text-success">✓ Aprovadas ({validation.valid_count})</span>}>
            {renderRows(true)}
          </Tab>
          <Tab eventKey="pending" title={<span className="text-danger">! Pendentes ({validation.invalid_count})</span>}>
            {errorTable}{renderRows(false)}
          </Tab>
          <Tab eventKey="mapping" title="De/para">{dePara || <p>Nenhum de/para disponível.</p>}</Tab>
        </Tabs>
      </div>}
    </Modal.Body>
    <Modal.Footer>
      <Button variant="secondary" onClick={close} disabled={busy !== null}>Cancelar</Button>
      <Button variant="outline-primary" disabled={!file || busy !== null} onClick={() => void validate()}>{busy === "validate" && <Spinner size="sm" className="me-1" />}{sheet ? "Validar planilha" : "Validar arquivo"}</Button>
      <Button variant="primary" disabled={mappingDirty || !validation?.valid_count || busy !== null} onClick={() => void importFile()}>{busy === "import" && <Spinner size="sm" className="me-1" />}{validation && validation.invalid_count > 0 && validation.valid_count > 0 ? `Importar aprovadas (${validation.valid_count})` : "Importar"}</Button>
    </Modal.Footer>
  </Modal>;
}
