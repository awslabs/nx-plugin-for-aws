#
# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: Apache-2.0
#
import asyncio
import importlib
import json
import os
import sys
from types import SimpleNamespace
from typing import Any

from langchain_core.language_models import BaseChatModel
from langchain_core.messages import AIMessage, AIMessageChunk
from langchain_core.outputs import ChatGeneration, ChatGenerationChunk, ChatResult

PROJECT_ROOT, CONNECTION_ROOT, MODULE_NAME = sys.argv[1:4]

GATES: dict[str, asyncio.Event] = {}


class HeldModel(BaseChatModel):
    @property
    def _llm_type(self) -> str:
        return "held"

    def bind_tools(self, tools, **kwargs):
        return self

    def _generate(self, messages, stop=None, run_manager=None, **kwargs):
        return ChatResult(generations=[ChatGeneration(message=AIMessage("unused"))])

    async def _astream(self, messages, stop=None, run_manager=None, **kwargs):
        prompt = messages[-1].content
        yield ChatGenerationChunk(message=AIMessageChunk(content="reply ", id=f"reply-{prompt}"))
        await GATES[prompt].wait()
        yield ChatGenerationChunk(message=AIMessageChunk(content=f"to {prompt}", id=f"reply-{prompt}"))


async def open_run(main, thread: str, name: str):
    body = {
        "threadId": thread,
        "runId": f"run-{name}",
        "state": {},
        "messages": [{"id": f"user-{name}", "role": "user", "content": name}],
        "tools": [],
        "context": [],
        "forwardedProps": {},
    }

    async def read_body() -> bytes:
        return json.dumps(body).encode()

    response = await main.invocations(SimpleNamespace(headers={}, body=read_body))
    async for chunk in response.body_iterator:
        yield json.loads(chunk.removeprefix("data: "))


async def read_until_text(events, seen: list[dict[str, Any]]) -> None:
    async for event in events:
        seen.append(event)
        if event["type"] == "TEXT_MESSAGE_CONTENT":
            return


async def drain(events, seen: list[dict[str, Any]]) -> None:
    async for event in events:
        seen.append(event)


def summary(seen: list[dict[str, Any]]) -> dict[str, Any]:
    return {
        "started": [e["runId"] for e in seen if e["type"] == "RUN_STARTED"],
        "ended": [[e["type"], e.get("runId") or e.get("message")] for e in seen if e["type"] in ("RUN_FINISHED", "RUN_ERROR")],
        "text": "".join(e["delta"] for e in seen if e["type"] == "TEXT_MESSAGE_CONTENT"),
    }


async def overlap(main, scenario: str, second_thread: str) -> dict[str, Any]:
    names = {key: f"{scenario}-{key}" for key in ("before", "first", "second", "after")}
    GATES.update({name: asyncio.Event() for name in names.values()})
    thread = f"{scenario}-thread"
    seen: dict[str, list[dict[str, Any]]] = {key: [] for key in names}

    # before
    GATES[names["before"]].set()
    await drain(open_run(main, thread, names["before"]), seen["before"])

    # overlap
    first = open_run(main, thread, names["first"])
    second = open_run(main, second_thread, names["second"])
    await read_until_text(first, seen["first"])
    await read_until_text(second, seen["second"])
    GATES[names["first"]].set()
    await drain(first, seen["first"])
    GATES[names["second"]].set()
    await drain(second, seen["second"])

    # after
    GATES[names["after"]].set()
    await drain(open_run(main, thread, names["after"]), seen["after"])

    # checkpoints
    graph = main.get_cached_agent()
    state = await graph.aget_state({"configurable": {"thread_id": thread}})
    return {
        **{key: summary(events) for key, events in seen.items()},
        "conversation": [message.content for message in state.values["messages"]],
    }


async def run() -> dict[str, Any]:
    sys.path[:0] = [PROJECT_ROOT, CONNECTION_ROOT]
    os.environ.pop("LOCAL_DEV", None)
    agent = importlib.import_module(f"{MODULE_NAME}.agent.agent")
    agent.ChatBedrockConverse = lambda **_kwargs: HeldModel()
    main = importlib.import_module(f"{MODULE_NAME}.agent.main")
    return {
        "differentThreads": await overlap(main, "different", "other-thread"),
        "sameThread": await overlap(main, "same", "same-thread"),
        "reusesAgent": main.get_agui_agent() is main.get_agui_agent(),
    }


print("RESULTS " + json.dumps(asyncio.run(run())), flush=True)
