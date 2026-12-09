#
# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: Apache-2.0
#
"""Call the lazy agent builders a py#agent workspace vends and report what each
call did. Used by lazy-build-runtime.spec.ts.

Usage: python run_checks.py <project root> <connection root> <fake_aws.py>
    <module name> <langchain runtime-config key> [<scenario>]

<project root> holds the agent project's module and pyproject.toml, and
<connection root> the agent-connection module, as in a workspace. Without a
scenario, every scenario runs in a fresh interpreter — the builders cache in
module state, so each needs an interpreter that has never built an agent — and
one line "RESULTS <json>" maps each name to its result.

The scenarios:

- `langchain` calls the vended `get_cached_agent()` three times with nothing
  patched. Its LangChain agent persists sessions in S3, so building it reads
  the bucket name from the `agentcore` runtime configuration that fake_aws.py
  serves. The first call reads a configuration with no entry for this agent,
  as a deployed runtime does while AgentCore is still creating it, and the
  later two read one with the entry in place. Counting the AppConfigData
  requests in fake_aws.py's log shows which calls built and which were served
  from the cache.

- `strands-build-failure` and `strands-constructor-failure` call the vended
  `get_agui_agent()`, which hands the agent's context manager from the `with`
  block it is entered in to a stack held for the life of the process. A Strands
  AG-UI agent with no connections reads nothing while it is built, so the
  failure stands in for the MCP, gateway or A2A client a connection generator
  splices into `get_agent`, which is what reads the runtime configuration. The
  two scenarios fail on either side of the hand-off: entering the agent's
  context, and constructing the AG-UI agent once it is entered.
"""

import importlib
import importlib.util
import json
import os
import subprocess
import sys
import tempfile
from contextlib import contextmanager
from typing import Any

ROOT, CONNECTION_ROOT, FAKE_AWS, MODULE_NAME, RC_KEY = sys.argv[1:6]

SCENARIOS = ("langchain", "strands-build-failure", "strands-constructor-failure")

BUILD_FAILURE = "runtime config not deployed"


def write_config(path: str, bucket: str | None) -> None:
    """Serve the `agentcore` namespace, with or without this agent's session storage."""
    runtimes = {RC_KEY: {"session": {"bucketName": bucket}}} if bucket else {}
    with open(path, "w") as f:
        json.dump({"agentRuntimes": runtimes}, f)


def read_log(path: str) -> list[dict[str, Any]]:
    if not os.path.exists(path):
        return []
    with open(path) as f:
        return [json.loads(line) for line in f if line.strip()]


def counts(log_file: str) -> dict[str, int]:
    """How many AppConfigData and Bedrock requests the SDK has sent so far."""
    log = read_log(log_file)
    return {
        "appConfigCalls": len([r for r in log if "modelId" not in r]),
        "modelCalls": len([r for r in log if "modelId" in r]),
    }


def failed(error: Exception) -> dict[str, str]:
    return {"type": type(error).__name__, "message": str(error)}


def scenario_langchain(config_file: str, log_file: str) -> dict[str, Any]:
    """The @cache'd LangChain accessor: a build that raises is not cached."""
    agent_module = importlib.import_module(f"{MODULE_NAME}.langchain_agent.agent")
    result: dict[str, Any] = {}

    write_config(config_file, bucket=None)
    try:
        agent_module.get_cached_agent()
        result["firstError"] = None
    except Exception as e:  # noqa: BLE001 - reported to the spec
        result["firstError"] = failed(e)
    result["afterFirst"] = counts(log_file)

    write_config(config_file, bucket="agent-sessions")
    second = agent_module.get_cached_agent()
    result["secondBuilt"] = second is not None
    result["afterSecond"] = counts(log_file)

    result["thirdIsSame"] = agent_module.get_cached_agent() is second
    result["afterThird"] = counts(log_file)
    return result


def scenario_strands(fail: str, log_file: str) -> dict[str, Any]:
    """The Strands AG-UI accessor: only a successful build is cached, and the
    agent's context is held open for the life of the process once it is."""
    main = importlib.import_module(f"{MODULE_NAME}.strands_agent.main")
    agui_agent_class = main.StrandsAgent
    real_get_agent = main.get_agent
    state = {"entries": 0, "open": 0, "closes": 0}
    pending_failures = {"enter": 1 if fail == "enter" else 0, "construct": 1 if fail == "construct" else 0}

    @contextmanager
    def counting_get_agent():
        """Stands in for a connected client that reads runtime configuration
        while the agent is built, counting what the accessor does with the
        context it is given."""
        state["entries"] += 1
        if pending_failures["enter"]:
            pending_failures["enter"] -= 1
            raise RuntimeError(BUILD_FAILURE)
        with real_get_agent() as agent:
            state["open"] += 1
            try:
                yield agent
            finally:
                state["open"] -= 1
                state["closes"] += 1

    class FailsOnce(agui_agent_class):
        def __init__(self, *args, **kwargs):
            if pending_failures["construct"]:
                pending_failures["construct"] -= 1
                raise RuntimeError(BUILD_FAILURE)
            super().__init__(*args, **kwargs)

    main.get_agent = counting_get_agent
    if fail == "construct":
        main.StrandsAgent = FailsOnce

    result: dict[str, Any] = {}
    try:
        main.get_agui_agent()
        result["firstError"] = None
    except Exception as e:  # noqa: BLE001 - reported to the spec
        result["firstError"] = failed(e)
    result["afterFirst"] = dict(state)

    second = main.get_agui_agent()
    result["secondBuilt"] = isinstance(second, agui_agent_class)
    result["afterSecond"] = dict(state)

    result["thirdIsSame"] = main.get_agui_agent() is second
    result["afterThird"] = dict(state)

    # What the vended lifespan handler does when the process shuts down.
    main._agent_stack.close()
    result["afterShutdown"] = dict(state)
    result["requests"] = counts(log_file)
    return result


def run_scenario(name: str) -> dict[str, Any]:
    work = tempfile.mkdtemp(prefix=f"{name}-")
    config_file = os.path.join(work, "config.json")
    log_file = os.path.join(work, "requests.log")
    write_config(config_file, bucket=None)
    os.chdir(work)

    spec = importlib.util.spec_from_file_location("fake_aws", FAKE_AWS)
    assert spec and spec.loader
    fake_aws = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(fake_aws)
    _server, port = fake_aws.start_server(config_file, log_file)
    os.environ["AWS_ENDPOINT_URL_APPCONFIGDATA"] = f"http://127.0.0.1:{port}"
    os.environ["AWS_ENDPOINT_URL_BEDROCK_RUNTIME"] = f"http://127.0.0.1:{port}"
    os.environ["AWS_ENDPOINT_URL_S3"] = f"http://127.0.0.1:{port}"
    os.environ["RUNTIME_CONFIG_APP_ID"] = "fake-app"
    os.environ.pop("LOCAL_DEV", None)

    sys.path[:0] = [ROOT, CONNECTION_ROOT]
    try:
        if name == "langchain":
            return scenario_langchain(config_file, log_file)
        return scenario_strands(
            "enter" if name == "strands-build-failure" else "construct", log_file
        )
    except Exception as e:  # noqa: BLE001 - reported to the spec
        return {"error": failed(e)}


if __name__ == "__main__":
    if len(sys.argv) > 6:
        print("\nRESULT " + json.dumps(run_scenario(sys.argv[6])), flush=True)
        # A LangChain agent leaves aiosqlite's non-daemon thread running, which
        # would keep the interpreter alive.
        os._exit(0)
    else:
        results: dict[str, Any] = {}
        for scenario_name in SCENARIOS:
            done = subprocess.run(
                [sys.executable, __file__, *sys.argv[1:6], scenario_name],
                capture_output=True,
                text=True,
                timeout=180,
            )
            lines = [line for line in done.stdout.splitlines() if line.startswith("RESULT ")]
            results[scenario_name] = (
                json.loads(lines[-1][len("RESULT ") :])
                if lines
                else {"crashed": done.returncode, "stdout": done.stdout[-4000:], "stderr": done.stderr[-4000:]}
            )
        print("RESULTS " + json.dumps(results), flush=True)
