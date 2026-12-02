# Custom OpenAI PLE Harness (`custom-openai-harness`)

PLE-hardened submission harness derived from [`ple/sample_submissions/custom-openai`](../ple/sample_submissions/custom-openai).

## Contents

- `submission.yaml`: Competition & local evaluation manifest (`model_api: google-cloud/gpt-oss-120b`, `COMPACT_AT_TOKENS: "90000"`, `DYNAMIC_EFFORT: "1"`, `VERIFY_PASSES: "1"`).
- `LICENSE`: Apache-2.0 license required at the submission repository root.
- `serve.py`: OpenAI Chat Completions + Responses API (`gpt-6`) streaming agent loop with:
  - **6 Sandbox Tools**: `bash` (stateless in `workdir`), `read_file`, `write_file` (`append` support), `edit_file` (`replace_all` support), `inspect_artifact` (`.xlsx`/`.xlsm`, `.docx`, `.dxf`, `.ifc`, `.pdf`, `.csv`, `.json`, `.zip`, raster images, plus `render_visual=true`), and `pin_state` (locks `objective`, `task_type`, `units_and_codes`, `parameters`, `deliverables`, `decisions`, `precedence`, `facts_register`, `checklist` into `.ple_state/` and `messages[1]` outside compaction).
  - **Phase 1 Zero-Loss I/O & Deliverable Safety**: Spills `>30k` char outputs to `/tmp/ple_tool_outputs/` (or `.ple_state/tool_outputs/` fallback) with preview + path metadata; maintains `.ple_state/manifest.json` and `.ple_snapshots/{best_valid,best_feasible}/` via `.ple_state/ple_snap.py`; guards against truncated `finish_reason="length"` tool calls; reserves 60s on `finish()` with a final deliverable flush turn.
  - **Phase 2 Pinned State Across Compaction**: Static byte-0 `SYSTEM` prompt in `messages[0]`; `.ple_state/` excluded from deliverables and preserved across `compact()` and `remedy()`.
  - **Phase 3 Pre-Exit Verification Gate**: Deterministic regular-file, non-symlink, native format open-checks, Excel formula-error scan (`#REF!`, `#DIV/0!`, `#VALUE!`, `#NAME?`), `.ple_state/verify.py` freshness & execution, capped at `MAX_GATE_RETRIES=4` with snapshot rollback guidance.
  - **Phase 4 Domain Tooling & Loop Guard**: Startup Python/CLI capability probe, `.ple_state/render_view.py` + multimodal `image_url` user observation pass-through (pruned after 4 turns), and stagnation / repeat-failure guard.
  - **Dynamic `reasoning_effort` Routing (`DYNAMIC_EFFORT=1`) & Adaptive MCP Discovery**: Uses `EXPLORE_EFFORT` (`medium`) on read-only discovery turns and full `EFFORT` (`high`/`max`) on synthesis/verification; exposes `<server>__<tool>` or `mcp_find`/`mcp_call`.
- `taskbridge.py`: Serve Protocol v1 WebSocket server (`0.0.0.0:$PORT`, `MAX_FRAME = 16 MiB`) with `Session.register_finalizer`, deterministic `verify_and_restore_local` snapshot recovery on normal exit & cancel, chunked `write_file`, Streamable HTTP MCP client, and cancel handling.
- `requirements.txt`: Pinned `openai==3.26.1` and `websockets==15.0.1`.

## Testing Locally

```bash
python3 tests/test_custom_openai_harness.py
```

Or run the live harness self-test inside the **Dev & Eval Lab** (`Run 1 Task First`) tab in the web UI.
