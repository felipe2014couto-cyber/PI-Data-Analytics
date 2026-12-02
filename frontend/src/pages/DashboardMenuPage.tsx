import { useEffect, useState } from "react";
import { Badge, Button, Form } from "react-bootstrap";
import { Link, useOutletContext, useParams } from "react-router-dom";
import { PageHeader } from "../components/PageHeader";
import { useAuth } from "../auth/AuthContext";
import { canManage } from "../auth/permissions";
import { Rb3Dashboard } from "./Rb3Dashboard";
import { cepApi, equipmentsApi } from "../api";
import type { Equipment } from "../types";
import { NotFoundPage } from "./NotFoundPage";

import type { DashboardItem } from "../utils/dashboardMenu";

export interface DashboardMenuContext {
  dashboards: DashboardItem[];
  dashboardsLoading?: boolean;
  saveDashboards: (items: DashboardItem[]) => void | Promise<void>;
}

function descendants(items: DashboardItem[], id: string): Set<string> {
  const ids = new Set([id]);
  const branches = [id];
  while (branches.length) {
    const parent = branches.pop();
    for (const item of items) {
      if (item.parentId === parent && !ids.has(item.id)) {
        ids.add(item.id);
        branches.push(item.id);
      }
    }
  }
  return ids;
}

export function DashboardMenuPage() {
  const { dashboards, saveDashboards } = useOutletContext<DashboardMenuContext>();
  const [editing, setEditing] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [parentId, setParentId] = useState("");
  const [error, setError] = useState("");
  const [equipmentId, setEquipmentId] = useState("");
  const [equipment, setEquipment] = useState<Equipment[]>([]);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let disposed = false;
    async function load() {
      try {
        const first = await equipmentsApi.list({ active: true, page_size: 200 });
        const items = [...first.items];
        for (let page = 2; !disposed && page <= first.pages; page += 1) {
          items.push(...(await equipmentsApi.list({ active: true, page, page_size: 200 })).items);
        }
        if (!disposed) setEquipment(items);
      } catch {
        if (!disposed) setError("Não foi possível carregar os equipamentos.");
      }
    }
    void load();
    return () => { disposed = true; };
  }, []);
  const excluded = editing ? descendants(dashboards, editing) : new Set<string>();

  function setForm(item?: DashboardItem, parent = "") {
    setEditing(item?.id ?? null);
    setName(item?.name ?? "");
    setEquipmentId(item?.equipmentId?.toString() ?? "");
    setParentId(item?.parentId ?? parent);
    setError("");
  }

  async function persist(items: DashboardItem[]) {
    try {
      await saveDashboards(items);
      setForm();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Não foi possível salvar a configuração dos dashboards.");
    }
  }

  function renderItems(parent: string | null) {
    const items = dashboards.filter(item => item.parentId === parent);
    if (!items.length) return null;
    return <ul className="list-unstyled ms-3">
      {items.map(item => {
        const hasChildren = dashboards.some(child => child.parentId === item.id);
        const eq = item.equipmentId ? equipment.find(e => e.id === item.equipmentId) : undefined;
        return <li key={item.id} className="mt-2">
          <div className="d-flex align-items-center flex-wrap gap-2">
            <Link to={`/dashboards/${item.id}`}>{item.name}</Link>
            {eq ? <Badge bg="light" text="dark" className="border">{eq.code}</Badge> : null}
            <Button size="sm" variant="outline-secondary" onClick={() => setForm(item)}>Editar</Button>
            <Button size="sm" variant="outline-primary" onClick={() => setForm(undefined, item.id)}>Adicionar filho</Button>
            <Button size="sm" variant="outline-danger" disabled={hasChildren}
              title={hasChildren ? "Mova ou remova os filhos primeiro" : undefined}
              onClick={() => void persist(dashboards.filter(entry => entry.id !== item.id))}>Remover</Button>
          </div>
          {renderItems(item.id)}
        </li>;
      })}
    </ul>;
  }

  return <>
    <PageHeader title="Configurar Dashboards" />
    <div className="card piad-card p-3 mb-3">
      <Form onSubmit={async event => {
        event.preventDefault();
        const trimmed = name.trim();
        if (!trimmed || excluded.has(parentId)) return;
        if (saving) return;
        setSaving(true);
        setError("");
        try {
          const selected = equipmentId ? Number(equipmentId) : undefined;
          if (selected) await cepApi.enablePanelSchedule(selected);
          const current = dashboards.find(entry => entry.id === editing);
          const item: DashboardItem = { kind: current?.kind, id: editing ?? Array.from(crypto.getRandomValues(new Uint32Array(4)), part => part.toString(16).padStart(8, "0")).join(""), name: trimmed, parentId: parentId || null, equipmentId: selected };
          await persist(editing ? dashboards.map(entry => entry.id === editing ? item : entry) : [...dashboards, item]);
        } catch (reason) {
          setError(reason instanceof Error ? reason.message : "Não foi possível ativar o cálculo automático.");
        } finally {
          setSaving(false);
        }
      }}>
        <div className="row g-2 align-items-end">
          <Form.Group className="col-md" controlId="dashboard-name">
            <Form.Label>Nome</Form.Label>
            <Form.Control value={name} onChange={event => setName(event.target.value)} required maxLength={120} />
          </Form.Group>
          <Form.Group className="col-md" controlId="dashboard-parent">
            <Form.Label>Dashboard pai</Form.Label>
            <Form.Select value={parentId} onChange={event => setParentId(event.target.value)}>
              <option value="">Nível principal</option>
              {dashboards.filter(item => !excluded.has(item.id)).map(item =>
                <option key={item.id} value={item.id}>{item.name}</option>,
              )}
            </Form.Select>
          </Form.Group>
          <Form.Group className="col-md" controlId="dashboard-equipment">
            <Form.Label>Equipamento do painel Processo Conforme</Form.Label>
            <Form.Select disabled={dashboards.some(item => item.id === editing && item.kind === "folder")} value={equipmentId} onChange={event => setEquipmentId(event.target.value)}>
              <option value="">Sem painel de processo</option>
              {equipment.map(item => <option key={item.id} value={item.id}>{item.code} · {item.name}</option>)}
            </Form.Select>
          </Form.Group>
          <div className="col-auto d-flex gap-2">
            <Button type="submit" disabled={saving || !name.trim()}>{editing ? "Salvar alterações" : "Adicionar dashboard"}</Button>
            {editing && <Button variant="outline-secondary" onClick={() => setForm()}>Cancelar</Button>}
          </div>
        </div>
        {error && <p className="text-danger mt-2 mb-0" role="alert">{error}</p>}
      </Form>
    </div>
    {renderItems(null)}
  </>;
}

export function DashboardEntryPage() {
  const { dashboardId } = useParams();
  const { user } = useAuth();
  const { dashboards, dashboardsLoading } = useOutletContext<DashboardMenuContext>();
  const item = dashboards.find(entry => entry.id === dashboardId);
  if (!item && dashboardsLoading) return <p role="status" className="text-muted p-3">Carregando dashboard…</p>;
  if (!item) return <NotFoundPage />;
  if (item.kind !== "folder" && (item.equipmentId || item.kind === "rb3-process")) {
    const parent = dashboards.find(entry => entry.id === item.parentId);
    const title = item.kind === "rb3-process"
      ? `${parent?.name ?? "RB3"} · ${item.name}`
      : `${item.name} · Processo Conforme`;
    return <Rb3Dashboard key={`${item.id}:${item.equipmentId}`} dashboardId={item.id}
      equipmentId={item.equipmentId} name={title} editable={canManage(user?.role)} />;
  }
  const children = dashboards.filter(entry => entry.parentId === item.id);
  return <>
    <PageHeader title={item.name} />
    {children.length > 0 && <ul className="list-group">
      {children.map(child => <li key={child.id} className="list-group-item"><Link to={`/dashboards/${child.id}`}>{child.name}</Link></li>)}
    </ul>}
  </>;
}
