"""Regression coverage for shared reference intervals in filtered time series."""
from datetime import UTC, datetime, timedelta
from functools import partial
import os
from unittest.mock import Mock, patch
from uuid import uuid4

import pytest
from sqlalchemy import create_engine, event, text
from sqlalchemy.orm import Session

from app.models.pi_tag import PiTag
from app.schemas.filters import FilterRuleRequest
from app.schemas.pi import TimeSeriesRequest
from app.services.database_time_series_service import (
    DatabaseTimeSeriesService,
    _SharedReferenceIntervals,
)
from app.services.filter_rules_service import build_filter_rule_sql


def test_shared_reference_keys_respect_section_self_rule_and_window():
    rules = [
        FilterRuleRequest(kind="text", tag_id=3, section_tag_map={2: 4}, operator="equal", value="A"),
    ]
    tags = [
        PiTag(id=1, section_id=1), PiTag(id=2, section_id=1),
        PiTag(id=3, section_id=1), PiTag(id=5, section_id=2),
    ]
    db = Mock()
    db.execute.return_value.scalar_one.return_value = "{}"
    shared = _SharedReferenceIntervals.for_tags(db, tags, rules)
    start = datetime(2026, 5, 1, tzinfo=UTC)
    end = start + timedelta(days=7)

    def build(tag, until):
        return build_filter_rule_sql(
            tag.id, tag.section_id, rules, "UTC",
            reference_intervals=lambda *args: shared.resolve(start, until, *args),
        )

    for tag in tags[:2]:
        ctes, ranges, _, params = build(tag, end)
        assert ranges == ["cf_0_mr"]
        assert len(ctes) == 1 and "CAST(:cf_intervals_0 AS tstzmultirange)" in ctes[0]
        assert params["cf_intervals_0"] == "{}"
    assert db.execute.return_value.scalar_one.call_count == 1

    ctes, _, predicates, _ = build(tags[2], end)
    assert not ctes and predicates  # direct evaluation against the displayed series
    ctes, _, _, params = build(tags[3], end)
    assert "cf_0_raw" in ctes[0] and params["cf_tag_0"] == 4
    assert db.execute.return_value.scalar_one.call_count == 1

    build(tags[0], end - timedelta(days=1))
    assert db.execute.return_value.scalar_one.call_count == 2


@pytest.fixture
def postgres_filter_session():
    url = os.getenv("PI_FILTER_TEST_POSTGRES_URL")
    if not url:
        pytest.skip("Set PI_FILTER_TEST_POSTGRES_URL to a disposable PostgreSQL/TimescaleDB database")
    engine = create_engine(url)
    try:
        with engine.connect() as conn, conn.begin() as transaction, Session(bind=conn) as db:
            conn.execute(text("SET LOCAL TIME ZONE 'UTC'"))
            conn.execute(text("""
                CREATE TEMP TABLE pi_samples_timescale (
                    tag_id integer, ts timestamptz, source_mode text DEFAULT 'RECORDED',
                    value_double double precision, value_boolean boolean, value_text text,
                    value_type text, good boolean DEFAULT true, questionable boolean DEFAULT false,
                    substituted boolean DEFAULT false,
                    PRIMARY KEY (tag_id, ts, source_mode)
                )
            """))
            if not conn.scalar(text("SELECT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'timescaledb')")):
                # Test the query on plain PostgreSQL too, using date_bin and
                # ordered aggregates that implement the Timescale functions for this fixture.
                schema = f"filter_test_{uuid4().hex}"
                conn.execute(text(f"CREATE SCHEMA {schema}"))
                conn.execute(text(f"SET LOCAL search_path TO {schema}, public"))
                conn.execute(text("""
                    CREATE FUNCTION time_bucket(interval, timestamptz, origin timestamptz)
                    RETURNS timestamptz LANGUAGE SQL IMMUTABLE AS 'SELECT date_bin($1, $2, $3)'
                """))
                for value_type, order_type, final in (
                    ("double precision", "timestamptz", "as_double"),
                    ("timestamptz", "double precision", "as_timestamp"),
                ):
                    conn.execute(text(f"""
                        CREATE FUNCTION {final}(jsonb) RETURNS {value_type}
                        LANGUAGE SQL AS $$ SELECT CAST($1->>'value' AS {value_type}) $$
                    """))
                    for name, operator in (("first", "<"), ("last", ">")):
                        conn.execute(text(f"""
                            CREATE FUNCTION {name}_step(jsonb, {value_type}, {order_type}) RETURNS jsonb
                            LANGUAGE SQL AS $$
                                SELECT CASE WHEN $1 IS NULL OR $3 {operator} CAST($1->>'sort' AS {order_type})
                                    THEN jsonb_build_object('value', $2, 'sort', $3) ELSE $1 END
                            $$
                        """))
                        conn.execute(text(f"""
                            CREATE AGGREGATE {name}({value_type}, {order_type})
                            (SFUNC = {name}_step, STYPE = jsonb, FINALFUNC = {final})
                        """))
            yield db
            transaction.rollback()
    finally:
        engine.dispose()


def test_shared_and_inline_sql_are_equivalent_after_backfill(postgres_filter_session):
    db = postgres_filter_session
    service = DatabaseTimeSeriesService(db)
    start = datetime(2026, 5, 1, 4, 3, tzinfo=UTC)
    end = start + timedelta(days=8)
    tags = [PiTag(id=1, section_id=1), PiTag(id=2, section_id=1), PiTag(id=3, section_id=1)]
    rules = [
        FilterRuleRequest(kind="numeric", tag_id=3, operator="greaterThanOrEqual", value=10),
        FilterRuleRequest(kind="numeric", tag_id=1, operator="greaterThanOrEqual", value=1),
    ]
    request = TimeSeriesRequest(
        tag_ids=[tag.id for tag in tags], start_time=start, end_time=end,
        mode="recorded", filter_rules=rules, ignore_bad_quality=True,
    )
    db.execute(text("""
        INSERT INTO pi_samples_timescale (tag_id, ts, value_type, value_double, good)
        SELECT tag, d + minutes * interval '1 minute', 'double', value + tag / 10.0, good
        FROM generate_series(:start, :finish, interval '1 day') d
        CROSS JOIN (VALUES (1), (2)) AS tags(tag)
        CROSS JOIN (VALUES (5, 3, true), (15, 6, true), (25, 1, true),
                           (35, 4, false), (45, 2, true), (55, 8, true)) AS sample(minutes, value, good)
    """).bindparams(start=start, finish=end - timedelta(days=1)))
    db.execute(text("""
        INSERT INTO pi_samples_timescale (tag_id, ts, value_type, value_double)
        VALUES (3, :prior, 'double', 12)
    """), {"prior": start - timedelta(hours=1)})
    db.execute(text("""
        INSERT INTO pi_samples_timescale (tag_id, ts, value_type, value_double)
        SELECT 3, d + minutes * interval '1 minute', 'double', value
        FROM generate_series(:start, :finish, interval '1 day') d
        CROSS JOIN (VALUES (20, 5), (40, 14)) AS state(minutes, value)
    """), {"start": start, "finish": end - timedelta(days=1)})

    reference_reads = []

    def count_reference_reads(conn, cursor, statement, parameters, context, executemany):
        if "SELECT CAST(mr AS text)" in statement:
            reference_reads.append(statement)

    event.listen(db.connection(), "before_cursor_execute", count_reference_reads)

    def check():
        intervals = _SharedReferenceIntervals.for_tags(db, tags, rules)
        full_scan = staticmethod(partial(service._filtered_sample_ctes, prune_reference_gaps=False))
        raw_results = []
        for tag in tags:
            args = (tag, [(start, end)], "RECORDED", request, "UTC", "", {})
            plot_args = (tag, start, end, 3600, request, "UTC", "", {})
            with patch.object(DatabaseTimeSeriesService, "_filtered_sample_ctes", full_scan):
                expected = service._get_filtered_raw_points(*args)
                expected_plot = service._get_filtered_plot_from_raw(*plot_args)

            assert expected == service._get_filtered_raw_points(*args, shared_intervals=intervals)
            raw_results.append(expected)
            actual_plot = service._get_filtered_plot_from_raw(*plot_args, shared_intervals=intervals)
            assert len(actual_plot) == len(expected_plot)
            for actual, expected_point in zip(actual_plot, expected_plot, strict=True):
                assert actual.model_dump(exclude={"value", "plot_avg"}) == expected_point.model_dump(
                    exclude={"value", "plot_avg"}
                )
                if expected_point.is_render_sentinel:
                    assert actual.value is None and actual.plot_avg is None
                else:
                    assert actual.value == pytest.approx(expected_point.value, rel=1e-12, abs=1e-12)
                    assert actual.plot_avg == pytest.approx(expected_point.plot_avg, rel=1e-12, abs=1e-12)
        return raw_results

    before = check()
    assert len(reference_reads) == 2  # each rule once, including the cross-tag users of rule 2
    accepted = [point.timestamp for point in before[0] if not point.is_render_sentinel]
    assert accepted[:2] == [start + timedelta(minutes=m) for m in (5, 15)]  # carry-over
    assert any(p.is_render_sentinel and p.timestamp == start + timedelta(minutes=25) for p in before[0])

    # Backfill moves the start of an accepted run into the middle of the first bucket.
    db.execute(text("""
        INSERT INTO pi_samples_timescale (tag_id, ts, value_type, value_double)
        VALUES (3, :correction, 'double', 13)
    """), {"correction": start + timedelta(minutes=24)})
    after = check()
    assert len(reference_reads) == 4  # a separate request recomputes from the corrected history
    assert start + timedelta(minutes=25) in [p.timestamp for p in after[0] if not p.is_render_sentinel]
    assert any(p.is_render_sentinel and p.timestamp == start + timedelta(minutes=20) for p in after[0])
    assert before != after


def test_boundary_probe_uses_the_same_sample_types_as_the_window(postgres_filter_session):
    db = postgres_filter_session
    service = DatabaseTimeSeriesService(db)
    tag = PiTag(id=1, section_id=1)
    start = datetime(2026, 5, 1, 4, 3, tzinfo=UTC)
    end = start + timedelta(hours=1)
    rule = FilterRuleRequest(kind="numeric", tag_id=3, operator="equal", value=10)
    request = TimeSeriesRequest(
        tag_ids=[tag.id], start_time=start, end_time=end, mode="recorded", filter_rules=[rule],
    )
    db.execute(text("""
        INSERT INTO pi_samples_timescale (tag_id, ts, value_type, value_double, value_text)
        SELECT tag_id, CAST(:start AS timestamptz) + minutes * interval '1 minute',
               value_type, value_double, value_text
        FROM (VALUES
            (3, -2, 'double', 10, NULL), (3, 10, 'double', 0, NULL),
            (3, 20, 'double', 10, NULL), (3, 30, 'double', 0, NULL),
            (1, 5, 'double', 4, NULL), (1, 12, 'string', NULL, 'x'),
            (1, 15, 'double', 8, NULL), (1, 25, 'double', 4, NULL),
            (1, 35, 'string', NULL, 'y'), (1, 38, 'double', 9, NULL),
            (1, 40, 'double', 1, NULL)
        ) AS events(tag_id, minutes, value_type, value_double, value_text)
    """), {"start": start})

    def query():
        raw = service._get_filtered_raw_points(tag, [(start, end)], "RECORDED", request, "UTC", "", {})
        plot = service._get_filtered_plot_from_raw(tag, start, end, 3600, request, "UTC", "", {})
        return raw, plot

    with patch.object(DatabaseTimeSeriesService, "_filtered_sample_ctes",
                      staticmethod(partial(service._filtered_sample_ctes, prune_reference_gaps=False))):
        expected = query()
    actual = query()
    assert actual == expected
    for series, gaps in zip(actual, [(12, 35), (15, 38)], strict=True):
        assert [point.timestamp for point in series if point.is_render_sentinel] == [
            start + timedelta(minutes=minute) for minute in gaps
        ]
