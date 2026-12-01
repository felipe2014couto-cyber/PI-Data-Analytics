import { FormEvent, useEffect, useState } from "react";
import { Link, useInRouterContext } from "react-router-dom";
import { Alert, Badge, Button, Card, Form, Modal, Spinner, Table } from "react-bootstrap";
import { equipmentsApi, sectionsApi, sipDatabaseTagsApi } from "../api";
import { RowLimitSelector } from "../components/RowLimitSelector";
import type { Equipment, Section, SipDatabaseTag, SipDatabaseTagCreate, SipTableValidationResult } from "../types";

const emptyForm: SipDatabaseTagCreate = {
  equipment_id: 0,
  section_id: null,
  name: "",
  description: "",
  sql_text: "",
  date_column: null,
  default_row_limit: 500,
  active: true,
};

function errorMessage(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}

function formatCellPreview(value: unknown): string {
  if (value === null || value === undefined || value === "") return "—";
  return String(value);
}

export function DatabaseTagsPage() {
  const inRouter = useInRouterContext();
  const [tables, setTables] = useState<SipDatabaseTag[]>([]);
  const [equipments, setEquipments] = useState<Equipment[]>([]);
  const [sections, setSections] = useState<Section[]>([]);
  const [editingId, setEditingId] = useState<number | null>(null);
  const [form, setForm] = useState<SipDatabaseTagCreate>(emptyForm);
  const [rowLimitValid, setRowLimitValid] = useState<number | null>(500);
  const [validation, setValidation] = useState<SipTableValidationResult | null>(null);
  const [detectedColumns, setDetectedColumns] = useState<string[]>([]);
  const [showModal, setShowModal] = useState(false);
  const [validating, setValidating] = useState(false);
  const [saving, setSaving] = useState(false);
  const [pageError, setPageError] = useState("");
  const [modalError, setModalError] = useState("");

  const load = async () => {
    const [nextTables, eq, sec] = await Promise.all([
      sipDatabaseTagsApi.list(),
      equipmentsApi.list({ page: 1, page_size: 200 }),
      sectionsApi.list({ page: 1, page_size: 200 }),
    ]);
    setTables(nextTables);
    setEquipments(eq.items);
    setSections(sec.items);
  };

  useEffect(() => {
    void load().catch(() => setPageError("Não foi possível carregar as Tabelas de Banco."));
  }, []);

  const openModal = (table?: SipDatabaseTag) => {
    setEditingId(table?.id ?? null);
    const nextLimit = table?.default_row_limit || 500;
    setRowLimitValid(nextLimit);
    setForm(
      table
        ? {
            equipment_id: table.equipment_id,
            section_id: table.section_id,
            variable_type_id: table.variable_type_id ?? null,
            name: table.name,
            description: table.description ?? "",
            sql_text: table.sql_text,
            value_column: table.value_column ?? null,
            date_column: table.date_column ?? null,
            default_row_limit: nextLimit,
            active: table.active,
          }
        : emptyForm,
    );
    setDetectedColumns(table?.columns ?? []);
    setValidation(null);
    setModalError("");
    setShowModal(true);
  };

  const handleValidate = async () => {
    if (!form.sql_text.trim()) return;
    setValidating(true);
    setModalError("");
    try {
      const result = await sipDatabaseTagsApi.validate({
        sql_text: form.sql_text,
        date_column: form.date_column || null,
        preview_limit: 5,
      });
      setValidation(result);
      if (result.valid) {
        setDetectedColumns(result.columns);
        if (
          form.date_column &&
          !result.columns.some((col) => col.toUpperCase() === form.date_column?.toUpperCase())
        ) {
          setForm((prev) => ({ ...prev, date_column: null }));
        }
      }
    } catch (reason) {
      setValidation(null);
      setModalError(errorMessage(reason));
    } finally {
      setValidating(false);
    }
  };

  const handleSave = async (event: FormEvent) => {
    event.preventDefault();
    setSaving(true);
    setModalError("");
    try {
      const payload: SipDatabaseTagCreate = {
        ...form,
        name: form.name.trim(),
        description: (form.description ?? "").trim() || null,
        date_column: form.date_column || null,
      };
      if (editingId) {
        await sipDatabaseTagsApi.update(editingId, payload);
      } else {
        await sipDatabaseTagsApi.create(payload);
      }
      setShowModal(false);
      await load();
    } catch (reason) {
      setModalError(errorMessage(reason));
    } finally {
      setSaving(false);
    }
  };

  const handleRemove = async (table: SipDatabaseTag) => {
    if (!window.confirm(`Excluir a Tabela de Banco "${table.name}"?`)) return;
    setPageError("");
    try {
      await sipDatabaseTagsApi.remove(table.id);
      await load();
    } catch (reason) {
      setPageError(errorMessage(reason));
    }
  };

  const equipmentSections = sections.filter((item) => item.equipment_id === form.equipment_id);
  const availableDateColumns =
    form.date_column && !detectedColumns.includes(form.date_column)
      ? [form.date_column, ...detectedColumns]
      : detectedColumns;

  return (
    <>
      <div className="d-flex justify-content-between align-items-center mb-3">
        <div>
          <h1 className="h4 mb-1">Tabelas de Banco</h1>
          <div className="text-muted small">
            Consultas SQL somente leitura no banco SIP, vinculadas a equipamento ou seção para análise em{" "}
            <strong>Análises → Tabelas</strong>.
          </div>
        </div>
        <Button onClick={() => openModal()}>+ Nova Tabela</Button>
      </div>

      {pageError && !showModal && <Alert variant="danger">{pageError}</Alert>}

      <Card className="piad-card">
        <Card.Body>
          <Table responsive hover size="sm" className="align-middle mb-0">
            <thead>
              <tr>
                <th>Nome</th>
                <th>Equipamento</th>
                <th>Seção</th>
                <th>Colunas</th>
                <th>Período / Data</th>
                <th>Limite padrão</th>
                <th>Status</th>
                <th className="text-end">Ações</th>
              </tr>
            </thead>
            <tbody>
              {tables.map((table) => {
                const eqName = equipments.find((item) => item.id === table.equipment_id)?.name ?? table.equipment_id;
                const secName = table.section_id
                  ? sections.find((item) => item.id === table.section_id)?.name ?? table.section_id
                  : "Equipamento inteiro";
                const viewUrl = `/analises/tabelas?tableId=${table.id}`;
                return (
                  <tr key={table.id}>
                    <td>
                      <div className="fw-semibold">{table.name}</div>
                      {table.description ? <div className="text-muted small">{table.description}</div> : null}
                    </td>
                    <td>{eqName}</td>
                    <td>{secName}</td>
                    <td>
                      {table.columns.length > 0 ? (
                        <span title={table.columns.join(", ")}>
                          <Badge bg="light" text="dark" className="border">
                            {table.columns.length} {table.columns.length === 1 ? "coluna" : "colunas"}
                          </Badge>
                        </span>
                      ) : table.value_column ? (
                        <Badge bg="light" text="dark" className="border">
                          {table.value_column}
                        </Badge>
                      ) : (
                        <span className="text-muted">—</span>
                      )}
                    </td>
                    <td>
                      {table.date_column ? (
                        <Badge bg="info" text="dark">
                          {table.date_column}
                        </Badge>
                      ) : table.uses_period_binds ? (
                        <Badge bg="secondary">:sip_start / :sip_end</Badge>
                      ) : (
                        <span className="text-muted small">Sem filtro de data</span>
                      )}
                    </td>
                    <td>{(table.default_row_limit || 500).toLocaleString("pt-BR")} linhas</td>
                    <td>
                      <Badge bg={table.active ? "success" : "secondary"}>
                        {table.active ? "Ativa" : "Inativa"}
                      </Badge>
                    </td>
                    <td className="text-end text-nowrap">
                      {table.active ? (
                        inRouter ? (
                          <Link className="btn btn-sm btn-outline-primary me-1" to={viewUrl}>
                            Ver dados
                          </Link>
                        ) : (
                          <a className="btn btn-sm btn-outline-primary me-1" href={viewUrl}>
                            Ver dados
                          </a>
                        )
                      ) : null}
                      <Button size="sm" variant="outline-secondary" className="me-1" onClick={() => openModal(table)}>
                        Editar
                      </Button>
                      <Button size="sm" variant="outline-danger" onClick={() => void handleRemove(table)}>
                        Excluir
                      </Button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </Table>
          {tables.length === 0 && <div className="text-muted py-3">Nenhuma Tabela de Banco cadastrada.</div>}
        </Card.Body>
      </Card>

      <Modal show={showModal} onHide={() => setShowModal(false)} size="lg">
        <Form onSubmit={(event) => void handleSave(event)}>
          <Modal.Header closeButton>
            <Modal.Title>{editingId ? "Editar" : "Nova"} Tabela de Banco SIP</Modal.Title>
          </Modal.Header>
          <Modal.Body>
            {modalError && <Alert variant="danger">{modalError}</Alert>}
            <div className="row g-3">
              <Form.Group className="col-md-6" controlId="db-table-equipment">
                <Form.Label>Equipamento</Form.Label>
                <Form.Select
                  required
                  value={form.equipment_id || ""}
                  onChange={(e) => setForm({ ...form, equipment_id: Number(e.target.value), section_id: null })}
                >
                  <option value="">Selecione...</option>
                  {equipments.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.name}
                    </option>
                  ))}
                </Form.Select>
              </Form.Group>

              <Form.Group className="col-md-6" controlId="db-table-section">
                <Form.Label>Seção (opcional)</Form.Label>
                <Form.Select
                  value={form.section_id ?? ""}
                  onChange={(e) => setForm({ ...form, section_id: e.target.value ? Number(e.target.value) : null })}
                >
                  <option value="">Equipamento inteiro</option>
                  {equipmentSections.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.name}
                    </option>
                  ))}
                </Form.Select>
              </Form.Group>

              <Form.Group className="col-md-6" controlId="db-table-name">
                <Form.Label>Nome da Tabela</Form.Label>
                <Form.Control
                  required
                  maxLength={128}
                  placeholder="Ex.: Paradas do Forno"
                  value={form.name}
                  onChange={(e) => setForm({ ...form, name: e.target.value })}
                />
              </Form.Group>

              <Form.Group className="col-md-6" controlId="db-table-description">
                <Form.Label>Descrição (opcional)</Form.Label>
                <Form.Control
                  maxLength={500}
                  placeholder="Breve descrição para ajudar na análise"
                  value={form.description ?? ""}
                  onChange={(e) => setForm({ ...form, description: e.target.value })}
                />
              </Form.Group>

              <Form.Group className="col-12" controlId="db-table-sql">
                <div className="d-flex justify-content-between align-items-center mb-1">
                  <Form.Label className="mb-0">SQL de leitura (SELECT)</Form.Label>
                  <Badge bg="light" text="dark" className="border">
                    Somente leitura (SET TRANSACTION READ ONLY)
                  </Badge>
                </div>
                <Form.Control
                  as="textarea"
                  rows={7}
                  required
                  className="font-monospace small"
                  placeholder="SELECT COL1, COL2, DTH_EVENTO FROM TABELA_SIP ORDER BY DTH_EVENTO DESC"
                  value={form.sql_text}
                  onChange={(e) => {
                    setForm({ ...form, sql_text: e.target.value });
                    setValidation(null);
                  }}
                />
                <Form.Text>
                  Apenas comandos <code>SELECT</code> / <code>WITH</code> são permitidos. Escrita, DDL e procedimentos são
                  bloqueados automaticamente. Opcionalmente use <code>:sip_start</code> e <code>:sip_end</code> para
                  filtrar datas dentro do SQL.
                </Form.Text>
              </Form.Group>

              <div className="col-12 d-flex align-items-center gap-2">
                <Button
                  type="button"
                  variant="outline-primary"
                  disabled={validating || saving || !form.sql_text.trim()}
                  onClick={() => void handleValidate()}
                >
                  {validating ? (
                    <>
                      <Spinner size="sm" className="me-2" />
                      Validando SQL...
                    </>
                  ) : (
                    "Validar SQL"
                  )}
                </Button>
                <span className="text-muted small">
                  Executa validação de leitura no SIP (<code>ROWNUM &lt;= 5</code>) e exibe erros exatos ou colunas
                  detectadas.
                </span>
              </div>

              {validation ? (
                <div className="col-12">
                  {validation.valid ? (
                    <Alert variant="success" className="mb-0">
                      <div className="d-flex justify-content-between align-items-center flex-wrap gap-2 mb-2">
                        <strong>
                          SQL válido em modo somente leitura ({validation.columns.length}{" "}
                          {validation.columns.length === 1 ? "coluna" : "colunas"} detectadas)
                        </strong>
                        <span className="small text-muted">{validation.duration_ms} ms</span>
                      </div>
                      <div className="d-flex flex-wrap gap-1 mb-2">
                        {validation.columns.map((col) => (
                          <Badge key={col} bg="light" text="dark" className="border">
                            {col}
                          </Badge>
                        ))}
                      </div>
                      {validation.preview_rows.length > 0 ? (
                        <div className="bg-white rounded border p-2 mt-2" style={{ maxHeight: 210, overflow: "auto" }}>
                          <div className="small text-muted mb-1">
                            Prévia ({validation.preview_rows.length}{" "}
                            {validation.preview_rows.length === 1 ? "linha" : "linhas"} de amostra):
                          </div>
                          <Table size="sm" bordered responsive className="mb-0 small">
                            <thead>
                              <tr>
                                {validation.columns.map((col) => (
                                  <th key={col} className="text-nowrap">
                                    {col}
                                  </th>
                                ))}
                              </tr>
                            </thead>
                            <tbody>
                              {validation.preview_rows.map((row, idx) => (
                                <tr key={idx}>
                                  {validation.columns.map((col) => (
                                    <td key={col} className="text-nowrap">
                                      {formatCellPreview(row[col])}
                                    </td>
                                  ))}
                                </tr>
                              ))}
                            </tbody>
                          </Table>
                        </div>
                      ) : (
                        <div className="small text-muted">
                          Nenhuma linha retornada na amostra atual (estrutura das colunas validada).
                        </div>
                      )}
                    </Alert>
                  ) : (
                    <Alert variant="danger" className="mb-0">
                      <strong>Erro na validação do SQL:</strong> {validation.error}
                    </Alert>
                  )}
                </div>
              ) : null}

              <Form.Group className="col-md-6" controlId="db-table-date-col">
                <Form.Label>Coluna de Data/Hora (opcional)</Form.Label>
                <Form.Select
                  value={form.date_column ?? ""}
                  onChange={(e) => setForm({ ...form, date_column: e.target.value || null })}
                >
                  <option value="">Nenhuma (sem filtro de período)</option>
                  {availableDateColumns.map((col) => (
                    <option key={col} value={col}>
                      {col}
                    </option>
                  ))}
                </Form.Select>
                <Form.Text>
                  Clique em <strong>Validar SQL</strong> para listar as colunas disponíveis para filtro de período.
                </Form.Text>
              </Form.Group>

              <div className="col-md-6">
                <RowLimitSelector
                  id="db-table-row-limit"
                  label="Limite padrão de linhas"
                  value={rowLimitValid}
                  customAriaLabel="Limite padrão personalizado"
                  helperText="Máximo permitido: 5.000 linhas por consulta (timeout 30s)."
                  onChange={(next) => {
                    setRowLimitValid(next);
                    if (next !== null) {
                      setForm((prev) => ({ ...prev, default_row_limit: next }));
                    }
                  }}
                />
              </div>

              <div className="col-12">
                <Form.Check
                  type="switch"
                  id="db-table-active"
                  label="Ativa (visível em Análises → Tabelas)"
                  checked={form.active}
                  onChange={(e) => setForm({ ...form, active: e.target.checked })}
                />
              </div>
            </div>
          </Modal.Body>
          <Modal.Footer>
            <Button variant="outline-secondary" onClick={() => setShowModal(false)}>
              Cancelar
            </Button>
            <Button type="submit" disabled={saving || validating || rowLimitValid === null}>
              {saving ? "Salvando..." : "Salvar"}
            </Button>
          </Modal.Footer>
        </Form>
      </Modal>
    </>
  );
}
