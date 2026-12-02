# New Harness Plan

agent architecture:
```MMD
flowchart TD
    A["Task Instruction + Mounted Environment"] --> BC

    BC["Run Budget Controller<br/>6h cap, token and cost cap,<br/>phase quotas, reserved finalization slice"]
    BC --> I0

    subgraph P0 ["Phase 0 - Offline Ingest and Research (once per run, no internet)"]
        I0["Corpus Inventory<br/>file list, formats, sizes, folder map"]
        I1["Format Extractors<br/>PDF text and tables, XLSX, DXF and IFC parsers,<br/>DWG convert, vision for drawings and schematics"]
        I2["Corpus Index on Disk<br/>per-file summary, entities, pointers"]
        I3["Document Precedence Table<br/>governing vs superseded revisions, distractors"]
        I4["Facts Register<br/>value, unit, clause, source file, page"]
        I5["Prima Facie Report<br/>requirements, hypotheses, risks, open questions<br/>(sandboxed calc scripts allowed to test hypotheses)"]
        I6["Self-Built Acceptance Checklist<br/>hard vs soft, each with an executable check"]
        I0 --> I1 --> I2 --> I3 --> I4 --> I5 --> I6
    end

    I6 --> SK["Deliverable Skeleton Writer<br/>valid files at exact required paths and formats"]
    SK --> SN[("Snapshot Store<br/>skeleton, best-feasible, best-objective")]

    SK --> RL
    RL["Reload Pinned State<br/>(also used after reset and new iteration)"] --> C

    subgraph CTX ["Context Assembly"]
        direction TB
        S1["Stable Cacheable Prefix<br/>system prompt, rules, tool schemas"]
        S2["Pinned, Never Compacted<br/>deliverable spec, precedence table, facts register,<br/>report, checklist, iteration ledger"]
        S3["Compactable Working Memory<br/>current stage history, tool results, deltas"]
    end

    S1 --> C
    S2 --> C
    S3 --> C

    C["Context Builder<br/>target 60 to 80% window"] --> ST{"Design Stage"}
    ST -- "Stage 1: Feasible" --> D
    ST -- "Stage 2: Optimize" --> D
    ST -- "Stage 3: Document and Cite" --> D

    D["Model Call (LLM)"] --> E{"Model Output"}

    E -- "Tool Request" --> F{"Permission Check"}
    F -- "Blocked: network, outside workspace,<br/>write outside deliverable paths" --> G["Return Denial to Model"]
    F -- "Allowed" --> I["Tool Executor<br/>file and doc tools, format extractors,<br/>calc sandbox, optimizer or solver, clash checker"]

    I --> O{"Oversized Output?"}
    O -- "Yes" --> O1["Write to Disk<br/>path pointer + preview + hash"]
    O -- "No" --> O2["Keep Inline"]
    G --> K
    O1 --> K
    O2 --> K["Update State and History"]

    K -. "line flush" .-> P1[("Run Transcript JSONL<br/>per-run scratch")]
    K -. "checkpoints" .-> P2[("Run Workspace Store<br/>index, facts, precedence, ledger, notes")]
    P2 -. "on-demand grep and glob" .-> S3

    K --> W{"Deliverable file<br/>written or changed?"}
    W -- "Yes" --> V1
    W -- "No" --> L

    E -- "Stage Complete or Candidate" --> V1

    subgraph GATE ["Verification Gate"]
        V1{"Tier 1: Deterministic Self-Checks<br/>format validity, hard constraints, clash check,<br/>unit and cross-document consistency,<br/>citation register vs facts register"}
        SNAP{"Better than snapshot?<br/>hard-feasible AND objective improved"}
        V1 -- "Pass" --> SNAP
        SNAP -- "Yes" --> PR["Promote Snapshot"]
        SNAP -- "No" --> KEEP["Keep Previous Snapshot"]
    end

    PR --> SN
    PR --> SD
    KEEP --> SD{"Stage Done?"}
    SD -- "Stage 1 feasible" --> ADV1["Advance to Optimize"]
    SD -- "Stage 2 plateau or quota used" --> ADV2["Advance to Document"]
    SD -- "Stage 3 complete" --> V2
    SD -- "Not done" --> L
    ADV1 --> L
    ADV2 --> L

    V2{"Tier 2: Independent Judge<br/>different model family, fresh context,<br/>input: criteria, evidence, diff<br/>(runs only if Tier 1 passed)"}
    V2 -- "Pass" --> FIN
    V2 -- "Fail" --> X

    V1 -- "Hard-constraint fail" --> X

    subgraph FAIL ["Failure Path"]
        X["Failure Analysis<br/>Errors, Misses, Fixes, failure signature"]
        LG["Append to Iteration Ledger<br/>iteration, signature, root cause, miss,<br/>fix, files touched, snapshot id"]
        X --> LG
    end

    LG --> S2
    LG -.-> P2
    LG --> RP{"Same failure signature<br/>twice in a row?"}
    RP -- "Yes" --> SW["Auto Strategy Switch<br/>re-read governing docs, change decomposition,<br/>relax objective, or revert to snapshot"]
    RP -- "No" --> Y
    SW --> Y{"Budget Left?<br/>time, tokens, cost, after finalization reserve"}
    Y -- "Yes: new iteration,<br/>reset history, keep pinned" --> RL
    Y -- "No" --> FIN

    K --> L{"Context at 80%?"}
    L -- "No" --> N
    L -- "Yes" --> M{"Compaction Tier<br/>compact to about 50 to 60%"}
    M -- "Mild" --> M1["Mask or Clear Old Tool Results"]
    M -- "Moderate" --> M2["Anchored Summary of Working Memory"]
    M -- "Severe" --> M3["Full Reset"]
    M1 --> N
    M2 --> N
    M3 --> RL

    N{"Budget Controller Check<br/>stage quota, run cap, step limit"}
    N -- "Within limits" --> C
    N -- "Stage quota hit" --> SD
    N -- "Run cap hit" --> FIN

    FIN["Finalizer (always runs)<br/>restore best snapshot to required paths,<br/>validate files open, flush citation register,<br/>status = verified or partial"] --> Z["Return Result + Status"]
    FIN -.-> P2

    classDef decision fill:#fff4d6,stroke:#c28a00,color:#222;
    classDef endpoint fill:#e3f5e6,stroke:#2e8b57,color:#222;
    classDef store fill:#e8eefc,stroke:#3b5bdb,color:#222;
    classDef pinned fill:#f3e8ff,stroke:#7950f2,color:#222;
    classDef fail fill:#fde8e8,stroke:#c92a2a,color:#222;
    classDef research fill:#efe6fb,stroke:#7048e8,color:#222;
    classDef ctrl fill:#e6f7f7,stroke:#0b7285,color:#222;

    class E,F,O,L,M,N,V1,V2,SNAP,SD,ST,RP,Y,W decision;
    class A,Z endpoint;
    class P1,P2,SN store;
    class S1,S2,S3 pinned;
    class X,LG,G,SW fail;
    class I0,I1,I2,I3,I4,I5,I6 research;
    class BC,FIN,SK,RL ctrl;
```
---
custom openai harness:
```MMD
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
---
Here is a concrete, phased engineering plan to upgrade your **`taskbridge.py` + `serve.py`** runtime into a PLE-ready physical-engineering agent—preserving your clean control loop and single-model proxy compliance while systematically eliminating PLE’s dominant failure modes.

---

### 0. Targets & Baseline Grounding (from the PLE Paper)

Your plan should directly target the failure breakdown reported in Section 5.3–5.4 (p. 12–14):
* **Baseline to beat:** Best published configuration (`Claude Opus 5.5` in `Claude Code`) reaches **50.6%** overall (**53.1%** Expert-Authored, **48.0%** Co-Authored; **40.5%** Mechanical, **46.6%** Structural), averaging **27.0M tokens** and **63 min/task** within the **6h (21,600s)** cap.
* **Primary failure modes to eliminate:**
  1. **25.3% of 0% runs:** Ended without a gradable deliverable at the declared path.
  2. **70.4% of 0% runs:** Delivered files scored 0% on deterministic gates/checks.
  3. **Hard-constraint bottleneck ($G=0$):** Even the top model satisfies 91% of constraints on average, yet only **41.3% of items** satisfy *every* hard constraint needed to unlock the $0.6 G O'$ objective weight in Eq. (1).
  4. **Distractor / cross-reference loss:** Mean **60.8 files/task** (up to **207 files**, 38.1 MB) with superseded revisions and unrelated sheets, plus multi-file deliverables (**4.9 files** average on Co-Authored tasks).

---

### 1. Target Architecture (Minimal Additions to Your Loop)

Keep `taskbridge.py` and `serve.py`'s single-threaded loop intact; attach five focused components:

```mermaid
flowchart TD
    EV["PLE Evaluator / Sandbox"] <-->|"WebSocket v1"| TB["taskbridge.py"]

    subgraph Bridge["taskbridge.py"]
        TB --> RX["session._read + cancel event"]
        TB --> RACE{"asyncio.wait FIRST_COMPLETED"}
        RACE -->|"work or 2s+6s cancel"| FIN["Deterministic Finalizer<br/>verify paths, open-check, fallback restore"]
        FIN --> DONE["Emit done"]
        TB --> MCP["MCPClient (HTTP + SSE)"]
    end

    subgraph Loop["serve.py"]
        AGENT["Agent.run: Load spec + extract required deliverable paths"] --> INIT["Init .ple_state/ (pinned) + .ple_snapshots/"]
        INIT --> CONN["connect_mcp (40k / 128 tool lazy threshold)"]
        CONN --> BUDGET{"left > finish_margin?"}

        BUDGET -->|"No"| WRAP["Wrap-up turn (tools ALLOWED if deliverables missing, 60s reserve)"]
        WRAP --> FIN

        BUDGET -->|"Yes"| STAG{"Stagnation / Repeat Error?"}
        STAG -->|"Yes"| RECOV["Inject recovery hint (re-read governing doc / revert snapshot)"]
        STAG -->|"No"| COMP
        RECOV --> COMP

        COMP{"Tokens > COMPACT_AT_TOKENS?"}
        COMP -->|"Yes"| COMPACT["compact: clip old >12 + summarize<br/>(NEVER drop .ple_state pinned block)"]
        COMP -->|"No"| CALL
        COMPACT --> CALL

        CALL["complete (with Multimodal + cache_control)"] -->|"Transient err"| RETRY["Backoff + Failover"] --> CALL
        CALL -->|"400 / Context Full"| REMEDY["remedy (preserve .ple_state)"] --> CALL

        CALL -->|"Reply"| DISPATCH{"Tool calls?"}
        DISPATCH -->|"No + empty or length-cut"| NUDGE["Nudge / Continue"] --> BUDGET
        DISPATCH -->|"No + candidate final"| GATE{"Pre-Exit Verification Gate<br/>files exist? parse OK? self-checks pass?"}
        GATE -->|"Fail & budget left"| NUDGE_FAIL["Return failing checks as NUDGE"] --> BUDGET
        GATE -->|"Pass (or hard margin)"| FIN

        DISPATCH -->|"Yes"| PARSE["parse_arguments (+ truncated JSON guard)"]
        PARSE -->|"bash/read/write/edit/snapshot"| RPC["session RPC"]
        PARSE -->|"MCP"| MCP
        RPC --> OUT{"Output Type?"}
        MCP --> OUT
        OUT -->|"Image (PDF/DXF/IFC render)"| MM["Attach image block (bypass text clip)"] --> BUDGET
        OUT -->|"Text <= 30k"| PASS["Keep inline + mins left"] --> BUDGET
        OUT -->|"Text > 30k"| SPILL["Write /tmp/out_id.txt<br/>return path + bytes + 2/3 head + 1/3 tail"] --> BUDGET
    end

    DONE --> EV
```

---

### 2. Phased Implementation Plan

#### Phase 1: Zero-Loss I/O & Deliverable Safety (Week 1)
*Targets the 25.3% "no deliverable" 0% failures and silent data truncation.*

1. **Spill-to-Disk Output Handling (replace blind `CLIP` in `serve.py`)**
   * When any RPC or MCP tool response exceeds `30k` chars, write the full output to `/tmp/ple_tool_outputs/<call_id>.txt`.
   * Return: `[TRUNCATED: {total_chars} chars, {total_lines} lines saved to {path}. Use read/grep/python to inspect middle.]` + `2/3 head + 1/3 tail`.
   * *Why:* Prevents silently losing middle rows of vendor cable catalogs, motor schedules, or 3D clash reports.

2. **Deliverable Manifest + Snapshot Store + Deterministic Finalizer (`taskbridge.py` & `serve.py`)**
   * At `Agent.run` startup, parse the instruction for declared deliverable paths/extensions (or let the agent register them in `.ple_state/manifest.json` on turn 1).
   * Add a lightweight snapshot helper (e.g., `.ple_snapshots/best_valid/` and `.ple_snapshots/best_feasible/`) triggered whenever deliverables pass format/parse checks or self-checks.
   * **Fix `WRAP`:** Increase reserve slightly (e.g., `60s` instead of `30s`) and **do not** force `tool_choice=none` if any declared deliverable path is missing on disk—give the agent one final tool-enabled turn solely to flush/save outputs.
   * **Add `FIN` in `taskbridge.py` before `DONE`:** Runs on *both* normal exit and `asyncio.wait` cancellation (`2s + 6s` window). Checks every required deliverable path: if missing, 0-byte, or fails basic parser open (`openpyxl`, `ezdxf`, `ifcopenshell`, `python-docx`, `pypdf`), automatically restore the latest valid/best-feasible snapshot.

3. **Truncated Tool-Call Guard (`DISPATCH` / `parse_arguments`)**
   * If `finish_reason == "length"` occurs while emitting a tool call (common when writing large Python scripts or JSON registers), `parse_arguments` fails or sees partial JSON. Instead of dropping it or exiting, automatically append a continuation/split instruction (`"Output truncated inside tool call; write file incrementally via bash/python or smaller chunks"`).

---

#### Phase 2: Pinned Engineering State Across Compaction (Week 2)
*Targets multi-document distractor errors and lost units/clauses over 30M+ token runs.*

1. **Workspace State Directory (`.ple_state/`)**
   * Create a protected, compact Markdown/JSON state store outside the deliverable paths (and excluded from deliverable submission):
     * `manifest.json`: Task type (`design_optimization` vs. `review_audit`), declared deliverable paths, required formats.
     * `precedence.md`: Governing documents vs. superseded revisions and distractors (with file paths and revision dates).
     * `facts_register.json`: Verified engineering values (`parameter`, `value`, `unit`, `clause`, `source_file`, `page_or_sheet`). Directly feeds Co-Authored tasks' source-traced requirement registers (p. 8).
     * `checklist.json`: Self-extracted hard vs. soft requirements and current pass/fail status.

2. **Pinning in `COMPACT` and `REMEDY` (`serve.py`)**
   * Modify `COMPACT` (`clip old tools > 12` and `SUMMARY_PROMPT`) and `REMEDY` (`compact` / `cut_unread`) so `.ple_state/*` is **never summarized away or dropped**.
   * Re-inject the current `.ple_state/` summary right after the stable cacheable system prefix (keeping the static system prefix cacheable with `cache_control`, and placing `.ple_state/` immediately after it).
   * Instruct the model in the system prompt to keep `.ple_state/` concise (<4k tokens total) and update `precedence.md` + `facts_register.json` before doing any calculations.

---

#### Phase 3: Pre-Exit Verification Gate & Feasible-First Rollback (Week 3)
*Targets the 70.4% delivered-0% runs and the 41.3% hard-constraint $G=1$ bottleneck.*

1. **Pre-Exit Verification Gate (`DISPATCH` intercept before `WRAP`)**
   * Whenever the model stops emitting tool calls (`final answer`) and `left > finish_margin`:
     * **Step A (Deterministic File & Format Check):** Run a fast Python check script verifying all declared deliverables exist, are non-empty, open cleanly with native parsers, and (for `.xlsx`) contain no `#REF!`, `#DIV/0!`, `#VALUE!`, `#NAME?` errors after recalculation (`libreoffice --headless --convert-to xlsx` or formula check).
     * **Step B (Self-Check & Consistency Execution):** Verify the agent has written and executed a task-specific verification script in `.ple_state/verify.py` checking:
       * Hard physical/code constraints per deliverable item (and 3D clash/clearance checks for MEP/CAD tasks).
       * Cross-document numerical consistency (e.g., numbers in `.docx` memo match `.xlsx` schedule and `.dxf` labels).
       * Citation register clauses/values match the `facts_register.json` and deliverable parameters.
     * **Step C (Gate Decision):** If Step A or B fails (or `verify.py` hasn't been run since the last deliverable edit), **block exit** and inject the failure output as a `NUDGE` back into `BUDGET` (cap gate retries at e.g. 3–5 to prevent infinite exit loops near timeout).

2. **Feasible-First Discipline & Rollback (`save_snapshot` / `restore_snapshot`)**
   * Provide a simple CLI/Python utility (`ple_snap save <label>` / `ple_snap restore <label>`) in the sandbox:
     * **For Design/Optimization tasks (Co-Authored):** Require the agent to first reach $100\%$ hard-constraint feasibility (even with a conservative/naive sizing), save `best_feasible`, and **only then** run optimization (`scipy`/`ortools`/iterative refinement), updating `best_feasible` whenever a candidate both improves cost/length *and* passes `verify.py`. If an optimization pass breaks a hard constraint and cannot fix it within 2 attempts, restore `best_feasible`.
     * **For Review/Audit/Memo tasks (Expert-Authored):** Skip optimization; snapshot `best_valid` once all rubric-style checklist items and arithmetic cross-checks pass.

---

#### Phase 4: PLE Domain Tooling, Multimodal Inspection & Loop Guard (Week 4)
*Targets Mechanical (40.5%), Structural (46.6%), CAD/BIM, and long-horizon stagnation.*

1. **Multimodal Vision Pass-Through (`serve.py` tool handler)**
   * Do **not** pass image bytes/base64 through `CLIP`.
   * Add a lightweight render utility in the sandbox (`render_view.py`):
     * PDF plan sets $\rightarrow$ PNG at 150–200 DPI (`pdftoppm` / `pymupdf`) for reading title blocks, schedules, and elevation callouts.
     * DXF drawings $\rightarrow$ PNG (`ezdxf.addons.drawing` + `matplotlib`) to visually verify layouts, annotations, and overlaps.
     * IFC/3D models $\rightarrow$ orthographic/top/section PNG projections (`ifcopenshell` + `trimesh`/`matplotlib`) to visually spot clashes or unserved cabinets.
   * When a tool returns an image artifact path/marker, `serve.py` attaches it as a native multimodal image block in the next `CALL` message (with an age limit in history—e.g. drop images older than 4 turns during `COMPACT` to save tokens).

2. **Pre-Staged Sandbox Engineering Libraries (verify in container)**
   * Ensure the sandbox environment (or a startup check in `Agent.run`) verifies availability of:
     * **Documents/Tables:** `openpyxl`, `pandas`, `python-docx`, `pypdf`/`pdfplumber`/`pymupdf`, `libreoffice` (formula recalc + docx/xlsx inspection).
     * **CAD/BIM/Geometry:** `ezdxf`, `ifcopenshell`, `shapely`, `trimesh` (and `freecad`/`oda` or `libredwg` if `.dwg`/`.FCStd` appear).
     * **Optimization/Solvers:** `scipy`, `numpy`, `ortools` / `pulp` / `cvxpy` (critical for minimizing LV cable cost, cooling-tower 25-year LCC, and MEP routing length in Co-Authored tasks!).
   * Expose these in the system prompt as an environment capability summary so the model doesn't waste turns probing or writing brittle parsers from scratch.

3. **Stagnation / Repeat-Failure Guard (`serve.py`)**
   * Hash the `(tool_name, normalized_args, error_signature)` of the last 3–4 calls.
   * If the exact same failure repeats $\ge 3$ times (or zero file progress over 8 consecutive turns), inject a brief system/user intervention:
     * Re-check `precedence.md` for missed revisions/units;
     * Inspect raw document visually if text extraction is garbled;
     * Or restore `best_feasible` and switch decomposition strategy.

---

### 3. Prompting & Task-Type Routing Strategy

Add a concise **Phase-0 Operating Protocol** to the agent's system prompt (no extra LLM state machine needed):

1. **Turn 1–3 Triage (Cheap First, Deep Later):**
   * List directory tree and file sizes first (`find` / `ls`). Do **not** parse all 60–200 files eagerly.
   * Identify the **task type**:
     * *Review / Memo / Cost Position (Expert-Authored style):* Build `precedence.md`, cross-check every line item/sheet against correspondence (`mail`/`chat` MCP + PDFs), build `checklist.json`, verify arithmetic in Python, issue formatted deliverable, run Pre-Exit Gate.
     * *Design / Sizing / Routing Optimization (Co-Authored style):* Build `precedence.md` + `facts_register.json`, write `verify.py` encoding all hard/soft constraints, solve for a feasible baseline first (`ple_snap save best_feasible`), optimize cost/length mathematically (`scipy`/`ortools`) rather than guessing manually, verify every item passes $G=1$, generate required multi-file outputs + citation register.
2. **MCP Hygiene:** Use `mcp_find` judiciously; check `mail` and `chat` MCP servers early on Expert-Authored tasks since client/colleague overrides often live in correspondence rather than drawings.

---

### 4. Evaluation & Ablation Plan (on the 29 Public PLE Tasks)

Once the **29 public tasks + graders** from `github.com/google-research/ple` are available:

1. **Baseline Run (Before Changes):**
   * Run unmodified `taskbridge.py` + `serve.py` across all 29 public tasks (**3 runs per task**, matching PLE Table 4, because single-task range averages 15.4 points, p. 13).
   * Log per-task: final score, `0%` cause (`no_deliverable` vs `timeout/error` vs `delivered_0%`), hard-constraint pass rate ($G=1$ fraction), mean tokens, wall-clock time, and dollar cost.

2. **Incremental Ablations (Measure Each Phase Independently):**
   * **Step 1 (+Phase 1: Spill-to-disk + Finalizer/Snapshots):** Verify `no_deliverable` 0% rate drops to **~0%**.
   * **Step 2 (+Phase 2: Pinned `.ple_state/`)**: Track reduction in unit/superseded-revision errors on long Co-Authored runs (>20M tokens) and citation register accuracy.
   * **Step 3 (+Phase 3: Pre-Exit Gate + Feasible-First Rollback):** Measure lift in item-level $G=1$ pass rate (target: move significantly past the 41.3% baseline) and net Eq. (1) score lift.
   * **Step 4 (+Phase 4: Multimodal Render + Solvers + Loop Guard):** Measure score lift specifically on Mechanical, Structural, and 2D/3D CAD/BIM tasks without blowing the token/cost budget.

3. **Regression Guardrails:**
   * Check that **cache hit rate** (`marked cache_control`) stays high after adding `.ple_state/` (static system prompt must stay at byte 0; `.ple_state/` goes *after* it).
   * Enforce the **6h (21,600s)** timeout and `no-internet` + single-model proxy constraints in every test run so local scores generalize cleanly to the private 56-task leaderboard.