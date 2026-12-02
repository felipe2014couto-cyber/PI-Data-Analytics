import { Fragment, useCallback, useEffect, useState } from "react";
import { Alert, Badge, Button, Card, Form, Spinner, Table } from "react-bootstrap";
import { adminOpsApi } from "../../api";
import type { SystemErrorItem } from "../../types";

interface AdminErrorsTabProps {
  onUnresolvedCountChange?: (count: number) => void;
}

function formatDt(value?: string | null): string {
  if (!value) return "-";
  const dt = new Date(value);
  return Number.isNaN(dt.getTime()) ? value : dt.toLocaleString("pt-BR");
}

export function AdminErrorsTab({ onUnresolvedCountChange }: AdminErrorsTabProps) {
  const [items, setItems] = useState<SystemErrorItem[]>([]);
  const [total, setTotal] = useState(0);
  const [unresolvedCount, setUnresolvedCount] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [resolvedFilter, setResolvedFilter] = useState<"open" | "resolved" | "all">("open");
  const [sourceFilter, setSourceFilter] = useState("");
  const [expandedId, setExpandedId] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const page = await adminOpsApi.listErrors({
        resolved: resolvedFilter,
        source: sourceFilter || undefined,
        limit: 50,
      });
      setItems(page.items);
      setTotal(page.total);
      setUnresolvedCount(page.unresolved_count);
      onUnresolvedCountChange?.(page.unresolved_count);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Erro ao carregar registros de falha.");
    } finally {
      setLoading(false);
    }
  }, [onUnresolvedCountChange, resolvedFilter, sourceFilter]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleResolveOne = async (id: number) => {
    setBusy(true);
    try {
      await adminOpsApi.resolveError(id);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Falha ao resolver erro.");
    } finally {
      setBusy(false);
    }
  };

  const handleResolveAll = async () => {
    setBusy(true);
    try {
      await adminOpsApi.resolveAllErrors();
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Falha ao resolver todos.");
    } finally {
      setBusy(false);
    }
  };

  const handleClearResolved = async () => {
    setBusy(true);
    try {
      await adminOpsApi.clearResolvedErrors();
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Falha ao limpar resolvidos.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card className="piad-card">
      <Card.Header className="d-flex justify-content-between align-items-center flex-wrap gap-2">
        <span>Central de erros ({total})</span>
        <div className="d-flex align-items-center gap-2 flex-wrap">
          <Form.Select
            size="sm"
            style={{ width: 145 }}
            value={resolvedFilter}
            onChange={(e) => setResolvedFilter(e.target.value as "open" | "resolved" | "all")}
          >
            <option value="open">Em aberto ({unresolvedCount})</option>
            <option value="resolved">Resolvidos</option>
            <option value="all">Todos</option>
          </Form.Select>
          <Form.Select
            size="sm"
            style={{ width: 160 }}
            value={sourceFilter}
            onChange={(e) => setSourceFilter(e.target.value)}
          >
            <option value="">Todas as origens</option>
            <option value="api">API</option>
            <option value="pi_web_api">PI Web API</option>
            <option value="sip_oracle">SIP Oracle</option>
            <option value="connection_test">Teste de conexão</option>
          </Form.Select>
          {unresolvedCount > 0 && (
            <Button size="sm" variant="outline-success" disabled={busy} onClick={() => void handleResolveAll()}>
              Resolver todos
            </Button>
          )}
          <Button size="sm" variant="outline-secondary" disabled={busy} onClick={() => void handleClearResolved()}>
            Limpar resolvidos
          </Button>
          <Button size="sm" variant="outline-secondary" disabled={loading} onClick={() => void load()}>
            Atualizar
          </Button>
        </div>
      </Card.Header>
      <Card.Body>
        {error && <Alert variant="danger">{error}</Alert>}
        {loading ? (
          <div className="piad-loading">
            <Spinner animation="border" size="sm" className="me-2" /> Carregando erros...
          </div>
        ) : items.length === 0 ? (
          <div className="piad-empty">Nenhum erro registrado para este filtro.</div>
        ) : (
          <Table responsive hover className="mb-0">
            <thead>
              <tr>
                <th>Data / Hora</th>
                <th>Origem</th>
                <th>Código</th>
                <th>Mensagem</th>
                <th>Rota / Usuário</th>
                <th>Status</th>
                <th className="text-end">Ações</th>
              </tr>
            </thead>
            <tbody>
              {items.map((item) => (
                <Fragment key={item.id}>
                  <tr>
                    <td className="small text-nowrap">{formatDt(item.created_at)}</td>
                    <td>
                      <Badge bg={item.severity === "critical" ? "danger" : "warning"} text={item.severity === "critical" ? undefined : "dark"}>
                        {item.source}
                      </Badge>
                    </td>
                    <td className="small">{item.code ?? "-"}</td>
                    <td>{item.message}</td>
                    <td className="small text-muted">
                      {item.request_method ? `${item.request_method} ` : ""}
                      {item.request_path ?? "-"}
                      {item.actor_username ? ` (${item.actor_username})` : ""}
                    </td>
                    <td>
                      {item.resolved ? (
                        <Badge bg="success">Resolvido</Badge>
                      ) : (
                        <Badge bg="danger">Em aberto</Badge>
                      )}
                    </td>
                    <td className="text-end">
                      <div className="d-inline-flex gap-1">
                        {item.details && (
                          <Button
                            size="sm"
                            variant="outline-secondary"
                            onClick={() => setExpandedId(expandedId === item.id ? null : item.id)}
                          >
                            {expandedId === item.id ? "Ocultar" : "Detalhes"}
                          </Button>
                        )}
                        {!item.resolved && (
                          <Button
                            size="sm"
                            variant="outline-success"
                            disabled={busy}
                            onClick={() => void handleResolveOne(item.id)}
                          >
                            Resolver
                          </Button>
                        )}
                      </div>
                    </td>
                  </tr>
                  {expandedId === item.id && item.details && (
                    <tr>
                      <td colSpan={7} className="bg-light">
                        <pre className="small mb-0" style={{ whiteSpace: "pre-wrap" }}>
                          {item.details}
                        </pre>
                      </td>
                    </tr>
                  )}
                </Fragment>
              ))}
            </tbody>
          </Table>
        )}
      </Card.Body>
    </Card>
  );
}
