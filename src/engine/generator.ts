import { GeneratedFile, SubmissionConfig } from '../types/ple';

function yamlEscape(value: string): string {
  return value.replace(/"/g, '\\"');
}

function buildSubmissionYaml(c: SubmissionConfig): string {
  if (c.architecture === 'pi-template') {
    return `name: "${yamlEscape(c.name)}"
model_api: "${yamlEscape(c.modelId)}"
install: |
  npm ci
  pip install --no-cache-dir -r requirements.txt
serve: "python3 serve.py"
`;
  }

  return `name: "${yamlEscape(c.name)}"
model_api: "${yamlEscape(c.modelId)}"
install: |
  pip install --no-cache-dir -r requirements.txt
serve: "python3 serve.py"
`;
}

function buildServePy(c: SubmissionConfig): string {
  return `"""PLE WebSocket server entry point (${c.name}).

Binds strictly to 0.0.0.0:$PORT within 120 seconds, handles one task session
per container, and delegates execution to harness.solve(task, bridge).
"""

import asyncio
import logging
import os
import signal
import sys
import websockets

from harness import solve
from taskbridge import TaskBridge

logging.basicConfig(
    level=os.environ.get("LOG_LEVEL", "INFO"),
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)
logger = logging.getLogger("ple.serve")


async def handle_connection(websocket) -> None:
    bridge = TaskBridge(websocket)
    try:
        task = await bridge.wait_for_task()
        logger.info("Received task session=%s workdir=%s", task.get("session"), task.get("workdir"))
        final_message = await solve(task, bridge)
        if not bridge.done_sent:
            await bridge.send_done(final_message or "Completed task.")
    except asyncio.CancelledError:
        logger.warning("Task session cancelled by orchestrator.")
        if not bridge.done_sent:
            await bridge.send_done("Cancelled cleanly; partial deliverables preserved.")
    except Exception as exc:
        logger.exception("Unhandled error during task solve")
        if not bridge.done_sent:
            await bridge.send_error(str(exc))
    finally:
        await bridge.close()


async def main() -> None:
    host = "0.0.0.0"
    port = int(os.environ.get("PORT", "8080"))
    max_msg_bytes = 24 * 1024 * 1024  # accommodates 10 MB base64 payloads + JSON overhead

    stop_event = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGTERM, signal.SIGINT):
        try:
            loop.add_signal_handler(sig, stop_event.set)
        except NotImplementedError:
            pass

    async with websockets.serve(
        handle_connection,
        host,
        port,
        max_size=max_msg_bytes,
        ping_interval=None,
    ):
        logger.info("Listening on ws://%s:%d", host, port)
        await stop_event.wait()


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        sys.exit(0)
`;
}

function buildTaskBridgePy(c: SubmissionConfig): string {
  return `"""PLE Protocol v1 WebSocket bridge helper.

Handles request/result correlation, background cancel watching,
usage reporting, and clean done/error termination.
"""

import asyncio
import json
import uuid
from typing import Any, Dict, Optional


class TaskCancelled(Exception):
    """Raised when orchestrator sends {"type": "cancel"}."""


class TaskBridge:
    def __init__(self, websocket) -> None:
        self.ws = websocket
        self.pending: Dict[str, asyncio.Future] = {}
        self.cancelled = asyncio.Event()
        self.done_sent = False
        self._reader_task: Optional[asyncio.Task] = None
        self._initial_task_future: Optional[asyncio.Future] = None

    async def wait_for_task(self) -> Dict[str, Any]:
        loop = asyncio.get_running_loop()
        self._initial_task_future = loop.create_future()
        self._reader_task = asyncio.create_task(self._read_loop())
        return await self._initial_task_future

    async def _read_loop(self) -> None:
        try:
            async for raw in self.ws:
                msg = json.loads(raw)
                mtype = msg.get("type")

                if mtype == "task" and self._initial_task_future and not self._initial_task_future.done():
                    self._initial_task_future.set_result(msg)
                elif mtype == "cancel":
                    self.cancelled.set()
                    for fut in self.pending.values():
                        if not fut.done():
                            fut.set_exception(TaskCancelled("Task cancelled by orchestrator"))
                elif mtype == "result":
                    req_id = msg.get("id")
                    fut = self.pending.pop(req_id, None)
                    if fut and not fut.done():
                        fut.set_result(msg)
        except Exception as exc:
            if self._initial_task_future and not self._initial_task_future.done():
                self._initial_task_future.set_exception(exc)
            for fut in self.pending.values():
                if not fut.done():
                    fut.set_exception(exc)

    async def request(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        if self.cancelled.is_set():
            raise TaskCancelled("Task already cancelled")

        req_id = str(uuid.uuid4())
        loop = asyncio.get_running_loop()
        fut = loop.create_future()
        self.pending[req_id] = fut

        message = {"id": req_id, **payload}
        await self.ws.send(json.dumps(message))
        return await fut

    async def exec(self, command: str, timeout_sec: int = ${c.execTimeoutSec}) -> Dict[str, Any]:
        return await self.request({
            "type": "exec",
            "command": command,
            "timeout_sec": timeout_sec,
        })

    async def read_file(self, path: str) -> Dict[str, Any]:
        return await self.request({
            "type": "read_file",
            "path": path,
        })

    async def write_file(self, path: str, content_b64: str, append: bool = False) -> Dict[str, Any]:
        return await self.request({
            "type": "write_file",
            "path": path,
            "content_b64": content_b64,
            "append": append,
        })

    async def http(self, server: str, method: str, path: str, body: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        return await self.request({
            "type": "http",
            "server": server,
            "method": method,
            "path": path,
            "body": body or {},
        })

    async def send_usage(self, input_tokens: int, output_tokens: int, model: str, cache_read_tokens: int = 0) -> None:
        await self.ws.send(json.dumps({
            "type": "usage",
            "model": model,
            "input_tokens": input_tokens,
            "output_tokens": output_tokens,
            "cache_read_tokens": cache_read_tokens,
        }))

    async def send_log(self, message: str) -> None:
        await self.ws.send(json.dumps({
            "type": "log",
            "message": message,
        }))

    async def send_done(self, final_message: str) -> None:
        if self.done_sent:
            return
        self.done_sent = True
        await self.ws.send(json.dumps({
            "type": "done",
            "final_message": final_message,
        }))

    async def send_error(self, message: str) -> None:
        if self.done_sent:
            return
        self.done_sent = True
        await self.ws.send(json.dumps({
            "type": "error",
            "message": message,
        }))

    async def close(self) -> None:
        if self._reader_task and not self._reader_task.done():
            self._reader_task.cancel()
`;
}

function buildModularHarnessPy(c: SubmissionConfig): string {
  const escapedNote = c.harnessNote.replace(/"""/g, '\\"\\"\\"');
  return `"""Main agent solve loop for ${c.name}.

Tracks elapsed wall-clock budget against limits.agent_timeout_sec,
discovers and summarizes MCP servers, emits usage per model call,
and exits cleanly on cancel or completion.
"""

from pathlib import Path
import time
from typing import Any, Dict, List

from llm.client import LLMClient
from taskbridge import TaskBridge, TaskCancelled
from tools.mcp import discover_and_summarize_mcp
from tools.registry import TOOL_SCHEMAS, execute_tool_call

NOTE = """${escapedNote}"""
SYSTEM_PROMPT_PATH = Path(__file__).resolve().parent / "prompts" / "system.md"
RESERVE_FINISH_SEC = 90


async def solve(task: Dict[str, Any], bridge: TaskBridge) -> str:
    start_ts = time.monotonic()
    limits = task.get("limits", {})
    agent_timeout_sec = min(int(limits.get("agent_timeout_sec", ${c.agentTimeoutSec})), ${c.agentTimeoutSec})
    workdir = task.get("workdir", "/app")
    instruction = task.get("instruction", "")
    mcp_servers = task.get("mcp_servers", [])

    system_prompt = SYSTEM_PROMPT_PATH.read_text(encoding="utf-8")
    if NOTE.strip():
        system_prompt = f"{system_prompt}\\n\\nAdditional Strategy Note:\\n{NOTE.strip()}"

    mcp_catalog = await discover_and_summarize_mcp(bridge, mcp_servers, max_kb=${c.mcpSummaryLimitKb})

    initial_user_msg = (
        f"Working directory: {workdir}\\n"
        f"Agent timeout budget: {agent_timeout_sec}s\\n"
        f"Available MCP servers (summarized):\\n{mcp_catalog}\\n\\n"
        f"Task Instruction:\\n{instruction}"
    )

    messages: List[Dict[str, Any]] = [{"role": "user", "content": initial_user_msg}]
    client = LLMClient()
    deliverables_touched: List[str] = []

    try:
        while True:
            if bridge.cancelled.is_set():
                raise TaskCancelled("Cancelled before model turn")

            elapsed = time.monotonic() - start_ts
            remaining = agent_timeout_sec - elapsed
            if remaining <= RESERVE_FINISH_SEC:
                await bridge.send_log(f"Approaching timeout ({elapsed:.1f}s/{agent_timeout_sec}s); wrapping up.")
                break

            response = await client.chat_turn(
                system_prompt=system_prompt,
                messages=messages,
                tools=TOOL_SCHEMAS,
                cancelled_event=bridge.cancelled,
            )

            usage = response.get("usage", {})
            await bridge.send_usage(
                input_tokens=int(usage.get("input_tokens", 0)),
                output_tokens=int(usage.get("output_tokens", 0)),
                model=client.model_name,
                cache_read_tokens=int(usage.get("cache_read_tokens", 0)),
            )

            assistant_msg = response["assistant_message"]
            messages.append(assistant_msg)
            tool_calls = response.get("tool_calls", [])

            if not tool_calls:
                text = response.get("text", "").strip()
                if text:
                    return text
                break

            tool_results = []
            for call in tool_calls:
                result_text, touched_path = await execute_tool_call(
                    bridge=bridge,
                    workdir=workdir,
                    name=call["name"],
                    arguments=call["arguments"],
                    limits=limits,
                )
                if touched_path and touched_path not in deliverables_touched:
                    deliverables_touched.append(touched_path)
                tool_results.append({
                    "tool_call_id": call["id"],
                    "name": call["name"],
                    "content": result_text,
                })

            messages.append(client.format_tool_results(tool_results))

    except TaskCancelled:
        summary_paths = ", ".join(deliverables_touched) if deliverables_touched else "none yet"
        return f"Session cancelled cleanly. Deliverables written so far: {summary_paths}."

    summary_paths = ", ".join(deliverables_touched) if deliverables_touched else "see workdir"
    return f"Completed physical engineering task. Key deliverables: {summary_paths}."
`;
}

function buildPiHarnessPy(c: SubmissionConfig): string {
  const escapedNote = c.harnessNote.replace(/"""/g, '\\"\\"\\"');
  return `"""Pi-template harness wrapper for ${c.name}.

Customizes THINKING and NOTE injected into the Pi agent loop.
"""

import asyncio
import json
import os
from typing import Any, Dict

from taskbridge import TaskBridge

THINKING = "${c.thinkingLevel}"
NOTE = """${escapedNote}"""


async def solve(task: Dict[str, Any], bridge: TaskBridge) -> str:
    env = os.environ.copy()
    env["PI_THINKING"] = THINKING
    env["PI_SYSTEM_NOTE"] = NOTE
    env["PLE_TASK_JSON"] = json.dumps(task)

    proc = await asyncio.create_subprocess_exec(
        "npx",
        "--no-install",
        "pi",
        "--tools",
        "task-tools.ts",
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
        env=env,
    )

    try:
        while proc.returncode is None:
            if bridge.cancelled.is_set():
                proc.terminate()
                break
            await asyncio.sleep(0.5)
        stdout, stderr = await proc.communicate()
    except Exception:
        proc.kill()
        raise

    output = stdout.decode("utf-8", errors="replace").strip()
    if not output:
        err = stderr.decode("utf-8", errors="replace").strip()
        return f"Pi run finished (exit={proc.returncode}). {err[:400]}"
    return output[-4000:]
`;
}

function buildLlmClientPy(c: SubmissionConfig): string {
  const isAnthropic = c.providerRoute === 'google-cloud' && c.modelId.toLowerCase().includes('claude');
  return `"""Provider-agnostic LLM client for PLE.

Reads MODEL_NAME plus ANTHROPIC_BASE_URL/ANTHROPIC_API_KEY (Claude routes)
or MODEL_BASE_URL/MODEL_API_KEY (OpenAI-compatible routes like NIM or llama.cpp).
"""

import asyncio
import json
import os
from typing import Any, Dict, List

import httpx

from llm.retry import with_retry


class LLMClient:
    def __init__(self) -> None:
        self.model_name = os.environ.get("MODEL_NAME", "${c.modelId.replace(/^openai-compatible\//, '')}")
        self.anthropic_base = os.environ.get("ANTHROPIC_BASE_URL", "").rstrip("/")
        self.anthropic_key = os.environ.get("ANTHROPIC_API_KEY", "")
        self.openai_base = os.environ.get("MODEL_BASE_URL", "${c.baseUrl}").rstrip("/")
        self.openai_key = os.environ.get("MODEL_API_KEY") or os.environ.get("${c.apiKeyEnvVar}", "")

        self.use_anthropic = bool(self.anthropic_base and self.anthropic_key) or (
            ${isAnthropic ? 'True' : 'False'} and "claude" in self.model_name.lower()
        )
        self.enable_prompt_caching = ${c.enablePromptCaching ? 'True' : 'False'}
        self.omit_sampling_params = ${c.omitSamplingParams ? 'True' : 'False'}
        self.max_tokens = ${c.maxTokens}
        self.stream = ${c.streamResponses ? 'True' : 'False'}

    async def chat_turn(
        self,
        system_prompt: str,
        messages: List[Dict[str, Any]],
        tools: List[Dict[str, Any]],
        cancelled_event: asyncio.Event,
    ) -> Dict[str, Any]:
        if self.use_anthropic:
            return await self._anthropic_turn(system_prompt, messages, tools, cancelled_event)
        return await self._openai_turn(system_prompt, messages, tools, cancelled_event)

    async def _anthropic_turn(
        self,
        system_prompt: str,
        messages: List[Dict[str, Any]],
        tools: List[Dict[str, Any]],
        cancelled_event: asyncio.Event,
    ) -> Dict[str, Any]:
        system_block: Any = system_prompt
        if self.enable_prompt_caching:
            system_block = [{"type": "text", "text": system_prompt, "cache_control": {"type": "ephemeral"}}]

        prepared_msgs = json.loads(json.dumps(messages))
        if self.enable_prompt_caching and prepared_msgs:
            last = prepared_msgs[-1]
            if isinstance(last.get("content"), str):
                last["content"] = [
                    {"type": "text", "text": last["content"], "cache_control": {"type": "ephemeral"}}
                ]
            elif isinstance(last.get("content"), list) and last["content"]:
                last["content"][-1]["cache_control"] = {"type": "ephemeral"}

        payload: Dict[str, Any] = {
            "model": self.model_name,
            "max_tokens": self.max_tokens,
            "system": system_block,
            "messages": prepared_msgs,
            "tools": [
                {
                    "name": t["function"]["name"],
                    "description": t["function"]["description"],
                    "input_schema": t["function"]["parameters"],
                }
                for t in tools
            ],
        }

        if not self.omit_sampling_params:
            payload["temperature"] = 0.2

        headers = {
            "x-api-key": self.anthropic_key,
            "anthropic-version": "2023-06-01",
            "content-type": "application/json",
        }
        url = f"{self.anthropic_base or 'https://api.anthropic.com'}/v1/messages"

        async def _call() -> Dict[str, Any]:
            async with httpx.AsyncClient(timeout=300.0) as http:
                resp = await http.post(url, headers=headers, json=payload)
                resp.raise_for_status()
                return resp.json()

        data = await with_retry(_call, max_attempts=${c.retryMaxAttempts}, cancelled_event=cancelled_event)
        content_blocks = data.get("content", [])
        tool_calls = []
        text_parts = []
        for blk in content_blocks:
            if blk.get("type") == "text":
                text_parts.append(blk.get("text", ""))
            elif blk.get("type") == "tool_use":
                tool_calls.append({
                    "id": blk["id"],
                    "name": blk["name"],
                    "arguments": blk.get("input", {}),
                })

        usage = data.get("usage", {})
        return {
            "assistant_message": {"role": "assistant", "content": content_blocks},
            "text": "\\n".join(text_parts),
            "tool_calls": tool_calls,
            "usage": {
                "input_tokens": usage.get("input_tokens", 0),
                "output_tokens": usage.get("output_tokens", 0),
                "cache_read_tokens": usage.get("cache_read_input_tokens", 0),
            },
        }

    async def _openai_turn(
        self,
        system_prompt: str,
        messages: List[Dict[str, Any]],
        tools: List[Dict[str, Any]],
        cancelled_event: asyncio.Event,
    ) -> Dict[str, Any]:
        payload: Dict[str, Any] = {
            "model": self.model_name,
            "max_tokens": self.max_tokens,
            "messages": [{"role": "system", "content": system_prompt}, *messages],
            "tools": tools,
            "stream": False,
        }
        headers = {
            "Authorization": f"Bearer {self.openai_key or 'dummy-local-key'}",
            "Content-Type": "application/json",
        }
        url = f"{self.openai_base}/chat/completions"

        async def _call() -> Dict[str, Any]:
            async with httpx.AsyncClient(timeout=300.0) as http:
                resp = await http.post(url, headers=headers, json=payload)
                resp.raise_for_status()
                return resp.json()

        data = await with_retry(_call, max_attempts=${c.retryMaxAttempts}, cancelled_event=cancelled_event)
        choice = data["choices"][0]["message"]
        raw_calls = choice.get("tool_calls", [])
        tool_calls = []
        for tc in raw_calls:
            fn = tc.get("function", {})
            args_raw = fn.get("arguments", "{}")
            args = json.loads(args_raw) if isinstance(args_raw, str) else args_raw
            tool_calls.append({
                "id": tc["id"],
                "name": fn["name"],
                "arguments": args,
            })

        usage = data.get("usage", {})
        return {
            "assistant_message": choice,
            "text": choice.get("content") or "",
            "tool_calls": tool_calls,
            "usage": {
                "input_tokens": usage.get("prompt_tokens", 0),
                "output_tokens": usage.get("completion_tokens", 0),
                "cache_read_tokens": 0,
            },
        }

    def format_tool_results(self, results: List[Dict[str, Any]]) -> Dict[str, Any]:
        if self.use_anthropic:
            return {
                "role": "user",
                "content": [
                    {
                        "type": "tool_result",
                        "tool_use_id": r["tool_call_id"],
                        "content": r["content"],
                    }
                    for r in results
                ],
            }
        # OpenAI-compatible returns one message per tool result; wrap first or adapt in loop
        first = results[0]
        return {
            "role": "tool",
            "tool_call_id": first["tool_call_id"],
            "content": first["content"],
        }
`;
}

function buildLlmRetryPy(c: SubmissionConfig): string {
  return `"""Exponential backoff retry helper for 429 and 5xx responses (never retries 400s)."""

import asyncio
import random
from typing import Awaitable, Callable, TypeVar

import httpx

T = TypeVar("T")


async def with_retry(
    fn: Callable[[], Awaitable[T]],
    max_attempts: int = ${c.retryMaxAttempts},
    base_delay_sec: float = 1.5,
    cancelled_event: asyncio.Event | None = None,
) -> T:
    last_exc: Exception | None = None
    for attempt in range(1, max_attempts + 1):
        if cancelled_event and cancelled_event.is_set():
            raise asyncio.CancelledError("Cancelled during retry backoff")
        try:
            return await fn()
        except httpx.HTTPStatusError as exc:
            status = exc.response.status_code
            # Do not retry client errors such as 400 Bad Request
            if 400 <= status < 500 and status != 429:
                raise
            last_exc = exc
        except (httpx.TimeoutException, httpx.TransportError) as exc:
            last_exc = exc

        if attempt == max_attempts:
            break
        jitter = random.uniform(0.0, 0.5)
        delay = min(45.0, base_delay_sec * (2 ** (attempt - 1)) + jitter)
        await asyncio.sleep(delay)

    assert last_exc is not None
    raise last_exc
`;
}

function buildToolsRegistryPy(c: SubmissionConfig): string {
  return `"""Tool schemas exposed to the LLM and dispatcher onto PLE TaskBridge calls."""

from typing import Any, Dict, Optional, Tuple

from taskbridge import TaskBridge
from tools.files import read_file_b64, write_file_chunked
from tools.mcp import call_mcp_tool
from tools.shell import run_exec

TOOL_SCHEMAS = [
    {
        "type": "function",
        "function": {
            "name": "exec",
            "description": (
                "Execute a stateless bash -c command in the task container. "
                "Working directory resets each call; chain cd and commands with &&."
            ),
            "parameters": {
                "type": "object",
                "properties": {
                    "command": {"type": "string"},
                    "timeout_sec": {"type": "integer", "default": ${c.execTimeoutSec}},
                },
                "required": ["command"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "read_file",
            "description": "Read a file inside the task container via protocol read_file.",
            "parameters": {
                "type": "object",
                "properties": {"path": {"type": "string"}},
                "required": ["path"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "write_file",
            "description": "Write a UTF-8 file inside the task container (auto-chunked >${c.maxWriteChunkMb} MB).",
            "parameters": {
                "type": "object",
                "properties": {
                    "path": {"type": "string"},
                    "content": {"type": "string"},
                },
                "required": ["path", "content"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "mcp_call",
            "description": "Invoke an MCP server tool via protocol http request.",
            "parameters": {
                "type": "object",
                "properties": {
                    "server": {"type": "string"},
                    "tool_name": {"type": "string"},
                    "arguments": {"type": "object"},
                },
                "required": ["server", "tool_name", "arguments"],
            },
        },
    },
]


async def execute_tool_call(
    bridge: TaskBridge,
    workdir: str,
    name: str,
    arguments: Dict[str, Any],
    limits: Dict[str, Any],
) -> Tuple[str, Optional[str]]:
    if name == "exec":
        out = await run_exec(
            bridge,
            command=arguments["command"],
            timeout_sec=int(arguments.get("timeout_sec", ${c.execTimeoutSec})),
        )
        return out, None

    if name == "read_file":
        text = await read_file_b64(bridge, path=arguments["path"])
        return text, None

    if name == "write_file":
        path = arguments["path"]
        status = await write_file_chunked(
            bridge,
            path=path,
            content=arguments["content"],
            max_chunk_bytes=min(int(limits.get("max_write_bytes", ${c.maxWriteChunkMb * 1024 * 1024})), ${c.maxWriteChunkMb * 1024 * 1024}),
        )
        return status, path

    if name == "mcp_call":
        res = await call_mcp_tool(
            bridge,
            server=arguments["server"],
            tool_name=arguments["tool_name"],
            arguments=arguments.get("arguments", {}),
        )
        return res, None

    return f"Unknown tool: {name}", None
`;
}

function buildToolsShellPy(c: SubmissionConfig): string {
  return `"""Stateless bash -c execution helper."""

from taskbridge import TaskBridge


async def run_exec(bridge: TaskBridge, command: str, timeout_sec: int = ${c.execTimeoutSec}) -> str:
    res = await bridge.exec(command=command, timeout_sec=timeout_sec)
    exit_code = res.get("exit_code", -1)
    output = res.get("output", "")
    timed_out = res.get("timed_out", False)
    truncated = res.get("truncated", False)
    flags = []
    if timed_out:
        flags.append("TIMED_OUT")
    if truncated:
        flags.append("TRUNCATED")
    flag_str = f" [{' '.join(flags)}]" if flags else ""
    return f"exit_code={exit_code}{flag_str}\\n{output}"
`;
}

function buildToolsFilesPy(c: SubmissionConfig): string {
  return `"""Base64 read_file and chunked write_file (> ${c.maxWriteChunkMb} MB append) helpers."""

import base64
from taskbridge import TaskBridge


async def read_file_b64(bridge: TaskBridge, path: str) -> str:
    res = await bridge.read_file(path)
    if not res.get("ok"):
        return f"ERROR: could not read {path}"
    raw = base64.b64decode(res.get("content_b64", ""))
    return raw.decode("utf-8", errors="replace")


async def write_file_chunked(
    bridge: TaskBridge,
    path: str,
    content: str,
    max_chunk_bytes: int = ${c.maxWriteChunkMb * 1024 * 1024},
) -> str:
    raw = content.encode("utf-8")
    if len(raw) == 0:
        res = await bridge.write_file(path, "", append=False)
        return f"Wrote 0 bytes to {path} (ok={res.get('ok')})"

    offset = 0
    chunk_index = 0
    while offset < len(raw):
        chunk = raw[offset : offset + max_chunk_bytes]
        b64 = base64.b64encode(chunk).decode("ascii")
        res = await bridge.write_file(path, b64, append=(chunk_index > 0))
        if not res.get("ok"):
            return f"ERROR writing chunk {chunk_index} to {path}"
        offset += len(chunk)
        chunk_index += 1

    return f"Wrote {len(raw)} bytes to {path} in {chunk_index} chunk(s)."
`;
}

function buildToolsMcpPy(c: SubmissionConfig): string {
  return `"""MCP server http discovery and tool-catalog summarization.

Some PLE tasks expose MCP tools/list schemas > 500 KB. Summarizing them
keeps the agent context compact and prevents prompt bloat.
"""

import json
from typing import Any, Dict, List
from taskbridge import TaskBridge


async def discover_and_summarize_mcp(
    bridge: TaskBridge,
    mcp_servers: List[Dict[str, Any]],
    max_kb: int = ${c.mcpSummaryLimitKb},
) -> str:
    if not mcp_servers:
        return "No MCP servers attached to this task."

    lines: List[str] = []
    budget_bytes = max_kb * 1024

    for srv in mcp_servers:
        name = srv.get("name") or srv.get("id") or "mcp"
        res = await bridge.http(
            server=name,
            method="POST",
            path="/mcp",
            body={"jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {}},
        )
        tools = res.get("body", {}).get("result", {}).get("tools", [])
        lines.append(f"- Server '{name}': {len(tools)} tools")
        for t in tools:
            desc = (t.get("description") or "").replace("\\n", " ")[:120]
            arg_keys = list((t.get("inputSchema") or {}).get("properties", {}).keys())
            lines.append(f"  * {t.get('name')}({', '.join(arg_keys[:8])}): {desc}")

    joined = "\\n".join(lines)
    if len(joined.encode("utf-8")) > budget_bytes:
        return joined.encode("utf-8")[:budget_bytes].decode("utf-8", errors="ignore") + "\\n...[truncated]"
    return joined


async def call_mcp_tool(
    bridge: TaskBridge,
    server: str,
    tool_name: str,
    arguments: Dict[str, Any],
) -> str:
    res = await bridge.http(
        server=server,
        method="POST",
        path="/mcp",
        body={
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {"name": tool_name, "arguments": arguments},
        },
    )
    return json.dumps(res.get("body", res), indent=2)[:24000]
`;
}

function buildRequirementsTxt(c: SubmissionConfig): string {
  if (c.architecture === 'pi-template') {
    return `websockets==14.1
httpx==0.28.1
`;
  }
  return `websockets==14.1
httpx==0.28.1
pydantic==2.10.6
`;
}

function resolveDockerModelBaseUrl(c: SubmissionConfig): string {
  if (c.providerRoute === 'local-llamacpp') {
    if (c.executionPattern === 'kaggle-pattern-a' || c.llamaTopology === 'kaggle-tunnel') {
      return c.localTunnelUrl;
    }
    return 'http://host.docker.internal:8080/v1';
  }
  if (c.executionPattern === 'kaggle-pattern-a') {
    return c.localTunnelUrl;
  }
  return c.baseUrl;
}

export function buildLlamaServerCommand(c: SubmissionConfig): string {
  const modelSourceFlag =
    c.llamaModelSource === 'local-gguf'
      ? `-m "${c.llamaGgufPath || `./models/${c.modelId.split('/').pop() || 'model'}.gguf`}"`
      : `-hf "${c.llamaHfRepo || 'ggml-org/gemma-4-26B-A4B-it-GGUF:Q4_K_M'}"`;

  const lines = [
    'llama-server \\',
    `  ${modelSourceFlag} \\`,
    `  -c ${c.llamaContextSize} \\`,
    `  -ngl ${c.llamaGpuLayers} \\`,
  ];

  if (c.llamaCpuMoe) {
    lines.push('  --cpu-moe \\');
    if (c.llamaNCpuMoe && c.llamaNCpuMoe > 0) {
      lines.push(`  --n-cpu-moe ${c.llamaNCpuMoe} \\`);
    }
  }

  lines.push(`  -ctk ${c.llamaKvCacheType} -ctv ${c.llamaKvCacheType} \\`);

  if (c.llamaFlashAttn) {
    lines.push('  -fa on \\');
  }
  if (c.llamaJinja) {
    lines.push('  --jinja \\');
  }

  lines.push('  --host 0.0.0.0 \\');
  lines.push('  --port 8080');
  return lines.join('\n');
}

function buildEnvExample(c: SubmissionConfig): string {
  if (c.providerRoute === 'google-cloud') {
    return `# Runtime-injected by PLE eval container (never commit real secrets)
ANTHROPIC_BASE_URL=
ANTHROPIC_API_KEY=
MODEL_NAME=${c.modelId.replace(/^google-cloud\//, '')}

# Local Vertex proxy variables (set outside git repo before eval/run.py)
VERTEXAI_PROJECT=${c.vertexProject}
MODEL_PROXY_URL=${c.modelProxyUrl}
MODEL_PROXY_KEY=local-proxy-secret
`;
  }
  if (c.providerRoute === 'nvidia-nim') {
    return `# OpenAI-compatible commercial route (load via Kaggle Secrets or private .env)
MODEL_BASE_URL=${c.baseUrl}
MODEL_API_KEY=REPLACE_WITH_${c.apiKeyEnvVar}
MODEL_NAME=${c.modelId.replace(/^openai-compatible\//, '')}
`;
  }
  const effectiveUrl = resolveDockerModelBaseUrl(c);
  return `# OpenAI-compatible self-hosted llama.cpp route (${c.llamaTopology === 'kaggle-tunnel' ? 'Kaggle cloudflared tunnel' : 'Local Docker host.docker.internal'})
MODEL_BASE_URL=${effectiveUrl}
MODEL_API_KEY=dummy-local-key
MODEL_NAME=${c.modelId.replace(/^openai-compatible\//, '')}
`;
}

function buildDotEnv(c: SubmissionConfig): string {
  const effectiveUrl = resolveDockerModelBaseUrl(c);
  return `# WARNING: Commit .env ONLY to a PRIVATE repository with the ple-submission GitHub App installed!
MODEL_BASE_URL=${effectiveUrl}
MODEL_API_KEY=${c.providerRoute === 'local-llamacpp' ? 'dummy-local-key' : `$\{${c.apiKeyEnvVar}\}`}
MODEL_NAME=${c.modelId.replace(/^(google-cloud|openai-compatible)\//, '')}
`;
}

function buildGitignore(c: SubmissionConfig): string {
  const envRule = c.includeDotEnv ? '# .env is intentionally tracked for private submission repo' : '.env';
  return `__pycache__/
*.pyc
.pytest_cache/
.venv/
${envRule}
*.log
`;
}

function buildAgentsMd(c: SubmissionConfig): string {
  return `# AGENTS.md — ${c.name}

Rules for automated or human contributors editing this PLE submission repository:

1. Never place scratch scripts, mock orchestrators, or llama.cpp launch files inside this repo. Keep them in ../local_orch/.
2. Never edit artifacts/ by hand. Every change to harness files hashes differently in artifacts/manifest.json and requires re-running eval/run.py.
3. Never hardcode API keys. Use injected runtime environment variables or a private-repo .env with the ple-submission GitHub App installed.
4. Keep the repository under 1 GiB total and every artifact file under 95 MiB (no symlinks).
5. Always verify with: uv run python -m kit check ../${c.name} && uv run python -m kit artifacts ../${c.name}
`;
}

function buildMockEvalPy(): string {
  return `"""No-Docker local WebSocket orchestrator for Kaggle Pattern B / fast dev testing.

Save OUTSIDE your submission git repo (e.g., /kaggle/working/local_orch/mock_eval.py)
so manifest.json hashes are never polluted.
"""

import asyncio
import base64
import json
import os
import subprocess
from pathlib import Path
import websockets

WORKDIR = Path(os.environ.get("PLE_WORKDIR", "./workdir")).resolve()
WORKDIR.mkdir(parents=True, exist_ok=True)
PORT = int(os.environ.get("PORT", "8765"))


async def run_mock_task() -> None:
    uri = f"ws://127.0.0.1:{PORT}"
    ws = None
    for _ in range(40):
        try:
            ws = await websockets.connect(uri, ping_interval=None, max_size=24 * 1024 * 1024)
            break
        except OSError:
            await asyncio.sleep(0.5)
    if ws is None:
        raise RuntimeError(f"serve.py did not bind to 0.0.0.0:{PORT} in time")

    async with ws:
        await ws.send(json.dumps({
            "type": "task",
            "protocol": 1,
            "session": "local-mock-test",
            "instruction": "Inspect workdir, compute 2+2 in Python, and write result.txt.",
            "workdir": str(WORKDIR),
            "limits": {
                "agent_timeout_sec": 300,
                "exec_timeout_sec": 60,
                "max_output_bytes": 100000,
                "max_write_bytes": 10485760,
            },
            "mcp_servers": [],
        }))

        while True:
            msg = json.loads(await ws.recv())
            mtype = msg.get("type")

            if mtype == "exec":
                proc = subprocess.run(
                    ["bash", "-c", msg["command"]],
                    cwd=WORKDIR,
                    capture_output=True,
                    text=True,
                    timeout=min(int(msg.get("timeout_sec", 60)), 60),
                )
                out = (proc.stdout + proc.stderr)[:100000]
                await ws.send(json.dumps({
                    "type": "result",
                    "id": msg["id"],
                    "exit_code": proc.returncode,
                    "output": out,
                    "truncated": False,
                    "timed_out": False,
                }))
            elif mtype == "read_file":
                p = (WORKDIR / msg["path"]).resolve()
                if p.is_file():
                    b64 = base64.b64encode(p.read_bytes()[:10_485_760]).decode("ascii")
                    await ws.send(json.dumps({"type": "result", "id": msg["id"], "ok": True, "content_b64": b64}))
                else:
                    await ws.send(json.dumps({"type": "result", "id": msg["id"], "ok": False}))
            elif mtype == "write_file":
                p = (WORKDIR / msg["path"]).resolve()
                p.parent.mkdir(parents=True, exist_ok=True)
                data = base64.b64decode(msg["content_b64"])
                mode = "ab" if msg.get("append") else "wb"
                with open(p, mode) as f:
                    f.write(data)
                await ws.send(json.dumps({"type": "result", "id": msg["id"], "ok": True}))
            elif mtype == "http":
                await ws.send(json.dumps({
                    "type": "result",
                    "id": msg["id"],
                    "status": 200,
                    "body": {"jsonrpc": "2.0", "id": 1, "result": {"tools": []}},
                }))
            elif mtype in ("log", "usage"):
                print(f"[{mtype}]", json.dumps(msg))
            elif mtype in ("done", "error"):
                print(f"[{mtype}]", json.dumps(msg))
                break


if __name__ == "__main__":
    asyncio.run(run_mock_task())
`;
}

function buildKaggleSetupSh(c: SubmissionConfig): string {
  const modelVal = c.modelId.replace(/^(google-cloud|openai-compatible)\//, '');
  if (c.executionPattern === 'kaggle-pattern-a') {
    if (c.providerRoute === 'local-llamacpp') {
      return `#!/usr/bin/env bash
# Kaggle Pattern A: Run llama-server (Q4 + ${c.llamaKvCacheType} KV cache) on Kaggle GPU + tunnel to Docker host
set -euo pipefail

# 1. Start llama-server on Kaggle GPU (0.0.0.0:8080)
${buildLlamaServerCommand(c)} &

# 2. Expose via cloudflared quick tunnel (copy printed https://*.trycloudflare.com URL + append /v1)
curl -fsSL https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64 -o cloudflared
chmod +x cloudflared
./cloudflared tunnel --url http://127.0.0.1:8080
`;
    }

    return `#!/usr/bin/env bash
# Kaggle Pattern A: Run OpenAI-compatible GPU model server on Kaggle + tunnel to Docker host
set -euo pipefail

# 1. Start vLLM / llama-server on Kaggle GPU (127.0.0.1:8000)
python3 -m vllm.entrypoints.openai.api_server \\
  --model "${modelVal}" \\
  --host 127.0.0.1 --port 8000 \\
  --enable-auto-tool-choice --tool-call-parser hermes &

# 2. Expose via cloudflared quick tunnel (copy printed https://*.trycloudflare.com URL)
curl -fsSL https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64 -o cloudflared
chmod +x cloudflared
./cloudflared tunnel --url http://127.0.0.1:8000
`;
  }

  return `#!/usr/bin/env bash
# Kaggle Pattern B: No-Docker harness development, kit validate, and mock_eval.py
set -euo pipefail

cd /kaggle/working
pip install -q uv websockets httpx pydantic

if [ ! -d "ple" ]; then
  git clone --depth 1 https://github.com/google-research/ple.git
fi

mkdir -p local_orch/workdir

# Validate submission.yaml & repo schema without Docker
cd /kaggle/working/ple
uv run python -m kit validate ../${c.name}

# Run serve.py + mock_eval.py against /kaggle/working/local_orch/workdir
export PORT=8765
export MODEL_BASE_URL="${c.baseUrl}"
export MODEL_API_KEY="\${${c.apiKeyEnvVar}:-dummy-local-key}"
export MODEL_NAME="${modelVal}"

cd /kaggle/working/${c.name}
python3 serve.py &
SERVER_PID=$!

python3 /kaggle/working/local_orch/mock_eval.py
kill "$SERVER_PID" 2>/dev/null || true
`;
}

function buildDockerEvalSh(c: SubmissionConfig): string {
  const effectiveUrl = resolveDockerModelBaseUrl(c);
  const linuxHostTip =
    c.providerRoute === 'local-llamacpp' && c.llamaTopology === 'local-docker' && c.executionPattern !== 'kaggle-pattern-a'
      ? `# Note: On Linux Docker Engine, ensure container->host access works via --add-host=host.docker.internal:host-gateway\n`
      : '';

  const proxyBlock =
    c.providerRoute === 'google-cloud'
      ? `# Start local Vertex AI proxy (billed to your project locally; free on eval server)
export VERTEXAI_PROJECT="${c.vertexProject}"
export MODEL_PROXY_URL="${c.modelProxyUrl}"
export MODEL_PROXY_KEY="local-proxy-secret"
./kit/model_proxy/start.sh &
`
      : `# Export provider credentials outside the git repo before eval/run.py
${linuxHostTip}export MODEL_BASE_URL="${effectiveUrl}"
export MODEL_API_KEY="${c.providerRoute === 'local-llamacpp' ? 'dummy-local-key' : `\${${c.apiKeyEnvVar}}`}"
export MODEL_NAME="${c.modelId.replace(/^(google-cloud|openai-compatible)\//, '')}"
`;

  return `#!/usr/bin/env bash
# Docker Host Orchestration Script (keep outside ../${c.name})
set -euo pipefail

# 1. Prerequisites
uv tool install harbor==0.20.0 --with websockets

# 2. Clone competition evaluator beside your submission repo
if [ ! -d "ple" ]; then
  git clone https://github.com/google-research/ple.git
fi
cd ple

${proxyBlock}
# 3. Pre-flight check (including cancel test)
uv run python -m kit check ../${c.name} --cancel-test

# 4. Run full dev set (writes ../${c.name}/artifacts/)
# Tip: test 1 task first with: uv run python eval/run.py ../${c.name} --tasks <task_id>
uv run python eval/run.py ../${c.name}

# 5. Verify artifacts & manifest hashes (expect all 29 dev tasks usable, zero REFUSED lines)
uv run python -m kit artifacts ../${c.name}

# 6. Commit harness + artifacts together in one commit
git -C ../${c.name} add -A
git -C ../${c.name} commit -m "harness and dev artifacts"
uv run python -m kit check ../${c.name}
`;
}

function buildLlamaServerSh(c: SubmissionConfig): string {
  const modelSlug = c.modelId.replace(/^(google-cloud|openai-compatible)\//, '');
  return `#!/usr/bin/env bash
# Launch llama-server for ${modelSlug} (Q4 weights, ${c.llamaKvCacheType} KV cache, -c ${c.llamaContextSize})
# Keep strictly outside ../${c.name} so artifacts/manifest.json hashes stay clean.
set -euo pipefail

${buildLlamaServerCommand(c)}
`;
}

export function generateRepositoryFiles(config: SubmissionConfig): GeneratedFile[] {
  const files: GeneratedFile[] = [
    {
      id: 'submission.yaml',
      zone: 'submission',
      path: 'submission.yaml',
      language: 'yaml',
      purpose: 'Root submission manifest defining name slug, model_api, install steps, and serve command.',
      content: buildSubmissionYaml(config),
    },
    {
      id: 'serve.py',
      zone: 'submission',
      path: 'serve.py',
      language: 'python',
      purpose: 'WebSocket server binding 0.0.0.0:$PORT within 120s and delegating one task session to harness.solve.',
      content: buildServePy(config),
    },
    {
      id: 'harness.py',
      zone: 'submission',
      path: 'harness.py',
      language: 'python',
      purpose:
        config.architecture === 'pi-template'
          ? 'Pi template wrapper configuring THINKING level and NOTE strategy.'
          : 'Core agent loop managing wall-clock budget, MCP discovery, tool calls, usage emission, and cancellation.',
      content: config.architecture === 'pi-template' ? buildPiHarnessPy(config) : buildModularHarnessPy(config),
      editableField: 'harnessNote',
    },
    {
      id: 'taskbridge.py',
      zone: 'submission',
      path: 'taskbridge.py',
      language: 'python',
      purpose: 'PLE Protocol v1 WebSocket helper with request/result ID correlation and instant cancel propagation.',
      content: buildTaskBridgePy(config),
    },
  ];

  if (config.architecture === 'modular-python') {
    files.push(
      {
        id: 'llm/client.py',
        zone: 'submission',
        path: 'llm/client.py',
        language: 'python',
        purpose: 'Unified LLM adapter supporting Anthropic/Claude prompt caching and OpenAI-compatible endpoints.',
        content: buildLlmClientPy(config),
      },
      {
        id: 'llm/retry.py',
        zone: 'submission',
        path: 'llm/retry.py',
        language: 'python',
        purpose: 'Exponential backoff for 429/5xx transient errors while failing fast on 400s.',
        content: buildLlmRetryPy(config),
      },
      {
        id: 'tools/registry.py',
        zone: 'submission',
        path: 'tools/registry.py',
        language: 'python',
        purpose: 'Function schemas exposed to the model and router onto TaskBridge protocol calls.',
        content: buildToolsRegistryPy(config),
      },
      {
        id: 'tools/shell.py',
        zone: 'submission',
        path: 'tools/shell.py',
        language: 'python',
        purpose: 'Stateless bash -c exec wrapper.',
        content: buildToolsShellPy(config),
      },
      {
        id: 'tools/files.py',
        zone: 'submission',
        path: 'tools/files.py',
        language: 'python',
        purpose: 'Base64 file reader and >10 MB chunked writer using append: true.',
        content: buildToolsFilesPy(config),
      },
      {
        id: 'tools/mcp.py',
        zone: 'submission',
        path: 'tools/mcp.py',
        language: 'python',
        purpose: 'MCP http client that summarizes >500 KB tools/list payloads before inserting into context.',
        content: buildToolsMcpPy(config),
      },
      {
        id: 'prompts/system.md',
        zone: 'submission',
        path: 'prompts/system.md',
        language: 'markdown',
        purpose: 'Primary system prompt loaded at task start.',
        content: config.systemPrompt,
        editableField: 'systemPrompt',
      }
    );
  } else {
    files.push(
      {
        id: 'task-tools.ts',
        zone: 'submission',
        path: 'task-tools.ts',
        language: 'typescript',
        purpose: 'Pi adapter mapping read/write/edit/bash tool calls onto TaskBridge WebSocket frames.',
        content: `// Official submission-template bridge adapter for Pi 1.1.0\n// Maps Pi read, write, edit, and bash tools onto PLE TaskBridge protocol requests.\nexport const TOOL_BRIDGE_MODE = "ple-websocket-v1";\n`,
      },
      {
        id: 'package.json',
        zone: 'submission',
        path: 'package.json',
        language: 'json',
        purpose: 'Pinned Pi 1.1.0 agent runtime dependency.',
        content: JSON.stringify(
          {
            name: config.name || 'ple-pi-entry',
            private: true,
            dependencies: {
              '@mariozechner/pi-coding-agent': '1.1.0',
            },
          },
          null,
          2
        ),
      }
    );
  }

  files.push(
    {
      id: 'requirements.txt',
      zone: 'submission',
      path: 'requirements.txt',
      language: 'text',
      purpose: 'Pinned Python runtime dependencies installed during container build.',
      content: buildRequirementsTxt(config),
    },
    {
      id: '.env.example',
      zone: 'submission',
      path: '.env.example',
      language: 'text',
      purpose: 'Safe committed environment variable template (contains zero secrets).',
      content: buildEnvExample(config),
    }
  );

  if (config.includeDotEnv) {
    files.push({
      id: '.env',
      zone: 'submission',
      path: '.env',
      language: 'text',
      purpose: 'Optional committed .env (requires a PRIVATE repo with ple-submission GitHub App installed).',
      content: buildDotEnv(config),
    });
  }

  files.push(
    {
      id: '.gitignore',
      zone: 'submission',
      path: '.gitignore',
      language: 'text',
      purpose: 'Ignores caches and secrets while preserving clean submission state.',
      content: buildGitignore(config),
    },
    {
      id: 'AGENTS.md',
      zone: 'submission',
      path: 'AGENTS.md',
      language: 'markdown',
      purpose: 'Guardrails for coding agents working inside your submission repository.',
      content: buildAgentsMd(config),
    },
    // External Zone: strictly outside the submission git repository
    {
      id: 'local_orch/mock_eval.py',
      zone: 'external',
      path: 'local_orch/mock_eval.py',
      language: 'python',
      purpose: 'No-Docker WebSocket orchestrator for Kaggle Pattern B and local protocol debugging.',
      content: buildMockEvalPy(),
    },
    {
      id: 'local_orch/kaggle_notebook_setup.sh',
      zone: 'external',
      path: 'local_orch/kaggle_notebook_setup.sh',
      language: 'bash',
      purpose: 'Kaggle Notebook setup cells tailored to your selected Pattern A or Pattern B workflow.',
      content: buildKaggleSetupSh(config),
    },
    {
      id: 'local_orch/run_docker_eval.sh',
      zone: 'external',
      path: 'local_orch/run_docker_eval.sh',
      language: 'bash',
      purpose: 'Full Docker host evaluation, artifact verification, and single-commit submission script.',
      content: buildDockerEvalSh(config),
    }
  );

  if (config.providerRoute === 'local-llamacpp' || config.executionPattern === 'kaggle-pattern-a') {
    files.push({
      id: 'local_orch/start_llama_server.sh',
      zone: 'external',
      path: 'local_orch/start_llama_server.sh',
      language: 'bash',
      purpose: 'Launches llama-server with Q4 weights, quantized KV cache, --cpu-moe, and --jinja outside the hashed repo.',
      content: buildLlamaServerSh(config),
    });
  }

  return files;
}
