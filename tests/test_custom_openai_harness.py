"""Automated validation & end-to-end test suite for custom-openai-harness.

Tests:
1. Byte/syntax integrity of custom-openai-harness/{serve.py,taskbridge.py,submission.yaml,requirements.txt}
2. submission.yaml rule compliance against ple/kit/spec.py and ple/kit/models.py
3. Live Python execution of custom-openai-harness/taskbridge.py + custom-openai-harness/serve.py:
   - Core tools: bash, read_file, write_file (with append=True), edit_file (with replace_all)
   - Direct MCP server initialization & tool call via live local Streamable HTTP MCP server
   - Large MCP catalog switch to mcp_find / mcp_call
   - clip(), visible() <think> stripping, parse_arguments() sanitization
   - remedy() fallbacks (max_completion_tokens -> max_tokens, drop reasoning_effort, shrink output)
   - compact() truncating older read tool results while keeping unread() results intact
   - Cancel propagation through taskbridge.Session._read() -> Cancelled -> done frame
"""

from __future__ import annotations

import asyncio
import base64
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import importlib.util
import json
import os
from pathlib import Path
import py_compile
import re
import sys
import tempfile
import threading
import types
import zipfile

ROOT = Path(__file__).resolve().parent.parent
HARNESS_DIR = ROOT / "custom-openai-harness"
UPSTREAM_DIR = ROOT / "ple" / "sample_submissions" / "custom-openai"

GOOGLE_CLOUD_MODELS = {
    "gemini-4-argon",
    "gemini-4-carbon",
    "gemini-4-neon",
    "gemini-4-hydrogen",
    "gemini-3.8-flash",
    "gemini-3.1-pro-preview",
    "claude-opus-5-5",
    "gpt-oss-120b",
    "glm-5.2",
    "gemma-4-26b",
    "llama-4-maverick",
}

RESERVED_ENV = {
    "PORT",
    "HOME",
    "USER",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "NODE_USE_ENV_PROXY",
    "MODEL_API",
    "MODEL_NAME",
    "MODEL_BASE_URL",
    "MODEL_API_KEY",
    "OPENAI_BASE_URL",
    "OPENAI_API_KEY",
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_API_KEY",
    "GOOGLE_GEMINI_BASE_URL",
    "GEMINI_API_KEY",
}


def test_files_and_syntax() -> None:
  expected = ["submission.yaml", "requirements.txt", "serve.py", "taskbridge.py", "LICENSE", ".gitignore", "README.md"]
  for name in expected:
    p = HARNESS_DIR / name
    assert p.is_file(), f"Missing harness file: {p}"

  py_compile.compile(str(HARNESS_DIR / "serve.py"), doraise=True)
  py_compile.compile(str(HARNESS_DIR / "taskbridge.py"), doraise=True)

  reqs = (HARNESS_DIR / "requirements.txt").read_text(encoding="utf-8")
  assert "openai==" in reqs, "requirements.txt must pin openai"
  assert "websockets==" in reqs, "requirements.txt must pin websockets"

  license_text = (HARNESS_DIR / "LICENSE").read_text(encoding="utf-8")
  assert "Apache License" in license_text, "LICENSE must be Apache-2.0 or MIT"

  serve_text = (HARNESS_DIR / "serve.py").read_text(encoding="utf-8")
  for feature in (
      "inspect_artifact",
      "pin_state",
      "_verify_deliverables_gate",
      "active_effort",
      "spill_output",
      "finalize_deliverables",
      "normalize_error_signature",
      "SNAPSHOT_HELPER_PY",
      "RENDER_VIEW_HELPER_PY",
  ):
    assert feature in serve_text, f"serve.py missing PLE upgrade: {feature}"

  tb_text = (HARNESS_DIR / "taskbridge.py").read_text(encoding="utf-8")
  upstream_tb_text = (UPSTREAM_DIR / "taskbridge.py").read_text(encoding="utf-8")
  for symbol in (
      "class Session",
      "class Relay",
      "class MCPClient",
      "def mcp_allows",
      "async def _session",
      '"type": "done"',
      '== "cancel"',
  ):
    assert symbol in upstream_tb_text and symbol in tb_text, f"taskbridge.py lost upstream Protocol v1 symbol: {symbol}"
  for fin_symbol in ("register_finalizer", "_is_valid_deliverable_file", "verify_and_restore_local", "_run_finalizer"):
    assert fin_symbol in tb_text, f"taskbridge.py missing deterministic finalizer symbol: {fin_symbol}"


def _parse_simple_yaml(text: str) -> dict[str, object]:
  """Parses submission.yaml subset using stdlib so tests run without PyYAML."""
  lines = []
  for raw in text.splitlines():
    stripped = raw.strip()
    if not stripped or stripped.startswith("#"):
      continue
    lines.append(raw)

  out: dict[str, object] = {}
  i = 0
  while i < len(lines):
    line = lines[i]
    if line.startswith(" "):
      raise AssertionError(f"Unexpected indentation at top-level: {line!r}")
    key, sep, val = line.partition(":")
    assert sep == ":", f"Invalid YAML line: {line!r}"
    key = key.strip()
    val = val.strip()
    if val in (">-", "|", ">"):
      i += 1
      folded = []
      while i < len(lines) and (lines[i].startswith("  ") or lines[i].startswith("\t")):
        folded.append(lines[i].strip())
        i += 1
      out[key] = " ".join(folded)
      continue
    if val == "":
      i += 1
      mapping: dict[str, object] = {}
      while i < len(lines) and lines[i].startswith("  "):
        sub = lines[i].strip()
        sk, ssep, sv = sub.partition(":")
        assert ssep == ":", f"Invalid nested YAML line: {sub!r}"
        sv = sv.strip()
        if (sv.startswith('"') and sv.endswith('"')) or (sv.startswith("'") and sv.endswith("'")):
          mapping[sk.strip()] = sv[1:-1]
        else:
          mapping[sk.strip()] = int(sv) if sv.isdigit() else sv
        i += 1
      out[key] = mapping
      continue
    if (val.startswith('"') and val.endswith('"')) or (val.startswith("'") and val.endswith("'")):
      val = val[1:-1]
    out[key] = val
    i += 1
  return out


def test_submission_yaml_spec() -> None:
  yaml_path = HARNESS_DIR / "submission.yaml"
  raw = yaml_path.read_bytes()
  assert len(raw) <= 16 * 1024, "submission.yaml exceeds 16 KiB limit"
  data = _parse_simple_yaml(raw.decode("utf-8"))

  allowed = {"name", "model_api", "model_base_url", "install", "serve", "env"}
  unknown = set(data) - allowed
  assert not unknown, f"Disallowed submission.yaml keys: {unknown}"

  name = data.get("name")
  assert isinstance(name, str) and re.fullmatch(r"[a-z0-9][a-z0-9-]{1,38}", name), f"Bad name: {name!r}"

  model_api = data.get("model_api")
  assert isinstance(model_api, str) and "/" in model_api, f"Bad model_api: {model_api!r}"
  provider, model_name = model_api.split("/", 1)
  assert provider == "google-cloud" and model_name in GOOGLE_CLOUD_MODELS, (
      f"submission.yaml should reference an official google-cloud/* model, got {model_api!r}"
  )
  assert "model_base_url" not in data, "google-cloud/* must not define model_base_url"

  serve_cmd = data.get("serve")
  assert isinstance(serve_cmd, str) and "{src}/serve.py" in serve_cmd, f"Bad serve command: {serve_cmd!r}"
  install_cmd = data.get("install", "")
  assert isinstance(install_cmd, str) and "{port}" not in install_cmd, "install must not use {port}"

  env_map = data.get("env") or {}
  assert isinstance(env_map, dict)
  for k, v in env_map.items():
    assert k not in RESERVED_ENV, f"env overrides reserved key {k}"
    assert isinstance(v, str), f"env.{k} must be quoted string, got {type(v).__name__}"
    assert "${" not in v, f"env.{k} must not contain ${{...}}"


def _install_test_shims():
  """Installs lightweight stdlib stubs for websockets and openai so serve.py & taskbridge.py run directly."""
  ws_mod = types.ModuleType("websockets")
  ws_async = types.ModuleType("websockets.asyncio")
  ws_server = types.ModuleType("websockets.asyncio.server")
  ws_exc = types.ModuleType("websockets.exceptions")

  class ConnectionClosed(Exception):
    pass

  async def _unused_serve(*args, **kwargs):
    raise NotImplementedError

  ws_exc.ConnectionClosed = ConnectionClosed
  ws_server.serve = _unused_serve
  ws_async.server = ws_server
  ws_mod.asyncio = ws_async
  ws_mod.exceptions = ws_exc

  openai_mod = types.ModuleType("openai")

  class OpenAIError(Exception):
    pass

  class APIError(OpenAIError):
    def __init__(self, message: str = "api error", **kwargs):
      super().__init__(message)
      self.message = message
      for k, v in kwargs.items():
        setattr(self, k, v)

  class APIStatusError(APIError):
    def __init__(self, message: str, status_code: int = 400):
      super().__init__(message, status_code=status_code)
      self.status_code = status_code

  class AsyncOpenAI:
    def __init__(self, *args, **kwargs):
      self.chat = types.SimpleNamespace(completions=types.SimpleNamespace(create=None))
      self.responses = types.SimpleNamespace(create=None)

  openai_mod.OpenAIError = OpenAIError
  openai_mod.APIError = APIError
  openai_mod.APIStatusError = APIStatusError
  openai_mod.AsyncOpenAI = AsyncOpenAI

  sys.modules["websockets"] = ws_mod
  sys.modules["websockets.asyncio"] = ws_async
  sys.modules["websockets.asyncio.server"] = ws_server
  sys.modules["websockets.exceptions"] = ws_exc
  sys.modules["openai"] = openai_mod
  return openai_mod


def _load_harness_modules():
  _install_test_shims()
  sys.path.insert(0, str(HARNESS_DIR))
  spec_tb = importlib.util.spec_from_file_location("taskbridge", HARNESS_DIR / "taskbridge.py")
  tb = importlib.util.module_from_spec(spec_tb)
  sys.modules["taskbridge"] = tb
  assert spec_tb and spec_tb.loader
  spec_tb.loader.exec_module(tb)

  os.environ["MODEL_NAME"] = "gpt-oss-120b"
  os.environ["MODEL_BASE_URL"] = "http://127.0.0.1:1/v1"
  os.environ["MODEL_API_KEY"] = "test-key"

  spec_serve = importlib.util.spec_from_file_location("custom_openai_serve", HARNESS_DIR / "serve.py")
  serve_mod = importlib.util.module_from_spec(spec_serve)
  assert spec_serve and spec_serve.loader
  spec_serve.loader.exec_module(serve_mod)
  return tb, serve_mod


class _MCPState:
  def __init__(self, extra_large: bool = False):
    self.extra_large = extra_large
    self.calls: list[tuple[str, dict]] = []


def _start_mock_mcp_server(state: _MCPState) -> tuple[ThreadingHTTPServer, str]:
  class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
      return

    def do_POST(self):
      length = int(self.headers.get("Content-Length") or 0)
      body = json.loads(self.rfile.read(length).decode("utf-8"))
      method = body.get("method")
      req_id = body.get("id")
      if method == "initialize":
        resp = {
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {
                "protocolVersion": "2025-03-26",
                "serverInfo": {"name": "mock-mcp"},
            },
        }
        payload = json.dumps(resp).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Mcp-Session-Id", "sess-123")
        self.send_header("MCP-Protocol-Version", "2025-03-26")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)
      elif method == "notifications/initialized":
        self.send_response(202)
        self.send_header("Content-Length", "0")
        self.end_headers()
      elif method == "tools/list":
        tools = [
            {
                "name": "beam_check",
                "description": "Checks bending stress ratio against yield limit.",
                "inputSchema": {
                    "type": "object",
                    "properties": {"moment_knm": {"type": "number"}},
                    "required": ["moment_knm"],
                },
            }
        ]
        if state.extra_large:
          for idx in range(60):
            tools.append({
                "name": f"bulk_lookup_{idx}",
                "description": "Large synthetic table lookup tool " + ("x" * 700),
                "inputSchema": {
                    "type": "object",
                    "properties": {"code": {"type": "string"}},
                },
            })
        resp = {"jsonrpc": "2.0", "id": req_id, "result": {"tools": tools}}
        payload = json.dumps(resp).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)
      elif method == "tools/call":
        params = body.get("params") or {}
        tname = params.get("name", "")
        targs = params.get("arguments") or {}
        state.calls.append((tname, targs))
        resp = {
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {
                "content": [{"type": "text", "text": f"beam_check ok: ratio=0.42 for {targs}"}]
            },
        }
        payload = json.dumps(resp).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)
      else:
        self.send_response(404)
        self.end_headers()

  srv = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
  t = threading.Thread(target=srv.serve_forever, daemon=True)
  t.start()
  host, port = srv.server_address
  return srv, f"http://{host}:{port}/mcp"


class _MockWebSocket:
  """In-memory evaluator-side WebSocket paired with taskbridge.Session."""

  def __init__(self, workdir: Path, incoming_frames: list[str]):
    self.workdir = workdir
    self._incoming: asyncio.Queue[str | None] = asyncio.Queue()
    for f in incoming_frames:
      self._incoming.put_nowait(f)
    self.sent_frames: list[dict] = []
    self._closed = False

  def push_cancel(self) -> None:
    self._incoming.put_nowait(json.dumps({"type": "cancel"}))

  def close_stream(self) -> None:
    if not self._closed:
      self._closed = True
      self._incoming.put_nowait(None)

  async def send(self, raw: str) -> None:
    msg = json.loads(raw)
    self.sent_frames.append(msg)
    mtype = msg.get("type")
    rid = msg.get("id")
    if mtype == "exec":
      async def _run_exec() -> None:
        proc = await asyncio.create_subprocess_exec(
            "bash",
            "-c",
            msg["command"],
            cwd=self.workdir,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        try:
          stdout, stderr = await asyncio.wait_for(proc.communicate(), timeout=int(msg.get("timeout_sec") or 30))
          await self._incoming.put(json.dumps({
              "type": "result",
              "id": rid,
              "ok": True,
              "exit_code": proc.returncode or 0,
              "output": (stdout + stderr).decode("utf-8", "replace"),
              "truncated": False,
              "timed_out": False,
          }))
        except Exception:
          proc.kill()

      asyncio.create_task(_run_exec())
    elif mtype == "read_file":
      p = Path(msg["path"])
      if p.is_file():
        data = p.read_bytes()
        await self._incoming.put(json.dumps({
            "type": "result",
            "id": rid,
            "ok": True,
            "content_b64": base64.b64encode(data).decode("ascii"),
            "size": len(data),
            "truncated": False,
        }))
      else:
        await self._incoming.put(json.dumps({"type": "result", "id": rid, "ok": False, "error": "not found"}))
    elif mtype == "write_file":
      p = Path(msg["path"])
      p.parent.mkdir(parents=True, exist_ok=True)
      data = base64.b64decode(msg["content_b64"])
      with open(p, "ab" if msg.get("append") else "wb") as f:
        f.write(data)
      await self._incoming.put(json.dumps({"type": "result", "id": rid, "ok": True, "size": p.stat().st_size}))
    elif mtype == "http":
      import urllib.request
      req = urllib.request.Request(
          msg["url"],
          data=base64.b64decode(msg.get("body_b64") or "") if msg.get("method", "POST") != "GET" else None,
          method=msg.get("method", "POST"),
          headers=msg.get("headers") or {},
      )
      with urllib.request.urlopen(req, timeout=10) as resp:
        raw_body = resp.read()
        resp_headers = {k: v for k, v in resp.headers.items()}
        await self._incoming.put(json.dumps({
            "type": "result",
            "id": rid,
            "ok": True,
            "status": resp.status,
            "headers": resp_headers,
            "body_b64": base64.b64encode(raw_body).decode("ascii"),
            "truncated": False,
        }))

  def __aiter__(self):
    return self

  async def recv(self):
    item = await self._incoming.get()
    if item is None:
      raise RuntimeError("mock websocket closed")
    return item

  async def __anext__(self):
    item = await self._incoming.get()
    if item is None:
      raise StopAsyncIteration
    return item


def _make_chunk(content=None, tool_calls=None, finish_reason=None, usage=None):
  delta = types.SimpleNamespace(
      content=content,
      tool_calls=tool_calls,
      reasoning_content=None,
      reasoning=None,
      model_extra={},
  )
  choices = [types.SimpleNamespace(delta=delta, finish_reason=finish_reason)] if (
      content is not None or tool_calls is not None or finish_reason is not None
  ) else []
  return types.SimpleNamespace(choices=choices, usage=usage)


def _tc_delta(index: int, cid: str, name: str, arguments: str):
  return types.SimpleNamespace(
      index=index,
      id=cid,
      function=types.SimpleNamespace(name=name, arguments=arguments, model_extra={}),
      model_extra={},
  )


async def _run_agent_cases(tb, serve_mod) -> None:
  # Helper unit checks on serve.py functions
  clipped = serve_mod.clip("A" * 100, 30)
  assert "70 characters cut" in clipped and clipped.startswith("A" * 20) and clipped.endswith("A" * 10)
  assert serve_mod.visible("<think>hidden plan</think>Final summary") == "Final summary"
  bad_call = {"arguments": "{not valid json"}
  assert "not a valid JSON object" in str(serve_mod.parse_arguments(bad_call))
  assert bad_call["arguments"] == "{}"

  # Case 1: Full Agent.run() with bash, write_file(append), edit_file(replace_all), read_file, direct MCP
  mcp_state = _MCPState(extra_large=False)
  srv, mcp_url = _start_mock_mcp_server(mcp_state)
  try:
    with tempfile.TemporaryDirectory(prefix="ple-custom-openai-") as tmp:
      workdir = Path(tmp)
      task_msg = {
          "type": "task",
          "protocol": 1,
          "session": "test-direct-tools",
          "instruction": "Run python3 math, write output/report.md in chunks, edit tokens, and call MCP beam_check.",
          "workdir": str(workdir),
          "limits": {"agent_timeout_sec": 600, "exec_timeout_sec": 60},
          "mcp_servers": [{"name": "struct", "url": mcp_url}],
      }
      ws = _MockWebSocket(workdir, [])
      session = tb.Session(ws, task_msg)
      reader = asyncio.create_task(session._read())

      turn_idx = 0
      seen_efforts = []
      seen_verify_prompts = []
      sys_prompt_snapshots = []

      async def fake_create(**kwargs):
        nonlocal turn_idx
        if turn_idx == 0 and "max_completion_tokens" in kwargs:
          raise serve_mod.openai.APIStatusError("unsupported parameter: max_completion_tokens", 400)
        seen_efforts.append(kwargs.get("reasoning_effort"))
        msgs = kwargs.get("messages") or []
        if msgs:
          sys_prompt_snapshots.append(msgs[0].get("content"))
        if msgs and msgs[-1].get("role") == "user" and "Independent Verification Gate" in str(msgs[-1].get("content", "")):
          seen_verify_prompts.append(msgs[-1]["content"])
        turn_idx += 1
        cur_turn = turn_idx
        usage = types.SimpleNamespace(
            prompt_tokens=120 * cur_turn,
            completion_tokens=40,
            prompt_tokens_details=types.SimpleNamespace(cached_tokens=16),
        )

        async def gen():
          if cur_turn == 1:
            # Exploration turn: should have used EXPLORE_EFFORT ("medium")
            yield _make_chunk(tool_calls=[
                _tc_delta(0, "c0", "pin_state", json.dumps({
                    "objective": "Produce output/report.md",
                    "task_type": "structural",
                    "units_and_codes": "SI kN*m, AISC 360-22",
                    "deliverables": "output/report.md",
                    "precedence": "Rev B supersedes Rev A",
                    "facts_register": json.dumps({"span_m": 12.5}),
                    "checklist": json.dumps([{"id": "c1", "hard": True}]),
                })),
                _tc_delta(1, "c1", "bash", json.dumps({"command": "python3 -c 'print(6*7)'"})),
                _tc_delta(2, "c2", "write_file", json.dumps({"path": "output/report.md", "content": "Answer: TBD\nTBD line\n"})),
            ])
            yield _make_chunk(finish_reason="tool_calls", usage=usage)
          elif cur_turn == 2:
            # Mutation occurred in turn 1 -> effort promoted to high/max
            yield _make_chunk(tool_calls=[
                _tc_delta(0, "c3", "write_file", json.dumps({"path": "output/report.md", "content": "Status: COMPLETE\n", "append": True})),
                _tc_delta(1, "c4", "edit_file", json.dumps({"path": "output/report.md", "old_text": "TBD", "new_text": "42", "replace_all": True})),
                _tc_delta(2, "c5", "struct__beam_check", json.dumps({"moment_knm": 150})),
            ])
            yield _make_chunk(finish_reason="tool_calls", usage=usage)
          elif cur_turn == 3:
            yield _make_chunk(tool_calls=[
                _tc_delta(0, "c6", "read_file", json.dumps({"path": "output/report.md"})),
            ])
            yield _make_chunk(finish_reason="tool_calls", usage=usage)
          else:
            yield _make_chunk(content="<think>internal verification complete</think>Wrote output/report.md with Answer: 42.")
            yield _make_chunk(finish_reason="stop", usage=usage)

        return gen()

      serve_mod.client.chat.completions.create = fake_create
      try:
        agent = serve_mod.Agent(session)
        final_msg = await agent.run()
        await session.send({"type": "done", "final_message": final_msg})
      finally:
        ws.close_stream()
        await reader

      assert final_msg == "Wrote output/report.md with Answer: 42.", f"Unexpected final_msg: {final_msg!r}"
      report_text = (workdir / "output" / "report.md").read_text(encoding="utf-8")
      assert "Answer: 42" in report_text and "42 line" in report_text and "Status: COMPLETE" in report_text
      assert mcp_state.calls == [("beam_check", {"moment_knm": 150})]
      assert agent.token_limit == "max_tokens", "remedy() should have switched to max_tokens"
      assert seen_efforts[0] == "medium" and seen_efforts[1] == "high" and seen_efforts[-1] == "high", f"Unexpected effort routing: {seen_efforts}"
      assert len(seen_verify_prompts) == 1 and "output/report.md" in seen_verify_prompts[0] and "[regular]" in seen_verify_prompts[0]
      assert "AISC 360-22" in agent.messages[1]["content"]
      assert len(set(sys_prompt_snapshots)) == 1, "Byte-0 SYSTEM prompt must remain invariant after pin_state"
      assert (workdir / ".ple_state" / "precedence.md").is_file() and "Rev B supersedes" in (workdir / ".ple_state" / "precedence.md").read_text(encoding="utf-8")
      assert (workdir / ".ple_state" / "facts_register.json").is_file() and "12.5" in (workdir / ".ple_state" / "facts_register.json").read_text(encoding="utf-8")
      assert (workdir / ".ple_state" / "manifest.json").is_file() and "output/report.md" in (workdir / ".ple_state" / "manifest.json").read_text(encoding="utf-8")
      usage_frames = [f for f in ws.sent_frames if f.get("type") == "usage"]
      done_frames = [f for f in ws.sent_frames if f.get("type") == "done"]
      assert len(usage_frames) >= 5
      assert len(done_frames) == 1 and done_frames[0]["final_message"] == final_msg
  finally:
    srv.shutdown()
    srv.server_close()

  # Case 2: Oversized MCP catalog + inspect_artifact (.xlsx/.dxf/.ifc/.json) + pin_state surviving compact()
  mcp_state_big = _MCPState(extra_large=True)
  srv2, mcp_url2 = _start_mock_mcp_server(mcp_state_big)
  try:
    with tempfile.TemporaryDirectory(prefix="ple-custom-openai-mcp-") as tmp:
      workdir = Path(tmp)
      # Create synthetic .xlsx, .dxf, and .ifc artifacts
      xlsx_path = workdir / "loads.xlsx"
      with zipfile.ZipFile(xlsx_path, "w") as zf:
        zf.writestr("xl/workbook.xml", '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="BeamLoads" sheetId="1" r:id="rId1"/></sheets></workbook>')
        zf.writestr("xl/_rels/workbook.xml.rels", '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>')
        zf.writestr("xl/sharedStrings.xml", '<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><t>Span_m</t></si><si><t>Load_kN</t></si></sst>')
        zf.writestr("xl/worksheets/sheet1.xml", '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row><row r="2"><c r="A2"><v>12.5</v></c><c r="B2"><v>240</v></c></row></sheetData></worksheet>')
      (workdir / "plan.dxf").write_text("0\nSECTION\n2\nHEADER\n9\n$INSUNITS\n70\n4\n0\nENDSEC\n0\nSECTION\n2\nENTITIES\n0\nTEXT\n1\nW18x50 A992\n0\nENDSEC\n0\nEOF\n", encoding="utf-8")
      (workdir / "model.ifc").write_text("ISO-10303-21;\nHEADER;\nFILE_SCHEMA(('IFC4'));\nENDSEC;\nDATA;\n#1=IFCBEAM('abc',$,'B1');\nENDSEC;\n", encoding="utf-8")

      ws = _MockWebSocket(workdir, [])
      session = tb.Session(ws, {
          "type": "task",
          "protocol": 1,
          "session": "test-mcp-catalog",
          "instruction": "Inspect engineering files, pin units, and call beam_check.",
          "workdir": str(workdir),
          "limits": {"agent_timeout_sec": 600},
          "mcp_servers": [{"name": "struct", "url": mcp_url2}],
      })
      reader = asyncio.create_task(session._read())

      agent = serve_mod.Agent(session)
      agent.instruction_base = session.instruction
      mcp_section = await agent.connect_mcp()
      assert "mcp_find" in mcp_section
      tool_names = {t["function"]["name"] for t in agent.tools}
      assert {"mcp_find", "mcp_call", "inspect_artifact", "pin_state"} <= tool_names
      found = agent.find_mcp("beam_check")
      assert "struct__beam_check" in found
      call_out = await agent.run_tool("mcp_call", {"tool": "struct__beam_check", "arguments": {"moment_knm": 88}})
      assert "ratio=0.42" in call_out

      xlsx_summary = await agent.run_tool("inspect_artifact", {"path": "loads.xlsx"})
      assert "BeamLoads" in xlsx_summary and "Span_m" in xlsx_summary and "12.5" in xlsx_summary
      dxf_summary = await agent.run_tool("inspect_artifact", {"path": "plan.dxf"})
      assert "$INSUNITS=4" in dxf_summary and "W18x50 A992" in dxf_summary
      ifc_summary = await agent.run_tool("inspect_artifact", {"path": "model.ifc"})
      assert "IFC4" in ifc_summary and "IFCBEAM" in ifc_summary

      # Test compact(force=True) preserves pinned state in messages[1] and unread() tool results
      agent.messages = [
          {"role": "system", "content": "sys"},
          {"role": "user", "content": session.instruction},
          {"role": "assistant", "content": None, "tool_calls": [{"id": "old", "type": "function", "function": {"name": "read_file", "arguments": "{}"}}]},
          {"role": "tool", "tool_call_id": "old", "content": "OLD_DATA_" + ("Z" * 2000)},
          {"role": "assistant", "content": None, "tool_calls": [{"id": "new", "type": "function", "function": {"name": "read_file", "arguments": "{}"}}]},
          {"role": "tool", "tool_call_id": "new", "content": "UNREAD_DATA_" + ("Q" * 2000)},
      ]
      await agent.run_tool("pin_state", {"units_and_codes": "kN, m, Eurocode 3", "parameters": "Fy=355 MPa"})
      agent.prompt_tokens = 200_000
      agent.context_window = 131_072
      compacted = await agent.compact(force=True)
      assert compacted is True
      assert "removed to save context" in agent.messages[3]["content"]
      assert agent.messages[5]["content"].startswith("UNREAD_DATA_" + ("Q" * 2000)[:100])
      assert "Fy=355 MPa" in agent.messages[1]["content"] and "Eurocode 3" in agent.messages[1]["content"]

      # Verify drop_effort() degrades gracefully from explore -> solve -> disabled
      agent.dynamic_effort = True
      agent.effort_tier = "explore"
      assert agent.drop_effort("Unsupported reasoning_effort: medium") is True
      assert agent.dynamic_effort is False and agent.effort_tier == "solve" and bool(agent.effort)
      assert agent.drop_effort("Unsupported reasoning_effort: high") is True
      assert agent.effort == {}

      # Verify _verify_deliverables_gate flags symlinks, XML formula errors (#REF!), and verify.py failures, then snapshots
      (workdir / "real.txt").write_text("ok", encoding="utf-8")
      os.symlink("real.txt", workdir / "bad_link.txt")
      agent.written_paths = ["bad_link.txt"]
      gate_out = await agent._verify_deliverables_gate()
      assert "[SYMLINK]" in gate_out and "bad_link.txt" in gate_out and not agent._last_gate_passed

      # Clean symlink and test Excel formula error (#REF!) detection
      os.unlink(workdir / "bad_link.txt")
      bad_xlsx = workdir / "output" / "calc.xlsx"
      bad_xlsx.parent.mkdir(parents=True, exist_ok=True)
      with zipfile.ZipFile(bad_xlsx, "w") as zf:
        zf.writestr("xl/workbook.xml", '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheets><sheet name="Calc" sheetId="1"/></sheets></workbook>')
        zf.writestr("xl/worksheets/sheet1.xml", '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="e"><v>#REF!</v></c></row></sheetData></worksheet>')
      agent.written_paths = ["output/calc.xlsx"]
      agent.manifest_deliverables = ["output/calc.xlsx"]
      await agent._sync_manifest()
      gate_xlsx_err = await agent._verify_deliverables_gate()
      assert "#REF!" in gate_xlsx_err and not agent._last_gate_passed

      # Fix calc.xlsx and add passing .ple_state/verify.py -> GATE_PASS=true and promotes best_feasible snapshot
      with zipfile.ZipFile(bad_xlsx, "w") as zf:
        zf.writestr("xl/workbook.xml", '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheets><sheet name="Calc" sheetId="1"/></sheets></workbook>')
        zf.writestr("xl/worksheets/sheet1.xml", '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1"><v>42.0</v></c></row></sheetData></worksheet>')
      (workdir / ".ple_state").mkdir(exist_ok=True)
      (workdir / ".ple_state" / "ple_snap.py").write_text(serve_mod.SNAPSHOT_HELPER_PY, encoding="utf-8")
      (workdir / ".ple_state" / "verify.py").write_text("import os; assert os.path.isfile('output/calc.xlsx')\n", encoding="utf-8")
      gate_ok = await agent._verify_deliverables_gate()
      assert agent._last_gate_passed and "VERIFY_PY: pass" in gate_ok
      snap_copy = workdir / ".ple_snapshots" / "best_feasible" / "output" / "calc.xlsx"
      assert snap_copy.is_file() and snap_copy.stat().st_size > 0

      # Corrupt/delete deliverable and verify Deterministic Finalizer restores from best_feasible snapshot
      bad_xlsx.unlink()
      restore_note = tb.verify_and_restore_local(str(workdir))
      assert "output/calc.xlsx<-best_feasible" in restore_note and bad_xlsx.is_file()

      # Test zero-loss spill_output on >30k char output
      big_out = "LINE_START\n" + ("X" * 35_000) + "\nLINE_END"
      spilled = await agent.spill_output(big_out, "big_calc")
      assert "saved to " in spilled and "350" in spilled
      spilled_path_match = re.search(r"saved to ([^\s—]+)", spilled)
      assert spilled_path_match
      spilled_file = Path(spilled_path_match.group(1))
      if not spilled_file.is_absolute():
        spilled_file = workdir / spilled_file
      assert spilled_file.is_file() and spilled_file.read_text(encoding="utf-8") == big_out

      # Test multimodal image attachment, response_input conversion, and 4-turn image pruning
      png_1x1 = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=")
      (workdir / "preview.png").write_bytes(png_1x1)
      (workdir / ".ple_state" / "render_view.py").write_text(serve_mod.RENDER_VIEW_HELPER_PY, encoding="utf-8")
      await agent.run_tool("inspect_artifact", {"path": "preview.png", "render_visual": True})
      assert len(agent.pending_images) == 1 and agent.pending_images[0][1].startswith("data:image/png;base64,")
      img_msg = {
          "role": "user",
          "content": [
              {"type": "text", "text": "Visual inspection"},
              {"type": "image_url", "image_url": {"url": agent.pending_images[0][1]}},
          ],
      }
      resp_items = serve_mod.response_input([img_msg])
      assert resp_items[0]["content"][1]["type"] == "input_image"
      # Put old image before >4 assistant turns and verify compact() prunes it
      agent.messages = [
          {"role": "system", "content": "sys"},
          {"role": "user", "content": "instr"},
          img_msg,
      ] + [{"role": "assistant", "content": f"turn {k}"} for k in range(serve_mod.IMAGE_PRUNE_TURNS + 2)]
      agent.prompt_tokens = 200_000
      assert await agent.compact(force=True) is True
      assert agent.messages[2]["content"][1]["type"] == "text" and "pruned" in agent.messages[2]["content"][1]["text"]

      ws.close_stream()
      await reader
  finally:
    srv2.shutdown()
    srv2.server_close()

  # Case 3: Cancel signal interrupts in-flight session cleanly & Deterministic Finalizer restores snapshot
  with tempfile.TemporaryDirectory(prefix="ple-custom-openai-cancel-") as tmp:
    workdir = Path(tmp)
    (workdir / ".ple_state").mkdir(exist_ok=True)
    (workdir / ".ple_snapshots" / "best_valid" / "output").mkdir(parents=True, exist_ok=True)
    (workdir / ".ple_state" / "manifest.json").write_text(json.dumps({"deliverables": ["output/final.txt"]}), encoding="utf-8")
    (workdir / ".ple_snapshots" / "best_valid" / "output" / "final.txt").write_text("snapshot-saved", encoding="utf-8")

    ws = _MockWebSocket(workdir, [])
    session = tb.Session(ws, {
        "type": "task",
        "protocol": 1,
        "session": "test-cancel",
        "instruction": "Cancel test",
        "workdir": str(workdir),
        "limits": {"agent_timeout_sec": 600},
        "mcp_servers": [],
    })
    session.final_message = "Partial work preserved."
    reader = asyncio.create_task(session._read())

    async def slow_exec():
      return await session.exec("sleep 5")

    exec_task = asyncio.create_task(slow_exec())
    await asyncio.sleep(0.05)
    ws.push_cancel()
    try:
      await exec_task
      raise AssertionError("Expected Cancelled exception on cancel frame")
    except tb.Cancelled:
      pass
    assert session.cancelled.is_set()
    fin_note = await tb._run_finalizer(session, timeout=1.5)
    assert "output/final.txt<-best_valid" in fin_note
    assert (workdir / "output" / "final.txt").read_text(encoding="utf-8") == "snapshot-saved"
    ws.close_stream()
    await reader

  # Case 4: Truncated Tool-Call Guard & Repeat-Failure Stagnation Guard in Agent.run()
  with tempfile.TemporaryDirectory(prefix="ple-custom-openai-guards-") as tmp:
    workdir = Path(tmp)
    ws = _MockWebSocket(workdir, [])
    session = tb.Session(ws, {
        "type": "task",
        "protocol": 1,
        "session": "test-guards",
        "instruction": "Write output/ok.txt cleanly.",
        "workdir": str(workdir),
        "limits": {"agent_timeout_sec": 600},
        "mcp_servers": [],
    })
    reader = asyncio.create_task(session._read())

    g_turn = 0
    seen_msgs_for_turn5: list[dict] = []

    async def fake_guard_create(**kwargs):
      nonlocal g_turn
      g_turn += 1
      t = g_turn
      usage = types.SimpleNamespace(prompt_tokens=100, completion_tokens=20, prompt_tokens_details=None)
      if t == 5:
        seen_msgs_for_turn5.extend(kwargs.get("messages") or [])

      async def gen():
        if t == 1:
          # Simulated output truncation mid-tool-call JSON
          yield _make_chunk(tool_calls=[_tc_delta(0, "g1", "write_file", '{"path":"output/ok.txt","content":"abc')])
          yield _make_chunk(finish_reason="length", usage=usage)
        elif t in (2, 3, 4):
          # 3 identical failing edit_file calls trigger repeat-failure guard
          yield _make_chunk(tool_calls=[_tc_delta(0, f"g{t}", "edit_file", json.dumps({"path": "missing.txt", "old_text": "x", "new_text": "y"}))])
          yield _make_chunk(finish_reason="tool_calls", usage=usage)
        elif t == 5:
          yield _make_chunk(tool_calls=[_tc_delta(0, "g5", "write_file", json.dumps({"path": "output/ok.txt", "content": "valid"}))])
          yield _make_chunk(finish_reason="tool_calls", usage=usage)
        else:
          yield _make_chunk(content="Done output/ok.txt.")
          yield _make_chunk(finish_reason="stop", usage=usage)

      return gen()

    serve_mod.client.chat.completions.create = fake_guard_create
    try:
      agent = serve_mod.Agent(session)
      ans = await agent.run()
    finally:
      ws.close_stream()
      await reader

    assert "Done output/ok.txt." in ans
    all_text = json.dumps(seen_msgs_for_turn5)
    assert "Truncated Tool-Call Guard" in all_text
    assert "Repeat-failure guard" in all_text
    assert (workdir / "output" / "ok.txt").read_text(encoding="utf-8") == "valid"

  # Case 5: Full _session() flow with bash-created deliverable discovery, verify.py, deletion & Finalizer restore
  with tempfile.TemporaryDirectory(prefix="ple-custom-openai-fin-") as tmp:
    workdir = Path(tmp)
    task_frame = json.dumps({
        "type": "task",
        "protocol": 1,
        "session": "test-bash-fin",
        "instruction": "Build output/design.json via bash script and delete it before exit to test Finalizer.",
        "workdir": str(workdir),
        "limits": {"agent_timeout_sec": 600, "exec_timeout_sec": 60},
        "mcp_servers": [],
    })
    ws = _MockWebSocket(workdir, [task_frame])

    f_turn = 0

    async def fake_fin_create(**kwargs):
      nonlocal f_turn
      f_turn += 1
      t = f_turn
      usage = types.SimpleNamespace(prompt_tokens=90, completion_tokens=30, prompt_tokens_details=None)

      async def gen():
        if t == 1:
          yield _make_chunk(tool_calls=[
              _tc_delta(0, "f1", "bash", json.dumps({"command": "mkdir -p output && python3 -c 'import json; json.dump({\"ok\": True}, open(\"output/design.json\", \"w\"))'"})),
              _tc_delta(1, "f2", "write_file", json.dumps({"path": ".ple_state/verify.py", "content": "import json; assert json.load(open('output/design.json'))['ok'] is True\n"})),
          ])
          yield _make_chunk(finish_reason="tool_calls", usage=usage)
        elif t == 2:
          # Pass independent verification gate (promotes best_feasible snapshot)
          yield _make_chunk(content="Candidate output/design.json ready.")
          yield _make_chunk(finish_reason="stop", usage=usage)
        elif t == 3:
          # Simulate accidental deletion before final return; _session finalizer should restore it
          yield _make_chunk(tool_calls=[
              _tc_delta(0, "f3", "bash", json.dumps({"command": "rm -f output/design.json"})),
          ])
          yield _make_chunk(finish_reason="tool_calls", usage=usage)
        else:
          yield _make_chunk(content="Finished.")
          yield _make_chunk(finish_reason="stop", usage=usage)

      return gen()

    serve_mod.client.chat.completions.create = fake_fin_create
    orig_max_gate = serve_mod.MAX_GATE_RETRIES
    serve_mod.MAX_GATE_RETRIES = 1
    try:
      await tb._session(ws, serve_mod.solve)
    finally:
      serve_mod.MAX_GATE_RETRIES = orig_max_gate
      ws.close_stream()

    assert (workdir / ".ple_snapshots" / "best_feasible" / "output" / "design.json").is_file()
    assert json.loads((workdir / "output" / "design.json").read_text(encoding="utf-8")) == {"ok": True}
    done_frames = [f for f in ws.sent_frames if f.get("type") == "done"]
    assert len(done_frames) == 1 and "restored from snapshot: output/design.json<-best_feasible" in done_frames[0]["final_message"]

    # Also verify non-dict mcp_call arguments error cleanly and binary write_file extensions are rejected
    ag = serve_mod.Agent(tb.Session(_MockWebSocket(workdir, []), json.loads(task_frame)))
    bad_mcp_res = await ag.run_tool("mcp_call", {"tool": "foo", "arguments": "[1, 2]"})
    assert "must be a JSON object" in bad_mcp_res
    bad_docx_res = await ag.run_tool("write_file", {"path": "output/bad.docx", "content": "plain text"})
    assert bad_docx_res.startswith("error:") and ".docx" in bad_docx_res


def main() -> None:
  test_files_and_syntax()
  print("[PASS] custom-openai-harness file layout, LICENSE, py_compile, and taskbridge parity")
  test_submission_yaml_spec()
  print("[PASS] submission.yaml schema compliance against ple/kit/spec.py & models.py")
  tb, serve_mod = _load_harness_modules()
  asyncio.run(_run_agent_cases(tb, serve_mod))
  print("[PASS] custom-openai serve.py & taskbridge.py runtime loop (tools, inspect_artifact, pin_state, verify gate, dynamic effort, MCP, remedy, compact, cancel)")


if __name__ == "__main__":
  main()
