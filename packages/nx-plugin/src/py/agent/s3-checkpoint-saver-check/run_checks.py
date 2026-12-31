#
# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: Apache-2.0
#
import asyncio
import importlib
import io
import json
import sys
from typing import Annotated, Any, TypedDict

from botocore.exceptions import ClientError
from langgraph.channels.delta import DeltaChannel
from langgraph.checkpoint.base import empty_checkpoint
from langgraph.checkpoint.memory import InMemorySaver
from langgraph.graph import START, StateGraph

CONNECTION_ROOT, CONNECTION_MODULE = sys.argv[1:3]
sys.path.insert(0, CONNECTION_ROOT)
S3CheckpointSaver = importlib.import_module(
    f"{CONNECTION_MODULE}.core.s3_checkpoint_saver_langchain"
).S3CheckpointSaver

THREAD = "thread"
IDS = [f"checkpoint-{n}" for n in range(1, 5)]
NAMESPACES = ["", "child:task"]


class FakeS3:
    def __init__(self) -> None:
        self.objects: dict[str, bytes] = {}
        self.listed: list[str] = []

    def put_object(self, Bucket: str, Key: str, Body: str, ContentType: str) -> None:
        self.objects[Key] = Body.encode()

    def get_object(self, Bucket: str, Key: str) -> dict[str, Any]:
        if Key not in self.objects:
            raise ClientError({"Error": {"Code": "NoSuchKey"}}, "GetObject")
        return {"Body": io.BytesIO(self.objects[Key])}

    def get_paginator(self, operation: str) -> "FakeS3":
        return self

    def paginate(self, Bucket: str, Prefix: str) -> list[dict[str, Any]]:
        self.listed.append(Prefix)
        return [{"Contents": [{"Key": key} for key in sorted(self.objects) if key.startswith(Prefix)]}]


def config_for(checkpoint_ns: str, checkpoint_id: str | None = None) -> dict[str, Any]:
    configurable = {"thread_id": THREAD, "checkpoint_ns": checkpoint_ns}
    return {"configurable": configurable | ({"checkpoint_id": checkpoint_id} if checkpoint_id else {})}


def checkpoint_args(checkpoint_id: str, step: int) -> tuple[Any, Any, Any]:
    metadata = {"source": "loop" if step % 2 else "input", "step": step, "parents": {"": "parent-graph-checkpoint"}}
    return empty_checkpoint() | {"id": checkpoint_id}, metadata, {}


def describe(saved: Any) -> Any:
    if saved is None:
        return None
    return {
        "config": saved.config["configurable"],
        "parent": saved.parent_config and saved.parent_config["configurable"],
        "writes": saved.pending_writes,
    }


async def seed(saver: Any, use_async: bool) -> None:
    for checkpoint_ns in NAMESPACES:
        config = config_for(checkpoint_ns)
        for step, checkpoint_id in enumerate(IDS[:3]):
            args = checkpoint_args(checkpoint_id, step)
            config = await saver.aput(config, *args) if use_async else saver.put(config, *args)
            writes = [("log", checkpoint_id)]
            await saver.aput_writes(config, writes, "task") if use_async else saver.put_writes(config, writes, "task")
        fork = config_for(checkpoint_ns, IDS[0])
        args = checkpoint_args(IDS[3], 3)
        await saver.aput(fork, *args) if use_async else saver.put(fork, *args)


async def read(saver: Any, use_async: bool) -> dict[str, Any]:
    async def get(config: Any) -> Any:
        return describe(await saver.aget_tuple(config) if use_async else saver.get_tuple(config))

    async def find(config: Any, **options: Any) -> list[Any]:
        if use_async:
            return [describe(saved) async for saved in saver.alist(config, **options)]
        return [describe(saved) for saved in saver.list(config, **options)]

    results: dict[str, Any] = {}
    for checkpoint_ns in NAMESPACES:
        thread = config_for(checkpoint_ns)
        pinned = config_for(checkpoint_ns, IDS[1])
        by_input = {"source": "input"}
        before = config_for(checkpoint_ns, IDS[2])
        results[checkpoint_ns or "root"] = {
            "latest": await get(thread),
            "byId": {checkpoint_id: await get(config_for(checkpoint_ns, checkpoint_id)) for checkpoint_id in IDS},
            "missing": await get(config_for(checkpoint_ns, "missing")),
            "list": await find(thread),
            "filter": await find(thread, filter=by_input),
            "filterThenLimit": await find(thread, filter=by_input, limit=1),
            "filterBeforeAndLimit": await find(thread, filter=by_input, before=before, limit=1),
            "limit": await find(thread, limit=2),
            "limitAboveCount": await find(thread, limit=10),
            "limitZero": await find(thread, limit=0),
            "limitNegative": await find(thread, limit=-1),
            "checkpointId": await find(pinned),
            "checkpointIdMissing": await find(config_for(checkpoint_ns, "missing")),
            "checkpointIdFilteredOut": await find(pinned, filter=by_input),
            "checkpointIdNotBefore": await find(pinned, before=pinned),
        }
    return results


def append(state: list[str], writes: list[list[str]]) -> list[str]:
    return state + [item for write in writes for item in write]


class State(TypedDict):
    log: Annotated[list[str], DeltaChannel(append)]


async def run_turns(saver: Any, use_async: bool) -> dict[str, Any]:
    seen: list[list[str]] = []

    def reply(state: State) -> dict[str, list[str]]:
        seen.append(state["log"])
        return {"log": ["reply"]}

    graph = StateGraph(State)
    graph.add_node("reply", reply)
    graph.add_edge(START, "reply")
    app = graph.compile(checkpointer=saver)

    thread = config_for("")
    for text in ("one", "two", "three"):
        await app.ainvoke({"log": [text]}, thread) if use_async else app.invoke({"log": [text]}, thread)
    state = await app.aget_state(thread) if use_async else app.get_state(thread)
    return {"seen": seen, "final": state.values.get("log")}


def read_released_checkpoint() -> dict[str, Any]:
    client = FakeS3()
    saver = S3CheckpointSaver("bucket", s3_client=client)
    released_config = saver.put(config_for(""), *checkpoint_args(IDS[0], 0))
    [key] = client.objects
    released = json.loads(client.objects[key])
    released.pop("parent_checkpoint_id", None)
    client.objects[key] = json.dumps(released).encode()

    loaded = describe(saver.get_tuple(released_config))
    saver.put(released_config, *checkpoint_args(IDS[1], 1))
    return {"loaded": loaded, "next": describe(saver.get_tuple(config_for("")))}


async def read_filtered_writes(use_async: bool) -> list[str]:
    client = FakeS3()
    saver = S3CheckpointSaver("bucket", s3_client=client)
    await seed(saver, use_async)
    client.listed.clear()
    options = {"filter": {"source": "input"}}
    if use_async:
        [_ async for _ in saver.alist(config_for(""), **options)]
    else:
        list(saver.list(config_for(""), **options))
    return [prefix.split("/")[-2] for prefix in client.listed if "/writes/" in prefix]


async def main() -> None:
    results: dict[str, Any] = {"released": read_released_checkpoint()}
    for mode, use_async in (("sync", False), ("async", True)):
        results[mode] = {"filteredWrites": await read_filtered_writes(use_async)}
        for name, create in (
            ("reference", InMemorySaver),
            ("s3", lambda: S3CheckpointSaver("bucket", s3_client=FakeS3())),
        ):
            saver = create()
            await seed(saver, use_async)
            results[mode][name] = {"reads": await read(saver, use_async), "turns": await run_turns(create(), use_async)}
    print("RESULTS " + json.dumps(results))


asyncio.run(main())
