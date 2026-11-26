import { Navigate, Route, Routes } from "react-router-dom";

import { MainLayout } from "./layouts/MainLayout";
import { DashboardMenuPage, DashboardEntryPage } from "./pages/DashboardMenuPage";
import { KanbanPage } from "./pages/KanbanPage";
import { DashboardPage } from "./pages/DashboardPage";
import { EquipmentsPage } from "./pages/EquipmentsPage";
import { SectionsPage } from "./pages/SectionsPage";
import { VariableTypesPage } from "./pages/VariableTypesPage";
import { PiTagsPage } from "./pages/PiTagsPage";
import { DatabaseTagsPage } from "./pages/DatabaseTagsPage";
import { DataVisualizationPage } from "./pages/DataVisualizationPage";
import { CepAnalysisPage } from "./pages/CepAnalysisPage";
import { NotFoundPage } from "./pages/NotFoundPage";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { roleHome } from "./auth/permissions";
import { useAuth } from "./auth/AuthContext";
import { AuthProvider } from "./auth/AuthContext";
import { ProtectedRoute } from "./auth/ProtectedRoute";
import { LoginPage } from "./pages/LoginPage";
import { AdminUsersPage } from "./pages/AdminUsersPage";
import { RequiredPasswordChangePage } from "./pages/RequiredPasswordChangePage";
import { HistoricalReloadPage } from "./pages/HistoricalReloadPage";
import { DatabaseHealthPage } from "./pages/DatabaseHealthPage";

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
          <Route element={<ProtectedRoute roles={["superadmin", "operator", "user"]} />}>
          <Route path="analises/visualizacao" element={<DataVisualizationPage />} />
          <Route path="analises/cep" element={<CepAnalysisPage />} />
          <Route path="analises/kanban" element={<KanbanPage />} />
          </Route>
          <Route element={<ProtectedRoute admin />}><Route path="admin/usuarios" element={<AdminUsersPage />} /></Route>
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
