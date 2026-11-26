import { useEffect, useMemo, useState } from "react";
import { Modal, Form, Button, Table } from "react-bootstrap";

import { equipmentsApi, piTagsApi, sectionsApi, sipApi, variableTypesApi } from "../api";
import { DEFAULT_PI_SERVER } from "../constants/pi";
import type {
  Equipment,
  PiConnectionStatus,
  PiTag,
  PiTagCreate,
  PiTagDataType,
  PiTagUpdate,
  PiTagValidationResult,
  Section,
  SipSource,
  SipSourceCreate,
  VariableType,
} from "../types";
import { ActiveBadge } from "../components/ActiveBadge";
import { ConfirmModal } from "../components/ConfirmModal";
import { EmptyState } from "../components/EmptyState";
import { ErrorAlert } from "../components/ErrorAlert";
import { FeedbackAlert } from "../components/FeedbackAlert";
import { LoadingState } from "../components/LoadingState";
import { PageHeader } from "../components/PageHeader";
import { PiTagCsvImportModal } from "../components/PiTagCsvImportModal";
import { Pagination } from "../components/Pagination";
import {
  PiConnectionStatusBadge,
  usePiHealth,
} from "../components/PiConnectionStatus";
import { StatusBadge } from "../components/StatusBadge";
import { WebIdDisplay } from "../components/WebIdDisplay";
import { formatDateTime } from "../utils/format";

const PAGE_SIZE = 10;

interface FormState {
  source_kind: "PI" | "SIP";
  sql_text: string;
  timestamp_column: string;
  value_column: string;
  equipment_id: string;
  section_id: string;
  variable_type_id: string;
  pi_server: string;
  pi_tag_name: string;
  lower_limit_tag: string;
  upper_limit_tag: string;
  display_name: string;
  description: string;
  engineering_unit: string;
  data_type: PiTagDataType;
  active: boolean;
}

const EMPTY_FORM: FormState = {
  source_kind: "PI",
  sql_text: "",
  timestamp_column: "",
  value_column: "",
  equipment_id: "",
  section_id: "",
  variable_type_id: "",
  pi_server: DEFAULT_PI_SERVER,
  pi_tag_name: "",
  lower_limit_tag: "",
  upper_limit_tag: "",
  display_name: "",
  description: "",
  engineering_unit: "",
  data_type: "NUMERIC",
  active: true,
};

const DATA_TYPE_OPTIONS: { value: PiTagDataType; label: string }[] = [
  { value: "NUMERIC", label: "Numerico" },
  { value: "NON_NUMERIC", label: "Nao numerico" },
];

export function PiTagsPage() {
  const [items, setItems] = useState<PiTag[]>([]);
  const [sipSources, setSipSources] = useState<SipSource[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>(null);
  const [search, setSearch] = useState("");
  const [serverFilter, setServerFilter] = useState<"all" | "PIMS" | "SIP">("all");
  const [activeFilter, setActiveFilter] = useState<"all" | "true" | "false">("all");
  const [equipmentFilter, setEquipmentFilter] = useState<string>("");
  const [sectionFilter, setSectionFilter] = useState<string>("");
  const [variableTypeFilter, setVariableTypeFilter] = useState<string>("");
  const [validationFilter, setValidationFilter] = useState<string>("");
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);
  const [pages, setPages] = useState(0);

  const [equipments, setEquipments] = useState<Equipment[]>([]);
  const [sections, setSections] = useState<Section[]>([]);
  const [variableTypes, setVariableTypes] = useState<VariableType[]>([]);

  const [showFormModal, setShowFormModal] = useState(false);
  const [showCsvImport, setShowCsvImport] = useState(false);
  const [csvImportMode, setCsvImportMode] = useState<"file" | "sheet">("file");
  const [editing, setEditing] = useState<PiTag | null>(null);
  const [editingSip, setEditingSip] = useState<SipSource | null>(null);
  const [sipColumns, setSipColumns] = useState<string[]>([]);
  const [inspectingSip, setInspectingSip] = useState(false);
  const [confirmDeleteSip, setConfirmDeleteSip] = useState<SipSource | null>(null);
  const [form, setForm] = useState<FormState>(EMPTY_FORM);
  const [formSections, setFormSections] = useState<Section[]>([]);
  const [formError, setFormError] = useState<unknown>(null);
  const [submitting, setSubmitting] = useState(false);
  const [successMessage, setSuccessMessage] = useState<string>("");

  const [confirmDelete, setConfirmDelete] = useState<PiTag | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [confirmBulkDelete, setConfirmBulkDelete] = useState(false);
  const [deleteError, setDeleteError] = useState<unknown>(null);
  const [deleteFailures, setDeleteFailures] = useState<{ id: number; message?: string }[]>([]);

  const [validatingId, setValidatingId] = useState<number | null>(null);
  const [validatingAll, setValidatingAll] = useState(false);
  const [batchSelection, setBatchSelection] = useState<Set<number>>(new Set());
  const [validationResult, setValidationResult] = useState<PiTagValidationResult | null>(null);
  const [showValidationModal, setShowValidationModal] = useState(false);

  const piHealth = usePiHealth(true);
  const piStatus: PiConnectionStatus = piHealth.health?.status ?? "not_configured";

  const activeParam = useMemo<boolean | undefined>(() => {
    if (activeFilter === "all") return undefined;
    return activeFilter === "true";
  }, [activeFilter]);

  const equipmentParam = useMemo<number | undefined>(() => {
    if (!equipmentFilter) return undefined;
    const id = Number(equipmentFilter);
    return Number.isFinite(id) ? id : undefined;
  }, [equipmentFilter]);

  const sectionParam = useMemo<number | undefined>(() => {
    if (!sectionFilter) return undefined;
    const id = Number(sectionFilter);
    return Number.isFinite(id) ? id : undefined;
  }, [sectionFilter]);

  const variableTypeParam = useMemo<number | undefined>(() => {
    if (!variableTypeFilter) return undefined;
    const id = Number(variableTypeFilter);
    return Number.isFinite(id) ? id : undefined;
  }, [variableTypeFilter]);

  const validationParam = useMemo(() => {
    if (!validationFilter) return undefined;
    return validationFilter as PiTag["validation_status"];
  }, [validationFilter]);

  const loadLookups = async () => {
    try {
      const [equipmentResp, sectionsResp, variableTypesResp] = await Promise.all([
        equipmentsApi.list({ page: 1, page_size: 200 }),
        sectionsApi.list({ page: 1, page_size: 200 }),
        variableTypesApi.list({ page: 1, page_size: 200 }),
      ]);
      setEquipments(equipmentResp.items ?? []);
      setSections(sectionsResp.items ?? []);
      setVariableTypes(variableTypesResp.items ?? []);
    } catch (err) {
      setError(err);
    }
  };

  const loadSipSources = async () => {
    try {
      setSipSources(await sipApi.list());
    } catch (err) {
      setError(err);
    }
  };

  const loadList = async (silent = false) => {
    if (!silent) setLoading(true);
    setError(null);
    try {
      const response = await piTagsApi.list({
        page,
        page_size: PAGE_SIZE,
        search: search || undefined,
        equipment_id: equipmentParam,
        section_id: sectionParam,
        variable_type_id: variableTypeParam,
        active: activeParam,
        validation_status: validationParam,
      });
      if (page > 1 && !response.items?.length) setPage(Math.max(1, response.pages ?? 1));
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
    void loadLookups();
    void loadSipSources();
  }, []);

  // Reset page to 1 when filters change, but don't trigger loadList here directly
  // to avoid double fetching with the main effect below.
  useEffect(() => {
    if (page !== 1) {
      setPage(1);
    }
  }, [search, activeFilter, equipmentFilter, sectionFilter, variableTypeFilter, validationFilter]);

  // Single effect to handle data loading based on all dependencies
  useEffect(() => {
    void loadList();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [page, search, activeParam, equipmentParam, sectionParam, variableTypeParam, validationParam]);

  const hasPendingDeletion = items.some(item => item.lifecycle_status === "DELETION_PENDING");
  useEffect(() => {
    if (!hasPendingDeletion) return;
    const timer = window.setInterval(() => { void loadList(true); }, 5000);
    return () => window.clearInterval(timer);
  }, [hasPendingDeletion, page, search, activeParam, equipmentParam, sectionParam, variableTypeParam, validationParam]);

  const activeEquipments = useMemo(
    () => equipments.filter((equipment) => equipment.active || String(equipment.id) === form.equipment_id),
    [equipments, form.equipment_id],
  );

  const activeVariableTypes = useMemo(
    () =>
      variableTypes.filter(
        (variableType) => variableType.active || String(variableType.id) === form.variable_type_id,
      ),
    [variableTypes, form.variable_type_id],
  );

  const filterSectionsByEquipment = (equipmentId: string): Section[] => {
    if (!equipmentId) {
      return [];
    }
    const id = Number(equipmentId);
    return sections.filter(
      (section) => section.equipment_id === id || String(section.id) === form.section_id,
    );
  };

  const listSectionsForFilter = useMemo(() => filterSectionsByEquipment(equipmentFilter), [
    equipmentFilter,
    sections,
    form.section_id,
  ]);

  useEffect(() => {
    if (!form.equipment_id) {
      setFormSections([]);
      return;
    }
    setFormSections(filterSectionsByEquipment(form.equipment_id));
  }, [form.equipment_id, sections]);

  const openCreate = (sourceKind: "PI" | "SIP" = "PI") => {
    setEditing(null);
    setEditingSip(null);
    setSipColumns([]);
    setForm({ ...EMPTY_FORM, source_kind: sourceKind });
    setFormSections([]);
    setFormError(null);
    setShowFormModal(true);
  };

  const openEdit = (item: PiTag) => {
    setEditingSip(null);
    setEditing(item);
    setForm({
      ...EMPTY_FORM,
      equipment_id: String(item.equipment_id),
      section_id: item.section_id === null ? "" : String(item.section_id),
      variable_type_id: String(item.variable_type_id),
      pi_server: item.pi_server,
      pi_tag_name: item.pi_tag_name,
      lower_limit_tag: item.lower_limit_tag ?? "",
      upper_limit_tag: item.upper_limit_tag ?? "",
      display_name: item.display_name,
      description: item.description ?? "",
      engineering_unit: item.engineering_unit ?? "",
      data_type: item.data_type,
      active: item.active,
    });
    setFormError(null);
    setShowFormModal(true);
  };

  const openEditSip = (item: SipSource) => {
    setEditing(null);
    setEditingSip(item);
    setSipColumns([item.timestamp_column, item.value_column]);
    setForm({
      ...EMPTY_FORM,
      source_kind: "SIP",
      equipment_id: String(item.equipment_id),
      section_id: item.section_id === null ? "" : String(item.section_id),
      variable_type_id: String(item.variable_type_id),
      display_name: item.name,
      sql_text: item.sql_text,
      timestamp_column: item.timestamp_column,
      value_column: item.value_column,
      active: item.active,
    });
    setFormError(null);
    setShowFormModal(true);
  };

  const inspectSipColumns = async () => {
    setInspectingSip(true);
    setFormError(null);
    try {
      const response = await sipApi.inspectColumns(form.sql_text);
      setSipColumns(response.columns);
      setForm((prev) => ({
        ...prev,
        timestamp_column: response.columns.includes(prev.timestamp_column) ? prev.timestamp_column : "",
        value_column: response.columns.includes(prev.value_column) ? prev.value_column : "",
      }));
    } catch (err) {
      setFormError(err);
    } finally {
      setInspectingSip(false);
    }
  };

  const handleEquipmentChange = (value: string) => {
    setForm((prev) => {
      if (prev.equipment_id === value) {
        return prev;
      }
      return { ...prev, equipment_id: value, section_id: "" };
    });
  };

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSubmitting(true);
    setFormError(null);
    try {
      const equipmentId = Number(form.equipment_id);
      const sectionId = form.section_id ? Number(form.section_id) : null;
      const variableTypeId = Number(form.variable_type_id);
      if (!Number.isFinite(equipmentId) || equipmentId <= 0) {
        throw new Error("Selecione um equipamento valido.");
      }
      if (sectionId !== null && (!Number.isFinite(sectionId) || sectionId <= 0)) {
        throw new Error("Selecione uma secao valida.");
      }
      if (!Number.isFinite(variableTypeId) || variableTypeId <= 0) {
        throw new Error("Selecione um tipo de variavel valido.");
      }
      if (form.source_kind === "SIP") {
        if (!form.timestamp_column || !form.value_column || form.timestamp_column === form.value_column) {
          throw new Error("Selecione colunas distintas de Timestamp e Value.");
        }
        const payload: SipSourceCreate = {
          equipment_id: equipmentId,
          section_id: sectionId,
          variable_type_id: variableTypeId,
          name: form.display_name.trim(),
          sql_text: form.sql_text.trim(),
          timestamp_column: form.timestamp_column,
          value_column: form.value_column,
          active: form.active,
        };
        if (editingSip) {
          await sipApi.update(editingSip.id, payload);
        } else {
          await sipApi.create(payload);
        }
        setSuccessMessage(editingSip ? "Consulta SIP atualizada." : "Consulta SIP criada.");
        await loadSipSources();
      } else if (editing) {
        const update: PiTagUpdate = {
          equipment_id: equipmentId,
          section_id: sectionId,
          variable_type_id: variableTypeId,
          pi_server: form.pi_server.trim() || DEFAULT_PI_SERVER,
          pi_tag_name: form.pi_tag_name.trim(),
          lower_limit_tag: form.lower_limit_tag.trim() || null,
          upper_limit_tag: form.upper_limit_tag.trim() || null,
          display_name: form.display_name.trim(),
          description: form.description.trim() || null,
          engineering_unit: form.engineering_unit.trim() || null,
          data_type: form.data_type,
          active: form.active,
        };
        await piTagsApi.update(editing.id, update);
        setSuccessMessage("Tag PI atualizada com sucesso.");
      } else {
        const payload: PiTagCreate = {
          equipment_id: equipmentId,
          section_id: sectionId,
          variable_type_id: variableTypeId,
          pi_server: DEFAULT_PI_SERVER,
          pi_tag_name: form.pi_tag_name.trim(),
          lower_limit_tag: form.lower_limit_tag.trim() || null,
          upper_limit_tag: form.upper_limit_tag.trim() || null,
          display_name: form.display_name.trim(),
          description: form.description.trim() || null,
          engineering_unit: form.engineering_unit.trim() || null,
          data_type: form.data_type,
          active: form.active,
        };
        await piTagsApi.create(payload);
        setSuccessMessage("Tag PI criada com sucesso.");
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

  const handleDelete = async () => {
    if (!confirmDelete) return;
    setDeleteError(null);
    setDeleting(true);
    try {
      await piTagsApi.remove(confirmDelete.id);
      setSuccessMessage(
        "Solicitacao de exclusao processada. Tags com historico no TimescaleDB sao purgadas com seguranca em segundo plano."
      );
      setBatchSelection(previous => { const next = new Set(previous); next.delete(confirmDelete.id); return next; });
      setConfirmDelete(null);
      await loadList();
    } catch (err) {
      setDeleteError(err);
    } finally {
      setDeleting(false);
    }
  };

  const handleBulkDelete = async () => {
    if (!batchSelection.size) return;
    setDeleting(true); setDeleteError(null); setDeleteFailures([]);
    try {
      const result = await piTagsApi.removeBatch(Array.from(batchSelection));
      const failed = result.results.filter(item => item.status === "failed");
      setDeleteFailures(failed);
      setBatchSelection(new Set(failed.map(item => item.id)));
      setSuccessMessage(`Exclusão: ${result.deleted_count} excluídas, ${result.pending_count} em processamento, ${result.failed_count} não excluídas.`);
      setConfirmBulkDelete(false);
      await loadList();
    } catch (err) { setDeleteError(err); }
    finally { setDeleting(false); }
  };

  const handleDeleteSip = async () => {
    if (!confirmDeleteSip) return;
    setDeleting(true);
    try {
      await sipApi.remove(confirmDeleteSip.id);
      setConfirmDeleteSip(null);
      setSuccessMessage("Consulta SIP excluída.");
      await loadSipSources();
    } catch (err) {
      setError(err);
    } finally {
      setDeleting(false);
    }
  };

  const toggleActive = async (item: PiTag) => {
    try {
      await piTagsApi.update(item.id, { active: !item.active });
      setSuccessMessage(`Tag PI ${!item.active ? "ativada" : "desativada"} com sucesso.`);
      await loadList();
    } catch (err) {
      setError(err);
    }
  };

  const validateOne = async (item: PiTag) => {
    if (piStatus === "not_configured") {
      setError({ message: "PI Web API nao configurado no backend." });
      return;
    }
    setValidatingId(item.id);
    setError(null);
    try {
      const result = await piTagsApi.validate(item.id);
      setValidationResult(result);
      setShowValidationModal(true);
      await loadList();
    } catch (err) {
      setError(err);
    } finally {
      setValidatingId(null);
    }
  };

  const validateBatch = async () => {
    if (piStatus === "not_configured") {
      setError({ message: "PI Web API nao configurado no backend." });
      return;
    }
    setValidatingAll(true);
    setError(null);
    try {
      const ids = Array.from(batchSelection);
      const result = await piTagsApi.validateBatch(ids.length > 0 ? ids : undefined);
      const summary = `Validacao concluida: ${result.valid} validas, ${result.invalid} invalidas, ${result.error} com erro.`;
      setSuccessMessage(summary);
      setBatchSelection(new Set());
      await loadList();
    } catch (err) {
      setError(err);
    } finally {
      setValidatingAll(false);
    }
  };

  useEffect(() => { setBatchSelection(new Set()); }, [search, activeFilter, equipmentFilter, sectionFilter, variableTypeFilter, validationFilter, serverFilter]);

  const toggleBatchSelection = (id: number) => {
    setBatchSelection((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        if (next.size < 500) next.add(id);
      }
      return next;
    });
  };

  const equipmentMap = useMemo(() => {
    const map = new Map<number, Equipment>();
    equipments.forEach((equipment) => map.set(equipment.id, equipment));
    return map;
  }, [equipments]);

  const sectionMap = useMemo(() => {
    const map = new Map<number, Section>();
    sections.forEach((section) => map.set(section.id, section));
    return map;
  }, [sections]);

  const variableTypeMap = useMemo(() => {
    const map = new Map<number, VariableType>();
    variableTypes.forEach((variableType) => map.set(variableType.id, variableType));
    return map;
  }, [variableTypes]);

  const visibleSipSources = useMemo(() => sipSources.filter((source) => {
    if (search && !source.name.toLocaleLowerCase().includes(search.toLocaleLowerCase())
      && !"sip".includes(search.toLocaleLowerCase())) return false;
    if (equipmentParam !== undefined && source.equipment_id !== equipmentParam) return false;
    if (sectionParam !== undefined && source.section_id !== null && source.section_id !== sectionParam) return false;
    if (variableTypeParam !== undefined && source.variable_type_id !== variableTypeParam) return false;
    if (activeParam !== undefined && source.active !== activeParam) return false;
    if (validationFilter) return false;
    return true;
  }), [sipSources, search, equipmentParam, sectionParam, variableTypeParam, activeParam, validationFilter]);

  const batchSelectionCount = batchSelection.size;
  const canValidate = piStatus === "connected" || piStatus === "unavailable";

  return (
    <div data-testid="pi-tags-page">
      <PageHeader
        title="Tags Temporais"
        subtitle="Cadastro administrativo de fontes PIMS e SIP"
        actions={
          <>
            <Button
              variant="outline-secondary"
              onClick={() => void piHealth.reload()}
              data-testid="pi-status-refresh"
            >
              <i className="bi bi-arrow-repeat me-1" /> Verificar PI
            </Button>
            <Button
              variant="outline-primary"
              onClick={() => void validateBatch()}
              disabled={!canValidate || validatingAll}
              data-testid="validate-batch"
            >
              <i className="bi bi-shield-check me-1" />{" "}
              {validatingAll
                ? "Validando..."
                : batchSelectionCount > 0
                ? `Validar ${batchSelectionCount} tag(s)`
                : "Validar todas ativas"}
            </Button>
            <Button variant="outline-primary" onClick={() => openCreate("SIP")}>
              <i className="bi bi-database me-1" /> Nova consulta SIP
            </Button>
            <Button variant="outline-primary" onClick={() => { setCsvImportMode("file"); setShowCsvImport(true); }}>
              <i className="bi bi-upload me-1" /> Importar CSV
            </Button>
            <Button variant="outline-primary" onClick={() => { setCsvImportMode("sheet"); setShowCsvImport(true); }}>
              <i className="bi bi-table me-1" /> Preencher planilha
            </Button>
            <Button variant="primary" className="btn-piad-primary" onClick={() => openCreate("PI")}>
              <i className="bi bi-plus-lg me-1" /> Nova tag PI
            </Button>
          </>
        }
      />

      <div className="d-flex flex-wrap gap-2 align-items-center mb-3">
        <PiConnectionStatusBadge health={piHealth.health} loading={piHealth.loading} />
        {piHealth.health?.base_url ? (
          <span className="text-muted small">Base URL: {piHealth.health.base_url}</span>
        ) : null}
        {piHealth.health?.data_server ? (
          <span className="text-muted small">Data Archive: {piHealth.health.data_server}</span>
        ) : null}
        {piHealth.health?.response_time_ms !== null && piHealth.health?.response_time_ms !== undefined ? (
          <span className="text-muted small">Resposta: {piHealth.health.response_time_ms} ms</span>
        ) : null}
        {piHealth.error ? (
          <span className="text-danger small">Falha ao consultar /api/pi/health</span>
        ) : null}
      </div>

      <FeedbackAlert variant="success" message={successMessage} />

      <PiTagCsvImportModal
        key={csvImportMode}
        mode={csvImportMode}
        show={showCsvImport}
        onHide={() => setShowCsvImport(false)}
        onSuccess={(message) => {
          setSuccessMessage(message);
          if (page === 1) void loadList();
          else setPage(1);
        }}
      />

      <div className="piad-filter-bar">
        <div style={{ minWidth: 150 }}>
          <label className="form-label" htmlFor="tag-server-filter">Servidor</label>
          <select id="tag-server-filter" className="form-select" value={serverFilter}
            onChange={(event) => {
              const next = event.target.value as "all" | "PIMS" | "SIP";
              setServerFilter(next);
              if (next === "SIP") setValidationFilter("");
            }}>
            <option value="all">Todos</option>
            <option value="PIMS">PIMS</option>
            <option value="SIP">SIP</option>
          </select>
        </div>
        <div className="flex-grow-1">
          <label className="form-label" htmlFor="tag-search">
            Buscar
          </label>
          <input
            id="tag-search"
            className="form-control"
            placeholder="Buscar por tag, nome amigavel ou servidor"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </div>
        <div style={{ minWidth: 180 }}>
          <label className="form-label" htmlFor="tag-equipment">
            Equipamento
          </label>
          <select
            id="tag-equipment"
            className="form-select"
            value={equipmentFilter}
            onChange={(event) => {
              setEquipmentFilter(event.target.value);
              setSectionFilter("");
            }}
          >
            <option value="">Todos</option>
            {equipments.map((equipment) => (
              <option key={equipment.id} value={equipment.id}>
                {equipment.code} - {equipment.name}
              </option>
            ))}
          </select>
        </div>
        <div style={{ minWidth: 180 }}>
          <label className="form-label" htmlFor="tag-section">
            Secao
          </label>
          <select
            id="tag-section"
            className="form-select"
            value={sectionFilter}
            onChange={(event) => setSectionFilter(event.target.value)}
            disabled={!equipmentFilter}
          >
            <option value="">Todas</option>
            {listSectionsForFilter.map((section) => (
              <option key={section.id} value={section.id}>
                {section.code} - {section.name}
              </option>
            ))}
          </select>
        </div>
        <div style={{ minWidth: 180 }}>
          <label className="form-label" htmlFor="tag-vt">
            Tipo de variavel
          </label>
          <select
            id="tag-vt"
            className="form-select"
            value={variableTypeFilter}
            onChange={(event) => setVariableTypeFilter(event.target.value)}
          >
            <option value="">Todos</option>
            {variableTypes.map((variableType) => (
              <option key={variableType.id} value={variableType.id}>
                {variableType.code} - {variableType.name}
              </option>
            ))}
          </select>
        </div>
        {serverFilter !== "SIP" && <div style={{ minWidth: 160 }}>
          <label className="form-label" htmlFor="tag-validation">
            Validacao
          </label>
          <select
            id="tag-validation"
            className="form-select"
            value={validationFilter}
            onChange={(event) => setValidationFilter(event.target.value)}
          >
            <option value="">Todas</option>
            <option value="PENDING">Pendente</option>
            <option value="VALID">Valida</option>
            <option value="INVALID">Invalida</option>
            <option value="ERROR">Erro</option>
          </select>
        </div>}
        <div style={{ minWidth: 140 }}>
          <label className="form-label" htmlFor="tag-active">
            Status
          </label>
          <select
            id="tag-active"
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

      {items.some((item) => item.lifecycle_status === "DELETION_PENDING") && (
        <div className="alert alert-warning py-2 px-3 small d-flex align-items-center mb-3">
          <i className="bi bi-clock-history me-2 fs-6" />
          <span>
            Há solicitações de exclusão em processamento. Se uma tag continuar pendente, use Excluir para tentar novamente.
          </span>
        </div>
      )}

      {serverFilter !== "SIP" && <div className="d-flex flex-wrap align-items-center gap-2 mb-3">
        <Button variant="outline-danger" disabled={!batchSelection.size || deleting} onClick={() => { setDeleteError(null); setConfirmBulkDelete(true); }}>
          <i className="bi bi-trash me-1" />Excluir selecionadas ({batchSelection.size})
        </Button>
        <Button variant="outline-secondary" disabled={!batchSelection.size || deleting} onClick={() => setBatchSelection(new Set())}>Limpar seleção</Button>
        <small className="text-muted">Selecione as tags nas caixas da lista. A seleção acompanha as páginas, até 500 tags.</small>
      </div>}
      {deleteFailures.length > 0 && <div className="alert alert-danger" role="alert">
        <strong>Tags não excluídas (permanecem selecionadas):</strong>
        <ul className="mb-0 mt-2">{deleteFailures.map(item => <li key={item.id}>{items.find(tag => tag.id === item.id)?.pi_tag_name ?? `Tag ${item.id}`}: {item.message}</li>)}</ul>
      </div>}
      {serverFilter !== "SIP" && <div className="card piad-card piad-table-card">
        <div className="card-body">
          {loading ? (
            <LoadingState />
          ) : items.length === 0 ? (
            <EmptyState
              title="Nenhuma tag PI encontrada"
              description="Cadastre uma tag para representar uma variavel do processo."
              action={
                <Button variant="primary" className="btn-piad-primary" onClick={() => openCreate("PI")}>
                  <i className="bi bi-plus-lg me-1" /> Nova tag PI
                </Button>
              }
            />
          ) : (
            <Table responsive hover className="mb-0">
              <thead>
                <tr>
                  <th style={{ width: 36 }}>
                    <input
                      type="checkbox"
                      aria-label="Selecionar todas"
                      checked={items.length > 0 && items.every((item) => batchSelection.has(item.id))}
                      onChange={(event) => {
                        if (event.target.checked) {
                          setBatchSelection(previous => new Set([...previous, ...items.map(item => item.id)].slice(0, 500)));
                        } else {
                          setBatchSelection(previous => new Set([...previous].filter(id => !items.some(item => item.id === id))));
                        }
                      }}
                    />
                  </th>
                  <th>Equipamento</th>
                  <th>Secao</th>
                  <th>Tipo de variavel</th>
                  <th>Tag PI</th>
                  <th>Nome amigavel</th>
                  <th>Validacao PI</th>
                  <th>WebId</th>
                  <th>Servidor</th>
                  <th className="text-end">Acoes</th>
                </tr>
              </thead>
              <tbody>
                {items.map((item) => (
                  <tr key={item.id} data-testid={`pi-tag-row-${item.id}`} data-status={item.validation_status}>
                    <td>
                      <input
                        type="checkbox"
                        aria-label={`Selecionar tag ${item.id}`}
                        checked={batchSelection.has(item.id)}
                        onChange={() => toggleBatchSelection(item.id)}
                      />
                    </td>
                    <td>{equipmentMap.get(item.equipment_id)?.code ?? item.equipment_id}</td>
                    <td>{item.section_id === null ? "Equipamento inteiro" : sectionMap.get(item.section_id)?.code ?? item.section_id}</td>
                    <td>{variableTypeMap.get(item.variable_type_id)?.code ?? item.variable_type_id}</td>
                    <td className="fw-semibold">{item.pi_tag_name}</td>
                    <td>{item.display_name}</td>
                    <td><StatusBadge status={item.validation_status} /></td>
                    <td><WebIdDisplay webId={item.pi_web_id} /></td>
                    <td>PIMS</td>
                    <td>
                      <div className="piad-table-actions">
                        <Button
                          variant="outline-success"
                          size="sm"
                          onClick={() => void validateOne(item)}
                          disabled={!canValidate || validatingId === item.id || item.lifecycle_status === "DELETION_PENDING"}
                          title={item.lifecycle_status === "DELETION_PENDING" ? "Exclusao em andamento" : "Validar no PI"}
                          data-testid={`validate-${item.id}`}
                        >
                          <i className="bi bi-shield-check" />
                        </Button>
                        <Button
                          variant="outline-secondary"
                          size="sm"
                          onClick={() => toggleActive(item)}
                          disabled={item.lifecycle_status === "DELETION_PENDING"}
                          title={item.lifecycle_status === "DELETION_PENDING" ? "Exclusao em andamento" : item.active ? "Desativar" : "Ativar"}
                        >
                          <i className={`bi ${item.active ? "bi-toggle-on" : "bi-toggle-off"}`} />
                        </Button>
                        <Button
                          variant="outline-primary"
                          size="sm"
                          onClick={() => openEdit(item)}
                          disabled={item.lifecycle_status === "DELETION_PENDING"}
                          title={item.lifecycle_status === "DELETION_PENDING" ? "Exclusao em andamento" : "Editar"}
                        >
                          <i className="bi bi-pencil" />
                        </Button>
                        <Button
                          variant="outline-danger"
                          size="sm"
                          onClick={() => { setDeleteError(null); setConfirmDelete(item); }}
                          disabled={deleting}
                          title={item.lifecycle_status === "DELETION_PENDING" ? "Tentar exclusão novamente" : "Excluir"}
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
      </div>}

      {serverFilter !== "SIP" && <div className="piad-pagination">
        <div className="piad-pagination__info">
          {total === 0 ? "Nenhum registro" : `Exibindo ${items.length} de ${total} registro(s)`}
        </div>
        <Pagination page={page} pages={pages} pageSize={PAGE_SIZE} total={total} onPageChange={setPage} />
      </div>}

      {serverFilter !== "PIMS" && <div className="card piad-card piad-table-card mt-4">
        <div className="card-header fw-semibold">Consultas SIP Oracle</div>
        <div className="card-body">
          {visibleSipSources.length === 0 ? (
            <p className="text-muted mb-0">Nenhuma consulta SIP encontrada.</p>
          ) : (
            <Table responsive hover className="mb-0">
              <thead><tr><th>Nome</th><th>Servidor</th><th>Equipamento</th><th>Seção</th><th>Timestamp</th><th>Value</th><th>Status</th><th className="text-end">Ações</th></tr></thead>
              <tbody>{visibleSipSources.map((source) => (
                <tr key={source.id} data-testid={`sip-source-row-${source.id}`}>
                  <td>{source.name}</td>
                  <td>SIP</td>
                  <td>{equipmentMap.get(source.equipment_id)?.code ?? source.equipment_id}</td>
                  <td>{source.section_id === null ? "Equipamento inteiro" : sectionMap.get(source.section_id)?.code ?? source.section_id}</td>
                  <td>{source.timestamp_column}</td>
                  <td>{source.value_column}</td>
                  <td><ActiveBadge active={source.active} /></td>
                  <td className="text-end">
                    <Button variant="outline-primary" size="sm" className="me-2" onClick={() => openEditSip(source)}>Editar</Button>
                    <Button variant="outline-danger" size="sm" onClick={() => setConfirmDeleteSip(source)}>Excluir</Button>
                  </td>
                </tr>
              ))}</tbody>
            </Table>
          )}
        </div>
      </div>}

      <Modal show={showFormModal} onHide={() => setShowFormModal(false)} centered backdrop="static" size="lg">
        <Form onSubmit={handleSubmit}>
          <Modal.Header closeButton>
            <Modal.Title>{form.source_kind === "SIP" ? (editingSip ? "Editar consulta SIP" : "Nova consulta SIP") : (editing ? "Editar tag PI" : "Nova tag PI")}</Modal.Title>
          </Modal.Header>
          <Modal.Body>
            <ErrorAlert error={formError} onClose={() => setFormError(null)} />
            <div className="row g-3">
              <div className="col-md-4">
                <Form.Group controlId="tag-equipment-form">
                  <Form.Label>Equipamento</Form.Label>
                  <Form.Select
                    value={form.equipment_id}
                    onChange={(event) => handleEquipmentChange(event.target.value)}
                    required
                  >
                    <option value="">Selecione...</option>
                    {activeEquipments.map((equipment) => (
                      <option key={equipment.id} value={equipment.id}>
                        {equipment.code} - {equipment.name}
                      </option>
                    ))}
                  </Form.Select>
                </Form.Group>
              </div>
              <div className="col-md-4">
                <Form.Group controlId="tag-section-form">
                  <Form.Label>Secao</Form.Label>
                  <Form.Select
                    value={form.section_id}
                    onChange={(event) => setForm((prev) => ({ ...prev, section_id: event.target.value }))}
                    disabled={!form.equipment_id}
                  >
                    <option value="">Equipamento inteiro</option>
                    {formSections.map((section) => (
                      <option key={section.id} value={section.id}>
                        {section.code} - {section.name}
                      </option>
                    ))}
                  </Form.Select>
                  <Form.Text className="text-muted">
                    Selecione uma seção ou deixe &quot;Equipamento inteiro&quot; para disponibilizar a variável em todas as seções deste equipamento.
                  </Form.Text>
                </Form.Group>
              </div>
              <div className="col-md-4">
                <Form.Group controlId="tag-vt-form">
                  <Form.Label>Tipo de variavel</Form.Label>
                  <Form.Select
                    value={form.variable_type_id}
                    onChange={(event) =>
                      setForm((prev) => ({ ...prev, variable_type_id: event.target.value }))
                    }
                    required
                  >
                    <option value="">Selecione...</option>
                    {activeVariableTypes.map((variableType) => (
                      <option key={variableType.id} value={variableType.id}>
                        {variableType.code} - {variableType.name}
                      </option>
                    ))}
                  </Form.Select>
                </Form.Group>
              </div>
            </div>
            <hr />
            {form.source_kind === "SIP" ? (
              <div className="row g-3">
                <div className="col-12">
                  <Form.Group controlId="sip-sql">
                    <Form.Label>SQL de leitura (SELECT)</Form.Label>
                    <Form.Control as="textarea" rows={6} value={form.sql_text} required maxLength={20000}
                      placeholder="SELECT DATA_HORA AS TIMESTAMP, MEDICAO AS VALUE FROM ..."
                      onChange={(event) => {
                        setSipColumns([]);
                        setForm((prev) => ({ ...prev, sql_text: event.target.value, timestamp_column: "", value_column: "" }));
                      }} />
                    <Form.Text>Somente SELECT. O período selecionado no gráfico será aplicado pela aplicação.</Form.Text>
                  </Form.Group>
                  <Button variant="outline-primary" className="mt-2" type="button" disabled={inspectingSip || !form.sql_text.trim()}
                    onClick={() => void inspectSipColumns()}>
                    {inspectingSip ? "Lendo colunas..." : "Ler colunas do SQL"}
                  </Button>
                </div>
                <div className="col-md-6">
                  <Form.Group controlId="sip-timestamp-column">
                    <Form.Label>Coluna Timestamp</Form.Label>
                    <Form.Select value={form.timestamp_column} required onChange={(event) => setForm((prev) => ({ ...prev, timestamp_column: event.target.value }))}>
                      <option value="">Selecione...</option>
                      {sipColumns.map((column) => <option key={column} value={column}>{column}</option>)}
                    </Form.Select>
                  </Form.Group>
                </div>
                <div className="col-md-6">
                  <Form.Group controlId="sip-value-column">
                    <Form.Label>Coluna Value</Form.Label>
                    <Form.Select value={form.value_column} required onChange={(event) => setForm((prev) => ({ ...prev, value_column: event.target.value }))}>
                      <option value="">Selecione...</option>
                      {sipColumns.map((column) => <option key={column} value={column}>{column}</option>)}
                    </Form.Select>
                  </Form.Group>
                </div>
              </div>
            ) : (<>
            <div className="row g-3">
              <div className="col-md-12">
                <Form.Group controlId="tag-pi-name">
                  <Form.Label>Tag de acompanhamento (PV)</Form.Label>
                  <Form.Control
                    value={form.pi_tag_name}
                    onChange={(event) => setForm((prev) => ({ ...prev, pi_tag_name: event.target.value }))}
                    required
                    maxLength={255}
                  />
                </Form.Group>
              </div>
            </div>
            <div className="row g-3 mt-1">
              <div className="col-md-12">
                <div className="fw-semibold mb-2">Limites para cálculo CEP</div>
              </div>
              <div className="col-md-6">
                <Form.Group controlId="tag-lower-limit">
                  <Form.Label>Tag de limite inferior</Form.Label>
                  <Form.Control
                    value={form.lower_limit_tag}
                    onChange={(event) => setForm((prev) => ({ ...prev, lower_limit_tag: event.target.value }))}
                    maxLength={255}
                  />
                </Form.Group>
              </div>
              <div className="col-md-6">
                <Form.Group controlId="tag-upper-limit">
                  <Form.Label>Tag de limite superior</Form.Label>
                  <Form.Control
                    value={form.upper_limit_tag}
                    onChange={(event) => setForm((prev) => ({ ...prev, upper_limit_tag: event.target.value }))}
                    maxLength={255}
                  />
                </Form.Group>
              </div>
            </div>
            </>)}
            <div className="row g-3 mt-1">
              <div className="col-md-6">
                <Form.Group controlId="tag-display">
                  <Form.Label>Nome amigavel</Form.Label>
                  <Form.Control
                    value={form.display_name}
                    onChange={(event) => setForm((prev) => ({ ...prev, display_name: event.target.value }))}
                    required
                    maxLength={255}
                  />
                </Form.Group>
              </div>
              {form.source_kind === "PI" && <div className="col-md-3">
                <Form.Group controlId="tag-unit">
                  <Form.Label>Unidade de engenharia</Form.Label>
                  <Form.Control
                    value={form.engineering_unit}
                    onChange={(event) =>
                      setForm((prev) => ({ ...prev, engineering_unit: event.target.value }))
                    }
                    maxLength={32}
                  />
                </Form.Group>
              </div>}
              {form.source_kind === "PI" && <div className="col-md-3">
                <Form.Group controlId="tag-data-type">
                  <Form.Label>Tipo de dado</Form.Label>
                  <Form.Select
                    value={form.data_type}
                    onChange={(event) =>
                      setForm((prev) => ({ ...prev, data_type: event.target.value as PiTagDataType }))
                    }
                  >
                    {DATA_TYPE_OPTIONS.map((option) => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </Form.Select>
                </Form.Group>
              </div>}
            </div>
            {form.source_kind === "PI" && <Form.Group className="mt-3" controlId="tag-description">
              <Form.Label>Descricao</Form.Label>
              <Form.Control
                as="textarea"
                rows={3}
                value={form.description}
                onChange={(event) => setForm((prev) => ({ ...prev, description: event.target.value }))}
                maxLength={500}
              />
            </Form.Group>}
            <div className="d-flex justify-content-between align-items-center mt-3">
              <Form.Check
                type="switch"
                id="tag-active"
                label="Ativo"
                checked={form.active}
                onChange={(event) => setForm((prev) => ({ ...prev, active: event.target.checked }))}
              />
              {form.source_kind === "PI" && <div className="piad-disabled-note">
                Validacao automatica no PI Web API disponivel na Fase 2.
              </div>}
            </div>
            {form.source_kind === "PI" && !editing ? (
              <div className="mt-3">
                <span className="text-muted small">Status de validacao inicial:</span>{" "}
                <StatusBadge status="PENDING" />
              </div>
            ) : null}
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

      <Modal
        show={showValidationModal}
        onHide={() => setShowValidationModal(false)}
        centered
      >
        <Modal.Header closeButton>
          <Modal.Title>Resultado da validacao</Modal.Title>
        </Modal.Header>
        <Modal.Body>
          {validationResult ? (
            <div>
              <p className="mb-2">
                <strong>Tag ID:</strong> {validationResult.tag_id}
              </p>
              <p className="mb-2">
                <strong>Status:</strong> <StatusBadge status={validationResult.status} />
              </p>
              <p className="mb-2">
                <strong>WebId:</strong>{" "}
                {validationResult.web_id ? (
                  <WebIdDisplay webId={validationResult.web_id} />
                ) : (
                  <span className="text-muted small">-</span>
                )}
              </p>
              <p className="mb-2">
                <strong>Mensagem:</strong> {validationResult.message || "-"}
              </p>
              <p className="mb-0">
                <strong>Validado em:</strong> {formatDateTime(validationResult.validated_at)}
              </p>
            </div>
          ) : null}
        </Modal.Body>
        <Modal.Footer>
          <Button variant="outline-secondary" onClick={() => setShowValidationModal(false)}>
            Fechar
          </Button>
        </Modal.Footer>
      </Modal>

      <ConfirmModal
        show={Boolean(confirmDeleteSip)}
        title="Excluir consulta SIP"
        message={<span>Excluir a consulta <strong>{confirmDeleteSip?.name}</strong>?</span>}
        busy={deleting}
        onConfirm={handleDeleteSip}
        onCancel={() => setConfirmDeleteSip(null)}
      />

      <ConfirmModal
        show={confirmBulkDelete}
        title="Excluir tags selecionadas"
        message={<><p>Excluir as <strong>{batchSelection.size} tags selecionadas</strong>? Esta ação não pode ser desfeita. Tags com histórico serão excluídas em segundo plano. Tags ainda vinculadas ao CEP ou a filtros de seção serão informadas e mantidas.</p><ErrorAlert error={deleteError} /></>}
        busy={deleting}
        onConfirm={handleBulkDelete}
        onCancel={() => { setConfirmBulkDelete(false); setDeleteError(null); }}
      />
      <ConfirmModal
        show={Boolean(confirmDelete)}
        title="Excluir tag PI"
        message={
          <div>
            Tem certeza que deseja excluir a tag <strong>{confirmDelete?.pi_tag_name}</strong>?
            Esta acao nao podera ser desfeita. Se houver historico de medicoes no TimescaleDB, os registros serao purgados de forma segura em segundo plano.
            <ErrorAlert error={deleteError} />
          </div>
        }
        busy={deleting}
        onConfirm={handleDelete}
        onCancel={() => setConfirmDelete(null)}
      />
    </div>
  );
}
