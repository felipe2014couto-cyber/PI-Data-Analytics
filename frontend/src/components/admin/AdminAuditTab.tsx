import { Fragment, useCallback, useEffect, useState } from "react";
import { Alert, Badge, Button, Card, Form, Spinner, Table } from "react-bootstrap";
import { adminOpsApi } from "../../api";
import type { AuditLogItem } from "../../types";

function formatDt(value?: string | null): string {
  if (!value) return "-";
  const dt = new Date(value);
  return Number.isNaN(dt.getTime()) ? value : dt.toLocaleString("pt-BR");
}

export function AdminAuditTab() {
  const [items, setItems] = useState<AuditLogItem[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [resourceFilter, setResourceFilter] = useState("");
  const [offset, setOffset] = useState(0);
  const [expandedId, setExpandedId] = useState<number | null>(null);
  const limit = 30;

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const page = await adminOpsApi.listAudit({
        search: search.trim() || undefined,
        resource_type: resourceFilter || undefined,
        limit,
        offset,
      });
      setItems(page.items);
      setTotal(page.total);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Erro ao carregar auditoria.");
    } finally {
      setLoading(false);
    }
  }, [offset, resourceFilter, search]);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <Card className="piad-card">
      <Card.Header className="d-flex justify-content-between align-items-center flex-wrap gap-2">
        <span>Trilha de auditoria ({total})</span>
        <div className="d-flex align-items-center gap-2 flex-wrap">
          <Form.Select
            size="sm"
            style={{ width: 175 }}
            value={resourceFilter}
            onChange={(e) => {
              setOffset(0);
              setResourceFilter(e.target.value);
            }}
          >
            <option value="">Todos os recursos</option>
            <option value="external_connection">Conexões externas</option>
            <option value="system_setting">Política de consultas</option>
            <option value="user">Usuários</option>
            <option value="user_session">Sessões</option>
            <option value="auth">Autenticação</option>
            <option value="system_error">Erros</option>
          </Form.Select>
          <Form.Control
            size="sm"
            style={{ width: 220 }}
            placeholder="Buscar resumo, ação ou usuário"
            value={search}
            onChange={(e) => {
              setOffset(0);
              setSearch(e.target.value);
            }}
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
            <Spinner animation="border" size="sm" className="me-2" /> Carregando registros de auditoria...
          </div>
        ) : items.length === 0 ? (
          <div className="piad-empty">Nenhum evento de auditoria encontrado.</div>
        ) : (
          <>
            <Table responsive hover className="mb-2">
              <thead>
                <tr>
                  <th>Data / Hora</th>
                  <th>Usuário</th>
                  <th>Ação</th>
                  <th>Recurso</th>
                  <th>Resumo</th>
                  <th>IP</th>
                  <th className="text-end">Detalhes</th>
                </tr>
              </thead>
              <tbody>
                {items.map((item) => (
                  <Fragment key={item.id}>
                    <tr>
                      <td className="small text-nowrap">{formatDt(item.created_at)}</td>
                      <td className="fw-semibold">{item.actor_username}</td>
                      <td>
                        <Badge bg="light" text="dark" className="border">
                          {item.action}
                        </Badge>
                      </td>
                      <td className="small text-muted">
                        {item.resource_type}
                        {item.resource_id ? ` #${item.resource_id}` : ""}
                      </td>
                      <td>{item.summary}</td>
                      <td className="small text-muted">{item.ip_address ?? "-"}</td>
                      <td className="text-end">
                        {item.metadata_json ? (
                          <Button
                            size="sm"
                            variant="outline-secondary"
                            onClick={() => setExpandedId(expandedId === item.id ? null : item.id)}
                          >
                            {expandedId === item.id ? "Ocultar" : "Ver"}
                          </Button>
                        ) : (
                          "-"
                        )}
                      </td>
                    </tr>
                    {expandedId === item.id && item.metadata_json && (
                      <tr>
                        <td colSpan={7} className="bg-light">
                          <pre className="small mb-0" style={{ whiteSpace: "pre-wrap" }}>
                            {JSON.stringify(item.metadata_json, null, 2)}
                          </pre>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                ))}
              </tbody>
            </Table>
            <div className="piad-pagination">
              <span className="piad-pagination__info">
                Exibindo {offset + 1}–{Math.min(offset + items.length, total)} de {total}
              </span>
              <div className="d-flex gap-2">
                <Button
                  size="sm"
                  variant="outline-secondary"
                  disabled={offset === 0}
                  onClick={() => setOffset(Math.max(0, offset - limit))}
                >
                  Anterior
                </Button>
                <Button
                  size="sm"
                  variant="outline-secondary"
                  disabled={offset + limit >= total}
                  onClick={() => setOffset(offset + limit)}
                >
                  Próxima
                </Button>
              </div>
            </div>
          </>
        )}
      </Card.Body>
    </Card>
  );
}
