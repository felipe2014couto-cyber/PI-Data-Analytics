import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Alert, Badge, Button, Form, Spinner, Table } from "react-bootstrap";
import { equipmentsApi, sectionsApi, sipDatabaseTagsApi } from "../api";
import { RowLimitSelector } from "./RowLimitSelector";
import type { Equipment, Section, SipDatabaseTag, SipTableRowsResult } from "../types";
import { compareCells, formatCellValue } from "../utils/tableFormat";

export type DashboardTableConfig = {
  equipmentId: number;
  sectionFilter: string;
  tableId: number;
  tableName: string;
  rowLimit: number | null;
  columns: string[];
  followDashboardPeriod: boolean;
};

export const emptyDashboardTableConfig: DashboardTableConfig = {
  equipmentId: 0,
  sectionFilter: "all",
  tableId: 0,
  tableName: "",
  rowLimit: 500,
  columns: [],
  followDashboardPeriod: false,
};

export function isValidDashboardTableConfig(config?: DashboardTableConfig | null): config is DashboardTableConfig {
  return Boolean(
    config &&
      config.equipmentId > 0 &&
      config.tableId > 0 &&
      config.rowLimit !== null &&
      Number.isInteger(config.rowLimit) &&
      config.rowLimit >= 1 &&
      config.rowLimit <= 5000 &&
      config.columns.length > 0,
  );
}

function isAbortError(reason: unknown): boolean {
  return reason instanceof DOMException
    ? reason.name === "AbortError"
    : reason instanceof Error && reason.name === "AbortError";
}

function errorMessage(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}

export function DashboardTableFields({
  value,
  onChange,
  defaultEquipmentId,
}: {
  value: DashboardTableConfig;
  onChange: (value: DashboardTableConfig) => void;
  defaultEquipmentId?: number;
}) {
  const [tables, setTables] = useState<SipDatabaseTag[]>([]);
  const [equipments, setEquipments] = useState<Equipment[]>([]);
  const [sections, setSections] = useState<Section[]>([]);
  const [resolvedColumnsByTable, setResolvedColumnsByTable] = useState<Record<number, string[]>>({});
  const [columnSearch, setColumnSearch] = useState("");
  const [loadingCatalog, setLoadingCatalog] = useState(true);
  const [loadingColumns, setLoadingColumns] = useState(false);
  const [error, setError] = useState("");

  const valueRef = useRef(value);
  valueRef.current = value;
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const columnsAbortRef = useRef<AbortController | null>(null);
  const selectAllRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    let active = true;
    setLoadingCatalog(true);
    setError("");
    void Promise.all([
      sipDatabaseTagsApi.list(),
      equipmentsApi.list({ page: 1, page_size: 200 }),
      sectionsApi.list({ page: 1, page_size: 200 }),
    ])
      .then(([rawTables, eqResp, secResp]) => {
        if (!active) return;
        const activeTables = rawTables.filter((t) => t.active);
        setTables(activeTables);
        setEquipments(eqResp.items);
        setSections(secResp.items);

        if (
          valueRef.current.equipmentId === 0 &&
          defaultEquipmentId &&
          activeTables.some((t) => t.equipment_id === defaultEquipmentId)
        ) {
          onChangeRef.current({
            ...valueRef.current,
            equipmentId: defaultEquipmentId,
          });
        }
      })
      .catch(() => {
        if (active) setError("Não foi possível carregar as tabelas de banco.");
      })
      .finally(() => {
        if (active) setLoadingCatalog(false);
      });
    return () => {
      active = false;
      columnsAbortRef.current?.abort();
    };
  }, [defaultEquipmentId]);

  const availableEquipments = useMemo(() => {
    const withTables = new Set(tables.map((t) => t.equipment_id));
    const filtered = equipments.filter((eq) => withTables.has(eq.id));
    return filtered.length > 0 ? filtered : equipments;
  }, [equipments, tables]);

  const sectionOptions = useMemo(() => {
    if (!value.equipmentId) return [];
    return sections.filter((sec) => sec.equipment_id === value.equipmentId);
  }, [sections, value.equipmentId]);

  const tableOptions = useMemo(() => {
    if (!value.equipmentId) return [];
    return tables.filter((table) => {
      if (table.equipment_id !== value.equipmentId) return false;
      if (value.sectionFilter === "whole") return table.section_id === null;
      if (value.sectionFilter !== "all") return table.section_id === Number(value.sectionFilter);
      return true;
    });
  }, [tables, value.equipmentId, value.sectionFilter]);

  const selectedTable = useMemo(
    () => tables.find((t) => t.id === value.tableId) ?? null,
    [tables, value.tableId],
  );

  // Fetch metadata columns if the selected table has none cached yet.
  useEffect(() => {
    if (!selectedTable) return;
    if (selectedTable.columns.length > 0 || resolvedColumnsByTable[selectedTable.id]?.length) {
      return;
    }
    columnsAbortRef.current?.abort();
    const controller = new AbortController();
    columnsAbortRef.current = controller;
    setLoadingColumns(true);
    setError("");
    void sipDatabaseTagsApi
      .columns(selectedTable.id, controller.signal)
      .then((resp) => {
        if (controller.signal.aborted) return;
        const cols = resp.columns || [];
        setResolvedColumnsByTable((prev) => ({ ...prev, [selectedTable.id]: cols }));
        if (valueRef.current.tableId === selectedTable.id && valueRef.current.columns.length === 0) {
          onChangeRef.current({ ...valueRef.current, columns: cols });
        }
      })
      .catch((reason) => {
        if (!isAbortError(reason)) setError(errorMessage(reason));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoadingColumns(false);
      });
  }, [selectedTable, resolvedColumnsByTable]);

  const availableColumns = useMemo(() => {
    if (!selectedTable) return [];
    if (selectedTable.columns.length > 0) return selectedTable.columns;
    return resolvedColumnsByTable[selectedTable.id] ?? [];
  }, [selectedTable, resolvedColumnsByTable]);

  const filteredColumns = useMemo(() => {
    const term = columnSearch.trim().toLowerCase();
    if (!term) return availableColumns;
    return availableColumns.filter((col) => col.toLowerCase().includes(term));
  }, [availableColumns, columnSearch]);

  const allSelected =
    availableColumns.length > 0 && value.columns.length === availableColumns.length;
  const someSelected = value.columns.length > 0 && value.columns.length < availableColumns.length;

  useEffect(() => {
    if (selectAllRef.current) {
      selectAllRef.current.indeterminate = someSelected;
    }
  }, [someSelected, allSelected]);

  const handleTableSelect = (nextTableId: number) => {
    const found = tables.find((t) => t.id === nextTableId);
    setColumnSearch("");
    setError("");
    if (!found) {
      onChange({
        ...value,
        tableId: 0,
        tableName: "",
        columns: [],
        followDashboardPeriod: false,
      });
      return;
    }
    const cols = found.columns.length > 0 ? found.columns : resolvedColumnsByTable[found.id] ?? [];
    onChange({
      ...value,
      tableId: found.id,
      tableName: found.name,
      rowLimit: found.default_row_limit || 500,
      columns: cols,
      followDashboardPeriod: found.uses_period_binds || Boolean(found.date_column),
    });
  };

  return (
    <div className="row g-2">
      <Form.Group controlId="rb3-table-equipment" className="col-md-6">
        <Form.Label>Equipamento</Form.Label>
        <Form.Select
          required
          disabled={loadingCatalog}
          value={value.equipmentId || ""}
          onChange={(e) =>
            onChange({
              ...value,
              equipmentId: Number(e.target.value),
              sectionFilter: "all",
              tableId: 0,
              tableName: "",
              columns: [],
              followDashboardPeriod: false,
            })
          }
        >
          <option value="">{loadingCatalog ? "Carregando..." : "Selecione o equipamento..."}</option>
          {availableEquipments.map((eq) => (
            <option key={eq.id} value={eq.id}>
              {eq.name}
            </option>
          ))}
        </Form.Select>
      </Form.Group>

      <Form.Group controlId="rb3-table-section" className="col-md-6">
        <Form.Label>Seção (opcional)</Form.Label>
        <Form.Select
          disabled={!value.equipmentId}
          value={value.sectionFilter}
          onChange={(e) => {
            const nextSec = e.target.value;
            const stillMatches = tables.some(
              (t) =>
                t.id === value.tableId &&
                t.equipment_id === value.equipmentId &&
                (nextSec === "all" ||
                  (nextSec === "whole" ? t.section_id === null : t.section_id === Number(nextSec))),
            );
            onChange({
              ...value,
              sectionFilter: nextSec,
              ...(stillMatches ? {} : { tableId: 0, tableName: "", columns: [], followDashboardPeriod: false }),
            });
          }}
        >
          <option value="all">Todas as seções</option>
          <option value="whole">Equipamento inteiro</option>
          {sectionOptions.map((sec) => (
            <option key={sec.id} value={String(sec.id)}>
              {sec.name}
            </option>
          ))}
        </Form.Select>
      </Form.Group>

      <Form.Group controlId="rb3-table-select" className="col-md-8">
        <Form.Label>Tabela cadastrada</Form.Label>
        <Form.Select
          required
          disabled={!value.equipmentId || tableOptions.length === 0}
          value={value.tableId || ""}
          onChange={(e) => handleTableSelect(Number(e.target.value))}
        >
          <option value="">
            {!value.equipmentId
              ? "Selecione primeiro o equipamento..."
              : tableOptions.length === 0
                ? "Nenhuma tabela disponível"
                : "Selecione a tabela..."}
          </option>
          {tableOptions.map((table) => {
            const secName = table.section_id
              ? sections.find((s) => s.id === table.section_id)?.name ?? table.section_id
              : "Equipamento inteiro";
            return (
              <option key={table.id} value={table.id}>
                {table.name} ({secName})
              </option>
            );
          })}
        </Form.Select>
      </Form.Group>

      <div className="col-md-4">
        <RowLimitSelector
          id="rb3-table-limit"
          label="Número de linhas"
          value={value.rowLimit}
          disabled={!selectedTable}
          customAriaLabel="Número de linhas personalizado"
          onChange={(rowLimit) => onChange({ ...value, rowLimit })}
        />
      </div>

      {selectedTable && (selectedTable.date_column || selectedTable.uses_period_binds) ? (
        <div className="col-12">
          <Form.Check
            type="switch"
            id="rb3-table-follow-period"
            label={`Seguir período do painel (${selectedTable.date_column || ":sip_start / :sip_end"})`}
            checked={value.followDashboardPeriod}
            onChange={(e) => onChange({ ...value, followDashboardPeriod: e.target.checked })}
          />
        </div>
      ) : null}

      {selectedTable ? (
        <div className="col-12 mt-1">
          <div className="d-flex justify-content-between align-items-center flex-wrap gap-2 mb-2">
            <div className="d-flex align-items-center gap-2">
              <Form.Label className="mb-0 fw-semibold">Colunas para exibir</Form.Label>
              <Badge bg="light" text="dark" className="border">
                {value.columns.length} de {availableColumns.length}
              </Badge>
            </div>
            <Form.Control
              size="sm"
              style={{ maxWidth: 210 }}
              placeholder="Filtrar colunas..."
              value={columnSearch}
              onChange={(e) => setColumnSearch(e.target.value)}
              disabled={loadingColumns || availableColumns.length === 0}
            />
          </div>

          {loadingColumns ? (
            <div className="border rounded p-2 text-muted small d-flex align-items-center gap-2">
              <Spinner size="sm" /> Carregando colunas...
            </div>
          ) : availableColumns.length === 0 ? (
            <div className="border rounded p-2 text-muted small">Nenhuma coluna encontrada.</div>
          ) : (
            <div className="border rounded p-2 bg-light-subtle">
              <div className="border-bottom pb-2 mb-2">
                <Form.Check
                  ref={selectAllRef}
                  type="checkbox"
                  id="rb3-table-select-all-cols"
                  className="fw-semibold"
                  label="Selecionar todas"
                  checked={allSelected}
                  onChange={() =>
                    onChange({
                      ...value,
                      columns: allSelected ? [] : [...availableColumns],
                    })
                  }
                />
              </div>
              <div className="row g-2" style={{ maxHeight: 210, overflowY: "auto", overflowX: "hidden" }}>
                {filteredColumns.length === 0 ? (
                  <div className="col-12 text-muted small py-1">Nenhuma coluna corresponde à busca.</div>
                ) : (
                  filteredColumns.map((col) => (
                    <div key={col} className="col-md-6">
                      <Form.Check
                        type="checkbox"
                        id={`rb3-table-col-${col}`}
                        className="small text-break"
                        label={col}
                        checked={value.columns.includes(col)}
                        onChange={() => {
                          const exists = value.columns.includes(col);
                          const nextSet = new Set(
                            exists ? value.columns.filter((c) => c !== col) : [...value.columns, col],
                          );
                          onChange({
                            ...value,
                            columns: availableColumns.filter((c) => nextSet.has(c)),
                          });
                        }}
                      />
                    </div>
                  ))
                )}
              </div>
            </div>
          )}
        </div>
      ) : null}

      {error ? (
        <div className="col-12">
          <p role="alert" className="text-danger small mb-0">
            {error}
          </p>
        </div>
      ) : null}
    </div>
  );
}

export function DashboardTableView({
  config,
  start,
  end,
  height,
  refreshTick = 0,
}: {
  config: DashboardTableConfig;
  start?: string;
  end?: string;
  height: number;
  refreshTick?: number;
}) {
  const [result, setResult] = useState<SipTableRowsResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [sortCol, setSortCol] = useState<string | null>(null);
  const [sortDir, setSortDir] = useState<"asc" | "desc">("asc");
  const abortRef = useRef<AbortController | null>(null);
  const lastRefreshTickRef = useRef(0);

  const periodStart = config.followDashboardPeriod ? start : undefined;
  const periodEnd = config.followDashboardPeriod ? end : undefined;

  const loadRows = useCallback(
    async (refresh: boolean) => {
      if (!config.tableId) return;
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      setLoading(true);
      setError("");
      try {
        const data = await sipDatabaseTagsApi.rows(
          config.tableId,
          {
            limit: config.rowLimit ?? 500,
            start_time: periodStart,
            end_time: periodEnd,
            refresh,
          },
          controller.signal,
        );
        if (!controller.signal.aborted) {
          setResult(data);
        }
      } catch (reason) {
        if (!isAbortError(reason)) {
          setError(errorMessage(reason));
        }
      } finally {
        if (!controller.signal.aborted) {
          setLoading(false);
        }
      }
    },
    [config.tableId, config.rowLimit, periodStart, periodEnd],
  );

  useEffect(() => {
    const isTickRefresh = refreshTick > 0 && refreshTick !== lastRefreshTickRef.current;
    lastRefreshTickRef.current = refreshTick;
    void loadRows(isTickRefresh);
    return () => abortRef.current?.abort();
  }, [loadRows, refreshTick]);

  const visibleColumns = useMemo(() => {
    if (!result) return config.columns;
    const available = new Set(result.columns);
    const chosen = config.columns.filter((col) => available.has(col));
    return chosen.length > 0 ? chosen : result.columns;
  }, [result, config.columns]);

  const sortedRows = useMemo(() => {
    if (!result) return [];
    if (!sortCol) return result.rows;
    const factor = sortDir === "asc" ? 1 : -1;
    return [...result.rows].sort((left, right) => factor * compareCells(left[sortCol], right[sortCol]));
  }, [result, sortCol, sortDir]);

  if (error) {
    return (
      <Alert variant="danger" className="mb-0 py-2 small">
        {error}
      </Alert>
    );
  }

  if (loading && !result) {
    return (
      <div className="d-flex align-items-center justify-content-center gap-2 text-muted small py-3">
        <Spinner size="sm" /> Carregando tabela...
      </div>
    );
  }

  if (!result) {
    return <div className="text-muted small">Sem dados para exibir.</div>;
  }

  return (
    <div className="d-flex flex-column gap-1" style={{ minHeight: 0 }}>
      <div className="d-flex justify-content-between align-items-center flex-wrap gap-1 small">
        <div className="d-flex align-items-center flex-wrap gap-1">
          <Badge bg="secondary">
            {result.row_count.toLocaleString("pt-BR")} {result.row_count === 1 ? "linha" : "linhas"}
          </Badge>
          {result.truncated ? (
            <Badge bg="warning" text="dark">
              Limitado a {result.limit.toLocaleString("pt-BR")}
            </Badge>
          ) : null}
          <span className="text-muted">{result.duration_ms} ms</span>
        </div>
        <Button
          size="sm"
          variant="outline-secondary"
          className="py-0 px-2"
          style={{ fontSize: "0.75rem" }}
          disabled={loading}
          onClick={() => void loadRows(true)}
        >
          {loading ? "..." : "Atualizar"}
        </Button>
      </div>

      {sortedRows.length === 0 ? (
        <div className="text-muted small py-2">Nenhum registro retornado.</div>
      ) : (
        <div className="table-responsive" style={{ maxHeight: Math.max(90, height - 34), overflow: "auto" }}>
          <Table hover bordered size="sm" className="align-middle mb-0" style={{ fontSize: "0.78rem" }}>
            <thead className="table-light" style={{ position: "sticky", top: 0, zIndex: 1 }}>
              <tr>
                {visibleColumns.map((col) => {
                  const isSorted = sortCol === col;
                  return (
                    <th key={col} className="text-nowrap user-select-none" title="Clique para ordenar">
                      <button
                        type="button"
                        className="btn btn-link btn-sm p-0 border-0 text-decoration-none text-reset fw-semibold"
                        onClick={() => {
                          if (sortCol === col) {
                            setSortDir((prev) => (prev === "asc" ? "desc" : "asc"));
                          } else {
                            setSortCol(col);
                            setSortDir("asc");
                          }
                        }}
                      >
                        {col} <span className="text-muted">{isSorted ? (sortDir === "asc" ? "▲" : "▼") : "↕"}</span>
                      </button>
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody>
              {sortedRows.map((row, idx) => (
                <tr key={idx}>
                  {visibleColumns.map((col) => (
                    <td key={col} className="text-nowrap">
                      {formatCellValue(row[col])}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </Table>
        </div>
      )}
    </div>
  );
}
