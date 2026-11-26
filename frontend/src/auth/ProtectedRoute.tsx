import { Navigate, Outlet, useLocation, useOutletContext } from "react-router-dom";
import { useAuth } from "./AuthContext";
import { roleHome } from "./permissions";
import type { UserRole } from "../types";

export function ProtectedRoute({ admin = false, roles }: { admin?: boolean; roles?: UserRole[] }) {
  const { user, loading } = useAuth();
  const location = useLocation();
  const outletContext = useOutletContext();
  if (loading) return <div className="p-4">Verificando sessão...</div>;
  if (!user) return <Navigate to="/login" replace state={{ from: location.pathname }} />;
  if (user.must_change_password) return <Navigate to="/trocar-senha" replace />;
  const allowed = roles ?? (admin ? ["superadmin", "admin"] : null);
  if (allowed && !allowed.includes(user.role)) return <Navigate to={roleHome(user.role)} replace />;
  return <Outlet context={outletContext} />;
}
