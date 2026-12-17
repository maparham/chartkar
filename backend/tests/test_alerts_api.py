"""`/api/alerts` CRUD + triggered-history endpoints."""
from __future__ import annotations

from datetime import datetime, timezone

import pytest
from fastapi.testclient import TestClient

import chartkar.api.deps as deps_mod
from chartkar.api.app import app
from chartkar.core.alert_kinds import INDICATOR
from chartkar.core.models import Candle
from tests import clerk_fake

client = TestClient(app)

# Store isolation is handled by the autouse conftest.py fixture
# `_isolated_alert_store` (patches both the module singleton AND the
# router's reference — see its docstring for why both are needed).


@pytest.fixture
def clerk(monkeypatch):
    clerk_fake.install(monkeypatch)


def _auth(sub: str) -> dict:
    return {"Authorization": f"Bearer {clerk_fake.make_token(sub=sub)}"}


def _body(**overrides) -> dict:
    body = {
        "id": "al-1",
        "broker": "capital",
        "epic": "US100",
        "kind": "price_level",
        "params": {"level": 100.0, "condition": "crossing", "trigger": "once"},
    }
    body.update(overrides)
    return body


def _rsi_body(ext=None) -> dict:
    return _body(id="al-rsi", kind="indicator", params={
        "instance": {"type": "RSI", "calcParams": [14], "extendData": ext or {}},
        "output": "value", "timeframe": "HOUR", "target": "value", "value": 70,
        "evalOn": "close", "condition": "crossing", "trigger": "once", "link": None,
    })


def _ma_body(ext=None, output="ma") -> dict:
    return _body(id="al-ma", kind="indicator", params={
        "instance": {"type": "MA", "calcParams": [20], "extendData": ext or {}},
        "output": output, "timeframe": "HOUR", "target": "price", "value": None,
        "evalOn": "close", "condition": "crossing", "trigger": "once", "link": None,
    })


def test_alertable_types(clerk):
    r = client.get("/api/alerts/indicators", headers=_auth("alice"))
    assert r.status_code == 200
    assert {"MA", "EMA", "RSI", "ATR", "TRENDLINES", "SR_LEVELS"} <= set(r.json()["types"])


def test_describe_lists_outputs_and_refusal(clerk):
    r = client.post("/api/alerts/describe", json={
        "broker": "b", "epic": "E", "timeframe": "HOUR",
        "instance": {"type": "RSI", "calcParams": [14], "extendData": {}},
    }, headers=_auth("alice"))
    assert r.status_code == 200, r.text
    d = r.json()
    assert d["type"] == "RSI" and d["timeframe"] == "HOUR" and d["refusal"] is None
    by = {o["name"]: o for o in d["outputs"]}
    assert by["value"] == {"name": "value", "label": "RSI 14", "kind": "level", "priceScale": False, "priceOnly": False}
    assert by["bullDiv"]["kind"] == "event"
    assert isinstance(d["lastValues"], dict)


def test_describe_follows_the_pin_and_refuses_seconds(clerk):
    pinned = client.post("/api/alerts/describe", json={
        "broker": "b", "epic": "E", "timeframe": "HOUR",
        "instance": {"type": "MA", "calcParams": [20], "extendData": {"mtf": {"timeframe": "DAY"}}},
    }, headers=_auth("alice")).json()
    assert pinned["timeframe"] == "DAY"
    secs = client.post("/api/alerts/describe", json={
        "broker": "b", "epic": "E", "timeframe": "SECOND_30",
        "instance": {"type": "RSI", "calcParams": [14], "extendData": {}},
    }, headers=_auth("alice")).json()
    assert secs["refusal"] == "Alerts on this timeframe are coming later"
    month = client.post("/api/alerts/describe", json={
        "broker": "b", "epic": "E", "timeframe": "MONTH",
        "instance": {"type": "RSI", "calcParams": [14], "extendData": {}},
    }, headers=_auth("alice")).json()
    assert month["timeframe"] == "MONTH" and month["refusal"] is None


def test_describe_unknown_type_422(clerk):
    r = client.post("/api/alerts/describe", json={
        "broker": "b", "epic": "E", "timeframe": "HOUR",
        "instance": {"type": "BOLL", "calcParams": [20], "extendData": {}},
    }, headers=_auth("alice"))
    assert r.status_code == 422


def test_list_and_create_carry_label(clerk):
    saved = client.post("/api/alerts", json=_rsi_body(), headers=_auth("alice")).json()
    assert saved["label"] == "RSI 14 (1H)"
    rows = client.get("/api/alerts", headers=_auth("alice")).json()["alerts"]
    assert next(r for r in rows if r["id"] == saved["id"])["label"] == "RSI 14 (1H)"


def test_rows_say_whether_they_watch_the_whole_indicator(clerk):
    # A level on a curve is not "whole"; a 0/1 event (a divergence) is: the
    # chart marks it on the legend row instead of on a curve or a level line.
    level = client.post("/api/alerts", json=_rsi_body(), headers=_auth("alice")).json()
    assert level["whole"] is False
    ev = _rsi_body()
    ev["id"] = "al-div"
    ev["params"].update(output="bullDiv", value=0.5, condition="crossing_up")
    saved = client.post("/api/alerts", json=ev, headers=_auth("alice"))
    assert saved.status_code == 200, saved.text
    assert saved.json()["whole"] is True
    rows = client.get("/api/alerts", headers=_auth("alice")).json()["alerts"]
    assert {r["id"]: r["whole"] for r in rows} == {"al-rsi": False, "al-div": True}


def test_patch_instance_replaces_the_pane(clerk):
    saved = client.post("/api/alerts", json=_rsi_body(ext={"source": "hl2"}), headers=_auth("alice")).json()
    r = client.patch(f"/api/alerts/{saved['id']}", json={"params": {"instance": {
        "type": "RSI", "calcParams": [21], "extendData": {}}}}, headers=_auth("alice"))
    assert r.status_code == 200, r.text
    assert r.json()["params"]["config"]["length"] == 21
    assert r.json()["params"]["config"]["source"] == "close"


def test_patch_same_instance_keeps_sig(clerk):
    body = _rsi_body()
    saved = client.post("/api/alerts", json=body, headers=_auth("alice")).json()
    r = client.patch(f"/api/alerts/{saved['id']}", json={"params": {"instance": body["params"]["instance"]}},
                      headers=_auth("alice"))
    assert r.status_code == 200, r.text
    assert INDICATOR.sig(r.json()["params"]) == INDICATOR.sig(saved["params"])


def test_patch_onto_a_missing_output_422(clerk):
    saved = client.post(
        "/api/alerts",
        json=_ma_body(ext={"smoothing": {"type": "ema", "length": 5}}, output="smoothingMa"),
        headers=_auth("alice"),
    ).json()
    r = client.patch(f"/api/alerts/{saved['id']}", json={"params": {"instance": {
        "type": "MA", "calcParams": [20], "extendData": {}}}}, headers=_auth("alice"))
    assert r.status_code == 422


def _value_body(id_, type_, calc, output, value=1.0) -> dict:
    return _body(id=id_, kind="indicator", params={
        "instance": {"type": type_, "calcParams": calc, "extendData": {}},
        "output": output, "timeframe": "HOUR", "target": "value", "value": value,
        "evalOn": "close", "condition": "crossing", "trigger": "once", "link": None,
    })


@pytest.mark.parametrize("old,new", [("14", "21"), ("14.to%", "21.to%")])
def test_patch_atr_length_carries_the_output(clerk, old, new):
    saved = client.post("/api/alerts", json=_value_body("al-atr", "ATR", [14], old), headers=_auth("alice")).json()
    r = client.patch(f"/api/alerts/{saved['id']}", json={"params": {"instance": {
        "type": "ATR", "calcParams": [21], "extendData": {}}}}, headers=_auth("alice"))
    assert r.status_code == 200, r.text
    assert r.json()["params"]["output"] == new
    assert r.json()["params"]["config"]["length"] == 21


def test_patch_slope_length_keeps_its_alert(clerk):
    saved = client.post("/api/alerts", json=_value_body("al-slope", "SLOPE", [9], "9"), headers=_auth("alice"))
    assert saved.status_code == 200, saved.text
    r = client.patch(f"/api/alerts/{saved.json()['id']}", json={"params": {"instance": {
        "type": "SLOPE", "calcParams": [30], "extendData": {}}}}, headers=_auth("alice"))
    assert r.status_code == 200, r.text
    assert r.json()["params"]["output"] == "30"


def test_patch_onto_another_type_does_not_carry_the_output(clerk):
    saved = client.post("/api/alerts", json=_value_body("al-atr", "ATR", [14], "14"), headers=_auth("alice")).json()
    r = client.patch(f"/api/alerts/{saved['id']}", json={"params": {"instance": {
        "type": "SLOPE", "calcParams": [21], "extendData": {}}}}, headers=_auth("alice"))
    assert r.status_code == 422


def test_describe_refuses_an_overlong_length(clerk):
    d = client.post("/api/alerts/describe", json={
        "broker": "b", "epic": "E", "timeframe": "HOUR",
        "instance": {"type": "MA", "calcParams": [3000], "extendData": {}},
    }, headers=_auth("alice")).json()
    assert d["refusal"] == "Alerts need a shorter length"


def test_create_get_round_trip_with_notify_defaults(clerk):
    r = client.post("/api/alerts", json=_body(), headers=_auth("alice"))
    assert r.status_code == 200
    row = r.json()
    assert row["id"] == "al-1"
    assert row["notify"] == {
        "toast": True, "browser": True, "sound": True, "push": True, "telegram": True,
    }
    assert row["precision"] == 2

    listing = client.get("/api/alerts", headers=_auth("alice")).json()
    assert listing == {"alerts": [row]}


def test_duplicate_id_409(clerk):
    client.post("/api/alerts", json=_body(), headers=_auth("alice"))
    r = client.post("/api/alerts", json=_body(), headers=_auth("alice"))
    assert r.status_code == 409


def test_duplicate_price_level_409(clerk):
    client.post("/api/alerts", json=_body(), headers=_auth("alice"))
    r = client.post("/api/alerts", json=_body(id="al-2"), headers=_auth("alice"))
    assert r.status_code == 409 and "already exists" in r.json()["detail"]
    # message/notify/expiry differ: still the same thing firing, still a duplicate.
    r = client.post(
        "/api/alerts",
        json=_body(id="al-3", message="different note", expires_at=9_999_999_999_999,
                   notify={"toast": False}),
        headers=_auth("alice"),
    )
    assert r.status_code == 409


def test_not_a_duplicate_across_epic_condition_trigger_or_user(clerk):
    client.post("/api/alerts", json=_body(), headers=_auth("alice"))
    assert client.post("/api/alerts", json=_body(id="al-2", epic="US500"), headers=_auth("alice")).status_code == 200
    assert client.post(
        "/api/alerts",
        json=_body(id="al-3", params={"level": 100.0, "condition": "crossing_up", "trigger": "once"}),
        headers=_auth("alice"),
    ).status_code == 200
    assert client.post(
        "/api/alerts",
        json=_body(id="al-4", params={"level": 100.0, "condition": "crossing", "trigger": "every"}),
        headers=_auth("alice"),
    ).status_code == 200
    assert client.post("/api/alerts", json=_body(id="al-5"), headers=_auth("bob")).status_code == 200


def test_patch_into_a_duplicate_409(clerk):
    client.post("/api/alerts", json=_body(), headers=_auth("alice"))  # al-1: level 100, crossing, once
    client.post("/api/alerts", json=_body(id="al-2", params={"level": 90.0, "condition": "crossing", "trigger": "once"}),
                 headers=_auth("alice"))
    r = client.patch("/api/alerts/al-2", json={"params": {"level": 100.0}}, headers=_auth("alice"))
    assert r.status_code == 409 and "already exists" in r.json()["detail"]
    # Saving an alert's own params back unchanged never 409s against itself.
    r = client.patch("/api/alerts/al-1", json={"params": {"level": 100.0}}, headers=_auth("alice"))
    assert r.status_code == 200


def test_bad_id_format_422(clerk):
    r = client.post("/api/alerts", json=_body(id="not-valid!"), headers=_auth("alice"))
    assert r.status_code == 422


def test_unknown_kind_422(clerk):
    r = client.post("/api/alerts", json=_body(kind="unknown"), headers=_auth("alice"))
    assert r.status_code == 422


def test_bad_condition_422(clerk):
    body = _body(params={"level": 100.0, "condition": "sideways", "trigger": "once"})
    r = client.post("/api/alerts", json=body, headers=_auth("alice"))
    assert r.status_code == 422


def test_bad_trigger_422(clerk):
    body = _body(params={"level": 100.0, "condition": "crossing", "trigger": "sometimes"})
    r = client.post("/api/alerts", json=body, headers=_auth("alice"))
    assert r.status_code == 422


def test_non_finite_level_422(clerk):
    import json as _json

    body = _body(params={"level": float("inf"), "condition": "crossing", "trigger": "once"})
    # httpx's json= kwarg refuses to encode a non-finite float (allow_nan=False);
    # send it as raw JSON content instead, matching what a JS client's
    # JSON.stringify would never produce but a malicious/buggy client could.
    raw = _json.dumps(body, allow_nan=True).encode()
    r = client.post(
        "/api/alerts", content=raw,
        headers={**_auth("alice"), "content-type": "application/json"},
    )
    assert r.status_code == 422


def test_string_level_rejected_422(clerk):
    # A JSON string like "100" is float()-coercible but must NOT be accepted:
    # evaluate_alert's math.isfinite(level) requires a real float — a stored
    # str would crash the engine on the next tick instead of failing loudly
    # here.
    body = _body(params={"level": "100", "condition": "crossing", "trigger": "once"})
    r = client.post("/api/alerts", json=body, headers=_auth("alice"))
    assert r.status_code == 422


@pytest.mark.parametrize("precision", [-1, 11])
def test_bad_precision_422_on_create(clerk, precision):
    r = client.post("/api/alerts", json=_body(precision=precision), headers=_auth("alice"))
    assert r.status_code == 422


@pytest.mark.parametrize("precision", [0, 10])
def test_precision_boundary_accepted_on_create(clerk, precision):
    r = client.post(
        "/api/alerts", json=_body(id=f"al-prec-{precision}", precision=precision), headers=_auth("alice")
    )
    assert r.status_code == 200
    assert r.json()["precision"] == precision


def test_non_int_precision_422_on_create(clerk):
    r = client.post("/api/alerts", json=_body(precision=2.5), headers=_auth("alice"))
    assert r.status_code == 422


def test_bad_expires_at_422_on_create(clerk):
    r = client.post("/api/alerts", json=_body(expires_at=0), headers=_auth("alice"))
    assert r.status_code == 422

    r = client.post("/api/alerts", json=_body(expires_at=-5), headers=_auth("alice"))
    assert r.status_code == 422


@pytest.mark.parametrize("precision", [-1, 11])
def test_bad_precision_422_on_patch(clerk, precision):
    client.post("/api/alerts", json=_body(), headers=_auth("alice"))
    r = client.patch("/api/alerts/al-1", json={"precision": precision}, headers=_auth("alice"))
    assert r.status_code == 422


def test_bad_expires_at_422_on_patch(clerk):
    client.post("/api/alerts", json=_body(), headers=_auth("alice"))
    r = client.patch("/api/alerts/al-1", json={"expires_at": -1}, headers=_auth("alice"))
    assert r.status_code == 422


def test_patch_level_updates_row_and_notifies_engine(clerk, monkeypatch):
    import chartkar.core.alert_engine as alert_engine

    calls = []
    monkeypatch.setattr(
        alert_engine.ALERT_ENGINE, "on_alert_changed",
        lambda user_id, row, alert_id: calls.append((user_id, row, alert_id)),
    )

    client.post("/api/alerts", json=_body(), headers=_auth("alice"))
    calls.clear()

    r = client.patch(
        "/api/alerts/al-1",
        json={"params": {"level": 150.0, "condition": "crossing", "trigger": "once"}},
        headers=_auth("alice"),
    )
    assert r.status_code == 200
    assert r.json()["params"]["level"] == 150.0

    assert len(calls) == 1
    assert calls[0][0] == "alice"
    assert calls[0][2] == "al-1"
    assert calls[0][1]["params"]["level"] == 150.0


def test_patch_with_null_expires_at_clears_it_others_ignored(clerk):
    client.post(
        "/api/alerts", json=_body(expires_at=999999999999), headers=_auth("alice")
    )
    r = client.patch(
        "/api/alerts/al-1",
        json={"expires_at": None, "message": None, "precision": None, "notify": None},
        headers=_auth("alice"),
    )
    assert r.status_code == 200
    row = r.json()
    assert row["expires_at"] is None
    # message/precision/notify were explicit nulls -> ignored, not stored as
    # NULL (message/precision are NOT NULL columns; notify defaulting would
    # otherwise crash the engine's params.get() on the next tick).
    assert row["message"] == ""
    assert row["precision"] == 2
    assert row["notify"]["toast"] is True


def test_patch_unknown_404(clerk):
    r = client.patch("/api/alerts/al-nope", json={"message": "hi"}, headers=_auth("alice"))
    assert r.status_code == 404


def test_delete_then_404(clerk, monkeypatch):
    import chartkar.core.alert_engine as alert_engine

    calls = []
    monkeypatch.setattr(
        alert_engine.ALERT_ENGINE, "on_alert_changed",
        lambda user_id, row, alert_id: calls.append((user_id, row, alert_id)),
    )

    client.post("/api/alerts", json=_body(), headers=_auth("alice"))
    calls.clear()

    r = client.delete("/api/alerts/al-1", headers=_auth("alice"))
    assert r.status_code == 204
    assert calls == [("alice", None, "al-1")]

    r2 = client.delete("/api/alerts/al-1", headers=_auth("alice"))
    assert r2.status_code == 404
    assert client.get("/api/alerts", headers=_auth("alice")).json() == {"alerts": []}


def test_triggered_seen_watermark_round_trip(clerk):
    r = client.get("/api/alerts/triggered", headers=_auth("alice")).json()
    assert r == {"entries": [], "seen": 0}

    r2 = client.post("/api/alerts/triggered/seen", json={"time": 12345}, headers=_auth("alice"))
    assert r2.status_code == 204

    r3 = client.get("/api/alerts/triggered", headers=_auth("alice")).json()
    assert r3 == {"entries": [], "seen": 12345}


def test_triggered_clear(clerk):
    r = client.delete("/api/alerts/triggered", headers=_auth("alice"))
    assert r.status_code == 204
    assert client.get("/api/alerts/triggered", headers=_auth("alice")).json()["entries"] == []


def test_user_isolation(clerk):
    client.post("/api/alerts", json=_body(), headers=_auth("alice"))
    assert client.get("/api/alerts", headers=_auth("bob")).json() == {"alerts": []}
    assert client.patch(
        "/api/alerts/al-1", json={"message": "hi"}, headers=_auth("bob")
    ).status_code == 404
    assert client.delete("/api/alerts/al-1", headers=_auth("bob")).status_code == 404


def test_broadcast_on_create(clerk):
    tok = clerk_fake.make_token(sub="alice")
    with client.websocket_connect(f"/ws/state?token={tok}") as ws:
        client.post(
            "/api/alerts", json=_body(), headers=_auth("alice"), params={"origin": "tab1"}
        )
        msg = ws.receive_json()
        assert msg == {
            "key": "__alerts__:changed",
            "value": {"broker": "capital", "epic": "US100", "origin": "tab1"},
        }


def _ind_body(**params):
    p = {
        "indicator": "MA", "calcParams": [50], "config": {"maType": "ema"},
        "line": "value", "timeframe": "HOUR", "target": "price", "value": None,
        "condition": "crossing_up", "trigger": "once", "evalOn": "close",
        "link": {"scope": "tab.t1.cell.c2", "instanceId": "EMA"},
    }
    p.update(params)
    return _body(id="al-ind", kind="indicator", params=p)


def test_indicator_create_round_trip(clerk):
    # An old-shape POST (an old frontend tab during deploy) is stored in the
    # registry shape.
    r = client.post("/api/alerts", json=_ind_body(), headers=_auth("alice"))
    assert r.status_code == 200, r.text
    params = r.json()["params"]
    assert (params["type"], params["output"]) == ("MA", "ma")
    assert (params["config"]["length"], params["config"]["ma_type"], params["config"]["source"]) == (50, "ema", "close")
    assert not {"indicator", "calcParams", "line"} & set(params)
    stored = client.get("/api/alerts", headers=_auth("alice")).json()["alerts"][0]["params"]
    assert stored == params


def test_duplicate_indicator_alert_409(clerk):
    client.post("/api/alerts", json=_ind_body(), headers=_auth("alice"))
    dup = {**_ind_body(), "id": "al-ind-2"}
    r = client.post("/api/alerts", json=dup, headers=_auth("alice"))
    assert r.status_code == 409 and "already exists" in r.json()["detail"]
    # A different calcParams is a different alert, not a duplicate.
    other = {**_ind_body(calcParams=[55]), "id": "al-ind-3"}
    assert client.post("/api/alerts", json=other, headers=_auth("alice")).status_code == 200


def test_indicator_non_native_timeframe_422(clerk):
    r = client.post("/api/alerts", json=_ind_body(timeframe="HOUR_2"), headers=_auth("alice"))
    assert r.status_code == 422 and "timeframe" in r.text
    r = client.post("/api/alerts", json=_ind_body(timeframe="SECOND_5"), headers=_auth("alice"))
    assert r.status_code == 422


def test_deferred_indicator_422(clerk):
    r = client.post("/api/alerts", json=_ind_body(indicator="BOLL", calcParams=[20, 2]), headers=_auth("alice"))
    assert r.status_code == 422 and "not alertable" in r.text


def test_malformed_old_shape_422(clerk):
    r = client.post("/api/alerts", json=_ind_body(indicator="RSI", calcParams=["x"], config={}),
                    headers=_auth("alice"))
    assert r.status_code == 422 and "params.calcParams" in r.text


def test_indicator_patch_validates_merged_params(clerk):
    client.post("/api/alerts", json=_ind_body(), headers=_auth("alice"))
    inst = {"type": "MA", "calcParams": [100], "extendData": {"maType": "ema"}}
    r = client.patch("/api/alerts/al-ind", json={"params": {"instance": inst}}, headers=_auth("alice"))
    assert r.status_code == 200 and r.json()["params"]["config"]["length"] == 100
    assert "instance" not in r.json()["params"]
    bad = {"type": "BOLL", "calcParams": [20, 2], "extendData": {}}
    r = client.patch("/api/alerts/al-ind", json={"params": {"instance": bad}}, headers=_auth("alice"))
    assert r.status_code == 422


def test_indicator_patch_config_no_longer_deep_merges(clerk):
    # PATCH no longer deep-merges params.config against the stored config:
    # a raw partial config (missing required dataclass fields) 422s instead
    # of being filled in from the stored pane.
    r = client.post(
        "/api/alerts", json=_ind_body(config={"maType": "ema", "source": "hl2"}),
        headers=_auth("alice"),
    )
    assert r.status_code == 200, r.text
    cfg = r.json()["params"]["config"]
    assert (cfg["ma_type"], cfg["source"]) == ("ema", "hl2")

    r = client.patch(
        "/api/alerts/al-ind", json={"params": {"config": {"ma_type": "sma"}}},
        headers=_auth("alice"),
    )
    assert r.status_code == 422

    # params.instance replaces the stored pane whole: a previous extendData
    # field (source: hl2) does not survive an instance patch that omits it.
    r = client.patch(
        "/api/alerts/al-ind",
        json={"params": {"instance": {"type": "MA", "calcParams": [50], "extendData": {"maType": "sma"}}}},
        headers=_auth("alice"),
    )
    assert r.status_code == 200, r.text
    cfg = r.json()["params"]["config"]
    assert (cfg["ma_type"], cfg["source"]) == ("sma", "close")


def test_indicator_patch_non_dict_config_422(clerk):
    # A non-dict config (string/list/null) must fall through to
    # IndicatorKind.validate's own 422, not raise a TypeError from `**` on a
    # non-mapping during the deep merge.
    client.post("/api/alerts", json=_ind_body(), headers=_auth("alice"))
    r = client.patch(
        "/api/alerts/al-ind", json={"params": {"config": "notadict"}},
        headers=_auth("alice"),
    )
    assert r.status_code == 422, r.text


def test_vwma_intrabar_422_on_quote_only_broker(clerk):
    # dukascopy is a real registered data-only broker with no credentials
    # needed in tests (supports_streaming=False); capital (the default body
    # broker) streams, so this is the one case that actually exercises
    # `_streams`/`supports_streaming` end to end through the router.
    body = _ind_body(config={"maType": "vwma"}, evalOn="intrabar")
    body["broker"] = "dukascopy"
    r = client.post("/api/alerts", json=body, headers=_auth("alice"))
    assert r.status_code == 422 and "intrabar" in r.text


def test_triggered_entries_carry_parsed_alert(clerk):
    import json
    from chartkar.api.routers import alerts as alerts_router
    store = alerts_router.ALERT_STORE
    import asyncio
    asyncio.run(store.add_triggered("alice", {
        "time": 5, "alert_id": "al-x", "broker": "capital", "epic": "US100", "kind": "indicator",
        "price": 1.0, "level": 2.0, "condition": "crossing", "message": "", "precision": 2,
        "alert_json": json.dumps({"id": "al-x", "params": {"indicator": "RSI"}}),
    }))
    r = client.get("/api/alerts/triggered", headers=_auth("alice"))
    entry = r.json()["entries"][0]
    assert entry["alert"]["params"]["indicator"] == "RSI" and "alert_json" not in entry


def test_triggered_entries_upgrade_old_shape_indicator_params(clerk):
    import asyncio
    import json

    from chartkar.api.routers import alerts as alerts_router
    store = alerts_router.ALERT_STORE
    old_params = {
        "indicator": "RSI", "calcParams": [14], "config": {"source": "close"}, "line": "value",
        "timeframe": "HOUR", "target": "value", "value": 70, "evalOn": "close",
        "condition": "crossing", "trigger": "once", "link": None,
    }
    asyncio.run(store.add_triggered("alice", {
        "time": 5, "alert_id": "al-y", "broker": "capital", "epic": "US100", "kind": "indicator",
        "price": 1.0, "level": 2.0, "condition": "crossing", "message": "", "precision": 2,
        "alert_json": json.dumps({"id": "al-y", "kind": "indicator", "params": old_params}),
    }))
    r = client.get("/api/alerts/triggered", headers=_auth("alice"))
    entry = r.json()["entries"][0]
    assert entry["alert"]["params"]["type"] == "RSI"
    assert "indicator" not in entry["alert"]["params"]
    assert entry["alert"]["label"]


def test_list_includes_status_for_indicator_alerts(clerk, monkeypatch):
    from chartkar.api.routers import alerts as alerts_router
    client.post("/api/alerts", json=_ind_body(), headers=_auth("alice"))
    client.post("/api/alerts", json=_body(id="al-p"), headers=_auth("alice"))
    monkeypatch.setattr(alerts_router.ALERT_ENGINE, "statuses",
                        lambda u: {"al-ind": "waiting_for_data"})
    rows = {r["id"]: r for r in client.get("/api/alerts", headers=_auth("alice")).json()["alerts"]}
    assert rows["al-ind"]["status"] == "waiting_for_data"
    assert "status" not in rows["al-p"]


H = 3_600_000


def _line_body(**kw):
    p = {"timeframe": "HOUR", "evalOn": "close", "condition": "crossing", "trigger": "every",
         "tRef": 9 * H, "pRef": 100.0, "slope": 0.5,
         "anchors": {"t1": 2 * H, "p1": 96.0, "t2": 6 * H, "p2": 98.0},
         "link": {"scope": "s", "instanceId": "TRENDLINES", "lineKey": "7200000:21600000"}}
    p.update(kw)
    return _body(id="al-line", kind="line", params=p)


@pytest.fixture
def bars(monkeypatch):
    state = {"bars": [Candle(datetime.fromtimestamp(h * 3600, tz=timezone.utc), 1, 1, 1, 1, 1.0)
                      for h in range(5, 11)], "degraded": False}

    async def fake(broker, epic, res, side, count):
        return state["bars"], state["degraded"]

    monkeypatch.setattr(deps_mod, "load_alert_bars", fake)
    return state


def test_line_create_round_trip(clerk, bars):
    r = client.post("/api/alerts", json=_line_body(), headers=_auth("alice"))
    assert r.status_code == 200, r.text
    assert r.json()["params"]["tRef"] == 9 * H


def test_duplicate_line_alert_409(clerk, bars):
    client.post("/api/alerts", json=_line_body(), headers=_auth("alice"))
    # tRef/pRef roll forward (engine rebase) and are excluded from the line's
    # sig; a second alert on the SAME slope/anchors is still the same line.
    dup = {**_line_body(tRef=10 * H, pRef=100.5), "id": "al-line-2"}
    r = client.post("/api/alerts", json=dup, headers=_auth("alice"))
    assert r.status_code == 409 and "already exists" in r.json()["detail"]
    other = {**_line_body(slope=1.0), "id": "al-line-3"}
    assert client.post("/api/alerts", json=other, headers=_auth("alice")).status_code == 200


def test_line_create_with_unknown_reference_422(clerk, bars):
    r = client.post("/api/alerts", json=_line_body(tRef=3 * H), headers=_auth("alice"))
    assert r.status_code == 422 and "reload the chart" in r.json()["detail"]


def test_line_create_when_bars_fail_503(clerk, bars):
    bars["degraded"] = True
    r = client.post("/api/alerts", json=_line_body(), headers=_auth("alice"))
    assert r.status_code == 503


def test_line_patch_keeps_the_server_reference(clerk, bars):
    client.post("/api/alerts", json=_line_body(), headers=_auth("alice"))
    r = client.patch("/api/alerts/al-line", json={"params": {"condition": "greater"}}, headers=_auth("alice"))
    assert r.status_code == 200
    assert r.json()["params"]["tRef"] == 9 * H and r.json()["params"]["condition"] == "greater"


def test_line_patch_refuses_geometry(clerk, bars):
    client.post("/api/alerts", json=_line_body(), headers=_auth("alice"))
    for key, value in (("tRef", 8 * H), ("pRef", 1.0), ("slope", 0.0),
                       ("anchors", {"t1": 1 * H, "p1": 1.0, "t2": 2 * H, "p2": 2.0})):
        r = client.patch("/api/alerts/al-line", json={"params": {key: value}}, headers=_auth("alice"))
        assert r.status_code == 422, key
        assert r.json()["detail"] == "A line alert's geometry can't be changed"
    row = client.get("/api/alerts", headers=_auth("alice")).json()["alerts"][0]
    assert row["params"]["tRef"] == 9 * H and row["params"]["pRef"] == 100.0


def test_line_rows_report_a_status(clerk, bars, monkeypatch):
    # Pins the router's line branch: with no engine status for the row, a
    # line alert still reports waiting_for_data (a price alert would not).
    from chartkar.api.routers import alerts as alerts_router
    client.post("/api/alerts", json=_line_body(), headers=_auth("alice"))
    monkeypatch.setattr(alerts_router.ALERT_ENGINE, "statuses", lambda u: {})
    rows = client.get("/api/alerts", headers=_auth("alice")).json()["alerts"]
    assert rows[0]["status"] == "waiting_for_data"


# ---- account alerts -------------------------------------------------------

class _FakeExec:
    env = "live"
    is_real_money = True

    async def get_account_summary(self):
        return {"balance": 2000.0, "available": 500.0, "deposit": 0, "profitLoss": 0.0, "currency": "EUR"}

    async def get_positions(self, epic=None):
        from chartkar.core.models import Position, Side
        return [Position(epic="US100", side=Side.BUY, quantity=1, open_level=1, deal_id="d", upnl=0.0, margin=1500.0)]


@pytest.fixture
def account_monitor(monkeypatch):
    from chartkar.api.routers import alerts as alerts_router
    from chartkar.core.account_monitor import ACCOUNT_MONITOR
    async def _noop(uid, msg): pass
    ACCOUNT_MONITOR.configure(store=alerts_router.ALERT_STORE, get_exec=deps_mod.get_exec, broadcast=_noop, notifiers=[])
    ACCOUNT_MONITOR._alerts.clear(); ACCOUNT_MONITOR._state.clear(); ACCOUNT_MONITOR._latest.clear(); ACCOUNT_MONITOR._unmonitored.clear()
    yield ACCOUNT_MONITOR
    ACCOUNT_MONITOR._alerts.clear(); ACCOUNT_MONITOR._state.clear(); ACCOUNT_MONITOR._latest.clear(); ACCOUNT_MONITOR._unmonitored.clear()


@pytest.fixture
def account_registry(monkeypatch, account_monitor):
    from chartkar.brokers.registry import BrokerRegistry
    reg = BrokerRegistry()
    reg.exec["capital-live:live"] = _FakeExec()
    paper = _FakeExec(); paper.env = "paper"
    reg.exec["capital:paper"] = paper
    monkeypatch.setattr(deps_mod, "_registry", reg)
    return reg


@pytest.fixture
def admin(monkeypatch, clerk):
    from chartkar.api import auth
    monkeypatch.setenv(auth.ADMIN_USER_IDS_ENV, "root")
    return _auth("root")


def _acct_body(**over):
    body = {"id": "al-acct", "broker": "capital-live:live", "epic": "", "kind": "account",
            "params": {"metric": "marginLevel", "tiers": [{"level": 150, "label": "warn"}, {"level": 120, "label": "danger"}]}}
    body.update(over)
    return body


def test_account_alert_requires_admin(clerk, account_registry):
    r = client.post("/api/alerts", json=_acct_body(), headers=_auth("alice"))
    assert r.status_code == 403


def test_account_alert_create_patch_list_delete(admin, account_registry):
    r = client.post("/api/alerts", json=_acct_body(), headers=admin)
    assert r.status_code == 200, r.text
    r = client.post("/api/alerts", json=_acct_body(id="al-dup"), headers=admin)
    assert r.status_code == 409
    r = client.get("/api/alerts", headers=admin)
    row = next(a for a in r.json()["alerts"] if a["id"] == "al-acct")
    assert row["monitored"] is True and row["firedTiers"] == [] and "current" in row
    r = client.patch("/api/alerts/al-acct", json={"params": {"tiers": [{"level": 110, "label": "critical"}]}}, headers=admin)
    assert r.status_code == 200 and r.json()["params"]["tiers"][0]["level"] == 110
    r = client.patch("/api/alerts/al-acct", json={"params": {"tiers": []}}, headers=admin)
    assert r.status_code == 422
    r = client.delete("/api/alerts/al-acct", headers=admin)
    assert r.status_code == 204


def test_account_alert_refuses_paper_and_unknown(admin, account_registry):
    r = client.post("/api/alerts", json=_acct_body(broker="capital:paper"), headers=admin)
    assert r.status_code == 422 and "account_not_monitorable" in r.text
    r = client.post("/api/alerts", json=_acct_body(broker="mt5:live"), headers=admin)
    assert r.status_code == 422


def test_account_metrics_endpoint(admin, account_registry):
    r = client.get("/api/alerts/account-metrics", params={"account": "capital-live:live"}, headers=admin)
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["metrics"]["marginLevel"] == pytest.approx(2000 / 1500 * 100)
    assert body["metrics"]["currency"] == "EUR" and body["monitored"] is True
    r = client.get("/api/alerts/account-metrics", params={"account": "capital:paper"}, headers=admin)
    assert r.status_code == 422
    r = client.get("/api/alerts/account-metrics", params={"account": "capital-live:live"}, headers=_auth("alice"))
    assert r.status_code == 403


def test_telegram_hooks_route_account_rows_to_the_monitor(monkeypatch, clerk, account_registry):
    """M1: the Telegram re-arm and delete hooks dispatch on kind like the
    router's _notify does, so an account row never reaches the price engine
    (it would open a feed for ("capital-live:live", ""))."""
    import asyncio
    from chartkar.api import alert_hooks

    seen: list[tuple] = []

    class _Rec:
        def __init__(self, name): self.name = name
        def on_alert_changed(self, user_id, row, alert_id): seen.append((self.name, user_id, alert_id, row is None))

    monkeypatch.setattr(alert_hooks, "ACCOUNT_MONITOR", _Rec("monitor"))
    monkeypatch.setattr(alert_hooks, "ALERT_ENGINE", _Rec("engine"))

    async def _noop(*a, **kw): pass
    monkeypatch.setattr(alert_hooks, "_changed_broadcast", _noop)

    acct_row = {**_acct_body(id="al-hook"), "message": "", "expires_at": None,
                "notify": {"telegram": True}, "precision": 2}
    price_row = {"id": "al-price", "broker": "capital", "epic": "US100", "kind": "price_level",
                 "params": {"level": 100.0, "condition": "crossing", "trigger": "once"},
                 "message": "", "expires_at": None, "notify": {}, "precision": 2}

    async def main():
        await alert_hooks._rearm("alice", acct_row)
        await alert_hooks._rearm("alice", price_row)
        assert await alert_hooks._delete("alice", "al-hook")
        assert await alert_hooks._delete("alice", "al-price")

    asyncio.run(main())
    assert seen == [
        ("monitor", "alice", "al-hook", False),
        ("engine", "alice", "al-price", False),
        ("monitor", "alice", "al-hook", True),
        ("engine", "alice", "al-price", True),
    ]


# ---- re-arm a fired once alert from history ----

def _fire_from_history(user: str, **overrides) -> dict:
    """Create an alert, delete it as the engine does on a once fire, and log
    the firing with its row, as `AlertEngine._fire` does."""
    import asyncio
    import json

    from chartkar.api.routers import alerts as alerts_router
    r = client.post("/api/alerts", json=_body(**overrides), headers=_auth(user))
    assert r.status_code == 200, r.text
    row = r.json()
    assert client.delete(f"/api/alerts/{row['id']}", headers=_auth(user)).status_code == 204
    asyncio.run(alerts_router.ALERT_STORE.add_triggered(user, {
        "time": 5, "alert_id": row["id"], "broker": row["broker"], "epic": row["epic"],
        "kind": row["kind"], "price": 100.0, "level": 100.0, "condition": "crossing",
        "message": "", "precision": 2, "alert_json": json.dumps(row),
    }))
    return row


def test_rearm_recreates_with_same_id(clerk):
    fired = _fire_from_history("alice")
    r = client.post("/api/alerts/al-1/rearm", headers=_auth("alice"))
    assert r.status_code == 200, r.text
    assert r.json()["id"] == "al-1"
    rows = {a["id"]: a for a in client.get("/api/alerts", headers=_auth("alice")).json()["alerts"]}
    assert rows["al-1"]["params"] == fired["params"]


def test_rearm_live_id_409(clerk):
    _fire_from_history("alice")
    assert client.post("/api/alerts/al-1/rearm", headers=_auth("alice")).status_code == 200
    assert client.post("/api/alerts/al-1/rearm", headers=_auth("alice")).status_code == 409


def test_rearm_duplicate_signature_409(clerk):
    _fire_from_history("alice")
    assert client.post("/api/alerts", json=_body(id="al-2"), headers=_auth("alice")).status_code == 200
    assert client.post("/api/alerts/al-1/rearm", headers=_auth("alice")).status_code == 409


def test_rearm_unknown_404(clerk):
    assert client.post("/api/alerts/al-9/rearm", headers=_auth("alice")).status_code == 404


def test_rearm_expired_422(clerk):
    import time as _time
    _fire_from_history("alice", expires_at=int(_time.time() * 1000) + 2000)
    _time.sleep(2.1)
    r = client.post("/api/alerts/al-1/rearm", headers=_auth("alice"))
    assert r.status_code == 422 and "expired" in r.text


def test_rearm_every_trigger_422(clerk):
    _fire_from_history("alice", params={"level": 100.0, "condition": "crossing", "trigger": "every"})
    r = client.post("/api/alerts/al-1/rearm", headers=_auth("alice"))
    assert r.status_code == 422 and "not_rearmable" in r.text


def test_rearm_other_user_404(clerk):
    _fire_from_history("alice")
    assert client.post("/api/alerts/al-1/rearm", headers=_auth("bob")).status_code == 404


def test_rearm_line_rolls_the_reference_forward(clerk, bars):
    # The fired line's tRef (9h) has left the 10-bar create window by the
    # time the user re-arms; re-arm rebases it to the newest server bar.
    body = _line_body(trigger="once")
    _fire_from_history("alice", **{k: body[k] for k in ("id", "kind", "params")})
    bars["bars"] = [Candle(datetime.fromtimestamp(h * 3600, tz=timezone.utc), 1, 1, 1, 1, 1.0)
                    for h in range(5, 31)]
    r = client.post("/api/alerts/al-line/rearm", headers=_auth("alice"))
    assert r.status_code == 200, r.text
    p = r.json()["params"]
    assert p["tRef"] == 30 * H and p["pRef"] == 100.0 + 0.5 * 21


def test_rearm_line_out_of_reach_422(clerk, bars):
    body = _line_body(trigger="once")
    _fire_from_history("alice", **{k: body[k] for k in ("id", "kind", "params")})
    bars["bars"] = [Candle(datetime.fromtimestamp(h * 3600, tz=timezone.utc), 1, 1, 1, 1, 1.0)
                    for h in range(20, 31)]
    r = client.post("/api/alerts/al-line/rearm", headers=_auth("alice"))
    assert r.status_code == 422 and "too far back" in r.text


def test_alert_loader_folds_daily_bars_into_months(monkeypatch):
    import asyncio
    from datetime import datetime, timedelta, timezone

    from chartkar.api import deps as deps_mod
    from chartkar.core.models import Candle

    days = [
        Candle(datetime(2026, 1, 1, tzinfo=timezone.utc) + timedelta(days=i), 1.0 + i, 2.0 + i, 0.5, 1.5 + i, 1.0)
        for i in range(45)  # Jan 1 .. Feb 14
    ]
    asked: list[tuple] = []

    async def fake_recent(key, res_seconds, count, fetch_recent, degraded=None):
        asked.append((key, count))
        return days

    class FakeBroker:
        pass

    monkeypatch.setattr(deps_mod.CANDLE_CACHE, "recent", fake_recent)
    monkeypatch.setattr(deps_mod, "get_data", lambda _b: FakeBroker())
    bars, degraded = asyncio.run(deps_mod.load_alert_bars("b", "E", "MONTH", "mid", 5))
    assert asked[0][0] == ("b", "E", "DAY", "mid") and asked[0][1] == 5 * 31
    assert not degraded
    assert [b.time.month for b in bars] == [1, 2]
    jan = bars[0]
    assert (jan.open, jan.high, jan.close, jan.volume) == (1.0, 32.0, 31.5, 31.0)
