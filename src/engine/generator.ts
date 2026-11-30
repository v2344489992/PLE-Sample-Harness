import { GeneratedFile, SubmissionConfig } from '../types/ple';

function yamlEscape(value: string): string {
  return value.replace(/"/g, '\\"');
}

function isPublicHttpsUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' || !parsed.hostname || parsed.username || parsed.password || parsed.search || parsed.hash) {
      return false;
    }
    const host = parsed.hostname.toLowerCase();
    if (
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host.endsWith('.local') ||
      host.endsWith('.internal') ||
      host === 'host.docker.internal' ||
      /^\d+\.\d+\.\d+\.\d+$/.test(host) ||
      host.includes(':')
    ) {
      return false;
    }
    if (parsed.pathname.replace(/\/+$/, '').endsWith('/chat/completions')) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function resolveSubmissionModelBaseUrl(c: SubmissionConfig): string | null {
  if (!c.modelId.startsWith('openai-compatible/')) {
    return null;
  }
  if (c.providerRoute === 'local-llamacpp') {
    if ((c.executionPattern === 'kaggle-pattern-a' || c.llamaTopology === 'kaggle-tunnel') && isPublicHttpsUrl(c.localTunnelUrl)) {
      return c.localTunnelUrl.replace(/\/+$/, '');
    }
    // kit/models.py LOCAL_SERVER requires a valid public https:// placeholder in submission.yaml;
    // override at runtime via --model-base-url http://localhost:8090/v1 (or tunnel URL).
    return 'https://llm.example.org/v1';
  }
  if (isPublicHttpsUrl(c.baseUrl)) {
    return c.baseUrl.replace(/\/+$/, '');
  }
  return 'https://llm.example.org/v1';
}

function resolveCompactAtTokens(c: SubmissionConfig): number | null {
  if (c.providerRoute === 'local-llamacpp') {
    return Math.max(32000, Math.min(c.llamaContextSize - c.maxTokens - 8192, Math.floor(c.llamaContextSize * 0.7)));
  }
  if (c.modelId.includes('gpt-oss')) {
    return 90000;
  }
  return 150000;
}

function buildSubmissionYaml(c: SubmissionConfig): string {
  const modelBaseUrl = resolveSubmissionModelBaseUrl(c);
  const modelBaseLine = modelBaseUrl ? `model_base_url: ${yamlEscape(modelBaseUrl)}\n` : '';
  const compactAt = resolveCompactAtTokens(c);

  const installBlock =
    c.architecture === 'pi-template'
      ? `install: >-
  npm --prefix {src} ci
  && uv venv --python 3.12 /opt/harness/venv
  && uv pip install --python /opt/harness/venv/bin/python -r {src}/requirements.txt`
      : `install: >-
  uv venv --python 3.12 /opt/harness/venv
  && uv pip install --python /opt/harness/venv/bin/python -r {src}/requirements.txt`;

  const envBlock =
    c.architecture === 'modular-python'
      ? `env:
  MAX_OUTPUT_TOKENS: "${c.maxTokens}"${compactAt ? `\n  COMPACT_AT_TOKENS: "${compactAt}"` : ''}
`
      : '';

  return `name: ${yamlEscape(c.name)}
model_api: ${yamlEscape(c.modelId)}
${modelBaseLine}${installBlock}
serve: /opt/harness/venv/bin/python {src}/serve.py
${envBlock}`;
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
            await bridge.send_done(final_message or bridge.final_message or "Completed task.")
    except asyncio.CancelledError:
        logger.warning("Task session cancelled by orchestrator.")
        if not bridge.done_sent:
            await bridge.send_done(
                bridge.final_message or "Cancelled cleanly; partial deliverables preserved."
            )
    except Exception as exc:
        logger.exception("Unhandled error during task solve")
        if not bridge.done_sent:
            if bridge.final_message:
                await bridge.send_log(f"harness error after summary: {type(exc).__name__}: {exc}")
                await bridge.send_done(bridge.final_message)
            else:
                await bridge.send_error(str(exc))
    finally:
        await bridge.close()


async def main() -> None:
    host = "0.0.0.0"
    port = int(os.environ.get("PORT", "8080"))
    max_msg_bytes = 16 * 1024 * 1024  # matches kit/protocol.py MAX_FRAME (16 MiB)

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

Matches docs/protocol.md & sample_submissions/taskbridge.py:
request/result correlation, background cancel watching, Streamable HTTP proxy,
usage reporting, and clean done/error termination.
"""

import asyncio
import base64
import json
import uuid
from typing import Any, Dict, List, Optional

MAX_FRAME = 16 << 20
MAX_HTTP_BYTES = 10_000_000
MAX_TIMEOUT_SEC = 600
MAX_FINAL_CHARS = 1_000_000


class TaskCancelled(Exception):
    """Raised when orchestrator sends {"type": "cancel"} or closes socket."""


class TaskBridge:
    def __init__(self, websocket) -> None:
        self.ws = websocket
        self.pending: Dict[str, asyncio.Future] = {}
        self.cancelled = asyncio.Event()
        self.done_sent = False
        self.final_message = ""
        self.mcp_servers: List[Dict[str, Any]] = []
        self._send_lock = asyncio.Lock()
        self._reader_task: Optional[asyncio.Task] = None
        self._initial_task_future: Optional[asyncio.Future] = None

    async def _send_json(self, payload: Dict[str, Any]) -> None:
        frame = json.dumps(payload)
        if len(frame) > MAX_FRAME:
            raise ValueError(f"{payload.get('type')} frame exceeds 16 MiB MAX_FRAME ({len(frame)} bytes)")
        async with self._send_lock:
            await self.ws.send(frame)

    async def wait_for_task(self) -> Dict[str, Any]:
        loop = asyncio.get_running_loop()
        self._initial_task_future = loop.create_future()
        self._reader_task = asyncio.create_task(self._read_loop())
        task = await self._initial_task_future
        servers = task.get("mcp_servers")
        self.mcp_servers = [s for s in servers if isinstance(s, dict)] if isinstance(servers, list) else []
        return task

    async def _read_loop(self) -> None:
        try:
            async for raw in self.ws:
                msg = json.loads(raw)
                if not isinstance(msg, dict):
                    continue
                mtype = msg.get("type")

                if mtype == "task" and self._initial_task_future and not self._initial_task_future.done():
                    self._initial_task_future.set_result(msg)
                elif mtype == "cancel":
                    self.cancelled.set()
                    for fut in self.pending.values():
                        if not fut.done():
                            fut.set_exception(TaskCancelled("Task cancelled by orchestrator"))
                    break
                elif mtype == "result":
                    req_id = msg.get("id")
                    fut = self.pending.pop(req_id, None)
                    if fut and not fut.done():
                        fut.set_result(msg)
        except Exception as exc:
            self.cancelled.set()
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
        try:
            await self._send_json(message)
            return await fut
        finally:
            self.pending.pop(req_id, None)

    async def exec(self, command: str, timeout_sec: int = ${c.execTimeoutSec}) -> Dict[str, Any]:
        clamped = min(max(1, int(timeout_sec)), MAX_TIMEOUT_SEC)
        return await self.request({
            "type": "exec",
            "command": command,
            "timeout_sec": clamped,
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

    async def http(
        self,
        url: str,
        method: str = "POST",
        headers: Optional[Dict[str, str]] = None,
        body: bytes = b"",
        timeout_sec: int = 120,
    ) -> Dict[str, Any]:
        if len(body) > MAX_HTTP_BYTES:
            raise ValueError(f"http body exceeds {MAX_HTTP_BYTES} bytes")
        clamped = min(max(1, int(timeout_sec)), MAX_TIMEOUT_SEC)
        res = await self.request({
            "type": "http",
            "url": url,
            "method": str(method or "POST").upper(),
            "headers": headers or {},
            "body_b64": base64.b64encode(body).decode("ascii"),
            "timeout_sec": clamped,
        })
        if not res.get("ok", True):
            raise RuntimeError(res.get("error") or "http request failed")
        return {
            "status": res.get("status", 0),
            "headers": res.get("headers") or {},
            "body": base64.b64decode(res.get("body_b64") or ""),
            "truncated": bool(res.get("truncated")),
        }

    async def send_usage(self, input_tokens: int, output_tokens: int, model: str, cache_read_tokens: int = 0) -> None:
        await self._send_json({
            "type": "usage",
            "model": model,
            "input_tokens": max(0, int(input_tokens)),
            "output_tokens": max(0, int(output_tokens)),
            "cache_read_tokens": max(0, int(cache_read_tokens)),
        })

    async def send_log(self, text: str) -> None:
        # docs/protocol.md: log frame uses field "text" (max 20,000 chars)
        await self._send_json({
            "type": "log",
            "text": str(text)[:20000],
        })

    async def send_done(self, final_message: str) -> None:
        if self.done_sent:
            return
        self.done_sent = True
        msg = final_message if len(final_message) <= MAX_FINAL_CHARS else (final_message[:MAX_FINAL_CHARS] + "\\n[... truncated]")
        await self._send_json({
            "type": "done",
            "final_message": msg,
        })

    async def send_error(self, message: str) -> None:
        if self.done_sent:
            return
        self.done_sent = True
        await self._send_json({
            "type": "error",
            "message": str(message)[:2000],
        })

    async def close(self) -> None:
        if self._reader_task and not self._reader_task.done():
            self._reader_task.cancel()
`;
}

function buildModularHarnessPy(c: SubmissionConfig): string {
  const escapedNote = c.harnessNote.replace(/"""/g, '\\"\\"\\"');
  return `"""Main agent solve loop for ${c.name}.

Tracks elapsed wall-clock budget against limits.agent_timeout_sec,
discovers and summarizes Streamable HTTP MCP servers, emits usage per model call,
compacts oversized contexts, forces a tool_choice='none' wrap-up before kill,
and exits cleanly on cancel or completion.
"""

from pathlib import Path
import time
from typing import Any, Dict, List

import httpx

from llm.client import LLMClient, is_context_full_error, shorten_tool_results
from taskbridge import TaskBridge, TaskCancelled
from tools.mcp import discover_and_summarize_mcp
from tools.registry import TOOL_SCHEMAS, execute_tool_call

NOTE = """${escapedNote}"""
SYSTEM_PROMPT_PATH = Path(__file__).resolve().parent / "prompts" / "system.md"
WRAP_UP_SEC = min(180, max(45, int(${c.agentTimeoutSec} * 0.1)))
MAX_NUDGES = 3


async def solve(task: Dict[str, Any], bridge: TaskBridge) -> str:
    start_ts = time.monotonic()
    limits = task.get("limits", {})
    raw_limit = limits.get("agent_timeout_sec", ${c.agentTimeoutSec})
    agent_timeout_sec = int(raw_limit) if isinstance(raw_limit, (int, float)) and raw_limit > 0 else ${c.agentTimeoutSec}
    workdir = task.get("workdir", "/app")
    instruction = task.get("instruction", "")
    mcp_servers = task.get("mcp_servers", [])

    system_prompt = SYSTEM_PROMPT_PATH.read_text(encoding="utf-8")
    if NOTE.strip():
        system_prompt = f"{system_prompt}\\n\\nAdditional Strategy Note:\\n{NOTE.strip()}"

    client = LLMClient()
    deliverables_touched: List[str] = []
    wrap_up_prompted = False
    nudges = 0
    cut_head = ""

    try:
        mcp_catalog = await discover_and_summarize_mcp(bridge, mcp_servers, max_kb=${c.mcpSummaryLimitKb})

        initial_user_msg = (
            f"Working directory: {workdir}\\n"
            f"Agent timeout budget: {agent_timeout_sec}s\\n"
            f"Available MCP servers (summarized):\\n{mcp_catalog}\\n\\n"
            f"Task Instruction:\\n{instruction}"
        )

        messages: List[Dict[str, Any]] = [{"role": "user", "content": initial_user_msg}]

        while True:
            if bridge.cancelled.is_set():
                raise TaskCancelled("Cancelled before model turn")

            elapsed = time.monotonic() - start_ts
            remaining = agent_timeout_sec - elapsed
            wrap_up = remaining <= min(WRAP_UP_SEC, agent_timeout_sec * 0.25)

            if wrap_up and not wrap_up_prompted:
                wrap_up_prompted = True
                await bridge.send_log(f"Approaching timeout ({elapsed:.1f}s/{agent_timeout_sec}s); requesting final summary.")
                messages.append({
                    "role": "user",
                    "content": (
                        "The time limit is near. Stop running tools and write a clear, factual final summary "
                        "of your findings, exact deliverables written, and any incomplete items."
                    ),
                })

            if client.should_proactively_compact(system_prompt, messages):
                if shorten_tool_results(messages):
                    await bridge.send_log("Proactively compacted old tool outputs to stay under COMPACT_AT_TOKENS.")

            try:
                response = await client.chat_turn(
                    system_prompt=system_prompt,
                    messages=messages,
                    tools=TOOL_SCHEMAS,
                    cancelled_event=bridge.cancelled,
                    force_no_tools=wrap_up,
                )
            except httpx.HTTPStatusError as exc:
                if exc.response.status_code == 400 and is_context_full_error(exc.response.text):
                    if shorten_tool_results(messages):
                        await bridge.send_log("Context window full (400); truncated older tool results and retrying.")
                        continue
                raise

            usage = response.get("usage", {})
            await bridge.send_usage(
                input_tokens=int(usage.get("input_tokens", 0)),
                output_tokens=int(usage.get("output_tokens", 0)),
                model=client.model_name,
                cache_read_tokens=int(usage.get("cache_read_tokens", 0)),
            )

            assistant_msg = response["assistant_message"]
            cut = bool(response.get("cut"))
            text = (cut_head + response.get("text", "")).strip()
            if text:
                bridge.final_message = text

            tool_calls = response.get("tool_calls", [])
            if wrap_up or not tool_calls:
                if wrap_up or (text and not cut) or nudges >= MAX_NUDGES:
                    if bridge.final_message:
                        return bridge.final_message
                    break
                nudges += 1
                cut_head = text
                if text:
                    messages.append(assistant_msg)
                messages.append({
                    "role": "user",
                    "content": (
                        "Your reply was cut off at the output limit; continue where it stopped."
                        if cut
                        else "Your previous turn produced no tool calls or final summary. Write all required deliverable file(s) now and finish with your summary."
                    ),
                })
                continue

            nudges = 0
            cut_head = ""
            messages.append(assistant_msg)

            tool_results = []
            for call in tool_calls:
                await bridge.send_log(f"{call['name']} {str(call['arguments'])[:200]}")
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

            formatted = client.format_tool_results(tool_results)
            mins_left = max(0, int((agent_timeout_sec - (time.monotonic() - start_ts)) // 60))
            if formatted and isinstance(formatted[-1].get("content"), str):
                formatted[-1]["content"] += f"\\n[{mins_left} minutes left]"
            messages.extend(formatted)

    except TaskCancelled:
        if bridge.final_message:
            return bridge.final_message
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
  const defaultCompact = resolveCompactAtTokens(c) ?? 150000;
  return `"""Provider-agnostic LLM client for PLE.

Aligned with google-research/ple minimal, custom-openai, and local-model:
- Reads MODEL_NAME, MODEL_BASE_URL / OPENAI_BASE_URL, MODEL_API_KEY / OPENAI_API_KEY,
  ANTHROPIC_BASE_URL / ANTHROPIC_API_KEY, MAX_OUTPUT_TOKENS, and COMPACT_AT_TOKENS.
- Streams OpenAI-compatible turns to avoid idle-connection / Cloudflare 524 timeouts.
- Uses max_completion_tokens (with automatic max_tokens fallback) and preserves raw
  assistant turn fields (thinking blocks / thought signatures).
"""

import asyncio
import json
import os
import re
from typing import Any, Dict, List

import httpx

from llm.retry import with_retry

CONTEXT_FULL_RE = re.compile(
    r"maximum context|context length|too many tokens|prompt is too long|exceeds.*limit",
    re.IGNORECASE,
)
CUT_KEEP = 1000


def is_context_full_error(message: str) -> bool:
    return bool(CONTEXT_FULL_RE.search(message or ""))


def shorten_tool_results(messages: List[Dict[str, Any]]) -> bool:
    """Truncates the older half of long tool results in place."""
    long_indices = [
        idx
        for idx, msg in enumerate(messages)
        if msg.get("role") == "tool" and isinstance(msg.get("content"), str) and len(msg["content"]) > 2 * CUT_KEEP
    ]
    if not long_indices:
        return False
    to_cut = long_indices[: max(1, len(long_indices) // 2)]
    for idx in to_cut:
        messages[idx]["content"] = (
            messages[idx]["content"][:CUT_KEEP]
            + "\\n[... cut to save context; run the tool again if needed]"
        )
    return True


def _resolve_reasoning_effort(model_name: str, configured: str) -> str | None:
    lower = model_name.lower()
    if any(tag in lower for tag in ("claude", "glm", "gpt-6", "deepseek-v4")):
        return "max" if configured == "high" else configured
    if any(tag in lower for tag in ("gemini", "gpt-oss", "qwen", "nemotron", "gemma", "inkling")):
        return configured
    return None


class LLMClient:
    def __init__(self) -> None:
        self.model_name = os.environ.get("MODEL_NAME", "${c.modelId.replace(/^(google-cloud|openai-compatible)\//, '')}")
        self.anthropic_base = os.environ.get("ANTHROPIC_BASE_URL", "").rstrip("/")
        self.anthropic_key = os.environ.get("ANTHROPIC_API_KEY", "")
        self.openai_base = (
            os.environ.get("MODEL_BASE_URL")
            or os.environ.get("OPENAI_BASE_URL")
            or "${c.baseUrl}"
        ).rstrip("/")
        self.openai_key = (
            os.environ.get("MODEL_API_KEY")
            or os.environ.get("OPENAI_API_KEY")
            or os.environ.get("${c.apiKeyEnvVar}", "")
        )

        self.use_anthropic = bool(self.anthropic_base and self.anthropic_key) or (
            ${isAnthropic ? 'True' : 'False'} and "claude" in self.model_name.lower()
        )
        self.enable_prompt_caching = ${c.enablePromptCaching ? 'True' : 'False'} or ("claude" in self.model_name.lower())
        self.omit_sampling_params = ${c.omitSamplingParams ? 'True' : 'False'} or ("claude" in self.model_name.lower())
        self.max_tokens = int(os.environ.get("MAX_OUTPUT_TOKENS", "${c.maxTokens}"))
        self.compact_at_tokens = int(os.environ.get("COMPACT_AT_TOKENS", "${defaultCompact}"))
        self.reasoning_effort = _resolve_reasoning_effort(self.model_name, "${c.thinkingLevel}")
        self.stream = ${c.streamResponses ? 'True' : 'False'}
        self._use_legacy_max_tokens = False
        self._omit_reasoning_effort = False

    def should_proactively_compact(self, system_prompt: str, messages: List[Dict[str, Any]]) -> bool:
        if self.compact_at_tokens <= 0:
            return False
        est_chars = len(system_prompt) + sum(len(json.dumps(m, default=str)) for m in messages)
        return (est_chars // 4) >= self.compact_at_tokens

    async def chat_turn(
        self,
        system_prompt: str,
        messages: List[Dict[str, Any]],
        tools: List[Dict[str, Any]],
        cancelled_event: asyncio.Event,
        force_no_tools: bool = False,
    ) -> Dict[str, Any]:
        if self.use_anthropic:
            return await self._anthropic_turn(system_prompt, messages, tools, cancelled_event, force_no_tools)
        return await self._openai_turn(system_prompt, messages, tools, cancelled_event, force_no_tools)

    async def _anthropic_turn(
        self,
        system_prompt: str,
        messages: List[Dict[str, Any]],
        tools: List[Dict[str, Any]],
        cancelled_event: asyncio.Event,
        force_no_tools: bool = False,
    ) -> Dict[str, Any]:
        system_block: Any = system_prompt
        if self.enable_prompt_caching:
            system_block = [{"type": "text", "text": system_prompt, "cache_control": {"type": "ephemeral"}}]

        prepared_msgs = json.loads(json.dumps(messages))
        if self.enable_prompt_caching and prepared_msgs:
            last = prepared_msgs[-1]
            if isinstance(last.get("content"), str) and last["content"]:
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
            "tools": [] if force_no_tools else [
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
            "cut": data.get("stop_reason") == "max_tokens",
            "usage": {
                "input_tokens": usage.get("input_tokens", 0),
                "output_tokens": usage.get("output_tokens", 0),
                "cache_read_tokens": usage.get("cache_read_input_tokens", 0),
            },
        }

    def _mark_openai_messages(self, system_prompt: str, messages: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
        out = [{"role": "system", "content": system_prompt}, *messages]
        if not self.enable_prompt_caching:
            return out
        marked = list(out)
        for idx in {0, len(marked) - 1}:
            m = marked[idx]
            content = m.get("content")
            if isinstance(content, str) and content:
                marked[idx] = {
                    **m,
                    "content": [{"type": "text", "text": content, "cache_control": {"type": "ephemeral"}}],
                }
            else:
                marked[idx] = {**m, "cache_control": {"type": "ephemeral"}}
        return marked

    async def _openai_turn(
        self,
        system_prompt: str,
        messages: List[Dict[str, Any]],
        tools: List[Dict[str, Any]],
        cancelled_event: asyncio.Event,
        force_no_tools: bool = False,
    ) -> Dict[str, Any]:
        prepared_msgs = self._mark_openai_messages(system_prompt, messages)
        headers = {
            "Authorization": f"Bearer {self.openai_key or 'dummy-local-key'}",
            "Content-Type": "application/json",
        }
        url = f"{self.openai_base}/chat/completions"

        def _build_payload() -> Dict[str, Any]:
            p: Dict[str, Any] = {
                "model": self.model_name,
                "messages": prepared_msgs,
                "tools": tools,
                "tool_choice": "none" if force_no_tools else "auto",
                "stream": self.stream,
            }
            if self.stream:
                p["stream_options"] = {"include_usage": True}
            if self._use_legacy_max_tokens:
                p["max_tokens"] = self.max_tokens
            else:
                p["max_completion_tokens"] = self.max_tokens
            if self.reasoning_effort and not self._omit_reasoning_effort:
                p["reasoning_effort"] = self.reasoning_effort
            if not self.omit_sampling_params:
                p["temperature"] = 0.2
            return p

        async def _call() -> Dict[str, Any]:
            payload = _build_payload()
            async with httpx.AsyncClient(timeout=httpx.Timeout(300.0, connect=30.0)) as http:
                if not payload["stream"]:
                    resp = await http.post(url, headers=headers, json=payload)
                    if resp.status_code == 400:
                        txt = resp.text
                        if "max_completion_tokens" in txt and not self._use_legacy_max_tokens:
                            self._use_legacy_max_tokens = True
                            payload = _build_payload()
                            resp = await http.post(url, headers=headers, json=payload)
                        if resp.status_code == 400 and "reasoning_effort" in resp.text and not self._omit_reasoning_effort:
                            self._omit_reasoning_effort = True
                            payload = _build_payload()
                            resp = await http.post(url, headers=headers, json=payload)
                    resp.raise_for_status()
                    return resp.json()

                async with http.stream("POST", url, headers=headers, json=payload) as resp:
                    if resp.status_code == 400:
                        err_body = (await resp.aread()).decode("utf-8", errors="replace")
                        changed = False
                        if "max_completion_tokens" in err_body and not self._use_legacy_max_tokens:
                            self._use_legacy_max_tokens = True
                            changed = True
                        if "reasoning_effort" in err_body and not self._omit_reasoning_effort:
                            self._omit_reasoning_effort = True
                            changed = True
                        if changed:
                            raise httpx.HTTPStatusError(err_body, request=resp.request, response=resp)
                    resp.raise_for_status()
                    ctype = (resp.headers.get("content-type") or "").lower()
                    if "text/event-stream" not in ctype:
                        raw = await resp.aread()
                        return json.loads(raw)

                    content_parts: List[str] = []
                    tool_acc: Dict[int, Dict[str, Any]] = {}
                    usage_obj: Dict[str, Any] = {}
                    finish_reason = None
                    reasoning_content_parts: List[str] = []

                    async for line in resp.aiter_lines():
                        if cancelled_event.is_set():
                            raise asyncio.CancelledError("Cancelled during stream")
                        if not line or not line.startswith("data:"):
                            continue
                        chunk_str = line[5:].strip()
                        if chunk_str == "[DONE]":
                            break
                        chunk = json.loads(chunk_str)
                        if chunk.get("usage"):
                            usage_obj = chunk["usage"]
                        choices = chunk.get("choices") or []
                        if not choices:
                            continue
                        ch = choices[0]
                        if ch.get("finish_reason"):
                            finish_reason = ch["finish_reason"]
                        delta = ch.get("delta") or {}
                        if delta.get("content"):
                            content_parts.append(delta["content"])
                        if delta.get("reasoning_content"):
                            reasoning_content_parts.append(delta["reasoning_content"])
                        for tc in delta.get("tool_calls") or []:
                            idx = int(tc.get("index", 0))
                            entry = tool_acc.setdefault(idx, {"id": "", "type": "function", "function": {"name": "", "arguments": ""}})
                            if tc.get("id"):
                                entry["id"] = tc["id"]
                            fn = tc.get("function") or {}
                            if fn.get("name"):
                                entry["function"]["name"] += fn["name"]
                            if fn.get("arguments"):
                                entry["function"]["arguments"] += fn["arguments"]

                    msg_obj: Dict[str, Any] = {
                        "role": "assistant",
                        "content": "".join(content_parts) or None,
                    }
                    if reasoning_content_parts:
                        msg_obj["reasoning_content"] = "".join(reasoning_content_parts)
                    if tool_acc:
                        msg_obj["tool_calls"] = [tool_acc[i] for i in sorted(tool_acc)]
                    return {
                        "choices": [{"message": msg_obj, "finish_reason": finish_reason}],
                        "usage": usage_obj,
                    }

        data = await with_retry(_call, max_attempts=${c.retryMaxAttempts}, cancelled_event=cancelled_event)
        choices = data.get("choices") or []
        if not choices:
            raise RuntimeError(f"Empty choices in OpenAI-compatible response: {str(data)[:400]}")
        choice = choices[0].get("message") or {}
        finish_reason = choices[0].get("finish_reason")
        raw_calls = choice.get("tool_calls") or []
        tool_calls = []
        sanitized_calls = []
        for idx, tc in enumerate(raw_calls):
            fn = tc.get("function") or {}
            tc_id = tc.get("id") or f"call_{idx}"
            args_raw = fn.get("arguments", "{}")
            if isinstance(args_raw, dict):
                args = args_raw
                args_str = json.dumps(args_raw, allow_nan=False)
            else:
                args_str = str(args_raw or "{}")
                try:
                    parsed = json.loads(args_str)
                    args = parsed if isinstance(parsed, dict) else {"_parse_error": "Tool arguments JSON must be an object."}
                except json.JSONDecodeError as exc:
                    args = {"_parse_error": f"Malformed or truncated JSON arguments: {exc}"}
                    args_str = "{}"
            tool_calls.append({
                "id": tc_id,
                "name": fn.get("name", ""),
                "arguments": args,
            })
            sanitized_tc = dict(tc)
            sanitized_tc["id"] = tc_id
            sanitized_tc["type"] = "function"
            sanitized_tc["function"] = {"name": fn.get("name", ""), "arguments": args_str}
            sanitized_calls.append(sanitized_tc)

        # Preserve raw assistant turn fields (thought_signature, reasoning_content, thinking blocks)
        assistant_msg: Dict[str, Any] = {k: v for k, v in choice.items() if v is not None}
        assistant_msg["role"] = "assistant"
        if "content" not in assistant_msg:
            assistant_msg["content"] = ""
        if sanitized_calls:
            assistant_msg["tool_calls"] = sanitized_calls
        else:
            assistant_msg.pop("tool_calls", None)

        usage = data.get("usage") or {}
        details = usage.get("prompt_tokens_details") or {}
        return {
            "assistant_message": assistant_msg,
            "text": choice.get("content") or "",
            "tool_calls": tool_calls,
            "cut": finish_reason == "length",
            "usage": {
                "input_tokens": usage.get("prompt_tokens", 0),
                "output_tokens": usage.get("completion_tokens", 0),
                "cache_read_tokens": details.get("cached_tokens", 0) or 0,
            },
        }

    def format_tool_results(self, results: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
        if self.use_anthropic:
            return [
                {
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
            ]
        return [
            {
                "role": "tool",
                "tool_call_id": r["tool_call_id"],
                "content": r["content"],
            }
            for r in results
        ]
`;
}

function buildLlmRetryPy(c: SubmissionConfig): string {
  return `"""Exponential backoff retry helper with Retry-After support for 429/5xx (never retries 400s)."""

import asyncio
import random
from typing import Awaitable, Callable, TypeVar

import httpx

T = TypeVar("T")


def _parse_retry_after(resp: httpx.Response) -> float:
    raw = (resp.headers.get("retry-after") or "").strip()
    if raw:
        try:
            return min(90.0, max(1.0, float(raw)))
        except ValueError:
            pass
    return 0.0


async def with_retry(
    fn: Callable[[], Awaitable[T]],
    max_attempts: int = ${c.retryMaxAttempts},
    base_delay_sec: float = 2.0,
    cancelled_event: asyncio.Event | None = None,
) -> T:
    last_exc: Exception | None = None
    for attempt in range(1, max_attempts + 1):
        if cancelled_event and cancelled_event.is_set():
            raise asyncio.CancelledError("Cancelled during retry backoff")
        retry_after_sec = 0.0
        try:
            return await fn()
        except httpx.HTTPStatusError as exc:
            status = exc.response.status_code
            # Do not retry client errors such as 400 Bad Request
            if 400 <= status < 500 and status != 429:
                raise
            retry_after_sec = _parse_retry_after(exc.response)
            last_exc = exc
        except (httpx.TimeoutException, httpx.TransportError) as exc:
            last_exc = exc

        if attempt == max_attempts:
            break
        jitter = random.uniform(0.0, 0.75)
        delay = max(retry_after_sec, min(60.0, base_delay_sec * (2 ** (attempt - 1)) + jitter))
        await asyncio.sleep(delay)

    assert last_exc is not None
    raise last_exc
`;
}

function buildToolsRegistryPy(c: SubmissionConfig): string {
  return `"""Tool schemas exposed to the LLM and dispatcher onto PLE TaskBridge calls."""

from typing import Any, Dict, Optional, Tuple

from taskbridge import TaskBridge
from tools.files import edit_file_text, read_file_b64, write_file_chunked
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
            "description": "Write or append a UTF-8 file inside the task container (auto-chunked in 4 MiB parts).",
            "parameters": {
                "type": "object",
                "properties": {
                    "path": {"type": "string"},
                    "content": {"type": "string"},
                    "append": {"type": "boolean", "default": False},
                },
                "required": ["path", "content"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "edit_file",
            "description": "Replace exact text once inside an existing file without rewriting the whole file.",
            "parameters": {
                "type": "object",
                "properties": {
                    "path": {"type": "string"},
                    "old_text": {"type": "string"},
                    "new_text": {"type": "string"},
                },
                "required": ["path", "old_text", "new_text"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "mcp_call",
            "description": "Invoke an MCP server tool via Streamable HTTP protocol http request.",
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
    if "_parse_error" in arguments:
        return (
            f"ERROR: {arguments['_parse_error']}. Keep arguments valid JSON (for large outputs, write via a short Python script in exec).",
            None,
        )

    if name == "exec":
        command = arguments.get("command")
        if not isinstance(command, str) or not command.strip():
            return "ERROR: exec requires a non-empty 'command' string.", None
        out = await run_exec(
            bridge,
            command=command,
            timeout_sec=int(arguments.get("timeout_sec", ${c.execTimeoutSec})),
        )
        return out, None

    if name == "read_file":
        path = arguments.get("path")
        if not isinstance(path, str) or not path.strip():
            return "ERROR: read_file requires a 'path' string.", None
        text = await read_file_b64(bridge, path=path)
        return text, None

    if name == "write_file":
        path = arguments.get("path")
        content = arguments.get("content")
        if not isinstance(path, str) or not path.strip() or content is None:
            return "ERROR: write_file requires 'path' and 'content' strings.", None
        raw_cap = min(int(limits.get("max_write_bytes", 10_000_000)), 4 << 20)
        status = await write_file_chunked(
            bridge,
            path=path,
            content=str(content),
            append=bool(arguments.get("append", False)),
            max_chunk_bytes=max(65536, raw_cap),
        )
        return status, path

    if name == "edit_file":
        path = arguments.get("path")
        old_text = arguments.get("old_text")
        new_text = arguments.get("new_text")
        if not isinstance(path, str) or not isinstance(old_text, str) or not isinstance(new_text, str):
            return "ERROR: edit_file requires 'path', 'old_text', and 'new_text' strings.", None
        status = await edit_file_text(bridge, path=path, old_text=old_text, new_text=new_text)
        return status, path

    if name == "mcp_call":
        server = arguments.get("server")
        tool_name = arguments.get("tool_name")
        if not isinstance(server, str) or not isinstance(tool_name, str):
            return "ERROR: mcp_call requires 'server' and 'tool_name' strings.", None
        res = await call_mcp_tool(
            bridge,
            server=server,
            tool_name=tool_name,
            arguments=arguments.get("arguments") or {},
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

function buildToolsFilesPy(_c: SubmissionConfig): string {
  return `"""Base64 read_file, edit_file, and chunked write_file (4 MiB parts, append=True) helpers."""

import base64
from taskbridge import TaskBridge

WRITE_CHUNK = 4 << 20


async def read_file_b64(bridge: TaskBridge, path: str) -> str:
    res = await bridge.read_file(path)
    if not res.get("ok"):
        return f"ERROR: could not read {path} ({res.get('error', 'unknown error')})"
    raw = base64.b64decode(res.get("content_b64", ""))
    return raw.decode("utf-8", errors="replace")


async def write_file_chunked(
    bridge: TaskBridge,
    path: str,
    content: str,
    append: bool = False,
    max_chunk_bytes: int = WRITE_CHUNK,
) -> str:
    raw = content.encode("utf-8")
    if len(raw) == 0:
        res = await bridge.write_file(path, "", append=append)
        return f"Wrote 0 bytes to {path} (ok={res.get('ok')})"

    offset = 0
    chunk_index = 0
    while offset < len(raw):
        chunk = raw[offset : offset + max_chunk_bytes]
        b64 = base64.b64encode(chunk).decode("ascii")
        res = await bridge.write_file(path, b64, append=(append or chunk_index > 0))
        if not res.get("ok"):
            return f"ERROR writing chunk {chunk_index} to {path} ({res.get('error', 'unknown error')})"
        offset += len(chunk)
        chunk_index += 1

    return f"Wrote {len(raw)} bytes to {path} in {chunk_index} chunk(s)."


async def edit_file_text(bridge: TaskBridge, path: str, old_text: str, new_text: str) -> str:
    current = await read_file_b64(bridge, path)
    if current.startswith("ERROR: could not read"):
        return current
    count = current.count(old_text)
    if count != 1:
        return f"ERROR: old_text matched {count} times in {path}; must match exactly once."
    updated = current.replace(old_text, new_text, 1)
    return await write_file_chunked(bridge, path=path, content=updated, append=False)
`;
}

function buildToolsMcpPy(c: SubmissionConfig): string {
  return `"""Streamable HTTP MCP client and tool-catalog summarizer (docs/protocol.md).

Follows the official PLE MCP Streamable HTTP flow:
1. POST initialize -> capture Mcp-Session-Id & MCP-Protocol-Version headers
2. POST notifications/initialized
3. POST tools/list / tools/call with Accept: application/json, text/event-stream
4. Summarize oversized tools/list schemas before inserting into LLM context.
"""

import json
from typing import Any, Dict, List, Optional
from taskbridge import TaskBridge

MCP_PROTOCOL_VERSION = "2025-03-26"
_SESSION_HEADERS: Dict[str, Dict[str, str]] = {}


def _resolve_server_url(bridge: TaskBridge, server_name: str) -> Optional[str]:
    for srv in bridge.mcp_servers:
        if srv.get("name") == server_name or srv.get("id") == server_name or srv.get("url") == server_name:
            return srv.get("url")
    return None


def _parse_mcp_response(body_bytes: bytes, content_type: str) -> Dict[str, Any]:
    text = body_bytes.decode("utf-8", errors="replace").strip()
    if not text:
        return {}
    if "text/event-stream" in content_type.lower() or text.startswith("data:") or text.startswith("event:"):
        last_obj: Dict[str, Any] = {}
        data_lines: List[str] = []
        for line in text.splitlines():
            if line.startswith("data:"):
                data_lines.append(line[5:].strip())
            elif line == "" and data_lines:
                payload = "\\n".join(data_lines)
                data_lines.clear()
                try:
                    parsed = json.loads(payload)
                    if isinstance(parsed, dict):
                        last_obj = parsed
                except json.JSONDecodeError:
                    pass
        if data_lines:
            try:
                parsed = json.loads("\\n".join(data_lines))
                if isinstance(parsed, dict):
                    last_obj = parsed
            except json.JSONDecodeError:
                pass
        return last_obj
    try:
        parsed = json.loads(text)
        return parsed if isinstance(parsed, dict) else {"raw": text[:4000]}
    except json.JSONDecodeError:
        return {"raw": text[:4000]}


async def _ensure_initialized(bridge: TaskBridge, server_name: str, url: str) -> Dict[str, str]:
    if server_name in _SESSION_HEADERS:
        return _SESSION_HEADERS[server_name]

    base_headers = {
        "Content-Type": "application/json",
        "Accept": "application/json, text/event-stream",
    }
    init_body = json.dumps({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": MCP_PROTOCOL_VERSION,
            "capabilities": {},
            "clientInfo": {"name": "${c.name}", "version": "1.0"},
        },
    }).encode("utf-8")

    res = await bridge.http(url=url, method="POST", headers=base_headers, body=init_body)
    resp_headers = {str(k).lower(): str(v) for k, v in (res.get("headers") or {}).items()}
    session_headers = dict(base_headers)
    if "mcp-session-id" in resp_headers:
        session_headers["Mcp-Session-Id"] = resp_headers["mcp-session-id"]
    init_json = _parse_mcp_response(res.get("body", b""), resp_headers.get("content-type", ""))
    proto = (init_json.get("result") or {}).get("protocolVersion") or resp_headers.get("mcp-protocol-version") or MCP_PROTOCOL_VERSION
    session_headers["MCP-Protocol-Version"] = str(proto)

    notif_body = json.dumps({"jsonrpc": "2.0", "method": "notifications/initialized"}).encode("utf-8")
    await bridge.http(url=url, method="POST", headers=session_headers, body=notif_body)
    _SESSION_HEADERS[server_name] = session_headers
    return session_headers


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
        url = srv.get("url")
        if not isinstance(url, str) or not url:
            lines.append(f"- Server '{name}': missing 'url' in mcp_servers descriptor")
            continue
        try:
            headers = await _ensure_initialized(bridge, name, url)
            body = json.dumps({"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}}).encode("utf-8")
            res = await bridge.http(url=url, method="POST", headers=headers, body=body)
            resp_headers = {str(k).lower(): str(v) for k, v in (res.get("headers") or {}).items()}
            parsed = _parse_mcp_response(res.get("body", b""), resp_headers.get("content-type", ""))
            result_obj = parsed.get("result") or {}
            tools = result_obj.get("tools") if isinstance(result_obj, dict) else []
            if not isinstance(tools, list):
                tools = []
            lines.append(f"- Server '{name}' ({url}): {len(tools)} tools")
            for t in tools:
                if not isinstance(t, dict):
                    continue
                desc = (t.get("description") or "").replace("\\n", " ")[:120]
                arg_keys = list((t.get("inputSchema") or {}).get("properties", {}).keys())
                lines.append(f"  * {t.get('name')}({', '.join(arg_keys[:8])}): {desc}")
        except Exception as exc:
            lines.append(f"- Server '{name}': discovery failed ({exc})")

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
    url = _resolve_server_url(bridge, server)
    if not url:
        return f"ERROR: Unknown MCP server '{server}'. Available: {[s.get('name') or s.get('url') for s in bridge.mcp_servers]}"
    headers = await _ensure_initialized(bridge, server, url)
    body = json.dumps({
        "jsonrpc": "2.0",
        "id": 3,
        "method": "tools/call",
        "params": {"name": tool_name, "arguments": arguments},
    }).encode("utf-8")
    res = await bridge.http(url=url, method="POST", headers=headers, body=body)
    resp_headers = {str(k).lower(): str(v) for k, v in (res.get("headers") or {}).items()}
    parsed = _parse_mcp_response(res.get("body", b""), resp_headers.get("content-type", ""))
    return json.dumps(parsed, indent=2)[:24000]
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
  const modelSlug = c.modelId.replace(/^(google-cloud|openai-compatible)\//, '');
  const modelSourceFlag =
    c.llamaModelSource === 'local-gguf'
      ? `-m "${c.llamaGgufPath || `./models/${modelSlug || 'model'}.gguf`}"`
      : `-hf "${c.llamaHfRepo || 'ggml-org/gemma-4-26B-A4B-it-GGUF:Q4_K_M'}"`;

  const lines = [
    'llama-server \\',
    `  ${modelSourceFlag} \\`,
    `  --alias "${modelSlug}" \\`,
    `  -c ${c.llamaContextSize} \\`,
    '  -np 1 --kv-unified \\',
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

  lines.push('  --host 127.0.0.1 \\');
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
so manifest.json hashes are never polluted. Matches docs/protocol.md v1 frames.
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
            ws = await websockets.connect(uri, ping_interval=None, max_size=16 * 1024 * 1024)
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
                "max_write_bytes": 10000000,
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
                    "ok": True,
                    "exit_code": proc.returncode,
                    "output": out,
                    "truncated": False,
                    "timed_out": False,
                }))
            elif mtype == "read_file":
                p = (WORKDIR / msg["path"]).resolve()
                if p.is_file():
                    raw = p.read_bytes()
                    b64 = base64.b64encode(raw[:10_000_000]).decode("ascii")
                    await ws.send(json.dumps({
                        "type": "result",
                        "id": msg["id"],
                        "ok": True,
                        "content_b64": b64,
                        "size": len(raw),
                        "truncated": len(raw) > 10_000_000,
                    }))
                else:
                    await ws.send(json.dumps({"type": "result", "id": msg["id"], "ok": False, "error": "file not found"}))
            elif mtype == "write_file":
                p = (WORKDIR / msg["path"]).resolve()
                p.parent.mkdir(parents=True, exist_ok=True)
                data = base64.b64decode(msg["content_b64"])
                mode = "ab" if msg.get("append") else "wb"
                with open(p, mode) as f:
                    f.write(data)
                await ws.send(json.dumps({"type": "result", "id": msg["id"], "ok": True, "size": p.stat().st_size}))
            elif mtype == "http":
                # Echo an empty JSON-RPC result for Streamable HTTP MCP smoke tests
                resp_b64 = base64.b64encode(json.dumps({"jsonrpc": "2.0", "id": 1, "result": {"tools": []}}).encode()).decode("ascii")
                await ws.send(json.dumps({
                    "type": "result",
                    "id": msg["id"],
                    "ok": True,
                    "status": 200,
                    "headers": {"content-type": "application/json"},
                    "body_b64": resp_b64,
                    "truncated": False,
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

function buildLocalCaddyfile(c: SubmissionConfig): string {
  const upstreamDefault = c.providerRoute === 'local-llamacpp' ? '127.0.0.1:8080' : '127.0.0.1:8000';
  return `# Official google-research/ple Caddy auth gate for local model servers (docs/local-models.md).
# With MODEL_API_KEY unset it responds 401 to everything.
#   Local:     MODEL_API_KEY=... caddy run --config Caddyfile
#   Public IP: GATE_ADDRESS=llm.example.org MODEL_API_KEY=... caddy run --config Caddyfile

{$GATE_ADDRESS::8090} {
	@model {
		path /v1/*
		expression \`{env.MODEL_API_KEY} != "" && {header.Authorization} == "Bearer " + {env.MODEL_API_KEY}\`
	}
	handle @model {
		reverse_proxy {$MODEL_SERVER:${upstreamDefault}} {
			header_up Host {upstream_hostport}
		}
	}
	handle {
		respond 401
	}
}
`;
}

function buildLocalEnvExample(c: SubmissionConfig): string {
  if (c.providerRoute === 'local-llamacpp') {
    const isTunnel = c.executionPattern === 'kaggle-pattern-a' || c.llamaTopology === 'kaggle-tunnel';
    return `# External env file for kit check / eval/run.py --env-file ../local_orch/local.env
# Keep strictly OUTSIDE your submission git repo!
MODEL_API_KEY=replace-with-random-secret
${isTunnel ? `MODEL_BASE_URL=${c.localTunnelUrl}` : 'MODEL_BASE_URL=http://localhost:8090/v1'}
# Optional: separate judge server if eval/run.py should not reuse the local model as LLM judge
# JUDGE_BASE_URL=https://generativelanguage.googleapis.com/v1beta/openai
`;
  }
  return `# External env file for kit check / eval/run.py --env-file ../local_orch/local.env
MODEL_API_KEY=REPLACE_WITH_${c.apiKeyEnvVar}
MODEL_BASE_URL=${c.baseUrl}
`;
}

function buildDockerEvalSh(c: SubmissionConfig): string {
  const isLocal = c.providerRoute === 'local-llamacpp';
  const isTunnel = isLocal && (c.executionPattern === 'kaggle-pattern-a' || c.llamaTopology === 'kaggle-tunnel');
  const runtimeBaseUrl = isTunnel ? c.localTunnelUrl : isLocal ? 'http://localhost:8090/v1' : c.baseUrl;

  if (c.providerRoute === 'google-cloud') {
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

# Start local Vertex AI proxy (billed to your project locally; free on eval server)
export VERTEXAI_PROJECT="${c.vertexProject}"
export MODEL_PROXY_URL="${c.modelProxyUrl}"
export MODEL_PROXY_KEY="local-proxy-secret"
./kit/model_proxy/start.sh &

# 3. Pre-flight check (including cancel test)
uv run python -m kit check ../${c.name} --cancel-test

# 4. Run full dev set (writes ../${c.name}/artifacts/)
# Tip: test 1 task first with: uv run python eval/run.py ../${c.name} --tasks <task_id>
uv run python eval/run.py ../${c.name}

# 5. Verify artifacts & manifest hashes (expect all dev tasks usable, zero REFUSED lines)
uv run python -m kit artifacts ../${c.name}

# 6. Commit harness + artifacts together in one commit
git -C ../${c.name} add -A
git -C ../${c.name} commit -m "harness and dev artifacts"
uv run python -m kit check ../${c.name}
`;
  }

  return `#!/usr/bin/env bash
# Docker Host Orchestration Script (keep outside ../${c.name})
# Matches google-research/ple docs/local-models.md & custom-openai workflow.
set -euo pipefail

# 1. Prerequisites
uv tool install harbor==0.20.0 --with websockets

# 2. Clone competition evaluator beside your submission repo
if [ ! -d "ple" ]; then
  git clone https://github.com/google-research/ple.git
fi

# Prepare external local.env (never inside ../${c.name})
if [ ! -f "local_orch/local.env" ]; then
  cp local_orch/local.env.example local_orch/local.env
  echo "Edit local_orch/local.env with your MODEL_API_KEY before continuing."
  exit 1
fi
${isLocal && !isTunnel ? `
# Start Caddy auth gate on :8090 in front of llama-server (127.0.0.1:8080)
# Requires: caddy (https://caddyserver.com)
set -a && source local_orch/local.env && set +a
caddy run --config local_orch/Caddyfile &
CADDY_PID=$!
trap 'kill $CADDY_PID 2>/dev/null || true' EXIT
` : ''}
cd ple

# 3. Pre-flight check (overrides placeholder model_base_url for local server / tunnel)
uv run python -m kit check ../${c.name} \\
  --env-file ../local_orch/local.env \\
  --model-base-url "${runtimeBaseUrl}" \\
  --cancel-test

# 4. Run dev set (writes ../${c.name}/artifacts/)
# Note: eval/run.py uses the local model as LLM judge unless JUDGE_BASE_URL or MODEL_PROXY_URL is set.
uv run python eval/run.py ../${c.name} \\
  --env-file ../local_orch/local.env \\
  --model-base-url "${runtimeBaseUrl}"

# 5. Verify artifacts & manifest hashes
uv run python -m kit artifacts ../${c.name}

# 6. Note: Switch submission.yaml model_api to google-cloud/<id> (and remove model_base_url) before final competition commit.
`;
}

function buildLlamaServerSh(c: SubmissionConfig): string {
  const modelSlug = c.modelId.replace(/^(google-cloud|openai-compatible)\//, '');
  return `#!/usr/bin/env bash
# Launch llama-server for ${modelSlug} (Q4 weights, ${c.llamaKvCacheType} KV cache, -c ${c.llamaContextSize})
# Runs behind local_orch/Caddyfile (:8090) and keeps strictly outside ../${c.name} so manifest hashes stay clean.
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

  if (config.providerRoute !== 'google-cloud') {
    files.push({
      id: 'local_orch/local.env.example',
      zone: 'external',
      path: 'local_orch/local.env.example',
      language: 'text',
      purpose: 'External env template for kit check / eval/run.py --env-file (never committed in submission repo).',
      content: buildLocalEnvExample(config),
    });
  }

  if (config.providerRoute === 'local-llamacpp' || config.executionPattern === 'kaggle-pattern-a') {
    files.push(
      {
        id: 'local_orch/Caddyfile',
        zone: 'external',
        path: 'local_orch/Caddyfile',
        language: 'text',
        purpose: 'Official PLE Bearer auth gate on :8090 forwarding /v1/* to the local model server.',
        content: buildLocalCaddyfile(config),
      },
      {
        id: 'local_orch/start_llama_server.sh',
        zone: 'external',
        path: 'local_orch/start_llama_server.sh',
        language: 'bash',
        purpose: 'Launches llama-server with --alias, Q4 weights, quantized KV cache, --cpu-moe, and --jinja outside the hashed repo.',
        content: buildLlamaServerSh(config),
      }
    );
  }

  return files;
}
