# PLE Hardened Agent Harness (`custom-openai-harness`) — Architecture & Upgrade Report

This report documents the **4-phase upgraded PLE runtime** implemented across `custom-openai-harness/taskbridge.py`, `custom-openai-harness/serve.py`, `src/engine/generator.ts`, `src/engine/auditor.ts`, and `server.ts`, together with its automated verification suite (`tests/test_custom_openai_harness.py` and `tests/test_protocol_ws.mjs`).

---

## 1. Design Goals & Baseline Failure Modes Targeted

Grounded in `newharnessplan.md` and the Physical Engineering's Last Exam (PLE) evaluation constraints (6h wall-clock limit, offline sandbox, strict single-model proxy compliance), this upgrade targets the four primary causes of `0%` task scores while preserving the lightweight single-threaded async loop:

| Target Failure Mode | Baseline Root Cause | Implemented Countermeasure |
| :--- | :--- | :--- |
| **Missing / corrupt deliverables (`~25.3%` of `0%` runs)** | Last-second tool exhaustion, mid-JSON truncation, symlinks, or late edits corrupting earlier outputs | Zero-loss output spilling, `finish_reason == "length"` guard, `60s` wrap-up reserve with 1 tool-enabled flush turn, `.ple_snapshots/`, and `taskbridge.py` Deterministic Finalizer on exit & cancel |
| **Context loss & distractor confusion** | Superseded revisions, units, and clause numbers lost during compaction across 60+ workspace files | Byte-0 static `SYSTEM` cache prefix + `.ple_state/` workspace store (`manifest.json`, `precedence.md`, `facts_register.json`, `checklist.json`) pinned into `messages[1]` across `compact()` / `remedy()` |
| **Delivered-`0%` & hard-constraint failures ($G = 0$)** | Text-only termination with broken Excel formulas, unread symlinks, or unverified engineering constraints | Deterministic Pre-Exit Verification Gate (`_verify_deliverables_gate` + `.ple_state/verify.py` freshness & OOXML error scan) + feasible-first snapshot promotion (`best_valid` / `best_feasible`) |
| **Visual blind spots & stalled loops** | Garbled PDF/CAD text extraction, bloated image context history, or repeated failing edits | Startup Python/CLI capability probe, `.ple_state/render_view.py` + `render_visual=true` multimodal observations (pruned after 4 turns), and repeat-failure (`>= 3`) / stagnation (`>= 8` turns) guards |

> **Strict Single-Model Compliance:** All pre-exit verification uses **deterministic code, file-format, XML, and solver checks only**—no second model family or external LLM judge is called inside the harness.

---

## 2. End-to-End Upgraded Architecture

```mermaid
flowchart TD
    EV["PLE Evaluator / Workbench UI"] <-->|"WebSocket Protocol v1 (task, exec, read_file, write_file, http, cancel, done)"| TB["taskbridge.py Session"]

    subgraph Bridge["taskbridge.py — Isolation, I/O & Deterministic Finalizer"]
        TB --> RX["session._read — correlates result IDs & cancel"]
        TB --> RACE{"asyncio.wait FIRST_COMPLETED"}
        RACE -->|"work wins or 2s + 6s cancel"| FIN["Deterministic Finalizer (_run_finalizer)<br/>verify_and_restore_local from best_feasible / best_valid"]
        FIN --> DONE["Emit done with final_message"]
        TB --> MCP["MCPClient — Streamable HTTP + SSE"]
    end

    subgraph Loop["serve.py — 4-Phase Engineering Agent Loop"]
        START["Agent.run -> connect_mcp + _init_ple_state()<br/>Capability Probe + Seed .ple_state/ & .ple_snapshots/"] --> BUDGET{"left > finish_margin?"}
        BUDGET -->|"No"| FLUSH{"Missing/invalid deliverables & left > 25s?"}
        FLUSH -->|"Yes"| TOOLFLUSH["1 Tool-Enabled Flush Turn"] --> WRAP["finish() — tool_choice=none, 60s reserve"]
        FLUSH -->|"No"| WRAP

        BUDGET -->|"Yes"| COMP{"Tokens > compact_at()?"}
        COMP -->|"Yes"| COMPACT["compact(): prune images > 4 turns, clip tools > 12,<br/>summarize prefix while keeping messages[0..1]"]
        COMP -->|"No"| CALL
        COMPACT --> CALL

        CALL["complete(): EFFORT routing + marked cache_control<br/>Chat Completions or Responses API"] -->|"408/409/429/>=500/StreamCut"| RETRY["Backoff 5..120s + NIM failover in server.ts"] --> CALL
        CALL -->|"400 / Context Full"| REMEDY["remedy(): compact / cut_unread / wire & param fallback"] --> CALL

        CALL -->|"Reply + tool_calls"| PARSE["parse_arguments() + finish_reason=='length' Guard"]
        PARSE --> EXEC["bash / read_file / write_file / edit_file / inspect_artifact / pin_state / MCP"]
        EXEC --> OUT{"Output Type?"}
        OUT -->|"> 30k chars"| SPILL["spill_output(): write /tmp/ple_tool_outputs/ or .ple_state/tool_outputs/<br/>return path + byte/line header + 2/3 head & 1/3 tail"]
        OUT -->|"[IMAGE_ARTIFACT] / render_visual"| IMG["Attach base64 PNG as user image_url block"]
        OUT -->|"<= 30k chars"| STAG
        SPILL --> STAG
        IMG --> STAG
        STAG{"Repeat failure >= 3 or 8 idle turns?"} -->|"Yes"| HINT["Inject Strategy Switch / Stagnation Hint"] --> BUDGET
        STAG -->|"No"| BUDGET

        CALL -->|"Final text (no calls)"| VGATE{"Pre-Exit Verification Gate<br/>(regular non-symlink, native open + XML formula scan,<br/>.ple_state/verify.py freshness)"}
        VGATE -->|"Fail & retries < 4"| NUDGE["Block exit + inject failing checks & snapshot restore command"] --> BUDGET
        VGATE -->|"Pass"| PROMOTE["Promote .ple_snapshots/best_feasible or best_valid"] --> RETURN["Return final_message"]
    end

    WRAP --> FIN
    RETURN --> FIN
    DONE --> EV
```

---

## 3. Phased Implementation Details

### Phase 1: Zero-Loss I/O & Deliverable Safety
- **Output Spilling (`Agent.spill_output`, `spillSandboxOutput`)**: Tool or MCP outputs exceeding `TOOL_RESULT_CHARS = 30,000` are written in full to `/tmp/ple_tool_outputs/<seq>_<label>.txt` with an automatic confined fallback to `.ple_state/tool_outputs/<seq>_<label>.txt` in `serve.py` (and `.ple_state/tool_outputs/` inside `tempWorkdir` in `server.ts`). The model receives a metadata header (`chars`, `lines`, file path) plus a `2/3` head + `1/3` tail preview.
- **Deliverable Manifest & Snapshots (`.ple_state/ple_snap.py`, `Agent.save_snapshot`)**: `extract_deliverable_paths()` scans instructions for candidate target paths; `write_file`, `edit_file`, and `pin_state` maintain `.ple_state/manifest.json`. Verified states checkpoint cleanly into `.ple_snapshots/best_valid/` or `.ple_snapshots/best_feasible/`.
- **Truncated Tool-Call Guard**: When `reply.finish == "length"` coincides with malformed/partial tool-call JSON arguments, `serve.py` and `server.ts` append explicit guidance instructing the model to emit smaller chunks or write files via Python in `bash`.
- **60-Second Wrap-Up Reserve & Deliverable Flush (`Agent.finish`)**: Increases `FINISH_RESERVE_SEC` from `30` to `60` seconds and runs one tool-enabled recovery turn if any tracked deliverable fails pre-wrap-up verification before issuing the final summary request (`tool_choice="none"`).
- **Deterministic Finalizer (`taskbridge.Session.register_finalizer`, `verify_and_restore_local`, `_run_finalizer`)**: Hooked into `taskbridge._session()` on normal exit, error-after-summary, and WebSocket `cancel` (`1.5s`–`4.0s` budget). Verifies every manifest deliverable is a non-empty regular non-symlink file passing structural open checks (`.json`, `.xlsx`/`.xlsm`/`.docx`/`.zip`, `.pdf`, `.ifc`, `.dxf`), restoring `.ple_snapshots/best_feasible` then `best_valid` when corrupted or missing.

### Phase 2: Pinned Engineering State Across Compaction
- **Stable Byte-0 Cache Prefix**: `messages[0]` remains an immutable system prompt (`SYSTEM` in `serve.py`) across the entire session so prompt prefix caching (`marked()` `cache_control`) stays warm.
- **Expanded `pin_state` Tool & Protected Store (`.ple_state/`)**: Accepts `objective`, `task_type`, `units_and_codes`, `parameters`, `deliverables`, `decisions`, `precedence`, `facts_register`, and `checklist`. Writes persistent files under `.ple_state/` (`manifest.json`, `precedence.md`, `facts_register.json`, `checklist.json`) and rebuilds `messages[1]` deterministically via `_refresh_pinned_message()`.
- **Compaction & Submission Isolation**: `INTERNAL_PREFIXES` (`.ple_state/`, `.ple_snapshots/`, `ple_tool_outputs/`) are excluded from deliverable tracking, and `compact()` / `remedy()` always anchor on `self.messages[:2]`.

### Phase 3: Deterministic Pre-Exit Verification Gate & Feasible-First Rollback
- **Hard Gate Interception (`Agent._verify_deliverables_gate`, `runDeterministicVerifyGate`)**: Runs up to `MAX_GATE_RETRIES = 4` (`3` in `server.ts`) before accepting a non-tool final answer. Checks:
  1. Every tracked deliverable exists on disk, is non-empty, and is a **regular file** (never a `[SYMLINK]`).
  2. Native format validation and XML scan across `.xlsx`/`.xlsm` worksheets for unresolved Excel formula error tokens (`#REF!`, `#DIV/0!`, `#VALUE!`, `#NAME?`, `#N/A`, `#NUM!`).
  3. Execution and timestamp freshness of `.ple_state/verify.py` (flagging `:stale` when deliverables are newer than a failing script).
- **Snapshot Promotion**: Passing the gate promotes `.ple_snapshots/best_feasible` when `.ple_state/verify.py` exited `0`, or `.ple_snapshots/best_valid` otherwise. Failing blocks exit and feeds exact errors back into the loop with rollback instructions.

### Phase 4: Domain Tooling, Multimodal Visual Inspection & Loop Guard
- **Environment Capability Probe (`Agent._init_ple_state`)**: Probes installed Python libraries (`openpyxl`, `pandas`, `numpy`, `scipy`, `ortools`, `cvxpy`, `pyomo`, `ezdxf`, `ifcopenshell`, `trimesh`, `shapely`, `docx`, `pypdf`, `fitz`, `PIL`, `matplotlib`) and CLI binaries (`libreoffice`, `soffice`, `pdftoppm`, `pdftotext`, `tesseract`) at startup and injects the exact inventory into `messages[1]`.
- **Visual Render & Multimodal History Pruning (`.ple_state/render_view.py`, `inspect_artifact(..., render_visual=True)`)**: Renders PNG/PDF/DXF artifacts or intercepts `[IMAGE_ARTIFACT:<path>]` stdout markers, base64-encodes images up to `MAX_IMAGE_BYTES = 2 MiB`, attaches them as `user` `image_url` blocks (translated to `input_image` in `response_input()` for GPT-6 Responses API), and prunes image blocks older than `IMAGE_PRUNE_TURNS = 4` turns during `compact()`.
- **Stagnation & Repeat-Failure Guards**: `normalize_error_signature()` hashes `(tool_name, normalized_args, error_header)`. Repeating an identical error `>= 3` times or running `>= 8` turns without mutating workspace files injects a targeted strategy-switch / snapshot-restore prompt.

---

## 4. Modified Repository Surface & Workbench Parity

| File | Role in Upgrade |
| :--- | :--- |
| `custom-openai-harness/taskbridge.py` | Added `Session.register_finalizer`, `_is_valid_deliverable_file`, `verify_and_restore_local`, and `_run_finalizer` inside `_session()` |
| `custom-openai-harness/serve.py` | Implemented all 4 phases (`spill_output`, `SNAPSHOT_HELPER_PY`, `RENDER_VIEW_HELPER_PY`, extended `pin_state` & `inspect_artifact`, `_verify_deliverables_gate`, stagnation/truncation guards, 4-turn image pruning, `finish()` 60s flush) |
| `custom-openai-harness/README.md` | Documented updated 4-phase harness tools, configuration, and local checks |
| `src/engine/generator.ts` | Mirrored all `serve.py`, `taskbridge.py`, and `README.md` upgrades in generated Stage 1/2 submission bundles |
| `src/engine/auditor.ts` | Updated readiness audit metadata for the 4-phase runtime |
| `server.ts` | Mirrored output spilling, `TOOL_DEFINITIONS` (`inspect_artifact` + `pin_state`), `.ple_state/` / `.ple_snapshots/` confinement, XML/verify.py Pre-Exit Gate, truncation/stagnation guards, image pruning, and `/api/harness/self-test` criteria |
| `tests/test_custom_openai_harness.py` | Updated Protocol v1 + Finalizer parity checks and added end-to-end tests for spilling, `.ple_state/` pinning, snapshot recovery on exit & cancel, `#REF!`/symlink/`verify.py` gate failures, visual attachment & pruning, and truncation/repeat-error guards |

---

## 5. Verification Status

All automated verification suites ran and passed cleanly after the final code changes:
- **Python Harness Test Suite (`python3 tests/test_custom_openai_harness.py`)**: Passed (`submission.yaml` schema, `py_compile`, Protocol v1 + finalizer parity, Cases 1–4 runtime loops).
- **Live Protocol v1 WebSocket Test (`node tests/test_protocol_ws.mjs`)**: Passed end-to-end (`exec`, `read_file`, `write_file` + `append`, HTTP MCP proxy, `usage`, `done`, `cancel`).
- **Generator Bundle Check (`npx tsx` -> `generateRepositoryFiles` -> `python3 -m py_compile`)**: Passed for generated `serve.py` and `taskbridge.py`.
- **Frontend & Server Typecheck / Build (`npm run lint` + `vite build`)**: Passed with zero errors.
