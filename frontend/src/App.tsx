import { lazy } from "react";
import { Navigate, Route, Routes } from "react-router-dom";

import { MainLayout } from "./layouts/MainLayout";
import { NotFoundPage } from "./pages/NotFoundPage";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { roleHome } from "./auth/permissions";
import { useAuth } from "./auth/AuthContext";
import { AuthProvider } from "./auth/AuthContext";
import { ProtectedRoute } from "./auth/ProtectedRoute";
import { LoginPage } from "./pages/LoginPage";
import { RequiredPasswordChangePage } from "./pages/RequiredPasswordChangePage";

const loadDashboardMenu = () => import("./pages/DashboardMenuPage");
if (/^\/dashboards\/[^/]+\/?$/.test(window.location.pathname)) {
  void loadDashboardMenu().catch(() => {});
}
const DashboardMenuPage = lazy(() => loadDashboardMenu().then(module => ({ default: module.DashboardMenuPage })));
const DashboardEntryPage = lazy(() => loadDashboardMenu().then(module => ({ default: module.DashboardEntryPage })));
const DashboardPage = lazy(() => import("./pages/DashboardPage").then(module => ({ default: module.DashboardPage })));
const EquipmentsPage = lazy(() => import("./pages/EquipmentsPage").then(module => ({ default: module.EquipmentsPage })));
const SectionsPage = lazy(() => import("./pages/SectionsPage").then(module => ({ default: module.SectionsPage })));
const VariableTypesPage = lazy(() => import("./pages/VariableTypesPage").then(module => ({ default: module.VariableTypesPage })));
const PiTagsPage = lazy(() => import("./pages/PiTagsPage").then(module => ({ default: module.PiTagsPage })));
const DatabaseTagsPage = lazy(() => import("./pages/DatabaseTagsPage").then(module => ({ default: module.DatabaseTagsPage })));
const DatabaseTablesAnalysisPage = lazy(() => import("./pages/DatabaseTablesAnalysisPage").then(module => ({ default: module.DatabaseTablesAnalysisPage })));
const CepAnalysisPage = lazy(() => import("./pages/CepAnalysisPage").then(module => ({ default: module.CepAnalysisPage })));
const KanbanPage = lazy(() => import("./pages/KanbanPage").then(module => ({ default: module.KanbanPage })));
const AdminHubPage = lazy(() => import("./pages/AdminHubPage").then(module => ({ default: module.AdminHubPage })));
const HistoricalReloadPage = lazy(() => import("./pages/HistoricalReloadPage").then(module => ({ default: module.HistoricalReloadPage })));
const DatabaseHealthPage = lazy(() => import("./pages/DatabaseHealthPage").then(module => ({ default: module.DatabaseHealthPage })));

const loadDataVisualization = () => import("./pages/DataVisualizationPage");
// Prepare the requested screen while the new tab validates the session.
if (window.location.pathname.replace(/\/$/, "") === "/analises/visualizacao") {
  void loadDataVisualization().catch(() => {});
}
const DataVisualizationPage = lazy(() => loadDataVisualization().then(module => ({ default: module.DataVisualizationPage })));

function RoleHome() {
  const { user } = useAuth();
  return user?.role === "superadmin" ? <DashboardPage /> : <Navigate to={roleHome(user?.role)} replace />;
}

export default function App() {
  return (
    <ErrorBoundary><AuthProvider>
      <Routes>
        <Route path="login" element={<LoginPage />} />
        <Route path="trocar-senha" element={<RequiredPasswordChangePage />} />
        <Route element={<ProtectedRoute />}><Route element={<MainLayout />}>
          <Route index element={<RoleHome />} />
          <Route element={<ProtectedRoute roles={["superadmin", "admin"]} />}>
          <Route path="admin/dashboards" element={<DashboardMenuPage />} />
          <Route path="cadastros/equipamentos" element={<EquipmentsPage />} />
          <Route path="cadastros/secoes" element={<SectionsPage />} />
          <Route path="cadastros/tipos-variavel" element={<VariableTypesPage />} />
          <Route path="cadastros/tags-pi" element={<PiTagsPage />} />
          <Route path="cadastros/tags-banco" element={<DatabaseTagsPage />} />
          </Route>
          <Route element={<ProtectedRoute roles={["superadmin", "admin", "operator", "user"]} />}>
          <Route path="analises/tabelas" element={<DatabaseTablesAnalysisPage />} />
          </Route>
          <Route element={<ProtectedRoute roles={["superadmin", "operator", "user"]} />}>
          <Route path="analises/visualizacao" element={<DataVisualizationPage />} />
          <Route path="analises/cep" element={<CepAnalysisPage />} />
          <Route path="analises/kanban" element={<KanbanPage />} />
          </Route>
          <Route element={<ProtectedRoute admin />}>
            <Route path="admin" element={<AdminHubPage />} />
            <Route path="admin/usuarios" element={<AdminHubPage defaultTab="usuarios" />} />
          </Route>
          <Route element={<ProtectedRoute admin />}><Route path="admin/recargas-historicas" element={<HistoricalReloadPage />} /></Route>
          <Route element={<ProtectedRoute roles={["superadmin"]} />}><Route path="admin/saude-banco" element={<DatabaseHealthPage />} /></Route>
          <Route path="dashboards/:dashboardId" element={<DashboardEntryPage />} />
          <Route path="*" element={<NotFoundPage />} />
          <Route path="/redirect" element={<Navigate to="/" replace />} />
        </Route></Route>
      </Routes>
    </AuthProvider></ErrorBoundary>
  );
}
