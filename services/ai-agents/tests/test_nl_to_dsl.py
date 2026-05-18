"""Tests for the NL → DSL translator. Heuristic path is deterministic;
the LLM path is exercised with a stub callable."""
from __future__ import annotations

import json

import pytest

from app.segments.nl_to_dsl import (
    InvalidClause,
    heuristic_translate,
    translate,
    validate,
)


# ---------- validator ------------------------------------------------------


def test_validate_accepts_canonical_shapes():
    validate({"attribute": {"name": "tier", "op": "eq", "value": "VIP"}})
    validate({"consent": {"channel": "SMS", "granted": True}})
    validate({"activity": {"kind": "OPENED", "within": {"days": 30}}})
    validate({"all": [
        {"attribute": {"name": "country", "op": "eq", "value": "IN"}},
        {"consent": {"channel": "SMS", "granted": True}},
    ]})


def test_validate_rejects_unknown_attribute():
    with pytest.raises(InvalidClause):
        validate({"attribute": {"name": "ssn", "op": "eq", "value": "x"}})


def test_validate_rejects_bad_op():
    with pytest.raises(InvalidClause):
        validate({"attribute": {"name": "tier", "op": "regex", "value": ".*"}})


def test_validate_rejects_negative_window():
    with pytest.raises(InvalidClause):
        validate({"activity": {"kind": "OPENED", "within": {"days": 0}}})


def test_validate_rejects_unknown_channel():
    with pytest.raises(InvalidClause):
        validate({"consent": {"channel": "TELEGRAM", "granted": True}})


def test_validate_rejects_too_deep():
    clause = {"attribute": {"name": "tier", "op": "eq", "value": "a"}}
    for _ in range(8):
        clause = {"not": clause}
    with pytest.raises(InvalidClause):
        validate(clause)


# ---------- heuristic ------------------------------------------------------


def test_heuristic_matches_activity_within():
    out = heuristic_translate("users who opened in the last 30 days")
    assert out == {"activity": {"kind": "OPENED", "within": {"days": 30}}}


def test_heuristic_negates_with_did_not():
    out = heuristic_translate("users who did not click in the last 7 days")
    assert out == {"activity_negate": {"kind": "CLICKED", "within": {"days": 7}}}


def test_heuristic_consent_preference():
    out = heuristic_translate("contacts who prefer sms")
    assert out == {"consent": {"channel": "SMS", "granted": True}}


def test_heuristic_country_filter():
    out = heuristic_translate("subscribers in IN")
    assert out == {"attribute": {"name": "country", "op": "eq", "value": "IN"}}


def test_heuristic_combines_clauses_under_all():
    out = heuristic_translate(
        "users who opened in the last 30 days and prefer SMS in IN"
    )
    assert out is not None and "all" in out
    inner = out["all"]
    kinds = {next(iter(c)) for c in inner}
    assert {"activity", "consent", "attribute"} <= kinds


def test_heuristic_returns_none_when_nothing_matches():
    assert heuristic_translate("hello world") is None


# ---------- translate() ----------------------------------------------------


@pytest.mark.asyncio
async def test_translate_prefers_heuristic_over_llm():
    async def fake_llm(_p):  # would crash if called
        raise AssertionError("LLM should not be invoked for heuristic match")
    out = await translate("users who opened in the last 7 days", llm_complete=fake_llm)
    assert out["activity"]["within"]["days"] == 7


@pytest.mark.asyncio
async def test_translate_falls_back_to_llm():
    async def fake_llm(_p):
        return json.dumps(
            {"attribute": {"name": "lifecycleStage", "op": "eq", "value": "churned"}}
        )
    out = await translate("anyone with stage churned", llm_complete=fake_llm)
    assert out["attribute"]["value"] == "churned"


@pytest.mark.asyncio
async def test_translate_rejects_unvalidated_llm_output():
    async def fake_llm(_p):
        return json.dumps({"attribute": {"name": "ssn", "op": "eq", "value": "x"}})
    with pytest.raises(InvalidClause):
        await translate("anyone with ssn x", llm_complete=fake_llm)


@pytest.mark.asyncio
async def test_translate_rejects_non_json_llm_output():
    async def fake_llm(_p):
        return "I am a helpful assistant"
    with pytest.raises(InvalidClause):
        await translate("describe something", llm_complete=fake_llm)


@pytest.mark.asyncio
async def test_translate_rejects_empty_phrase():
    with pytest.raises(InvalidClause):
        await translate("   ")
