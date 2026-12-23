import aiohttp
import pytest
from fakes import FakeCloud, FakeSpeaker

from cribside.config import Config, TokenStore
from cribside.nursery import Nursery
from cribside.vendor.aionanit import NanitClient
from cribside.vendor.aionanit.rest import NanitRestClient
from cribside.vendor.aionanit_sl import transport


class TestNursery(Nursery):
    __test__ = False
    cloud_url = ""

    def _new_client(self, http: aiohttp.ClientSession) -> NanitClient:
        client = NanitClient(http)
        client._rest = NanitRestClient(http, self.cloud_url)
        return client

    def _make_transport(self):
        made = super()._make_transport()
        made._local_enabled = False  # the fake stands in for the cloud route
        return made


@pytest.fixture
async def cloud():
    async with FakeCloud() as fake:
        yield fake


@pytest.fixture
async def speaker(monkeypatch):
    async with FakeSpeaker() as fake:
        monkeypatch.setattr(
            transport, "SOUND_LIGHT_WS_BASE_URL", f"ws://127.0.0.1:{fake.port}/speakers"
        )
        yield fake


@pytest.fixture
def store(tmp_path, cloud):
    saved = TokenStore(tmp_path)
    saved.save(cloud.access, cloud.refresh)
    return TokenStore(tmp_path)


@pytest.fixture
async def make(cloud, store):
    made = []

    def build(**settings) -> Nursery:
        nursery = TestNursery(Config(**settings), store)
        nursery.cloud_url = cloud.url
        made.append(nursery)
        return nursery

    yield build
    for nursery in made:
        await nursery.close()


@pytest.fixture
def nursery(make, speaker):
    return make()
