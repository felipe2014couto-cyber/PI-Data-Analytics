import { FormEvent, useEffect, useState } from "react";
import { Alert, Button, Card, Form, Modal, Table } from "react-bootstrap";
import { adminUsersApi, equipmentsApi } from "../api";
import { useAuth } from "../auth/AuthContext";
import { ROLE_LABELS } from "../auth/permissions";
import type { AuthUser, Equipment, UserRole } from "../types";

export function AdminUsersPage() {
  const { user: actor } = useAuth();
  const backendReady = actor?.equipment_ids !== undefined;
  const superadmin = actor?.role === "superadmin";
  const [users, setUsers] = useState<AuthUser[]>([]);
  const [equipments, setEquipments] = useState<Equipment[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [showEditor, setShowEditor] = useState(false);
  const [editing, setEditing] = useState<AuthUser | null>(null);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [role, setRole] = useState<UserRole>("operator");
  const [grants, setGrants] = useState<number[]>([]);
  const [filter, setFilter] = useState("");
  const [userSearch, setUserSearch] = useState("");
  const [saving, setSaving] = useState(false);
  const [resetUser, setResetUser] = useState<AuthUser | null>(null);
  const [resetPassword, setResetPassword] = useState("");
  const message = (error: unknown) => error instanceof Error ? error.message : "Não foi possível concluir a alteração.";
  const load = async () => {
    try {
      const list = await adminUsersApi.list();
      setUsers(list); setError(null);
    } catch (error) { setError(message(error)); }
  };
  useEffect(() => {
    void load();
    let active = true;
    void (async () => {
      try {
        let page = 1, pages = 1;
        const items: Equipment[] = [];
        do { const response = await equipmentsApi.list({ page, page_size: 200 }); items.push(...response.items); pages = response.pages; page += 1; } while (page <= pages);
        if (active) setEquipments(items);
      } catch { if (active) setError("Não foi possível carregar os equipamentos para liberação."); }
    })();
    return () => { active = false; };
  }, []);

  const edit = (target: AuthUser | null) => {
    setEditing(target); setUsername(target?.username ?? ""); setPassword("");
    setRole(target?.role === "user" ? "operator" : target?.role ?? "operator");
    setGrants(target?.equipment_ids ?? []); setFilter(""); setError(null); setShowEditor(true);
  };
  const save = async (event: FormEvent) => {
    event.preventDefault(); setSaving(true); setError(null);
    const assignment = role === "operator" ? { equipment_ids: grants } : {};
    try {
      if (editing) await adminUsersApi.update(editing.id, { username, role, ...assignment });
      else await adminUsersApi.create({ username, password, role, ...assignment });
      setShowEditor(false); setSuccess(editing ? "Usuário atualizado. Alterações de acesso encerram as sessões anteriores." : "Usuário criado. A senha deverá ser alterada no primeiro acesso.");
      await load();
    } catch (error) { setError(message(error)); }
    finally { setSaving(false); }
  };
  const activate = async (target: AuthUser) => {
    try { await adminUsersApi.update(target.id, { is_active: !target.is_active }); await load(); }
    catch (error) { setError(message(error)); }
  };
  const reset = async (event: FormEvent) => {
    event.preventDefault(); if (!resetUser) return; setSaving(true);
    try { await adminUsersApi.resetPassword(resetUser.id, resetPassword); setResetUser(null); setResetPassword(""); setSuccess("Senha redefinida. A troca será obrigatória no próximo acesso."); }
    catch (error) { setError(message(error)); }
    finally { setSaving(false); }
  };
  const visible = equipments.filter(item => `${item.code} ${item.name}`.toLocaleLowerCase().includes(filter.toLocaleLowerCase()));
  const filteredUsers = users.filter((item) => {
    const query = userSearch.trim().toLocaleLowerCase();
    if (!query) return true;
    const roleLabel = ROLE_LABELS[item.role]?.toLocaleLowerCase() ?? "";
    return item.username.toLocaleLowerCase().includes(query) || roleLabel.includes(query);
  });

  return <>
    <Card className="piad-card">
      <Card.Header className="d-flex justify-content-between align-items-center flex-wrap gap-2">
        <span>Gestão de usuários</span>
        <div className="d-flex align-items-center gap-2">
          <Form.Control
            size="sm"
            style={{ width: 220 }}
            value={userSearch}
            onChange={(event) => setUserSearch(event.target.value)}
            placeholder="Buscar usuário ou perfil"
            aria-label="Buscar usuário"
          />
          <Button size="sm" disabled={!backendReady} onClick={() => edit(null)}>Novo usuário</Button>
        </div>
      </Card.Header>
      <Card.Body>
        {!backendReady && <Alert variant="warning">A atualização de perfis está aguardando a migração do banco e o reinício do serviço.</Alert>}
        {!superadmin && <p className="text-muted">Administradores gerenciam apenas Operadores e seus equipamentos liberados.</p>}
        {error && !showEditor && !resetUser ? <Alert variant="danger">{error}</Alert> : null}
        {success && <Alert variant="success" dismissible onClose={() => setSuccess(null)}>{success}</Alert>}
        <Table responsive><thead><tr><th>Usuário</th><th>Perfil</th><th>Equipamentos liberados</th><th>Estado</th><th>Ações</th></tr></thead><tbody>
          {filteredUsers.map(target => <tr key={target.id}>
            <td>{target.username}</td><td>{ROLE_LABELS[target.role]}</td>
            <td>{target.role === "operator" || target.role === "user" ? (target.equipment_ids?.map(id => equipments.find(item => item.id === id)?.code ?? `#${id}`).join(", ") || "Nenhum equipamento") : "Todos"}</td>
            <td>{target.is_active ? "Ativo" : "Inativo"}</td><td><div className="d-flex gap-1 flex-wrap">
              <Button size="sm" variant="outline-primary" disabled={!backendReady} onClick={() => edit(target)}>Editar usuário e acessos</Button>
              <Button size="sm" variant="outline-warning" disabled={!backendReady} onClick={() => void activate(target)}>{target.is_active ? "Desativar" : "Ativar"}</Button>
              <Button size="sm" variant="outline-danger" disabled={!backendReady} onClick={() => { setError(null); setResetUser(target); }}>Redefinir senha</Button>
            </div></td>
          </tr>)}
        </tbody></Table>
      </Card.Body>
    </Card>
    <Modal show={showEditor} onHide={() => !saving && setShowEditor(false)} size="lg"><Form onSubmit={save}>
      <Modal.Header closeButton={!saving}><Modal.Title>{editing ? "Editar usuário e acessos" : "Novo usuário"}</Modal.Title></Modal.Header>
      <Modal.Body>
        {error && <Alert variant="danger">{error}</Alert>}
        <Form.Group className="mb-3" controlId="managed-username"><Form.Label>Usuário</Form.Label><Form.Control value={username} onChange={event => setUsername(event.target.value)} disabled={saving} required /></Form.Group>
        {!editing && <Form.Group className="mb-3" controlId="managed-password"><Form.Label>Senha inicial</Form.Label><Form.Control type="password" minLength={5} maxLength={128} value={password} onChange={event => setPassword(event.target.value)} disabled={saving} required /></Form.Group>}
        <Form.Group className="mb-3" controlId="managed-role"><Form.Label>Perfil</Form.Label>
          <Form.Select value={role} disabled={saving} onChange={event => setRole(event.target.value as UserRole)}>
            <option value="operator">Operador</option>
            {superadmin && <><option value="admin">Administrador</option><option value="superadmin">Superadmin</option></>}
          </Form.Select>
        </Form.Group>
        {role === "operator" && <fieldset disabled={saving}>
          <legend className="h6">Equipamentos liberados</legend>
          <Form.Control aria-label="Buscar equipamentos para liberar" value={filter} onChange={event => setFilter(event.target.value)} placeholder="Buscar por código ou nome" className="mb-2" />
          <div className="d-flex gap-2 mb-2"><Button size="sm" variant="outline-secondary" onClick={() => setGrants(equipments.map(item => item.id))}>Liberar todos</Button><Button size="sm" variant="outline-secondary" onClick={() => setGrants([])}>Remover liberações</Button></div>
          <div className="border rounded p-2" style={{ maxHeight: 260, overflowY: "auto" }}>
            {visible.map(item => <Form.Check type="checkbox" id={`equipment-access-${item.id}`} key={item.id} label={`${item.code} — ${item.name}${item.active ? "" : " (inativo)"}`} checked={grants.includes(item.id)}
              onChange={event => setGrants(current => event.target.checked ? [...current, item.id] : current.filter(id => id !== item.id))} />)}
            {!visible.length && <span className="text-muted">Nenhum equipamento encontrado.</span>}
          </div>
          <div className="small text-muted mt-2">{grants.length ? `${grants.length} equipamento(s) liberado(s).` : "Sem liberações, o Operador não terá equipamentos disponíveis nas análises."}</div>
        </fieldset>}
      </Modal.Body>
      <Modal.Footer><Button variant="secondary" disabled={saving} onClick={() => setShowEditor(false)}>Cancelar</Button><Button type="submit" disabled={saving}>{saving ? "Salvando..." : editing ? "Salvar" : "Criar"}</Button></Modal.Footer>
    </Form></Modal>
    <Modal show={Boolean(resetUser)} onHide={() => !saving && setResetUser(null)}><Form onSubmit={reset}>
      <Modal.Header closeButton={!saving}><Modal.Title>Redefinir senha</Modal.Title></Modal.Header><Modal.Body>{error && <Alert variant="danger">{error}</Alert>}<Form.Control aria-label="Nova senha do usuário" type="password" minLength={5} maxLength={128} value={resetPassword} onChange={event => setResetPassword(event.target.value)} disabled={saving} required /></Modal.Body>
      <Modal.Footer><Button variant="secondary" disabled={saving} onClick={() => setResetUser(null)}>Cancelar</Button><Button type="submit" disabled={saving} variant="danger">Redefinir</Button></Modal.Footer>
    </Form></Modal>
  </>;
}
