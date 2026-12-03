import { useEffect, useMemo, useState } from "react";
import { Modal, Form, Button, Table, OverlayTrigger, Tooltip } from "react-bootstrap";

import { equipmentsApi, piTagsApi } from "../api";
import type { Equipment, EquipmentCreate, EquipmentDependenciesResponse, EquipmentUpdate, PiTag } from "../types";
import { ActiveBadge } from "../components/ActiveBadge";
import { CascadeDeleteModal } from "../components/CascadeDeleteModal";
import { EmptyState } from "../components/EmptyState";
import { ErrorAlert } from "../components/ErrorAlert";
import { FeedbackAlert } from "../components/FeedbackAlert";
import { LoadingState } from "../components/LoadingState";
import { PageHeader } from "../components/PageHeader";
import { Pagination } from "../components/Pagination";
import { formatDateTime } from "../utils/format";

const PAGE_SIZE = 10;

interface FormState {
  code: string;
  name: string;
  description: string;
  active: boolean;
  cep_operating_tag_id: string;
  cep_operating_operator: NonNullable<Equipment["cep_operating_operator"]> | "";
  cep_operating_value: string;
  cep_um_exclusions: string;
}

const EMPTY_FORM: FormState = { code: "", name: "", description: "", active: true, cep_operating_tag_id: "", cep_operating_operator: "", cep_operating_value: "", cep_um_exclusions: "" };

export function EquipmentsPage() {
  const [items, setItems] = useState<Equipment[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>(null);
  const [search, setSearch] = useState("");
  const [activeFilter, setActiveFilter] = useState<"all" | "true" | "false">("all");
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);
  const [pages, setPages] = useState(0);
  const [showFormModal, setShowFormModal] = useState(false);
  const [editing, setEditing] = useState<Equipment | null>(null);
  const [form, setForm] = useState<FormState>(EMPTY_FORM);
  const [formError, setFormError] = useState<unknown>(null);
  const [submitting, setSubmitting] = useState(false);
  const [successMessage, setSuccessMessage] = useState<string>("");
  const [confirmDelete, setConfirmDelete] = useState<Equipment | null>(null);
  const [deleteDependencies, setDeleteDependencies] = useState<EquipmentDependenciesResponse | null>(null);
  const [loadingDependencies, setLoadingDependencies] = useState(false);
  const [deleteError, setDeleteError] = useState<unknown>(null);
  const [deleting, setDeleting] = useState(false);

  const activeParam = useMemo<boolean | undefined>(() => {
    if (activeFilter === "all") return undefined;
    return activeFilter === "true";
  }, [activeFilter]);

  const loadList = async () => {
    setLoading(true);
    setError(null);
    try {
      const response = await equipmentsApi.list({
        page,
        page_size: PAGE_SIZE,
        search: search || undefined,
        active: activeParam,
      });
      setItems(response.items ?? []);
      setTotal(response.total ?? 0);
      setPages(response.pages ?? 0);
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadList();
  }, [page]);

  useEffect(() => {
    setPage(1);
  }, [search, activeFilter]);

  useEffect(() => {
    void loadList();
  }, [search, activeParam]);

  const openCreate = () => {
    setEditing(null);
    setForm(EMPTY_FORM);
    setFormError(null);
    setShowFormModal(true);
  };

  const [piTags, setPiTags] = useState<PiTag[]>([]);
  const [tagDraft, setTagDraft] = useState<string | null>(null);
  const selectedTag = piTags.find(tag => String(tag.id) === form.cep_operating_tag_id);
  const tagOptions = piTags.filter(tag => tag.active && tag.equipment_id === editing?.id);
  const tagOptionValue = (tag: PiTag) => tagOptions.some(other => other.id !== tag.id && other.pi_tag_name === tag.pi_tag_name)
    ? `${tag.pi_tag_name} · ${tag.pi_server} (#${tag.id})`
    : tag.pi_tag_name;
  const updateTag = (value: string) => {
    const tag = tagOptions.find(option => tagOptionValue(option) === value);
    if (value && !tag) {
      setTagDraft(value);
      return;
    }
    setTagDraft(null);
    const tagId = tag ? String(tag.id) : "";
    setForm(previous => previous.cep_operating_tag_id === tagId ? previous : {
      ...previous,
      cep_operating_tag_id: tagId,
      cep_operating_operator: tag ? (tag.data_type === "NUMERIC" ? "gt" : "eq") : "",
      cep_operating_value: "",
    });
  };

  useEffect(() => {
    if (!showFormModal || !editing) return;
    let current = true;
    setPiTags([]);
    const loadTags = async () => {
      const query = { equipment_id: editing.id, page_size: 200, active: true };
      const first = await piTagsApi.list({ ...query, page: 1 });
      const tags = [...first.items];
      for (let page = 2; page <= first.pages; page += 1) {
        tags.push(...(await piTagsApi.list({ ...query, page })).items);
      }
      if (current) setPiTags(tags);
    };
    void loadTags().catch(error => { if (current) setFormError(error); });
    return () => { current = false; };
  }, [showFormModal, editing]);

  const openEdit = (item: Equipment) => {
    setEditing(item);
    setTagDraft(null);
    setForm({
      code: item.code,
      name: item.name,
      description: item.description ?? "",
      active: item.active,
      cep_operating_tag_id: String(item.cep_operating_tag_id ?? ""),
      cep_operating_operator: item.cep_operating_operator ?? "",
      cep_operating_value: item.cep_operating_value ?? "",
      cep_um_exclusions: item.cep_um_exclusions ?? "",
    });
    setFormError(null);
    setShowFormModal(true);
  };

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSubmitting(true);
    setFormError(null);
    try {
      if (editing && tagDraft !== null) throw new Error("Selecione uma das sugestões de tag.");
      const payload = {
        code: form.code.trim(),
        name: form.name.trim(),
        description: form.description.trim() || null,
        active: form.active,
        cep_um_exclusions: form.cep_um_exclusions.trim() || null,
      } satisfies EquipmentCreate;
      if (editing) {
        const update: EquipmentUpdate = {
          code: form.code.trim(),
          name: form.name.trim(),
          description: form.description.trim() || null,
          active: form.active,
          cep_um_exclusions: form.cep_um_exclusions.trim() || null,
          ...(form.cep_operating_tag_id !== String(editing.cep_operating_tag_id ?? "")
            || form.cep_operating_operator !== (editing.cep_operating_operator ?? "")
            || form.cep_operating_value !== (editing.cep_operating_value ?? "")
            ? {
                cep_operating_tag_id: form.cep_operating_tag_id ? Number(form.cep_operating_tag_id) : null,
                cep_operating_operator: form.cep_operating_operator || null,
                cep_operating_value: form.cep_operating_tag_id ? form.cep_operating_value : null,
              }
            : {}),
        };
        const saved = await equipmentsApi.update(editing.id, update);
        if ("cep_operating_tag_id" in update && (
          saved.cep_operating_tag_id !== update.cep_operating_tag_id
          || saved.cep_operating_operator !== update.cep_operating_operator
          || saved.cep_operating_value !== update.cep_operating_value
        )) {
          throw new Error("A API não confirmou o salvamento da condição de funcionamento no CEP.");
        }
        setItems(current => current.map(item => item.id === saved.id ? saved : item));
        setSuccessMessage("Equipamento atualizado com sucesso.");
      } else {
        await equipmentsApi.create(payload);
        setSuccessMessage("Equipamento criado com sucesso.");
      }
      setShowFormModal(false);
      setPage(1);
      await loadList();
    } catch (err) {
      setFormError(err);
    } finally {
      setSubmitting(false);
    }
  };

  const openDeleteModal = async (equipment: Equipment) => {
    setConfirmDelete(equipment);
    setDeleteDependencies(null);
    setDeleteError(null);
    setLoadingDependencies(true);
    try {
      const deps = await equipmentsApi.dependencies(equipment.id);
      setDeleteDependencies(deps);
    } catch (err) {
      setDeleteError(err);
    } finally {
      setLoadingDependencies(false);
    }
  };

  const handleDelete = async (cascade: boolean) => {
    if (!confirmDelete) return;
    setDeleteError(null);
    setDeleting(true);
    try {
      await equipmentsApi.remove(confirmDelete.id, cascade);
      setSuccessMessage("Equipamento excluido com sucesso.");
      setConfirmDelete(null);
      setDeleteDependencies(null);
      await loadList();
    } catch (err) {
      setDeleteError(err);
    } finally {
      setDeleting(false);
    }
  };

  const toggleActive = async (item: Equipment) => {
    try {
      await equipmentsApi.update(item.id, { active: !item.active });
      setSuccessMessage(`Equipamento ${!item.active ? "ativado" : "desativado"} com sucesso.`);
      await loadList();
    } catch (err) {
      setError(err);
    }
  };

  return (
    <div data-testid="equipments-page">
      <PageHeader
        title="Equipamentos"
        subtitle="Cadastro de equipamentos industriais"
        actions={
          <Button variant="primary" className="btn-piad-primary" onClick={openCreate}>
            <i className="bi bi-plus-lg me-1" /> Novo equipamento
          </Button>
        }
      />
      <FeedbackAlert variant="success" message={successMessage} />

      <div className="piad-filter-bar">
        <div className="flex-grow-1">
          <label className="form-label" htmlFor="equipment-search">
            Buscar
          </label>
          <input
            id="equipment-search"
            className="form-control"
            placeholder="Buscar por codigo ou nome"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </div>
        <div style={{ minWidth: 180 }}>
          <label className="form-label" htmlFor="equipment-active">
            Status
          </label>
          <select
            id="equipment-active"
            className="form-select"
            value={activeFilter}
            onChange={(event) => setActiveFilter(event.target.value as "all" | "true" | "false")}
          >
            <option value="all">Todos</option>
            <option value="true">Ativos</option>
            <option value="false">Inativos</option>
          </select>
        </div>
      </div>

      <ErrorAlert error={error} onClose={() => setError(null)} />

      <div className="card piad-card piad-table-card">
        <div className="card-body">
          {loading ? (
            <LoadingState />
          ) : items.length === 0 ? (
            <EmptyState
              title="Nenhum equipamento encontrado"
              description="Cadastre um equipamento para iniciar."
              action={
                <Button variant="primary" className="btn-piad-primary" onClick={openCreate}>
                  <i className="bi bi-plus-lg me-1" /> Novo equipamento
                </Button>
              }
            />
          ) : (
            <Table responsive hover className="mb-0">
              <thead>
                <tr>
                  <th>Codigo</th>
                  <th>Nome</th>
                  <th>Descricao</th>
                  <th>Status</th>
                  <th>Atualizado em</th>
                  <th className="text-end">Acoes</th>
                </tr>
              </thead>
              <tbody>
                {items.map((item) => (
                  <tr key={item.id}>
                    <td className="fw-semibold">{item.code}</td>
                    <td>{item.name}</td>
                    <td>{item.description || "-"}</td>
                    <td>
                      <ActiveBadge active={item.active} />
                    </td>
                    <td>{formatDateTime(item.updated_at)}</td>
                    <td>
                      <div className="piad-table-actions">
                        <Button
                          variant="outline-secondary"
                          size="sm"
                          onClick={() => toggleActive(item)}
                          title={item.active ? "Desativar" : "Ativar"}
                        >
                          <i className={`bi ${item.active ? "bi-toggle-on" : "bi-toggle-off"}`} />
                        </Button>
                        <Button
                          variant="outline-primary"
                          size="sm"
                          onClick={() => openEdit(item)}
                          title="Editar"
                        >
                          <i className="bi bi-pencil" />
                        </Button>
                        <Button
                          variant="outline-danger"
                          size="sm"
                          onClick={() => void openDeleteModal(item)}
                          title="Excluir"
                        >
                          <i className="bi bi-trash" />
                        </Button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </Table>
          )}
        </div>
      </div>

      <div className="piad-pagination">
        <div className="piad-pagination__info">
          {total === 0
            ? "Nenhum registro"
            : `Exibindo ${items.length} de ${total} registro(s)`}
        </div>
        <Pagination page={page} pages={pages} pageSize={PAGE_SIZE} total={total} onPageChange={setPage} />
      </div>

      <Modal show={showFormModal} onHide={() => setShowFormModal(false)} centered backdrop="static">
        <Form onSubmit={handleSubmit}>
          <Modal.Header closeButton>
            <Modal.Title>{editing ? "Editar equipamento" : "Novo equipamento"}</Modal.Title>
          </Modal.Header>
          <Modal.Body>
            <ErrorAlert error={formError} onClose={() => setFormError(null)} />
            <Form.Group className="mb-3" controlId="equipment-code">
              <Form.Label>Codigo</Form.Label>
              <Form.Control
                value={form.code}
                onChange={(event) => setForm((prev) => ({ ...prev, code: event.target.value }))}
                required
                maxLength={64}
              />
              <Form.Text className="text-muted">O codigo sera convertido para maiusculas.</Form.Text>
            </Form.Group>
            <Form.Group className="mb-3" controlId="equipment-name">
              <Form.Label>Nome</Form.Label>
              <Form.Control
                value={form.name}
                onChange={(event) => setForm((prev) => ({ ...prev, name: event.target.value }))}
                required
                maxLength={255}
              />
            </Form.Group>
            <Form.Group className="mb-3" controlId="equipment-um-exclusions">
              <Form.Label className="d-inline-flex align-items-center gap-1">
                <span>Excluir UMs que contêm</span>
                <OverlayTrigger
                  placement="top"
                  overlay={
                    <Tooltip id="tooltip-um-exclusions-defaults">
                      Valores inválidos de sistema do PI (ex.: Bad, I/O Timeout, Timeout, Configure, Scan Off, Pt Created, Calc Failed, Comm Fail, No Data) já são ignorados por padrão e não entram nos cálculos.
                    </Tooltip>
                  }
                >
                  <i className="bi bi-info-circle text-secondary" style={{ cursor: "pointer" }} aria-label="Estados inválidos ignorados por padrão" />
                </OverlayTrigger>
              </Form.Label>
              <Form.Control value={form.cep_um_exclusions} maxLength={500} placeholder="Ex.: BOB, TIRA"
                onChange={event => setForm(prev => ({ ...prev, cep_um_exclusions: event.target.value }))} />
              <Form.Text>Separe os trechos por vírgulas. Vale para CEP, conformidade por UM e produção por turno.</Form.Text>
            </Form.Group>
            <Form.Group className="mb-3" controlId="equipment-description">
              <Form.Label>Descricao</Form.Label>
              <Form.Control
                as="textarea"
                rows={3}
                value={form.description}
                onChange={(event) => setForm((prev) => ({ ...prev, description: event.target.value }))}
                maxLength={500}
              />
            </Form.Group>
            {editing ? (
            <div className="border rounded p-3 mb-3 bg-light">
              <h6 className="mb-1">Funcionamento do equipamento no CEP</h6>
              <Form.Text className="d-block text-muted mb-3">
                Quando configurada, a análise calcula conformidade somente nos instantes em que esta condição é atendida. Sem tag, o cálculo permanece como hoje.
              </Form.Text>
              <Form.Group className="mb-3" controlId="equipment-cep-operating-tag">
                <Form.Label>Tag de estado</Form.Label>
                <Form.Control
                  autoComplete="off"
                  list="equipment-cep-tag-options"
                  placeholder="Digite o nome da tag"
                  value={tagDraft ?? (selectedTag ? tagOptionValue(selectedTag) : form.cep_operating_tag_id ? `Tag #${form.cep_operating_tag_id}` : "")}
                  onChange={event => updateTag(event.target.value)}
                />
                <datalist id="equipment-cep-tag-options">
                  {tagOptions.map(tag => <option key={tag.id} value={tagOptionValue(tag)} />)}
                </datalist>
              </Form.Group>
              {tagDraft === null && selectedTag && (() => {
                const numeric = selectedTag.data_type === "NUMERIC";
                return <div className="d-flex gap-2">
                  <Form.Select aria-label="Comparador de funcionamento" value={form.cep_operating_operator}
                    onChange={event => setForm(prev => ({ ...prev, cep_operating_operator: event.target.value as FormState["cep_operating_operator"] }))}>
                    {numeric ? <><option value="gt">Maior que</option><option value="gte">Maior ou igual</option><option value="eq">Igual</option><option value="ne">Diferente</option><option value="lt">Menor que</option><option value="lte">Menor ou igual</option></>
                      : <><option value="eq">Igual</option><option value="contains">Contém</option></>}
                  </Form.Select>
                  <Form.Control aria-label="Valor de funcionamento" value={form.cep_operating_value}
                    type={numeric ? "number" : "text"} step="any" required
                    onChange={event => setForm(prev => ({ ...prev, cep_operating_value: event.target.value }))}
                    placeholder={numeric ? "Valor numérico" : "Texto esperado"} />
                </div>;
              })()}
            </div>

            ) : <Form.Text className="d-block mb-3">Cadastre o equipamento e sua tag PI para configurar o funcionamento no CEP.</Form.Text>}
            <Form.Check
              type="switch"
              id="equipment-active"
              label="Ativo"
              checked={form.active}
              onChange={(event) => setForm((prev) => ({ ...prev, active: event.target.checked }))}
            />
          </Modal.Body>
          <Modal.Footer>
            <Button variant="outline-secondary" onClick={() => setShowFormModal(false)} disabled={submitting}>
              Cancelar
            </Button>
            <Button type="submit" variant="primary" className="btn-piad-primary" disabled={submitting}>
              {submitting ? "Salvando..." : "Salvar"}
            </Button>
          </Modal.Footer>
        </Form>
      </Modal>

      <CascadeDeleteModal
        show={Boolean(confirmDelete)}
        title="Excluir equipamento"
        targetLabel={confirmDelete?.code ?? ""}
        groups={deleteDependencies ? [
          { key: "sections", label: "Secoes", items: deleteDependencies.sections },
          { key: "cep_variables", label: "Variaveis CEP", items: deleteDependencies.cep_variables },
          { key: "pi_tags", label: "Tags PI", items: deleteDependencies.pi_tags },
          { key: "sip_sources", label: "Fontes SIP", items: deleteDependencies.sip_sources },
          { key: "sip_database_tags", label: "Tags de Banco SIP", items: deleteDependencies.sip_database_tags },
        ] : []}
        loading={loadingDependencies}
        busy={deleting}
        error={deleteError}
        onClearError={() => setDeleteError(null)}
        onConfirm={(cascade) => void handleDelete(cascade)}
        onCancel={() => {
          setConfirmDelete(null);
          setDeleteDependencies(null);
          setDeleteError(null);
        }}
      />
    </div>
  );
}
