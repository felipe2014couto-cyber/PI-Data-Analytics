import { useRef } from "react";
import type { KeyboardEvent } from "react";
import { Button, Table } from "react-bootstrap";
import type { PiTagCsvRowError } from "../api";

export const PI_TAG_SHEET_COLUMNS = [
  "codigo_equipamento", "codigo_secao", "codigo_tipo_variavel", "tag_pi", "nome_amigavel", "pi_server",
  "tag_limite_inferior", "tag_limite_superior", "unidade_engenharia", "tipo_dado", "descricao", "ativo",
] as const;
const CANONICAL = ["equipment_code", "section_code", "variable_type_code", "pi_tag_name", "display_name", "pi_server", "lower_limit_tag", "upper_limit_tag", "engineering_unit", "data_type", "description", "active"];
const REQUIRED = new Set([0, 2, 3, 4]);
const MAX_ROWS = 500;
export const blankSheetRow = () => PI_TAG_SHEET_COLUMNS.map(() => "");
export const initialSheetRows = () => Array.from({ length: 15 }, blankSheetRow);

export function piTagSheetCsv(rows: string[][]): string {
  let end = rows.length;
  while (end && !rows[end - 1].some(value => value.trim())) end -= 1;
  const quote = (value: string) => `"${value.replace(/"/g, '""')}"`;
  return `\ufeff${PI_TAG_SHEET_COLUMNS.join(";")}\r\n${rows.slice(0, end).map(row => row.map(quote).join(";")).join("\r\n")}\r\n`;
}

export function parseSheetPaste(text: string): string[][] {
  const separator = "\t";
  const rows: string[][] = [];
  let row: string[] = [], value = "", quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === '"' && (quoted || value === "")) {
      if (quoted && text[index + 1] === '"') { value += '"'; index += 1; }
      else quoted = !quoted;
    } else if (!quoted && char === separator) { row.push(value); value = ""; }
    else if (!quoted && (char === "\n" || char === "\r")) {
      if (char === "\r" && text[index + 1] === "\n") index += 1;
      row.push(value); rows.push(row); row = []; value = "";
    } else value += char;
  }
  if (quoted) throw new Error("A colagem contém aspas sem fechamento. Copie as células novamente.");
  row.push(value); rows.push(row);
  while (rows.length && rows[rows.length - 1].every(cell => cell === "")) rows.pop();
  return rows;
}

export function PiTagSheet({ rows, onChange, disabled, errors, onError, visibleRows, rowStates }: {
  rows: string[][]; onChange: (rows: string[][]) => void; disabled: boolean;
  errors: PiTagCsvRowError[]; onError: (message: string) => void;
  visibleRows?: Set<number>; rowStates?: Map<number, boolean>;
}) {
  const grid = useRef<HTMLDivElement>(null);
  const focusCell = (row: number, col: number) => requestAnimationFrame(() =>
    grid.current?.querySelector<HTMLInputElement>(`[data-cell="${row}:${col}"]`)?.focus());
  const keyDown = (event: KeyboardEvent<HTMLInputElement>, row: number, col: number) => {
    if (event.key !== "Enter" && event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
    event.preventDefault();
    const next = row + (event.key === "ArrowUp" || (event.key === "Enter" && event.shiftKey) ? -1 : 1);
    if (next < 0 || next >= MAX_ROWS) return;
    if (next >= rows.length) onChange([...rows, blankSheetRow()]);
    focusCell(next, col);
  };
  return <>
    <p className="small mb-2">Digite nas células ou cole um bloco do Excel/Google Sheets (com ou sem o cabeçalho). Informe códigos ou nomes de equipamento, seção e tipo de variável. Ao validar, confira o de/para: os cadastros ausentes serão criados na importação. * Campo obrigatório.</p>
    <div ref={grid} className="border rounded pi-tag-sheet-grid">
      <Table bordered size="sm" className="mb-0" aria-label="Planilha de tags PI">
        <colgroup><col style={{ width: "3%" }} />{[8, 7, 8, 11, 9, 6, 11, 11, 5, 6, 8, 4].map((width, index) => <col key={index} style={{ width: `${width}%` }} />)}<col style={{ width: "3%" }} /></colgroup>
        <thead style={{ position: "sticky", top: 0, zIndex: 2 }} className="table-light"><tr>
          <th scope="col">Linha</th>
          {PI_TAG_SHEET_COLUMNS.map((column, index) => <th scope="col" key={column}>{column}{REQUIRED.has(index) && " *"}</th>)}
          <th scope="col">Ação</th>
        </tr></thead>
        <tbody>{rows.map((row, r) => (!visibleRows || visibleRows.has(r + 2)) && <tr key={r} className={rowStates?.get(r + 2) === true ? "table-success" : rowStates?.get(r + 2) === false ? "table-danger" : undefined}>
          <th scope="row" className="table-light align-middle text-center">{r + 1}</th>
          {PI_TAG_SHEET_COLUMNS.map((column, c) => {
            const problem = errors.find(error => error.row === r + 2 && (error.column === CANONICAL[c] || error.column === column));
            return <td key={column} className="p-0"><input className={`form-control form-control-sm rounded-0 border-0${problem ? " is-invalid" : ""}`}
              aria-label={`Linha ${r + 1}, ${column}`} aria-invalid={!!problem} title={problem?.message ?? row[c] ?? ""}
              style={{ backgroundColor: "transparent" }} data-cell={`${r}:${c}`} value={row[c] ?? ""} disabled={disabled} spellCheck={false}
              placeholder={c === 5 ? "PIMS (padrão)" : c === 9 ? "NUMERIC (padrão)" : c === 11 ? "true (padrão)" : ""}
              onKeyDown={event => keyDown(event, r, c)}
              onChange={event => onChange(rows.map((item, index) => index === r ? item.map((value, index) => index === c ? event.target.value : value) : item))}
              onPaste={event => {
                event.preventDefault();
                try {
                  let pasted = parseSheetPaste(event.clipboardData.getData("text/plain"));
                  if (c === 0 && pasted[0]?.length === 12 && pasted[0].every((cell, i) => cell.replace(/^\ufeff/, "").trim().toLowerCase() === PI_TAG_SHEET_COLUMNS[i])) pasted = pasted.slice(1);
                  if (!pasted.length) return;
                  if (r + pasted.length > MAX_ROWS) throw new Error(`A planilha aceita até ${MAX_ROWS} linhas por importação.`);
                  if (pasted.some(item => c + item.length > PI_TAG_SHEET_COLUMNS.length)) throw new Error("A colagem ultrapassa as 12 colunas. Cole a partir da primeira coluna.");
                  const next = rows.map(item => [...item]);
                  while (next.length < r + pasted.length) next.push(blankSheetRow());
                  pasted.forEach((item, y) => item.forEach((value, x) => { next[r + y][c + x] = value; }));
                  onChange(next);
                } catch (error) { onError(error instanceof Error ? error.message : "Não foi possível colar as células."); }
              }} /></td>;
          })}
          <td className="align-middle pi-tag-sheet-delete"><Button size="sm" variant="outline-danger" disabled={disabled} aria-label={`Excluir linha ${r + 1}`}
            onClick={() => onChange(rows.length > 1 ? rows.filter((_, index) => index !== r) : [blankSheetRow()])}>×</Button></td>
        </tr>)}</tbody>
      </Table>
    </div>
    <div className="d-flex gap-2 align-items-center mt-2 flex-wrap">
      <Button size="sm" variant="outline-secondary" disabled={disabled || rows.length >= MAX_ROWS} onClick={() => onChange([...rows, ...Array.from({ length: Math.min(10, MAX_ROWS - rows.length) }, blankSheetRow)])}>Adicionar 10 linhas</Button>
      <Button size="sm" variant="outline-secondary" disabled={disabled} onClick={() => onChange(initialSheetRows())}>Limpar planilha</Button>
      <span className="small text-muted">{rows.filter(row => row.some(value => value.trim())).length} linhas preenchidas · máximo {MAX_ROWS}. Seção vazia: equipamento inteiro.</span>
    </div>
  </>;
}
