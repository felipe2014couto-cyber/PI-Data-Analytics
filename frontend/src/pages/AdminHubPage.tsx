import { useCallback, useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { adminOpsApi } from "../api";
import { useAuth } from "../auth/AuthContext";
import { AdminAuditTab } from "../components/admin/AdminAuditTab";
import { AdminErrorsTab } from "../components/admin/AdminErrorsTab";
import { AdminOperationTab } from "../components/admin/AdminOperationTab";
import { AdminSessionsTab } from "../components/admin/AdminSessionsTab";
import { AdminUsersPage } from "./AdminUsersPage";
import type { AdminOpsOverview } from "../types";

type AdminTab = "usuarios" | "sessoes" | "auditoria" | "operacao" | "erros";

const SUPERADMIN_TABS: Array<{ id: AdminTab; label: string }> = [
  { id: "usuarios", label: "Usuários" },
  { id: "sessoes", label: "Sessões" },
  { id: "auditoria", label: "Auditoria" },
  { id: "operacao", label: "Operação" },
  { id: "erros", label: "Erros" },
];

export function AdminHubPage({ defaultTab = "usuarios" }: { defaultTab?: AdminTab }) {
  const { user } = useAuth();
  const isSuperadmin = user?.role === "superadmin";
  const [searchParams, setSearchParams] = useSearchParams();
  const [unresolvedErrors, setUnresolvedErrors] = useState(0);

  const requestedTab = (searchParams.get("tab") as AdminTab | null) ?? defaultTab;
  const activeTab: AdminTab =
    isSuperadmin && SUPERADMIN_TABS.some((t) => t.id === requestedTab) ? requestedTab : "usuarios";

  const refreshOverviewBadge = useCallback(async () => {
    if (!isSuperadmin) return;
    try {
      const ov = await adminOpsApi.overview();
      setUnresolvedErrors(ov.unresolved_errors_count);
    } catch {
      // Keep UI responsive even if overview probe fails temporarily.
    }
  }, [isSuperadmin]);

  useEffect(() => {
    void refreshOverviewBadge();
  }, [refreshOverviewBadge]);

  const selectTab = (tab: AdminTab) => {
    setSearchParams({ tab }, { replace: true });
  };

  const handleOverviewChange = useCallback((overview: AdminOpsOverview) => {
    setUnresolvedErrors(overview.unresolved_errors_count);
  }, []);

  return (
    <div>
      <div className="admin-hub-header">
        <div>
          <h1 className="page-header__title">{isSuperadmin ? "Administração" : "Usuários"}</h1>
          <p className="page-header__subtitle">
            {isSuperadmin
              ? "Gestão centralizada de usuários, sessões ativas, auditoria, integrações externas e erros."
              : "Gestão de operadores e equipamentos liberados."}
          </p>
        </div>

        {isSuperadmin && (
          <div className="admin-hub-tabs" role="tablist" aria-label="Seções de Administração">
            {SUPERADMIN_TABS.map((tab) => (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={activeTab === tab.id}
                className={`admin-hub-tab ${activeTab === tab.id ? "active" : ""}`}
                onClick={() => selectTab(tab.id)}
              >
                <span>{tab.label}</span>
                {tab.id === "erros" && unresolvedErrors > 0 && (
                  <span className="admin-hub-tab__badge">{unresolvedErrors}</span>
                )}
              </button>
            ))}
          </div>
        )}
      </div>

      {activeTab === "usuarios" && <AdminUsersPage />}
      {activeTab === "sessoes" && isSuperadmin && <AdminSessionsTab />}
      {activeTab === "auditoria" && isSuperadmin && <AdminAuditTab />}
      {activeTab === "operacao" && isSuperadmin && <AdminOperationTab onOverviewChange={handleOverviewChange} />}
      {activeTab === "erros" && isSuperadmin && <AdminErrorsTab onUnresolvedCountChange={setUnresolvedErrors} />}
    </div>
  );
}
