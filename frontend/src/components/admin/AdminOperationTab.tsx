import { FormEvent, useCallback, useEffect, useState } from "react";
import { Alert, Badge, Button, Card, Col, Form, InputGroup, Modal, Row, Spinner, Table } from "react-bootstrap";
import { Link } from "react-router-dom";
import { adminOpsApi } from "../../api";
import type {
  AdminOpsOverview,
  ConnectionTestResult,
  ExternalConnection,
  ExternalConnectionType,
  QueryPolicy,
} from "../../types";

interface AdminOperationTabProps {
  onOverviewChange?: (overview: AdminOpsOverview) => void;
}

const CONNECTION_TYPE_LABELS: Record<string, string> = {
  pi_web_api: "PI Web API",
  oracle: "Oracle",
  postgres: "PostgreSQL",
  sqlserver: "SQL Server",
  mysql: "MySQL",
  rest_api: "API REST",
};

function defaultPortForType(type: ExternalConnectionType): number {
  if (type === "oracle") return 1521;
  if (type === "postgres") return 5432;
  if (type === "sqlserver") return 1433;
  if (type === "mysql") return 3306;
  return 443;
}

function formatDateTime(value?: string | null): string {
  if (!value) return "Nunca";
  const dt = new Date(value);
  if (Number.isNaN(dt.getTime())) return value;
  return dt.toLocaleString("pt-BR");
}

function statusBadge(status?: string | null) {
  if (status === "ok") return <Badge bg="success">Conectado</Badge>;
  if (status === "error") return <Badge bg="danger">Falha no teste</Badge>;
  return <Badge bg="secondary">Não testado</Badge>;
}

export function AdminOperationTab({ onOverviewChange }: AdminOperationTabProps) {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ variant: "success" | "danger" | "info"; text: string } | null>(null);

  const [overview, setOverview] = useState<AdminOpsOverview | null>(null);
  const [connections, setConnections] = useState<ExternalConnection[]>([]);

  // PI Web API form state
  const [piConnId, setPiConnId] = useState<number | null>(null);
  const [piBaseUrl, setPiBaseUrl] = useState("");
  const [piDataServer, setPiDataServer] = useState("");
  const [piAfHost, setPiAfHost] = useState("");
  const [piAfServer, setPiAfServer] = useState("");
  const [piAuthMode, setPiAuthMode] = useState<"none" | "basic">("none");
  const [piUsername, setPiUsername] = useState("");
  const [piPassword, setPiPassword] = useState("");
  const [piChangeSecret, setPiChangeSecret] = useState(false);
  const [piHasSecret, setPiHasSecret] = useState(false);
  const [piVerifySsl, setPiVerifySsl] = useState(true);
  const [piTimeout, setPiTimeout] = useState(30);
  const [piSaving, setPiSaving] = useState(false);
  const [piTesting, setPiTesting] = useState(false);

  // SIP Oracle form state
  const [sipConnId, setSipConnId] = useState<number | null>(null);
  const [sipHost, setSipHost] = useState("");
  const [sipPort, setSipPort] = useState(1521);
  const [sipServiceName, setSipServiceName] = useState("");
  const [sipUsername, setSipUsername] = useState("");
  const [sipPassword, setSipPassword] = useState("");
  const [sipChangeSecret, setSipChangeSecret] = useState(false);
  const [sipHasSecret, setSipHasSecret] = useState(false);
  const [sipTimezone, setSipTimezone] = useState("America/Sao_Paulo");
  const [sipTimeout, setSipTimeout] = useState(15);
  const [sipMaxRows, setSipMaxRows] = useState(5000);
  const [sipThickMode, setSipThickMode] = useState(false);
  const [sipSaving, setSipSaving] = useState(false);
  const [sipTesting, setSipTesting] = useState(false);

  // Query policy state
  const [policy, setPolicy] = useState<QueryPolicy>({
    pi_query_max_period_days: 366,
    pi_query_visual_max_points_per_tag: 2500,
    timescaledb_query_cache_ttl_seconds: 45,
    sip_oracle_timeout_seconds: 15,
    sip_oracle_max_rows: 5000,
  });
  const [policySaving, setPolicySaving] = useState(false);

  // Extra connection modal state
  const [showConnModal, setShowConnModal] = useState(false);
  const [editingConn, setEditingConn] = useState<ExternalConnection | null>(null);
  const [extraSlug, setExtraSlug] = useState("");
  const [extraName, setExtraName] = useState("");
  const [extraType, setExtraType] = useState<ExternalConnectionType>("postgres");
  const [extraDesc, setExtraDesc] = useState("");
  const [extraHost, setExtraHost] = useState("");
  const [extraPort, setExtraPort] = useState(5432);
  const [extraDatabase, setExtraDatabase] = useState("");
  const [extraUrl, setExtraUrl] = useState("");
  const [extraUser, setExtraUser] = useState("");
  const [extraSecret, setExtraSecret] = useState("");
  const [extraChangeSecret, setExtraChangeSecret] = useState(false);
  const [extraActive, setExtraActive] = useState(true);
  const [extraSaving, setExtraSaving] = useState(false);
  const [testingId, setTestingId] = useState<number | null>(null);

  const hydrateForms = useCallback((ov: AdminOpsOverview, list: ExternalConnection[]) => {
    setOverview(ov);
    onOverviewChange?.(ov);
    setConnections(list);
    setPolicy(ov.query_policy);

    const pi = list.find((c) => c.slug === "pi_web_api");
    if (pi) {
      setPiConnId(pi.id);
      const cfg = pi.config ?? {};
      setPiBaseUrl(String(cfg.base_url ?? ""));
      setPiDataServer(String(cfg.data_server_name ?? ""));
      setPiAfHost(String(cfg.af_host ?? ""));
      setPiAfServer(String(cfg.af_server_name ?? ""));
      setPiAuthMode(cfg.auth_mode === "basic" ? "basic" : "none");
      setPiUsername(String(cfg.username ?? ""));
      setPiVerifySsl(cfg.verify_ssl !== false);
      setPiTimeout(Number(cfg.timeout_seconds ?? 30));
      setPiHasSecret(pi.has_secret);
      setPiPassword("");
      setPiChangeSecret(!pi.has_secret);
    }

    const sip = list.find((c) => c.slug === "sip_oracle");
    if (sip) {
      setSipConnId(sip.id);
      const cfg = sip.config ?? {};
      setSipHost(String(cfg.host ?? ""));
      setSipPort(Number(cfg.port ?? 1521));
      setSipServiceName(String(cfg.service_name ?? ""));
      setSipUsername(String(cfg.username ?? ""));
      setSipTimezone(String(cfg.timezone ?? "America/Sao_Paulo"));
      setSipTimeout(Number(cfg.timeout_seconds ?? 15));
      setSipMaxRows(Number(cfg.max_rows ?? 5000));
      setSipThickMode(Boolean(cfg.thick_mode));
      setSipHasSecret(sip.has_secret);
      setSipPassword("");
      setSipChangeSecret(!sip.has_secret);
    }
  }, [onOverviewChange]);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [ov, list] = await Promise.all([adminOpsApi.overview(), adminOpsApi.listConnections()]);
      hydrateForms(ov, list);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Não foi possível carregar os dados de operação.");
    } finally {
      setLoading(false);
    }
  }, [hydrateForms]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const piPayload = () => ({
    config: {
      base_url: piBaseUrl.trim(),
      data_server_name: piDataServer.trim(),
      af_host: piAfHost.trim(),
      af_server_name: piAfServer.trim(),
      auth_mode: piAuthMode,
      username: piAuthMode === "basic" ? piUsername.trim() : "",
      verify_ssl: piVerifySsl,
      timeout_seconds: piTimeout,
    },
    ...(piChangeSecret && piPassword ? { secret: piPassword } : {}),
    ...(piAuthMode === "none" ? { clear_secret: true } : {}),
  });

  const sipPayload = () => ({
    config: {
      host: sipHost.trim(),
      port: sipPort,
      service_name: sipServiceName.trim(),
      username: sipUsername.trim(),
      timezone: sipTimezone.trim() || "America/Sao_Paulo",
      timeout_seconds: sipTimeout,
      max_rows: sipMaxRows,
      thick_mode: sipThickMode,
    },
    ...(sipChangeSecret && sipPassword ? { secret: sipPassword } : {}),
  });

  const handleSavePi = async (event: FormEvent) => {
    event.preventDefault();
    if (!piConnId) return;
    setPiSaving(true);
    setFeedback(null);
    try {
      await adminOpsApi.updateConnection(piConnId, piPayload());
      await loadAll();
      setFeedback({ variant: "success", text: "Integração PI System salva e aplicada em runtime." });
    } catch (err) {
      setFeedback({ variant: "danger", text: err instanceof Error ? err.message : "Falha ao salvar PI Web API." });
    } finally {
      setPiSaving(false);
    }
  };

  const handleTestPi = async () => {
    if (!piConnId) return;
    setPiTesting(true);
    setFeedback(null);
    try {
      const res: ConnectionTestResult = await adminOpsApi.testConnection(piConnId, {
        config: piPayload().config,
        ...(piChangeSecret && piPassword ? { secret: piPassword } : {}),
      });
      await loadAll();
      setFeedback({
        variant: res.ok ? "success" : "danger",
        text: `PI Web API (${res.duration_ms}ms): ${res.message}`,
      });
    } catch (err) {
      setFeedback({ variant: "danger", text: err instanceof Error ? err.message : "Falha ao testar PI Web API." });
    } finally {
      setPiTesting(false);
    }
  };

  const handleSaveSip = async (event: FormEvent) => {
    event.preventDefault();
    if (!sipConnId) return;
    setSipSaving(true);
    setFeedback(null);
    try {
      await adminOpsApi.updateConnection(sipConnId, sipPayload());
      await loadAll();
      setFeedback({ variant: "success", text: "Integração SIP Oracle salva e aplicada em runtime." });
    } catch (err) {
      setFeedback({ variant: "danger", text: err instanceof Error ? err.message : "Falha ao salvar SIP Oracle." });
    } finally {
      setSipSaving(false);
    }
  };

  const handleTestSip = async () => {
    if (!sipConnId) return;
    setSipTesting(true);
    setFeedback(null);
    try {
      const res = await adminOpsApi.testConnection(sipConnId, {
        config: sipPayload().config,
        ...(sipChangeSecret && sipPassword ? { secret: sipPassword } : {}),
      });
      await loadAll();
      setFeedback({
        variant: res.ok ? "success" : "danger",
        text: `SIP Oracle (${res.duration_ms}ms): ${res.message}`,
      });
    } catch (err) {
      setFeedback({ variant: "danger", text: err instanceof Error ? err.message : "Falha ao testar SIP Oracle." });
    } finally {
      setSipTesting(false);
    }
  };

  const handleSavePolicy = async (event: FormEvent) => {
    event.preventDefault();
    setPolicySaving(true);
    setFeedback(null);
    try {
      await adminOpsApi.updatePolicy({
        pi_query_max_period_days: Number(policy.pi_query_max_period_days),
        pi_query_visual_max_points_per_tag: Number(policy.pi_query_visual_max_points_per_tag),
        timescaledb_query_cache_ttl_seconds: Number(policy.timescaledb_query_cache_ttl_seconds),
        sip_oracle_timeout_seconds: Number(policy.sip_oracle_timeout_seconds),
        sip_oracle_max_rows: Number(policy.sip_oracle_max_rows),
      });
      await loadAll();
      setFeedback({ variant: "success", text: "Política de consultas salva e aplicada." });
    } catch (err) {
      setFeedback({ variant: "danger", text: err instanceof Error ? err.message : "Falha ao salvar política." });
    } finally {
      setPolicySaving(false);
    }
  };

  const openExtraModal = (conn: ExternalConnection | null) => {
    setEditingConn(conn);
    if (conn) {
      const cfg = conn.config ?? {};
      const type = (conn.connection_type as ExternalConnectionType) || "postgres";
      setExtraSlug(conn.slug);
      setExtraName(conn.name);
      setExtraType(type);
      setExtraDesc(conn.description ?? "");
      setExtraHost(String(cfg.host ?? ""));
      setExtraPort(Number(cfg.port ?? defaultPortForType(type)));
      setExtraDatabase(String(cfg.database ?? cfg.service_name ?? ""));
      setExtraUrl(String(cfg.base_url ?? ""));
      setExtraUser(String(cfg.username ?? ""));
      setExtraSecret("");
      setExtraChangeSecret(!conn.has_secret);
      setExtraActive(conn.is_active);
    } else {
      setExtraSlug("");
      setExtraName("");
      setExtraType("postgres");
      setExtraDesc("");
      setExtraHost("");
      setExtraPort(5432);
      setExtraDatabase("");
      setExtraUrl("");
      setExtraUser("");
      setExtraSecret("");
      setExtraChangeSecret(true);
      setExtraActive(true);
    }
    setShowConnModal(true);
  };

  const handleSaveExtra = async (event: FormEvent) => {
    event.preventDefault();
    setExtraSaving(true);
    setFeedback(null);
    const config: Record<string, unknown> =
      extraType === "rest_api" || extraType === "pi_web_api"
        ? { base_url: extraUrl.trim(), username: extraUser.trim() }
        : {
            host: extraHost.trim(),
            port: Number(extraPort),
            ...(extraType === "oracle" ? { service_name: extraDatabase.trim() } : { database: extraDatabase.trim() }),
            username: extraUser.trim(),
          };
    try {
      if (editingConn) {
        await adminOpsApi.updateConnection(editingConn.id, {
          name: extraName.trim(),
          description: extraDesc.trim() || null,
          config,
          is_active: extraActive,
          ...(extraChangeSecret && extraSecret ? { secret: extraSecret } : {}),
        });
      } else {
        await adminOpsApi.createConnection({
          slug: extraSlug.trim().toLowerCase(),
          name: extraName.trim(),
          connection_type: extraType,
          description: extraDesc.trim() || null,
          config,
          secret: extraSecret || undefined,
          is_active: extraActive,
        });
      }
      setShowConnModal(false);
      await loadAll();
      setFeedback({ variant: "success", text: editingConn ? "Conexão atualizada." : "Nova conexão cadastrada." });
    } catch (err) {
      setFeedback({ variant: "danger", text: err instanceof Error ? err.message : "Erro ao salvar conexão." });
    } finally {
      setExtraSaving(false);
    }
  };

  const handleTestExtra = async (conn: ExternalConnection) => {
    setTestingId(conn.id);
    setFeedback(null);
    try {
      const res = await adminOpsApi.testConnection(conn.id);
      await loadAll();
      setFeedback({ variant: res.ok ? "success" : "danger", text: `${conn.name}: ${res.message}` });
    } catch (err) {
      setFeedback({ variant: "danger", text: err instanceof Error ? err.message : "Falha no teste." });
    } finally {
      setTestingId(null);
    }
  };

  const handleDeleteExtra = async (conn: ExternalConnection) => {
    if (!window.confirm(`Remover a conexão '${conn.name}'?`)) return;
    try {
      await adminOpsApi.deleteConnection(conn.id);
      await loadAll();
      setFeedback({ variant: "info", text: `Conexão '${conn.name}' removida.` });
    } catch (err) {
      setFeedback({ variant: "danger", text: err instanceof Error ? err.message : "Não foi possível remover." });
    }
  };

  const piConn = connections.find((c) => c.slug === "pi_web_api");
  const sipConn = connections.find((c) => c.slug === "sip_oracle");
  const extraConnections = connections.filter((c) => !c.is_system_default);

  if (loading && !overview) {
    return (
      <div className="piad-loading">
        <Spinner animation="border" size="sm" className="me-2" /> Carregando configurações de operação...
      </div>
    );
  }

  return (
    <div className="d-flex flex-column gap-3">
      {error && <Alert variant="danger">{error}</Alert>}
      {feedback && (
        <Alert variant={feedback.variant} dismissible onClose={() => setFeedback(null)} className="mb-0">
          {feedback.text}
        </Alert>
      )}

      {/* Integração PI System (PI Web API) */}
      <Card className="piad-card">
        <Card.Header className="d-flex justify-content-between align-items-center flex-wrap gap-2">
          <div>
            <span>Integração PI System (PI Web API)</span>
            <div className="small text-muted fw-normal">
              Restrita a superadministradores. Suporta PI Web API aberto ou Basic Auth em HTTP/HTTPS na rede corporativa.
            </div>
          </div>
          <div className="d-flex align-items-center gap-2">
            {!piVerifySsl && <Badge bg="warning" text="dark">TLS sem validação</Badge>}
            {statusBadge(piConn?.last_test_status)}
          </div>
        </Card.Header>
        <Card.Body>
          <Form onSubmit={handleSavePi}>
            <Row className="g-3">
              <Col md={6}>
                <Form.Label>URL do PI Web API</Form.Label>
                <Form.Control
                  value={piBaseUrl}
                  onChange={(e) => setPiBaseUrl(e.target.value)}
                  placeholder="https://servidor/piwebapi"
                />
              </Col>
              <Col md={3}>
                <Form.Label>Nome do PI Data Archive</Form.Label>
                <Form.Control
                  value={piDataServer}
                  onChange={(e) => setPiDataServer(e.target.value)}
                  placeholder="ex.: pims"
                />
              </Col>
              <Col md={3}>
                <Form.Label>Modo de autenticação</Form.Label>
                <Form.Select
                  value={piAuthMode}
                  onChange={(e) => setPiAuthMode(e.target.value as "none" | "basic")}
                >
                  <option value="none">Sem autenticação (none)</option>
                  <option value="basic">Basic Auth (usuário/senha)</option>
                </Form.Select>
              </Col>

              <Col md={3}>
                <Form.Label>Host/IP Asset Framework (opcional)</Form.Label>
                <Form.Control
                  value={piAfHost}
                  onChange={(e) => setPiAfHost(e.target.value)}
                  placeholder="ex.: 10.247.72.35"
                />
              </Col>
              <Col md={3}>
                <Form.Label>Nome do servidor AF (opcional)</Form.Label>
                <Form.Control
                  value={piAfServer}
                  onChange={(e) => setPiAfServer(e.target.value)}
                  placeholder="ex.: srvpims5"
                />
              </Col>
              <Col md={3}>
                <Form.Label>Timeout HTTP (segundos)</Form.Label>
                <Form.Control
                  type="number"
                  min={1}
                  max={600}
                  value={piTimeout}
                  onChange={(e) => setPiTimeout(Number(e.target.value))}
                />
              </Col>
              <Col md={3} className="d-flex align-items-end">
                <Form.Check
                  type="checkbox"
                  id="pi-verify-ssl"
                  label="Verificar certificado SSL/TLS"
                  checked={piVerifySsl}
                  onChange={(e) => setPiVerifySsl(e.target.checked)}
                />
              </Col>

              {piAuthMode === "basic" && (
                <>
                  <Col md={4}>
                    <Form.Label>Usuário PI Web API</Form.Label>
                    <Form.Control
                      value={piUsername}
                      onChange={(e) => setPiUsername(e.target.value)}
                      placeholder="DOMINIO\\usuario"
                    />
                  </Col>
                  <Col md={4}>
                    <Form.Label>Senha PI Web API</Form.Label>
                    <InputGroup>
                      <Form.Control
                        type="password"
                        value={piChangeSecret ? piPassword : ""}
                        placeholder={piHasSecret && !piChangeSecret ? "••••••••••••••••" : "Digite a senha"}
                        disabled={!piChangeSecret}
                        onChange={(e) => setPiPassword(e.target.value)}
                      />
                      {piHasSecret && (
                        <Button
                          variant="outline-secondary"
                          onClick={() => {
                            setPiChangeSecret((prev) => !prev);
                            setPiPassword("");
                          }}
                        >
                          {piChangeSecret ? "Manter atual" : "Alterar"}
                        </Button>
                      )}
                    </InputGroup>
                    {piHasSecret && (
                      <Form.Text className="text-muted">Senha armazenada criptografada em repouso.</Form.Text>
                    )}
                  </Col>
                </>
              )}
            </Row>

            <div className="d-flex justify-content-between align-items-center flex-wrap gap-2 mt-3 pt-2 border-top">
              <div className="small text-muted">
                Último teste: {formatDateTime(piConn?.last_tested_at)}
                {piConn?.last_test_message ? ` — ${piConn.last_test_message}` : ""}
              </div>
              <div className="d-flex gap-2">
                <Button variant="outline-primary" disabled={piTesting || piSaving} onClick={() => void handleTestPi()}>
                  {piTesting ? <Spinner animation="border" size="sm" className="me-1" /> : null}
                  Testar conexão
                </Button>
                <Button type="submit" className="btn-piad-primary" disabled={piSaving || piTesting}>
                  {piSaving ? "Aplicando..." : "Salvar e aplicar"}
                </Button>
              </div>
            </div>
          </Form>
        </Card.Body>
      </Card>

      {/* Integração SIP Oracle */}
      <Card className="piad-card">
        <Card.Header className="d-flex justify-content-between align-items-center flex-wrap gap-2">
          <div>
            <span>Integração SIP Oracle</span>
            <div className="small text-muted fw-normal">
              Conexão read-only utilizada pelo worker de ingestão SIP e pelo módulo de Tabelas de Banco.
            </div>
          </div>
          <div>{statusBadge(sipConn?.last_test_status)}</div>
        </Card.Header>
        <Card.Body>
          <Form onSubmit={handleSaveSip}>
            <Row className="g-3">
              <Col md={4}>
                <Form.Label>Host / IP Oracle</Form.Label>
                <Form.Control value={sipHost} onChange={(e) => setSipHost(e.target.value)} placeholder="10.247.0.236" />
              </Col>
              <Col md={2}>
                <Form.Label>Porta</Form.Label>
                <Form.Control
                  type="number"
                  min={1}
                  max={65535}
                  value={sipPort}
                  onChange={(e) => setSipPort(Number(e.target.value))}
                />
              </Col>
              <Col md={3}>
                <Form.Label>Service Name</Form.Label>
                <Form.Control
                  value={sipServiceName}
                  onChange={(e) => setSipServiceName(e.target.value)}
                  placeholder="po40"
                />
              </Col>
              <Col md={3}>
                <Form.Label>Timezone Oracle</Form.Label>
                <Form.Control
                  value={sipTimezone}
                  onChange={(e) => setSipTimezone(e.target.value)}
                  placeholder="America/Sao_Paulo"
                />
              </Col>

              <Col md={4}>
                <Form.Label>Usuário Oracle (read-only)</Form.Label>
                <Form.Control value={sipUsername} onChange={(e) => setSipUsername(e.target.value)} />
              </Col>
              <Col md={4}>
                <Form.Label>Senha Oracle</Form.Label>
                <InputGroup>
                  <Form.Control
                    type="password"
                    value={sipChangeSecret ? sipPassword : ""}
                    placeholder={sipHasSecret && !sipChangeSecret ? "••••••••••••••••" : "Digite a senha"}
                    disabled={!sipChangeSecret}
                    onChange={(e) => setSipPassword(e.target.value)}
                  />
                  {sipHasSecret && (
                    <Button
                      variant="outline-secondary"
                      onClick={() => {
                        setSipChangeSecret((prev) => !prev);
                        setSipPassword("");
                      }}
                    >
                      {sipChangeSecret ? "Manter atual" : "Alterar"}
                    </Button>
                  )}
                </InputGroup>
                {sipHasSecret && <Form.Text className="text-muted">Senha criptografada no banco.</Form.Text>}
              </Col>
              <Col md={2}>
                <Form.Label>Timeout (s)</Form.Label>
                <Form.Control
                  type="number"
                  min={1}
                  max={120}
                  value={sipTimeout}
                  onChange={(e) => setSipTimeout(Number(e.target.value))}
                />
              </Col>
              <Col md={2} className="d-flex align-items-end">
                <Form.Check
                  type="checkbox"
                  id="sip-thick-mode"
                  label="Modo Thick"
                  checked={sipThickMode}
                  onChange={(e) => setSipThickMode(e.target.checked)}
                />
              </Col>
            </Row>

            <div className="d-flex justify-content-between align-items-center flex-wrap gap-2 mt-3 pt-2 border-top">
              <div className="small text-muted">
                Último teste: {formatDateTime(sipConn?.last_tested_at)}
                {sipConn?.last_test_message ? ` — ${sipConn.last_test_message}` : ""}
              </div>
              <div className="d-flex gap-2">
                <Button variant="outline-primary" disabled={sipTesting || sipSaving} onClick={() => void handleTestSip()}>
                  {sipTesting ? <Spinner animation="border" size="sm" className="me-1" /> : null}
                  Testar conexão
                </Button>
                <Button type="submit" className="btn-piad-primary" disabled={sipSaving || sipTesting}>
                  {sipSaving ? "Aplicando..." : "Salvar e aplicar"}
                </Button>
              </div>
            </div>
          </Form>
        </Card.Body>
      </Card>

      {/* Saúde dos Serviços + Política de Consultas */}
      <Row className="g-3">
        <Col lg={6}>
          <Card className="piad-card h-100">
            <Card.Header className="d-flex justify-content-between align-items-center">
              <span>Saúde dos serviços</span>
              <Link to="/admin/saude-banco" className="btn btn-sm btn-outline-secondary">
                Detalhes do banco
              </Link>
            </Card.Header>
            <Card.Body>
              <Table size="sm" borderless className="mb-3">
                <tbody>
                  <tr>
                    <td className="text-muted">TimescaleDB / PostgreSQL</td>
                    <td className="fw-semibold text-end">
                      {overview?.services.database?.status === "available" ? (
                        <Badge bg="success">Disponível</Badge>
                      ) : (
                        <Badge bg="danger">Indisponível</Badge>
                      )}
                    </td>
                  </tr>
                  <tr>
                    <td className="text-muted">Pool SQLAlchemy em uso</td>
                    <td className="text-end">
                      {overview?.services.database?.pool?.checked_out ?? 0} / {overview?.services.database?.pool?.size ?? 0}
                    </td>
                  </tr>
                  <tr>
                    <td className="text-muted">Conexões disponíveis (pool)</td>
                    <td className="text-end">{overview?.services.database?.pool?.checked_in ?? 0}</td>
                  </tr>
                  <tr>
                    <td className="text-muted">Overflow ativo</td>
                    <td className="text-end">{overview?.services.database?.pool?.overflow ?? 0}</td>
                  </tr>
                  <tr>
                    <td className="text-muted">PI Web API</td>
                    <td className="text-end">
                      {overview?.services.pi_web_api?.configured ? (
                        <Badge bg="primary">Configurado</Badge>
                      ) : (
                        <Badge bg="secondary">Não configurado</Badge>
                      )}
                    </td>
                  </tr>
                  <tr>
                    <td className="text-muted">SIP Oracle</td>
                    <td className="text-end">
                      {overview?.services.sip_oracle?.configured ? (
                        <Badge bg="primary">Configurado</Badge>
                      ) : (
                        <Badge bg="secondary">Não configurado</Badge>
                      )}
                    </td>
                  </tr>
                  <tr>
                    <td className="text-muted">Workers (Ingestão / Backfill)</td>
                    <td className="text-end">
                      <Badge bg={overview?.services.workers?.ingestion === "active" ? "success" : "secondary"} className="me-1">
                        Ingestão: {overview?.services.workers?.ingestion ?? "-"}
                      </Badge>
                      <Badge bg={overview?.services.workers?.backfill === "active" ? "success" : "secondary"}>
                        Backfill: {overview?.services.workers?.backfill ?? "-"}
                      </Badge>
                    </td>
                  </tr>
                </tbody>
              </Table>
              <div className="d-flex gap-2 flex-wrap">
                <Button size="sm" variant="outline-primary" disabled={piTesting} onClick={() => void handleTestPi()}>
                  Testar PI Web API
                </Button>
                <Button size="sm" variant="outline-primary" disabled={sipTesting} onClick={() => void handleTestSip()}>
                  Testar SIP Oracle
                </Button>
              </div>
            </Card.Body>
          </Card>
        </Col>

        <Col lg={6}>
          <Card className="piad-card h-100">
            <Card.Header>Política de consultas</Card.Header>
            <Card.Body>
              <Form onSubmit={handleSavePolicy}>
                <Row className="g-2">
                  <Col sm={6}>
                    <Form.Label>Intervalo máximo PI (dias)</Form.Label>
                    <Form.Control
                      type="number"
                      min={1}
                      max={3660}
                      value={policy.pi_query_max_period_days}
                      onChange={(e) => setPolicy({ ...policy, pi_query_max_period_days: Number(e.target.value) })}
                    />
                  </Col>
                  <Col sm={6}>
                    <Form.Label>Pontos máx. por tag (visual)</Form.Label>
                    <Form.Control
                      type="number"
                      min={100}
                      max={5000}
                      value={policy.pi_query_visual_max_points_per_tag}
                      onChange={(e) =>
                        setPolicy({ ...policy, pi_query_visual_max_points_per_tag: Number(e.target.value) })
                      }
                    />
                  </Col>
                  <Col sm={4}>
                    <Form.Label>TTL do cache (s)</Form.Label>
                    <Form.Control
                      type="number"
                      min={1}
                      max={300}
                      value={policy.timescaledb_query_cache_ttl_seconds}
                      onChange={(e) =>
                        setPolicy({ ...policy, timescaledb_query_cache_ttl_seconds: Number(e.target.value) })
                      }
                    />
                  </Col>
                  <Col sm={4}>
                    <Form.Label>Timeout SIP (s)</Form.Label>
                    <Form.Control
                      type="number"
                      min={1}
                      max={120}
                      value={policy.sip_oracle_timeout_seconds}
                      onChange={(e) => setPolicy({ ...policy, sip_oracle_timeout_seconds: Number(e.target.value) })}
                    />
                  </Col>
                  <Col sm={4}>
                    <Form.Label>Máx. linhas SIP</Form.Label>
                    <Form.Control
                      type="number"
                      min={1}
                      max={20000}
                      value={policy.sip_oracle_max_rows}
                      onChange={(e) => setPolicy({ ...policy, sip_oracle_max_rows: Number(e.target.value) })}
                    />
                  </Col>
                </Row>
                <div className="d-flex justify-content-between align-items-center mt-3 pt-2 border-top">
                  <span className="small text-muted">
                    {policy.updated_at ? `Atualizado em ${formatDateTime(policy.updated_at)}` : "Valores padrão ativos"}
                  </span>
                  <Button type="submit" size="sm" className="btn-piad-primary" disabled={policySaving}>
                    {policySaving ? "Salvando..." : "Salvar política"}
                  </Button>
                </div>
              </Form>
            </Card.Body>
          </Card>
        </Col>
      </Row>

      {/* Outras Conexões / Bancos Externos (extensível para o futuro) */}
      <Card className="piad-card">
        <Card.Header className="d-flex justify-content-between align-items-center flex-wrap gap-2">
          <div>
            <span>Outras conexões e bancos externos</span>
            <div className="small text-muted fw-normal">
              Catálogo extensível preparado para cadastrar futuros bancos (PostgreSQL, Oracle, SQL Server, MySQL ou APIs REST).
            </div>
          </div>
          <Button size="sm" className="btn-piad-primary" onClick={() => openExtraModal(null)}>
            <i className="bi bi-plus-lg me-1" /> Nova conexão
          </Button>
        </Card.Header>
        <Card.Body>
          {extraConnections.length === 0 ? (
            <div className="text-muted small py-2">
              Nenhuma conexão adicional cadastrada no momento — apenas as integrações principais (PI Web API e SIP Oracle) estão configuradas.
            </div>
          ) : (
            <Table responsive hover className="mb-0">
              <thead>
                <tr>
                  <th>Nome / Identificador</th>
                  <th>Tipo</th>
                  <th>Destino</th>
                  <th>Estado</th>
                  <th>Último teste</th>
                  <th className="text-end">Ações</th>
                </tr>
              </thead>
              <tbody>
                {extraConnections.map((conn) => {
                  const cfg = conn.config ?? {};
                  const target =
                    conn.connection_type === "rest_api" || conn.connection_type === "pi_web_api"
                      ? String(cfg.base_url ?? "-")
                      : `${String(cfg.host ?? "-")}:${String(cfg.port ?? "-")} / ${String(cfg.database ?? cfg.service_name ?? "-")}`;
                  return (
                    <tr key={conn.id}>
                      <td>
                        <div className="fw-semibold">{conn.name}</div>
                        <small className="text-muted">{conn.slug}</small>
                      </td>
                      <td>{CONNECTION_TYPE_LABELS[conn.connection_type] ?? conn.connection_type}</td>
                      <td className="small">{target}</td>
                      <td>
                        <Badge bg={conn.is_active ? "success" : "secondary"}>
                          {conn.is_active ? "Ativa" : "Inativa"}
                        </Badge>
                      </td>
                      <td>
                        {statusBadge(conn.last_test_status)}
                        {conn.last_tested_at && (
                          <div className="small text-muted">{formatDateTime(conn.last_tested_at)}</div>
                        )}
                      </td>
                      <td className="text-end">
                        <div className="d-inline-flex gap-1">
                          <Button
                            size="sm"
                            variant="outline-primary"
                            disabled={testingId === conn.id}
                            onClick={() => void handleTestExtra(conn)}
                          >
                            {testingId === conn.id ? "..." : "Testar"}
                          </Button>
                          <Button size="sm" variant="outline-secondary" onClick={() => openExtraModal(conn)}>
                            Editar
                          </Button>
                          <Button size="sm" variant="outline-danger" onClick={() => void handleDeleteExtra(conn)}>
                            Excluir
                          </Button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </Table>
          )}
        </Card.Body>
      </Card>

      <Modal show={showConnModal} onHide={() => !extraSaving && setShowConnModal(false)} size="lg">
        <Form onSubmit={handleSaveExtra}>
          <Modal.Header closeButton={!extraSaving}>
            <Modal.Title>{editingConn ? "Editar conexão externa" : "Cadastrar nova conexão externa"}</Modal.Title>
          </Modal.Header>
          <Modal.Body>
            <Row className="g-3">
              <Col md={6}>
                <Form.Label>Nome de exibição</Form.Label>
                <Form.Control value={extraName} onChange={(e) => setExtraName(e.target.value)} required />
              </Col>
              <Col md={3}>
                <Form.Label>Identificador (slug)</Form.Label>
                <Form.Control
                  value={extraSlug}
                  onChange={(e) => setExtraSlug(e.target.value)}
                  disabled={Boolean(editingConn)}
                  placeholder="ex.: erp_postgres"
                  required
                />
              </Col>
              <Col md={3}>
                <Form.Label>Tipo</Form.Label>
                <Form.Select
                  value={extraType}
                  disabled={Boolean(editingConn)}
                  onChange={(e) => {
                    const next = e.target.value as ExternalConnectionType;
                    setExtraType(next);
                    setExtraPort(defaultPortForType(next));
                  }}
                >
                  <option value="postgres">PostgreSQL</option>
                  <option value="oracle">Oracle</option>
                  <option value="sqlserver">SQL Server</option>
                  <option value="mysql">MySQL</option>
                  <option value="pi_web_api">PI Web API</option>
                  <option value="rest_api">API REST</option>
                </Form.Select>
              </Col>

              {extraType === "rest_api" || extraType === "pi_web_api" ? (
                <Col md={8}>
                  <Form.Label>URL Base</Form.Label>
                  <Form.Control
                    value={extraUrl}
                    onChange={(e) => setExtraUrl(e.target.value)}
                    placeholder="https://api.empresa.local"
                    required
                  />
                </Col>
              ) : (
                <>
                  <Col md={5}>
                    <Form.Label>Host / IP</Form.Label>
                    <Form.Control value={extraHost} onChange={(e) => setExtraHost(e.target.value)} required />
                  </Col>
                  <Col md={2}>
                    <Form.Label>Porta</Form.Label>
                    <Form.Control
                      type="number"
                      min={1}
                      max={65535}
                      value={extraPort}
                      onChange={(e) => setExtraPort(Number(e.target.value))}
                      required
                    />
                  </Col>
                  <Col md={5}>
                    <Form.Label>{extraType === "oracle" ? "Service Name" : "Banco / Schema"}</Form.Label>
                    <Form.Control value={extraDatabase} onChange={(e) => setExtraDatabase(e.target.value)} required />
                  </Col>
                </>
              )}

              <Col md={4}>
                <Form.Label>Usuário / Client ID</Form.Label>
                <Form.Control value={extraUser} onChange={(e) => setExtraUser(e.target.value)} />
              </Col>
              <Col md={5}>
                <Form.Label>Senha / Token</Form.Label>
                <InputGroup>
                  <Form.Control
                    type="password"
                    value={extraChangeSecret ? extraSecret : ""}
                    placeholder={editingConn?.has_secret && !extraChangeSecret ? "••••••••••••••••" : "Opcional"}
                    disabled={!extraChangeSecret}
                    onChange={(e) => setExtraSecret(e.target.value)}
                  />
                  {editingConn?.has_secret && (
                    <Button
                      variant="outline-secondary"
                      onClick={() => {
                        setExtraChangeSecret((v) => !v);
                        setExtraSecret("");
                      }}
                    >
                      {extraChangeSecret ? "Manter" : "Alterar"}
                    </Button>
                  )}
                </InputGroup>
              </Col>
              <Col md={3} className="d-flex align-items-end">
                <Form.Check
                  type="checkbox"
                  id="extra-conn-active"
                  label="Conexão ativa"
                  checked={extraActive}
                  onChange={(e) => setExtraActive(e.target.checked)}
                />
              </Col>
              <Col md={12}>
                <Form.Label>Descrição / Observações</Form.Label>
                <Form.Control value={extraDesc} onChange={(e) => setExtraDesc(e.target.value)} />
              </Col>
            </Row>
          </Modal.Body>
          <Modal.Footer>
            <Button variant="secondary" disabled={extraSaving} onClick={() => setShowConnModal(false)}>
              Cancelar
            </Button>
            <Button type="submit" className="btn-piad-primary" disabled={extraSaving}>
              {extraSaving ? "Salvando..." : "Salvar"}
            </Button>
          </Modal.Footer>
        </Form>
      </Modal>
    </div>
  );
}
