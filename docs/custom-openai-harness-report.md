# Custom OpenAI Harness (`custom-openai-harness`) — PLE Architecture & Stage 1 Technical Report

This report documents the PLE-hardened `custom-openai-harness/` submission (evolved from `ple/sample_submissions/custom-openai/` and mirrored in `src/engine/generator.ts`), covering its two-layer Protocol v1 transport, domain-aware engineering upgrades, Stage 1 rubric alignment, and pre-submission checklist.

---

## 1. Two-Layer Decoupled Architecture

`custom-openai-harness/` separates **environment I/O & cancellation isolation** (`taskbridge.py`) from **domain-aware engineering reasoning & wire resilience** (`serve.py`), packaged with `submission.yaml` and an `Apache-2.0` `LICENSE`.

| Component | Responsibility | Key Mechanisms |
| :--- | :--- | :--- |
| **`custom-openai-harness/taskbridge.py`** | **Transport, Protocol v1 & Sandbox RPC** | Async WebSocket server (`0.0.0.0:$PORT`), `MAX_FRAME = 16 MiB`, multiplexed `_waiting[rid]` futures, chunked `write_file` (`4 MiB`), `MCPClient` (Streamable HTTP + SSE), `Relay` HTTP proxy, graceful `2s + 6s` preemption |
| **`custom-openai-harness/serve.py`** | **Engineering Agent Loop & Wire Adapter** | 6 sandbox tools (`bash`, `read_file`, `write_file`, `edit_file`, `inspect_artifact`, `pin_state`), Verification Gate (`VERIFY_PASSES`), dynamic `reasoning_effort` (`DYNAMIC_EFFORT`), dual Chat/Responses wire client, `remedy()`, `compact()` |
| **`custom-openai-harness/submission.yaml`** | **Container & Runtime Contract** | `name: custom-openai`, `model_api: google-cloud/<id>` (default `gpt-oss-120b`), Python 3.12 `uv` venv, `COMPACT_AT_TOKENS: "90000"`, `DYNAMIC_EFFORT: "1"`, `VERIFY_PASSES: "1"` |
| **`server.ts` + `src/engine/generator.ts`** | **Local Workbench & Exporter** | Mirrors the upgraded harness and exports Stage 1/2 submission bundles; Stage 2 evaluation on Kaggle uses `serve.py` + `submission.yaml` strictly against the single declared `google-cloud/<id>` model |

---

## 2. Domain-Aware Upgrades for PLE

To close the gap between a generic ReAct coding loop and PLE's 85 physical-engineering tasks (Structural, Civil, Electrical, Mechanical/Thermal), `serve.py` implements four targeted upgrades:

1. **Multimodal / CAD / BIM / Spreadsheet Inspection (`inspect_artifact`)**
   - `read_file` rejects binary NUL bytes cleanly and directs the agent to `inspect_artifact(path)`.
   - `inspect_artifact` parses `.xlsx`/`.xlsm` (sheet names, `sharedStrings.xml`, cell values and formulas), `.docx` paragraphs, `.dxf` (`$INSUNITS`, layers, entity counts, `TEXT`/`MTEXT` callouts), `.ifc` (`FILE_SCHEMA`, `IFCUNITASSIGNMENT`, entity counts), `.csv`/`.tsv`, `.json`, and `.zip` in Python stdlib—and delegates `.pdf` and raster drawings (`.png`, `.jpg`, `.tiff`) to `pdfinfo`/`pdftotext`/`pypdf`/`fitz`/`tesseract` in the task container.

2. **Code-Gated & Constraint-First Verification (`VERIFY_PASSES = 1`)**
   - PLE graders award `0` on hard feasibility/constraint failures (`G = 0`) and only read regular files at exact deliverable paths (never symlinks).
   - Before accepting a final non-tool answer, `Agent.run()` triggers an **Independent Verification Gate**: it runs a deterministic `python3` filesystem check verifying every tracked deliverable is a non-empty **regular file** (flagging any missing file or `[SYMLINK]`) and instructs the model at full `EFFORT` to recompute numbers, check unit conversions and governing code clauses (AISC/ASCE/ACI/NEC/ASHRAE), and inspect binary outputs before finalizing.

3. **Lossless Pinned Engineering State (`pin_state`)**
   - Tier-1 compaction prunes tool outputs older than `KEEP_RECENT_RESULTS = 12`, and Tier-2 `compact()` summarizes `messages[:cut]` while always preserving `messages[:2]`.
   - `pin_state(objective, units_and_codes, parameters, deliverables, decisions)` writes structured engineering state directly into `messages[1]` (with zero role-alternation side effects across OpenAI, Gemini, and Claude), ensuring boundary conditions, material grades, units, and deliverable paths survive long-horizon compaction.

4. **Dynamic `reasoning_effort` Routing (`DYNAMIC_EFFORT = 1`)**
   - Omitting `reasoning_effort` defaults PLE's gateway to `max`/`high` on every turn.
   - `Agent.active_effort()` routes read-only exploration turns (`read_file`, `inspect_artifact`, `mcp_find`, `pin_state`, read-only `bash`) to `EXPLORE_EFFORT` (`medium`) and promotes calculation, `write_file`/`edit_file`, `mcp_call`, Verification Gate, and `finish()` turns to full `EFFORT` (`high`/`max`). If an endpoint rejects `EXPLORE_EFFORT` with HTTP 400, `drop_effort()` gracefully locks to `EFFORT` before dropping `reasoning_effort`.

---

## 3. Operational Architecture & Verification Loop

```mermaid
flowchart TD
    EV["PLE Evaluator"] <-->|"WebSocket Protocol v1 (task, rpc, result, cancel, done)"| TB["taskbridge.py Session"]

    subgraph AgentLoop["serve.py - PLE Engineering Loop"]
        START["Load workdir, instruction, connect_mcp"] --> BUDGET{"left > finish_margin?"}
        BUDGET -->|"No"| WRAP["finish - tool_choice=none, EFFORT, 30s reserve"]
        BUDGET -->|"Yes"| COMP{"Tokens > COMPACT_AT_TOKENS?"}
        COMP -->|"Yes"| COMPACT["compact: keep messages[0..1] + pinned_state, prune >12 tools, else summarize"]
        COMP -->|"No"| ROUTE
        COMPACT --> ROUTE

        ROUTE["Route active_effort: EXPLORE_EFFORT vs EFFORT"] --> CALL["complete: Chat / Responses + marked cache_control"]
        CALL -->|"429/5xx/StreamCut"| RETRY["Backoff 5..120s"] --> CALL
        CALL -->|"400 / Context Full"| REMEDY["remedy: compact, cut_unread, Responses/max_tokens/drop_effort"] --> CALL

        CALL -->|"Tool calls"| EXEC["Execute bash/read/write/edit/inspect_artifact/pin_state/MCP"]
        EXEC --> TIER["Update effort_tier & track written_paths"] --> BUDGET

        CALL -->|"Final text"| VGATE{"verify_round < VERIFY_PASSES?"}
        VGATE -->|"Yes"| FS["Deterministic regular-file & symlink check + Verify prompt at EFFORT"] --> BUDGET
        VGATE -->|"No"| WRAP
    end

    WRAP --> EV
```

---

## 4. Stage 1 Writeup Rubric Alignment & Pre-Submission Checklist

To satisfy the 100-point Stage 1 Writeup rubric (max 2,000 words, 3 figures, accessible to ML researchers):

- **Insight & Failure Analysis (25 pts)**: Run `uv run python eval/run.py custom-openai-harness` across the 29 public dev tasks; report concrete failures (drawing callouts, code clauses, unit slips, early stops) and controlled ablations toggling `VERIFY_PASSES=0/1` and `DYNAMIC_EFFORT=0/1`.
- **Engineering Reasoning (25 pts)**: Walk through one dev task trajectory step-by-step comparing the agent's `inspect_artifact -> pin_state -> solver -> Verification Gate` flow against a licensed engineer's workflow.
- **Cross-Model Generalizability (15 pts)**: Evaluate the 29 dev tasks on at least two `google-cloud/<id>` model families (e.g., `gpt-oss-120b`, `gemini-4-hydrogen`/`argon`, `gemini-3.8-flash`, or `claude-opus-5-5`).
- **Efficiency & Scaling (20 pts)**: Plot dev score vs. token/cost budget to locate the Pareto frontier (minimum Stage 2 mean score: `0.138`).
- **Clarity & Visuals (15 pts)**: Keep 3 figures (architecture diagram, score-vs-cost Pareto plot, dev-set failure breakdown) under 2,000 words.

### Pre-Submission Technical Checklist
- [x] `Apache-2.0` `LICENSE` placed at `custom-openai-harness/LICENSE` alongside `submission.yaml`, `serve.py`, `taskbridge.py`.
- [x] `submission.yaml` targets an allowlisted `google-cloud/<id>` model (`uv run python -m kit models`) with no secrets or `.env` keys.
- [ ] Run `uv run python eval/run.py custom-openai-harness` to populate `artifacts/` ($\le 512$ MiB, $\le 10,000$ files, no Git LFS or symlinks).
- [ ] Pass `uv run python -m kit check custom-openai-harness` and `uv run python -m kit artifacts custom-openai-harness`.
- [ ] Link the GitHub repo URL under **Project Links** and paste the 40-char `git rev-parse HEAD` SHA at the top of the Stage 1 Kaggle Writeup.

---

# Old Reprt

# Custom OpenAI Harness (`custom-openai-harness`) — Architecture & Agentic AI Technical Report

This report documents the architecture of `custom-openai-harness/` (derived from `ple/sample_submissions/custom-openai/` and integrated into the workbench via `server.ts` and `src/engine/generator.ts`), detailing how it structures transport isolation, tool execution, wire resilience, context management, and deadline control for long-horizon agentic AI tasks.

---

## 1. Two-Layer Decoupled Architecture

The harness separates **environment I/O and lifecycle isolation** (`taskbridge.py`) from **cognitive reasoning and LLM wire resilience** (`serve.py`), packaged with `submission.yaml` and mirrored in `server.ts` for interactive workbench runs.

| Component | Responsibility | Key Mechanisms |
| :--- | :--- | :--- |
| **`custom-openai-harness/taskbridge.py`** *(1,529 lines)* | **Transport, Protocol v1 & Sandbox RPC** | Async WebSocket server (`0.0.0.0:8765`), multiplexed request/result futures, `MCPClient` (Streamable HTTP + SSE), `Relay` HTTP proxy, `cancel` and timeout race handling |
| **`custom-openai-harness/serve.py`** *(1,801 lines)* | **Cognitive Agent Loop & LLM Adapter** | ReAct tool loop, Chat Completions + Responses API dual wire client, streaming assembler (`Reply`), `remedy()` self-healing, `compact()` / `cut_unread()` memory compression, `finish()` budget wrap-up |
| **`custom-openai-harness/submission.yaml`** | **Container & Runtime Contract** | Configures `name: custom-openai`, `model_api: google-cloud/gpt-oss-120b`, Python 3.12 `uv` environment setup, and `COMPACT_AT_TOKENS: "90000"` (leaving room for a `32,000`-token reply within a 131,072-token window) |
| **`server.ts` + `src/engine/generator.ts`** | **Workbench Runner & Exporter** | Mirrors the 4-tool loop, `30,000`-char clipping, `<think>` stripping, and `max_completion_tokens -> max_tokens` fallback in Node.js, plus `NIM_OVERLOAD_FALLBACK_MODELS` HTTP 503 failover and standalone execution |

---

## 2. How It Is Structured for Agentic AI

### A. Multiplexed Async Transport & Deterministic Cancellation (`taskbridge.py`)

Long-horizon agents must execute blocking shell commands and remote MCP calls without dropping evaluator control signals:

- **Concurrent 3-Task Session (`_session`)**: Upon receiving the initial `task` WebSocket frame (`instruction`, `workdir`, `limits.agent_timeout_sec`, `mcp_servers`), `taskbridge.py` launches three concurrent `asyncio` tasks:
  1. `session._read()` — continuously reads inbound WebSocket frames, resolving per-request `asyncio.Future` entries in `_waiting[rid]` on `"result"` frames and setting `session.cancelled` on `"cancel"` or socket close.
  2. `work` — runs `solve(session)` (`Agent(session).run()`).
  3. `stop` — awaits `session.cancelled.wait()`.
- **Graceful Preemption (`asyncio.wait(..., FIRST_COMPLETED)`)**: When `stop` wins (cancellation) or `work` completes/hits its timeout, the bridge waits 2 seconds gracefully, cancels `work`, waits up to 6 seconds more, and still guarantees a `{"type": "done", "final_message": ...}` frame within the evaluator's 10-second socket grace window—preserving any partial `session.final_message` already emitted.
- **Frame & Payload Safety**:
  - `MAX_FRAME = 16 MiB` (WebSocket frame limit, `ping_interval=None`).
  - `MAX_HTTP_BYTES = 10 MB` and `MAX_WRITE_BYTES = 10 MB` (writes exceeding `WRITE_CHUNK = 4 MiB` automatically split into chunked `write_file` RPCs with `append=True` on subsequent chunks).
  - `MAX_TIMEOUT_SEC = 600` (`_seconds` clamps tool timeouts) and `MAX_FINAL_CHARS = 1,000,000`.
  - `_text` validation rejects NUL bytes and unpaired UTF-16 surrogates.
- **Subprocess `Relay` Mode**: For external CLI agents, `taskbridge.py` can also expose a token-authenticated local HTTP server (`127.0.0.1:0/{16-byte-token}`) with `/exec`, `/read_file`, `/write_file`, and `/mcp/<name>/...`, reaping child process groups via `run_process` (`SIGTERM` -> 5s -> `SIGKILL`).

### B. Minimal 4-Primitive Container Toolset & Output Guardrails (`serve.py`)

Rather than exposing dozens of brittle single-purpose tools, `Agent` provides four orthogonal sandbox primitives (`TOOLS`):

1. **`bash(command, timeout_sec)`**: Stateless shell execution anchored in `workdir`, with timeout dynamically clamped to `min(exec_timeout_sec, left - finish_margin)`.
2. **`read_file(path, offset, limit)`**: Reads file slices while inspecting the first 8 KiB for NUL bytes to warn on binary files instead of flooding context.
3. **`write_file(path, content, append)`**: Writes or appends files cleanly through the chunked bridge layer.
4. **`edit_file(path, old_text, new_text, replace_all)`**: Performs deterministic text replacement with `old_text` uniqueness validation unless `replace_all=True`.

Every tool result is normalized before entering message history:
- **`clip(..., 30_000)`**: Retains 2/3 head + 1/3 tail so both leading command headers and trailing error tracebacks remain intact.
- **Time-Awareness Footer**: Appends `[{int(left // 60)} minutes left]` to tool outputs so the model can pace multi-step execution and prioritize wrap-up.
- **In-Place Argument Sanitization (`parse_arguments`)**: Parses tool arguments (rejecting `NaN`/`Infinity`) and rewrites invalid `call["arguments"]` in place to `"{}"` so strict LLM endpoints do not reject subsequent turns with HTTP 400.

### C. Adaptive MCP Tool Scaling (Direct vs. Lazy Catalog)

`Agent.connect_mcp()` initializes declared MCP servers via `MCPClient` (Streamable HTTP JSON-RPC over `session.http` with `initialize`, `notifications/initialized`, `Mcp-Session-Id`, `MCP-Protocol-Version: 2025-06-18`, pagination via `nextCursor`, and SSE `text/event-stream` response parsing, while `mcp_allows` blocks path traversal sequences `..`, `%2f`, `;`):

- **Direct Registration Mode**: When total MCP schema JSON `<= DIRECT_MCP_CHARS` (`40,000`) and total tools `<= MAX_TOOLS` (`128`), tools are registered directly as OpenAI functions (`<server>__<tool>`, truncated and deduplicated to `<= 64` chars via `unique_name()`).
- **Catalog Mode**: Above those thresholds, `serve.py` avoids overflowing context with tool definitions and exposes just two meta-tools: **`mcp_find`** (keyword relevance scorer over names/descriptions) and **`mcp_call`** (dynamic runtime dispatcher).

### D. Multi-Provider Wire & Reasoning Fidelity (`serve.py`)

To operate reliably across OpenAI, Anthropic-compatible proxies, Gemini, vLLM, and NVIDIA NIM endpoints:

- **Dual Wire API & Seamless Fallback**: Uses Chat Completions (`stream=True`, `stream_options={"include_usage": True}`) by default, or switches to the OpenAI Responses API (`store=False`, `include=["reasoning.encrypted_content"]`) for `RESPONSES_MODELS` (`gpt-6`) or automatically when an HTTP 400 error matches `RESPONSES_ONLY`. `response_input()` and `chat_usage()` translate conversation turns and token usage bidirectionally.
- **Resilient Stream Reconstruction (`Reply`)**: Reassembles streamed `tool_calls` even across provider quirks such as omitted or reused `index` fields, split `id` tokens, or back-to-back call boundaries (`_another_call`).
- **Provider Metadata Preservation**: `CALL_FIELDS`, `FUNCTION_FIELDS`, and `DELTA_FIELDS` preserve `model_extra` attributes (such as Gemini `extra_content` thought signatures). `thinking_blocks()` + `drop_thinking(..., unless=signed)` retain signed or redacted Claude thinking blocks while stripping unsigned ones.
- **Prompt Prefix Caching (`marked()`)**: Injects `{"cache_control": {"type": "ephemeral"}}` onto the system prompt (`[0]`) and newest message (`[-1]`) on outbound payloads without mutating stored `self.messages`.

### E. Fault Tolerance (`complete`), Self-Healing (`remedy`), and Memory Compaction (`compact`)

1. **Transient Retry Backoff (`RETRY_WAITS = (5, 15, 30, 60, 120)`)**: `complete()` retries `408`, `409`, `429`, `>= 500`, `APIError`, and mid-stream `StreamCut` errors, checking `left - wait >= finish_margin` so retries never starve wrap-up. *(In `server.ts`, NVIDIA NIM HTTP `503 Overloaded` also honors `Retry-After` and can auto-failover across `NIM_OVERLOAD_FALLBACK_MODELS`.)*
2. **Deterministic HTTP 400 Self-Healing (`remedy()`)**:
   - **Context Overflow (`CONTEXT_FULL`)**: `learn_context()` parses model window and prompt token counts (`WINDOW_RE`/`PROMPT_RE`) -> clamps `output_limit()` (`room() >= MIN_OUTPUT = 1024`) -> runs `compact(force=True)` -> lowers output ceiling -> runs `cut_unread()` (fair-share clips newly executed unread tool results down to `UNREAD_KEEP = 600` chars).
   - **Parameter / Wire Rejection**: Progressively applies `use_responses()` -> `use_max_tokens()` (`max_completion_tokens` -> `max_tokens`) -> `drop_effort()` -> `shrink_output()` (halves `max_output` or adopts stated exclusive limit).
3. **Two-Tier Context Compression (`compact()`)**:
   - **Tier 1 (Tool Output Pruning)**: Protects unread tool outputs (those following the last `assistant` message) and the newest `KEEP_RECENT_RESULTS = 12` tool results, truncating older tool outputs to 400 chars + placeholder.
   - **Tier 2 (Abstractive Summarization)**: If token count still exceeds `COMPACT_AT_TOKENS` (`90,000` in `submission.yaml`, `150,000` default), splits at a safe boundary `cut >= 10` (never starting the retained suffix on a `tool` role), summarizes `messages[:cut]` via `SUMMARY_PROMPT` (`tool_choice="none"`), and replaces the prefix.
4. **Deadline Budget & Turn Edge-Cases**: Reserves `finish_margin = min(180, left / 4)`. When time runs low, invokes `finish("Time is almost up.")` with `tool_choice="none"` and `time_share(left, 30)` reserve so grading always receives a final answer. Also handles `finish_reason == "length"` continuations, strips `<think>...</think>` via `visible()`, and nudges up to 2 consecutive empty turns before exiting.

---

## 3. Operational Flowcharts (Mermaid)

### End-to-End Architecture & Cognitive Recovery Loop

```mermaid
flowchart TD
    EV["PLE Evaluator / Workbench UI"] <-->|"WebSocket Protocol v1 - task, rpc, result, cancel, done"| TB["taskbridge.py Session"]

    subgraph Bridge["taskbridge.py - Isolation and I/O Layer"]
        TB --> RX["session._read - correlates result IDs and cancel event"]
        TB --> RACE{"asyncio.wait FIRST_COMPLETED"}
        RACE -->|"work wins or graceful 2s + 6s cancel"| DONE["Emit done with final_message"]
        RX -->|"_waiting future resolved"| AGENT
        TB --> MCP["MCPClient - Streamable HTTP + SSE"]
    end

    subgraph AgentLoop["serve.py - Agent Cognitive Loop"]
        AGENT["Agent.run - Load workdir and instruction"] --> CONN["connect_mcp"]
        CONN -->|"<= 40k chars and <= 128 tools"| DIRECT["Register server__tool functions"]
        CONN -->|"> thresholds"| LAZY["Register mcp_find + mcp_call catalog"]
        DIRECT --> BUDGET
        LAZY --> BUDGET

        BUDGET{"left > finish_margin?"}
        BUDGET -->|"No"| WRAP["finish - tool_choice=none, 30s reserve"]
        BUDGET -->|"Yes"| COMP{"Tokens > COMPACT_AT_TOKENS?"}
        COMP -->|"Yes"| COMPACT["compact: clip old tools >12, else LLM SUMMARY_PROMPT"]
        COMP -->|"No"| CALL
        COMPACT --> CALL

        CALL["complete - Chat Completions or Responses API + marked cache_control"]
        CALL -->|"408 / 409 / 429 / >=500 / StreamCut"| RETRY["Backoff 5,15,30,60,120s + NIM 503 failover in server.ts"]
        RETRY --> CALL
        CALL -->|"HTTP 400 / Context Full"| REMEDY["remedy: learn_context, compact, cut_unread, or wire/param fallback"]
        REMEDY --> CALL

        CALL -->|"Reply assembled"| DISPATCH{"Tool calls present?"}
        DISPATCH -->|"No + empty < 2"| NUDGE["Nudge or finish_reason=length continuation"]
        NUDGE --> BUDGET
        DISPATCH -->|"No + final answer"| WRAP
        DISPATCH -->|"Yes"| PARSE["parse_arguments - sanitize JSON in-place"]

        PARSE -->|"bash / read / write / edit"| RPC["session RPC over WebSocket"]
        PARSE -->|"MCP tool / mcp_find / mcp_call"| MCP
        RPC --> CLIP["clip 30k chars 2/3 head + 1/3 tail + mins left"]
        MCP --> CLIP
        CLIP --> BUDGET
    end

    WRAP --> DONE
    DONE --> EV
```

### Runtime Sequence: Concurrent RPC, Tool Execution, and Cancellation

```mermaid
sequenceDiagram
    autonumber
    participant EV as Evaluator / Sandbox
    participant TB as taskbridge.py (Session)
    participant AG as serve.py (Agent)
    participant LLM as LLM Endpoint (NIM / OpenAI)
    participant MCP as External MCP Server

    EV->>TB: WS frame: {"type": "task", instruction, workdir, limits, mcp_servers}
    par Multiplexed Session Tasks
        TB->>TB: session._read() listens for result / cancel
    and
        TB->>AG: solve(session) -> Agent.run()
        AG->>MCP: initialize + tools/list (Streamable HTTP / SSE)
        MCP-->>AG: Tool schemas (Direct <=40k or mcp_find/mcp_call)

        loop While left > finish_margin
            opt Tokens >= COMPACT_AT_TOKENS
                AG->>AG: Prune tool outputs beyond 12 recent results
                opt Still over threshold
                    AG->>LLM: SUMMARY_PROMPT (tool_choice="none")
                    LLM-->>AG: Condensed state prefix
                end
            end

            AG->>LLM: Stream request (marked cache_control + Reply assembly)
            alt HTTP 429 / 503 / >=500
                LLM-->>AG: Transient error / overload
                AG->>AG: Backoff (5..120s) or server.ts NIM fallback model
            else HTTP 400 / Context limit
                LLM-->>AG: BadRequest
                AG->>AG: remedy() -> compact / cut_unread / max_tokens / Responses API
            else Tool calls returned
                LLM-->>AG: Assistant message + tool_calls
                AG->>AG: parse_arguments() sanitizes JSON
                alt Built-in Tool (bash/read_file/write_file/edit_file)
                    AG->>TB: session.exec / read / write (4 MiB chunked)
                    TB->>EV: WS frame: {"type": "rpc", id, method, params}
                    EV-->>TB: WS frame: {"type": "result", id, ok, result}
                    TB-->>AG: Resolve _waiting[id] Future
                else MCP Tool
                    AG->>MCP: tools/call JSON-RPC
                    MCP-->>AG: Tool payload
                end
                AG->>AG: clip(30_000) + append "[X minutes left]"
            else Final text answer
                LLM-->>AG: Final assistant response
            end
        end

        opt Deadline Approaching or Cancel Received
            EV--xTB: WS frame: {"type": "cancel"} (optional)
            TB->>AG: Set session.cancelled (2s graceful + 6s cancel window)
            AG->>LLM: finish("Time is almost up.", tool_choice="none")
            LLM-->>AG: Final summary
        end

        AG-->>TB: Return final_message
        TB->>EV: WS frame: {"type": "done", final_message}
    end
```
This is the competition https://www.kaggle.com/competitions/physical-engineerings-last-exam
