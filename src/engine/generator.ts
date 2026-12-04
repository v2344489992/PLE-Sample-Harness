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

  const effortOverride =
    c.architecture === 'custom-openai' && c.thinkingLevel && c.thinkingLevel !== 'high'
      ? `\n  REASONING_EFFORT: "${c.thinkingLevel}"`
      : '';

  const customOpenAiFlags =
    c.architecture === 'custom-openai'
      ? `\n  DYNAMIC_EFFORT: "1"\n  VERIFY_PASSES: "1"`
      : '';

  const envBlock =
    c.architecture === 'modular-python' || c.architecture === 'custom-openai'
      ? `env:
  MAX_OUTPUT_TOKENS: "${c.maxTokens}"${compactAt ? `\n  COMPACT_AT_TOKENS: "${compactAt}"` : ''}${effortOverride}${customOpenAiFlags}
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
  if (c.architecture === 'custom-openai') {
    return `openai==3.26.1
websockets==15.0.1
`;
  }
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

function escapePyTripleQuote(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/"""/g, '\\"""');
}

function buildCustomOpenAiReadmeMd(c: SubmissionConfig): string {
  return `# ${c.name} (Custom OpenAI PLE Harness)

Submission built from the official \`ple/sample_submissions/custom-openai\` architecture with 4-phase PLE engineering hardening.

## Files

- \`submission.yaml\`: Manifest configured for \`${c.modelId}\` with \`COMPACT_AT_TOKENS\` and \`MAX_OUTPUT_TOKENS\`.
- \`serve.py\`: OpenAI Chat Completions + Responses API (\`gpt-6\` / \`/v1/responses\`) streaming agent loop with:
  - **Phase 1 (Zero-Loss I/O & Deliverable Safety)**: Spills \`>30k\` char tool outputs to disk (\`/tmp/ple_tool_outputs/\` with \`.ple_state/tool_outputs/\` fallback), tracks \`.ple_state/manifest.json\`, maintains \`.ple_snapshots/{best_valid,best_feasible}/\` via \`.ple_state/ple_snap.py\`, guards against truncated \`finish_reason=length\` tool calls, reserves \`60s\` for final flush, and registers a Deterministic Finalizer.
  - **Phase 2 (Pinned State Across Compaction)**: Static byte-0 \`SYSTEM\` prompt in \`messages[0]\`, protected \`.ple_state/\` (\`manifest.json\`, \`precedence.md\`, \`facts_register.json\`, \`checklist.json\`, \`verify.py\`) synced via \`pin_state\` into \`messages[1]\`, and immune to \`compact()\` / \`remedy()\`.
  - **Phase 3 (Pre-Exit Verification Gate)**: Capped deterministic regular-file, non-symlink, native format open-checks, Excel formula-error scan (\`#REF!/#DIV/0!/#VALUE!/#NAME?\`), and \`.ple_state/verify.py\` verification before exit.
  - **Phase 4 (Domain Tooling & Loop Guard)**: Startup Python/CLI capability probe, \`.ple_state/render_view.py\` + native multimodal \`image_url\` pass-through with 4-turn image pruning, and normalized repeat-failure / stagnation guard.
- \`taskbridge.py\`: Serve Protocol v1 WebSocket bridge (\`0.0.0.0:$PORT\`, \`MAX_FRAME = 16 MiB\`) with \`Session.register_finalizer\`, deterministic snapshot recovery on normal exit & cancel, chunked \`write_file\`, and Streamable HTTP MCP client.
- \`requirements.txt\`: Pinned \`openai==3.26.1\` and \`websockets==15.0.1\`.

## Verification

\`\`\`bash
uv run python -m kit check .
uv run python eval/run.py --submission . --set dev --env-file ../local_orch/local.env
\`\`\`
`;
}

function buildCustomOpenAiTaskBridgePy(): string {
  return `"""Serve Protocol v1 bridge adapted from ple/sample_submissions/custom-openai/taskbridge.py."""

from __future__ import annotations

import asyncio
import base64
from collections.abc import Awaitable, Callable
import inspect
import json
import os
import shutil
import sys
from typing import Any
import uuid
import zipfile
import websockets

MAX_FRAME = 16 << 20
WRITE_CHUNK = (MAX_FRAME - 4096) * 3 // 4
MCP_PROTOCOL_VERSION = "2025-03-26"
TEXT_HEADERS = {
    "content-type": "application/json",
    "accept": "application/json, text/event-stream",
}


class Cancelled(Exception):
    """Raised when the host sends cancel or closes the socket."""


class Session:
    """Coroutine interface to the task container over Serve Protocol v1."""

    def __init__(self, ws: Any, task: dict[str, Any]) -> None:
        self._ws = ws
        self.task = task
        self.session: str = task.get("session", "")
        self.instruction: str = task.get("instruction", "")
        self.workdir: str = task.get("workdir", "/app")
        limits = task.get("limits")
        self.limits: dict[str, Any] = limits if isinstance(limits, dict) else {}
        raw_timeout = task.get("timeout_sec") or self.limits.get("agent_timeout_sec")
        self.timeout_sec: int | None = int(raw_timeout) if isinstance(raw_timeout, (int, float)) and raw_timeout > 0 else None
        self.mcp_servers: list[dict[str, Any]] = task.get("mcp_servers") or []
        self._pending: dict[str, asyncio.Future[dict[str, Any]]] = {}
        self._cancelled = False
        self._mcp_headers: dict[str, dict[str, str]] = {}
        self._mcp_id = 0
        self._send_lock = asyncio.Lock()
        self._finalizer: Callable[[], Awaitable[str | None]] | None = None

    def register_finalizer(self, fn: Callable[[], Awaitable[str | None]]) -> None:
        self._finalizer = fn

    def close_pending(self, reason: str = "connection lost") -> None:
        self._cancelled = True
        for fut in self._pending.values():
            if not fut.done():
                fut.set_exception(Cancelled(reason))

    async def _send(self, frame: dict[str, Any]) -> None:
        raw = json.dumps(frame)
        if len(raw.encode("utf-8")) > MAX_FRAME:
            raise ValueError(f"{frame.get('type')} frame exceeds {MAX_FRAME} bytes")
        async with self._send_lock:
            await self._ws.send(raw)

    async def _call(self, payload: dict[str, Any]) -> dict[str, Any]:
        if self._cancelled:
            raise Cancelled("cancelled")
        req_id = uuid.uuid4().hex
        fut: asyncio.Future[dict[str, Any]] = asyncio.get_running_loop().create_future()
        self._pending[req_id] = fut
        try:
            await self._send({**payload, "id": req_id})
            return await fut
        finally:
            self._pending.pop(req_id, None)

    async def exec(self, command: str, timeout_sec: int = 120) -> tuple[int, str, bool]:
        res = await self._call({"type": "exec", "command": command, "timeout_sec": max(1, min(int(timeout_sec), 600))})
        return int(res.get("exit_code", -1)), str(res.get("output", "")), bool(res.get("timed_out", False))

    async def read_file(self, path: str) -> bytes:
        res = await self._call({"type": "read_file", "path": path})
        if not res.get("ok"):
            raise OSError(str(res.get("error", f"read_file failed: {path}")))
        return base64.b64decode(res.get("content_b64", ""))

    async def write_file(self, path: str, content: str | bytes, append: bool = False) -> int:
        raw = content.encode("utf-8") if isinstance(content, str) else content
        if not raw:
            res = await self._call({"type": "write_file", "path": path, "content_b64": "", "append": bool(append)})
            if not res.get("ok"):
                raise OSError(str(res.get("error", f"write_file failed: {path}")))
            return int(res.get("size", 0))
        size = 0
        for idx, offset in enumerate(range(0, len(raw), WRITE_CHUNK)):
            chunk = raw[offset : offset + WRITE_CHUNK]
            res = await self._call({
                "type": "write_file",
                "path": path,
                "content_b64": base64.b64encode(chunk).decode("ascii"),
                "append": bool(append or idx > 0),
            })
            if not res.get("ok"):
                raise OSError(str(res.get("error", f"write_file failed: {path}")))
            size = int(res.get("size", size + len(chunk)))
        return size

    async def http(self, url: str, method: str = "GET", headers: dict[str, str] | None = None, body: str | bytes = b"") -> tuple[int, dict[str, str], bytes]:
        raw = body.encode("utf-8") if isinstance(body, str) else body
        res = await self._call({
            "type": "http",
            "url": url,
            "method": method,
            "headers": headers or {},
            "body_b64": base64.b64encode(raw).decode("ascii"),
        })
        if not res.get("ok"):
            raise OSError(str(res.get("error", f"http failed: {url}")))
        return (
            int(res.get("status", 0)),
            {str(k).lower(): str(v) for k, v in (res.get("headers") or {}).items()},
            base64.b64decode(res.get("body_b64", "")),
        )

    def _mcp_server(self, name: str) -> str:
        for s in self.mcp_servers:
            if s.get("name") == name or s.get("id") == name:
                return str(s["url"])
        raise KeyError(f"unknown MCP server: {name}")

    async def _mcp_post(self, url: str, headers: dict[str, str], body: dict[str, Any]) -> tuple[dict[str, str], dict[str, Any]]:
        status, resp_headers, raw = await self.http(url, method="POST", headers=headers, body=json.dumps(body))
        if status >= 400:
            raise OSError(f"MCP HTTP {status}: {raw.decode('utf-8', 'replace')[:300]}")
        text = raw.decode("utf-8", "replace").strip()
        if not text:
            return resp_headers, {}
        if "text/event-stream" in resp_headers.get("content-type", "") or text.startswith("data:") or text.startswith("event:"):
            last: dict[str, Any] = {}
            buf: list[str] = []
            for line in text.splitlines():
                if line.startswith("data:"):
                    buf.append(line[5:].strip())
                elif not line and buf:
                    try:
                        last = json.loads("\\n".join(buf))
                    except json.JSONDecodeError:
                        pass
                    buf.clear()
            if buf:
                try:
                    last = json.loads("\\n".join(buf))
                except json.JSONDecodeError:
                    pass
            return resp_headers, last
        return resp_headers, json.loads(text)

    async def mcp_init(self, name: str) -> dict[str, str]:
        if name in self._mcp_headers:
            return self._mcp_headers[name]
        url = self._mcp_server(name)
        self._mcp_id += 1
        resp_headers, msg = await self._mcp_post(url, dict(TEXT_HEADERS), {
            "jsonrpc": "2.0",
            "id": self._mcp_id,
            "method": "initialize",
            "params": {"protocolVersion": MCP_PROTOCOL_VERSION, "capabilities": {}, "clientInfo": {"name": "custom-openai", "version": "1.0"}},
        })
        hdrs = dict(TEXT_HEADERS)
        if "mcp-session-id" in resp_headers:
            hdrs["mcp-session-id"] = resp_headers["mcp-session-id"]
        proto = (msg.get("result") or {}).get("protocolVersion") or resp_headers.get("mcp-protocol-version") or MCP_PROTOCOL_VERSION
        hdrs["mcp-protocol-version"] = str(proto)
        await self._mcp_post(url, hdrs, {"jsonrpc": "2.0", "method": "notifications/initialized"})
        self._mcp_headers[name] = hdrs
        return hdrs

    async def mcp_tools(self, name: str) -> list[dict[str, Any]]:
        hdrs = await self.mcp_init(name)
        url = self._mcp_server(name)
        tools: list[dict[str, Any]] = []
        cursor: str | None = None
        while True:
            self._mcp_id += 1
            params = {"cursor": cursor} if cursor else {}
            _, msg = await self._mcp_post(url, hdrs, {"jsonrpc": "2.0", "id": self._mcp_id, "method": "tools/list", "params": params})
            res = msg.get("result") or {}
            tools.extend(res.get("tools") or [])
            cursor = res.get("nextCursor")
            if not cursor:
                return tools

    async def mcp_call(self, name: str, tool: str, arguments: dict[str, Any] | None = None) -> dict[str, Any]:
        hdrs = await self.mcp_init(name)
        url = self._mcp_server(name)
        self._mcp_id += 1
        _, msg = await self._mcp_post(url, hdrs, {
            "jsonrpc": "2.0",
            "id": self._mcp_id,
            "method": "tools/call",
            "params": {"name": tool, "arguments": arguments or {}},
        })
        if "error" in msg:
            raise RuntimeError(f"MCP error from {name}.{tool}: {msg['error']}")
        return msg.get("result") or {}

    async def log(self, text: str) -> None:
        await self._send({"type": "log", "text": text})

    async def usage(self, model: str, input_tokens: int, output_tokens: int, **extra: int) -> None:
        frame: dict[str, Any] = {"type": "usage", "model": model, "input_tokens": input_tokens, "output_tokens": output_tokens}
        frame.update(extra)
        await self._send(frame)


def _is_valid_deliverable_file(file_path: str) -> bool:
    if not os.path.isfile(file_path) or os.path.islink(file_path):
        return False
    try:
        if os.path.getsize(file_path) <= 0:
            return False
        ext = os.path.splitext(file_path)[1].lower()
        if ext == ".json":
            json.load(open(file_path, "r", encoding="utf-8"))
        elif ext in (".xlsx", ".xlsm", ".docx", ".zip"):
            with zipfile.ZipFile(file_path, "r") as zf:
                names = set(zf.namelist())
                if ext == ".docx" and "word/document.xml" not in names:
                    return False
                if ext in (".xlsx", ".xlsm") and not any(n.startswith("xl/worksheets/sheet") for n in names):
                    return False
        elif ext == ".pdf":
            with open(file_path, "rb") as fh:
                if not fh.read(16).startswith(b"%PDF-"):
                    return False
        elif ext == ".ifc":
            with open(file_path, "r", encoding="utf-8", errors="replace") as fh:
                if "ISO-10303-21" not in fh.read(2048):
                    return False
        elif ext == ".dxf":
            with open(file_path, "r", encoding="utf-8", errors="replace") as fh:
                txt = fh.read(200_000)
                if "SECTION" not in txt and "EOF" not in txt:
                    return False
        return True
    except Exception:
        return False


def verify_and_restore_local(workdir: str) -> str:
    if not workdir or not os.path.isdir(workdir):
        return ""
    base = os.path.realpath(workdir)
    manifest_path = os.path.join(base, ".ple_state", "manifest.json")
    if not os.path.isfile(manifest_path):
        return ""
    try:
        manifest = json.load(open(manifest_path, "r", encoding="utf-8"))
    except Exception:
        return ""
    deliverables = manifest.get("deliverables")
    if not isinstance(deliverables, list) or not deliverables:
        return ""
    restored, missing = [], []
    for rel in deliverables:
        if not isinstance(rel, str) or not rel.strip():
            continue
        clean_rel = rel.lstrip("/")
        if clean_rel.startswith("app/"):
            clean_rel = clean_rel[4:]
        target = os.path.realpath(os.path.join(base, clean_rel))
        if target != base and not target.startswith(base + os.sep):
            continue
        if _is_valid_deliverable_file(target):
            continue
        recovered = False
        for snap_label in ("best_feasible", "best_valid"):
            snap_src = os.path.realpath(os.path.join(base, ".ple_snapshots", snap_label, clean_rel))
            if snap_src.startswith(base + os.sep) and _is_valid_deliverable_file(snap_src):
                os.makedirs(os.path.dirname(target), exist_ok=True)
                if os.path.islink(target):
                    os.unlink(target)
                shutil.copyfile(snap_src, target)
                restored.append(f"{clean_rel}<-{snap_label}")
                recovered = True
                break
        if not recovered:
            missing.append(clean_rel)
    notes = []
    if restored:
        notes.append("restored from snapshot: " + ", ".join(restored))
    if missing:
        notes.append("unverified/missing deliverables: " + ", ".join(missing))
    return "; ".join(notes)


async def _run_finalizer(session: Session, timeout: float = 4.0) -> str:
    note = ""
    if session._finalizer is not None and not session._cancelled:
        try:
            res = await asyncio.wait_for(session._finalizer(), timeout=timeout)
            if isinstance(res, str) and res.strip():
                note = res.strip()
        except Exception:
            pass
    if not note:
        note = verify_and_restore_local(session.workdir)
    if note and not session._cancelled:
        try:
            await session.log(f"finalizer: {note}")
        except Exception:
            pass
    return note


async def _serve(solve: Callable[[Session], Awaitable[str]], ws: Any) -> None:
    task = json.loads(await ws.recv())
    if task.get("type") != "task":
        raise ValueError(f"expected task frame, got {task.get('type')!r}")
    session = Session(ws, task)

    async def reader() -> None:
        try:
            async for raw in ws:
                msg = json.loads(raw)
                mtype = msg.get("type")
                if mtype == "cancel":
                    session.close_pending("cancelled")
                    return
                if mtype == "result":
                    fut = session._pending.get(msg.get("id"))
                    if fut and not fut.done():
                        fut.set_result(msg)
        except Exception as exc:
            session.close_pending(str(exc))

    read_task = asyncio.create_task(reader())
    solve_task = asyncio.create_task(solve(session))
    done, _ = await asyncio.wait({read_task, solve_task}, return_when=asyncio.FIRST_COMPLETED)
    try:
        if solve_task in done:
            final_msg = await solve_task
            fin_note = await _run_finalizer(session, timeout=4.0)
            msg = final_msg or ""
            if fin_note:
                msg = f"{msg}\\n[Finalizer: {fin_note}]".strip()
            await session._send({"type": "done", "final_message": msg})
        else:
            solve_task.cancel()
            try:
                await solve_task
            except BaseException:
                pass
            fin_note = await _run_finalizer(session, timeout=1.5)
            cancel_msg = "Stopped early: task cancelled."
            if fin_note:
                cancel_msg = f"{cancel_msg}\\n[Finalizer: {fin_note}]"
            await session._send({"type": "done", "final_message": cancel_msg})
    except Exception as exc:
        print(f"taskbridge error: {exc}", file=sys.stderr)
        try:
            await session._send({"type": "error", "message": str(exc)})
        except Exception:
            pass
    finally:
        read_task.cancel()


def run(solve: Callable[[Session], Awaitable[str]]) -> None:
    if not callable(solve) or not inspect.iscoroutinefunction(solve):
        raise TypeError("solve(session) must be an async coroutine")
    port = int(os.environ.get("PORT", "8080"))

    async def main() -> None:
        async with websockets.serve(lambda ws: _serve(solve, ws), "0.0.0.0", port, max_size=MAX_FRAME, ping_interval=None):
            await asyncio.Future()

    asyncio.run(main())
`;
}

function buildCustomOpenAiServePy(c: SubmissionConfig): string {
  const customGuidance = escapePyTripleQuote(
    [c.systemPrompt.trim(), c.harnessNote.trim()].filter(Boolean).join('\n\n')
  );
  return `"""OpenAI tool-calling harness adapted from ple/sample_submissions/custom-openai/serve.py with 4-phase PLE upgrades."""

from __future__ import annotations

import asyncio
import base64
import csv
import hashlib
import io
import json
import os
import posixpath
import re
import shlex
import sys
from typing import Any
import xml.etree.ElementTree as ET
import zipfile

import openai
import taskbridge

MODEL = os.environ.get("MODEL_NAME", "${yamlEscape(c.modelId.replace(/^(openai-compatible|google-cloud)\//, ''))}")
MAX_EFFORT_MODELS = ("claude", "glm", "gpt-6", "deepseek-v4")
EFFORT = os.environ.get("REASONING_EFFORT") or (
    "max" if any(m in MODEL.lower() for m in MAX_EFFORT_MODELS) else "high"
)
DYNAMIC_EFFORT = os.environ.get("DYNAMIC_EFFORT", "1") != "0"
EXPLORE_EFFORT = os.environ.get("EXPLORE_EFFORT", "medium")
VERIFY_PASSES = int(os.environ.get("VERIFY_PASSES", "1"))
MAX_GATE_RETRIES = int(os.environ.get("MAX_GATE_RETRIES", "4"))
RESPONSES_MODELS = ("gpt-6",)
RESPONSES_ONLY = re.compile(r"/v1/responses|not supported.{0,80} in /v1/chat/completions")
CACHE_MARK = "claude" in MODEL.lower()
COMPACT_AT_TOKENS = int(os.environ.get("COMPACT_AT_TOKENS", "${resolveCompactAtTokens(c) ?? 150000}"))
TOOL_RESULT_CHARS = 30_000
SPILL_DIR = "/tmp/ple_tool_outputs"
SPILL_FALLBACK_DIR = ".ple_state/tool_outputs"
MAX_IMAGE_BYTES = 2 * 1024 * 1024
IMAGE_PRUNE_TURNS = 4
MAX_REPEAT_FAILURES = 3
MAX_STAGNATION_TURNS = 8
DIRECT_MCP_CHARS = 40_000
MAX_TOOLS = 128
KEEP_RECENT_RESULTS = 12
FINISH_MARGIN_SEC = 180
FINISH_RESERVE_SEC = 60
RETRY_WAITS = (5, 15, 30, 60, 120)
INTERNAL_PREFIXES = (".ple_state/", ".ple_snapshots/", "ple_tool_outputs/")
CONTEXT_FULL = re.compile(
    r"context.?(length|window|size|limit)|maximum context|too many tokens|prompt is too long|maximum prompt length"
    r"|(input|prompt|request|messages?)\\b[^.]{0,40}(too long|exceed)|exceed[^.]{0,40}(token|context)",
    re.I,
)
UNSUPPORTED = re.compile(
    r"unsupported|unrecogni[sz]ed|unknown|not supported|does not support|not (allowed|permitted)|extra (inputs|fields)|unexpected",
    re.I,
)

SNAPSHOT_HELPER_PY = '''#!/usr/bin/env python3
import json, os, shutil, sys, zipfile

ROOT = os.path.realpath(".")
MANIFEST = os.path.join(ROOT, ".ple_state", "manifest.json")
SNAP_ROOT = os.path.join(ROOT, ".ple_snapshots")

def is_valid(p):
    if not os.path.isfile(p) or os.path.islink(p) or os.path.getsize(p) <= 0:
        return False
    ext = os.path.splitext(p)[1].lower()
    try:
        if ext == ".json":
            json.load(open(p, "r", encoding="utf-8"))
        elif ext in (".xlsx", ".xlsm", ".docx", ".zip"):
            with zipfile.ZipFile(p, "r") as zf:
                names = set(zf.namelist())
                if ext == ".docx" and "word/document.xml" not in names:
                    return False
                if ext in (".xlsx", ".xlsm") and not any(n.startswith("xl/worksheets/sheet") for n in names):
                    return False
        elif ext == ".pdf":
            with open(p, "rb") as fh:
                if not fh.read(16).startswith(b"%PDF-"):
                    return False
        return True
    except Exception:
        return False

def load_deliverables():
    if not os.path.isfile(MANIFEST):
        return []
    try:
        data = json.load(open(MANIFEST, "r", encoding="utf-8"))
        return [d for d in data.get("deliverables", []) if isinstance(d, str) and d.strip()]
    except Exception:
        return []

def clean_rel(p):
    p = p.lstrip("/")
    return p[4:] if p.startswith("app/") else p

cmd = sys.argv[1] if len(sys.argv) > 1 else "status"
label = sys.argv[2] if len(sys.argv) > 2 else "best_valid"
if label not in ("best_valid", "best_feasible"):
    label = "best_valid"

if cmd == "save":
    saved = []
    for rel in load_deliverables():
        c = clean_rel(rel)
        src = os.path.realpath(os.path.join(ROOT, c))
        if not src.startswith(ROOT + os.sep) or not is_valid(src):
            continue
        dst = os.path.realpath(os.path.join(SNAP_ROOT, label, c))
        if not dst.startswith(SNAP_ROOT + os.sep):
            continue
        os.makedirs(os.path.dirname(dst), exist_ok=True)
        shutil.copyfile(src, dst)
        saved.append(c)
    print(json.dumps({"action": "save", "label": label, "saved": saved}))
elif cmd == "restore":
    restored = []
    for rel in load_deliverables():
        c = clean_rel(rel)
        src = os.path.realpath(os.path.join(SNAP_ROOT, label, c))
        dst = os.path.realpath(os.path.join(ROOT, c))
        if not src.startswith(SNAP_ROOT + os.sep) or not dst.startswith(ROOT + os.sep):
            continue
        if is_valid(src):
            os.makedirs(os.path.dirname(dst), exist_ok=True)
            if os.path.islink(dst):
                os.unlink(dst)
            shutil.copyfile(src, dst)
            restored.append(c)
    print(json.dumps({"action": "restore", "label": label, "restored": restored}))
else:
    info = {}
    for lbl in ("best_feasible", "best_valid"):
        base = os.path.join(SNAP_ROOT, lbl)
        found = []
        if os.path.isdir(base):
            for r, _, fs in os.walk(base):
                for fn in sorted(fs):
                    found.append(os.path.relpath(os.path.join(r, fn), base))
        info[lbl] = found
    print(json.dumps(info))
'''

RENDER_VIEW_HELPER_PY = '''#!/usr/bin/env python3
import os, shutil, subprocess, sys

if len(sys.argv) < 2:
    sys.exit(2)

src = sys.argv[1]
page = int(sys.argv[2]) if len(sys.argv) > 2 else 1
if not os.path.isfile(src):
    sys.exit(1)

ext = os.path.splitext(src)[1].lower()
out_dir = "/tmp/ple_renders"
try:
    os.makedirs(out_dir, exist_ok=True)
    probe = os.path.join(out_dir, ".write_test")
    open(probe, "wb").close()
    os.unlink(probe)
except Exception:
    out_dir = os.path.join(".ple_state", "renders")
    os.makedirs(out_dir, exist_ok=True)

stem = os.path.basename(src).replace(" ", "_")
out_png = os.path.join(out_dir, f"{stem}_p{page}.png")

if ext == ".pdf" and shutil.which("pdftoppm"):
    prefix = os.path.join(out_dir, f"{stem}_ppm")
    subprocess.run(["pdftoppm", "-png", "-r", "150", "-f", str(page), "-l", str(page), src, prefix], capture_output=True)
    for fn in sorted(os.listdir(out_dir)):
        if fn.startswith(f"{stem}_ppm") and fn.endswith(".png"):
            shutil.move(os.path.join(out_dir, fn), out_png)
            print(f"[IMAGE_ARTIFACT:{out_png}]")
            sys.exit(0)
if ext == ".png":
    shutil.copyfile(src, out_png)
    print(f"[IMAGE_ARTIFACT:{out_png}]")
    sys.exit(0)
try:
    from PIL import Image, ImageDraw
    if ext in (".jpg", ".jpeg", ".bmp", ".tif", ".tiff"):
        Image.open(src).convert("RGB").save(out_png, "PNG")
    else:
        img = Image.new("RGB", (900, 500), (248, 250, 252))
        d = ImageDraw.Draw(img)
        d.rectangle([20, 20, 880, 480], outline=(30, 41, 59), width=2)
        d.text((40, 40), f"Artifact Preview: {src} ({ext})", fill=(15, 23, 42))
        img.save(out_png, "PNG")
    print(f"[IMAGE_ARTIFACT:{out_png}]")
except Exception as exc:
    print(f"render_view unavailable: {exc}")
    sys.exit(1)
'''

client = openai.AsyncOpenAI(
    base_url=os.environ.get("MODEL_BASE_URL"),
    api_key=os.environ.get("MODEL_API_KEY") or "none",
    max_retries=0,
    timeout=900,
)

USER_GUIDANCE = """${customGuidance}"""

SYSTEM = """You are an expert engineer working on a task in a Linux container. Your tools act inside it: bash (it starts in {workdir}), read_file, write_file, edit_file, inspect_artifact, and pin_state. The container has no internet access.{mcp}

""" + USER_GUIDANCE + """

- Phase 0 Triage (Turns 1-3): Read input artifacts via inspect_artifact (set render_visual=true for CAD/drawings/PDF schematics), resolve superseding revisions, and call pin_state to lock requirements, units, deliverable paths, precedence, facts_register, and checklist into .ple_state/.
- Deliverable Safety & Snapshots: Write regular non-symlink deliverables cleanly at exact paths, write .ple_state/verify.py self-checks, and checkpoint valid versions via python3 .ple_state/ple_snap.py save best_valid (or best_feasible).
- Pre-Exit Verification: Reopen every deliverable, confirm zero Excel formula errors (#REF!/#DIV/0!/#VALUE!/#NAME?), and pass .ple_state/verify.py before finishing.
You have about {minutes} minutes in total; the time left is shown after the results of your tools.
When the work is done, answer without calling a tool: a short summary of what you delivered (the path of each file) and the key results."""

MCP_DIRECT = "\\n\\nThe task also offers its own tools (the functions named <server>__<tool>)."
MCP_CATALOG = "\\n\\nThe task also offers its own tools, listed below by server. Call mcp_find to see a tool's parameters, then mcp_call to run it.\\n{catalog}"


def tool(tool_name: str, description: str, required: list[str], /, **properties: Any) -> dict[str, Any]:
    return {
        "type": "function",
        "function": {
            "name": tool_name,
            "description": description,
            "parameters": {"type": "object", "properties": properties, "required": required},
        },
    }


TOOLS = [
    tool(
        "bash",
        "Run a bash command in the task container and return its exit code and output. Each call starts a new shell in the working directory: only files persist between calls.",
        ["command"],
        command={"type": "string"},
        timeout_sec={"type": "integer", "description": "Stop the command after this many seconds (default 120)."},
    ),
    tool("read_file", "Read a text file from the task container.", ["path"], path={"type": "string"}),
    tool(
        "write_file",
        "Create or overwrite a file in the task container; parent directories are created.",
        ["path", "content"],
        path={"type": "string"},
        content={"type": "string"},
        append={"type": "boolean", "description": "Add to the end of the file instead (write a large file in parts)."},
    ),
    tool(
        "edit_file",
        "Replace exact text in a file. old_text must occur exactly once unless replace_all is true.",
        ["path", "old_text", "new_text"],
        path={"type": "string"},
        old_text={"type": "string"},
        new_text={"type": "string"},
        replace_all={"type": "boolean"},
    ),
    tool(
        "inspect_artifact",
        "Summarize structured engineering artifacts (.xlsx, .xlsm, .docx, .dxf, .ifc, .pdf, .csv, .json, .zip, or images). Set render_visual=true to attach rendered PNG vision frames.",
        ["path"],
        path={"type": "string"},
        max_pages={"type": "integer"},
        max_rows={"type": "integer"},
        render_visual={"type": "boolean"},
    ),
    tool(
        "pin_state",
        "Pin governing engineering requirements, document precedence, verified facts, checklist, and deliverable paths into .ple_state/ across compaction.",
        [],
        objective={"type": "string"},
        task_type={"type": "string"},
        units_and_codes={"type": "string"},
        parameters={"type": "string"},
        deliverables={"type": "string"},
        decisions={"type": "string"},
        precedence={"type": "string"},
        facts_register={"type": "string"},
        checklist={"type": "string"},
    ),
]
MCP_TOOLS = [
    tool("mcp_find", "Show the description and parameters of the task's own tools that match a query.", ["query"], query={"type": "string"}),
    tool("mcp_call", "Run one of the task's own tools.", ["server", "name", "arguments"], server={"type": "string"}, name={"type": "string"}, arguments={"type": "object"}),
]


def extract_deliverable_paths(instruction: str) -> list[str]:
    exts = "xlsx|xlsm|xls|docx|pdf|json|csv|tsv|md|txt|py|dxf|ifc|step|stp|stl|zip|yaml|yml|html|png"
    pattern = re.compile(rf"(?<![\\w:/])(?:/app/)?([A-Za-z0-9._-]+(?:/[A-Za-z0-9._-]+)*\\.(?:{exts}))(?![\\w.])")
    found: list[str] = []
    for match in pattern.finditer(instruction or ""):
        c = match.group(1).lstrip("/")
        if any(c.startswith(pfx) for pfx in INTERNAL_PREFIXES):
            continue
        if c not in found:
            found.append(c)
    return found[:24]


def normalize_error_signature(tool_name: str, args: dict[str, Any], output: str) -> str | None:
    text = (output or "").strip()
    is_err = text.startswith("error:") or text.startswith("tool error")
    if not is_err and tool_name == "bash":
        m = re.match(r"exit\\s+(-?\\d+)", text)
        if m and m.group(1) != "0":
            is_err = True
    if not is_err:
        return None
    norm_args = json.dumps(args, sort_keys=True, ensure_ascii=False)[:300]
    first_lines = " ".join(ln.strip() for ln in text.splitlines()[:4])
    sig_body = re.sub(r"\\b\\d+\\b", "#", first_lines)[:180]
    return hashlib.sha256(f"{tool_name}|{norm_args}|{sig_body}".encode("utf-8")).hexdigest()[:16]


def clip(text: str, limit: int = TOOL_RESULT_CHARS) -> str:
    if len(text) <= limit:
        return text
    marker = f"\\n...[{len(text) - limit} chars omitted]...\\n"
    head = (limit - len(marker)) * 2 // 3
    tail = limit - len(marker) - head
    return text[:head] + marker + (text[-tail:] if tail else "")


def visible(text: str) -> str:
    text = re.sub(r"<think>.*?</think>", "", text, flags=re.S)
    text = re.sub(r"<think>.*", "", text, flags=re.S)
    return text.strip()


class Agent:
    def __init__(self, session: taskbridge.Session) -> None:
        self.session = session
        self.messages: list[dict[str, Any]] = []
        self.tools = list(TOOLS)
        self.mcp: dict[str, tuple[str, str]] = {}
        self.catalog: list[tuple[str, dict[str, Any]]] = []
        self.max_output = int(os.environ.get("MAX_OUTPUT_TOKENS", "${c.maxTokens}"))
        self.output_param = "max_completion_tokens"
        self.use_effort = bool(EFFORT)
        self.dynamic_effort = DYNAMIC_EFFORT
        self.effort_tier = "explore" if DYNAMIC_EFFORT else "solve"
        self.use_responses = any(m in MODEL.lower() for m in RESPONSES_MODELS)
        self.prompt_tokens = 0
        self.context_window: int | None = None
        self.instruction_base = ""
        self.pinned_state: dict[str, str] = {}
        self.written_paths: list[str] = []
        self.manifest_deliverables: list[str] = []
        self.capability_summary = ""
        self.verify_round = 0
        self.gate_retries = 0
        self._last_gate_passed = True
        self.error_counts: dict[str, int] = {}
        self.turns_since_mutation = 0
        self.pending_images: list[tuple[str, str]] = []
        self.spill_seq = 0
        self._snapshot_hint = ""
        loop = asyncio.get_running_loop()
        self.deadline = loop.time() + (session.timeout_sec or ${c.agentTimeoutSec})
        self.finish_margin = min(FINISH_MARGIN_SEC, (session.timeout_sec or ${c.agentTimeoutSec}) / 4)

    def path(self, p: str) -> str:
        return posixpath.join(self.session.workdir, p) if not posixpath.isabs(p) else p

    def estimate_prompt_tokens(self) -> int:
        return sum(len(json.dumps(m)) for m in self.messages) // 4

    def _active_effort(self, tool_choice: str) -> str | None:
        if not self.use_effort:
            return None
        if tool_choice == "none" or not self.dynamic_effort:
            return EFFORT
        return EXPLORE_EFFORT if self.effort_tier == "explore" else EFFORT

    @staticmethod
    def _is_readonly_bash(command: str) -> bool:
        cmd = command.strip()
        if not cmd or any(tok in cmd for tok in (">", ">>", "| tee", "python", "rm ", "mv ", "cp ", "mkdir ")):
            return False
        return cmd.split()[0].rsplit("/", 1)[-1] in {"ls", "find", "pwd", "head", "tail", "wc", "file", "stat", "cat", "which", "pdfinfo"}

    def _update_effort_tier(self, executed: list[tuple[str, dict[str, Any]]]) -> None:
        if not self.dynamic_effort:
            self.effort_tier = "solve"
            return
        for name, args in executed:
            if name in {"read_file", "inspect_artifact", "mcp_find", "pin_state"}:
                continue
            if name == "bash" and self._is_readonly_bash(str(args.get("command", ""))):
                continue
            self.effort_tier = "solve"
            return
        self.effort_tier = "explore"

    def _normalize_rel_path(self, path: str) -> str | None:
        raw = (path or "").strip()
        if not raw:
            return None
        base = self.session.workdir.rstrip("/") + "/"
        if raw.startswith(base):
            raw = raw[len(base):]
        elif raw.startswith("/app/"):
            raw = raw[5:]
        elif raw.startswith("/"):
            return None
        while raw.startswith("./"):
            raw = raw[2:]
        clean = posixpath.normpath(raw.lstrip("/"))
        if clean.startswith("..") or clean == ".":
            return None
        if any(clean == p.rstrip("/") or clean.startswith(p) for p in INTERNAL_PREFIXES):
            return None
        return clean

    def _track_deliverable_path(self, path: str) -> None:
        clean = self._normalize_rel_path(path)
        if not clean:
            return
        if clean not in self.written_paths:
            self.written_paths.append(clean)
        if clean not in self.manifest_deliverables:
            self.manifest_deliverables.append(clean)

    def _refresh_pinned_message(self) -> None:
        if len(self.messages) < 2:
            return
        sections = [self.instruction_base or self.session.instruction]
        if self.capability_summary:
            sections.append(f"## Sandbox Environment & Capabilities\\n{self.capability_summary}")
        lines = [f"- **{k}**: {v}" for k, v in self.pinned_state.items() if v]
        if lines:
            sections.append("## Pinned Engineering State (Preserved Across Compaction)\\n" + "\\n".join(lines))
        if self._snapshot_hint:
            sections.append(f"## Snapshot Status\\n{self._snapshot_hint}")
        self.messages[1]["content"] = "\\n\\n---\\n".join(sections)

    async def _sync_manifest(self) -> None:
        payload = json.dumps(
            {"deliverables": self.manifest_deliverables, "instruction_candidates": extract_deliverable_paths(self.instruction_base)},
            indent=2,
        )
        try:
            await self.session.write_file(self.path(".ple_state/manifest.json"), payload)
        except Exception:
            pass

    async def _init_ple_state(self) -> None:
        self.session.register_finalizer(self.finalize_deliverables)
        probe_script = (
            "import importlib, json, os, shutil\\n"
            "os.makedirs('.ple_state/tool_outputs', exist_ok=True)\\n"
            "os.makedirs('.ple_snapshots/best_valid', exist_ok=True)\\n"
            "os.makedirs('.ple_snapshots/best_feasible', exist_ok=True)\\n"
            "mods = ['openpyxl','pandas','numpy','scipy','ortools','cvxpy','pyomo','ezdxf','ifcopenshell','trimesh','shapely','docx','pypdf','fitz','PIL','matplotlib']\\n"
            "bins = ['libreoffice','soffice','pdftoppm','pdftotext','tesseract']\\n"
            "print('CAPABILITIES:' + json.dumps({'python_libs': [m for m in mods if importlib.util.find_spec(m) is not None], 'bins': [b for b in bins if shutil.which(b)]}))\\n"
        )
        try:
            _, out, _ = await self.session.exec(f"python3 -c {shlex.quote(probe_script)}", 20)
            for line in (out or "").splitlines():
                if line.startswith("CAPABILITIES:"):
                    caps = json.loads(line.split(":", 1)[1])
                    libs = ", ".join(caps.get("python_libs") or []) or "stdlib only"
                    bins = ", ".join(caps.get("bins") or []) or "none"
                    self.capability_summary = f"- Python libs: {libs}\\n- CLI utilities: {bins}"
                    break
            await self.session.write_file(self.path(".ple_state/ple_snap.py"), SNAPSHOT_HELPER_PY)
            await self.session.write_file(self.path(".ple_state/render_view.py"), RENDER_VIEW_HELPER_PY)
            await self._sync_manifest()
            init_scan_py = (
                "import json, os\\n"
                "snap = {}\\n"
                "for r, ds, fs in os.walk('.'):\\n"
                "  ds[:] = [d for d in sorted(ds) if not d.startswith('.') and d != 'ple_tool_outputs']\\n"
                "  for fn in sorted(fs):\\n"
                "    if fn.startswith('.'): continue\\n"
                "    p = os.path.relpath(os.path.join(r, fn), '.')\\n"
                "    try:\\n"
                "      st = os.lstat(p)\\n"
                "      snap[p] = [st.st_size, round(st.st_mtime, 3)]\\n"
                "    except OSError: pass\\n"
                "json.dump(snap, open('.ple_state/initial_files.json', 'w', encoding='utf-8'))\\n"
            )
            await self.session.exec(f"python3 -c {shlex.quote(init_scan_py)}", 10)
            for rel, tpl in (
                (".ple_state/precedence.md", "# Document Precedence & Superseding Revisions\\n- TBD\\n"),
                (".ple_state/facts_register.json", "{}\\n"),
                (".ple_state/checklist.json", "[]\\n"),
            ):
                try:
                    await self.session.read_file(self.path(rel))
                except Exception:
                    await self.session.write_file(self.path(rel), tpl)
        except Exception:
            pass
        self._refresh_pinned_message()

    async def spill_output(self, text: str, label: str = "tool") -> str:
        if len(text) <= TOOL_RESULT_CHARS:
            return text
        self.spill_seq += 1
        safe = re.sub(r"[^A-Za-z0-9._-]+", "_", label).strip("_")[:48] or "tool"
        fname = f"{self.spill_seq:04d}_{safe}.txt"
        spill_path = f"{SPILL_DIR}/{fname}"
        try:
            await self.session.write_file(spill_path, text)
        except Exception:
            spill_path = f"{SPILL_FALLBACK_DIR}/{fname}"
            try:
                await self.session.write_file(self.path(spill_path), text)
            except Exception:
                return clip(text)
        lines = text.count("\\n") + 1
        return f"[Full output ({len(text)} chars, {lines} lines) saved to {spill_path} — read slices via bash/read_file if needed]\\n" + clip(text, TOOL_RESULT_CHARS)

    async def save_snapshot(self, label: str = "best_valid") -> str:
        await self._sync_manifest()
        try:
            _, out, _ = await self.session.exec(f"python3 .ple_state/ple_snap.py save {shlex.quote(label)}", 20)
            self._snapshot_hint = f"{label}: {(out or '').strip()[:200]}"
            self._refresh_pinned_message()
            return (out or "").strip()
        except Exception as exc:
            return f"snapshot save failed: {exc}"

    async def finalize_deliverables(self) -> str:
        await self._sync_manifest()
        check_py = (
            "import json, os, shutil, zipfile\\n"
            "manifest = '.ple_state/manifest.json'\\n"
            "items = []\\n"
            "if os.path.isfile(manifest):\\n"
            "  try: items = json.load(open(manifest, encoding='utf-8')).get('deliverables', [])\\n"
            "  except Exception: items = []\\n"
            f"items = list(dict.fromkeys([d for d in items if isinstance(d, str)] + {json.dumps(self.written_paths)}))\\n"
            "def ok(p):\\n"
            "  if not os.path.isfile(p) or os.path.islink(p) or os.path.getsize(p) <= 0: return False\\n"
            "  ext = os.path.splitext(p)[1].lower()\\n"
            "  try:\\n"
            "    if ext == '.json': json.load(open(p, encoding='utf-8'))\\n"
            "    elif ext in ('.xlsx','.xlsm','.docx','.zip'):\\n"
            "      with zipfile.ZipFile(p) as zf:\\n"
            "        ns = set(zf.namelist())\\n"
            "        if ext == '.docx' and 'word/document.xml' not in ns: return False\\n"
            "        if ext in ('.xlsx','.xlsm') and not any(n.startswith('xl/worksheets/sheet') for n in ns): return False\\n"
            "    elif ext == '.pdf':\\n"
            "      if not open(p,'rb').read(16).startswith(b'%PDF-'): return False\\n"
            "    return True\\n"
            "  except Exception: return False\\n"
            "restored, missing = [], []\\n"
            "for rel in items:\\n"
            "  c = rel.lstrip('/')\\n"
            "  if c.startswith('app/'): c = c[4:]\\n"
            "  if c.startswith('.ple_'): continue\\n"
            "  if ok(c): continue\\n"
            "  hit = False\\n"
            "  for lbl in ('best_feasible', 'best_valid'):\\n"
            "    s = os.path.join('.ple_snapshots', lbl, c)\\n"
            "    if ok(s):\\n"
            "      os.makedirs(os.path.dirname(c) or '.', exist_ok=True)\\n"
            "      if os.path.islink(c): os.unlink(c)\\n"
            "      shutil.copyfile(s, c)\\n"
            "      restored.append(f'{c}<-{lbl}')\\n"
            "      hit = True; break\\n"
            "  if not hit: missing.append(c)\\n"
            "print(json.dumps({'restored': restored, 'missing': missing}))\\n"
        )
        try:
            _, out, _ = await self.session.exec(f"python3 -c {shlex.quote(check_py)}", 10)
            lines = (out or "").strip().splitlines()
            info = json.loads(lines[-1]) if lines else {}
            parts = []
            if info.get("restored"):
                parts.append("restored from snapshot: " + ", ".join(info["restored"]))
            if info.get("missing"):
                parts.append("missing/invalid: " + ", ".join(info["missing"]))
            return "; ".join(parts)
        except Exception:
            return ""

    async def discover_mcp(self) -> str:
        if not self.session.mcp_servers:
            return ""
        discovered: list[tuple[str, dict[str, Any]]] = []
        for s in self.session.mcp_servers:
            sname = str(s.get("name") or s.get("id") or "mcp")
            try:
                for t in await self.session.mcp_tools(sname):
                    discovered.append((sname, t))
            except Exception as exc:
                await self.session.log(f"mcp discovery failed for {sname}: {exc}")
        self.catalog = discovered
        direct = [
            tool(f"{sn}__{t['name']}", t.get("description") or t["name"], list((t.get("inputSchema") or {}).get("required") or []), **((t.get("inputSchema") or {}).get("properties") or {}))
            for sn, t in discovered
        ]
        if len(TOOLS) + len(direct) <= MAX_TOOLS and len(json.dumps(direct)) <= DIRECT_MCP_CHARS:
            self.tools = list(TOOLS) + direct
            for (sn, t), fn in zip(discovered, direct):
                self.mcp[fn["function"]["name"]] = (sn, t["name"])
            return MCP_DIRECT
        self.tools = list(TOOLS) + list(MCP_TOOLS)
        summary = "\\n".join(f"- {sn}.{t.get('name')}: {(t.get('description') or '')[:100]}" for sn, t in discovered)
        return MCP_CATALOG.format(catalog=summary or "(none)")

    def _request_kwargs(self, messages: list[dict[str, Any]], tool_choice: str) -> dict[str, Any]:
        kwargs: dict[str, Any] = {
            "model": MODEL,
            "messages": messages,
            "tools": self.tools,
            "tool_choice": tool_choice,
            self.output_param: self.max_output,
        }
        effort = self._active_effort(tool_choice)
        if effort:
            kwargs["reasoning_effort"] = effort
        return kwargs

    async def _create(self, messages: list[dict[str, Any]], tool_choice: str = "auto") -> Any:
        waits = iter(RETRY_WAITS)
        while True:
            try:
                kwargs = self._request_kwargs(messages, tool_choice)
                return await client.chat.completions.create(**kwargs)
            except openai.APIStatusError as exc:
                body = str(exc)
                if exc.status_code == 400:
                    if self.output_param == "max_completion_tokens" and "max_completion_tokens" in body:
                        self.output_param = "max_tokens"
                        continue
                    if self.use_effort and UNSUPPORTED.search(body):
                        if self.dynamic_effort and self.effort_tier == "explore":
                            self.dynamic_effort = False
                            self.effort_tier = "solve"
                        else:
                            self.use_effort = False
                        continue
                    if CONTEXT_FULL.search(body) and await self.compact(force=True):
                        messages = self.messages
                        continue
                if not (exc.status_code in (408, 409, 429) or exc.status_code >= 500):
                    raise
                failure: Exception = exc
            except openai.APIError as exc:
                failure = exc
            wait = next(waits, None)
            if wait is None:
                raise failure
            left = self.deadline - asyncio.get_running_loop().time()
            if left - wait < self.finish_margin:
                raise failure
            await self.session.log(f"model call failed ({str(failure)[:200]}); retrying in {wait}s")
            await asyncio.sleep(wait)

    async def compact(self, force: bool = False) -> bool:
        assistant_idxs = [n for n, m in enumerate(self.messages) if m.get("role") == "assistant"]
        cutoff = assistant_idxs[-IMAGE_PRUNE_TURNS] if len(assistant_idxs) > IMAGE_PRUNE_TURNS else 2
        pruned_imgs = 0
        for idx in range(2, min(cutoff, len(self.messages))):
            m = self.messages[idx]
            if m.get("role") == "user" and isinstance(m.get("content"), list):
                new_parts, changed = [], False
                for part in m["content"]:
                    if isinstance(part, dict) and part.get("type") == "image_url":
                        new_parts.append({"type": "text", "text": "[prior rendered image pruned to save context]"})
                        changed = True
                        pruned_imgs += 1
                    else:
                        new_parts.append(part)
                if changed:
                    m["content"] = new_parts
        last_asst = max((n for n, m in enumerate(self.messages) if m.get("role") == "assistant"), default=0)
        unread_ids = {id(m) for m in self.messages[last_asst:] if m.get("role") == "tool"}
        results = [(i, m) for i, m in enumerate(self.messages) if m.get("role") == "tool"]
        read_results = [(i, m) for i, m in results if id(m) not in unread_ids]
        target = read_results if force else read_results[:-KEEP_RECENT_RESULTS]
        cuts = 0
        for _, m in target:
            c = m.get("content", "")
            if isinstance(c, str) and len(c) > 600:
                m["content"] = c[:400] + "\\n[... removed to save context; run the tool again if needed ...]"
                cuts += 1
        if force and not cuts and not pruned_imgs:
            for _, m in results:
                c = m.get("content", "")
                if isinstance(c, str) and len(c) > 600:
                    m["content"] = clip(c, 600)
                    cuts += 1
        if cuts or pruned_imgs:
            await self.session.log(f"context: cut {cuts} old tool results, pruned {pruned_imgs} images")
            self._refresh_pinned_message()
            return True
        return False

    async def _pin_state(self, args: dict[str, Any]) -> str:
        for key in ("objective", "task_type", "units_and_codes", "parameters", "deliverables", "decisions", "precedence", "facts_register", "checklist"):
            val = args.get(key)
            if isinstance(val, str) and val.strip():
                self.pinned_state[key] = val.strip()
        deliv = str(args.get("deliverables") or "")
        if deliv.strip():
            for item in re.split(r"[\\n,;]+", deliv):
                c = self._normalize_rel_path(item)
                if c and c not in self.manifest_deliverables:
                    self.manifest_deliverables.append(c)
        try:
            for key, rel in (("precedence", ".ple_state/precedence.md"), ("facts_register", ".ple_state/facts_register.json"), ("checklist", ".ple_state/checklist.json")):
                v = str(args.get(key) or "").strip()
                if v:
                    await self.session.write_file(self.path(rel), v + "\\n")
            await self._sync_manifest()
        except Exception:
            pass
        self._refresh_pinned_message()
        return "pinned engineering state updated (" + ", ".join(self.pinned_state.keys()) + ")"

    async def _attach_image_if_valid(self, label: str, image_path: str) -> None:
        try:
            data = await self.session.read_file(self.path(image_path))
            if data and len(data) <= MAX_IMAGE_BYTES:
                self.pending_images.append((label, "data:image/png;base64," + base64.b64encode(data).decode("ascii")))
        except Exception:
            pass

    async def _inspect_artifact(self, args: dict[str, Any]) -> str:
        path = str(args["path"])
        ext = posixpath.splitext(path.lower())[1]
        max_rows = max(1, min(int(args.get("max_rows", 25) or 25), 100))
        max_pages = max(1, min(int(args.get("max_pages", 10) or 10), 40))
        resolved = self.path(path)
        if bool(args.get("render_visual")):
            try:
                _, rout, _ = await self.session.exec(f"python3 .ple_state/render_view.py {shlex.quote(resolved)} 1", 30)
                m = re.search(r"\\[IMAGE_ARTIFACT:([^\\]]+)\\]", rout or "")
                if m:
                    await self._attach_image_if_valid(path, m.group(1).strip())
            except Exception:
                pass
        if ext == ".pdf" or ext in {".png", ".jpg", ".jpeg", ".tif", ".tiff", ".bmp"}:
            qpath = shlex.quote(resolved)
            cmd = (
                f"pdftotext -layout -f 1 -l {max_pages} {qpath} - 2>/dev/null || pdfinfo {qpath} 2>/dev/null || file {qpath}"
                if ext == ".pdf"
                else f"tesseract {qpath} stdout 2>/dev/null || identify {qpath} 2>/dev/null || file {qpath}"
            )
            _, out, _ = await self.session.exec(cmd, 60)
            return out or "(no output)"
        data = await self.session.read_file(resolved)
        if ext in {".xlsx", ".xlsm"}:
            with zipfile.ZipFile(io.BytesIO(data)) as zf:
                shared = []
                if "xl/sharedStrings.xml" in zf.namelist():
                    root = ET.fromstring(zf.read("xl/sharedStrings.xml"))
                    shared = ["".join(t.text or "" for t in si.iter() if t.tag.endswith("}t")) for si in root if si.tag.endswith("}si")]
                sheets = [n for n in sorted(zf.namelist()) if n.startswith("xl/worksheets/sheet") and n.endswith(".xml")]
                out = [f"XLSX {path} ({len(sheets)} sheets):"]
                for spath in sheets[:10]:
                    out.append(f"=== {spath} ===")
                    sroot = ET.fromstring(zf.read(spath))
                    rc = 0
                    for row in sroot.iter():
                        if not row.tag.endswith("}row"):
                            continue
                        rc += 1
                        if rc > max_rows:
                            continue
                        cells = []
                        for c in row:
                            if not c.tag.endswith("}c"):
                                continue
                            val = "".join(ch.text or "" for ch in c if ch.tag.endswith("}v"))
                            if c.attrib.get("t") == "s" and val.isdigit() and int(val) < len(shared):
                                val = shared[int(val)]
                            if val:
                                cells.append(f"{c.attrib.get('r', '')}:{val}")
                        if cells:
                            out.append(" | ".join(cells))
                return "\\n".join(out)
        if ext == ".docx":
            with zipfile.ZipFile(io.BytesIO(data)) as zf:
                if "word/document.xml" not in zf.namelist():
                    return f"DOCX {path}: missing word/document.xml"
                root = ET.fromstring(zf.read("word/document.xml"))
                paras = ["".join(t.text or "" for t in p_.iter() if t.tag.endswith("}t")).strip() for p_ in root.iter() if p_.tag.endswith("}p")]
                paras = [x for x in paras if x]
                return f"DOCX {path} ({len(paras)} paragraphs):\\n" + "\\n".join(paras[: max_rows * 4])
        if ext == ".dxf":
            lines = [ln.strip() for ln in data.decode("utf-8", "replace").splitlines()]
            ins, texts, i = "unknown", [], 0
            while i + 1 < len(lines):
                if lines[i] == "9" and lines[i + 1] == "$INSUNITS" and i + 3 < len(lines):
                    ins = lines[i + 3]
                elif lines[i] in ("1", "304") and lines[i + 1] and len(texts) < 60:
                    texts.append(lines[i + 1])
                i += 2
            return f"DXF {path}: $INSUNITS={ins}\\nSample callouts:\\n" + "\\n".join(f"- {t}" for t in texts)
        if ext == ".ifc":
            cnt: dict[str, int] = {}
            for ln in data.decode("utf-8", "replace").splitlines():
                m = re.match(r"#\\d+\\s*=\\s*(IFC[A-Z0-9_]+)\\(", ln.strip())
                if m:
                    cnt[m.group(1)] = cnt.get(m.group(1), 0) + 1
            return f"IFC {path}: top entities={sorted(cnt.items(), key=lambda kv: kv[1], reverse=True)[:25]}"
        if ext == ".json":
            try:
                return json.dumps(json.loads(data.decode("utf-8", "replace")), indent=2)[:8000]
            except ValueError as exc:
                return f"JSON {path} parse error: {exc}"
        if ext == ".zip":
            with zipfile.ZipFile(io.BytesIO(data)) as zf:
                return "\\n".join(f"- {i.filename} ({i.file_size}B)" for i in zf.infolist()[:120])
        if ext in {".csv", ".tsv"}:
            rows = list(csv.reader(io.StringIO(data.decode("utf-8", "replace")), delimiter="\\t" if ext == ".tsv" else ","))
            return "\\n".join(" | ".join(r[:20]) for r in rows[: max_rows + 1])
        if b"\\0" in data[:8192]:
            return f"{path}: binary file ({len(data)} bytes); inspect via bash."
        return data.decode("utf-8", "replace")

    async def _verify_deliverables_gate(self) -> str:
        tracked = list(dict.fromkeys(self.written_paths + self.manifest_deliverables))
        paths_json = json.dumps(tracked)
        py_check = (
            "import json, os, subprocess, sys, zipfile, xml.etree.ElementTree as ET\\n"
            f"tracked = {paths_json}\\n"
            "rows, symlinks, format_errors = [], [], []\\n"
            "ERR_TOKENS = ('#REF!', '#DIV/0!', '#VALUE!', '#NAME?', '#N/A', '#NUM!')\\n"
            "max_m = 0.0\\n"
            "for r, ds, fs in os.walk('.'):\\n"
            "  ds[:] = [d for d in sorted(ds) if not d.startswith('.') and d != 'ple_tool_outputs']\\n"
            "  for fn in sorted(fs):\\n"
            "    if fn.startswith('.'): continue\\n"
            "    p = os.path.relpath(os.path.join(r, fn), '.')\\n"
            "    link = os.path.islink(p)\\n"
            "    sz = os.path.getsize(p) if os.path.exists(p) else -1\\n"
            "    rows.append(f'{p}: {sz}B' + (' [SYMLINK]' if link else ' [regular]'))\\n"
            "    if link: symlinks.append(p)\\n"
            "    elif sz > 0:\\n"
            "      max_m = max(max_m, os.path.getmtime(p))\\n"
            "      ext = os.path.splitext(p)[1].lower()\\n"
            "      try:\\n"
            "        if ext == '.json': json.load(open(p, encoding='utf-8'))\\n"
            "        elif ext in ('.xlsx', '.xlsm'):\\n"
            "          with zipfile.ZipFile(p) as zf:\\n"
            "            snames = [n for n in zf.namelist() if n.startswith('xl/worksheets/sheet') and n.endswith('.xml')]\\n"
            "            if not snames: format_errors.append(f'{p}:xlsx_no_sheets')\\n"
            "            for sn in snames:\\n"
            "              for el in ET.fromstring(zf.read(sn)).iter():\\n"
            "                if el.tag.endswith('}v') and el.text and el.text.strip() in ERR_TOKENS: format_errors.append(f'{p}:{el.text.strip()}')\\n"
            "        elif ext == '.docx':\\n"
            "          with zipfile.ZipFile(p) as zf:\\n"
            "            if 'word/document.xml' not in zf.namelist(): format_errors.append(f'{p}:bad_docx')\\n"
            "            else: ET.fromstring(zf.read('word/document.xml'))\\n"
            "        elif ext == '.zip':\\n"
            "          with zipfile.ZipFile(p) as zf:\\n"
            "            if zf.testzip() is not None: format_errors.append(f'{p}:bad_zip')\\n"
            "        elif ext == '.pdf' and not open(p,'rb').read(16).startswith(b'%PDF-'): format_errors.append(f'{p}:bad_pdf')\\n"
            "        elif ext == '.ifc' and 'ISO-10303-21' not in open(p,encoding='utf-8',errors='replace').read(4096): format_errors.append(f'{p}:bad_ifc')\\n"
            "        elif ext == '.dxf':\\n"
            "          dtxt = open(p,encoding='utf-8',errors='replace').read(200000)\\n"
            "          if 'SECTION' not in dtxt and 'EOF' not in dtxt: format_errors.append(f'{p}:bad_dxf')\\n"
            "      except Exception as e: format_errors.append(f'{p}:{e}')\\n"
            "missing = [t for t in tracked if not os.path.isfile(t) or os.path.islink(t) or os.path.getsize(t) == 0]\\n"
            "discovered = []\\n"
            "if os.path.isfile('.ple_state/initial_files.json'):\\n"
            "  try: bsnap = json.load(open('.ple_state/initial_files.json', encoding='utf-8'))\\n"
            "  except Exception: bsnap = {}\\n"
            "  for r, ds, fs in os.walk('.'):\\n"
            "    ds[:] = [d for d in sorted(ds) if not d.startswith('.') and d != 'ple_tool_outputs']\\n"
            "    for fn in sorted(fs):\\n"
            "      if fn.startswith('.'): continue\\n"
            "      p = os.path.relpath(os.path.join(r, fn), '.')\\n"
            "      if os.path.islink(p) or not os.path.isfile(p) or os.path.getsize(p) <= 0: continue\\n"
            "      st = os.lstat(p); prev = bsnap.get(p)\\n"
            "      if prev is None or prev[0] != st.st_size or abs(prev[1] - round(st.st_mtime, 3)) > 0.05: discovered.append(p)\\n"
            "vp = 'not_present'\\n"
            "if os.path.isfile('.ple_state/verify.py'):\\n"
            "  vm = os.path.getmtime('.ple_state/verify.py')\\n"
            "  res = subprocess.run([sys.executable, '.ple_state/verify.py'], capture_output=True, text=True, timeout=30)\\n"
            "  vp = 'pass' if res.returncode == 0 else f'fail({res.returncode})'\\n"
            "  if vm < max_m and res.returncode != 0: vp += ':stale'\\n"
            "ok = not missing and not symlinks and not format_errors and vp in ('not_present', 'pass')\\n"
            "print('FILES:\\\\n' + ('\\\\n'.join(rows[:60]) or '(none)'))\\n"
            "print('TRACKED_ISSUES:', json.dumps(missing)); print('DISCOVERED_FILES:', json.dumps(discovered))\\n"
            "print('SYMLINKS:', json.dumps(symlinks))\\n"
            "print('FORMAT_ERRORS:', json.dumps(format_errors)); print('VERIFY_PY:', vp); print('GATE_PASS:', json.dumps(ok))\\n"
        )
        code, out, _ = await self.session.exec(f"python3 -c {shlex.quote(py_check)}", 45)
        passed = False
        for line in (out or "").splitlines():
            if line.startswith("GATE_PASS:"):
                passed = line.split(":", 1)[1].strip() == "true"
            elif line.startswith("DISCOVERED_FILES:"):
                try:
                    for dp in json.loads(line.split(":", 1)[1].strip()):
                        self._track_deliverable_path(dp)
                except ValueError:
                    pass
        self._last_gate_passed = passed
        if passed:
            await self.save_snapshot("best_feasible" if "VERIFY_PY: pass" in (out or "") else "best_valid")
        return clip(f"exit {code}\\n{out}", 6000)

    async def run_tool(self, name: str, args: dict[str, Any]) -> str:
        try:
            raw_out = ""
            if name == "bash":
                code, out, timed_out = await self.session.exec(str(args["command"]), int(args.get("timeout_sec", ${c.execTimeoutSec})))
                raw_out = f"exit {code}{' (timed out)' if timed_out else ''}\\n{out}"
            elif name == "read_file":
                data = await self.session.read_file(self.path(str(args["path"])))
                if b"\\0" in data[:8192]:
                    return f"{args['path']} is binary ({len(data)} bytes); call inspect_artifact(path=...) or bash."
                raw_out = data.decode("utf-8", "replace")
            elif name == "write_file":
                p = str(args["path"])
                size = await self.session.write_file(self.path(p), str(args["content"]), append=bool(args.get("append", False)))
                self._track_deliverable_path(p)
                await self._sync_manifest()
                return f"{p} now holds {size} bytes"
            elif name == "edit_file":
                p = str(args["path"])
                target = self.path(p)
                text = (await self.session.read_file(target)).decode("utf-8", "replace")
                old, new = str(args["old_text"]), str(args["new_text"])
                replace_all = bool(args.get("replace_all", False))
                cnt = text.count(old) if old else 0
                if cnt == 0:
                    return f"error: old_text was not found in {p}"
                if cnt > 1 and not replace_all:
                    return f"error: old_text occurs {cnt} times in {p}; set replace_all or add context"
                await self.session.write_file(target, text.replace(old, new, -1 if replace_all else 1))
                self._track_deliverable_path(p)
                await self._sync_manifest()
                return f"replaced {cnt if replace_all else 1} occurrence(s) in {p}"
            elif name == "inspect_artifact":
                raw_out = await self._inspect_artifact(args)
            elif name == "pin_state":
                return await self._pin_state(args)
            elif name in self.mcp:
                sn, tn = self.mcp[name]
                raw_out = json.dumps(await self.session.mcp_call(sn, tn, args), indent=2)
            elif name == "mcp_find":
                q = str(args.get("query", "")).lower()
                matches = [{"server": sn, "name": t.get("name"), "schema": t.get("inputSchema")} for sn, t in self.catalog if q in json.dumps(t).lower()]
                raw_out = json.dumps(matches[:15], indent=2)
            elif name == "mcp_call":
                raw_mcp_args = args.get("arguments")
                if raw_mcp_args is None:
                    call_args: dict[str, Any] = {}
                elif isinstance(raw_mcp_args, str):
                    call_args = json.loads(raw_mcp_args or "{}")
                else:
                    call_args = raw_mcp_args
                if not isinstance(call_args, dict):
                    return "error: mcp_call arguments must be a JSON object"
                raw_out = json.dumps(await self.session.mcp_call(str(args["server"]), str(args["name"]), call_args), indent=2)
            else:
                return f"unknown tool: {name}"
            for img_match in re.finditer(r"\\[IMAGE_ARTIFACT:([^\\]]+)\\]", raw_out or ""):
                await self._attach_image_if_valid(img_match.group(1).strip(), img_match.group(1).strip())
            return await self.spill_output(raw_out, name)
        except Exception as exc:
            return clip(f"tool error ({type(exc).__name__}): {exc}")

    async def run(self) -> str:
        mcp_note = await self.discover_mcp()
        minutes = max(1, round((self.session.timeout_sec or ${c.agentTimeoutSec}) / 60))
        self.instruction_base = self.session.instruction
        self.manifest_deliverables = []
        self.messages = [
            {"role": "system", "content": SYSTEM.format(workdir=self.session.workdir, mcp=mcp_note, minutes=minutes)},
            {"role": "user", "content": self.instruction_base},
        ]
        await self._init_ple_state()
        while True:
            left = self.deadline - asyncio.get_running_loop().time()
            if left <= self.finish_margin:
                break
            if self.estimate_prompt_tokens() >= COMPACT_AT_TOKENS:
                await self.compact(force=False)
            resp = await self._create(self.messages, "auto")
            usage = getattr(resp, "usage", None)
            if usage:
                in_t = int(getattr(usage, "prompt_tokens", 0) or 0)
                out_t = int(getattr(usage, "completion_tokens", 0) or 0)
                self.prompt_tokens = in_t
                await self.session.usage(MODEL, in_t, out_t)
            choice = resp.choices[0]
            msg = choice.message
            finish_reason = getattr(choice, "finish_reason", None)
            tool_calls = list(getattr(msg, "tool_calls", None) or [])
            assistant_entry: dict[str, Any] = {"role": "assistant", "content": getattr(msg, "content", "") or ""}
            if tool_calls:
                assistant_entry["tool_calls"] = [
                    {"id": tc.id, "type": "function", "function": {"name": tc.function.name, "arguments": tc.function.arguments}}
                    for tc in tool_calls
                ]
            self.messages.append(assistant_entry)
            if not tool_calls:
                must_check = self.verify_round < VERIFY_PASSES or not self._last_gate_passed
                if must_check and self.gate_retries < MAX_GATE_RETRIES and left > self.finish_margin + 30:
                    self.verify_round += 1
                    self.effort_tier = "solve"
                    fs_report = await self._verify_deliverables_gate()
                    if not self._last_gate_passed or self.verify_round <= VERIFY_PASSES:
                        if not self._last_gate_passed:
                            self.gate_retries += 1
                            hdr = f"Pre-Exit Verification Gate FAILED ({self.gate_retries}/{MAX_GATE_RETRIES}):"
                        else:
                            hdr = f"Independent Verification Gate ({self.verify_round}/{VERIFY_PASSES}):"
                        self.messages.append({
                            "role": "user",
                            "content": f"{hdr}\\n{fs_report}\\n\\nVerify regular files (no symlinks), zero Excel formula errors, and .ple_state/verify.py before replying.",
                        })
                        continue
                return visible(assistant_entry["content"])
            executed: list[tuple[str, dict[str, Any]]] = []
            stagnation_hints: list[str] = []
            mutated = False
            for tc in tool_calls:
                try:
                    args = json.loads(tc.function.arguments or "{}")
                    if not isinstance(args, dict):
                        raise ValueError("arguments must be a JSON object")
                except Exception as exc:
                    out = f"error: invalid JSON arguments ({exc})"
                    if finish_reason == "length":
                        out += " Truncated Tool-Call Guard: hit output token limit; write files in smaller parts or via Python scripts in bash."
                else:
                    executed.append((tc.function.name, args))
                    out = await self.run_tool(tc.function.name, args)
                    if tc.function.name in ("write_file", "edit_file") and not out.startswith("error:"):
                        mutated = True
                    elif tc.function.name == "bash" and not self._is_readonly_bash(str(args.get("command", ""))) and out.startswith("exit 0"):
                        mutated = True
                    sig = normalize_error_signature(tc.function.name, args, out)
                    if sig:
                        self.error_counts[sig] = self.error_counts.get(sig, 0) + 1
                        if self.error_counts[sig] >= MAX_REPEAT_FAILURES:
                            stagnation_hints.append(f"Repeat-failure guard triggered for {tc.function.name}. Switch strategy or inspect .ple_state/precedence.md.")
                left_min = max(0, int((self.deadline - asyncio.get_running_loop().time()) // 60))
                self.messages.append({"role": "tool", "tool_call_id": tc.id, "content": f"{out}\\n[{left_min}m left]"})
            if mutated:
                self.turns_since_mutation = 0
                self._last_gate_passed = False
            else:
                self.turns_since_mutation += 1
            if self.turns_since_mutation >= MAX_STAGNATION_TURNS:
                self.turns_since_mutation = 0
                stagnation_hints.append("Stagnation guard: write or update a baseline deliverable at its required path and save a snapshot.")
            if self.pending_images:
                img_parts: list[dict[str, Any]] = [{"type": "text", "text": "Visual inspection render(s): " + ", ".join(lbl for lbl, _ in self.pending_images)}]
                for _, data_url in self.pending_images:
                    img_parts.append({"type": "image_url", "image_url": {"url": data_url}})
                self.messages.append({"role": "user", "content": img_parts})
                self.pending_images.clear()
            if stagnation_hints:
                self.messages.append({"role": "user", "content": "\\n".join(stagnation_hints)})
            self._update_effort_tier(executed)

        if self.manifest_deliverables or self.written_paths:
            gate_report = await self._verify_deliverables_gate()
            if not self._last_gate_passed and (self.deadline - asyncio.get_running_loop().time()) > 25:
                self.messages.append({"role": "user", "content": f"Time limit nearly reached; final tool turn to write or restore deliverables:\\n{gate_report}"})
                try:
                    flush = await self._create(self.messages, "auto")
                    fmsg = flush.choices[0].message
                    ftcs = list(getattr(fmsg, "tool_calls", None) or [])
                    if ftcs:
                        self.messages.append({"role": "assistant", "content": getattr(fmsg, "content", "") or "", "tool_calls": [{"id": tc.id, "type": "function", "function": {"name": tc.function.name, "arguments": tc.function.arguments}} for tc in ftcs]})
                        for tc in ftcs:
                            try:
                                fargs = json.loads(tc.function.arguments or "{}")
                                if not isinstance(fargs, dict):
                                    raise ValueError("arguments must be a JSON object")
                                fout = await self.run_tool(tc.function.name, fargs)
                            except Exception as fexc:
                                fout = f"error: invalid JSON arguments ({fexc})"
                            self.messages.append({"role": "tool", "tool_call_id": tc.id, "content": fout})
                        await self.finalize_deliverables()
                except Exception:
                    pass
        self.messages.append({"role": "user", "content": "Time limit nearly reached. Provide a concise final summary of the deliverables written so far without calling any tool."})
        resp = await self._create(self.messages, "none")
        return visible((resp.choices[0].message.content or "") if resp.choices else "")


async def solve(session: taskbridge.Session) -> str:
    print(f"task: workdir {session.workdir}, model {MODEL}, {len(session.mcp_servers)} MCP server(s)", file=sys.stderr)
    return await Agent(session).run()


if __name__ == "__main__":
    taskbridge.run(solve)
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
  return `"""No-Docker local WebSocket orchestrator for PC VM / Kaggle Pattern B / fast dev testing.

Save OUTSIDE your submission git repo (e.g., ../local_orch/mock_eval.py)
so manifest.json hashes are never polluted. Matches docs/protocol.md v1 frames.
Supports live Streamable HTTP MCP servers via MCP_SERVERS_JSON, e.g.:
  export MCP_SERVERS_JSON='[{"name":"vm-tools","url":"http://127.0.0.1:8000/mcp/"}]'
"""

import asyncio
import base64
import json
import os
import subprocess
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
import websockets

WORKDIR = Path(os.environ.get("PLE_WORKDIR", "./workdir")).resolve()
WORKDIR.mkdir(parents=True, exist_ok=True)
PORT = int(os.environ.get("PORT", "8765"))
PLE_DATA_DIR = Path(os.environ.get("PLE_DATA_DIR", "./data/ple_dataset")).resolve()


def load_mcp_servers() -> list[dict]:
    raw = os.environ.get("MCP_SERVERS_JSON", "").strip()
    if not raw:
        return []
    try:
        parsed = json.loads(raw)
        if isinstance(parsed, list):
            return [
                {"name": str(s["name"]), "url": str(s["url"])}
                for s in parsed
                if isinstance(s, dict) and s.get("name") and s.get("url")
            ]
    except Exception:
        pass
    return []


def mcp_url_allowed(url: str, servers: list[dict]) -> bool:
    parts = urllib.parse.urlsplit(url)
    if parts.scheme not in ("http", "https"):
        return False
    for srv in servers:
        base = str(srv.get("url") or "")
        if base and (url == base or url.startswith(base.rstrip("/") + "/") or ("?" not in base and url.startswith(base + "?"))):
            return True
    return False


def stage_local_task(task_id: str) -> tuple[str, str]:
    import shutil

    safe_id = task_id.strip().replace("/", "_")
    task_dir = (PLE_DATA_DIR / "tasks" / safe_id).resolve()
    instr_path = task_dir / "instruction.md"
    if not instr_path.is_file():
        raise FileNotFoundError(f"Task '{safe_id}' not found in single store {PLE_DATA_DIR / 'tasks'}")
    env_dir = task_dir / "environment"
    if env_dir.is_dir():
        for item in env_dir.rglob("*"):
            if item.is_file():
                rel = item.relative_to(env_dir)
                dest = WORKDIR / rel
                dest.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(item, dest)
    return safe_id, instr_path.read_text(encoding="utf-8").strip()


async def run_mock_task() -> None:
    mcp_servers = load_mcp_servers()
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

    task_id = os.environ.get("PLE_TASK_ID", "").strip()
    if task_id:
        session_name, default_instr = stage_local_task(task_id)
    else:
        session_name = "local-mock-test"
        default_instr = os.environ.get(
            "PLE_INSTRUCTION",
            "Inspect workdir, compute 2+2 in Python, and write result.txt."
            + (" Call available MCP tools if helpful." if mcp_servers else ""),
        )

    async with ws:
        await ws.send(json.dumps({
            "type": "task",
            "protocol": 1,
            "session": session_name,
            "instruction": default_instr,
            "workdir": str(WORKDIR),
            "limits": {
                "agent_timeout_sec": 300,
                "exec_timeout_sec": 60,
                "max_output_bytes": 100000,
                "max_write_bytes": 10000000,
            },
            "mcp_servers": mcp_servers,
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
                target_url = str(msg.get("url") or "")
                if not mcp_servers:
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
                elif not mcp_url_allowed(target_url, mcp_servers):
                    await ws.send(json.dumps({
                        "type": "result",
                        "id": msg["id"],
                        "ok": False,
                        "error": f"URL not in configured mcp_servers: {target_url}",
                    }))
                else:
                    req_body = base64.b64decode(msg.get("body_b64") or "")
                    req_headers = dict(msg.get("headers") or {})
                    method = str(msg.get("method") or "POST").upper()
                    timeout_sec = min(int(msg.get("timeout_sec", 60)), 120)
                    req = urllib.request.Request(target_url, data=req_body if method != "GET" else None, headers=req_headers, method=method)
                    try:
                        with urllib.request.urlopen(req, timeout=timeout_sec) as resp:
                            raw_resp = resp.read(10_000_000)
                            resp_headers = {k.lower(): v for k, v in resp.headers.items()}
                            await ws.send(json.dumps({
                                "type": "result",
                                "id": msg["id"],
                                "ok": True,
                                "status": resp.status,
                                "headers": resp_headers,
                                "body_b64": base64.b64encode(raw_resp).decode("ascii"),
                                "truncated": False,
                            }))
                    except urllib.error.HTTPError as he:
                        err_body = he.read(1_000_000)
                        await ws.send(json.dumps({
                            "type": "result",
                            "id": msg["id"],
                            "ok": True,
                            "status": he.code,
                            "headers": {k.lower(): v for k, v in he.headers.items()},
                            "body_b64": base64.b64encode(err_body).decode("ascii"),
                            "truncated": False,
                        }))
                    except Exception as exc:
                        await ws.send(json.dumps({
                            "type": "result",
                            "id": msg["id"],
                            "ok": False,
                            "error": f"MCP http proxy failed: {exc}",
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

function buildVmSetupSh(c: SubmissionConfig): string {
  const enabledMcps = (c.vmMcpServers || [])
    .filter((s) => s.enabled && s.name.trim() && s.url.trim())
    .map((s) => ({ name: s.name.trim(), url: s.url.trim() }));
  const mcpJson = JSON.stringify(enabledMcps);
  return `#!/usr/bin/env bash
# PC Linux VM (Ubuntu 22.04/24.04 or WSL2) bootstrap for PLE Submission Workbench + MCP
set -euo pipefail

echo "==> Checking base tooling (node, python3, git, uv, docker)..."
command -v node >/dev/null 2>&1 || { echo "Install Node.js 20+ (e.g. curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash - && sudo apt-get install -y nodejs)"; exit 1; }
command -v python3 >/dev/null 2>&1 || { echo "Install Python 3.11+ (sudo apt-get install -y python3 python3-venv)"; exit 1; }
command -v git >/dev/null 2>&1 || { echo "Install git (sudo apt-get install -y git)"; exit 1; }

if ! command -v uv >/dev/null 2>&1; then
  echo "==> Installing uv..."
  curl -LsSf https://astral.sh/uv/install.sh | sh
  export PATH="$HOME/.local/bin:$PATH"
fi

if [ "${c.vmUseDocker ? '1' : '0'}" = "1" ]; then
  if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
    echo "==> Docker daemon detected."
    uv tool install harbor==0.20.0 --with websockets || true
  else
    echo "WARNING: Docker daemon is not running in this VM."
    echo "Install/start Docker Engine (sudo apt-get install -y docker.io && sudo usermod -aG docker $USER) for full eval/run.py + task MCP containers."
  fi
fi

if [ ! -f ".env" ] && [ -f ".env.example" ]; then
  cp .env.example .env
  echo "==> Created .env from .env.example (edit .env to add NVIDIA_API_KEY / HF_TOKEN if needed)."
fi

echo "==> Preparing single local dataset store..."
export PLE_DATA_DIR="\${PLE_DATA_DIR:-./data/ple_dataset}"
mkdir -p "$PLE_DATA_DIR/tasks" "$PLE_DATA_DIR/runs"

echo "==> Installing Workbench Node dependencies..."
npm install

echo "==> Starting local VM Streamable HTTP MCP server on http://127.0.0.1:8000/mcp/ ..."
export MCP_SERVERS_JSON='${mcpJson}'
python3 local_orch/vm_mcp_server.py &
MCP_PID=$!
trap 'kill $MCP_PID 2>/dev/null || true' EXIT

echo "==> Starting PLE Submission Workbench on http://0.0.0.0:3000"
echo "    (Forward TCP port 3000 in VirtualBox/VMware NAT settings to open in host browser)"
npm run dev
`;
}

function buildVmMcpServerPy(): string {
  return `#!/usr/bin/env python3
"""Zero-dependency Streamable HTTP MCP server for PC VM testing.

Exposes JSON-RPC 2.0 over HTTP POST at http://127.0.0.1:8000/mcp/
Compatible with custom-openai-harness/taskbridge.py, local_orch/mock_eval.py,
and the PLE Workbench Live MCP bridge (/api/mcp/probe + sandbox tools).
"""

from __future__ import annotations

import json
import os
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

HOST = os.environ.get("VM_MCP_HOST", "127.0.0.1")
PORT = int(os.environ.get("VM_MCP_PORT", "8000"))
WORKDIR = Path(os.environ.get("PLE_WORKDIR", "./local_orch/workdir")).resolve()
WORKDIR.mkdir(parents=True, exist_ok=True)
PROTOCOL_VERSION = "2025-06-18"

UNIT_FACTORS = {
    ("mm", "m"): 1e-3,
    ("m", "mm"): 1e3,
    ("cm", "m"): 1e-2,
    ("m", "cm"): 1e2,
    ("in", "mm"): 25.4,
    ("mm", "in"): 1.0 / 25.4,
    ("ft", "m"): 0.3048,
    ("m", "ft"): 1.0 / 0.3048,
    ("mpa", "psi"): 145.0377377,
    ("psi", "mpa"): 1.0 / 145.0377377,
    ("kpa", "pa"): 1000.0,
    ("pa", "kpa"): 1e-3,
    ("kn", "n"): 1000.0,
    ("n", "kn"): 1e-3,
    ("kw", "w"): 1000.0,
    ("w", "kw"): 1e-3,
}

TOOLS = [
    {
        "name": "vm_workspace_info",
        "description": "List files and sizes inside the VM MCP workspace directory.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "subdir": {"type": "string", "description": "Optional relative subdirectory"}
            },
        },
    },
    {
        "name": "unit_convert",
        "description": "Convert engineering quantities between common SI/Imperial units (mm/m/in/ft, MPa/psi, kN/N, kW/W).",
        "inputSchema": {
            "type": "object",
            "properties": {
                "value": {"type": "number"},
                "from_unit": {"type": "string"},
                "to_unit": {"type": "string"},
            },
            "required": ["value", "from_unit", "to_unit"],
        },
    },
    {
        "name": "record_mcp_action",
        "description": "Persist a structured engineering MCP action/payload JSON entry into output/mcp_actions.json inside workdir.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "action": {"type": "string"},
                "payload": {"type": "object"},
            },
            "required": ["action", "payload"],
        },
    },
]


def _safe_resolve(rel: str) -> Path:
    cleaned = (rel or ".").lstrip("/")
    resolved = (WORKDIR / cleaned).resolve()
    if resolved != WORKDIR and WORKDIR not in resolved.parents:
        raise ValueError(f"Path escapes VM MCP workdir: {rel}")
    return resolved


def _call_tool(name: str, args: dict[str, Any]) -> dict[str, Any]:
    if name == "vm_workspace_info":
        target = _safe_resolve(str(args.get("subdir") or "."))
        if not target.exists():
            return {"content": [{"type": "text", "text": f"Directory not found: {target}"}], "isError": True}
        entries = []
        for p in sorted(target.iterdir())[:100]:
            kind = "dir" if p.is_dir() else f"{p.stat().st_size}B"
            entries.append(f"{p.name} ({kind})")
        return {"content": [{"type": "text", "text": "\\n".join(entries) or "(empty directory)"}]}

    if name == "unit_convert":
        val = float(args["value"])
        u_from = str(args["from_unit"]).strip().lower()
        u_to = str(args["to_unit"]).strip().lower()
        if u_from == u_to:
            out_val = val
        elif (u_from, u_to) in UNIT_FACTORS:
            out_val = val * UNIT_FACTORS[(u_from, u_to)]
        else:
            return {
                "content": [{"type": "text", "text": f"Unsupported conversion: {u_from} -> {u_to}"}],
                "isError": True,
            }
        return {"content": [{"type": "text", "text": json.dumps({"value": val, "from": u_from, "to": u_to, "result": out_val})}]}

    if name == "record_mcp_action":
        out_file = _safe_resolve("output/mcp_actions.json")
        out_file.parent.mkdir(parents=True, exist_ok=True)
        existing = []
        if out_file.is_file():
            try:
                existing = json.loads(out_file.read_text(encoding="utf-8"))
                if not isinstance(existing, list):
                    existing = []
            except Exception:
                existing = []
        entry = {"action": str(args.get("action") or "action"), "payload": args.get("payload") or {}}
        existing.append(entry)
        out_file.write_text(json.dumps(existing, indent=2), encoding="utf-8")
        return {"content": [{"type": "text", "text": f"Recorded MCP action #{len(existing)} to output/mcp_actions.json"}]}

    return {"content": [{"type": "text", "text": f"Unknown tool: {name}"}], "isError": True}


class McpHandler(BaseHTTPRequestHandler):
    def log_message(self, format: str, *args: Any) -> None:
        return

    def _send_json(self, status: int, payload: Any, session_id: str | None = None) -> None:
        raw = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        if session_id:
            self.send_header("Mcp-Session-Id", session_id)
        self.send_header("MCP-Protocol-Version", PROTOCOL_VERSION)
        self.end_headers()
        self.wfile.write(raw)

    def do_POST(self) -> None:
        if not self.path.startswith("/mcp"):
            self._send_json(404, {"error": "Expected /mcp endpoint"})
            return
        length = int(self.headers.get("Content-Length", "0") or "0")
        body = self.rfile.read(min(length, 10_000_000))
        try:
            req = json.loads(body.decode("utf-8"))
        except Exception as exc:
            self._send_json(400, {"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": str(exc)}})
            return

        method = req.get("method", "")
        rid = req.get("id")
        params = req.get("params") or {}
        sid = self.headers.get("Mcp-Session-Id") or str(uuid.uuid4())

        if method == "notifications/initialized":
            self.send_response(202)
            self.send_header("Mcp-Session-Id", sid)
            self.end_headers()
            return
        if method == "initialize":
            self._send_json(200, {
                "jsonrpc": "2.0",
                "id": rid,
                "result": {
                    "protocolVersion": PROTOCOL_VERSION,
                    "capabilities": {"tools": {"listChanged": False}},
                    "serverInfo": {"name": "ple-vm-mcp", "version": "1.0.0"},
                },
            }, session_id=sid)
            return
        if method == "tools/list":
            self._send_json(200, {"jsonrpc": "2.0", "id": rid, "result": {"tools": TOOLS}}, session_id=sid)
            return
        if method == "tools/call":
            tname = str(params.get("name") or "")
            targs = params.get("arguments") if isinstance(params.get("arguments"), dict) else {}
            res = _call_tool(tname, targs)
            self._send_json(200, {"jsonrpc": "2.0", "id": rid, "result": res}, session_id=sid)
            return

        self._send_json(200, {
            "jsonrpc": "2.0",
            "id": rid,
            "error": {"code": -32601, "message": f"Method not found: {method}"},
        }, session_id=sid)


if __name__ == "__main__":
    print(f"VM Streamable HTTP MCP server listening on http://{HOST}:{PORT}/mcp/ (workdir={WORKDIR})", flush=True)
    ThreadingHTTPServer((HOST, PORT), McpHandler).serve_forever()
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
  ];

  if (config.architecture === 'custom-openai') {
    files.push(
      {
        id: 'serve.py',
        zone: 'submission',
        path: 'serve.py',
        language: 'python',
        purpose: 'OpenAI Chat Completions + Responses API harness with inspect_artifact, pin_state, verification gate, and dynamic reasoning_effort.',
        content: buildCustomOpenAiServePy(config),
      },
      {
        id: 'taskbridge.py',
        zone: 'submission',
        path: 'taskbridge.py',
        language: 'python',
        purpose: 'Official custom-openai Serve Protocol v1 WebSocket server and Streamable HTTP MCP bridge.',
        content: buildCustomOpenAiTaskBridgePy(),
      },
      {
        id: 'LICENSE',
        zone: 'submission',
        path: 'LICENSE',
        language: 'markdown',
        purpose: 'Apache-2.0 open-source license required at submission repo root for Stage 1/2 eligibility.',
        content: 'Apache License\nVersion 2.0, January 2004\nhttp://www.apache.org/licenses/\n\nLicensed under the Apache License, Version 2.0 (the "License").\n',
      },
      {
        id: 'README.md',
        zone: 'submission',
        path: 'README.md',
        language: 'markdown',
        purpose: 'Quickstart documentation matching ple/sample_submissions/custom-openai.',
        content: buildCustomOpenAiReadmeMd(config),
      }
    );
  } else {
    files.push(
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
      }
    );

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
    },
    {
      id: 'local_orch/vm_setup.sh',
      zone: 'external',
      path: 'local_orch/vm_setup.sh',
      language: 'bash',
      purpose: 'PC Linux VM (Ubuntu/WSL2) bootstrap launching local Streamable HTTP MCP + PLE Workbench on :3000.',
      content: buildVmSetupSh(config),
    },
    {
      id: 'local_orch/vm_mcp_server.py',
      zone: 'external',
      path: 'local_orch/vm_mcp_server.py',
      language: 'python',
      purpose: 'Zero-dependency Python 3.11 Streamable HTTP MCP server for VM testing and mock_eval.py.',
      content: buildVmMcpServerPy(),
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
