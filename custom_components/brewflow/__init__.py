"""BrewFlow — Fermentation schedule controller for Home Assistant."""
from __future__ import annotations

import asyncio
import json
import logging
import uuid
from datetime import datetime, timedelta, timezone
from typing import Any

import aiohttp
import voluptuous as vol
from homeassistant.core import HomeAssistant, ServiceCall, ServiceResponse, SupportsResponse
from homeassistant.exceptions import HomeAssistantError
from homeassistant.helpers import config_validation as cv
from homeassistant.helpers.aiohttp_client import async_get_clientsession
from homeassistant.helpers.event import async_track_point_in_utc_time
from homeassistant.helpers.storage import Store

_LOGGER = logging.getLogger(__name__)

DOMAIN = "brewflow"
STORAGE_VERSION = 1
STORE_SCHEDULES = f"{DOMAIN}_schedules"
STORE_RUNS = f"{DOMAIN}_runs"
STORE_CONFIG = f"{DOMAIN}_config"
STORE_STATE = f"{DOMAIN}_state"
STORE_BREWDAY = f"{DOMAIN}_brewday"

BREWFATHER_API = "https://api.brewfather.app/v2"
# Batch fields the Brewfather API lets us PATCH (v2 "Update Batch").
BREWFATHER_FIELDS = {
    "status",
    "measuredMashPh",
    "measuredBoilSize",
    "measuredFirstWortGravity",
    "measuredPreBoilGravity",
    "measuredPostBoilGravity",
    "measuredKettleSize",
    "measuredOg",
    "measuredFermenterTopUp",
    "measuredBatchSize",
    "measuredFg",
    "measuredBottlingSize",
    "carbonationTemp",
}
BREWFATHER_STATUSES = ["Planning", "Brewing", "Fermenting", "Conditioning", "Completed", "Archived"]

# Where a tapped phone notification opens.
PAGE_URL = "/local/brewflow/index.html"
# Alerts further ahead than this are ignored (a brew day is one day).
MAX_ALERT_AHEAD = timedelta(days=3)

DEFAULT_CONFIG = {
    "climate_entity": "",
    "notify_target": "",
    "brewfather_user_id": "",
    "brewfather_api_key": "",
    # Any HA temperature sensors for the BrewZilla (e.g. from a RAPT integration).
    "brewzilla_temp_entity": "",
    "brewzilla_target_entity": "",
}

DEFAULT_BREWDAY = {"active": False, "data": {}, "alerts": []}

DEFAULT_STATE = {
    "active": False,
    "schedule_id": None,
    "schedule_name": "",
    "step": 0,
    "total_steps": 0,
    "step_label": "",
    "step_target_temp": None,
    "step_duration_hours": None,
    "step_manual": False,
    "started_at": None,
    "step_entered_at": None,
    "paused": False,
    "paused_at": None,
}


# ── Setup ─────────────────────────────────────────────────────

async def async_setup(hass: HomeAssistant, config: dict) -> bool:
    """Set up the BrewFlow component."""

    # Initialise stores
    store_schedules = Store(hass, STORAGE_VERSION, STORE_SCHEDULES)
    store_runs = Store(hass, STORAGE_VERSION, STORE_RUNS)
    store_config = Store(hass, STORAGE_VERSION, STORE_CONFIG)
    store_state = Store(hass, STORAGE_VERSION, STORE_STATE)
    store_brewday = Store(hass, STORAGE_VERSION, STORE_BREWDAY)

    # Load persisted data
    schedules: dict = await store_schedules.async_load() or {}
    runs: dict = await store_runs.async_load() or {}
    bf_config: dict = await store_config.async_load() or dict(DEFAULT_CONFIG)
    bf_state: dict = await store_state.async_load() or dict(DEFAULT_STATE)
    brewday: dict = await store_brewday.async_load() or dict(DEFAULT_BREWDAY)
    for key, value in DEFAULT_CONFIG.items():
        bf_config.setdefault(key, value)

    # Store everything in hass.data
    hass.data[DOMAIN] = {
        "store_schedules": store_schedules,
        "store_runs": store_runs,
        "store_config": store_config,
        "store_state": store_state,
        "store_brewday": store_brewday,
        "schedules": schedules,
        "runs": runs,
        "config": bf_config,
        "state": bf_state,
        "brewday": brewday,
        "alert_unsubs": [],
    }

    # Publish initial state entities
    _publish_state(hass)
    _publish_brewday(hass)
    _schedule_alerts(hass)

    # ── Helpers ────────────────────────────────────────────────

    def _data() -> dict:
        return hass.data[DOMAIN]

    async def _save_schedules() -> None:
        await _data()["store_schedules"].async_save(_data()["schedules"])

    async def _save_runs() -> None:
        await _data()["store_runs"].async_save(_data()["runs"])

    async def _save_config() -> None:
        await _data()["store_config"].async_save(_data()["config"])

    async def _save_state() -> None:
        await _data()["store_state"].async_save(_data()["state"])

    # ── Service: set_config ────────────────────────────────────

    async def handle_set_config(call: ServiceCall) -> None:
        cfg = _data()["config"]
        if "climate_entity" in call.data:
            cfg["climate_entity"] = call.data["climate_entity"]
        if "notify_target" in call.data:
            cfg["notify_target"] = call.data["notify_target"]
        if "brewfather_user_id" in call.data:
            cfg["brewfather_user_id"] = call.data["brewfather_user_id"].strip()
        if "brewfather_api_key" in call.data:
            cfg["brewfather_api_key"] = call.data["brewfather_api_key"].strip()
        for key in ("brewzilla_temp_entity", "brewzilla_target_entity"):
            if key in call.data:
                cfg[key] = call.data[key].strip()
        await _save_config()
        _publish_state(hass)
        _LOGGER.info("BrewFlow: config updated")

    # ── Service: save_schedule ─────────────────────────────────

    async def handle_save_schedule(call: ServiceCall) -> None:
        schedule = dict(call.data["schedule"])
        if not schedule.get("id"):
            schedule["id"] = str(uuid.uuid4())
        now = datetime.now(timezone.utc).isoformat()
        schedule["updated_at"] = now
        if not schedule.get("created_at"):
            schedule["created_at"] = now

        _data()["schedules"][schedule["id"]] = schedule
        await _save_schedules()

        hass.bus.async_fire(f"{DOMAIN}_schedule_saved", {
            "schedule_id": schedule["id"],
            "name": schedule.get("name", ""),
        })
        # Refresh list
        await handle_list_schedules(None)
        _LOGGER.info("BrewFlow: saved schedule %s", schedule.get("name"))

    # ── Service: list_schedules ────────────────────────────────

    async def handle_list_schedules(call) -> None:
        schedules = _data()["schedules"]
        summary = [
            {
                "id": s.get("id"),
                "name": s.get("name", ""),
                "yeast": s.get("yeast", ""),
                "batch_size_litres": s.get("batch_size_litres"),
                "original_gravity": s.get("original_gravity"),
                "target_gravity": s.get("target_gravity"),
                "step_count": len(s.get("steps", [])),
                "created_at": s.get("created_at", ""),
                "updated_at": s.get("updated_at", ""),
            }
            for s in sorted(schedules.values(), key=lambda x: x.get("created_at", ""))
        ]
        hass.bus.async_fire(f"{DOMAIN}_schedules_listed", {"schedules": summary})

    # ── Service: get_schedule ──────────────────────────────────

    async def handle_get_schedule(call: ServiceCall) -> None:
        schedule_id = call.data["schedule_id"]
        schedule = _data()["schedules"].get(schedule_id)
        if schedule:
            hass.bus.async_fire(f"{DOMAIN}_schedule_loaded", {
                "schedule": schedule,
                "schedule_id": schedule_id,
            })
        else:
            _LOGGER.warning("BrewFlow: schedule %s not found", schedule_id)

    # ── Service: delete_schedule ───────────────────────────────

    async def handle_delete_schedule(call: ServiceCall) -> None:
        schedule_id = call.data["schedule_id"]
        if schedule_id in _data()["schedules"]:
            del _data()["schedules"][schedule_id]
            await _save_schedules()
            hass.bus.async_fire(f"{DOMAIN}_schedule_deleted", {"schedule_id": schedule_id})
            await handle_list_schedules(None)
            _LOGGER.info("BrewFlow: deleted schedule %s", schedule_id)

    # ── Service: launch ────────────────────────────────────────

    async def handle_launch(call: ServiceCall) -> None:
        schedule_id = call.data["schedule_id"]
        schedule = _data()["schedules"].get(schedule_id)
        if not schedule:
            _LOGGER.error("BrewFlow: schedule %s not found", schedule_id)
            return

        steps = schedule.get("steps", [])
        if not steps:
            _LOGGER.warning("BrewFlow: schedule %s has no steps", schedule_id)
            return

        now = datetime.now(timezone.utc).isoformat()
        first_step = steps[0]

        # Create run record
        run_id = str(uuid.uuid4())
        run = {
            "id": run_id,
            "schedule_id": schedule_id,
            "schedule_name": schedule.get("name", ""),
            "batch_size_litres": schedule.get("batch_size_litres"),
            "original_gravity": schedule.get("original_gravity"),
            "target_gravity": schedule.get("target_gravity"),
            "started_at": now,
            "completed_at": None,
            "status": "active",
            "current_step_index": 1,
            "step_log": [{
                "step_index": 1,
                "label": first_step.get("label", ""),
                "entered_at": now,
                "exited_at": None,
                "advance_method": None,
                "temperature_set": first_step.get("temperature"),
                "notes": "",
            }]
        }
        _data()["runs"][run_id] = run
        await _save_runs()

        # Update active state
        new_state = {
            "active": True,
            "schedule_id": schedule_id,
            "schedule_name": schedule.get("name", ""),
            "run_id": run_id,
            "step": 1,
            "total_steps": len(steps),
            "step_label": first_step.get("label", ""),
            "step_target_temp": first_step.get("temperature"),
            "step_duration_hours": first_step.get("duration_hours"),
            "step_manual": first_step.get("manual_advance_only", False),
            "started_at": now,
            "step_entered_at": now,
        }
        _data()["state"] = new_state
        await _save_state()
        _publish_state(hass)

        # Apply first step
        await _apply_step(hass, schedule, 1, first_step)
        _LOGGER.info("BrewFlow: launched %s", schedule.get("name"))

    # ── Service: advance ───────────────────────────────────────

    async def handle_advance(call: ServiceCall) -> None:
        advance_method = call.data.get("advance_method", "manual")
        state = _data()["state"]

        if not state.get("active"):
            _LOGGER.warning("BrewFlow: advance called with no active run")
            return

        schedule_id = state["schedule_id"]
        schedule = _data()["schedules"].get(schedule_id)
        if not schedule:
            _LOGGER.error("BrewFlow: active schedule %s not found", schedule_id)
            return

        steps = schedule.get("steps", [])
        current_step = state["step"]
        next_step = current_step + 1
        now = datetime.now(timezone.utc).isoformat()

        # Update run log
        run_id = state.get("run_id")
        if run_id and run_id in _data()["runs"]:
            run = _data()["runs"][run_id]
            for entry in run["step_log"]:
                if entry["step_index"] == current_step and entry["exited_at"] is None:
                    entry["exited_at"] = now
                    entry["advance_method"] = advance_method
                    break
            if next_step <= len(steps):
                next_step_data = steps[next_step - 1]
                run["step_log"].append({
                    "step_index": next_step,
                    "label": next_step_data.get("label", ""),
                    "entered_at": now,
                    "exited_at": None,
                    "advance_method": None,
                    "temperature_set": next_step_data.get("temperature"),
                    "notes": "",
                })
                run["current_step_index"] = next_step
            await _save_runs()

        # Check if schedule is complete
        if next_step > len(steps):
            await _complete_run(hass, schedule)
            return

        next_step_data = steps[next_step - 1]

        # Update state
        new_state = {
            **state,
            "step": next_step,
            "step_label": next_step_data.get("label", ""),
            "step_target_temp": next_step_data.get("temperature"),
            "step_duration_hours": next_step_data.get("duration_hours"),
            "step_manual": next_step_data.get("manual_advance_only", False),
            "step_entered_at": now,
        }
        _data()["state"] = new_state
        await _save_state()
        _publish_state(hass)

        # Apply step
        await _apply_step(hass, schedule, next_step, next_step_data)

    # ── Service: stop ──────────────────────────────────────────

    async def handle_stop(call: ServiceCall) -> None:
        state = _data()["state"]
        schedule_name = state.get("schedule_name", "")
        run_id = state.get("run_id")

        # Close run log
        if run_id and run_id in _data()["runs"]:
            run = _data()["runs"][run_id]
            now = datetime.now(timezone.utc).isoformat()
            run["status"] = "stopped"
            run["completed_at"] = now
            for entry in run["step_log"]:
                if entry["exited_at"] is None:
                    entry["exited_at"] = now
                    entry["advance_method"] = "stopped"
            await _save_runs()

        # Reset state
        new_state = dict(DEFAULT_STATE)
        _data()["state"] = new_state
        await _save_state()
        _publish_state(hass)

        # Notify
        cfg = _data()["config"]
        await _notify(hass, cfg,
            title="🍺 BrewFlow: schedule stopped",
            message=f"{schedule_name} has been stopped."
        )
        _LOGGER.info("BrewFlow: stopped")

    # ── Service: check_timer ───────────────────────────────────

    async def handle_check_timer(call: ServiceCall) -> None:
        state = _data()["state"]
        if not state.get("active"):
            return
        if state.get("step_manual") or state.get("paused"):
            return

        duration_hours = state.get("step_duration_hours")
        step_entered_at = state.get("step_entered_at")

        if not duration_hours or not step_entered_at:
            return

        try:
            entered = datetime.fromisoformat(step_entered_at)
            if entered.tzinfo is None:
                entered = entered.replace(tzinfo=timezone.utc)
        except Exception:
            return

        elapsed = (datetime.now(timezone.utc) - entered).total_seconds() / 3600
        if elapsed >= float(duration_hours):
            _LOGGER.info("BrewFlow: auto-advancing after %.1fh", elapsed)
            fake_call = type('Call', (), {'data': {'advance_method': 'automatic'}})()
            await handle_advance(fake_call)

    # ── Service: pause / resume ────────────────────────────────
    # Pausing holds a timed step: it won't auto-advance, and on resume the
    # paused time is added back so the step still gets its full duration.

    async def handle_pause(call: ServiceCall) -> None:
        state = _data()["state"]
        if not state.get("active") or state.get("paused"):
            return
        state["paused"] = True
        state["paused_at"] = datetime.now(timezone.utc).isoformat()
        await _save_state()
        _publish_state(hass)

    async def handle_resume(call: ServiceCall) -> None:
        state = _data()["state"]
        if not state.get("paused"):
            return
        try:
            paused_at = datetime.fromisoformat(state["paused_at"])
            entered = datetime.fromisoformat(state["step_entered_at"])
            state["step_entered_at"] = (
                entered + (datetime.now(timezone.utc) - paused_at)
            ).isoformat()
        except (KeyError, TypeError, ValueError):
            pass
        state["paused"] = False
        state["paused_at"] = None
        await _save_state()
        _publish_state(hass)

    # ── Service: brewday_save / brewday_clear ──────────────────
    # The brew page owns brew-day logic; HA keeps its state (so every
    # device sees the same thing) and sends the timed phone alerts.

    async def handle_brewday_save(call: ServiceCall) -> None:
        brewday = {
            "active": True,
            "data": dict(call.data.get("data", {})),
            "alerts": list(call.data.get("alerts", [])),
            "saved_at": datetime.now(timezone.utc).isoformat(),
        }
        _data()["brewday"] = brewday
        await _data()["store_brewday"].async_save(brewday)
        _publish_brewday(hass)
        _schedule_alerts(hass)

    async def handle_brewday_clear(call: ServiceCall) -> None:
        _data()["brewday"] = dict(DEFAULT_BREWDAY)
        await _data()["store_brewday"].async_save(_data()["brewday"])
        _publish_brewday(hass)
        _schedule_alerts(hass)

    # ── Service: Brewfather ────────────────────────────────────

    async def handle_brewfather_batches(call: ServiceCall) -> ServiceResponse:
        statuses = call.data.get("statuses") or ["Planning", "Brewing", "Fermenting"]
        batches = []
        for status in statuses:
            result = await _brewfather(
                hass, "GET", "/batches", params={"status": status, "limit": 50}
            )
            for b in result or []:
                recipe = b.get("recipe") or {}
                batches.append({
                    "id": b.get("_id"),
                    "name": b.get("name") or recipe.get("name", ""),
                    "batch_no": b.get("batchNo"),
                    "status": b.get("status", status),
                    "brew_date": b.get("brewDate"),
                    "recipe": recipe.get("name", ""),
                })
        return {"batches": batches}

    async def handle_brewfather_update(call: ServiceCall) -> ServiceResponse:
        batch_id = call.data["batch_id"]
        fields = dict(call.data["fields"])
        unknown = set(fields) - BREWFATHER_FIELDS
        if unknown:
            raise HomeAssistantError(f"Brewfather can't update: {', '.join(sorted(unknown))}")
        if "status" in fields and fields["status"] not in BREWFATHER_STATUSES:
            raise HomeAssistantError(f"Unknown Brewfather status {fields['status']}")
        await _brewfather(hass, "PATCH", f"/batches/{batch_id}", json=fields)
        return {"ok": True, "batch_id": batch_id, "fields": fields}

    # ── Register services ──────────────────────────────────────

    async def handle_delete_run(call: ServiceCall) -> None:
        run_id = call.data["run_id"]
        if run_id in _data()["runs"]:
            del _data()["runs"][run_id]
            await _save_runs()
            hass.bus.async_fire(f"{DOMAIN}_run_deleted", {"run_id": run_id})
            await handle_list_runs(None)
            _LOGGER.info("BrewFlow: deleted run %s", run_id)

    async def handle_clear_state(call: ServiceCall) -> None:
        """Force-reset the active state. Use to recover from orphaned runs."""
        run_id = _data()["state"].get("run_id")
        if run_id and run_id in _data()["runs"]:
            run = _data()["runs"][run_id]
            now = datetime.now(timezone.utc).isoformat()
            run["status"] = "stopped"
            run["completed_at"] = now
            for entry in run["step_log"]:
                if entry["exited_at"] is None:
                    entry["exited_at"] = now
                    entry["advance_method"] = "force_reset"
            await _save_runs()
        new_state = dict(DEFAULT_STATE)
        _data()["state"] = new_state
        await _save_state()
        _publish_state(hass)
        _LOGGER.info("BrewFlow: state force-reset")

    async def handle_list_runs(call) -> None:
        runs = _data()["runs"]
        summary = sorted(
            [
                {
                    "id": r.get("id"),
                    "schedule_id": r.get("schedule_id"),
                    "schedule_name": r.get("schedule_name", ""),
                    "status": r.get("status", ""),
                    "started_at": r.get("started_at"),
                    "completed_at": r.get("completed_at"),
                    "original_gravity": r.get("original_gravity"),
                    "target_gravity": r.get("target_gravity"),
                    "batch_size_litres": r.get("batch_size_litres"),
                    "step_count": len(r.get("step_log", [])),
                    "step_log": r.get("step_log", []),
                }
                for r in runs.values()
            ],
            key=lambda x: x.get("started_at", ""),
            reverse=True,
        )
        hass.bus.async_fire(f"{DOMAIN}_runs_listed", {"runs": summary})

    hass.services.async_register(DOMAIN, "list_runs", handle_list_runs)
    hass.services.async_register(DOMAIN, "delete_run", handle_delete_run,
        schema=vol.Schema({vol.Required("run_id"): cv.string}))
    hass.services.async_register(DOMAIN, "clear_state", handle_clear_state)

    hass.services.async_register(DOMAIN, "set_config", handle_set_config,
        schema=vol.Schema({
            vol.Optional("climate_entity"): cv.string,
            vol.Optional("notify_target"): cv.string,
            vol.Optional("brewfather_user_id"): cv.string,
            vol.Optional("brewfather_api_key"): cv.string,
            vol.Optional("brewzilla_temp_entity"): cv.string,
            vol.Optional("brewzilla_target_entity"): cv.string,
        }))
    hass.services.async_register(DOMAIN, "save_schedule", handle_save_schedule,
        schema=vol.Schema({vol.Required("schedule"): dict}))
    hass.services.async_register(DOMAIN, "list_schedules", handle_list_schedules)
    hass.services.async_register(DOMAIN, "get_schedule", handle_get_schedule,
        schema=vol.Schema({vol.Required("schedule_id"): cv.string}))
    hass.services.async_register(DOMAIN, "delete_schedule", handle_delete_schedule,
        schema=vol.Schema({vol.Required("schedule_id"): cv.string}))
    hass.services.async_register(DOMAIN, "launch", handle_launch,
        schema=vol.Schema({vol.Required("schedule_id"): cv.string}))
    hass.services.async_register(DOMAIN, "advance", handle_advance,
        schema=vol.Schema({vol.Optional("advance_method", default="manual"): cv.string}))
    hass.services.async_register(DOMAIN, "stop", handle_stop)
    hass.services.async_register(DOMAIN, "check_timer", handle_check_timer)
    hass.services.async_register(DOMAIN, "pause", handle_pause)
    hass.services.async_register(DOMAIN, "resume", handle_resume)
    hass.services.async_register(DOMAIN, "brewday_save", handle_brewday_save,
        schema=vol.Schema({
            vol.Required("data"): dict,
            vol.Optional("alerts", default=list): [vol.Schema({
                vol.Required("at"): cv.string,
                vol.Required("title"): cv.string,
                vol.Required("message"): cv.string,
                vol.Optional("id"): cv.string,
            })],
        }))
    hass.services.async_register(DOMAIN, "brewday_clear", handle_brewday_clear)
    hass.services.async_register(DOMAIN, "brewfather_batches", handle_brewfather_batches,
        schema=vol.Schema({vol.Optional("statuses"): [vol.In(BREWFATHER_STATUSES)]}),
        supports_response=SupportsResponse.ONLY)
    hass.services.async_register(DOMAIN, "brewfather_update", handle_brewfather_update,
        schema=vol.Schema({
            vol.Required("batch_id"): cv.string,
            vol.Required("fields"): dict,
        }),
        supports_response=SupportsResponse.OPTIONAL)

    _LOGGER.info("BrewFlow: loaded successfully")
    return True


# ── Helpers ───────────────────────────────────────────────────

def _publish_state(hass: HomeAssistant) -> None:
    """Publish the brewflow state as a single sensor entity."""
    data = hass.data[DOMAIN]
    cfg = data["config"]
    # Never publish the Brewfather key: state attributes are visible to
    # every HA user and the recorder.
    public_cfg = {
        "climate_entity": cfg.get("climate_entity", ""),
        "notify_target": cfg.get("notify_target", ""),
        "brewzilla_temp_entity": cfg.get("brewzilla_temp_entity", ""),
        "brewzilla_target_entity": cfg.get("brewzilla_target_entity", ""),
        "brewfather_configured": bool(
            cfg.get("brewfather_user_id") and cfg.get("brewfather_api_key")
        ),
    }
    attrs = {**data["state"], "config": public_cfg}
    hass.states.async_set(
        f"{DOMAIN}.state",
        "active" if data["state"].get("active") else "idle",
        attrs,
    )


async def _apply_step(
    hass: HomeAssistant,
    schedule: dict,
    step_index: int,
    step: dict,
) -> None:
    """Set temperature and send notification for a step."""
    cfg = hass.data[DOMAIN]["config"]
    climate_entity = cfg.get("climate_entity", "")
    schedule_name = schedule.get("name", "")
    temp = step.get("temperature")
    message = step.get("notify_message", f"Step {step_index}: {step.get('label', '')}")

    if temp is not None and climate_entity:
        try:
            await hass.services.async_call(
                "climate", "set_temperature",
                {"entity_id": climate_entity, "temperature": float(temp)},
                blocking=False,
            )
        except Exception as e:
            _LOGGER.warning("BrewFlow: failed to set temperature: %s", e)

    await _notify(hass, cfg,
        title=f"🍺 {schedule_name} — Step {step_index}",
        message=message,
    )


def _publish_brewday(hass: HomeAssistant) -> None:
    """Publish the brew-day state as brewflow.brewday."""
    brewday = hass.data[DOMAIN]["brewday"]
    hass.states.async_set(
        f"{DOMAIN}.brewday",
        "active" if brewday.get("active") else "idle",
        {"data": brewday.get("data", {}), "saved_at": brewday.get("saved_at")},
    )


def _schedule_alerts(hass: HomeAssistant) -> None:
    """(Re)schedule the brew-day phone alerts from the stored list."""
    data = hass.data[DOMAIN]
    for unsub in data["alert_unsubs"]:
        unsub()
    data["alert_unsubs"] = []

    now = datetime.now(timezone.utc)
    for alert in data["brewday"].get("alerts", []):
        try:
            when = datetime.fromisoformat(alert["at"])
        except (KeyError, ValueError):
            continue
        if when.tzinfo is None:
            when = when.replace(tzinfo=timezone.utc)
        if when <= now or when - now > MAX_ALERT_AHEAD:
            continue

        async def _fire(_now, alert=alert) -> None:
            await _notify(hass, data["config"], alert["title"], alert["message"])

        data["alert_unsubs"].append(async_track_point_in_utc_time(hass, _fire, when))


async def _brewfather(hass: HomeAssistant, method: str, path: str, **kwargs) -> Any:
    """Call the Brewfather API v2 with the stored user id and key."""
    cfg = hass.data[DOMAIN]["config"]
    user, key = cfg.get("brewfather_user_id"), cfg.get("brewfather_api_key")
    if not user or not key:
        raise HomeAssistantError("Brewfather isn't set up: add the user id and API key in BrewFlow settings")
    session = async_get_clientsession(hass)
    try:
        async with session.request(
            method, BREWFATHER_API + path,
            auth=aiohttp.BasicAuth(user, key),
            timeout=aiohttp.ClientTimeout(total=20),
            **kwargs,
        ) as resp:
            if resp.status == 429:
                raise HomeAssistantError("Brewfather rate limit hit, try again in a minute")
            if resp.status >= 400:
                text = await resp.text()
                raise HomeAssistantError(f"Brewfather said {resp.status}: {text[:200]}")
            text = await resp.text()
            try:
                return json.loads(text) if text else None
            except ValueError:
                return text
    except aiohttp.ClientError as err:
        raise HomeAssistantError(f"Couldn't reach Brewfather: {err}") from err


async def _notify(hass: HomeAssistant, cfg: dict, title: str, message: str) -> None:
    """Send a notification if a target is configured."""
    notify_target = cfg.get("notify_target", "")
    if not notify_target or "." not in notify_target:
        return
    domain, service = notify_target.split(".", 1)
    try:
        await hass.services.async_call(
            domain, service,
            {
                "title": title,
                "message": message,
                # Tapping the notification opens the brew page (iOS: url,
                # Android: clickAction).
                "data": {"url": PAGE_URL, "clickAction": PAGE_URL},
            },
            blocking=False,
        )
    except Exception as e:
        _LOGGER.warning("BrewFlow: notification failed: %s", e)


async def _complete_run(hass: HomeAssistant, schedule: dict) -> None:
    """Mark the active run as complete and reset state."""
    data = hass.data[DOMAIN]
    state = data["state"]
    run_id = state.get("run_id")
    now = datetime.now(timezone.utc).isoformat()

    if run_id and run_id in data["runs"]:
        run = data["runs"][run_id]
        run["status"] = "complete"
        run["completed_at"] = now
        for entry in run["step_log"]:
            if entry["exited_at"] is None:
                entry["exited_at"] = now
                entry["advance_method"] = "completed"
        await data["store_runs"].async_save(data["runs"])

    new_state = dict(DEFAULT_STATE)
    data["state"] = new_state
    await data["store_state"].async_save(new_state)
    _publish_state(hass)

    await _notify(hass, data["config"],
        title="🍺 BrewFlow: fermentation complete!",
        message=f"{schedule.get('name', '')} has completed all steps. Time to transfer! 🍺",
    )
    _LOGGER.info("BrewFlow: run complete for %s", schedule.get("name"))