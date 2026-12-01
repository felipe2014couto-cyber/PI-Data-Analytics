import { FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { Alert, Badge, Button, Card, Form, Modal, Spinner, Table } from "react-bootstrap";
import { equipmentsApi, sectionsApi, sipDatabaseTagsApi } from "../api";
import { RowLimitSelector } from "../components/RowLimitSelector";
import type { Equipment, Section, SipDatabaseTag, SipTableRowsResult } from "../types";
import { compareCells, csvEscape, formatCellValue } from "../utils/tableFormat";

type PeriodPreset = "none" | "24h" | "7d" | "30d" | "custom";

interface TableCardState {
  instanceId: string;
  table: SipDatabaseTag;
  rowLimit: number;
  periodPreset: PeriodPreset;
  customStart: string;
  customEnd: string;
  selectedColumns: string[];
  loading: boolean;
  error: string;
  result: SipTableRowsResult | null;
  searchTerm: string;
  sortCol: string | null;
  sortDir: "asc" | "desc";
}

function errorMessage(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}

function isAbortError(reason: unknown): boolean {
  return reason instanceof DOMException
    ? reason.name === "AbortError"
    : reason instanceof Error && reason.name === "AbortError";
}

function localInputValue(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function resolvePeriodBounds(
  table: SipDatabaseTag,
  preset: PeriodPreset,
  customStart: string,
  customEnd: string,
): { startTime?: string; endTime?: string; error?: string } {
  const supportsPeriod = Boolean(table.date_column || table.uses_period_binds);
  if (!supportsPeriod || preset === "none") {
    return {};
  }
  if (preset === "custom") {
    const startDate = new Date(customStart);
    const endDate = new Date(customEnd);
    if (Number.isNaN(startDate.getTime()) || Number.isNaN(endDate.getTime())) {
      return { error: "Informe datas válidas para o período personalizado." };
    }
    if (startDate >= endDate) {
      return { error: "A data inicial do período deve ser anterior à data final." };
    }
    return { startTime: startDate.toISOString(), endTime: endDate.toISOString() };
  }
  const now = new Date();
  const hours = preset === "24h" ? 24 : preset === "7d" ? 24 * 7 : 24 * 30;
  return {
    startTime: new Date(now.getTime() - hours * 3600 * 1000).toISOString(),
    endTime: now.toISOString(),
  };
}

export function DatabaseTablesAnalysisPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const initialTableIdParam = Number(searchParams.get("tableId") || 0) || null;

  const [tables, setTables] = useState<SipDatabaseTag[]>([]);
  const [equipments, setEquipments] = useState<Equipment[]>([]);
  const [sections, setSections] = useState<Section[]>([]);
  const [resolvedColumnsByTable, setResolvedColumnsByTable] = useState<Record<number, string[]>>({});
  const [catalogLoading, setCatalogLoading] = useState(true);
  const [catalogError, setCatalogError] = useState("");

  const [cards, setCards] = useState<TableCardState[]>([]);
  const abortControllersRef = useRef<Record<string, AbortController>>({});

  // Pop-up (Modal) state
  const [showModal, setShowModal] = useState(false);
  const [editingInstanceId, setEditingInstanceId] = useState<string | null>(null);
  const [modalEquipmentId, setModalEquipmentId] = useState<number>(0);
  const [modalSectionFilter, setModalSectionFilter] = useState<string>("all");
  const [modalTableId, setModalTableId] = useState<number>(0);
  const [modalRowLimit, setModalRowLimit] = useState<number | null>(500);
  const [modalPeriodPreset, setModalPeriodPreset] = useState<PeriodPreset>("none");
  const [modalCustomStart, setModalCustomStart] = useState<string>(() => localInputValue(new Date(Date.now() - 24 * 3600 * 1000)));
  const [modalCustomEnd, setModalCustomEnd] = useState<string>(() => localInputValue(new Date()));
  const [modalAvailableColumns, setModalAvailableColumns] = useState<string[]>([]);
  const [modalSelectedColumns, setModalSelectedColumns] = useState<string[]>([]);
  const [modalColumnSearch, setModalColumnSearch] = useState<string>("");
  const [modalColumnsLoading, setModalColumnsLoading] = useState<boolean>(false);
  const [modalError, setModalError] = useState<string>("");

  const columnsAbortRef = useRef<AbortController | null>(null);
  const selectAllRef = useRef<HTMLInputElement | null>(null);

  const loadColumnsForModal = useCallback(
    async (table: SipDatabaseTag, preselected?: string[]) => {
      columnsAbortRef.current?.abort();
      const cached = table.columns.length > 0 ? table.columns : resolvedColumnsByTable[table.id];
      if (cached && cached.length > 0) {
        setModalAvailableColumns(cached);
        setModalSelectedColumns(
          preselected ? cached.filter((col) => preselected.includes(col)) : cached,
        );
        setModalColumnsLoading(false);
        return;
      }

      const controller = new AbortController();
      columnsAbortRef.current = controller;
      setModalColumnsLoading(true);
      setModalAvailableColumns([]);
      setModalSelectedColumns([]);
      setModalError("");
      try {
        const resp = await sipDatabaseTagsApi.columns(table.id, controller.signal);
        if (controller.signal.aborted) return;
        const cols = resp.columns || [];
        setResolvedColumnsByTable((prev) => ({ ...prev, [table.id]: cols }));
        setModalAvailableColumns(cols);
        setModalSelectedColumns(
          preselected ? cols.filter((col) => preselected.includes(col)) : cols,
        );
      } catch (reason) {
        if (isAbortError(reason)) return;
        setModalError(errorMessage(reason));
      } finally {
        if (!controller.signal.aborted) {
          setModalColumnsLoading(false);
        }
      }
    },
    [resolvedColumnsByTable],
  );

  const openModalForNew = useCallback((preselectTable?: SipDatabaseTag) => {
    setEditingInstanceId(null);
    setModalError("");
    setModalColumnSearch("");
    setModalCustomStart(localInputValue(new Date(Date.now() - 24 * 3600 * 1000)));
    setModalCustomEnd(localInputValue(new Date()));

    if (preselectTable) {
      setModalEquipmentId(preselectTable.equipment_id);
      setModalSectionFilter(preselectTable.section_id === null ? "whole" : String(preselectTable.section_id));
      setModalTableId(preselectTable.id);
      setModalRowLimit(preselectTable.default_row_limit || 500);
      setModalPeriodPreset(preselectTable.uses_period_binds ? "24h" : preselectTable.date_column ? "7d" : "none");
      void loadColumnsForModal(preselectTable);
    } else {
      setModalEquipmentId(0);
      setModalSectionFilter("all");
      setModalTableId(0);
      setModalRowLimit(500);
      setModalPeriodPreset("none");
      setModalAvailableColumns([]);
      setModalSelectedColumns([]);
    }
    setShowModal(true);
  }, [loadColumnsForModal]);

  const openModalForCard = useCallback((card: TableCardState) => {
    setEditingInstanceId(card.instanceId);
    setModalError("");
    setModalColumnSearch("");
    setModalEquipmentId(card.table.equipment_id);
    setModalSectionFilter(card.table.section_id === null ? "whole" : String(card.table.section_id));
    setModalTableId(card.table.id);
    setModalRowLimit(card.rowLimit);
    setModalPeriodPreset(card.periodPreset);
    setModalCustomStart(card.customStart);
    setModalCustomEnd(card.customEnd);
    setShowModal(true);
    void loadColumnsForModal(card.table, card.selectedColumns);
  }, [loadColumnsForModal]);

  useEffect(() => {
    let active = true;
    const loadCatalog = async () => {
      setCatalogLoading(true);
      setCatalogError("");
      try {
        const [rawTables, eqResp, secResp] = await Promise.all([
          sipDatabaseTagsApi.list(),
          equipmentsApi.list({ page: 1, page_size: 200 }),
          sectionsApi.list({ page: 1, page_size: 200 }),
        ]);
        if (!active) return;
        const activeTables = rawTables.filter((item) => item.active);
        setTables(activeTables);
        setEquipments(eqResp.items);
        setSections(secResp.items);

        if (initialTableIdParam) {
          const matched = activeTables.find((item) => item.id === initialTableIdParam);
          setSearchParams({}, { replace: true });
          if (matched) {
            openModalForNew(matched);
          }
        }
      } catch (reason) {
        if (active) setCatalogError(errorMessage(reason));
      } finally {
        if (active) setCatalogLoading(false);
      }
    };
    void loadCatalog();
    return () => {
      active = false;
      columnsAbortRef.current?.abort();
      Object.values(abortControllersRef.current).forEach((controller) => controller.abort());
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Equipments that have at least one active registered table (or all equipments if none yet)
  const modalEquipments = useMemo(() => {
    const eqWithTables = new Set(tables.map((t) => t.equipment_id));
    const filtered = equipments.filter((eq) => eqWithTables.has(eq.id));
    return filtered.length > 0 ? filtered : equipments;
  }, [equipments, tables]);

  const modalSectionOptions = useMemo(() => {
    if (!modalEquipmentId) return [];
    return sections.filter((item) => item.equipment_id === modalEquipmentId);
  }, [sections, modalEquipmentId]);

  const modalTableOptions = useMemo(() => {
    if (!modalEquipmentId) return [];
    return tables.filter((table) => {
      if (table.equipment_id !== modalEquipmentId) return false;
      if (modalSectionFilter === "whole") return table.section_id === null;
      if (modalSectionFilter !== "all") return table.section_id === Number(modalSectionFilter);
      return true;
    });
  }, [tables, modalEquipmentId, modalSectionFilter]);

  const selectedModalTable = useMemo(
    () => tables.find((item) => item.id === modalTableId) ?? null,
    [tables, modalTableId],
  );

  const filteredModalColumns = useMemo(() => {
    const term = modalColumnSearch.trim().toLowerCase();
    if (!term) return modalAvailableColumns;
    return modalAvailableColumns.filter((col) => col.toLowerCase().includes(term));
  }, [modalAvailableColumns, modalColumnSearch]);

  const allColumnsSelected =
    modalAvailableColumns.length > 0 && modalSelectedColumns.length === modalAvailableColumns.length;
  const someColumnsSelected =
    modalSelectedColumns.length > 0 && modalSelectedColumns.length < modalAvailableColumns.length;

  useEffect(() => {
    if (selectAllRef.current) {
      selectAllRef.current.indeterminate = someColumnsSelected;
    }
  }, [someColumnsSelected, allColumnsSelected, showModal]);

  const handleModalEquipmentChange = (nextEqId: number) => {
    setModalEquipmentId(nextEqId);
    setModalSectionFilter("all");
    setModalTableId(0);
    setModalAvailableColumns([]);
    setModalSelectedColumns([]);
    setModalError("");
  };

  const handleModalSectionChange = (nextSection: string) => {
    setModalSectionFilter(nextSection);
    const matching = tables.filter((table) => {
      if (table.equipment_id !== modalEquipmentId) return false;
      if (nextSection === "whole") return table.section_id === null;
      if (nextSection !== "all") return table.section_id === Number(nextSection);
      return true;
    });
    if (modalTableId && !matching.some((t) => t.id === modalTableId)) {
      setModalTableId(0);
      setModalAvailableColumns([]);
      setModalSelectedColumns([]);
    }
  };

  const handleModalTableChange = (nextTableId: number) => {
    setModalTableId(nextTableId);
    setModalColumnSearch("");
    setModalError("");
    const found = tables.find((t) => t.id === nextTableId);
    if (!found) {
      setModalAvailableColumns([]);
      setModalSelectedColumns([]);
      return;
    }
    setModalRowLimit(found.default_row_limit || 500);
    setModalPeriodPreset(found.uses_period_binds ? "24h" : found.date_column ? "7d" : "none");
    void loadColumnsForModal(found);
  };

  const toggleModalColumn = (col: string) => {
    setModalSelectedColumns((prev) =>
      prev.includes(col) ? prev.filter((item) => item !== col) : [...prev, col],
    );
  };

  const toggleAllModalColumns = () => {
    setModalSelectedColumns(allColumnsSelected ? [] : [...modalAvailableColumns]);
  };

  const fetchCardRows = useCallback(async (cardConfig: TableCardState, refresh: boolean) => {
    abortControllersRef.current[cardConfig.instanceId]?.abort();
    const controller = new AbortController();
    abortControllersRef.current[cardConfig.instanceId] = controller;

    const bounds = resolvePeriodBounds(
      cardConfig.table,
      cardConfig.periodPreset,
      cardConfig.customStart,
      cardConfig.customEnd,
    );
    if (bounds.error) {
      setCards((prev) =>
        prev.map((item) =>
          item.instanceId === cardConfig.instanceId ? { ...item, loading: false, error: bounds.error! } : item,
        ),
      );
      return;
    }

    setCards((prev) =>
      prev.map((item) =>
        item.instanceId === cardConfig.instanceId ? { ...item, loading: true, error: "" } : item,
      ),
    );

    try {
      const data = await sipDatabaseTagsApi.rows(
        cardConfig.table.id,
        {
          limit: cardConfig.rowLimit,
          start_time: bounds.startTime,
          end_time: bounds.endTime,
          refresh,
        },
        controller.signal,
      );
      if (controller.signal.aborted) return;
      setCards((prev) =>
        prev.map((item) =>
          item.instanceId === cardConfig.instanceId
            ? { ...item, loading: false, error: "", result: data }
            : item,
        ),
      );
    } catch (reason) {
      if (isAbortError(reason)) return;
      setCards((prev) =>
        prev.map((item) =>
          item.instanceId === cardConfig.instanceId
            ? { ...item, loading: false, error: errorMessage(reason) }
            : item,
        ),
      );
    }
  }, []);

  const handleModalSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!selectedModalTable || modalSelectedColumns.length === 0 || modalRowLimit === null) return;

    const bounds = resolvePeriodBounds(selectedModalTable, modalPeriodPreset, modalCustomStart, modalCustomEnd);
    if (bounds.error) {
      setModalError(bounds.error);
      return;
    }

    const orderedColumns = modalAvailableColumns.filter((col) => modalSelectedColumns.includes(col));
    const instanceId = editingInstanceId ?? `${selectedModalTable.id}-${Date.now()}`;
    const existingCard = editingInstanceId ? cards.find((c) => c.instanceId === editingInstanceId) : null;

    const nextCard: TableCardState = {
      instanceId,
      table: selectedModalTable,
      rowLimit: modalRowLimit,
      periodPreset: modalPeriodPreset,
      customStart: modalCustomStart,
      customEnd: modalCustomEnd,
      selectedColumns: orderedColumns,
      loading: true,
      error: "",
      result: existingCard && existingCard.table.id === selectedModalTable.id ? existingCard.result : null,
      searchTerm: existingCard?.searchTerm ?? "",
      sortCol: existingCard?.sortCol && orderedColumns.includes(existingCard.sortCol) ? existingCard.sortCol : null,
      sortDir: existingCard?.sortDir ?? "asc",
    };

    setCards((prev) =>
      editingInstanceId
        ? prev.map((item) => (item.instanceId === editingInstanceId ? nextCard : item))
        : [nextCard, ...prev],
    );
    setShowModal(false);
    void fetchCardRows(nextCard, false);
  };

  const removeCard = (instanceId: string) => {
    abortControllersRef.current[instanceId]?.abort();
    delete abortControllersRef.current[instanceId];
    setCards((prev) => prev.filter((item) => item.instanceId !== instanceId));
  };

  const updateCardSearch = (instanceId: string, searchTerm: string) => {
    setCards((prev) => prev.map((item) => (item.instanceId === instanceId ? { ...item, searchTerm } : item)));
  };

  const toggleCardSort = (instanceId: string, col: string) => {
    setCards((prev) =>
      prev.map((item) => {
        if (item.instanceId !== instanceId) return item;
        if (item.sortCol === col) {
          return { ...item, sortDir: item.sortDir === "asc" ? "desc" : "asc" };
        }
        return { ...item, sortCol: col, sortDir: "asc" };
      }),
    );
  };

  const getFilteredAndSortedRows = (card: TableCardState): Record<string, unknown>[] => {
    if (!card.result) return [];
    const term = card.searchTerm.trim().toLowerCase();
    const cols = card.selectedColumns.length > 0 ? card.selectedColumns : card.result.columns;
    const filtered = term
      ? card.result.rows.filter((row) =>
          cols.some((col) => {
            const raw = row[col];
            return raw !== null && raw !== undefined && String(raw).toLowerCase().includes(term);
          }),
        )
      : card.result.rows;
    if (!card.sortCol) return filtered;
    const factor = card.sortDir === "asc" ? 1 : -1;
    const sortKey = card.sortCol;
    return [...filtered].sort((left, right) => factor * compareCells(left[sortKey], right[sortKey]));
  };

  const exportCardCsv = (card: TableCardState) => {
    if (!card.result || card.selectedColumns.length === 0) return;
    const rows = getFilteredAndSortedRows(card);
    const header = card.selectedColumns.map(csvEscape).join(";");
    const lines = rows.map((row) => card.selectedColumns.map((col) => csvEscape(row[col])).join(";"));
    const csvContent = `\uFEFF${[header, ...lines].join("\r\n")}`;
    const blob = new Blob([csvContent], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    const safeName = (card.table.name || "tabela-sip").replace(/[^a-zA-Z0-9_-]+/g, "_");
    link.download = `${safeName}.csv`;
    link.click();
    URL.revokeObjectURL(url);
  };

  const showModalPeriod = Boolean(
    selectedModalTable && (selectedModalTable.date_column || selectedModalTable.uses_period_binds),
  );

  return (
    <>
      <div className="d-flex justify-content-between align-items-center flex-wrap gap-2 mb-3">
        <div>
          <h1 className="h4 mb-1">Tabelas</h1>
          <div className="text-muted small">
            Monte consultas sob demanda em modo somente leitura no banco SIP selecionando equipamento, tabela,
            limite de linhas e colunas.
          </div>
        </div>
        <Button onClick={() => openModalForNew()} disabled={catalogLoading || tables.length === 0}>
          + Nova tabela
        </Button>
      </div>

      {catalogError ? <Alert variant="danger">{catalogError}</Alert> : null}

      {catalogLoading ? (
        <Card className="piad-card">
          <Card.Body className="d-flex align-items-center gap-2 text-muted">
            <Spinner size="sm" /> Carregando catálogo de tabelas...
          </Card.Body>
        </Card>
      ) : tables.length === 0 ? (
        <Card className="piad-card">
          <Card.Body className="text-muted">
            Nenhuma tabela de banco ativa está disponível para seus equipamentos. Solicite ao administrador o cadastro
            em <strong>Cadastros → Tabelas de Banco</strong>.
          </Card.Body>
        </Card>
      ) : cards.length === 0 ? (
        <Card className="piad-card">
          <Card.Body className="text-center py-5">
            <div className="h6 mb-2">Nenhuma tabela exibida ainda</div>
            <p className="text-muted small mb-3">
              Clique em <strong>+ Nova tabela</strong> para escolher o equipamento, seção (opcional), tabela, número de
              linhas e as colunas que deseja visualizar.
            </p>
            <Button onClick={() => openModalForNew()}>+ Nova tabela</Button>
          </Card.Body>
        </Card>
      ) : (
        <div className="d-flex flex-column gap-3">
          {cards.map((card) => {
            const eqName = equipments.find((e) => e.id === card.table.equipment_id)?.name ?? card.table.equipment_id;
            const secName = card.table.section_id
              ? sections.find((s) => s.id === card.table.section_id)?.name ?? card.table.section_id
              : "Equipamento inteiro";
            const displayedRows = getFilteredAndSortedRows(card);

            return (
              <Card key={card.instanceId} className="piad-card">
                <Card.Header className="bg-white d-flex justify-content-between align-items-center flex-wrap gap-2 py-2">
                  <div className="d-flex align-items-center flex-wrap gap-2">
                    <strong>{card.table.name}</strong>
                    <Badge bg="light" text="dark" className="border">
                      {eqName} / {secName}
                    </Badge>
                    <Badge bg="light" text="dark" className="border">
                      {card.selectedColumns.length} {card.selectedColumns.length === 1 ? "coluna" : "colunas"}
                    </Badge>
                    {card.result ? (
                      <>
                        <Badge bg="secondary">
                          {displayedRows.length === card.result.row_count
                            ? `${card.result.row_count.toLocaleString("pt-BR")} ${card.result.row_count === 1 ? "linha" : "linhas"}`
                            : `${displayedRows.length.toLocaleString("pt-BR")} de ${card.result.row_count.toLocaleString("pt-BR")} linhas`}
                        </Badge>
                        <Badge bg={card.result.cached ? "info" : "success"} text={card.result.cached ? "dark" : undefined}>
                          {card.result.cached ? "Cache" : "Tempo real"}
                        </Badge>
                        <span className="text-muted small">{card.result.duration_ms} ms</span>
                        <span className="text-muted small">
                          {new Date(card.result.fetched_at).toLocaleString("pt-BR")}
                        </span>
                      </>
                    ) : null}
                  </div>
                  <div className="d-flex align-items-center flex-wrap gap-2">
                    <Button size="sm" variant="outline-secondary" onClick={() => openModalForCard(card)}>
                      Configurar
                    </Button>
                    <Button
                      size="sm"
                      variant="outline-primary"
                      disabled={card.loading}
                      onClick={() => void fetchCardRows(card, true)}
                    >
                      {card.loading ? (
                        <>
                          <Spinner size="sm" className="me-1" />
                          Atualizando...
                        </>
                      ) : (
                        "Atualizar agora"
                      )}
                    </Button>
                    <Button
                      size="sm"
                      variant="outline-secondary"
                      disabled={!card.result || displayedRows.length === 0}
                      onClick={() => exportCardCsv(card)}
                    >
                      Exportar CSV
                    </Button>
                    <Button size="sm" variant="outline-danger" onClick={() => removeCard(card.instanceId)}>
                      Remover
                    </Button>
                  </div>
                </Card.Header>

                <Card.Body>
                  {card.error ? <Alert variant="danger" className="mb-3">{card.error}</Alert> : null}

                  {card.loading && !card.result ? (
                    <div className="d-flex align-items-center gap-2 text-muted py-4 justify-content-center">
                      <Spinner size="sm" /> Consultando dados no SIP...
                    </div>
                  ) : card.result ? (
                    <>
                      <div className="d-flex justify-content-between align-items-center flex-wrap gap-2 mb-2">
                        <div className="text-muted small">
                          {card.table.description ? card.table.description : null}
                        </div>
                        <Form.Control
                          size="sm"
                          style={{ maxWidth: 280 }}
                          placeholder="Filtrar nos resultados carregados..."
                          value={card.searchTerm}
                          onChange={(e) => updateCardSearch(card.instanceId, e.target.value)}
                        />
                      </div>

                      {card.result.truncated ? (
                        <Alert variant="warning" className="py-2 small">
                          Exibindo as primeiras <strong>{card.result.limit.toLocaleString("pt-BR")}</strong> linhas
                          retornadas pela consulta. Use <strong>Configurar</strong> para aplicar período ou aumentar o
                          limite (máximo 5.000).
                        </Alert>
                      ) : null}

                      {displayedRows.length === 0 ? (
                        <div className="text-muted py-3">
                          Nenhum registro encontrado para os filtros aplicados.
                        </div>
                      ) : (
                        <div className="table-responsive" style={{ maxHeight: "68vh", overflowY: "auto" }}>
                          <Table hover bordered size="sm" className="align-middle mb-0 small">
                            <thead className="table-light" style={{ position: "sticky", top: 0, zIndex: 1 }}>
                              <tr>
                                {card.selectedColumns.map((col) => {
                                  const isSorted = card.sortCol === col;
                                  return (
                                    <th
                                      key={col}
                                      role="button"
                                      className="text-nowrap user-select-none"
                                      onClick={() => toggleCardSort(card.instanceId, col)}
                                      title="Clique para ordenar"
                                    >
                                      {col}{" "}
                                      <span className="text-muted">
                                        {isSorted ? (card.sortDir === "asc" ? "▲" : "▼") : "↕"}
                                      </span>
                                    </th>
                                  );
                                })}
                              </tr>
                            </thead>
                            <tbody>
                              {displayedRows.map((row, rowIndex) => (
                                <tr key={rowIndex}>
                                  {card.selectedColumns.map((col) => (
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
                    </>
                  ) : null}
                </Card.Body>
              </Card>
            );
          })}
        </div>
      )}

      <Modal show={showModal} onHide={() => setShowModal(false)} size="lg">
        <Form onSubmit={handleModalSubmit}>
          <Modal.Header closeButton>
            <Modal.Title>{editingInstanceId ? "Configurar tabela" : "Nova tabela"}</Modal.Title>
          </Modal.Header>
          <Modal.Body>
            {modalError ? <Alert variant="danger">{modalError}</Alert> : null}

            <div className="row g-3">
              <Form.Group className="col-md-6" controlId="modal-table-equipment">
                <Form.Label>Equipamento</Form.Label>
                <Form.Select
                  required
                  value={modalEquipmentId || ""}
                  onChange={(e) => handleModalEquipmentChange(Number(e.target.value))}
                >
                  <option value="">Selecione o equipamento...</option>
                  {modalEquipments.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.name}
                    </option>
                  ))}
                </Form.Select>
              </Form.Group>

              <Form.Group className="col-md-6" controlId="modal-table-section">
                <Form.Label>Seção (opcional)</Form.Label>
                <Form.Select
                  value={modalSectionFilter}
                  disabled={!modalEquipmentId}
                  onChange={(e) => handleModalSectionChange(e.target.value)}
                >
                  <option value="all">Todas as seções</option>
                  <option value="whole">Equipamento inteiro</option>
                  {modalSectionOptions.map((item) => (
                    <option key={item.id} value={String(item.id)}>
                      {item.name}
                    </option>
                  ))}
                </Form.Select>
              </Form.Group>

              <Form.Group className="col-md-8" controlId="modal-table-name">
                <Form.Label>Nome da tabela</Form.Label>
                <Form.Select
                  required
                  value={modalTableId || ""}
                  disabled={!modalEquipmentId || modalTableOptions.length === 0}
                  onChange={(e) => handleModalTableChange(Number(e.target.value))}
                >
                  <option value="">
                    {!modalEquipmentId
                      ? "Selecione primeiro o equipamento..."
                      : modalTableOptions.length === 0
                        ? "Nenhuma tabela disponível para este filtro"
                        : "Selecione a tabela..."}
                  </option>
                  {modalTableOptions.map((table) => {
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
                  id="modal-table-limit"
                  label="Número de linhas"
                  value={modalRowLimit}
                  disabled={!selectedModalTable}
                  customAriaLabel="Número de linhas personalizado"
                  onChange={setModalRowLimit}
                />
              </div>

              {showModalPeriod ? (
                <>
                  <Form.Group className="col-md-4" controlId="modal-table-period">
                    <Form.Label>
                      Período{" "}
                      {selectedModalTable?.date_column
                        ? `(${selectedModalTable.date_column})`
                        : "(:sip_start / :sip_end)"}
                    </Form.Label>
                    <Form.Select
                      value={modalPeriodPreset}
                      onChange={(e) => setModalPeriodPreset(e.target.value as PeriodPreset)}
                    >
                      {!selectedModalTable?.uses_period_binds ? (
                        <option value="none">Sem filtro de período</option>
                      ) : null}
                      <option value="24h">Últimas 24 horas</option>
                      <option value="7d">Últimos 7 dias</option>
                      <option value="30d">Últimos 30 dias</option>
                      <option value="custom">Personalizado</option>
                    </Form.Select>
                  </Form.Group>

                  {modalPeriodPreset === "custom" ? (
                    <>
                      <Form.Group className="col-md-4" controlId="modal-table-start">
                        <Form.Label>Início</Form.Label>
                        <Form.Control
                          type="datetime-local"
                          value={modalCustomStart}
                          onChange={(e) => setModalCustomStart(e.target.value)}
                        />
                      </Form.Group>
                      <Form.Group className="col-md-4" controlId="modal-table-end">
                        <Form.Label>Fim</Form.Label>
                        <Form.Control
                          type="datetime-local"
                          value={modalCustomEnd}
                          onChange={(e) => setModalCustomEnd(e.target.value)}
                        />
                      </Form.Group>
                    </>
                  ) : null}
                </>
              ) : null}

              {selectedModalTable ? (
                <div className="col-12">
                  <div className="d-flex justify-content-between align-items-center flex-wrap gap-2 mb-2">
                    <div className="d-flex align-items-center gap-2">
                      <Form.Label className="mb-0 fw-semibold">Colunas para exibir</Form.Label>
                      <Badge bg="light" text="dark" className="border">
                        {modalSelectedColumns.length} de {modalAvailableColumns.length}
                      </Badge>
                    </div>
                    <Form.Control
                      size="sm"
                      style={{ maxWidth: 230 }}
                      placeholder="Filtrar colunas..."
                      value={modalColumnSearch}
                      onChange={(e) => setModalColumnSearch(e.target.value)}
                      disabled={modalColumnsLoading || modalAvailableColumns.length === 0}
                    />
                  </div>

                  {modalColumnsLoading ? (
                    <div className="border rounded p-3 text-muted small d-flex align-items-center gap-2">
                      <Spinner size="sm" /> Carregando colunas da tabela...
                    </div>
                  ) : modalAvailableColumns.length === 0 ? (
                    <div className="border rounded p-3 text-muted small">
                      Nenhuma coluna disponível para esta tabela.
                    </div>
                  ) : (
                    <div className="border rounded p-2 bg-light-subtle">
                      <div className="border-bottom pb-2 mb-2">
                        <Form.Check
                          ref={selectAllRef}
                          type="checkbox"
                          id="modal-select-all-columns"
                          className="fw-semibold"
                          label="Selecionar todas"
                          checked={allColumnsSelected}
                          onChange={toggleAllModalColumns}
                        />
                      </div>
                      <div
                        className="row g-2"
                        style={{ maxHeight: 240, overflowY: "auto", overflowX: "hidden" }}
                      >
                        {filteredModalColumns.length === 0 ? (
                          <div className="col-12 text-muted small py-2">
                            Nenhuma coluna corresponde à busca.
                          </div>
                        ) : (
                          filteredModalColumns.map((col) => (
                            <div key={col} className="col-md-6">
                              <Form.Check
                                type="checkbox"
                                id={`modal-col-${col}`}
                                className="small text-break"
                                label={col}
                                checked={modalSelectedColumns.includes(col)}
                                onChange={() => toggleModalColumn(col)}
                              />
                            </div>
                          ))
                        )}
                      </div>
                    </div>
                  )}
                </div>
              ) : null}
            </div>
          </Modal.Body>
          <Modal.Footer>
            <Button variant="outline-secondary" onClick={() => setShowModal(false)}>
              Cancelar
            </Button>
            <Button
              type="submit"
              disabled={
                !selectedModalTable ||
                modalColumnsLoading ||
                modalSelectedColumns.length === 0 ||
                modalRowLimit === null
              }
            >
              {editingInstanceId ? "Aplicar" : "Exibir tabela"}
            </Button>
          </Modal.Footer>
        </Form>
      </Modal>
    </>
  );
}
