import { useCallback, useEffect, useState } from "react";
import { Alert, Badge, Button, Card, Form, Spinner, Table } from "react-bootstrap";
import { adminOpsApi } from "../../api";
import { ROLE_LABELS } from "../../auth/permissions";
import type { AdminSession, UserRole } from "../../types";

function formatDt(value?: string | null): string {
  if (!value) return "-";
  const dt = new Date(value);
  return Number.isNaN(dt.getTime()) ? value : dt.toLocaleString("pt-BR");
}

function shortenUa(ua?: string | null): string {
  if (!ua) return "-";
  return ua.length > 52 ? `${ua.slice(0, 49)}...` : ua;
}

export function AdminSessionsTab() {
  const [sessions, setSessions] = useState<AdminSession[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [includeRevoked, setIncludeRevoked] = useState(false);
  const [search, setSearch] = useState("");
  const [busyId, setBusyId] = useState<number | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const list = await adminOpsApi.listSessions({
        include_revoked: includeRevoked,
        search: search.trim() || undefined,
      });
      setSessions(list);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Erro ao carregar sessões.");
    } finally {
      setLoading(false);
    }
  }, [includeRevoked, search]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleRevoke = async (session: AdminSession) => {
    setBusyId(session.id);
    try {
      await adminOpsApi.revokeSession(session.id);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Falha ao encerrar sessão.");
    } finally {
      setBusyId(null);
    }
  };

  return (
    <Card className="piad-card">
      <Card.Header className="d-flex justify-content-between align-items-center flex-wrap gap-2">
        <span>Sessões de usuários</span>
        <div className="d-flex align-items-center gap-2 flex-wrap">
          <Form.Control
            size="sm"
            style={{ width: 220 }}
            placeholder="Filtrar usuário ou IP"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          <Form.Check
            type="switch"
            id="sessions-include-revoked"
            label="Mostrar encerradas"
            checked={includeRevoked}
            onChange={(e) => setIncludeRevoked(e.target.checked)}
          />
          <Button size="sm" variant="outline-secondary" onClick={() => void load()} disabled={loading}>
            Atualizar
          </Button>
        </div>
      </Card.Header>
      <Card.Body>
        {error && <Alert variant="danger">{error}</Alert>}
        {loading ? (
          <div className="piad-loading">
            <Spinner animation="border" size="sm" className="me-2" /> Carregando sessões...
          </div>
        ) : sessions.length === 0 ? (
          <div className="piad-empty">Nenhuma sessão encontrada para os filtros selecionados.</div>
        ) : (
          <Table responsive hover className="mb-0">
            <thead>
              <tr>
                <th>Usuário</th>
                <th>Perfil</th>
                <th>IP</th>
                <th>Navegador / Cliente</th>
                <th>Início</th>
                <th>Última atividade</th>
                <th>Expira em</th>
                <th>Status</th>
                <th className="text-end">Ações</th>
              </tr>
            </thead>
            <tbody>
              {sessions.map((s) => (
                <tr key={s.id}>
                  <td className="fw-semibold">{s.username}</td>
                  <td>{s.role ? (ROLE_LABELS[s.role as UserRole] ?? s.role) : "-"}</td>
                  <td>{s.ip_address ?? "-"}</td>
                  <td title={s.user_agent ?? undefined} className="small text-muted">
                    {shortenUa(s.user_agent)}
                  </td>
                  <td className="small">{formatDt(s.created_at)}</td>
                  <td className="small">{formatDt(s.last_seen_at)}</td>
                  <td className="small">{formatDt(s.expires_at)}</td>
                  <td>
                    {s.is_current && <Badge bg="primary" className="me-1">Atual</Badge>}
                    {s.is_active ? (
                      <Badge bg="success">Ativa</Badge>
                    ) : s.revoked_at ? (
                      <Badge bg="secondary">Encerrada</Badge>
                    ) : (
                      <Badge bg="warning" text="dark">Expirada</Badge>
                    )}
                  </td>
                  <td className="text-end">
                    {s.is_active && (
                      <Button
                        size="sm"
                        variant="outline-danger"
                        disabled={busyId === s.id || s.is_current}
                        onClick={() => void handleRevoke(s)}
                        title={s.is_current ? "Use 'Sair' para encerrar a própria sessão atual" : "Encerrar sessão"}
                      >
                        {busyId === s.id ? "..." : "Encerrar"}
                      </Button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Card.Body>
    </Card>
  );
}
