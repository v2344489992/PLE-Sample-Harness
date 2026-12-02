# Custom OpenAI PLE Harness (`custom-openai-harness`)

PLE-hardened submission harness derived from [`ple/sample_submissions/custom-openai`](../ple/sample_submissions/custom-openai).

## Contents

- `submission.yaml`: Competition & local evaluation manifest (`model_api: google-cloud/gpt-oss-120b`, `COMPACT_AT_TOKENS: "90000"`, `DYNAMIC_EFFORT: "1"`, `VERIFY_PASSES: "1"`).
- `LICENSE`: Apache-2.0 license required at the submission repository root.
- `serve.py`: OpenAI Chat Completions + Responses API (`gpt-6`) streaming agent loop with:
  - **6 Sandbox Tools**: `bash` (stateless in `workdir`), `read_file`, `write_file` (`append` support), `edit_file` (`replace_all` support), `inspect_artifact` (`.xlsx`/`.xlsm`, `.docx`, `.dxf`, `.ifc`, `.pdf`, `.csv`, `.json`, `.zip`, raster images), and `pin_state` (locks units, design codes, boundary conditions, and deliverable paths into `messages[1]` outside compaction).
  - **Code-Gated Verification (`VERIFY_PASSES=1`)**: Deterministic regular-file / non-symlink / non-empty checks plus Python numerical, unit, and code-clause verification before accepting the final answer.
  - **Dynamic `reasoning_effort` Routing (`DYNAMIC_EFFORT=1`)**: Uses `EXPLORE_EFFORT` (`medium`) on read-only discovery turns and full `EFFORT` (`high`/`max`) on synthesis, calculations, verification, and `finish()`, with automatic 400 fallback in `drop_effort()`.
  - **Adaptive MCP Discovery & Wire Resilience**: Exposes `<server>__<tool>` directly up to 128 tools / 40 KB schema budget, or switches to `mcp_find` / `mcp_call`; preserves Gemini `extra_content` thought signatures, signed Claude `thinking_blocks`, ephemeral `cache_control`, and `remedy()` self-healing.
- `taskbridge.py`: Serve Protocol v1 WebSocket server (`0.0.0.0:$PORT`, `MAX_FRAME = 16 MiB`), correlated `exec`/`read_file`/`write_file`/`http` requests, chunked `write_file`, Streamable HTTP MCP client, and cancel handling.
- `requirements.txt`: Pinned `openai==3.26.1` and `websockets==15.0.1`.

## Testing Locally

```bash
python3 tests/test_custom_openai_harness.py
```

Or run the live harness self-test inside the **Dev & Eval Lab** (`Run 1 Task First`) tab in the web UI.
