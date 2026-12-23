import asyncio

import pytest

from cribside import speaker as speaker_module
from cribside.errors import CribsideError
from cribside.vendor.aionanit_sl import transport


async def test_status(nursery):
    status = await nursery.invoke("get_status", {})
    assert status["device"] == "Blue room"
    assert status["volume"] == 25
    assert status["sound_playing"] is False
    assert status["light_on"] is False
    assert (status["temperature_f"], status["humidity"], status["battery"]) == (70.7, 44, 75)
    assert status["available_tracks"] == ["White Noise", "Ocean Waves", "Ocean Birds"]


async def test_play_starts_sound_even_when_it_was_off(nursery, speaker):
    result = await nursery.invoke("play_sound", {"track": "white noise", "volume": 30})
    assert speaker.playing and speaker.track == "White Noise"
    assert result["confirmed"] and result["volume"] == 30 and result["sound_playing"]
    assert len(speaker.commands) == 1


async def test_play_from_power_off_keeps_the_room_dark(nursery, speaker):
    speaker.on, speaker.brightness = False, 0.8
    await nursery.invoke("play_sound", {"track": "White Noise"})
    assert speaker.playing and not speaker.lit
    # Turning the light on later brings back its old brightness.
    await nursery.invoke("set_light", {"on": True})
    assert speaker.brightness == pytest.approx(0.8)


async def test_light_from_power_off_stays_silent(nursery, speaker):
    speaker.on, speaker.track = False, "Ocean Waves"
    result = await nursery.invoke("set_light", {"brightness": 20, "color": "amber"})
    assert speaker.lit and not speaker.playing
    assert result["light_on"] and result["light_brightness"] == 20


async def test_light_leaves_playing_sound_alone(nursery, speaker):
    speaker.track = "Ocean Waves"
    await nursery.invoke("set_light", {"brightness": 20})
    assert speaker.playing
    await nursery.invoke("set_light", {"on": False})
    assert speaker.playing and not speaker.lit


async def test_power_on_stays_silent(nursery, speaker):
    speaker.on, speaker.track = False, "Ocean Waves"
    await nursery.invoke("set_device", {"power": True})
    assert speaker.on and not speaker.playing


async def test_volume_cap(nursery, speaker):
    result = await nursery.invoke("play_sound", {"track": "White Noise", "volume": 90})
    assert speaker.volume == pytest.approx(0.5)
    assert "limited to 50%" in result["notes"][0]


async def test_resuming_above_the_cap_is_capped(nursery, speaker):
    speaker.volume, speaker.track = 0.95, "White Noise"
    await nursery.invoke("play_sound", {})
    assert speaker.volume == pytest.approx(0.5)


async def test_volume_change_does_not_start_sound(nursery, speaker):
    await nursery.invoke("set_device", {"volume": 10, "clock_on": False, "clock_brightness": 100})
    assert speaker.volume == pytest.approx(0.1) and not speaker.playing
    assert not speaker.clock_on and speaker.clock_brightness == 8


@pytest.mark.parametrize(
    ("track", "message"), [("Ocean", "more than one"), ("Thunder", "isn't on this speaker")]
)
async def test_bad_track_lists_choices_and_sends_nothing(nursery, speaker, track, message):
    with pytest.raises(CribsideError, match=message) as error:
        await nursery.invoke("play_sound", {"track": track})
    assert "Ocean Waves" in str(error.value)
    assert not speaker.commands


async def test_no_answer_is_reported_and_never_repeated(nursery, speaker, monkeypatch):
    monkeypatch.setattr(transport, "COMMAND_ACK_TIMEOUT", 0.1)
    speaker.mode = "silent"
    result = await nursery.invoke("play_sound", {"track": "White Noise"})
    assert result["confirmed"] is False
    assert result["sound_playing"] is False  # not shown as if it had worked
    assert "Do not repeat" in result["notes"][-1]
    await asyncio.sleep(0.3)
    assert len(speaker.commands) == 1


@pytest.mark.parametrize("mode", ["reject", "drop"])
async def test_failed_command_is_an_error(nursery, speaker, mode):
    speaker.mode = mode
    with pytest.raises(CribsideError, match="may not have been applied"):
        await nursery.invoke("stop_sound", {})
    assert len(speaker.commands) == 1


async def test_recovers_after_a_dropped_connection(nursery, speaker):
    speaker.mode = "drop"
    with pytest.raises(CribsideError):
        await nursery.invoke("stop_sound", {})
    speaker.mode = "normal"
    assert (await nursery.invoke("play_sound", {"track": "White Noise"}))["confirmed"]


async def test_old_echo_does_not_undo_a_confirmed_change(nursery, speaker):
    speaker.lag = True
    await nursery.invoke("play_sound", {"track": "White Noise", "volume": 40})
    status = await nursery.invoke("get_status", {})
    assert status["sound_playing"] and status["volume"] == 40


async def test_unreachable_speaker(nursery, speaker, monkeypatch):
    monkeypatch.setattr(speaker_module, "ATTACH_TIMEOUT", 0.2)
    speaker.mode = "detached"
    with pytest.raises(CribsideError, match="can't be reached"):
        await nursery.invoke("get_status", {})


async def test_requests_at_once_share_one_connection(nursery, speaker):
    await asyncio.gather(
        nursery.invoke("play_sound", {"track": "White Noise"}),
        nursery.invoke("set_light", {"brightness": 10}),
        nursery.invoke("get_status", {}),
    )
    assert speaker.connections == 1
    assert speaker.playing and speaker.lit


async def test_connection_is_released_when_idle_and_reopened(make, speaker):
    nursery = make(idle_seconds=0.2)
    await nursery.invoke("get_status", {})
    assert speaker.open == 1
    await asyncio.sleep(0.6)
    assert speaker.open == 0
    await nursery.invoke("get_status", {})
    assert speaker.connections == 2


@pytest.mark.parametrize(
    "arguments", [{}, {"on": True, "brightness": 0}, {"color": "blurple"}, {"color": "#12"}]
)
async def test_bad_light_requests(nursery, speaker, arguments):
    with pytest.raises(CribsideError):
        await nursery.invoke("set_light", arguments)
    assert not speaker.commands


async def test_resuming_the_last_track_reports_sound_playing(nursery, speaker):
    result = await nursery.invoke("play_sound", {})
    assert result["confirmed"] and result["sound_playing"] is True
