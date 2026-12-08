import { FormEvent, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { Link, NavLink, Outlet, useMatch } from "react-router-dom";
import { Button, Form, Modal } from "react-bootstrap";

import { APP_NAME } from "../utils/app";
import { useAuth } from "../auth/AuthContext";
import { canManage, canAnalyze } from "../auth/permissions";
import type { UserRole } from "../types";
import { migrateRb3Menu, type DashboardItem } from "../utils/dashboardMenu";
import { authApi, dashboardsApi } from "../api";

interface NavItem {
  to: string;
  label: string;
  icon: string;
}

const CADASTROS_ITEMS: NavItem[] = [
  { to: "/cadastros/equipamentos", label: "Equipamentos", icon: "bi-gear" },
  { to: "/cadastros/secoes", label: "Seções", icon: "bi-diagram-3" },
  { to: "/cadastros/tipos-variavel", label: "Tipos de Variável", icon: "bi-tags" },
  { to: "/cadastros/tags-pi", label: "Tags Temporais", icon: "bi-bookmark-star" },
  { to: "/cadastros/tags-banco", label: "Tabelas de Banco", icon: "bi-database" },
];

const ANALISES_ITEMS: NavItem[] = [
  { to: "/analises/visualizacao", label: "Visualização de Dados", icon: "bi-graph-up" },
  { to: "/analises/tabelas", label: "Tabelas", icon: "bi-table" },
  { to: "/analises/cep", label: "Análise CEP", icon: "bi-clipboard-data" },
  { to: "/analises/kanban", label: "Kanban", icon: "bi-kanban" },
];

function DashboardLinks({ items, parentId, onClose, activeParents }: {
  items: DashboardItem[];
  parentId: string | null;
  activeParents: ReadonlySet<string>;
  onClose: () => void;
}) {
  return <>{items.filter(item => item.parentId === parentId).map(item => {
    const hasChildren = items.some(child => child.parentId === item.id);
    if (hasChildren) return <details key={item.id} className="app-sidebar__dashboard" open={activeParents.has(item.id) || undefined}>
      <summary className="app-sidebar__link">
        <i className={activeParents.has(item.id) ? "bi bi-folder2-open" : "bi bi-folder2"} aria-hidden="true" />
        <span className="app-sidebar__link-label text-break">{item.name}</span>
        <i className="bi bi-chevron-right app-sidebar__chevron" aria-hidden="true" />
      </summary>
      <div className="app-sidebar__dashboard-children">
        <DashboardLinks items={items} parentId={item.id} onClose={onClose} activeParents={activeParents} />
      </div>
    </details>;
    return <NavLink key={item.id} to={`/dashboards/${item.id}`}
      className={({ isActive }) => `app-sidebar__link ${isActive ? "active" : ""}`} onClick={onClose}>
      <i className="bi bi-speedometer2" aria-hidden="true" />
      <span className="app-sidebar__link-label text-break">{item.name}</span>
      <i className="bi bi-chevron-right app-sidebar__chevron" aria-hidden="true" />
    </NavLink>;
  })}</>;
}

function Sidebar({ open, onClose, role, dashboards }: { open: boolean; onClose: () => void; role?: UserRole; dashboards: DashboardItem[] }) {
  const activeDashboardId = useMatch("/dashboards/:dashboardId")?.params.dashboardId;
  const activeParents = new Set<string>();
  let parent = dashboards.find(item => item.id === activeDashboardId)?.parentId;
  while (parent && !activeParents.has(parent)) {
    activeParents.add(parent);
    parent = dashboards.find(item => item.id === parent)?.parentId;
  }
  return (
    <>
      {open ? <div className="app-sidebar__backdrop" onClick={onClose} /> : null}
      <aside className={`app-sidebar ${open ? "open" : ""}`} aria-label="Menu principal">
        <Link to="/" className="app-sidebar__brand" onClick={onClose} aria-label={`${APP_NAME} — início`}>
          <span className="app-sidebar__brand-mark">PI</span>
          <span className="app-sidebar__brand-name">{APP_NAME}</span>
        </Link>
        <nav className="app-sidebar__nav">
          {canManage(role) && <div className="app-sidebar__section">Cadastros</div>}
          {canManage(role) && CADASTROS_ITEMS.map((item) => (
            <NavLink
              key={item.to}
              to={item.to}
              className={({ isActive }) => `app-sidebar__link ${isActive ? "active" : ""}`}
              onClick={onClose}
            >
              <i className={`bi ${item.icon}`} aria-hidden="true" />
              <span className="app-sidebar__link-label">{item.label}</span>
              <i className="bi bi-chevron-right app-sidebar__chevron" aria-hidden="true" />
            </NavLink>
          ))}
          {canAnalyze(role) && <div className="app-sidebar__section app-sidebar__section--divided">Análises</div>}
          {canAnalyze(role) && ANALISES_ITEMS.map((item) => (
            <NavLink
              key={item.to}
              to={item.to}
              className={({ isActive }) => `app-sidebar__link ${isActive ? "active" : ""}`}
              onClick={onClose}
            >
              <i className={`bi ${item.icon}`} aria-hidden="true" />
              <span className="app-sidebar__link-label">{item.label}</span>
              <i className="bi bi-chevron-right app-sidebar__chevron" aria-hidden="true" />
            </NavLink>
          ))}
          <div className="app-sidebar__section app-sidebar__section--divided">Dashboards</div>
          <DashboardLinks items={dashboards} parentId={null} onClose={onClose} activeParents={activeParents} />
          {canManage(role) ? <>
            <div className="app-sidebar__section app-sidebar__section--divided">Sistema</div>
            <NavLink to="/admin/dashboards" className={({ isActive }) => `app-sidebar__link ${isActive ? "active" : ""}`} onClick={onClose}>
              <i className="bi bi-display" aria-hidden="true" />
              <span className="app-sidebar__link-label">Configurar Dashboards</span>
              <i className="bi bi-chevron-right app-sidebar__chevron" aria-hidden="true" />
            </NavLink>
            {role === "superadmin" ? (
              <NavLink to="/admin" end className={({ isActive }) => `app-sidebar__link ${isActive ? "active" : ""}`} onClick={onClose}><i className="bi bi-sliders" aria-hidden="true" /><span className="app-sidebar__link-label">Administração</span><i className="bi bi-chevron-right app-sidebar__chevron" aria-hidden="true" /></NavLink>
            ) : (
              <NavLink to="/admin/usuarios" end className={({ isActive }) => `app-sidebar__link ${isActive ? "active" : ""}`} onClick={onClose}><i className="bi bi-people" aria-hidden="true" /><span className="app-sidebar__link-label">Usuários</span><i className="bi bi-chevron-right app-sidebar__chevron" aria-hidden="true" /></NavLink>
            )}
            <NavLink to="/admin/recargas-historicas" className={({ isActive }) => `app-sidebar__link ${isActive ? "active" : ""}`} onClick={onClose}><i className="bi bi-cloud-download" aria-hidden="true" /><span className="app-sidebar__link-label">Recargas históricas</span><i className="bi bi-chevron-right app-sidebar__chevron" aria-hidden="true" /></NavLink>
            {role === "superadmin" && <NavLink to="/admin/saude-banco" className={({ isActive }) => `app-sidebar__link ${isActive ? "active" : ""}`} onClick={onClose}><i className="bi bi-database-check" aria-hidden="true" /><span className="app-sidebar__link-label">Saúde do Banco</span><i className="bi bi-chevron-right app-sidebar__chevron" aria-hidden="true" /></NavLink>}
          </> : null}
        </nav>
      </aside>
    </>
  );
}

function Topbar({ onToggleSidebar, username, onLogout, onPassword }: { onToggleSidebar: () => void; pageTitle: string; username: string; onLogout: () => void; onPassword: () => void }) {
  return (
    <header className="app-topbar">
      <div className="d-flex align-items-center gap-2">
        <button
          type="button"
          className="btn btn-outline-secondary btn-sm d-lg-none"
          onClick={onToggleSidebar}
          aria-label="Abrir menu"
        >
          <i className="bi bi-list" />
        </button>
        <div className="app-topbar__title">{APP_NAME}</div>
      </div>
      <div className="d-flex align-items-center gap-2 small">
        <span className="app-topbar__user">
          <span className="app-topbar__status-dot" aria-hidden="true" />
          {username}
        </span>
        <Button size="sm" variant="outline-secondary" onClick={onPassword}>Alterar senha</Button>
        <Button size="sm" variant="outline-danger" onClick={onLogout}>Sair</Button>
      </div>
    </header>
  );
}

function readLocalDashboards(): DashboardItem[] {
  try {
    const stored = JSON.parse(localStorage.getItem("pi-dashboard-menu") ?? "[]");
    return Array.isArray(stored) ? migrateRb3Menu(stored) : [];
  } catch {
    return [];
  }
}

export function MainLayout() {
  const { user, logout } = useAuth();
  const [dashboards, setDashboards] = useState<DashboardItem[]>(() =>
    canManage(user?.role) || typeof dashboardsApi?.getMenu !== "function" ? readLocalDashboards() : [],
  );
  const [dashboardsLoading, setDashboardsLoading] = useState<boolean>(
    () => typeof dashboardsApi?.getMenu === "function",
  );
  const lastMenuFetchRef = useRef<number>(0);

  useEffect(() => {
    if (!user?.id) {
      setDashboards([]);
      setDashboardsLoading(false);
      return;
    }
    if (typeof dashboardsApi?.getMenu !== "function") {
      setDashboards(readLocalDashboards());
      setDashboardsLoading(false);
      return;
    }

    let disposed = false;

    const refreshDashboards = async (initial: boolean) => {
      if (initial) {
        setDashboardsLoading(true);
      }
      lastMenuFetchRef.current = Date.now();
      try {
        const res = await dashboardsApi.getMenu();
        if (disposed) return;
        let items = migrateRb3Menu(res.items ?? []);
        if (initial && !res.has_saved_menu && canManage(user.role)) {
          const local = readLocalDashboards();
          if (local.length > 0 && typeof dashboardsApi?.saveMenu === "function") {
            try {
              const saved = await dashboardsApi.saveMenu(local);
              if (!disposed) {
                items = migrateRb3Menu(saved.items ?? local);
              }
            } catch {
              items = local;
            }
          }
        }
        if (!disposed) {
          setDashboards(items);
        }
      } catch {
        if (initial && !disposed) {
          setDashboards(canManage(user.role) ? readLocalDashboards() : []);
        }
      } finally {
        if (initial && !disposed) {
          setDashboardsLoading(false);
        }
      }
    };

    void refreshDashboards(true);

    const handleReturnFocus = () => {
      if (document.hidden) return;
      if (Date.now() - lastMenuFetchRef.current < 5000) return;
      void refreshDashboards(false);
    };

    window.addEventListener("focus", handleReturnFocus);
    document.addEventListener("visibilitychange", handleReturnFocus);

    return () => {
      disposed = true;
      window.removeEventListener("focus", handleReturnFocus);
      document.removeEventListener("visibilitychange", handleReturnFocus);
    };
  }, [user?.id, user?.role]);

  const saveDashboards = useCallback(async (items: DashboardItem[]) => {
    const menu = migrateRb3Menu(items);
    if (typeof dashboardsApi?.saveMenu === "function") {
      const saved = await dashboardsApi.saveMenu(menu);
      const next = migrateRb3Menu(saved.items ?? menu);
      setDashboards(next);
      try {
        localStorage.setItem("pi-dashboard-menu", JSON.stringify(next));
      } catch {
        // Ignore storage quota errors.
      }
      return;
    }
    localStorage.setItem("pi-dashboard-menu", JSON.stringify(menu));
    setDashboards(menu);
  }, []);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [showPassword, setShowPassword] = useState(false); const [currentPassword, setCurrentPassword] = useState(""); const [newPassword, setNewPassword] = useState(""); const [passwordError, setPasswordError] = useState<string | null>(null);
  const pageTitle = "PI Analytics Data";

  return (
    <div className="app-shell">
      <Sidebar open={sidebarOpen} onClose={() => setSidebarOpen(false)} role={user?.role} dashboards={dashboards} />
      <div className="app-main">
        <Topbar onToggleSidebar={() => setSidebarOpen((open) => !open)} pageTitle={pageTitle} username={user?.username ?? ""} onLogout={() => void logout()} onPassword={() => setShowPassword(true)} />
        <main className="app-content">
          <Suspense fallback={<p role="status" className="text-muted p-3">Carregando página…</p>}>
            <Outlet context={{ dashboards, dashboardsLoading, saveDashboards }} />
          </Suspense>
        </main>
        <footer className="app-footer d-flex justify-content-between flex-wrap gap-2">
          <span>{APP_NAME} - Fase 1 (POC de cadastros).</span>
          <span className="text-muted">PI Web API nao consultado nesta fase.</span>
        </footer>
        <Modal show={showPassword} onHide={() => setShowPassword(false)}><Form onSubmit={async (event: FormEvent) => { event.preventDefault(); try { await authApi.changePassword(currentPassword, newPassword); setShowPassword(false); await logout(); } catch { setPasswordError("Não foi possível alterar a senha."); } }}><Modal.Header closeButton><Modal.Title>Alterar senha</Modal.Title></Modal.Header><Modal.Body>{passwordError ? <div className="text-danger mb-2">{passwordError}</div> : null}<Form.Group className="mb-2"><Form.Label>Senha atual</Form.Label><Form.Control type="password" value={currentPassword} onChange={(e) => setCurrentPassword(e.target.value)} required /></Form.Group><Form.Group><Form.Label>Nova senha</Form.Label><Form.Control type="password" minLength={5} maxLength={128} value={newPassword} onChange={(e) => setNewPassword(e.target.value)} required /></Form.Group></Modal.Body><Modal.Footer><Button variant="secondary" onClick={() => setShowPassword(false)}>Cancelar</Button><Button type="submit">Alterar</Button></Modal.Footer></Form></Modal>
      </div>
    </div>
  );
}
