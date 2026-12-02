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
