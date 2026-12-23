import json
import stat
import time
from types import SimpleNamespace

import aiohttp
import pytest
from fakes import token

from cribside import config, discovery
from cribside import nursery as nursery_module
from cribside.cli import parse_arguments, sign_in
from cribside.config import OwnerLock, TokenStore
from cribside.errors import CribsideError, SignInNeeded
from cribside.vendor.aionanit import NanitClient
from cribside.vendor.aionanit.exceptions import NanitAuthError, NanitRequestTimeout
from cribside.vendor.aionanit.rest import NanitRestClient


async def test_sign_in_with_code(cloud):
    async with aiohttp.ClientSession() as http:
        client = NanitClient(http)
        client._rest = NanitRestClient(http, cloud.url)
        tokens = await sign_in(client, "me@example.com", "right", lambda: "1234")
        assert tokens["refresh_token"] == "refresh-0"
        with pytest.raises(NanitAuthError):
            await sign_in(client, "me@example.com", "wrong", lambda: "1234")


async def test_refreshed_tokens_are_saved_privately(nursery, cloud, store):
    cloud.access = token("old", lifetime=10)
    store.save(cloud.access, cloud.refresh)
    await nursery.invoke("list_devices", {})
    assert cloud.refreshes == 1
    assert json.loads(store.path.read_text())["refresh_token"] == "refresh-1"
    assert stat.S_IMODE(store.path.stat().st_mode) == 0o600


async def test_expired_sign_in_then_new_login_while_running(nursery, cloud, store):
    store.save(token("old", lifetime=-10), "stale")
    with pytest.raises(SignInNeeded):
        await nursery.invoke("get_status", {})
    TokenStore(store.path.parent).save(cloud.access, cloud.refresh)
    assert (await nursery.invoke("get_status", {}))["device"] == "Blue room"


async def test_sign_out_while_running(nursery, speaker, store):
    await nursery.invoke("get_status", {})
    store.path.unlink()
    with pytest.raises(SignInNeeded):
        await nursery.invoke("get_status", {})


async def test_two_speakers_need_a_choice(make, cloud, speaker):
    cloud.speakers.append({"uid": "S2", "name": "Blue room"})
    nursery = make(nicknames={"Baby": "Blue room 2"})
    with pytest.raises(CribsideError, match="Which Sound \\+ Light"):
        await nursery.invoke("stop_sound", {})
    assert not speaker.commands
    assert (await nursery.invoke("get_status", {"device": "baby"}))["device"] == "Blue room 2"
    assert (await nursery.invoke("get_status", {"device": "blue room"}))["device"] == "Blue room"
    listed = (await nursery.invoke("list_devices", {}))["devices"]
    assert [d["name"] for d in listed] == ["Blue room", "Blue room 2", "Kid camera"]
    assert listed[1]["nicknames"] == ["Baby"]


async def test_sleep_state(nursery, cloud):
    now = time.time()
    assert (await nursery.invoke("get_sleep_state", {}))["state"] == "unknown"
    cloud.feed = [
        {"uid": "1", "key": "PUT_IN_BED", "time": now - 7200},
        {"uid": "2", "key": "FELL_ASLEEP", "time": now - 3600},
        {"uid": "3", "key": "MOTION", "time": now - 60},
    ]
    result = await nursery.invoke("get_sleep_state", {})
    assert (result["state"], result["minutes_ago"]) == ("asleep", 60)
    cloud.babies[0]["subscription"] = {"limits": {"view_sleep_segments": 0}}
    await nursery.invoke("list_devices", {})
    with pytest.raises(CribsideError, match="Insights"):
        await nursery.invoke("get_sleep_state", {})


class FakeCamera:
    calls: list = []
    timeout = False

    def __init__(self, *args, **kwargs):
        assert kwargs["prefer_local"] is False

    async def async_start(self):
        self.calls.append("start")

    async def async_stop(self):
        self.calls.append("stop")

    async def async_set_settings(self, **kwargs):
        self.calls.append(kwargs)

    async def async_set_control(self, *, night_light):
        if self.timeout:
            raise NanitRequestTimeout("control", 1, 1)
        self.calls.append(night_light.value)

    async def async_get_sensor_data(self):
        return SimpleNamespace(temperature=20.0, humidity=51.2, light=3)


async def test_camera_tools(nursery, monkeypatch):
    monkeypatch.setattr(nursery_module, "NanitCamera", FakeCamera)
    monkeypatch.setattr(FakeCamera, "calls", [])
    result = await nursery.invoke("set_night_light", {"on": True, "brightness": 15})
    assert result["confirmed"]
    assert FakeCamera.calls == ["start", {"night_light_brightness": 15}, "on"]
    room = await nursery.invoke("get_room", {})
    assert (room["temperature_f"], room["humidity"]) == (68.0, 51)
    monkeypatch.setattr(FakeCamera, "timeout", True)
    assert (await nursery.invoke("set_night_light", {"on": False}))["confirmed"] is False
    await nursery.close()
    assert FakeCamera.calls[-1] == "stop" and FakeCamera.calls.count("start") == 1


def test_only_one_owner(tmp_path):
    first, second = OwnerLock(tmp_path), OwnerLock(tmp_path)
    assert first.acquire() and not second.acquire()
    first.release()
    assert second.acquire()


@pytest.mark.parametrize(
    "text",
    [
        "max_volume = 150",
        "max_volume = true",
        "port = 'x'",
        "[speaker_ips]\nA = '8.8.8.8'",
        "[remote]\nhostname = 'a.example.com'",
        "not toml",
    ],
)
def test_bad_settings_are_explained(tmp_path, monkeypatch, text):
    monkeypatch.setenv("CRIBSIDE_HOME", str(tmp_path))
    (tmp_path / "config.toml").write_text(text)
    with pytest.raises(CribsideError, match="config.toml"):
        config.load_config()


def test_default_settings(tmp_path, monkeypatch):
    monkeypatch.setenv("CRIBSIDE_HOME", str(tmp_path / "new"))
    assert config.load_config() == config.Config()
    assert stat.S_IMODE((tmp_path / "new").stat().st_mode) == 0o700


def test_discovery_only_accepts_this_speaker_at_home():
    def info(uid, *addresses):
        return SimpleNamespace(properties={b"UID": uid}, parsed_addresses=lambda: list(addresses))

    assert discovery.usable_address(info(b"l1", "fe80::1", "192.168.1.9"), "L1") == "192.168.1.9"
    assert discovery.usable_address(info(b"l1", "8.8.8.8"), "L1") is None
    assert discovery.usable_address(info(b"L2", "192.168.1.9"), "L1") is None


def test_command_line_arguments():
    parsed = parse_arguments(["volume=20", "on=false", "track=White Noise", "color=#ffaa00"])
    assert parsed == {"volume": 20, "on": False, "track": "White Noise", "color": "#ffaa00"}


async def test_each_device_has_an_id_that_survives_a_rename(nursery, cloud, speaker):
    listed = (await nursery.invoke("list_devices", {}))["devices"]
    speaker_id, camera_id = (d["id"] for d in listed)
    assert speaker_id != camera_id and "S1" not in speaker_id
    cloud.speakers[0]["name"] = "Den"
    assert (await nursery.invoke("list_devices", {}))["devices"][0]["id"] == speaker_id
    assert (await nursery.invoke("get_status", {"device": speaker_id}))["device"] == "Den"


async def test_a_failed_speaker_list_renames_and_removes_nothing(make, cloud, speaker):
    cloud.speakers.append({"uid": "S2", "name": "Den"})
    nursery = make()
    before = await nursery.invoke("list_devices", {})
    assert "partial" not in before
    cloud.speakers_down = True
    during = await nursery.invoke("list_devices", {})
    assert during["partial"] is True
    assert during["devices"] == before["devices"]
    fresh = await make().invoke("list_devices", {})
    assert fresh["partial"] is True
    assert fresh["devices"][0]["id"] == before["devices"][0]["id"]
