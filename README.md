# PLE Submission Workbench & Custom OpenAI Harness

Interactive submission directory generator, multi-provider configurator, compliance auditor, Serve Protocol v1 simulator, and PLE-hardened agent harness for the **Google – Agent Harness on Physical-Engineering's Last Exam (PLE)** competition (`google-research/ple`).

---

## Repository Structure

```text
.
├── custom-openai-harness/       # Standalone Stage 1/2 PLE submission directory
│   ├── submission.yaml          # Competition manifest (google-cloud/<id>, env flags)
│   ├── serve.py                 # PLE-hardened OpenAI Chat + Responses agent loop
│   ├── taskbridge.py            # Serve Protocol v1 WebSocket + Streamable HTTP MCP bridge
│   ├── requirements.txt         # Pinned dependencies (openai==3.26.1, websockets==15.0.1)
│   ├── LICENSE                  # Apache-2.0 license for Stage 1/2 eligibility
│   └── README.md                # Harness-specific quickstart & test instructions
├── src/                         # React + Vite + Tailwind CSS Workbench UI
│   ├── components/              # Configurator, Repo Explorer, Runbook, Dev & Eval Lab, Stage 1 Writeup
│   ├── engine/                  # Submission generator, auditor, presets, protocol simulator, ZIP exporter
│   └── types/                   # TypeScript interfaces for PLE configs, tasks, and writeup state
├── server.ts                    # Express + Vite dev server, local sandbox, NIM runner, and harness self-test API
├── docs/
│   └── custom-openai-harness-report.md  # Architecture & Stage 1 rubric alignment report
├── tests/
│   ├── test_custom_openai_harness.py    # Python unit & E2E tests (tools, MCP, remedy, compact, verify, cancel)
│   └── test_protocol_ws.mjs             # Live Serve Protocol v1 WebSocket round-trip test
├── ple/                         # google-research/ple submodule (gitignored locally; tracked via .gitmodules)
└── .env.example                 # Optional local env vars (GEMINI_API_KEY, NVIDIA_API_KEY, HF_TOKEN)
```

---

## Key Features

### 1. PLE-Hardened `custom-openai-harness/`
Built from `ple/sample_submissions/custom-openai` and upgraded for physical-engineering tasks (Structural, Civil, Electrical, Mechanical/Thermal):
- **Structured Artifact Inspection (`inspect_artifact`)**: Summarizes `.xlsx`/`.xlsm` (sheets, `sharedStrings.xml`, formulas, rows), `.docx`, `.dxf` (`$INSUNITS`, layers, entity counts, callouts), `.ifc` (`FILE_SCHEMA`, `IFCUNITASSIGNMENT`, entities), `.csv`/`.tsv`, `.json`, `.zip`, `.pdf`, and raster drawings without binary NUL truncation.
- **Lossless Pinned Engineering State (`pin_state`)**: Locks task objectives, unit conventions, governing design codes, boundary conditions, and deliverable paths into `self.messages[1]` so Tier-1 pruning and Tier-2 `compact()` never drop critical constraints.
- **Code-Gated Verification (`VERIFY_PASSES=1`)**: Runs a deterministic `python3` filesystem check verifying every deliverable is a non-empty regular file (never a symlink) and enforces Python unit/code-clause verification before finalizing.
- **Dynamic `reasoning_effort` Pareto Routing (`DYNAMIC_EFFORT=1`)**: Uses `EXPLORE_EFFORT` (`medium`) for read-only file discovery and promotes synthesis, calculation, verification, and `finish()` turns to `EFFORT` (`high`/`max`), with automatic HTTP 400 fallback in `drop_effort()`.
- **Wire & Protocol Resilience**: Supports Chat Completions and Responses API (`gpt-6`), Gemini `extra_content` thought signatures, signed Claude `thinking_blocks`, ephemeral `cache_control`, adaptive MCP discovery (`<server>__<tool>` vs. `mcp_find`/`mcp_call`), `remedy()` self-healing, and graceful `2s + 6s` WebSocket preemption in `taskbridge.py`.

### 2. PLE Submission Workbench (`src/` + `server.ts`)
- **Submission Directory Configurator**: Switch between `custom-openai`, `modular-python`, and `pi-template` architectures and export ready-to-commit ZIP bundles (`submission.yaml`, `serve.py`, `taskbridge.py`, `LICENSE`, `local_orch/`).
- **Provider & Model Switching**: Supports all 11 official `google-cloud/<id>` Stage 2 models (`gpt-oss-120b`, `gemini-4-argon`, `gemini-4-carbon`, `gemini-4-neon`, `gemini-4-hydrogen`, `gemini-3.8-flash`, `gemini-3.1-pro-preview`, `claude-opus-5-5`, `glm-5.2`, `gemma-4-26b`, `llama-4-maverick`), plus local NVIDIA NIM and `llama.cpp`/vLLM testing.
- **Compliance Auditor & Protocol Lab**: Validates `submission.yaml` slugs, secret hygiene, Claude caching/sampling rules, and simulates Protocol v1 WebSocket frames (`task`, `rpc`, `result`, `cancel`, `done`).
- **Dev & Eval Lab + Stage 1 Writeup Builder**: Tracks the 29 public dev tasks, runs live harness self-tests (`/api/harness/self-test`), and organizes Stage 1 ablations, failure breakdowns, scaling plots, and 2,000-word writeup drafts.

---

## Local Setup & Commands

### Prerequisites
- Node.js 20+ (or Bun) and `npm`
- Python 3.11+ (`python3`) for running the harness test suite

### Install & Run Workbench
```bash
npm install
cp .env.example .env   # optional: add NVIDIA_API_KEY or HF_TOKEN for local live task testing
npm run dev            # starts Express + Vite workbench on http://0.0.0.0:3000
```

### Verification & Tests
```bash
# Python harness validation, tools, inspect_artifact, pin_state, verify gate, dynamic effort, MCP & cancel tests
python3 tests/test_custom_openai_harness.py

# Live Serve Protocol v1 WebSocket handshake & tool round-trip test
node tests/test_protocol_ws.mjs

# TypeScript type-check and production frontend build
npm run lint
npm run build
```

---

## PLE Stage 1 / Stage 2 Pre-Submission Checklist

Before locking your commit for competition evaluation:
1. Confirm your target `google-cloud/<id>` model in `custom-openai-harness/submission.yaml` via `uv run python -m kit models` (Stage 2 blocks custom `.env` keys and external servers).
2. Populate `artifacts/` by running the 29 public dev tasks: `uv run python eval/run.py custom-openai-harness` ($\le 512$ MiB, $\le 10,000$ files, no Git LFS or symlinks).
3. Validate container build, protocol, and artifact integrity:
   ```bash
   uv run python -m kit check custom-openai-harness
   uv run python -m kit artifacts custom-openai-harness
   ```
4. Ensure `LICENSE` (`Apache-2.0`), `submission.yaml`, `serve.py`, `taskbridge.py`, and `artifacts/` are committed at the submission root, and paste the 40-character `git rev-parse HEAD` SHA in your Stage 1 Kaggle Writeup.
