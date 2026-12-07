"""Snapshots of Flow's page taken when a UI job fails there.

Flow changes its markup without notice; the snapshot is how its new shape is
read from outside the container. Pinned: a snapshot is kept newest first and
capped, one the page could not answer is kept as its error, and taking one
never raises into the job that failed.
"""
import asyncio

from agent.services import flow_client
from agent.services.flow_client import FlowClient


class Fake(FlowClient):
    def __init__(self, answers):
        self._answers = list(answers)
        self.asked = []

    async def _send_ui(self, method, params, timeout):
        self.asked.append(method)
        self.params = params
        answer = self._answers.pop(0)
        if isinstance(answer, Exception):
            raise answer
        return answer


def test_kept_newest_first_and_capped(monkeypatch):
    monkeypatch.setattr(flow_client, "UI_SNAPSHOTS_KEPT", 3)
    client = Fake([{"url": f"https://flow.google.com/project/{n}"} for n in range(5)])
    for n in range(5):
        asyncio.run(client.take_ui_snapshot(f"failure {n}", "abcdef123456"))
    kept = FlowClient.ui_snapshots()
    assert [s["why"] for s in kept] == ["failure 4", "failure 3", "failure 2"]
    assert kept[0]["job"] == "abcdef12"
    assert kept[0]["page"]["url"].endswith("/4")
    assert client.asked == ["ui_snapshot"] * 5


def test_a_page_that_cannot_answer_is_kept_as_its_error():
    client = Fake([ConnectionError("Extension disconnected")])
    entry = asyncio.run(client.take_ui_snapshot("composer: SUBMIT_NOT_ACCEPTED"))
    assert entry["page"] == {"error": "Extension disconnected"}
    assert FlowClient.ui_snapshots()[0]["why"] == "composer: SUBMIT_NOT_ACCEPTED"


def test_nothing_kept_yet_reads_as_empty():
    assert FlowClient.ui_snapshots() == []


def test_the_add_media_menu_is_opened_only_when_asked():
    client = Fake([{}, {}])
    asyncio.run(client.take_ui_snapshot("no tile"))
    assert client.params["openMenu"] is False
    asyncio.run(client.take_ui_snapshot("composer: REFERENCES_NOT_ATTACHED", open_menu=True))
    assert client.params["openMenu"] is True
