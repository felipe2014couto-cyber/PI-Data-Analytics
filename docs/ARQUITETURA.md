# Arquitetura do Sistema — PI Analytics Data

Documentação técnica oficial da arquitetura atual do **PI Analytics Data** (frontend React/Vite, backend FastAPI, workers assíncronos, banco TimescaleDB/PostgreSQL e integrações somente leitura com PI Web API e SIP Oracle).

> **Versão visual e interativa:**
> - **Explorador HTML Interativo (abrir no navegador):** [arquitetura-interativa.html](arquitetura-interativa.html)
> - **Diagrama Simplificado:** [arquitetura-simplificada.png](arquitetura-simplificada.png) · [SVG](arquitetura-simplificada.svg)
> - **Diagrama Técnico Completo:** [arquitetura-completa.png](arquitetura-completa.png) · [SVG](arquitetura-completa.svg)

---

## 1. Visão Simplificada (Executiva)

![Arquitetura Simplificada — PI Analytics Data](arquitetura-simplificada.png)

---

## 2. Visão Geral Técnica (Completa)

![Arquitetura Completa — PI Analytics Data](arquitetura-completa.png)

```mermaid
flowchart TB
  subgraph Users["Usuários (Navegador)"]
    UI["Frontend React + Vite + ECharts<br/>(porta 9001)"]
  end

  subgraph FrontendMods["Módulos do Frontend (frontend/src/pages)"]
    CAD["Cadastros<br/>Equipamentos · Seções · Tipos · Tags Temporais · Tabelas de Banco"]
    ANA["Análises<br/>Visualização de Dados · Tabelas · Análise CEP · Kanban"]
    DASH["Dashboards (Rb3Dashboard)<br/>Grade livre · CEP · Tags PI · Tabelas SIP · Auto-refresh por painel"]
    ADM["Sistema / Admin<br/>Dashboards · Usuários · Recargas Históricas · Saúde do Banco"]
  end

  subgraph Backend["Backend FastAPI (backend/app/main.py — porta 9000)"]
    API["API REST (/api/*)<br/>Auth JWT Cookie · CSRF · RBAC + Escopo por Equipamento"]
    CACHE["Caches em Memória<br/>WebIdCache · VisualCache · Tabelas SIP (TTL 45s)"]
    SUP["WorkerSupervisor (Advisory Locks PG)"]
    W_ING["ingestion_worker<br/>Borda ao vivo PI (RECORDED)"]
    W_BF["backfill + backfill_immediate<br/>Recargas históricas e lacunas"]
    W_CAGG["cagg_refresh<br/>Refresh incremental de agregados"]
    W_SIP["sip_reload_worker<br/>Recarga fontes temporais SIP"]
    W_AUX["deletion · norm_limit_reload · columnstore_maintenance"]
    W_CEP["cep_panel_scheduler + cleanup<br/>Snapshots CEP 15m/1h/23h15"]
  end

  subgraph DB["TimescaleDB / PostgreSQL 18 (Docker — porta 6543)"]
    HYP[("Hypertables<br/>pi_samples_timescale (Hypercore >7d)<br/>sip_samples_timescale")]
    CAGG[("Continuous Aggregates (Plot)<br/>10s · 1m · 5m · hourly · daily")]
    META[("Catálogo, Controle e Snapshots<br/>equipments · pi_tags · sip_sources · sip_database_tags<br/>coverage · jobs · users · cep_panel_snapshots")]
  end

  subgraph Ext["Fontes Externas (Somente Leitura)"]
    PI["PI Web API<br/>(acessado exclusivamente pelos workers)"]
    SIP["Banco SIP Oracle<br/>(sqlglot + SET TRANSACTION READ ONLY)"]
  end

  UI --> FrontendMods
  FrontendMods -->|"HTTPS / JSON + GZip"| API
  API <--> CACHE
  API --> META
  API --> CAGG
  API --> HYP
  API -->|"Validação SQL / Tabelas (30s, máx 5.000 linhas)"| SIP

  SUP --> W_ING & W_BF & W_CAGG & W_SIP & W_AUX
  W_ING & W_BF & W_AUX -->|"Semáforo + Advisory Lock PG"| PI
  W_SIP -->|"Leitura histórica"| SIP
  W_ING & W_BF --> HYP
  W_ING & W_BF --> META
  W_CAGG --> CAGG
  W_SIP --> HYP
  W_CEP --> HYP & META
```

---

## 2. Camada Frontend (`frontend/src/`)

- **Stack:** React 18, TypeScript, Vite, React Router, Bootstrap 5 / React-Bootstrap, Apache ECharts (`EChartsWrapper.tsx` / `LazyDashboardChart.tsx`).
- **Layout e Controle de Acesso (`layouts/MainLayout.tsx`, `auth/permissions.ts`, `auth/ProtectedRoute.tsx`):**
  - Perfis de usuário: `superadmin`, `admin`, `operator` (legado `user` mapeado para operador).
  - `superadmin` e `admin` gerenciam cadastros, usuários e recargas; operadores acessam análises e dashboards restritos aos equipamentos liberados para sua conta.

### Módulos e Rotas (`frontend/src/App.tsx`)

| Área | Rota | Página | Descrição |
|---|---|---|---|
| **Cadastros** | `/cadastros/equipamentos` | `EquipmentsPage` | Cadastro de equipamentos e limites/condição CEP |
| **Cadastros** | `/cadastros/secoes` | `SectionsPage` | Seções por equipamento, filtros e condição operacional CEP |
| **Cadastros** | `/cadastros/tipos-variavel` | `VariableTypesPage` | Unidades e tipos de variável |
| **Cadastros** | `/cadastros/tags-pi` | `PiTagsPage` | Tags temporais PI e fontes temporais SIP + validação WebId |
| **Cadastros** | `/cadastros/tags-banco` | `DatabaseTagsPage` | **Tabelas de Banco** (SQL `SELECT` no SIP com botão *Validar SQL* e prévia) |
| **Análises** | `/analises/visualizacao` | `DataVisualizationPage` | Séries temporais (Base Cíclica / Base Unidade), zoom dinâmico, regras, comparação, CSV |
| **Análises** | `/analises/tabelas` | `DatabaseTablesAnalysisPage` | Consulta sob demanda via pop-up (**+ Nova tabela**), seleção de colunas, limite `1..5.000`, CSV |
| **Análises** | `/analises/cep` | `CepAnalysisPage` | Análise CEP assíncrona com acompanhamento de progresso e detalhamento por variável |
| **Análises** | `/analises/kanban` | `KanbanPage` | Quadro de acompanhamento operacional |
| **Dashboards** | `/dashboards/:dashboardId` | `DashboardEntryPage` / `Rb3Dashboard` | Grade livre arrastável/redimensionável (`localStorage`), cartões CEP, tags PI, tabelas SIP e **Auto-refresh** |
| **Sistema** | `/admin/dashboards` | `DashboardMenuPage` | Organização de pastas e painéis do menu lateral |
| **Sistema** | `/admin/usuarios` | `AdminUsersPage` | Usuários, senhas, ativação e escopo de equipamentos |
| **Sistema** | `/admin/recargas-historicas` | `HistoricalReloadPage` + `SipReloadPanel` | Recargas históricas PI (incluindo lacunas) e recargas temporais SIP |
| **Sistema** | `/admin/saude-banco` | `DatabaseHealthPage` | Monitoramento de tamanho, compressão, locks, CAGG e lag de ingestão (`superadmin`) |

---

## 3. Camada Backend (`backend/app/`)

- **Entrada e Middleware (`app/main.py`, `app/api/router.py`):** FastAPI com CORS, `GZipMiddleware` (respostas ≥ 1 KB), handlers padronizados (`api/errors.py`) e ciclo `lifespan` que inicializa o provedor PI, o `WorkerSupervisor`, a limpeza de queries CEP e o `cep_panel_scheduler`.
- **Segurança & Escopo por Equipamento:**
  - Sessão via cookie `HttpOnly` JWT (`api/auth.py`, `core/security.py`).
  - Proteção CSRF (`validate_csrf`) nas rotas protegidas.
  - Controle centralizado (`api/access.py` → `enforce_access`) combinado ao filtro automático de ORM (`services/access_policy.py` → `filter_equipment_scope` via `do_orm_execute`): operadores só listam e consultam equipamentos, seções, tags, análises e tabelas liberadas para seu usuário.
- **Caches em Memória (`services/cache.py`, `services/sip_oracle_service.py`):**
  - `WebIdCache`: resolução de caminhos de tags PI → WebId (TTL 24h, *single-flight*).
  - `VisualCache`: resultados processados de visualização (TTL curto para dados recentes, maior para históricos).
  - Cache de **Tabelas de Banco SIP**: `LruCache` thread-safe com TTL de **45s**, invalidado imediatamente ao editar/excluir a tabela e contornado via `?refresh=true`.

---

## 4. Integração com Fontes Externas (Somente Leitura)

### 4.1 PI Web API (`integrations/pi/`, `services/streamset_client.py`)
- Acessado **apenas em segundo plano** pelos workers; consultas de gráficos e CEP nos endpoints de usuário lêem **exclusivamente do TimescaleDB** (`DatabaseTimeSeriesService` e `TimescaleCepProvider`). Se houver lacuna não ingerida, o endpoint sinaliza `HistoricalDataNotLoadedError` para recarga administrativa em vez de travar a API consultando o PI sincronamente.
- Protegido por semáforo global de concorrência (`pi_query_concurrency`), lock PostgreSQL entre processos (`pi_query_global_lock_key`), retry com backoff exponencial respeitando `Retry-After`, loteamento via `/streamsets/{mode}` e subdivisão recursiva de janelas quando `RecordedValues` atinge o limite de pontos por página.

### 4.2 SIP Oracle (`services/sip_oracle_service.py`, `api/sip.py`)
1. **Fontes Temporais SIP (`SipSource`):** consultas com coluna de timestamp e valor, recarregadas em chunks sob demanda para `sip_samples_timescale` pelo `sip_reload_worker`.
2. **Tabelas de Banco SIP (`SipDatabaseTag`):** comunicação **direta em tempo real (somente leitura)** usada em **Análises → Tabelas** e nos cartões **Tabela de banco** dos dashboards:
   - **Validação estática (`sqlglot` com dialeto Oracle):** aceita apenas um comando `SELECT` ou `WITH ... SELECT`/`UNION`; bloqueia DML, DDL, `LOCK`, `INTO`, chamadas/packages não listadas em `_SAFE_ORACLE_FUNCTIONS`, múltiplos comandos, DB links (`@`), `NEXTVAL`/`CURRVAL`, schema `SYS` e binds fora de `:sip_start`/`:sip_end`.
   - **Execução protegida no Oracle:** abre conexão com `autocommit=False`, executa `SET TRANSACTION READ ONLY`, aplica `call_timeout` máximo de **30s**, limita resultados com `ROWNUM <= limit + 1` (teto rígido de **5.000 linhas**, padrão `500`) e sempre executa `connection.rollback()` + `connection.close()` no `finally`.

```mermaid
sequenceDiagram
  participant FE as Frontend
  participant API as FastAPI SIP API
  participant SEC as access.py + sqlglot
  participant CACHE as Cache Memória 45s
  participant ORA as SIP Oracle READ ONLY

  FE->>API: GET /database-tags/{id}/rows?limit=500
  API->>SEC: Valida JWT, equipamento permitido e AST SELECT
  alt Cache hit e refresh=false
    API->>CACHE: Lê resultado em memória
    CACHE-->>FE: JSON (cached=true)
  else Cache miss ou refresh=true
    API->>ORA: SET TRANSACTION READ ONLY (timeout 30s)
    API->>ORA: SELECT * FROM (SQL) WHERE ROWNUM <= limit+1
    ORA-->>API: Linhas + colunas
    API->>ORA: rollback() + close()
    API->>CACHE: Salva por 45s
    API-->>FE: JSON (cached=false, truncated, duration_ms)
  end
```

---

## 5. Workers em Segundo Plano e Agendamento

Gerenciados por `WorkerSupervisor` (`backend/app/workers/supervisor.py`) com eleição de líder via **PostgreSQL Advisory Locks** para evitar duplicidade entre processos:

| Worker / Tarefa | Arquivo | Lock PG | Responsabilidade e Cadência |
|---|---|---|---|
| **ingestion** | `workers/ingestion_worker.py` | `2147483601` | Coleta contínua da borda ao vivo do PI (`RECORDED`), UPSERT em `pi_samples_timescale` e avanço de `pi_ingestion_state` |
| **backfill** | `workers/backfill_worker.py` | `2147483602` | Processa jobs de recarga histórica (`pi_backfill_jobs`), lacunas e rodadas pendentes com lease e retries |
| **backfill_immediate** | `workers/backfill_worker.py` | `2147483607` | Fila prioritária de recargas manuais/administrativas |
| **cagg_refresh** | `services/cagg_refresh_service.py` | `2147483608` | Atualiza em lotes os Continuous Aggregates após ingestão/recarga |
| **sip_reload** | `workers/sip_reload_worker.py` | `2147483604` | Processa `sip_reload_jobs` gravando séries temporais SIP em `sip_samples_timescale` |
| **deletion** | `workers/deletion_worker.py` | `2147483606` | Remove assincronamente amostras e dependências de tags excluídas (`pi_tag_deletion_jobs`) |
| **norm_limit_reload** | `workers/norm_limit_reload_worker.py` | `2147483605` | Recarrega históricos de limites inferior/superior de norma |
| **columnstore_maintenance** | `services/columnstore_maintenance_service.py` | `2147483603` | Descompressão/recompressão controlada de chunks antigos (habilitável por configuração) |
| **cep_panel_scheduler** | `services/cep_panel_scheduler.py` | `62151126` | Calcula snapshots CEP dos dashboards: **15 min** (24h e turno ativo), **1 h** (7d) e **23h15** BRT (30d) |
| **_cep_cleanup_loop** | `app/main.py` | — | Limpa periodicamente operações CEP expiradas no store em memória e banco |

---

## 6. Modelo de Dados e TimescaleDB

- **Migrações:** gerenciadas pelo Alembic em `backend/alembic/versions/` (revisão atual: `20261201_sip_db_tables`).
- **Armazenamento Temporal (TimescaleDB):**
  - `pi_samples_timescale`: hypertable particionada em chunks de **1 dia** por `ts`, chave `(tag_id, ts, source_mode)`, colunas tipadas (`value_double`, `value_boolean`, `value_text`) + flags de qualidade (`good`, `questionable`, `substituted`), com **compressão Hypercore** após 7 dias.
  - **Continuous Aggregates (`Plot`):** `pi_recorded_plot_10s`, `pi_recorded_plot_1m`, `pi_recorded_plot_5m`, `pi_recorded_plot_hourly`, `pi_recorded_plot_daily` (escolhidos dinamicamente por janela e densidade alvo em `DatabaseTimeSeriesService`).
  - `sip_samples_timescale`: amostras históricas de fontes temporais SIP.

```mermaid
erDiagram
  EQUIPMENTS ||--o{ SECTIONS : possui
  EQUIPMENTS ||--o{ PI_TAGS : agrupa
  EQUIPMENTS ||--o{ SIP_SOURCES : agrupa
  EQUIPMENTS ||--o{ SIP_DATABASE_TAGS : agrupa
  SECTIONS ||--o{ PI_TAGS : filtra
  VARIABLE_TYPES ||--o{ PI_TAGS : tipa
  PI_TAGS ||--o{ PI_SAMPLES_TIMESCALE : armazena
  PI_TAGS ||--|| PI_INGESTION_STATE : checkpoint
  PI_TAGS ||--o{ PI_INGESTION_COVERAGE : cobertura
  PI_TAGS ||--o{ PI_BACKFILL_JOBS : recarrega
  SIP_SOURCES ||--o{ SIP_SAMPLES_TIMESCALE : armazena
  SIP_SOURCES ||--o{ SIP_RELOAD_JOBS : recarrega
  SIP_SOURCES ||--o{ SIP_COVERAGE : cobertura
  EQUIPMENTS ||--o{ CEP_PANEL_SNAPSHOTS : resumo_15m
```

---

## 7. Atualização dos Dashboards (`Rb3Dashboard.tsx`)

1. **Snapshots CEP / Painel de Processos:** o navegador consulta `cep_panel_snapshots` a cada **60s** para buscar o cálculo mais recente gerado em segundo plano pelo `cep_panel_scheduler`. Recálculo sob demanda ocorre apenas ao clicar explicitamente em **Calcular** (cada clique é consumido uma única vez via ID de execução).
2. **Cartões de Visualização de Dados (Tags PI) e Tabelas de Banco (SIP):** controlados pelo seletor **Auto-refresh** salvo por dashboard no navegador (`localStorage`, opções `Desligado`, `1 min`, `5 min`, `10 min`, `15 min`, `30 min`) e pelo botão **Atualizar**. O timer pausa automaticamente com a aba oculta ou durante a edição da grade.

---

## 8. Infraestrutura e Operação

- **Banco de Dados:** container `pi_analytics-timescaledb-1` definido em `compose.timescale.yml` (porta local `6543`).
- **Serviços de Runtime (`ops/`):** gerenciados via `systemd --user` (`pi-analytics-backend` na porta `9000` e `pi-analytics-frontend` na porta `9001`, com utilitário `ops/service-control.sh`).
- **Configuração:** `backend/app/core/config.py` (`pydantic-settings`), templates em `.env.example`, `.env.timescale.example`, `backend/.env.example` e `frontend/.env.example`.
