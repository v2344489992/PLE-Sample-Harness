import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { auditSubmission } from '../src/engine/auditor';
import { generateRepositoryFiles } from '../src/engine/generator';
import { DEFAULT_CONFIG, WORKBENCH_PRESETS } from '../src/engine/presets';

function main() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ple-gen-test-'));
  try {
    // 1. Validate custom-openai and modular-python generator outputs & auditor findings
    const customPreset = WORKBENCH_PRESETS.find((p) => p.id === 'custom-openai-gpt-oss')!;
    const customConfig = { ...DEFAULT_CONFIG, ...customPreset.patch, architecture: 'custom-openai' as const };
    const customFiles = generateRepositoryFiles(customConfig);
    const customFindings = auditSubmission(customConfig, customFiles);
    const customFails = customFindings.filter((f) => f.severity === 'fail');
    assert.equal(customFails.length, 0, `Unexpected custom-openai audit failures: ${JSON.stringify(customFails)}`);

    const genCustomDir = path.join(tmpDir, 'gen-custom-openai');
    for (const f of customFiles) {
      if (f.zone !== 'submission') continue;
      const dest = path.join(genCustomDir, f.path);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, f.content, 'utf8');
    }

    // 2. Also compile modular-python preset to ensure no syntax regressions
    const modConfig = { ...DEFAULT_CONFIG, architecture: 'modular-python' as const };
    const modFiles = generateRepositoryFiles(modConfig);
    const modFails = auditSubmission(modConfig, modFiles).filter((f) => f.severity === 'fail');
    assert.equal(modFails.length, 0, `Unexpected modular-python audit failures: ${JSON.stringify(modFails)}`);
    const genModDir = path.join(tmpDir, 'gen-modular');
    for (const f of modFiles) {
      if (f.zone !== 'submission' || !f.path.endsWith('.py')) continue;
      const dest = path.join(genModDir, f.path);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, f.content, 'utf8');
    }
    execFileSync(
      'python3',
      ['-m', 'py_compile', ...modFiles.filter((f) => f.zone === 'submission' && f.path.endsWith('.py')).map((f) => path.join(genModDir, f.path))],
      { stdio: 'pipe' }
    );

    // 3. Execute full Python runtime test against generated custom-openai/serve.py & taskbridge.py
    const pyRunner = `
import asyncio, base64, importlib.util, json, os, py_compile, sys, tempfile, types, zipfile
from pathlib import Path

gen_dir = Path(sys.argv[1])
py_compile.compile(str(gen_dir / "taskbridge.py"), doraise=True)
py_compile.compile(str(gen_dir / "serve.py"), doraise=True)

# Install websockets & openai shims
ws_mod = types.ModuleType("websockets")
async def _unused(*a, **k): raise NotImplementedError
ws_mod.serve = _unused
openai_mod = types.ModuleType("openai")
class APIError(Exception): pass
class APIStatusError(APIError):
    def __init__(self, msg="err", status_code=400):
        super().__init__(msg); self.status_code = status_code
class AsyncOpenAI:
    def __init__(self, *a, **k):
        self.chat = types.SimpleNamespace(completions=types.SimpleNamespace(create=None))
openai_mod.APIError = APIError
openai_mod.APIStatusError = APIStatusError
openai_mod.AsyncOpenAI = AsyncOpenAI
sys.modules["websockets"] = ws_mod
sys.modules["openai"] = openai_mod

sys.path.insert(0, str(gen_dir))
spec_tb = importlib.util.spec_from_file_location("taskbridge", gen_dir / "taskbridge.py")
tb = importlib.util.module_from_spec(spec_tb)
sys.modules["taskbridge"] = tb
spec_tb.loader.exec_module(tb)

os.environ["MODEL_NAME"] = "gpt-oss-120b"
os.environ["MODEL_BASE_URL"] = "http://127.0.0.1:1/v1"
os.environ["MODEL_API_KEY"] = "test-key"
spec_serve = importlib.util.spec_from_file_location("gen_serve", gen_dir / "serve.py")
serve = importlib.util.module_from_spec(spec_serve)
spec_serve.loader.exec_module(serve)

# Verify MCP_TOOLS 'mcp_call' with 'name' property loaded cleanly without TypeError
mcp_call_def = next(t for t in serve.MCP_TOOLS if t["function"]["name"] == "mcp_call")
assert "name" in mcp_call_def["function"]["parameters"]["properties"]

class MockWS:
    def __init__(self):
        self.sent = []
    async def send(self, raw):
        self.sent.append(json.loads(raw))

class LocalSession(tb.Session):
    def __init__(self, workdir: Path, task: dict):
        super().__init__(MockWS(), task)
        self._wd = workdir
        self._mcp_calls = []

    async def exec(self, command: str, timeout_sec: int = 120):
        proc = await asyncio.create_subprocess_shell(
            command, cwd=self._wd, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE
        )
        out, err = await asyncio.wait_for(proc.communicate(), timeout=timeout_sec)
        return int(proc.returncode or 0), (out + err).decode("utf-8", "replace"), False

    async def read_file(self, path: str) -> bytes:
        p = Path(path)
        if not p.is_file():
            raise OSError(f"not found: {path}")
        return p.read_bytes()

    async def write_file(self, path: str, content, append: bool = False) -> int:
        p = Path(path)
        p.parent.mkdir(parents=True, exist_ok=True)
        raw = content.encode("utf-8") if isinstance(content, str) else content
        with open(p, "ab" if append else "wb") as fh:
            fh.write(raw)
        return p.stat().st_size

    async def mcp_tools(self, name: str):
        # Return >128 tools to exercise mcp_find + mcp_call catalog branch
        return [{"name": f"fn_{i}", "description": f"Tool {i}", "inputSchema": {"type": "object", "properties": {"x": {"type": "number"}}}} for i in range(135)]

    async def mcp_call(self, name: str, tool: str, arguments=None):
        self._mcp_calls.append((name, tool, arguments))
        return {"ok": True, "val": (arguments or {}).get("x", 0) * 2}

async def run_checks():
    with tempfile.TemporaryDirectory() as wd_str:
        wd = Path(wd_str)
        # Seed multi-format engineering artifacts
        with zipfile.ZipFile(wd / "loads.xlsx", "w") as zf:
            zf.writestr("xl/sharedStrings.xml", '<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><t>Load_kN</t></si></sst>')
            zf.writestr("xl/worksheets/sheet1.xml", '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1"><v>250</v></c></row></sheetData></worksheet>')
        with zipfile.ZipFile(wd / "spec.docx", "w") as zf:
            zf.writestr("word/document.xml", '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Grade 50 Steel</w:t></w:r></w:p></w:body></w:document>')
        (wd / "plan.dxf").write_text("0\\nSECTION\\n2\\nHEADER\\n9\\n$INSUNITS\\n70\\n4\\n0\\nENDSEC\\n0\\nSECTION\\n2\\nENTITIES\\n0\\nTEXT\\n1\\nW24x68\\n0\\nENDSEC\\n0\\nEOF\\n", encoding="utf-8")
        (wd / "model.ifc").write_text("ISO-10303-21;\\nDATA;\\n#1=IFCBEAM('a');\\nENDSEC;\\n", encoding="utf-8")
        (wd / "params.json").write_text('{"span_m": 10.0}', encoding="utf-8")
        png_1x1 = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=")
        (wd / "preview.png").write_bytes(png_1x1)

        task = {
            "type": "task",
            "protocol": 1,
            "session": "gen-test",
            "instruction": "Inspect files, pin state, generate output/out.txt, and return summary.",
            "workdir": str(wd),
            "limits": {"agent_timeout_sec": 900},
            "mcp_servers": [{"name": "eng", "url": "http://127.0.0.1:9999/mcp"}],
        }
        sess = LocalSession(wd, task)
        assert sess.timeout_sec == 900, f"Expected timeout_sec from limits, got {sess.timeout_sec}"

        agent = serve.Agent(sess)
        agent.instruction_base = sess.instruction
        mcp_note = await agent.discover_mcp()
        assert "mcp_find" in mcp_note

        await agent._init_ple_state()
        assert (wd / ".ple_state" / "precedence.md").is_file()
        assert (wd / ".ple_state" / "initial_files.json").is_file()

        # Test inspect_artifact formats + render_visual image attachment
        assert "Load_kN" in await agent.run_tool("inspect_artifact", {"path": "loads.xlsx"})
        assert "Grade 50 Steel" in await agent.run_tool("inspect_artifact", {"path": "spec.docx"})
        assert "W24x68" in await agent.run_tool("inspect_artifact", {"path": "plan.dxf"})
        assert "IFCBEAM" in await agent.run_tool("inspect_artifact", {"path": "model.ifc"})
        assert "10.0" in await agent.run_tool("inspect_artifact", {"path": "params.json"})
        await agent.run_tool("inspect_artifact", {"path": "preview.png", "render_visual": True})
        assert len(agent.pending_images) == 1

        # Test pin_state + mcp_find + mcp_call (dict + string JSON + invalid list)
        pin_res = await agent.run_tool("pin_state", {"objective": "Test", "deliverables": "output/bash_out.json"})
        assert "pinned engineering state" in pin_res
        assert "fn_42" in await agent.run_tool("mcp_find", {"query": "fn_42"})
        mcp_ok = json.loads(await agent.run_tool("mcp_call", {"server": "eng", "name": "fn_42", "arguments": '{"x": 21}'}))
        assert mcp_ok["val"] == 42
        assert "must be a JSON object" in await agent.run_tool("mcp_call", {"server": "eng", "name": "fn_42", "arguments": "[1]"})

        # Test bash-created file discovery, verify gate, snapshot save + finalize restore
        bash_res = await agent.run_tool("bash", {"command": "mkdir -p output && python3 -c 'import json; json.dump({\\\"ans\\\": 42}, open(\\\"output/bash_out.json\\\", \\\"w\\\"))'"})
        assert "exit 0" in bash_res, f"bash failed: {bash_res}"
        await agent.run_tool("write_file", {"path": ".ple_state/verify.py", "content": "import json; assert json.load(open('output/bash_out.json'))['ans'] == 42\\n"})
        gate_out = await agent._verify_deliverables_gate()
        assert agent._last_gate_passed and "VERIFY_PY: pass" in gate_out, f"Gate failed: passed={agent._last_gate_passed} out={gate_out}"
        assert (wd / ".ple_snapshots" / "best_feasible" / "output" / "bash_out.json").is_file(), f"Missing snapshot; files={list(wd.rglob('*'))}"

        # Delete deliverable & test generated finalize_deliverables() restores inside container
        (wd / "output" / "bash_out.json").unlink()
        fin_note = await agent.finalize_deliverables()
        assert "restored from snapshot: output/bash_out.json<-best_feasible" in fin_note, f"Unexpected fin_note: {fin_note}"
        assert (wd / "output" / "bash_out.json").is_file()

        # Test spill_output (>30k chars)
        spilled = await agent.spill_output("Y" * 35_000, "huge")
        assert "saved to " in spilled

        # Test compact(force=True) preserves unread tool output
        agent.messages = [
            {"role": "system", "content": "sys"},
            {"role": "user", "content": "instr"},
            {"role": "assistant", "content": "", "tool_calls": [{"id": "t1", "type": "function", "function": {"name": "read_file", "arguments": "{}"}}]},
            {"role": "tool", "tool_call_id": "t1", "content": "READ_" + ("A" * 2000)},
            {"role": "assistant", "content": "", "tool_calls": [{"id": "t2", "type": "function", "function": {"name": "read_file", "arguments": "{}"}}]},
            {"role": "tool", "tool_call_id": "t2", "content": "UNREAD_" + ("B" * 2000)},
        ]
        assert await agent.compact(force=True) is True
        assert "removed to save context" in agent.messages[3]["content"]
        assert agent.messages[5]["content"].startswith("UNREAD_")

asyncio.run(run_checks())
`;

    execFileSync('python3', ['-c', pyRunner, genCustomDir], { stdio: 'inherit' });
    console.log('[PASS] Generated custom-openai & modular-python bundles compile and pass runtime verification');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main();
