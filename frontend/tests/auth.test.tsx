import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { apiMock, mockApiModule, equipmentFixture, piTagFixture } from "./mocks/api";

vi.mock("../src/api", () => mockApiModule());
import App from "../src/App";

const admin = { id: "a", username: "admin", role: "superadmin" as const, equipment_ids: [] as number[], is_active: true, must_change_password: false, created_at: "2026-01-01", updated_at: "2026-01-01", last_login_at: null };
const common = { ...admin, id: "u", username: "common", role: "user" as const };
const renderAt = (path: string) => render(<MemoryRouter initialEntries={[path]}><App /></MemoryRouter>);

describe("autenticação local", () => {
  beforeEach(() => {
    vi.clearAllMocks(); apiMock.authMe.mockResolvedValue(admin); apiMock.authChangePassword.mockResolvedValue(admin); apiMock.adminListUsers.mockResolvedValue([admin, common]);
    const page = { items: [], page: 1, page_size: 200, pages: 1, total: 0 };
    apiMock.listEquipments.mockResolvedValue({ ...page, items: [equipmentFixture], total: 1 });
    apiMock.listSections.mockResolvedValue(page); apiMock.listVariableTypes.mockResolvedValue(page);
    apiMock.listPiTags.mockResolvedValue(page); apiMock.listSipSources.mockResolvedValue([]);
    apiMock.piHealth.mockResolvedValue({ status: "not_configured" }); apiMock.visualConfigList.mockResolvedValue([]);
  });

  it("exibe login sem cadastro público quando não autenticado", async () => {
    apiMock.authMe.mockRejectedValue(new Error("401")); renderAt("/");
    expect(await screen.findByTestId("login-submit")).toBeInTheDocument();
    expect(screen.queryByText(/cadastro|registrar/i)).not.toBeInTheDocument();
  });

  it("login envia credenciais, não usa storage e abre a aplicação", async () => {
    apiMock.authMe.mockRejectedValue(new Error("401")); apiMock.authLogin.mockResolvedValue(admin);
    const local = vi.spyOn(Storage.prototype, "setItem"); renderAt("/");
    fireEvent.change(await screen.findByTestId("login-username"), { target: { value: "admin" } });
    fireEvent.change(screen.getByTestId("login-password"), { target: { value: "secret-value" } });
    fireEvent.click(screen.getByTestId("login-submit"));
    await waitFor(() => expect(apiMock.authLogin).toHaveBeenCalledWith("admin", "secret-value"));
    expect(await screen.findByText("Painel inicial")).toBeInTheDocument(); expect(local).not.toHaveBeenCalled(); local.mockRestore();
  });

  it("login inválido mostra erro controlado", async () => {
    apiMock.authMe.mockRejectedValue(new Error("401")); apiMock.authLogin.mockRejectedValue(new Error("401")); renderAt("/login");
    fireEvent.change(await screen.findByTestId("login-username"), { target: { value: "x" } }); fireEvent.change(screen.getByTestId("login-password"), { target: { value: "x" } }); fireEvent.click(screen.getByTestId("login-submit"));
    expect(await screen.findByRole("alert")).toHaveTextContent("Credenciais inválidas");
  });

  it("/auth/me restaura sessão sem consultar o PI", async () => {
    renderAt("/"); expect(await screen.findByText("admin")).toBeInTheDocument(); expect(apiMock.authMe).toHaveBeenCalledOnce(); expect(apiMock.timeSeriesQuery).not.toHaveBeenCalled();
  });

  it("logout limpa estado e não consulta ou cancela no PI", async () => {
    apiMock.authLogout.mockResolvedValue(undefined); renderAt("/"); fireEvent.click(await screen.findByText("Sair"));
    expect(await screen.findByTestId("login-submit")).toBeInTheDocument(); expect(apiMock.timeSeriesQuery).not.toHaveBeenCalled(); expect(apiMock.cancelQuery).not.toHaveBeenCalled();
  });

  it("usuário comum não vê nem acessa administração", async () => {
    apiMock.authMe.mockResolvedValue(common); renderAt("/admin/usuarios"); expect(await screen.findByTestId("data-visualization-page")).toBeInTheDocument(); expect(screen.queryByText("Gestão de usuários")).not.toBeInTheDocument();
  });

  it("abre o painel RB3 e salva a grade de componentes", async () => {
    const menuKey = "pi-dashboard-menu";
    const gridKey = "pi-rb3-grid:rb3-test";
    localStorage.setItem(menuKey, JSON.stringify([{ id: "rb3-test", name: "RB3", parentId: null }]));
    try {
      renderAt("/dashboards/rb3-test");
      expect(await screen.findByRole("heading", { name: "RB3 · Processo Conforme" })).toBeInTheDocument();
      expect(screen.getByRole("heading", { name: "Ranking CEP" })).toBeInTheDocument();
      expect(screen.getByRole("heading", { name: "Produção por turno" })).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Editar grade" }));
      expect(screen.getAllByRole("button", { name: "Redimensionar Conformidade geral" })).toHaveLength(8);
      fireEvent.click(screen.getByRole("button", { name: "Adicionar indicador" }));
      const indicator = screen.getByRole("heading", { name: "Indicador" });
      fireEvent.contextMenu(indicator, { clientX: 120, clientY: 90 });
      fireEvent.click(screen.getByRole("button", { name: "Editar" }));
      fireEvent.change(screen.getByLabelText("Conteúdo"), { target: { value: "cep-indicator" } });
      expect(within(screen.getByLabelText("Indicador CEP")).getByRole("option", { name: "Forno" })).toBeInTheDocument();
      fireEvent.change(screen.getByLabelText("Conteúdo"), { target: { value: "line" } });
      expect(await within(screen.getByLabelText("Equipamento")).findByRole("option", { name: /RB/ })).toBeInTheDocument();
      expect(screen.queryByLabelText("Indicador CEP")).not.toBeInTheDocument();
      apiMock.listPiTags.mockResolvedValue({ items: [piTagFixture, { ...piTagFixture, id: 2, pi_tag_name: "RB3.FORNO.TEMP2" }], pages: 1 });
      apiMock.timeSeriesQuery.mockResolvedValue({ series: [], errors: [] });
      fireEvent.change(screen.getByLabelText("Equipamento"), { target: { value: String(equipmentFixture.id) } });
      await within(screen.getByLabelText("Variável")).findByRole("option", { name: /RB3\.FURNO\.TEMP/ });
      fireEvent.change(screen.getByLabelText("Variável"), { target: { value: "1" } });
      fireEvent.click(screen.getByRole("button", { name: "Adicionar variável" }));
      fireEvent.change(screen.getByLabelText("Variável 2"), { target: { value: "2" } });
      fireEvent.click(screen.getByRole("button", { name: "Aplicar ao cartão" }));
      await waitFor(() => expect(apiMock.timeSeriesQuery).toHaveBeenCalledWith(
        expect.objectContaining({ tag_ids: [1, 2], relative_period: true }), expect.any(AbortSignal),
      ));
      fireEvent.contextMenu(screen.getByRole("heading", { name: "Linha temporal" }));
      fireEvent.click(screen.getByRole("button", { name: "Editar" }));

      fireEvent.change(screen.getByLabelText("Conteúdo"), { target: { value: "manual-value" } });
      fireEvent.change(screen.getByLabelText("Título"), { target: { value: "Velocidade de referência" } });
      fireEvent.change(screen.getByLabelText("Valor"), { target: { value: "12" } });
      fireEvent.change(screen.getByLabelText("Unidade"), { target: { value: "m/min" } });
      fireEvent.click(screen.getByRole("button", { name: "Aplicar ao cartão" }));
      expect(screen.getByText("12 m/min")).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Salvar grade" }));
      expect(JSON.parse(localStorage.getItem(gridKey) ?? "[]")).toHaveLength(15);
      expect(JSON.parse(localStorage.getItem(gridKey) ?? "[]").at(-1).indicatorId).toBe("manual-value");
      expect(JSON.parse(localStorage.getItem(gridKey) ?? "[]")[0].id).toBe("overall");
    } finally {
      localStorage.removeItem(menuKey);
      localStorage.removeItem(gridKey);
    }
  });

  it("abre a configuração de dashboards pelo menu administrativo", async () => {
    apiMock.authMe.mockResolvedValue({ ...admin, role: "admin" });
    renderAt("/cadastros/equipamentos");
    fireEvent.click(await screen.findByRole("link", { name: "Configurar Dashboards" }));
    expect(await screen.findByRole("heading", { name: "Configurar Dashboards" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Adicionar dashboard" })).toBeInTheDocument();
  });

  it("administrador lista usuários e alterações não consultam o PI", async () => {
    renderAt("/admin/usuarios"); expect(await screen.findByText("Gestão de usuários")).toBeInTheDocument(); expect(screen.getByText("common")).toBeInTheDocument(); expect(apiMock.adminListUsers).toHaveBeenCalledOnce(); expect(apiMock.timeSeriesQuery).not.toHaveBeenCalled();
  });

  it("formulários de senha usam limites de 5 a 128 caracteres", async () => {
    renderAt("/admin/usuarios");
    fireEvent.click(await screen.findByText("Novo usuário"));
    const initial = screen.getByRole("dialog").querySelector('input[type="password"]') as HTMLInputElement;
    expect(initial.minLength).toBe(5); expect(initial.maxLength).toBe(128);
    fireEvent.click(screen.getByText("Cancelar"));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    fireEvent.click(screen.getByText("Alterar senha"));
    const own = screen.getByRole("dialog").querySelectorAll('input[type="password"]')[1] as HTMLInputElement;
    expect(own.minLength).toBe(5); expect(own.maxLength).toBe(128);
  });

  it("evento 401 encerra a sessão e redireciona", async () => {
    renderAt("/"); await screen.findByText("admin"); window.dispatchEvent(new CustomEvent("pads:unauthorized")); expect(await screen.findByTestId("login-submit")).toBeInTheDocument();
  });

  it("usuário pendente não contorna a troca obrigatória por URL direta", async () => {
    apiMock.authMe.mockResolvedValue({ ...common, must_change_password: true });
    renderAt("/analises/visualizacao");
    expect(await screen.findByText("Troca obrigatória de senha")).toBeInTheDocument();
    expect(screen.queryByTestId("data-visualization-page")).not.toBeInTheDocument();
    expect(apiMock.timeSeriesQuery).not.toHaveBeenCalled();
  });

  it("troca obrigatória confirma a senha e libera a aplicação", async () => {
    const pending = { ...common, must_change_password: true };
    apiMock.authMe.mockResolvedValue(pending); apiMock.authChangePassword.mockResolvedValue(common);
    renderAt("/trocar-senha");
    fireEvent.change(await screen.findByTestId("required-current-password"), { target: { value: "admin" } });
    fireEvent.change(screen.getByTestId("required-new-password"), { target: { value: "nova1" } });
    fireEvent.change(screen.getByTestId("required-confirm-password"), { target: { value: "nova1" } });
    fireEvent.click(screen.getByRole("button", { name: "Alterar senha" }));
    await waitFor(() => expect(apiMock.authChangePassword).toHaveBeenCalledWith("admin", "nova1"));
    expect(await screen.findByTestId("data-visualization-page")).toBeInTheDocument();
  });
  it("Administrador acessa Análises e módulos administrativos, mas não acessa Saúde do Banco", async () => {
    apiMock.authMe.mockResolvedValue({ ...admin, role: "admin" });
    renderAt("/admin/saude-banco");
    await screen.findByRole("heading", { name: "Equipamentos" });
    expect(screen.getByRole("link", { name: "Usuários" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Recargas históricas" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Visualização de Dados" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Tabelas" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Análise CEP" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Kanban" })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Saúde do Banco" })).not.toBeInTheDocument();
  });

  it("Operador vê apenas os links de CEP e Visualização", async () => {
    apiMock.authMe.mockResolvedValue({ ...common, role: "operator", equipment_ids: [1] });
    renderAt("/analises/visualizacao");
    await screen.findByTestId("data-visualization-page");
    expect(screen.getByRole("link", { name: "Visualização de Dados" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Análise CEP" })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Equipamentos" })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Usuários" })).not.toBeInTheDocument();
  });

  it("Administrador salva os equipamentos do operador sem opções de promover a admin", async () => {
    apiMock.authMe.mockResolvedValue({ ...admin, role: "admin" });
    apiMock.adminListUsers.mockResolvedValue([{ ...common, role: "operator", equipment_ids: [] }]);
    apiMock.adminUpdateUser.mockResolvedValue({ ...common, equipment_ids: [equipmentFixture.id] });
    renderAt("/admin/usuarios");
    const row = await screen.findByRole("row", { name: /common/ });
    fireEvent.click(within(row).getByText("Editar usuário e acessos"));
    expect(screen.queryByRole("option", { name: "Superadmin" })).not.toBeInTheDocument();
    expect(screen.queryByRole("option", { name: "Administrador" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByLabelText(`${equipmentFixture.code} — ${equipmentFixture.name}`));
    fireEvent.click(screen.getByRole("button", { name: "Salvar" }));
    await waitFor(() => expect(apiMock.adminUpdateUser).toHaveBeenCalledWith(common.id, { username: common.username, role: "operator", equipment_ids: [equipmentFixture.id] }));
  });

});
