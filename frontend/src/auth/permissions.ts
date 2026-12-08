import type { UserRole } from "../types";
export const ROLE_LABELS: Record<UserRole, string> = { superadmin: "Superadmin", admin: "Administrador", operator: "Operador", user: "Operador" };
export const canManage = (role?: UserRole) => role === "superadmin" || role === "admin";
export const canAnalyze = (role?: UserRole) => role === "superadmin" || role === "admin" || role === "operator" || role === "user";
export const roleHome = (role?: UserRole) => role === "superadmin" ? "/" : role === "admin" ? "/cadastros/equipamentos" : "/analises/visualizacao";
