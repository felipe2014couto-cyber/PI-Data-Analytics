-- Execute no psql com a mesma search_path da aplicação.
-- Catálogos e lista de tags:
--   psql -X -f docs/diagnostico_timescale_filtros.sql
-- Comparação de planos, usando um dos IDs retornados para RB3/FORNO:
--   psql -X -v target_tag_id=123 -f docs/diagnostico_timescale_filtros.sql
-- Para começar com 7 dias, acrescente -v end_ts='2026-05-08 00:00:00-03'.
\set ON_ERROR_STOP on
\if :{?start_ts}
\else
  \set start_ts '2026-05-01 00:00:00-03'
\endif
\if :{?end_ts}
\else
  \set end_ts '2026-12-04 09:49:02-03'
\endif
\if :{?steel}
\else
  \set steel 'P304A'
\endif

-- Chunks sobrepostos ao período da consulta. A largura observada pode divergir
-- do intervalo configurado, por exemplo se a política mudou depois da criação.
SELECT chunk_schema, chunk_name, range_start, range_end,
       range_end - range_start AS intervalo_observado, is_compressed
FROM timescaledb_information.chunks
WHERE format('%I.%I', hypertable_schema, hypertable_name)::regclass
      = 'pi_samples_timescale'::regclass
  AND range_start < :'end_ts'::timestamptz
  AND range_end > :'start_ts'::timestamptz
ORDER BY range_start;

SELECT column_name, dimension_type, time_interval AS chunk_time_interval
FROM timescaledb_information.dimensions
WHERE format('%I.%I', hypertable_schema, hypertable_name)::regclass
      = 'pi_samples_timescale'::regclass
ORDER BY dimension_number;

-- Ajustes vigentes de segmentação e ordenação do columnstore.
SELECT segmentby, orderby
FROM timescaledb_information.hypertable_columnstore_settings
WHERE hypertable = 'pi_samples_timescale'::regclass;

-- Índices do pai e de seus chunks no catálogo PostgreSQL.
SELECT i.indrelid::regclass AS tabela, i.indexrelid::regclass AS indice,
       i.indisvalid AS valido_para_consulta, i.indisready AS aceita_escritas,
       pg_get_indexdef(i.indexrelid) AS definicao
FROM pg_index i
WHERE i.indrelid = 'pi_samples_timescale'::regclass
   OR i.indrelid IN (
       SELECT inhrelid FROM pg_inherits WHERE inhparent = 'pi_samples_timescale'::regclass
   )
ORDER BY (i.indrelid = 'pi_samples_timescale'::regclass) DESC, tabela, indice;

SELECT t.id AS target_tag_id, t.pi_tag_name, s.steel_type_tag_id
FROM pi_tags t
JOIN sections s ON s.id = t.section_id
JOIN equipments e ON e.id = s.equipment_id
WHERE e.code = 'RB3' AND s.code = 'FORNO' AND t.active
ORDER BY t.pi_tag_name;

\if :{?target_tag_id}
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout = '60s';

SELECT s.steel_type_tag_id
FROM pi_tags t
JOIN sections s ON s.id = t.section_id
JOIN equipments e ON e.id = s.equipment_id
WHERE e.code = 'RB3' AND s.code = 'FORNO'
  AND t.id = :'target_tag_id'::integer AND t.active
  AND s.steel_type_tag_id IS NOT NULL AND s.steel_type_tag_id <> t.id
\gset

-- Referência com carry-over e modo RECORDED, como na regra de aço entre tags.
-- O multirange é calculado uma vez antes dos três planos.
WITH events AS (
    (
        SELECT ts, coalesce(lower(value_text) = lower(:'steel'), false) AS matches
        FROM pi_samples_timescale
        WHERE tag_id = :'steel_type_tag_id'::integer AND source_mode = 'RECORDED'
          AND ts < :'start_ts'::timestamptz
        ORDER BY ts DESC
        LIMIT 1
    )
    UNION ALL
    SELECT ts, coalesce(lower(value_text) = lower(:'steel'), false) AS matches
    FROM pi_samples_timescale
    WHERE tag_id = :'steel_type_tag_id'::integer AND source_mode = 'RECORDED'
      AND ts >= :'start_ts'::timestamptz AND ts < :'end_ts'::timestamptz
), transitions AS (
    SELECT ts, matches, lag(matches) OVER (ORDER BY ts) AS previous_matches
    FROM events
), edges AS (
    SELECT ts, matches, lead(ts, 1, :'end_ts'::timestamptz) OVER (ORDER BY ts) AS next_ts
    FROM transitions
    WHERE matches IS DISTINCT FROM previous_matches
)
SELECT coalesce(
    range_agg(tstzrange(greatest(ts, :'start_ts'::timestamptz), next_ts, '[)'))
        FILTER (WHERE matches AND next_ts > greatest(ts, :'start_ts'::timestamptz)),
    '{}'::tstzmultirange
)::text AS valid_ranges
FROM edges
\gset

-- Mesmo conjunto de amostras numéricas aceitas, com qualidade padrão.
-- Mede apenas a leitura/seleção, sem calcular os buckets ou as lacunas.
-- A) Predicado de multirange usado no caminho atual.
EXPLAIN (ANALYZE, BUFFERS)
SELECT count(*), min(s.value_double), max(s.value_double)
FROM pi_samples_timescale s
WHERE s.tag_id = :'target_tag_id'::integer AND s.source_mode = 'RECORDED'
  AND s.ts >= :'start_ts'::timestamptz AND s.ts < :'end_ts'::timestamptz
  AND s.value_type IN ('double', 'float', 'int') AND s.value_double IS NOT NULL
  AND s.good IS TRUE AND s.questionable IS FALSE AND s.substituted IS FALSE
  AND s.ts <@ :'valid_ranges'::tstzmultirange;

-- B) JOIN com limites explícitos.
EXPLAIN (ANALYZE, BUFFERS)
SELECT count(*), min(s.value_double), max(s.value_double)
FROM unnest(:'valid_ranges'::tstzmultirange) AS iv(bounds)
JOIN pi_samples_timescale s
  ON s.ts >= lower(iv.bounds) AND s.ts < upper(iv.bounds)
WHERE s.tag_id = :'target_tag_id'::integer AND s.source_mode = 'RECORDED'
  AND s.ts >= :'start_ts'::timestamptz AND s.ts < :'end_ts'::timestamptz
  AND s.value_type IN ('double', 'float', 'int') AND s.value_double IS NOT NULL
  AND s.good IS TRUE AND s.questionable IS FALSE AND s.substituted IS FALSE;

-- C) JOIN LATERAL. PostgreSQL pode produzir o mesmo plano do JOIN B.
EXPLAIN (ANALYZE, BUFFERS)
SELECT count(*), min(s.value_double), max(s.value_double)
FROM unnest(:'valid_ranges'::tstzmultirange) AS iv(bounds)
JOIN LATERAL (
    SELECT value_double
    FROM pi_samples_timescale
    WHERE tag_id = :'target_tag_id'::integer AND source_mode = 'RECORDED'
      AND ts >= :'start_ts'::timestamptz AND ts < :'end_ts'::timestamptz
      AND ts >= lower(iv.bounds) AND ts < upper(iv.bounds)
      AND value_type IN ('double', 'float', 'int') AND value_double IS NOT NULL
      AND good IS TRUE AND questionable IS FALSE AND substituted IS FALSE
) s ON true;
ROLLBACK;
\endif
