"""BrewFlow integration tests (Home Assistant core test harness)."""
from datetime import timedelta
import pytest
from homeassistant.core import HomeAssistant, ServiceCall
from homeassistant.setup import async_setup_component
from homeassistant.util import dt as dt_util
from pytest_homeassistant_custom_component.common import async_fire_time_changed, async_mock_service

SCHED = {"id": "porter-ferment", "name": "Porter", "steps": [
    {"label": "Overnight chill", "temperature": 12, "duration_hours": None, "manual_advance_only": True},
    {"label": "Primary", "temperature": 12, "duration_hours": None, "manual_advance_only": True},
    {"label": "Ramp up", "temperature": 14.5, "duration_hours": 24, "manual_advance_only": False},
    {"label": "Rest", "temperature": 17, "duration_hours": None, "manual_advance_only": True},
]}

async def setup(hass):
    assert await async_setup_component(hass, "brewflow", {"brewflow": {}})
    await hass.async_block_till_done()
    climate = async_mock_service(hass, "climate", "set_temperature")
    notify = async_mock_service(hass, "notify", "phone")
    await hass.services.async_call("brewflow", "set_config", {
        "climate_entity": "climate.inkbird", "notify_target": "notify.phone",
        "brewfather_user_id": "uid", "brewfather_api_key": "secret-key",
        "brewzilla_temp_entity": "sensor.brewzilla_temperature"}, blocking=True)
    return climate, notify

async def test_config_hides_key(hass: HomeAssistant):
    await setup(hass)
    st = hass.states.get("brewflow.state")
    assert st.attributes["config"]["brewfather_configured"] is True
    assert "secret-key" not in str(st.attributes)
    assert st.attributes["config"]["brewzilla_temp_entity"] == "sensor.brewzilla_temperature"

async def test_ferment_launch_advance_pause(hass: HomeAssistant):
    climate, notify = await setup(hass)
    await hass.services.async_call("brewflow", "save_schedule", {"schedule": SCHED}, blocking=True)
    await hass.services.async_call("brewflow", "launch", {"schedule_id": "porter-ferment"}, blocking=True)
    await hass.async_block_till_done()
    st = hass.states.get("brewflow.state")
    assert st.state == "active" and st.attributes["schedule_id"] == "porter-ferment" and st.attributes["step"] == 1
    assert climate[-1].data == {"entity_id": "climate.inkbird", "temperature": 12.0}
    for _ in range(2):
        await hass.services.async_call("brewflow", "advance", {}, blocking=True)
    await hass.async_block_till_done()
    assert hass.states.get("brewflow.state").attributes["step"] == 3
    assert climate[-1].data["temperature"] == 14.5
    # pause: timer must not advance
    await hass.services.async_call("brewflow", "pause", {}, blocking=True)
    st = hass.states.get("brewflow.state")
    assert st.attributes["paused"] is True
    hass.data["brewflow"]["state"]["step_entered_at"] = (dt_util.utcnow() - timedelta(hours=30)).isoformat()
    await hass.services.async_call("brewflow", "check_timer", {}, blocking=True)
    assert hass.states.get("brewflow.state").attributes["step"] == 3
    await hass.services.async_call("brewflow", "resume", {}, blocking=True)
    await hass.services.async_call("brewflow", "check_timer", {}, blocking=True)
    await hass.async_block_till_done()
    # paused only a moment, entered 30h ago -> auto advance to step 4
    assert hass.states.get("brewflow.state").attributes["step"] == 4
    assert climate[-1].data["temperature"] == 17

async def test_brewday_alerts(hass: HomeAssistant):
    _, notify = await setup(hass)
    soon = dt_util.utcnow() + timedelta(minutes=5)
    await hass.services.async_call("brewflow", "brewday_save", {
        "data": {"planId": "p", "done": {"ro": {"at": "x"}}},
        "alerts": [{"at": soon.isoformat(), "title": "Porter", "message": "Hops now"},
                   {"at": (dt_util.utcnow() - timedelta(minutes=1)).isoformat(), "title": "Porter", "message": "old"}]}, blocking=True)
    st = hass.states.get("brewflow.brewday")
    assert st.state == "active" and st.attributes["data"]["planId"] == "p"
    async_fire_time_changed(hass, soon + timedelta(seconds=1))
    await hass.async_block_till_done()
    msgs = [c.data["message"] for c in notify]
    assert msgs == ["Hops now"]
    assert notify[0].data["data"]["url"] == "/local/brewflow/index.html"
    # replacing the alerts cancels earlier ones
    later = dt_util.utcnow() + timedelta(minutes=30)
    await hass.services.async_call("brewflow", "brewday_save", {"data": {"planId": "p"}, "alerts": [{"at": later.isoformat(), "title": "t", "message": "A"}]}, blocking=True)
    await hass.services.async_call("brewflow", "brewday_save", {"data": {"planId": "p"}, "alerts": [{"at": later.isoformat(), "title": "t", "message": "B"}]}, blocking=True)
    async_fire_time_changed(hass, later + timedelta(seconds=1))
    await hass.async_block_till_done()
    assert [c.data["message"] for c in notify][1:] == ["B"]
    await hass.services.async_call("brewflow", "brewday_clear", {}, blocking=True)
    assert hass.states.get("brewflow.brewday").state == "idle"

async def test_brewfather(hass: HomeAssistant, aioclient_mock):
    await setup(hass)
    aioclient_mock.get("https://api.brewfather.app/v2/batches", json=[{"_id": "b1", "name": "Porter", "batchNo": 12, "status": "Brewing", "recipe": {"name": "Pre-Prohibition Porter"}}])
    aioclient_mock.patch("https://api.brewfather.app/v2/batches/b1", json={"ok": True})
    r = await hass.services.async_call("brewflow", "brewfather_batches", {"statuses": ["Brewing"]}, blocking=True, return_response=True)
    assert r["batches"][0]["id"] == "b1" and r["batches"][0]["recipe"] == "Pre-Prohibition Porter"
    r = await hass.services.async_call("brewflow", "brewfather_update", {"batch_id": "b1", "fields": {"measuredOg": 1.052}}, blocking=True, return_response=True)
    assert r["ok"]
    method, url, data, headers = aioclient_mock.mock_calls[-1]
    assert method == "PATCH" and data == {"measuredOg": 1.052}
    from homeassistant.exceptions import HomeAssistantError
    with pytest.raises(HomeAssistantError):
        await hass.services.async_call("brewflow", "brewfather_update", {"batch_id": "b1", "fields": {"name": "x"}}, blocking=True, return_response=True)
