"""Gemini's own browser: prompts go to it only while it is on, and sign-in
steps ride the extension's poll."""
import asyncio
import time

import pytest

from agent import gemini_browser
from agent.api import gemini as api
from agent.gemini import GeminiQueue


@pytest.fixture(autouse=True)
def isolated(tmp_path, monkeypatch):
    monkeypatch.setattr(gemini_browser, "STATE_PATH", tmp_path / "gemini-browser.json")
    monkeypatch.setattr(api, "POLL_WAIT_S", 0.2)
    queue = GeminiQueue()
    monkeypatch.setattr(api, "get_queue", lambda: queue)
    gemini_browser._commands.clear()
    yield queue


def test_off_by_default_and_remembered():
    assert gemini_browser.enabled() is False
    gemini_browser.set_enabled(True)
    assert gemini_browser.enabled() is True


def test_prompts_go_to_the_flow_browser_while_off_and_to_its_own_while_on(isolated):
    queue = isolated

    async def go():
        queue.submit({"prompt": "hi"}, timeout_s=60)
        mine = await api.poll(browser="gemini")      # off: Gemini's own browser waits
        flows = await api.poll(browser="flow")       # ...and Flow's takes it
        gemini_browser.set_enabled(True)
        queue.submit({"prompt": "again"}, timeout_s=60)
        flows_now = await api.poll(browser="flow")   # on: Flow's waits
        mine_now = await api.poll(browser="gemini")  # ...and Gemini's own takes it
        return mine, flows, flows_now, mine_now

    mine, flows, flows_now, mine_now = asyncio.run(go())
    assert getattr(mine, "status_code", None) == 204
    assert flows["job"]["payload"]["prompt"] == "hi"
    assert getattr(flows_now, "status_code", None) == 204
    assert mine_now["job"]["payload"]["prompt"] == "again"


def test_a_sign_in_step_rides_the_poll_and_its_answer_comes_back():
    gemini_browser.set_enabled(True)

    async def go():
        asking = asyncio.create_task(gemini_browser.command("state", email="a@b.c", timeout=5))
        await asyncio.sleep(0)
        handed = await api.poll(browser="gemini")
        step = handed["command"]
        assert step["action"] == "state" and step["email"] == "a@b.c"
        await api.command_done(api.CommandResult(id=step["id"], result={"step": "password"}))
        return await asking

    assert asyncio.run(go()) == {"step": "password"}


def test_accounts_are_listed_and_forgotten():
    gemini_browser._put_account("one@gmail.com", state="signed_in")
    gemini_browser._put_account("two@gmail.com", state="failed")
    gemini_browser._put_account("ONE@gmail.com", state="signed_in")
    assert [a["email"] for a in gemini_browser.accounts()] == ["one@gmail.com", "two@gmail.com"]
    gemini_browser.remove_account("two@gmail.com")
    assert [a["email"] for a in gemini_browser.accounts()] == ["one@gmail.com"]


def test_an_account_removed_in_setup_is_passed_over_and_any_other_writes(isolated):
    queue = isolated
    gemini_browser.set_enabled(True)
    gemini_browser._put_account("one@gmail.com", state="signed_in")
    gemini_browser.remove_account("One@gmail.com")

    async def go():
        queue.submit({"prompt": "hi"}, timeout_s=60)
        return await api.poll(browser="gemini")

    assert asyncio.run(go())["job"]["payload"]["excluded"] == ["one@gmail.com"]
    gemini_browser._put_account("one@gmail.com", state="signed_in")  # signed in again
    assert gemini_browser.removed() == []


def test_a_removed_account_is_used_again_without_a_new_sign_in(isolated):
    gemini_browser.set_enabled(True)
    gemini_browser._put_account("one@gmail.com", state="signed_in")
    gemini_browser.remove_account("one@gmail.com")
    assert gemini_browser.state()["removed"] == ["one@gmail.com"]
    asyncio.run(api.accounts_restore(api.GeminiAccount(email="One@gmail.com")))
    assert gemini_browser.removed() == []
    assert [(a["email"], a["state"]) for a in gemini_browser.accounts()] == [("one@gmail.com", "used again")]
    assert gemini_browser.accounts_view()[0]["status"] == "unknown"


def _later(hours=1):
    return (time.time() + hours * 3600) * 1000


def test_the_chosen_account_writes_first_and_a_limited_one_gives_way():
    for name in ("one", "two", "three"):
        gemini_browser.report([{"email": f"{name}@gmail.com", "state": "ready"}])
    gemini_browser.use_now("Two@gmail.com")
    assert gemini_browser.write_order() == ["two@gmail.com", "one@gmail.com", "three@gmail.com"]
    gemini_browser.report([{"email": "two@gmail.com", "state": "limit", "until": _later(), "hard": False, "answered": True}])
    assert gemini_browser.write_order() == ["one@gmail.com", "three@gmail.com", "two@gmail.com"]
    assert gemini_browser.limited() == {}  # it still answers under the banner
    gemini_browser.report([{"email": "one@gmail.com", "state": "limit", "until": _later(), "hard": True},
                           {"email": "three@gmail.com", "state": "signed_out"}])
    assert list(gemini_browser.limited()) == ["one@gmail.com"]
    view = {a["email"]: a for a in gemini_browser.accounts_view()}
    assert view["two@gmail.com"]["in_use"] and view["two@gmail.com"]["answers_today"] == 1
    assert view["three@gmail.com"]["status"] == "signed_out"
    gemini_browser.use_now("one@gmail.com")  # asked for by hand: its limit is tried again
    assert gemini_browser.write_order()[0] == "one@gmail.com" and gemini_browser.limited() == {}


def test_a_limit_is_over_at_its_time():
    gemini_browser.report([{"email": "one@gmail.com", "state": "limit", "until": _later(-1), "hard": True}])
    assert gemini_browser.accounts_view()[0]["status"] == "ready"


def test_a_removed_account_is_not_brought_back_by_a_report():
    gemini_browser.report([{"email": "one@gmail.com", "state": "ready"}])
    gemini_browser.use_now("one@gmail.com")
    gemini_browser.remove_account("one@gmail.com")
    gemini_browser.report([{"email": "one@gmail.com", "state": "ready"}])
    gemini_browser.seen_in_browser([{"email": "one@gmail.com", "signed_in": True}])
    assert gemini_browser.accounts() == [] and gemini_browser.preferred() == ""


def test_a_check_says_who_is_signed_out_and_who_is_at_the_limit(monkeypatch):
    gemini_browser.set_enabled(True)
    for name in ("one", "two", "three"):
        gemini_browser._put_account(f"{name}@gmail.com", state="used again")
    asked = []

    async def started(reason):
        return None

    async def command(action, timeout=30, **params):
        asked.append((action, params.get("email")))
        if action == "accounts":
            return {"accounts": [{"email": "one@gmail.com", "signed_in": True}, {"email": "two@gmail.com", "signed_in": False},
                                 {"email": "new@gmail.com", "signed_in": True}]}
        if params["email"] == "one@gmail.com":
            return {"email": "one@gmail.com", "state": "limit", "until": _later(), "hard": False}
        return {"email": params["email"], "state": "ready"}

    monkeypatch.setattr(gemini_browser, "ensure_running", started)
    monkeypatch.setattr(gemini_browser, "command", command)

    async def go():
        assert gemini_browser.start_check()
        assert not gemini_browser.start_check()  # one at a time
        await gemini_browser._check_task

    asyncio.run(go())
    assert {a["email"]: a["status"] for a in gemini_browser.accounts_view()} == {
        "one@gmail.com": "limit", "two@gmail.com": "signed_out", "three@gmail.com": "signed_out", "new@gmail.com": "ready"}
    assert [e for a, e in asked if a == "look"] == ["one@gmail.com", "new@gmail.com"]
    assert gemini_browser.state()["check"]["failed"] is False


def test_prompts_wait_while_an_account_signs_in_and_carry_the_order(isolated, monkeypatch):
    queue = isolated
    gemini_browser.set_enabled(True)
    gemini_browser.report([{"email": "one@gmail.com", "state": "ready"}])
    signing = [True]
    monkeypatch.setattr(gemini_browser, "login_running", lambda: signing[0])

    async def go():
        queue.submit({"prompt": "hi"}, timeout_s=60)
        held = await api.poll(browser="gemini")
        signing[0] = False
        return held, await api.poll(browser="gemini")

    held, handed = asyncio.run(go())
    assert getattr(held, "status_code", None) == 204
    assert handed["job"]["payload"]["accounts"] == ["one@gmail.com"]
