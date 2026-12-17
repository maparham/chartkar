"""`/api/alerts` CRUD + triggered-history endpoints.

Thin HTTP layer over `AlertStore` (persistence) and `AlertEngine` (live tick
evaluation registry). Every successful mutation both notifies the engine (so
its in-memory registry stays in sync with what's stored) and broadcasts a
`__alerts__:changed` ping on `/ws/state` (so other tabs/devices refetch),
mirroring the `origin`-echo convention `/api/state` uses.
"""

from __future__ import annotations

import json
import logging
import re
import time
from collections.abc import Callable
from typing import Any

from fastapi import APIRouter, HTTPException, Query, Request
from pydantic import BaseModel, Field

from chartkar.core import timeframe as _tf
from chartkar.core.account_alert_kind import ACCOUNT_KIND, is_monitorable
from chartkar.core.account_monitor import ACCOUNT_MONITOR
from chartkar.core.alert_bars import candle_ms
from chartkar.core.alert_engine import ALERT_ENGINE, LINE_RESCUE_MAX_BARS
from chartkar.core.alert_kinds import INDICATOR, KINDS, carry_output, upgrade_params
from chartkar.core.alert_store import ALERT_STORE
from chartkar.core.candle_aggregate import resolution_seconds
from chartkar.core.line_level import line_level
from chartkar.core.move_rule import DIRECTIONS, action_sig, validate_action
from chartkar.core.move_rules import MOVE_RULES
from chartkar.core.position_alert_kind import POSITION_KIND
from chartkar.core.position_watch import POSITION_WATCH
from chartkar.core.push_notify import PUSH
from chartkar.core.telegram_notify import TELEGRAM
from chartkar.indicators.alert_series import IndicatorKey, config_json, config_of
from chartkar.indicators.alert_specs import ALERT_SPECS
from chartkar.indicators.registry import SERIES_INDICATORS

from .. import deps
from ..deps import current_user
from .state import broadcast_to_user

log = logging.getLogger(__name__)

router = APIRouter()


def _decorate(row: dict) -> dict:
    if row.get("kind") == "indicator":
        try:
            row["label"] = INDICATOR.label(row["params"])
            row["whole"] = INDICATOR.whole(row["params"])
        except (KeyError, TypeError, ValueError):
            pass
    return row


_ID_RE = re.compile(r"^al-[A-Za-z0-9-]{1,64}$")
_NOTIFY_CHANNELS = ("toast", "browser", "sound", "push", "telegram")


def _validate_id(alert_id: str) -> None:
    if not _ID_RE.match(alert_id):
        raise HTTPException(422, f"invalid alert id: {alert_id!r}")


def _validate_kind(kind: str) -> None:
    if kind not in KINDS and kind not in ("account", "position"):
        raise HTTPException(422, f"unknown alert kind: {kind!r}")


def _check_account(account: str) -> None:
    """An account alert's `broker` is an exec key the monitor can poll: a
    registered Capital/IG dealing account (never paper, never MT5)."""
    registry = deps._registry
    exec_broker = registry.exec.get(account) if registry is not None else None
    if exec_broker is None or not is_monitorable(account, exec_broker.env):
        raise HTTPException(422, "account_not_monitorable")


def _check_watchable(account: str) -> None:
    """A position alert's `broker` is a registered exec account the watcher
    may poll."""
    registry = deps._registry
    if registry is None or registry.exec.get(account) is None:
        raise HTTPException(422, "account_not_watchable")


def _streams(broker: str) -> Callable[[], bool]:
    """Lazy: only VWMA/EVWMA intrabar alerts ask, so price alerts never touch
    the broker registry."""
    def check() -> bool:
        try:
            from ..deps import get_data
            return bool(getattr(get_data(broker), "supports_streaming", False))
        except Exception:
            return False
    return check


def _validate_precision(precision: int | None) -> None:
    if precision is None:
        return
    if isinstance(precision, bool) or not isinstance(precision, int):
        raise HTTPException(422, "precision must be an integer")
    if not (0 <= precision <= 10):
        raise HTTPException(422, "precision must be between 0 and 10")


def _validate_expires_at(expires_at: int | None) -> None:
    if expires_at is None:
        return
    if isinstance(expires_at, bool) or not isinstance(expires_at, int):
        raise HTTPException(422, "expires_at must be null or a positive integer")
    if expires_at <= 0:
        raise HTTPException(422, "expires_at must be null or a positive integer")


def _validate_params(kind: str, params: dict[str, Any], broker: str) -> None:
    try:
        if kind == "account":
            ACCOUNT_KIND.validate(params)
            _check_account(broker)
        elif kind == "position":
            POSITION_KIND.validate(params)
            _check_watchable(broker)
        else:
            KINDS[kind].validate(params, _streams(broker))
    except ValueError as e:
        raise HTTPException(422, str(e)) from None


def _sig(kind: str, params: dict[str, Any]) -> str:
    if kind == "account":
        return ACCOUNT_KIND.sig(params)
    if kind == "position":
        return POSITION_KIND.sig(params)
    return KINDS[kind].sig(params)


async def _check_duplicate(
    user: str, broker: str, epic: str, kind: str, params: dict[str, Any], *, skip_id: str | None = None,
) -> None:
    """Two alerts on the same (broker, epic, kind) that watch the same thing
    the same way would fire together forever: same `sig()` (the fields each
    kind's own firing logic reads - level/indicator/line geometry, condition,
    trigger) is a duplicate regardless of message/notify/expiry, which don't
    affect what fires. `skip_id` excludes the row a PATCH is editing, so
    saving an alert's own unchanged params never 409s against itself."""
    sig = _sig(kind, params)
    existing = await ALERT_STORE.list_user(user)
    for row in existing:
        if row["id"] == skip_id or row.get("action"):
            continue
        if row["broker"] == broker and row["epic"] == epic and row["kind"] == kind:
            if _sig(kind, row["params"]) == sig:
                raise HTTPException(409, "An identical alert already exists")


async def _check_line_ref(broker: str, epic: str, params: dict[str, Any]) -> None:
    """A `line` alert's reference bar must be one the server holds (closed or
    forming): chart and server bars can disagree (offset grids, lag), and a
    guessed bar would put the alert on the wrong level."""
    try:
        bars, degraded = await deps.load_alert_bars(broker, epic, params["timeframe"], "mid", 10)
    except Exception:
        bars, degraded = [], True
    if degraded or not bars:
        raise HTTPException(503, "Couldn't load bars to check this line; try again")
    if params["tRef"] not in {candle_ms(b) for b in bars}:
        raise HTTPException(422, "Chart and server bars disagree; reload the chart")


async def _rebase_line_ref(broker: str, epic: str, params: dict[str, Any]) -> dict[str, Any]:
    """A re-armed `line` alert's tRef is a server bar from when it was set,
    often far older than the 10 bars `_check_line_ref` loads. Roll tRef/pRef
    forward to the newest server bar, as the engine's rebase does."""
    t_ref = int(params["tRef"])
    period_ms = _tf.seconds(params["timeframe"]) * 1000
    count = min(LINE_RESCUE_MAX_BARS, max(10, (int(time.time() * 1000) - t_ref) // period_ms + 50))
    try:
        bars, degraded = await deps.load_alert_bars(broker, epic, params["timeframe"], "mid", count)
    except Exception:
        bars, degraded = [], True
    if degraded or not bars:
        raise HTTPException(503, "Couldn't load bars to check this line; try again")
    times = [candle_ms(b) for b in bars]
    if t_ref not in times:
        raise HTTPException(422, "the line is too far back; set the alert again")
    n = len(times) - 1 - times.index(t_ref)
    return {**params, "tRef": times[-1],
            "pRef": line_level(params["pRef"], params["slope"], n, params.get("log") is True)}


async def _check_position(account: str, epic: str, params: dict[str, Any]) -> None:
    """The deal must exist now, on this epic, with a level on the watched side
    (and not a trailing stop on the SL side)."""
    try:
        snap = await POSITION_WATCH.snapshot(account, params["dealId"])
    except Exception:
        log.warning("position alert: snapshot failed for %s", account, exc_info=True)
        raise HTTPException(503, "Couldn't reach the broker; try again") from None
    if snap is None or snap.epic != epic:
        raise HTTPException(422, "position_not_found")
    side = params["side"]
    if (snap.sl if side == "sl" else snap.tp) is None:
        raise HTTPException(422, "no_level")
    if side == "sl" and snap.trailing:
        raise HTTPException(422, "trailing_stop")


_MOVE_NOTIFY = {"toast": True, "browser": False, "sound": False, "push": True, "telegram": True}
_FIELD_WORD = {"sl": "SL", "tp": "TP"}


async def _check_move_duplicate(user: str, action: dict, *, skip_id: str | None = None) -> None:
    """One move rule per (account, deal, field), whatever its trigger."""
    sig = action_sig(action)
    for row in await ALERT_STORE.list_user(user):
        stored = row.get("action")
        if row["id"] != skip_id and stored and action_sig(stored) == sig:
            raise HTTPException(
                409, f"A move rule for this position's {_FIELD_WORD[action['field']]} already exists")


async def _check_move_position(epic: str, action: dict) -> None:
    """The deal must exist now, on this epic; the server owns `direction`."""
    try:
        snap = await POSITION_WATCH.snapshot(action["account"], action["dealId"])
    except Exception:
        log.warning("move rule: snapshot failed for %s", action["account"], exc_info=True)
        raise HTTPException(503, "Couldn't reach the broker; try again") from None
    if snap is None or snap.epic != epic or snap.side not in DIRECTIONS:
        raise HTTPException(422, "position_not_found")
    if action["field"] == "sl" and snap.trailing:
        raise HTTPException(422, "trailing_stop")
    action["direction"] = snap.side


def _validate_move_action(action: dict) -> None:
    try:
        validate_action(action)
    except ValueError as e:
        raise HTTPException(422, str(e)) from None


class CreateAlertBody(BaseModel):
    id: str
    broker: str
    epic: str
    kind: str
    params: dict[str, Any]
    message: str = ""
    expires_at: int | None = None
    notify: dict[str, bool] | None = None
    precision: int = 2
    action: dict[str, Any] | None = None


class PatchAlertBody(BaseModel):
    params: dict[str, Any] | None = None
    message: str | None = None
    expires_at: int | None = None
    notify: dict[str, bool] | None = None
    precision: int | None = None
    action: dict[str, Any] | None = None


class TriggeredSeenBody(BaseModel):
    time: int


class PushSubscribeBody(BaseModel):
    endpoint: str
    keys: dict[str, str]


class PushUnsubscribeBody(BaseModel):
    endpoint: str


class FcmTokenBody(BaseModel):
    token: str = Field(min_length=1, max_length=4096)


class DescribeBody(BaseModel):
    broker: str
    epic: str
    timeframe: str
    instance: dict[str, Any] | None = None
    alertId: str | None = None


async def _notify(
    request: Request, row: dict | None, alert_id: str, broker: str, epic: str, origin: str, kind: str,
) -> None:
    user = current_user(request)
    MOVE_RULES.on_alert_changed(user, row, alert_id)
    # Account alerts belong to the monitor; the price engine must never see them.
    if kind == "account":
        ACCOUNT_MONITOR.on_alert_changed(user, row, alert_id)
    elif kind == "position":
        POSITION_WATCH.on_alert_changed(user, row, alert_id)
    else:
        ALERT_ENGINE.on_alert_changed(user, row, alert_id)
    await broadcast_to_user(
        user, {"key": "__alerts__:changed", "value": {"broker": broker, "epic": epic, "origin": origin}}
    )


@router.get("/api/alerts")
async def list_alerts(request: Request) -> dict[str, Any]:
    user = current_user(request)
    rows = await ALERT_STORE.list_user(user)
    statuses = ALERT_ENGINE.statuses(user)
    for r in rows:
        st = statuses.get(r["id"])
        if st is None and r.get("kind") in ("indicator", "line"):
            st = "waiting_for_data"  # not registered with the engine yet
        if st is not None:
            r["status"] = st
    acct = ACCOUNT_MONITOR.statuses(user)
    for r in rows:
        if r.get("kind") == "account":
            r.update(acct.get(r["id"], {"current": None, "firedTiers": [], "monitored": False,
                                        "unmonitoredReason": "not started"}))
    for r in rows:
        if r.get("kind") == "position":
            r.update(POSITION_WATCH.status(user, r["id"]))
    return {"alerts": [_decorate(r) for r in rows]}


@router.post("/api/alerts")
async def create_alert(request: Request, body: CreateAlertBody, origin: str = Query("")) -> dict[str, Any]:
    _validate_id(body.id)
    _validate_kind(body.kind)
    if body.kind in ("account", "position") or body.action is not None:
        deps.require_admin(request)
    action = dict(body.action) if body.action is not None else None
    params = body.params
    if action is not None:
        if body.kind not in KINDS:
            raise HTTPException(422, "move_kind")
        _validate_move_action(action)
        if action["account"].split(":")[0] != body.broker:
            raise HTTPException(422, "account_broker_mismatch")
        if body.expires_at is not None:
            raise HTTPException(422, "move_no_expiry")
        params = {**params, "trigger": "once"}
    _validate_params(body.kind, params, body.broker)
    _validate_precision(body.precision)
    _validate_expires_at(body.expires_at)
    user = current_user(request)
    if action is None:
        await _check_duplicate(user, body.broker, body.epic, body.kind, params)
    else:
        await _check_move_duplicate(user, action)
    if body.kind == "line":
        await _check_line_ref(body.broker, body.epic, params)
    if body.kind == "position":
        await _check_position(body.broker, body.epic, params)
    if action is not None:
        await _check_move_position(body.epic, action)

    notify = dict(_MOVE_NOTIFY) if action is not None else {ch: True for ch in _NOTIFY_CHANNELS}
    if body.notify:
        notify.update(body.notify)

    now = int(time.time() * 1000)
    row = {
        "id": body.id,
        "broker": body.broker,
        "epic": body.epic,
        "kind": body.kind,
        "params": params,
        "message": body.message,
        "expires_at": body.expires_at,
        "notify": notify,
        "precision": body.precision,
        "active": 1,
        "created_at": now,
        "updated_at": now,
        "action": action,
    }
    try:
        saved = await ALERT_STORE.create(user, row)
    except ValueError:
        raise HTTPException(409, f"alert id already exists: {body.id}") from None

    await _notify(request, saved, saved["id"], saved["broker"], saved["epic"], origin, saved["kind"])
    return _decorate(saved)


@router.get("/api/alerts/triggered")
async def get_triggered(request: Request) -> dict[str, Any]:
    user = current_user(request)
    entries = await ALERT_STORE.list_triggered(user)
    for e in entries:
        raw = e.pop("alert_json", None)
        try:
            e["alert"] = json.loads(raw) if raw else None
        except ValueError:
            e["alert"] = None
        a = e["alert"]
        if isinstance(a, dict) and a.get("kind") == "indicator" and isinstance(a.get("params"), dict):
            try:
                a["params"] = upgrade_params(a["params"])
                a["label"] = INDICATOR.label(a["params"])
                a["whole"] = INDICATOR.whole(a["params"])
            except (KeyError, TypeError, ValueError):
                pass
    seen_raw = await ALERT_STORE.get_meta(user, "triggered_seen")
    seen = int(seen_raw) if seen_raw is not None else 0
    return {"entries": entries, "seen": seen}


@router.get("/api/alerts/account-metrics")
async def account_metrics_route(request: Request, account: str = Query(...)) -> dict[str, Any]:
    """The server's current figures for the create dialog: the value the
    monitor will actually judge, which can differ from the dock's estimate."""
    deps.require_admin(request)
    _check_account(account)
    metrics = await ACCOUNT_MONITOR.metrics_for(account)
    status = ACCOUNT_MONITOR.account_status(account)
    return {"account": account, "monitored": status["monitored"],
            "unmonitoredReason": status["unmonitoredReason"], "metrics": metrics}


@router.post("/api/alerts/triggered/seen", status_code=204)
async def set_triggered_seen(request: Request, body: TriggeredSeenBody) -> None:
    user = current_user(request)
    await ALERT_STORE.set_meta(user, "triggered_seen", str(body.time))


@router.delete("/api/alerts/triggered", status_code=204)
async def clear_triggered(request: Request) -> None:
    user = current_user(request)
    await ALERT_STORE.clear_triggered(user)


@router.post("/api/alerts/{alert_id}/rearm")
async def rearm_alert(request: Request, alert_id: str, origin: str = Query("")) -> dict[str, Any]:
    """Re-create a fired `once` alert from its newest History entry, same id
    and settings, through the checks create runs (the chart's gray bell)."""
    user = current_user(request)
    row = await ALERT_STORE.latest_triggered_alert(user, alert_id)
    if row is None:
        raise HTTPException(404, "not_in_history")
    kind = row.get("kind", "price_level")
    params = row.get("params")
    if row.get("action"):
        raise HTTPException(422, "not_rearmable")
    if kind not in ("price_level", "indicator", "line") or not isinstance(params, dict) \
            or params.get("trigger") != "once":
        raise HTTPException(422, "not_rearmable")
    expires_at = row.get("expires_at")
    if expires_at is not None and expires_at <= int(time.time() * 1000):
        raise HTTPException(422, "expired: the alert's expiry has passed")
    if kind == "indicator":
        try:
            params = upgrade_params(params)
        except (KeyError, TypeError, ValueError):
            raise HTTPException(422, "cannot_upgrade") from None
    broker, epic = row["broker"], row["epic"]
    _validate_params(kind, params, broker)
    await _check_duplicate(user, broker, epic, kind, params)
    if kind == "line":
        params = await _rebase_line_ref(broker, epic, params)
    now = int(time.time() * 1000)
    new_row = {**row, "id": alert_id, "kind": kind, "params": params, "active": 1,
               "created_at": now, "updated_at": now}
    for k in ("status", "label", "current"):
        new_row.pop(k, None)
    try:
        saved = await ALERT_STORE.create(user, new_row)
    except ValueError:
        raise HTTPException(409, f"alert id already exists: {alert_id}") from None
    await _notify(request, saved, saved["id"], broker, epic, origin, kind)
    return _decorate(saved)


@router.post("/api/alerts/telegram/link")
async def telegram_link(request: Request) -> dict[str, Any]:
    if not TELEGRAM.enabled:
        raise HTTPException(503, "telegram bot not configured")
    user = current_user(request)
    code = TELEGRAM.new_link_code(user)
    username = await TELEGRAM.bot_username()
    return {"url": f"https://t.me/{username}?start={code}"}


@router.get("/api/alerts/telegram")
async def telegram_status(request: Request) -> dict[str, Any]:
    user = current_user(request)
    chat_id = await ALERT_STORE.get_telegram(user)
    return {"linked": chat_id is not None, "enabled": TELEGRAM.enabled}


@router.delete("/api/alerts/telegram", status_code=204)
async def telegram_unlink(request: Request) -> None:
    user = current_user(request)
    await ALERT_STORE.delete_telegram(user)


@router.post("/api/alerts/telegram/test", status_code=204)
async def telegram_test(request: Request) -> None:
    user = current_user(request)
    chat_id = await ALERT_STORE.get_telegram(user)
    if chat_id is None:
        raise HTTPException(404, "telegram not linked")
    await TELEGRAM.send(chat_id, "🔔 Test alert from Chartkar")


@router.get("/api/alerts/push/vapid")
async def push_vapid(request: Request) -> dict[str, Any]:
    current_user(request)
    return {"key": await PUSH.vapid_public()}


@router.post("/api/alerts/push/subscribe", status_code=204)
async def push_subscribe(request: Request, body: PushSubscribeBody) -> None:
    user = current_user(request)
    await ALERT_STORE.add_push_sub(user, body.endpoint, body.keys)


@router.delete("/api/alerts/push/subscribe", status_code=204)
async def push_unsubscribe(request: Request, body: PushUnsubscribeBody) -> None:
    user = current_user(request)
    await ALERT_STORE.delete_push_sub(user, body.endpoint)


@router.post("/api/alerts/fcm/register", status_code=204)
async def fcm_register(request: Request, body: FcmTokenBody) -> None:
    """The Android app's FCM device token, sent by the page once signed in."""
    user = current_user(request)
    await ALERT_STORE.add_fcm_token(user, body.token)


@router.delete("/api/alerts/fcm/register", status_code=204)
async def fcm_unregister(request: Request, body: FcmTokenBody) -> None:
    user = current_user(request)
    await ALERT_STORE.delete_fcm_token(user, body.token)


def _position_removal():
    """The Remove SL/TP flow Telegram uses (same single-use token from the
    fire, same safety checks, same dealing gate). Imported lazily: the hooks
    module reaches into the engine and broker layers."""
    from chartkar.api.alert_hooks import position_removal

    return position_removal()


@router.get("/api/alerts/position-removal/{token}")
async def position_removal_question(request: Request, token: str) -> dict[str, Any]:
    """The confirm question for an app notification's Remove button. Never
    consumes the token."""
    from chartkar.core.telegram_notify import RemovalRefused

    user = current_user(request)
    try:
        question = await _position_removal().describe(user, token)
    except RemovalRefused as refused:
        raise HTTPException(403, str(refused)) from None
    if question is None:
        raise HTTPException(404, "This warning was already used or has expired")
    return {"question": question}


@router.post("/api/alerts/position-removal/{token}")
async def position_removal_confirm(request: Request, token: str) -> dict[str, Any]:
    """The Yes: removes the level after every safety check, consuming the
    token, and answers with the outcome text."""
    user = current_user(request)
    return {"answer": await _position_removal().remove(user, token)}


@router.get("/api/alerts/indicators")
async def alertable_indicators() -> dict[str, Any]:
    return {"types": sorted(ALERT_SPECS)}


@router.post("/api/alerts/describe")
async def describe_alert(request: Request, body: DescribeBody) -> dict[str, Any]:
    user = current_user(request)
    if body.alertId is not None:
        rows = await ALERT_STORE.list_user(user)
        row = next((r for r in rows if r["id"] == body.alertId and r.get("kind") == "indicator"), None)
        if row is None:
            raise HTTPException(404, f"alert not found: {body.alertId}")
        p = upgrade_params(row["params"])
        type_ = p["type"]
        cfg = config_of(type_, json.dumps(p["config"], sort_keys=True, allow_nan=False))
        timeframe = p["timeframe"]
    elif body.instance is not None:
        type_ = body.instance.get("type")
        if type_ not in ALERT_SPECS:
            raise HTTPException(422, f"{type_!r} is not alertable")
        cfg = SERIES_INDICATORS[type_].parse_config(body.instance.get("calcParams"), body.instance.get("extendData"))
        timeframe = SERIES_INDICATORS[type_].timeframe(cfg) or body.timeframe
    else:
        raise HTTPException(422, "instance or alertId is required")
    alert = ALERT_SPECS[type_]
    refusal = INDICATOR.refusal_for(type_, cfg, timeframe)
    outs = alert.outputs(cfg)
    last: dict[str, float | None] = {}
    if refusal is None:
        try:
            canon = _tf.canonicalize(timeframe)
            keys = {name: IndicatorKey(type_, config_json(cfg), name, resolution_seconds(canon) / 3600.0) for name in outs}
            got = await ALERT_ENGINE.peek_values(user, body.broker, body.epic, canon, list(keys.values()))
            last = {name: got.get(k) for name, k in keys.items()}
            timeframe = canon
        except Exception:  # a prefill is best effort; the dialog still opens
            log.warning("describe: values failed for %s %s", body.broker, body.epic, exc_info=True)
    return {
        "type": type_,
        "timeframe": timeframe,
        "outputs": [
            {"name": n, "label": alert.label(cfg, n), "kind": o.kind, "priceScale": o.price_scale, "priceOnly": o.price_only}
            for n, o in outs.items()
        ],
        "lastValues": last,
        "needsVolume": alert.needs_volume(cfg),
        "refusal": refusal,
    }


# The fixed-path /api/alerts/triggered*, /api/alerts/telegram*,
# /api/alerts/push*, /api/alerts/fcm*, /api/alerts/position-removal*,
# /api/alerts/indicators and /api/alerts/describe routes
# above must be registered BEFORE these {alert_id} routes — FastAPI matches
# path operations in registration order, and a {alert_id} route would
# otherwise swallow "triggered"/"telegram"/"push"/"indicators"/"describe" as
# an id.


_LINE_GEOMETRY = frozenset({"tRef", "pRef", "slope", "log", "anchors"})


@router.patch("/api/alerts/{alert_id}")
async def patch_alert(
    request: Request, alert_id: str, body: PatchAlertBody, origin: str = Query("")
) -> dict[str, Any]:
    user = current_user(request)
    # Drop explicit nulls for every field except expires_at (where null is
    # meaningful: "clear the expiry"). params/message/notify/precision map to
    # NOT NULL columns — passing None through to AlertStore.update would
    # store the literal string "null" (params/notify, via json.dumps(None))
    # or trip a sqlite IntegrityError (message/precision) — either way an
    # uncaught 500, plus a stored params=None that later crashes the engine's
    # per-alert evaluation (kind.sig(params) and friends) on the next tick.
    patch = {
        k: v for k, v in body.model_dump(exclude_unset=True).items()
        if v is not None or k == "expires_at"
    }
    existing = await ALERT_STORE.list_user(user)
    current = next((r for r in existing if r["id"] == alert_id), None)
    if current is None:
        raise HTTPException(404, f"alert not found: {alert_id}")
    move = bool(current.get("action"))
    if current.get("kind") in ("account", "position") or move:
        deps.require_admin(request)
    if "action" in patch:
        if not move:
            raise HTTPException(422, "action_locked")
        stored = current["action"]
        if any(k != "target" and v != stored.get(k) for k, v in patch["action"].items()):
            raise HTTPException(422, "action_locked")
        merged_action = {**stored, **patch["action"]}
        _validate_move_action(merged_action)
        patch["action"] = merged_action
    if move and patch.get("expires_at") is not None:
        raise HTTPException(422, "move_no_expiry")
    if "params" in patch:
        if current.get("kind") == "position" and any(
            k in patch["params"] and patch["params"][k] != current["params"].get(k) for k in ("dealId", "side")
        ):
            raise HTTPException(422, "A position alert's deal and side can't be changed")
        if current.get("kind") == "line" and _LINE_GEOMETRY.intersection(patch["params"]):
            # The line is frozen at creation and tRef/pRef belong to the
            # server (the engine's rebase writes through AlertStore.update
            # directly, never this route).
            raise HTTPException(422, "A line alert's geometry can't be changed")
        merged = {**current["params"], **patch["params"]}
        if move:
            merged["trigger"] = "once"
        if current.get("kind") == "indicator" and "output" not in patch["params"]:
            carry_output(current["params"], merged)
        _validate_params(current["kind"], merged, current["broker"])
        if not move:
            await _check_duplicate(
                user, current["broker"], current["epic"], current["kind"], merged, skip_id=alert_id)
        patch["params"] = merged
    if "precision" in patch:
        _validate_precision(patch["precision"])
    if "expires_at" in patch:
        _validate_expires_at(patch["expires_at"])

    saved = await ALERT_STORE.update(user, alert_id, patch)
    if saved is None:
        raise HTTPException(404, f"alert not found: {alert_id}")

    await _notify(request, saved, saved["id"], saved["broker"], saved["epic"], origin, saved["kind"])
    return _decorate(saved)


@router.delete("/api/alerts/{alert_id}", status_code=204)
async def delete_alert(request: Request, alert_id: str, origin: str = Query("")) -> None:
    user = current_user(request)
    # Fetch the row first (for broker/epic in the notify/broadcast payload)
    # before it's gone.
    existing = await ALERT_STORE.list_user(user)
    row = next((r for r in existing if r["id"] == alert_id), None)
    if row is None:
        raise HTTPException(404, f"alert not found: {alert_id}")

    deleted = await ALERT_STORE.delete(user, alert_id)
    if not deleted:
        raise HTTPException(404, f"alert not found: {alert_id}")

    await _notify(request, None, alert_id, row["broker"], row["epic"], origin, row["kind"])
