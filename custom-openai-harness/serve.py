# Copyright 2026 Google LLC
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.

"""Tool-calling harness for any OpenAI-compatible model endpoint.

Connects to `MODEL_BASE_URL` using `MODEL_API_KEY` and `MODEL_NAME`. The model
works in the task container through four built-in tools (`bash`, `read_file`,
`write_file`, `edit_file`) plus the task's own MCP tools, and finishes when it
provides a complete answer without calling a tool. That answer becomes the final
message. Calls go to the Chat Completions API, or to the Responses API for
OpenAI's GPT-6 models (`RESPONSES_MODELS`).

Optional environment variables: `MAX_OUTPUT_TOKENS` (default `32000`),
`COMPACT_AT_TOKENS` (default `150000`), and `REASONING_EFFORT` (default `max`
for Claude, GLM, GPT-6 and DeepSeek-V4, `high` for other models).
"""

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
import types
from typing import Any
import xml.etree.ElementTree as ET
import zipfile

import openai
import taskbridge

MODEL = os.environ.get("MODEL_NAME", "")
# The model's highest reasoning level: max for Claude, GLM, GPT-6 and
# DeepSeek-V4, high for the others (Gemini refuses max). REASONING_EFFORT
# overrides it.
MAX_EFFORT_MODELS = ("claude", "glm", "gpt-6", "deepseek-v4")
EFFORT = os.environ.get("REASONING_EFFORT") or (
    "max" if any(m in MODEL.lower() for m in MAX_EFFORT_MODELS) else "high"
)
# Pareto cost/token routing: use medium/low effort on discovery turns and full
# EFFORT on calculation, synthesis, and verification turns.
DYNAMIC_EFFORT = os.environ.get("DYNAMIC_EFFORT", "1") != "0"
EXPLORE_EFFORT = os.environ.get("EXPLORE_EFFORT", "medium")
# Independent code-gated verification passes before accepting final summary.
VERIFY_PASSES = int(os.environ.get("VERIFY_PASSES", "1"))
MAX_GATE_RETRIES = int(os.environ.get("MAX_GATE_RETRIES", "4"))
# OpenAI's GPT-6 models only support function tools combined with
# reasoning_effort on the Responses API. Other models also switch to
# /v1/responses if /v1/chat/completions returns a 400 directing them there.
RESPONSES_MODELS = ("gpt-6",)
RESPONSES_ONLY = re.compile(
    r"/v1/responses|not supported.{0,80} in /v1/chat/completions"
)
# Claude reuses a cached prompt prefix only where a request marks one
# (marked()); other models cache on their own.
CACHE_MARK = "claude" in MODEL.lower()
COMPACT_AT_TOKENS = int(os.environ.get("COMPACT_AT_TOKENS", "150000"))
TOOL_RESULT_CHARS = 30_000
SPILL_DIR = "/tmp/ple_tool_outputs"
SPILL_FALLBACK_DIR = ".ple_state/tool_outputs"
MAX_IMAGE_BYTES = 2 * 1024 * 1024
IMAGE_PRUNE_TURNS = 4
MAX_REPEAT_FAILURES = 3
MAX_STAGNATION_TURNS = 8
# MCP tools are offered as functions up to this many characters of JSON in all
DIRECT_MCP_CHARS = 40_000
# functions one request may offer (OpenAI's limit), the built-in tools included
MAX_TOOLS = 128
KEEP_RECENT_RESULTS = 12
FINISH_MARGIN_SEC = 180
FINISH_RESERVE_SEC = 60
RETRY_WAITS = (5, 15, 30, 60, 120)
# How endpoints word an error saying the conversation no longer fits (xAI's:
# "maximum prompt length is N but the request contains M tokens"). OpenAI's
# error for too many tools ("'tools': array too long") does not match.
CONTEXT_FULL = re.compile(
    r"context.?(length|window|size|limit)|maximum context|too many"
    r" tokens|prompt is too long|maximum prompt length"
    r"|(input|prompt|request|messages?)\b[^.]{0,40}(too long|exceed)"
    r"|exceed[^.]{0,40}(token|context)",
    re.I,
)
# The context window and the prompt's share of it, as vLLM, OpenAI, Anthropic,
# Gemini and xAI word them in such an error.
WINDOW_RE = re.compile(
    r"maximum context length (?:is |of )?(\d+)"
    r"|context (?:window|length|size)(?: limit)?(?: is| of)? (\d+)"
    r"|tokens? > (\d+) maximum|maximum number of tokens allowed \((\d+)\)"
    r"|maximum prompt length is (\d+)",
    re.I,
)
PROMPT_RE = re.compile(
    r"(\d+) input tokens|(\d+) in the messages|prompt is too long: (\d+)"
    r"|input token count \((\d+)\)|request contains (\d+) tokens",
    re.I,
)
MIN_OUTPUT = 1024  # the fewest output tokens to ask for
# characters an unread tool result keeps, however full the context
UNREAD_KEEP = 600
# tokens left free in the window, since tokenizers count a little differently
CONTEXT_MARGIN = 1024
# How endpoints word an error refusing a parameter or value outright, unlike one
# that names a smaller maximum.
UNSUPPORTED = re.compile(
    r"unsupported|unrecogni[sz]ed|unknown|not supported|does not support|not"
    r" (allowed|permitted)"
    r"|extra (inputs|fields)|unexpected",
    re.I,
)
# The standard fields of a streamed tool call, of its function, and of a reply's
# delta. Any other field an endpoint sends goes back with the message: Gemini
# refuses a tool call without its thought signature, which comes in the call's
# extra_content.
CALL_FIELDS = {"index", "id", "type", "function"}
FUNCTION_FIELDS = {"name", "arguments"}
DELTA_FIELDS = {
    "role",
    "content",
    "tool_calls",
    "function_call",
    "refusal",
    "audio",
    "annotations",
    "reasoning_content",
    "reasoning",
}
INTERNAL_PREFIXES = (".ple_state/", ".ple_snapshots/", "ple_tool_outputs/")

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
    print("error: usage render_view.py <path> [page]", file=sys.stderr)
    sys.exit(2)

src = sys.argv[1]
page = int(sys.argv[2]) if len(sys.argv) > 2 else 1
if not os.path.isfile(src):
    print(f"error: file not found: {src}", file=sys.stderr)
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

if ext in (".png", ".jpg", ".jpeg", ".bmp", ".tif", ".tiff"):
    if ext == ".png":
        shutil.copyfile(src, out_png)
        print(f"[IMAGE_ARTIFACT:{out_png}]")
        sys.exit(0)
    try:
        from PIL import Image
        Image.open(src).convert("RGB").save(out_png, "PNG")
        print(f"[IMAGE_ARTIFACT:{out_png}]")
        sys.exit(0)
    except Exception:
        pass

if ext == ".pdf":
    if shutil.which("pdftoppm"):
        prefix = os.path.join(out_dir, f"{stem}_ppm")
        r = subprocess.run(["pdftoppm", "-png", "-r", "150", "-f", str(page), "-l", str(page), src, prefix], capture_output=True)
        for fn in sorted(os.listdir(out_dir)):
            if fn.startswith(f"{stem}_ppm") and fn.endswith(".png"):
                shutil.move(os.path.join(out_dir, fn), out_png)
                print(f"[IMAGE_ARTIFACT:{out_png}]")
                sys.exit(0)
    for mod in ("fitz", "pypdfium2"):
        try:
            if mod == "fitz":
                import fitz
                doc = fitz.open(src)
                idx = max(0, min(len(doc) - 1, page - 1))
                doc[idx].get_pixmap(dpi=150).save(out_png)
                print(f"[IMAGE_ARTIFACT:{out_png}]")
                sys.exit(0)
            else:
                import pypdfium2 as pdfium
                pdf = pdfium.PdfDocument(src)
                idx = max(0, min(len(pdf) - 1, page - 1))
                pdf[idx].render(scale=2).to_pil().save(out_png)
                print(f"[IMAGE_ARTIFACT:{out_png}]")
                sys.exit(0)
        except Exception:
            pass

if ext == ".dxf":
    try:
        import ezdxf, matplotlib
        matplotlib.use("Agg")
        import matplotlib.pyplot as plt
        from ezdxf.addons.drawing import RenderContext, Frontend
        from ezdxf.addons.drawing.matplotlib import MatplotlibBackend
        doc = ezdxf.readfile(src)
        fig = plt.figure(figsize=(8, 6), dpi=150)
        ax = fig.add_axes([0, 0, 1, 1])
        ctx = RenderContext(doc)
        Frontend(ctx, MatplotlibBackend(ax)).draw_layout(doc.modelspace(), finalize=True)
        fig.savefig(out_png, dpi=150)
        plt.close(fig)
        print(f"[IMAGE_ARTIFACT:{out_png}]")
        sys.exit(0)
    except Exception:
        pass

try:
    from PIL import Image, ImageDraw
    img = Image.new("RGB", (900, 500), (248, 250, 252))
    draw = ImageDraw.Draw(img)
    draw.rectangle([20, 20, 880, 480], outline=(30, 41, 59), width=2)
    draw.text((40, 40), f"Artifact Preview: {src} ({ext})", fill=(15, 23, 42))
    img.save(out_png, "PNG")
    print(f"[IMAGE_ARTIFACT:{out_png}]")
    sys.exit(0)
except Exception as exc:
    print(f"render_view unavailable for {src}: {exc}")
    sys.exit(1)
'''

client = openai.AsyncOpenAI(
    base_url=os.environ.get("MODEL_BASE_URL"),
    api_key=os.environ.get("MODEL_API_KEY") or "none",
    max_retries=0,
    timeout=900,
)

SYSTEM = """You are an expert engineer working on a task in a Linux container. Your tools act inside it: bash (it \
starts in {workdir}), read_file, write_file, edit_file, inspect_artifact, and pin_state. The container has no internet access.{mcp}

How to work:
- Phase 0 Triage (Turns 1-3): Read the whole task, list input files, inspect structured artifacts (.xlsx, .pdf, .dxf, .ifc, .docx) \
with inspect_artifact (set render_visual=true when viewing CAD/drawings/schematics), resolve document precedence (note superseding revisions \
and distractors), and call pin_state immediately to populate .ple_state/ (objective, task_type, units_and_codes, parameters, deliverables, \
precedence, facts_register, checklist). That state stays pinned across context compaction.
- Engineering Execution: Work in small, verified steps. Compute all numbers with Python scripts rather than by hand, assert unit conversions \
explicitly, and write .ple_state/verify.py as a deterministic self-check script covering constraints, cross-file consistency, and tolerances.
- Deliverable Safety & Snapshots: Write every deliverable as a regular file (never a symlink) at its exact required path and format. Write a \
minimal valid baseline early, then refine iteratively and checkpoint valid states with `python3 .ple_state/ple_snap.py save best_valid` (or `best_feasible`).
- Office & Binary Files: Generate .xlsx, .xlsm, .docx, .pdf, .dxf, and .ifc with Python libraries installed in the container (never raw text).
- Pre-Exit Verification: Before concluding, reopen every deliverable, ensure zero Excel formula errors (#REF!, #DIV/0!, #VALUE!, #NAME?), \
and run `python3 .ple_state/verify.py` after final edits. The runtime will run a deterministic Pre-Exit Gate and Finalizer.
- Budget: You have about {minutes} minutes in total; the time left is shown after the results of your tools.

When the work is done, answer without calling a tool: a short summary of what you delivered (the path of each file) \
and the key results. That answer is graded together with your files."""

MCP_DIRECT = """

The task also offers its own tools (the functions named <server>__<tool>)."""

MCP_CATALOG = """

The task also offers its own tools, listed below by server. Call mcp_find to see a tool's parameters, then mcp_call \
to run it.
{catalog}"""

SUMMARY_PROMPT = """The conversation is getting long, so the earlier turns will be removed. Write notes that let you \
continue without them: what the task requires, what you found in the files, every file you created or changed (with \
its path and state), the numbers and decisions so far, and what remains to do. Be specific."""


def tool(
    name: str, description: str, required: list[str], **properties: Any
) -> dict[str, Any]:
  """Builds an OpenAI function-tool definition dictionary.

  Args:
    name: Tool function name.
    description: Human-readable tool description.
    required: List of required parameter names.
    **properties: Parameter JSON Schema definitions keyed by parameter name.

  Returns:
    An OpenAI function-tool specification dictionary.
  """
  return {
      "type": "function",
      "function": {
          "name": name,
          "description": description,
          "parameters": {
              "type": "object",
              "properties": properties,
              "required": required,
          },
      },
  }


TOOLS = [
    tool(
        "bash",
        "Run a bash command in the task container and return its exit code and"
        " output. Each call starts a new shell in the working directory: only"
        " files persist between calls.",
        ["command"],
        command={"type": "string"},
        timeout_sec={
            "type": "integer",
            "description": (
                "Stop the command after this many seconds (default 120)."
            ),
        },
    ),
    tool(
        "read_file",
        "Read a text file from the task container.",
        ["path"],
        path={"type": "string"},
    ),
    tool(
        "write_file",
        "Create or overwrite a file in the task container; parent directories"
        " are created.",
        ["path", "content"],
        path={"type": "string"},
        content={"type": "string"},
        append={
            "type": "boolean",
            "description": (
                "Add to the end of the file instead (write a large file in"
                " parts)."
            ),
        },
    ),
    tool(
        "edit_file",
        "Replace exact text in a file. old_text must occur exactly once unless"
        " replace_all is true.",
        ["path", "old_text", "new_text"],
        path={"type": "string"},
        old_text={"type": "string"},
        new_text={"type": "string"},
        replace_all={"type": "boolean"},
    ),
    tool(
        "inspect_artifact",
        "Summarize structured engineering artifacts (.xlsx, .xlsm, .docx,"
        " .dxf, .ifc, .pdf, .csv, .json, .zip, or images) without binary"
        " truncation errors. Set render_visual=true to inspect rasterized"
        " drawings/schematics/PDF pages visually.",
        ["path"],
        path={"type": "string"},
        max_pages={
            "type": "integer",
            "description": "Maximum PDF pages to extract (default 10).",
        },
        max_rows={
            "type": "integer",
            "description": "Maximum rows per sheet/table (default 25).",
        },
        render_visual={
            "type": "boolean",
            "description": (
                "If true, render image/PDF page/DXF to PNG and attach as"
                " visual input."
            ),
        },
    ),
    tool(
        "pin_state",
        "Pin governing engineering requirements, document precedence, verified"
        " facts, checklist, and deliverable paths into .ple_state/ so they are"
        " never lost during context compaction.",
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
    tool(
        "mcp_find",
        "Show the description and parameters of the task's own tools that match"
        " a query.",
        ["query"],
        query={
            "type": "string",
            "description": "A tool name, or words describing what you need.",
        },
    ),
    tool(
        "mcp_call",
        "Run one of the task's own tools.",
        ["tool", "arguments"],
        tool={"type": "string", "description": "The tool's name as listed."},
        arguments={"type": "object"},
    ),
]


def extract_deliverable_paths(instruction: str) -> list[str]:
  """Extracts likely declared deliverable file paths from task text."""
  exts = (
      "xlsx|xlsm|xls|docx|pdf|json|csv|tsv|md|txt|py|dxf|ifc|step|stp|stl|"
      "zip|yaml|yml|html|png"
  )
  pattern = re.compile(
      rf"(?<![\w:/])(?:/app/)?([A-Za-z0-9._-]+(?:/[A-Za-z0-9._-]+)*\.(?:{exts}))(?![\w.])"
  )
  found: list[str] = []
  for match in pattern.finditer(instruction or ""):
    candidate = match.group(1).lstrip("/")
    if any(candidate.startswith(pfx) for pfx in INTERNAL_PREFIXES):
      continue
    if candidate not in found:
      found.append(candidate)
  return found[:24]


def normalize_error_signature(tool_name: str, args: dict[str, Any], output: str) -> str | None:
  """Builds a normalized error signature for repeat-failure stagnation checks."""
  text = (output or "").strip()
  is_err = text.startswith("error:")
  if not is_err and tool_name == "bash":
    m = re.match(r"exit code\s+(-?\d+)", text)
    if m and m.group(1) != "0":
      is_err = True
  if not is_err:
    return None
  norm_args = json.dumps(args, sort_keys=True, ensure_ascii=False)[:300]
  first_lines = " ".join(ln.strip() for ln in text.splitlines()[:4])
  sig_body = re.sub(r"\b\d+\b", "#", first_lines)[:180]
  return hashlib.sha256(f"{tool_name}|{norm_args}|{sig_body}".encode("utf-8")).hexdigest()[:16]


def clip(text: str, limit: int = TOOL_RESULT_CHARS) -> str:
  """Truncates `text` in the middle if it exceeds `limit` characters.

  Args:
    text: String to clip.
    limit: Maximum character length before truncation.

  Returns:
    The original string if within `limit`, or a middle-truncated string.
  """
  if len(text) <= limit:
    return text
  head = limit * 2 // 3
  return (
      f"{text[:head]}\n[... {len(text) - limit} characters cut"
      f" ...]\n{text[-(limit - head):]}"
  )


def parse_arguments(call: dict[str, Any]) -> dict[str, Any] | str:
  """Parses a tool call's arguments into a dict or returns an error string.

  Rewrites `call["arguments"]` as canonical JSON (`"{}"` when invalid) because
  endpoints reject conversations containing malformed tool-call arguments.

  Args:
    call: Tool-call dictionary with an `arguments` JSON string field.

  Returns:
    The parsed arguments dictionary, or an error string for the model.
  """

  def reject(constant):
    raise ValueError(f"{constant} is not valid JSON")

  try:
    args = json.loads(call["arguments"] or "{}", parse_constant=reject)
    if not isinstance(args, dict):
      raise ValueError("the arguments must be a JSON object")
    call["arguments"] = (
        json.dumps(args, ensure_ascii=False)
        .encode("utf-8", "replace")
        .decode("utf-8")
    )
    return args
  except ValueError as exc:
    call["arguments"] = "{}"
    return (
        f"error: the arguments are not a valid JSON object ({exc}); send the"
        " call again"
    )


def unique_name(name: str, taken: Any) -> str:
  """Truncates `name` to 64 chars and appends `_2`, `_3`, ... if in `taken`.

  Args:
    name: Desired function name.
    taken: Collection or mapping of already-used function names.

  Returns:
    A unique function name of at most 64 characters.
  """
  candidate, n = name[:64], 1
  while candidate in taken:
    n += 1
    candidate = f"{name[:63 - len(str(n))]}_{n}"
  return candidate


def visible(text: str) -> str:
  """Strips `<think>...</think>` reasoning blocks from `text`.

  Args:
    text: Assistant response content string.

  Returns:
    The trimmed response text with inline `<think>` blocks removed.
  """
  return re.sub(r"<think>.*?(</think>|$)", "", text or "", flags=re.S).strip()


def extra_fields(part: Any, known: set[str]) -> dict[str, Any]:
  """Extracts non-null extra fields from a streamed SDK object `part`.

  The OpenAI SDK stores undeclared provider fields in `part.model_extra`.

  Args:
    part: Streamed Pydantic model object (delta, tool call, or function).
    known: Set of standard field names to exclude.

  Returns:
    Dictionary of extra fields not in `known` whose values are not `None`.
  """
  fields = getattr(part, "model_extra", None) or {}
  return {k: v for k, v in fields.items() if k not in known and v is not None}


def merged(old: Any, new: Any, key: str = "") -> Any:
  """Merges a single delta's extra field value `new` into `old`.

  Merges dictionaries key-by-key, concatenates lists, and replaces scalars.
  Delegates `thinking_blocks` lists to `thinking_blocks()`.

  Args:
    old: Accumulated field value so far.
    new: Incoming delta field value.
    key: Field name being merged.

  Returns:
    The merged field value.
  """
  if key == "thinking_blocks" and isinstance(new, list):
    return thinking_blocks(old if isinstance(old, list) else [], new)
  if isinstance(old, dict) and isinstance(new, dict):
    return {**old, **{k: merged(old.get(k), v, k) for k, v in new.items()}}
  if isinstance(old, list) and isinstance(new, list):
    return old + new
  return new


def thinking_blocks(
    blocks: list[dict[str, Any]], new: list[Any]
) -> list[dict[str, Any]]:
  """Accumulates streamed Claude `thinking_blocks` deltas.

  Joins consecutive deltas into the current block until a `signature` closes it;
  redacted blocks (containing `data`) arrive whole and are kept separate.

  Args:
    blocks: Existing list of accumulated thinking blocks.
    new: New list of thinking block deltas from the stream chunk.

  Returns:
    Updated list of thinking block dictionaries.
  """
  out = [dict(b) for b in blocks]
  for b in new:
    if not isinstance(b, dict):
      continue
    last = out[-1] if out else None
    if (
        last is None
        or last.get("signature")
        or last.get("data")
        or b.get("data")
        or last.get("type") != b.get("type")
    ):
      out.append(dict(b))
      continue
    last["thinking"] = (last.get("thinking") or "") + (b.get("thinking") or "")
    if b.get("signature"):
      last["signature"] = b["signature"]
  return out


def signed(block: Any) -> bool:
  """Returns whether `block` has a `signature` or redacted `data` field.

  Args:
    block: Candidate thinking block dictionary.

  Returns:
    `True` if Claude will accept `block` in a subsequent turn, else `False`.
  """
  return isinstance(block, dict) and bool(
      block.get("signature") or block.get("data")
  )


def drop_thinking(
    message: dict[str, Any], unless: Any = lambda block: False
) -> dict[str, Any]:
  """Filters `thinking_blocks` in `message`, keeping blocks matching `unless`.

  Args:
    message: Assistant message dictionary to modify in place.
    unless: Predicate `unless(block)` returning `True` for blocks to keep.

  Returns:
    The modified `message` dictionary.
  """
  if isinstance(message.get("thinking_blocks"), list):
    message["thinking_blocks"] = [
        b for b in message["thinking_blocks"] if unless(b)
    ]
  fields = message.get("provider_specific_fields")
  if isinstance(fields, dict) and isinstance(
      fields.get("thinking_blocks"), list
  ):
    message["provider_specific_fields"] = {
        **fields,
        "thinking_blocks": [b for b in fields["thinking_blocks"] if unless(b)],
    }
  return message


def marked(messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
  """Returns the messages a Chat Completions call sends.

  For Claude, this is a copy whose system prompt and newest message carry
  `cache_control` (2 of Claude's 4 cache breakpoints), so every turn reads the
  conversation so far from the cache instead of paying for all of it again.
  The stored conversation stays as it is.

  Args:
    messages: The conversation so far.

  Returns:
    `messages` itself for other models, or the marked copy for Claude.
  """
  if not CACHE_MARK:
    return messages
  out = list(messages)
  for i in {0, len(out) - 1}:
    m, content = out[i], out[i].get("content")
    if isinstance(content, str) and content:
      out[i] = {
          **m,
          "content": [{
              "type": "text",
              "text": content,
              "cache_control": {"type": "ephemeral"},
          }],
      }
    elif isinstance(content, list) and content:
      parts = [dict(p) if isinstance(p, dict) else p for p in content]
      if isinstance(parts[-1], dict):
        parts[-1] = {**parts[-1], "cache_control": {"type": "ephemeral"}}
      out[i] = {**m, "content": parts}
    else:
      out[i] = {**m, "cache_control": {"type": "ephemeral"}}
  return out


def response_input(messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
  """Converts Chat Completions messages into Responses API input items.

  Assistant turns produced by the Responses API are replayed using their saved
  output items (including encrypted reasoning). Each function call takes its id
  and name from the turn's stored tool call, and its arguments as
  `parse_arguments` rewrote them.

  Args:
    messages: Conversation messages in Chat Completions format.

  Returns:
    The `input` list for a Responses API call.
  """
  items = []
  for m in messages:
    if m["role"] == "tool":
      items.append({
          "type": "function_call_output",
          "call_id": m["tool_call_id"],
          "output": m["content"],
      })
    elif m["role"] != "assistant":
      content = m["content"]
      if isinstance(content, list):
        conv = []
        for part in content:
          if not isinstance(part, dict):
            continue
          if part.get("type") == "text":
            conv.append({"type": "input_text", "text": part.get("text", "")})
          elif part.get("type") == "image_url":
            url = (part.get("image_url") or {}).get("url")
            if url:
              conv.append({"type": "input_image", "image_url": url})
        content = conv
      items.append({"role": m["role"], "content": content})
    elif "output_items" in m:
      calls = iter(m.get("tool_calls") or [])
      for item in m["output_items"]:
        call = None
        if item.get("type") == "function_call":
          call = next(calls, None)
        if call:
          item = {
              **item,
              "call_id": call["id"],
              "name": call["function"]["name"],
              "arguments": call["function"]["arguments"],
          }
        items.append(item)
    else:
      if m.get("content"):
        items.append({"role": "assistant", "content": m["content"]})
      items += [
          {
              "type": "function_call",
              "call_id": c["id"],
              "name": c["function"]["name"],
              "arguments": c["function"]["arguments"],
          }
          for c in m.get("tool_calls") or []
      ]
  return items


def chat_usage(usage: Any) -> Any:
  """Returns Responses API `usage` in the shape `record` and `report` read.

  Args:
    usage: A Responses API usage object, or None.

  Returns:
    An object with `prompt_tokens`, `completion_tokens` and
    `prompt_tokens_details.cached_tokens`, as Chat Completions reports them, or
    None.
  """
  if usage is None:
    return None
  details = getattr(usage, "input_tokens_details", None)
  return types.SimpleNamespace(
      prompt_tokens=usage.input_tokens or 0,
      completion_tokens=usage.output_tokens or 0,
      prompt_tokens_details=types.SimpleNamespace(
          cached_tokens=getattr(details, "cached_tokens", 0) or 0
      ),
  )


class MCPServer(taskbridge.MCPClient):
  """Client wrapper for a single task MCP server and its discovered tools."""

  def __init__(self, session: taskbridge.Session, spec: dict[str, Any]):
    super().__init__(session, spec["url"], client="custom-harness")
    self.name = spec["name"]
    self.tools: list[dict[str, Any]] = []

  async def start(self) -> None:
    """Initializes the MCP session and fetches the server's tool list."""
    await self.initialize()
    self.tools = await self.list_tools()

  async def call(self, name: str, arguments: dict[str, Any]) -> str:
    """Calls tool `name` on the MCP server and formats the result as text.

    Args:
      name: Unprefixed MCP tool name on this server.
      arguments: Tool input arguments dictionary.

    Returns:
      Formatted text output (prefixed with `error: ` if `isError` is set).
    """
    result = await self.call_tool(name, arguments)
    parts = []
    content = (
        result.get("content") if isinstance(result.get("content"), list) else []
    )
    for item in content:
      kind = item.get("type") if isinstance(item, dict) else None
      if kind == "text":
        parts.append(str(item.get("text", "")))
      elif kind == "resource":
        parts.append(json.dumps(item.get("resource"))[:TOOL_RESULT_CHARS])
      elif kind == "resource_link":  # its uri, name and mimeType
        parts.append(json.dumps(item)[:TOOL_RESULT_CHARS])
      else:
        parts.append(f"[{kind or 'unknown'} content not shown]")
    if not parts and result.get("structuredContent") is not None:
      parts.append(json.dumps(result["structuredContent"]))
    text = "\n".join(parts) or "(no content)"
    return f"error: {text}" if result.get("isError") else text


class Reply:
  """Accumulates a streamed chat-completion response and its tool calls."""

  def __init__(self):
    self.text, self.reasoning, self.calls, self.usage, self.finish = (
        "",
        "",
        {},
        None,
        None,
    )
    self.extra = {}  # fields beyond DELTA_FIELDS, sent back with the message
    self._by_index, self._by_id, self._last = {}, {}, None

  def add_call(self, part: Any) -> None:
    """Adds one streamed tool-call delta to the accumulated calls.

    Groups deltas by `index`, or by `id` when an endpoint omits or reuses
    `index`. Deltas with neither continue the most recent call unless
    `_another_call` detects a new call boundary. Preserves provider-specific
    extra fields on both the call and its `function`.

    Args:
      part: Streamed tool-call delta object from a completion chunk.
    """
    index, call_id = (
        getattr(part, "index", None),
        getattr(part, "id", None) or "",
    )
    function = getattr(part, "function", None)
    name = (getattr(function, "name", None) or "") if function else ""
    key = self._by_index.get(index) if index is not None else None
    if (
        key is not None
        and call_id
        and self.calls[key]["id"] not in ("", call_id)
    ):
      key = None
    if (
        key is not None
        and not call_id
        and name
        and self._another_call(self.calls[key], name)
    ):
      key = None
    if key is None and call_id:
      key = self._by_id.get(call_id)
    if (
        key is None
        and index is None
        and not call_id
        and self._last is not None
        and not (name and self._another_call(self.calls[self._last], name))
    ):
      key = self._last
    if key is None:
      key = len(self.calls)
      self.calls[key] = {
          "id": "",
          "name": "",
          "arguments": "",
          "extra": {},
          "function_extra": {},
      }
    if index is not None:
      self._by_index[index] = key
    if call_id:
      self._by_id[call_id] = key
    call = self.calls[key]
    call["id"] = call["id"] or call_id
    call["name"] = call["name"] or name
    call["arguments"] += (
        (getattr(function, "arguments", None) or "") if function else ""
    )
    call["extra"] = merged(call["extra"], extra_fields(part, CALL_FIELDS))
    if function:
      call["function_extra"] = merged(
          call["function_extra"], extra_fields(function, FUNCTION_FIELDS)
      )
    self._last = key

  @staticmethod
  def _another_call(call: dict[str, Any], name: str) -> bool:
    """Checks whether a nameless-ID delta for `name` starts a new tool call.

    Returns `True` when `call` already has a function name and either `name`
    differs or `call["arguments"]` is already a complete JSON object.

    Args:
      call: Currently accumulating tool-call dictionary.
      name: Function name on the incoming delta.

    Returns:
      `True` if the delta begins a separate tool call, else `False`.
    """
    if not call["name"]:
      return False
    if name != call["name"]:
      return True
    try:
      return isinstance(json.loads(call["arguments"]), dict)
    except ValueError:
      return False

  def message(self) -> dict[str, Any]:
    """Builds the assistant message dict for the conversation history.

    Preserves provider-specific fields while stripping unsigned thinking blocks
    that Claude would reject.

    Returns:
      The formatted assistant message dictionary.
    """
    message = {**self.extra, "role": "assistant", "content": self.text or None}
    if self.calls:
      message["tool_calls"] = [
          {
              **c["extra"],
              "id": c["id"],
              "type": "function",
              "function": {
                  **c["function_extra"],
                  "name": c["name"],
                  "arguments": c["arguments"],
              },
          }
          for c in self.calls.values()
      ]
    if self.reasoning:
      message["reasoning_content"] = self.reasoning
    return drop_thinking(message, unless=signed)


class OutOfTime(Exception):  # pylint: disable=g-bad-exception-name
  """Raised when retrying a failed model call would exceed the time budget."""


class CutOff(asyncio.TimeoutError):  # pylint: disable=g-bad-exception-name
  """Raised when a streamed reply is cut off by its per-call deadline."""


class StreamBadRequest(openai.OpenAIError):  # pylint: disable=g-bad-exception-name
  """Raised when an SSE stream reports a non-retryable bad request error.

  OpenAI streams report errors via `type` and `code` strings (such as
  `invalid_request_error` or `context_length_exceeded`) instead of an HTTP 400
  status. Treating them as 400-equivalent allows `remedy()` to adjust the
  request rather than retrying it unchanged.
  """


# `type` or `code` values of an in-stream error that mark a bad request
BAD_REQUEST = frozenset({
    "invalid_request_error",
    "context_length_exceeded",
    "invalid_value",
    "invalid_prompt",
})


def stream_error(error: Any) -> openai.OpenAIError:
  """Classifies an in-stream error object as a bad request or a truncated stream.

  Args:
    error: Error object or dict reported inside an SSE stream.

  Returns:
    `StreamBadRequest` if the error type, code, or message indicates an invalid
    request or context overflow; otherwise `StreamCut` so the call is retried.
  """
  def field(name: str) -> Any:
    if isinstance(error, dict):
      return error.get(name)
    return getattr(error, name, None)

  message = str(field("message") or "")
  named = {field("type"), field("code")} & BAD_REQUEST
  if named or CONTEXT_FULL.search(message):
    return StreamBadRequest(message)
  return StreamCut(f"the stream reported an error: {message}")


class StreamCut(openai.OpenAIError):  # pylint: disable=g-bad-exception-name
  """Raised when an SSE stream ends before reporting a finish reason.

  Indicates a dropped connection, proxy timeout, or transient in-stream error.
  The partial response is discarded and the call is retried.
  """


class Agent:
  """Manages the conversation, tool execution, and context compaction loop."""

  def __init__(self, session: taskbridge.Session):
    self.session = session
    self.tools = list(TOOLS)
    self.mcp: dict[str, tuple[MCPServer, dict[str, Any]]] = {}
    self.messages: list[dict[str, Any]] = []
    self.prompt_tokens = 0
    # Each call asks for output_limit(): output_ceiling (MAX_OUTPUT_TOKENS,
    # lowered by shrink_output when the endpoint refuses that many), or less
    # when the context window has less room beside the prompt.
    self.output_ceiling = int(os.environ.get("MAX_OUTPUT_TOKENS", "32000"))
    self.context_window: int | None = None  # learned from a context-full error
    self.max_output = self.output_ceiling  # the limit the last call asked for
    # max_tokens once an endpoint refuses this one
    self.token_limit = "max_completion_tokens"
    # empty once an endpoint refuses it
    self.effort = {"reasoning_effort": EFFORT}
    self.dynamic_effort = DYNAMIC_EFFORT
    self.effort_tier = "explore" if DYNAMIC_EFFORT else "solve"
    # whether calls go to the Responses API rather than Chat Completions
    self.responses = MODEL.lower().startswith(RESPONSES_MODELS)
    self.finish_margin = FINISH_MARGIN_SEC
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

  def active_effort(self, tool_choice: str = "auto") -> dict[str, str]:
    """Returns the reasoning_effort parameter dict for the current turn."""
    if not self.effort:
      return {}
    if tool_choice == "none" or not self.dynamic_effort:
      return dict(self.effort)
    if self.effort_tier == "explore" and EXPLORE_EFFORT:
      return {"reasoning_effort": EXPLORE_EFFORT}
    return dict(self.effort)

  @staticmethod
  def _is_readonly_bash(command: str) -> bool:
    cmd = command.strip()
    if not cmd or any(tok in cmd for tok in (">", ">>", "| tee", "python", "rm ", "mv ", "cp ", "mkdir ")):
      return False
    first = cmd.split()[0].rsplit("/", 1)[-1]
    return first in {"ls", "find", "pwd", "head", "tail", "wc", "file", "stat", "cat", "which", "pdfinfo"}

  def _update_effort_tier(self, executed: list[tuple[str, dict[str, Any]]]) -> None:
    if not self.dynamic_effort:
      self.effort_tier = "solve"
      return
    explore_tools = {"read_file", "inspect_artifact", "mcp_find", "pin_state"}
    for name, args in executed:
      if name in explore_tools:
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
    """Rebuilds `messages[1]` with capability probe and pinned state without mutating `messages[0]`."""
    if len(self.messages) < 2:
      return
    base = self.instruction_base or self.session.instruction
    sections = [base]
    if self.capability_summary:
      sections.append(f"## Sandbox Environment & Capabilities\n{self.capability_summary}")
    lines = [f"- **{k}**: {v}" for k, v in self.pinned_state.items() if v]
    if lines:
      sections.append(
          "## Pinned Engineering State (Preserved Across Compaction)\n"
          + "\n".join(lines)
      )
    if self._snapshot_hint:
      sections.append(f"## Snapshot Status\n{self._snapshot_hint}")
    self.messages[1]["content"] = "\n\n---\n".join(sections)

  async def _sync_manifest(self) -> None:
    payload = json.dumps(
        {
            "deliverables": self.manifest_deliverables,
            "instruction_candidates": extract_deliverable_paths(self.instruction_base),
        },
        indent=2,
    )
    try:
      await self.session.write_file(self.path(".ple_state/manifest.json"), payload)
    except taskbridge.TaskError:
      pass

  async def _init_ple_state(self) -> None:
    """Initializes `.ple_state/`, `.ple_snapshots/`, helpers, and fast library probe."""
    self.session.register_finalizer(self.finalize_deliverables)
    candidates = extract_deliverable_paths(self.instruction_base)
    manifest_init = json.dumps(
        {"deliverables": self.manifest_deliverables, "instruction_candidates": candidates},
        indent=2,
    )
    probe_script = (
        "import importlib, json, os, shutil\n"
        "os.makedirs('.ple_state/tool_outputs', exist_ok=True)\n"
        "os.makedirs('.ple_snapshots/best_valid', exist_ok=True)\n"
        "os.makedirs('.ple_snapshots/best_feasible', exist_ok=True)\n"
        "mods = ['openpyxl','pandas','numpy','scipy','ortools','cvxpy','pyomo',"
        "'ezdxf','ifcopenshell','trimesh','shapely','docx','pypdf','fitz','PIL','matplotlib']\n"
        "bins = ['libreoffice','soffice','pdftoppm','pdftotext','tesseract']\n"
        "avail_mods = [m for m in mods if importlib.util.find_spec(m) is not None]\n"
        "avail_bins = [b for b in bins if shutil.which(b)]\n"
        "print('CAPABILITIES:' + json.dumps({'python_libs': avail_mods, 'bins': avail_bins}))\n"
    )
    try:
      res = await self.session.exec(f"python3 -c {shlex.quote(probe_script)}", 20)
      for line in (res.get("output") or "").splitlines():
        if line.startswith("CAPABILITIES:"):
          caps = json.loads(line.split(":", 1)[1])
          libs = ", ".join(caps.get("python_libs") or []) or "stdlib only"
          bins = ", ".join(caps.get("bins") or []) or "none"
          self.capability_summary = f"- Python libs: {libs}\n- CLI utilities: {bins}"
          break
      await self.session.write_file(self.path(".ple_state/ple_snap.py"), SNAPSHOT_HELPER_PY)
      await self.session.write_file(self.path(".ple_state/render_view.py"), RENDER_VIEW_HELPER_PY)
      await self.session.write_file(self.path(".ple_state/manifest.json"), manifest_init)
      init_scan_py = (
          "import json, os\n"
          "snap = {}\n"
          "for r, ds, fs in os.walk('.'):\n"
          "  ds[:] = [d for d in sorted(ds) if not d.startswith('.') and d != 'ple_tool_outputs']\n"
          "  for fn in sorted(fs):\n"
          "    if fn.startswith('.'): continue\n"
          "    p = os.path.relpath(os.path.join(r, fn), '.').replace('\\\\', '/')\n"
          "    try:\n"
          "      st = os.lstat(p)\n"
          "      snap[p] = [st.st_size, round(st.st_mtime, 3)]\n"
          "    except OSError: pass\n"
          "os.makedirs('.ple_state', exist_ok=True)\n"
          "json.dump(snap, open('.ple_state/initial_files.json', 'w', encoding='utf-8'))\n"
      )
      await self.session.exec(f"python3 -c {shlex.quote(init_scan_py)}", 10)
      for rel, tpl in (
          (".ple_state/precedence.md", "# Document Precedence & Superseding Revisions\n- TBD\n"),
          (".ple_state/facts_register.json", "{}\n"),
          (".ple_state/checklist.json", "[]\n"),
      ):
        try:
          await self.session.read_file(self.path(rel))
        except taskbridge.TaskError:
          await self.session.write_file(self.path(rel), tpl)
    except taskbridge.TaskError:
      pass
    self._refresh_pinned_message()

  async def spill_output(self, text: str, label: str = "tool") -> str:
    """Writes oversized (>30k char) tool outputs to disk and returns metadata + preview."""
    if len(text) <= TOOL_RESULT_CHARS:
      return text
    self.spill_seq += 1
    safe_label = re.sub(r"[^A-Za-z0-9._-]+", "_", label).strip("_")[:48] or "tool"
    fname = f"{self.spill_seq:04d}_{safe_label}.txt"
    spill_path = f"{SPILL_DIR}/{fname}"
    try:
      await self.session.write_file(spill_path, text)
    except taskbridge.TaskError:
      fallback = f"{SPILL_FALLBACK_DIR}/{fname}"
      try:
        await self.session.write_file(self.path(fallback), text)
        spill_path = fallback
      except taskbridge.TaskError:
        return clip(text)
    line_count = text.count("\n") + 1
    header = (
        f"[Full output ({len(text)} chars, {line_count} lines) saved to {spill_path}"
        " — inspect slices via bash/read_file if needed]\n"
    )
    return header + clip(text, TOOL_RESULT_CHARS)

  async def save_snapshot(self, label: str = "best_valid") -> str:
    """Promotes current valid deliverables to `.ple_snapshots/<label>/`."""
    await self._sync_manifest()
    try:
      res = await self.session.exec(
          f"python3 .ple_state/ple_snap.py save {shlex.quote(label)}", 20
      )
      out = (res.get("output") or "").strip()
      self._snapshot_hint = f"{label}: {out[:200]}"
      self._refresh_pinned_message()
      return out
    except taskbridge.TaskError as exc:
      return f"snapshot save failed: {exc}"

  async def finalize_deliverables(self) -> str:
    """Deterministic Finalizer (`FIN`): checks manifest deliverables and restores snapshots if broken."""
    await self._sync_manifest()
    check_py = (
        "import json, os, shutil, zipfile\n"
        "manifest = '.ple_state/manifest.json'\n"
        "items = []\n"
        "if os.path.isfile(manifest):\n"
        "  try: items = json.load(open(manifest)).get('deliverables', [])\n"
        "  except Exception: items = []\n"
        f"items = list(dict.fromkeys([d for d in items if isinstance(d, str)] + {json.dumps(self.written_paths)}))\n"
        "def ok(p):\n"
        "  if not os.path.isfile(p) or os.path.islink(p) or os.path.getsize(p) <= 0: return False\n"
        "  ext = os.path.splitext(p)[1].lower()\n"
        "  try:\n"
        "    if ext == '.json': json.load(open(p, encoding='utf-8'))\n"
        "    elif ext in ('.xlsx','.xlsm','.docx','.zip'):\n"
        "      with zipfile.ZipFile(p) as zf:\n"
        "        ns = set(zf.namelist())\n"
        "        if ext == '.docx' and 'word/document.xml' not in ns: return False\n"
        "        if ext in ('.xlsx','.xlsm') and not any(n.startswith('xl/worksheets/sheet') for n in ns): return False\n"
        "    elif ext == '.pdf':\n"
        "      if not open(p,'rb').read(16).startswith(b'%PDF-'): return False\n"
        "    return True\n"
        "  except Exception: return False\n"
        "restored, missing = [], []\n"
        "for rel in items:\n"
        "  c = rel.lstrip('/')\n"
        "  if c.startswith('app/'): c = c[4:]\n"
        "  if c.startswith('.ple_'): continue\n"
        "  if ok(c): continue\n"
        "  hit = False\n"
        "  for lbl in ('best_feasible', 'best_valid'):\n"
        "    s = os.path.join('.ple_snapshots', lbl, c)\n"
        "    if ok(s):\n"
        "      os.makedirs(os.path.dirname(c) or '.', exist_ok=True)\n"
        "      if os.path.islink(c): os.unlink(c)\n"
        "      shutil.copyfile(s, c)\n"
        "      restored.append(f'{c}<-{lbl}')\n"
        "      hit = True; break\n"
        "  if not hit: missing.append(c)\n"
        "print(json.dumps({'restored': restored, 'missing': missing}))\n"
    )
    try:
      res = await self.session.exec(f"python3 -c {shlex.quote(check_py)}", 10)
      raw = (res.get("output") or "").strip().splitlines()
      info = json.loads(raw[-1]) if raw else {}
      parts = []
      if info.get("restored"):
        parts.append("restored from snapshot: " + ", ".join(info["restored"]))
      if info.get("missing"):
        parts.append("missing/invalid: " + ", ".join(info["missing"]))
      return "; ".join(parts)
    except (taskbridge.TaskError, ValueError, IndexError):
      return ""

  async def _verify_deliverables_gate(self) -> str:
    """Runs deterministic regular-file, open/formula, and verify.py checks in workdir."""
    tracked_list = list(dict.fromkeys(self.written_paths + self.manifest_deliverables))
    paths_json = json.dumps(tracked_list)
    py_check = (
        "import json, os, subprocess, sys, zipfile, xml.etree.ElementTree as ET\n"
        f"tracked = {paths_json}\n"
        "rows, symlinks, format_errors = [], [], []\n"
        "max_deliv_mtime = 0.0\n"
        "ERR_TOKENS = ('#REF!', '#DIV/0!', '#VALUE!', '#NAME?', '#N/A', '#NUM!')\n"
        "def check_format(p):\n"
        "  ext = os.path.splitext(p)[1].lower()\n"
        "  try:\n"
        "    if ext == '.json': json.load(open(p, encoding='utf-8'))\n"
        "    elif ext in ('.xlsx', '.xlsm'):\n"
        "      with zipfile.ZipFile(p) as zf:\n"
        "        names = [n for n in zf.namelist() if n.startswith('xl/worksheets/sheet') and n.endswith('.xml')]\n"
        "        if not names: return f'{p}: xlsx missing worksheets'\n"
        "        for n in names:\n"
        "          root = ET.fromstring(zf.read(n))\n"
        "          for c in root.iter():\n"
        "            if c.tag.endswith('}v') and c.text and c.text.strip() in ERR_TOKENS:\n"
        "              return f'{p}: spreadsheet formula error {c.text.strip()} in {n}'\n"
        "    elif ext == '.docx':\n"
        "      with zipfile.ZipFile(p) as zf:\n"
        "        if 'word/document.xml' not in zf.namelist(): return f'{p}: docx missing word/document.xml'\n"
        "        ET.fromstring(zf.read('word/document.xml'))\n"
        "    elif ext == '.zip':\n"
        "      with zipfile.ZipFile(p) as zf:\n"
        "        if zf.testzip() is not None: return f'{p}: corrupt zip entry'\n"
        "    elif ext == '.pdf':\n"
        "      if not open(p, 'rb').read(16).startswith(b'%PDF-'): return f'{p}: missing %PDF- header'\n"
        "    elif ext == '.ifc':\n"
        "      if 'ISO-10303-21' not in open(p, encoding='utf-8', errors='replace').read(4096): return f'{p}: invalid IFC header'\n"
        "    elif ext == '.dxf':\n"
        "      txt = open(p, encoding='utf-8', errors='replace').read(200000)\n"
        "      if 'SECTION' not in txt and 'EOF' not in txt: return f'{p}: invalid DXF markers'\n"
        "  except Exception as e:\n"
        "    return f'{p}: open check failed ({e})'\n"
        "  return None\n"
        "for root, dirs, files in os.walk('.'):\n"
        "  dirs[:] = [d for d in sorted(dirs) if not d.startswith('.') and d != 'ple_tool_outputs']\n"
        "  for fn in sorted(files):\n"
        "    if fn.startswith('.'): continue\n"
        "    p = os.path.relpath(os.path.join(root, fn), '.')\n"
        "    is_link = os.path.islink(p)\n"
        "    sz = os.path.getsize(p) if os.path.exists(p) else -1\n"
        "    rows.append(f'{p}: {sz}B' + (' [SYMLINK]' if is_link else ' [regular]'))\n"
        "    if is_link:\n"
        "      symlinks.append(p)\n"
        "    elif sz > 0:\n"
        "      max_deliv_mtime = max(max_deliv_mtime, os.path.getmtime(p))\n"
        "      fe = check_format(p)\n"
        "      if fe: format_errors.append(fe)\n"
        "missing = [t for t in tracked if not os.path.isfile(t) or os.path.islink(t) or os.path.getsize(t) == 0]\n"
        "discovered = []\n"
        "if os.path.isfile('.ple_state/initial_files.json'):\n"
        "  try: base_snap = json.load(open('.ple_state/initial_files.json', encoding='utf-8'))\n"
        "  except Exception: base_snap = {}\n"
        "  for r, ds, fs in os.walk('.'):\n"
        "    ds[:] = [d for d in sorted(ds) if not d.startswith('.') and d != 'ple_tool_outputs']\n"
        "    for fn in sorted(fs):\n"
        "      if fn.startswith('.'): continue\n"
        "      p = os.path.relpath(os.path.join(r, fn), '.').replace('\\\\', '/')\n"
        "      if os.path.islink(p) or not os.path.isfile(p) or os.path.getsize(p) <= 0: continue\n"
        "      st = os.lstat(p)\n"
        "      prev = base_snap.get(p)\n"
        "      if prev is None or prev[0] != st.st_size or abs(prev[1] - round(st.st_mtime, 3)) > 0.05:\n"
        "        discovered.append(p)\n"
        "verify_status = 'not_present'\n"
        "verify_out = ''\n"
        "if os.path.isfile('.ple_state/verify.py'):\n"
        "  vm = os.path.getmtime('.ple_state/verify.py')\n"
        "  r = subprocess.run([sys.executable, '.ple_state/verify.py'], capture_output=True, text=True, timeout=30)\n"
        "  verify_out = (r.stdout + r.stderr).strip()[:1500]\n"
        "  verify_status = 'pass' if r.returncode == 0 else f'fail({r.returncode})'\n"
        "  if vm < max_deliv_mtime and r.returncode != 0: verify_status += ':stale'\n"
        "hard_pass = not missing and not symlinks and not format_errors and (verify_status in ('not_present', 'pass'))\n"
        "print('FILES:\\n' + ('\\n'.join(rows[:60]) or '(none)'))\n"
        "print('TRACKED_ISSUES:', json.dumps(missing))\n"
        "print('DISCOVERED_FILES:', json.dumps(discovered))\n"
        "print('SYMLINKS:', json.dumps(symlinks))\n"
        "print('FORMAT_ERRORS:', json.dumps(format_errors))\n"
        "print('VERIFY_PY:', verify_status)\n"
        "if verify_out: print('VERIFY_OUT:', verify_out)\n"
        "print('GATE_PASS:', json.dumps(hard_pass))\n"
    )
    try:
      res = await self.session.exec(f"python3 -c {shlex.quote(py_check)}", 45)
      out = res.get("output") or ""
      passed = False
      for line in out.splitlines():
        if line.startswith("GATE_PASS:"):
          passed = line.split(":", 1)[1].strip() == "true"
        elif line.startswith("DISCOVERED_FILES:"):
          try:
            for dpath in json.loads(line.split(":", 1)[1].strip()):
              self._track_deliverable_path(dpath)
          except ValueError:
            pass
      self._last_gate_passed = passed
      if passed:
        verify_ran = "VERIFY_PY: pass" in out
        await self.save_snapshot("best_feasible" if verify_ran else "best_valid")
      return clip(f"exit code {res['exit_code']}\n{out}", 6000)
    except taskbridge.TaskError as exc:
      self._last_gate_passed = False
      return f"file-system verification probe failed: {exc}"

  async def _attach_image_if_valid(self, label: str, image_path: str) -> str | None:
    try:
      data = await self.session.read_file(self.path(image_path))
      if not data or len(data) > MAX_IMAGE_BYTES:
        return None
      b64 = base64.b64encode(data).decode("ascii")
      self.pending_images.append((label, f"data:image/png;base64,{b64}"))
      return f"visual image rendered ({len(data)} bytes) and attached as user observation"
    except taskbridge.TaskError:
      return None

  async def run(self) -> str:
    """Runs the agent tool-calling loop until the task is complete.

    Returns:
      The final summary message produced by the agent.
    """
    mcp = await self.connect_mcp()
    left = self.session.time_left()
    # time kept for the final summary: FINISH_MARGIN_SEC, or a quarter of a
    # short task's time
    self.finish_margin = (
        FINISH_MARGIN_SEC
        if left is None
        else min(FINISH_MARGIN_SEC, max(left, 0) / 4)
    )
    self.instruction_base = self.session.instruction
    self.manifest_deliverables = []
    self.messages = [
        {
            "role": "system",
            "content": SYSTEM.format(
                workdir=self.session.workdir,
                mcp=mcp,
                minutes=int(left / 60) if left else "unlimited",
            ),
        },
        {"role": "user", "content": self.instruction_base},
    ]
    await self._init_ple_state()
    # head: the text of an answer cut off at the output limit
    nudges, head = 0, ""
    while True:
      left = self.session.time_left()
      if left is not None and left < self.finish_margin:
        return await self.finish("Time is almost up.")
      try:
        reply = await self.complete(head=head)
      except OutOfTime:
        return await self.finish(
            "Time is almost up, and the model is not answering."
        )
      # what it streamed is the answer if the summary call fails too
      except CutOff:
        return await self.finish("Time is almost up.")
      arguments = [parse_arguments(call) for call in reply.calls.values()]
      if reply.text or reply.calls:
        # A turn with neither (its output went to hidden reasoning, or a content
        # filter stopped it) is not sent back: endpoints refuse an assistant
        # message with null content and no tool calls.
        self.messages.append(reply.message())
      text = visible(head + reply.text)
      if text:
        self.session.final_message = text
      if not reply.calls:
        if visible(reply.text) and reply.finish == "length":
          # cut off at the output limit: ask for the rest, and reset the
          # empty-turn count
          nudges, head = 0, head + reply.text
          self.messages.append({
              "role": "user",
              "content": (
                  f"Your reply was cut off at the {self.max_output}-token"
                  " output limit. Continue where it stopped, and put long"
                  " content in files with write_file rather than in a reply."
              ),
          })
          continue
        if visible(reply.text):
          must_check = self.verify_round < VERIFY_PASSES or not self._last_gate_passed
          can_verify = (
              must_check
              and self.gate_retries < MAX_GATE_RETRIES
              and (left is None or left > self.finish_margin + 30)
          )
          if can_verify:
            self.verify_round += 1
            self.effort_tier = "solve"
            fs_report = await self._verify_deliverables_gate()
            if not self._last_gate_passed or self.verify_round <= VERIFY_PASSES:
              if not self._last_gate_passed:
                self.gate_retries += 1
                gate_header = (
                    f"Pre-Exit Verification Gate FAILED (attempt {self.gate_retries}/{MAX_GATE_RETRIES}):"
                )
              else:
                gate_header = (
                    f"Independent Verification Gate (pass {self.verify_round}/{VERIFY_PASSES}):"
                )
              self.messages.append({
                  "role": "user",
                  "content": (
                      f"{gate_header}\n"
                      f"{fs_report}\n\n"
                      "Before finalizing, check: (1) every required deliverable"
                      " exists as a non-empty regular file (never a symlink) at"
                      " its exact path and format with zero spreadsheet formula"
                      " errors (#REF!/#DIV/0!/#VALUE!/#NAME?); (2) all"
                      " calculations, unit conversions, tolerances, and"
                      " .ple_state/verify.py checks pass; (3) if edits broke a"
                      " valid deliverable, restore with `python3"
                      " .ple_state/ple_snap.py restore best_feasible` (or"
                      " `best_valid`). Fix any gap now with tools, or if"
                      " GATE_PASS is true, reply with your verified summary."
                  ),
              })
              nudges, head = 0, ""
              continue
          return text or self.session.final_message
        if nudges >= 2:
          return text or self.session.final_message
        nudges += 1  # only consecutive empty turns end the run
        self.messages.append({
            "role": "user",
            "content": (
                "Continue the task; when it is done, answer with "
                "your summary of the deliverables."
            ),
        })
        continue
      nudges, head = 0, ""
      executed: list[tuple[str, dict[str, Any]]] = []
      stagnation_hints: list[str] = []
      mutated_this_turn = False
      truncated_call_hit = False
      for call, args in zip(reply.calls.values(), arguments):
        if isinstance(args, dict):
          executed.append((call["name"], args))
          result = await self.run_tool(call["name"], args)
          if call["name"] in ("write_file", "edit_file") and not result.startswith("error:"):
            mutated_this_turn = True
          elif call["name"] == "bash" and not self._is_readonly_bash(str(args.get("command", ""))) and result.startswith("exit code 0"):
            mutated_this_turn = True
          err_sig = normalize_error_signature(call["name"], args, result)
          if err_sig:
            self.error_counts[err_sig] = self.error_counts.get(err_sig, 0) + 1
            if self.error_counts[err_sig] >= MAX_REPEAT_FAILURES:
              stagnation_hints.append(
                  f"Repeat-failure guard triggered for `{call['name']}` ({self.error_counts[err_sig]} identical errors). "
                  "Switch strategy: inspect `.ple_state/precedence.md`, use a different library/decomposition, or test a smaller isolated script."
              )
        else:
          result = args
          if reply.finish == "length":
            truncated_call_hit = True
        if reply.finish == "length" and isinstance(args, str):
          result += (
              f" Truncated Tool-Call Guard: your reply hit the {self.max_output}-token"
              " output limit while emitting JSON tool arguments. Write large files in"
              " smaller parts or generate them via a Python script in `bash`."
          )
        self.messages.append(
            {"role": "tool", "tool_call_id": call["id"], "content": result}
        )
      left = self.session.time_left()
      if left is not None and self.messages[-1]["role"] == "tool":
        self.messages[-1]["content"] += f"\n[{int(left // 60)} minutes left]"
      if mutated_this_turn:
        self.turns_since_mutation = 0
        self._last_gate_passed = False
      else:
        self.turns_since_mutation += 1
      if self.turns_since_mutation >= MAX_STAGNATION_TURNS:
        self.turns_since_mutation = 0
        stagnation_hints.append(
            f"Stagnation guard: {MAX_STAGNATION_TURNS} turns elapsed without creating or updating a deliverable file. "
            "Materialize a baseline deliverable at its exact path and checkpoint it with `.ple_state/ple_snap.py save best_valid`."
        )
      if self.pending_images:
        img_parts: list[dict[str, Any]] = [
            {
                "type": "text",
                "text": "Visual inspection render(s): " + ", ".join(lbl for lbl, _ in self.pending_images),
            }
        ]
        for _, data_url in self.pending_images:
          img_parts.append({"type": "image_url", "image_url": {"url": data_url}})
        self.messages.append({"role": "user", "content": img_parts})
        self.pending_images.clear()
      if stagnation_hints or truncated_call_hit:
        notes_msg = "\n".join(stagnation_hints) if stagnation_hints else ""
        if notes_msg:
          self.messages.append({"role": "user", "content": notes_msg})
      self._update_effort_tier(executed)
      if self.prompt_tokens > self.compact_at():
        await self.compact()

  async def finish(self, why: str) -> str:
    """Reserves finalization budget, flushes missing deliverables once, and summarizes without tools.

    Args:
      why: Reason string prepended to the wrap-up prompt.

    Returns:
      The final summary text, falling back to `self.session.final_message`.
    """
    left = self.session.time_left()
    if self.manifest_deliverables or self.written_paths:
      gate_report = await self._verify_deliverables_gate()
      if not self._last_gate_passed and (left is None or left > 25):
        self.messages.append({
            "role": "user",
            "content": (
                f"{why} Deliverable flush required before final wrap-up:\n"
                f"{gate_report}\n"
                "You have one final tool turn to write/fix or restore missing"
                " deliverables (`python3 .ple_state/ple_snap.py restore best_valid`)."
            ),
        })
        try:
          flush_reply = await self.complete(
              tool_choice="auto",
              reserve=0 if left is None else left - max(10, taskbridge.time_share(left, 35)),
              head="",
          )
          if flush_reply.calls:
            self.messages.append(flush_reply.message())
            for call in flush_reply.calls.values():
              args = parse_arguments(call)
              out = await self.run_tool(call["name"], args) if isinstance(args, dict) else args
              self.messages.append({"role": "tool", "tool_call_id": call["id"], "content": out})
            await self.finalize_deliverables()
        except (CutOff, openai.OpenAIError, OutOfTime):
          pass
    self.messages.append({
        "role": "user",
        "content": (
            f"{why} Stop working now and answer with your final "
            "summary: what you delivered, where, and the key results."
        ),
    })
    left = self.session.time_left()
    # Reserve up to FINISH_RESERVE_SEC (60s) for clean wrap-up
    reserve = (
        0 if left is None else left - max(5, taskbridge.time_share(left, FINISH_RESERVE_SEC))
    )
    try:
      text = visible(
          (
              await self.complete(tool_choice="none", reserve=reserve, head="")
          ).text
      )
    except (CutOff, openai.OpenAIError, OutOfTime):
      text = ""
    return text or self.session.final_message

  async def connect_mcp(self) -> str:
    """Connects to the task's MCP servers and registers their tools.

    Exposes a small set of MCP tools directly as OpenAI functions; for larger
    tool sets, lists their names in the system prompt and exposes `mcp_find`
    and `mcp_call`.

    Returns:
      The system-prompt section describing the available MCP tools.
    """
    for spec in self.session.mcp_servers:
      server = MCPServer(self.session, spec)
      try:
        await server.start()
      except (taskbridge.TaskError, RuntimeError, ValueError) as exc:
        await self.session.log(f"MCP server {server.name} unavailable: {exc}")
        continue
      for t in server.tools:
        name = re.sub(r"[^A-Za-z0-9_-]", "_", f"{server.name}__{t['name']}")
        self.mcp[unique_name(name, self.mcp)] = (server, t)
      await self.session.log(
          f"MCP server {server.name}: {len(server.tools)} tools"
      )
    if not self.mcp:
      return ""
    functions = [
        {
            "type": "function",
            "function": {
                "name": name,
                "description": (t.get("description") or t["name"])[:1024],
                "parameters": (
                    {
                        k: v
                        for k, v in (t.get("inputSchema") or {}).items()
                        if k != "$schema"
                    }
                    or {"type": "object", "properties": {}}
                ),
            },
        }
        for name, (_, t) in self.mcp.items()
    ]
    if (
        len(json.dumps(functions)) <= DIRECT_MCP_CHARS
        and len(self.tools) + len(functions) <= MAX_TOOLS
    ):
      self.tools += functions
      return MCP_DIRECT
    self.tools += MCP_TOOLS
    servers: dict[str, list[str]] = {}
    for name, (server, _) in self.mcp.items():
      servers.setdefault(server.name, []).append(name)
    return MCP_CATALOG.format(
        catalog="\n".join(
            f"{s}: {', '.join(names)}" for s, names in servers.items()
        )
    )

  def find_mcp(self, query: str) -> str:
    """Finds MCP tools matching `query` and formats their schemas.

    Returns as many matching tool schemas as fit within `TOOL_RESULT_CHARS`
    (always at least one, without truncating any individual schema).

    Args:
      query: Tool name or search keywords.

    Returns:
      Formatted descriptions and JSON parameter schemas of matching tools.
    """
    words = [w for w in re.split(r"[^a-z0-9]+", query.lower()) if w]

    def score(item):
      name, (_, t) = item
      text = f"{name} {t.get('description') or ''}".lower()
      return (
          (query == name) * 100
          + sum(w in name.lower() for w in words) * 3
          + sum(w in text for w in words)
      )

    best = [
        item
        for item in sorted(self.mcp.items(), key=score, reverse=True)[:8]
        if score(item) > 0
    ]
    if not best:
      return (
          f"no tool matches {query!r}; the names are listed in the system"
          " prompt"
      )
    found = [
        f"{name}: {(t.get('description') or '')[:400]}\nparameters:"
        f" {json.dumps(t.get('inputSchema') or {})}"
        for name, (_, t) in best
    ]
    while len(found) > 1 and len("\n\n".join(found)) > TOOL_RESULT_CHARS:
      found.pop()
    return "\n\n".join(found)

  async def complete(
      self,
      tool_choice: str = "auto",
      reserve: float | None = None,
      head: str | None = None,
  ) -> Reply:
    """Streams one model completion with retries and context-limit recovery.

    Stops streaming `reserve` seconds before the task deadline. Automatically
    adapts token limit parameters, shrinks output ceilings, or compacts the
    conversation when the endpoint reports a context-length error.

    Args:
      tool_choice: OpenAI `tool_choice` value (`"auto"` or `"none"`).
      reserve: Seconds before the task deadline at which to cut off the call.
      head: Prefix text from a prior length-truncated reply, if continuing.

    Returns:
      The completed `Reply` object.

    Raises:
      OutOfTime: If a transient error occurs and there is not enough time left
        to wait and retry.
      CutOff: If the response is still streaming when `reserve` is reached.
      openai.APIError: If a non-retryable API error occurs or retries are
        exhausted.
      StreamCut: If every stream, retries included, ends without a finish
        reason.
    """
    reserve = self.finish_margin if reserve is None else reserve
    waits = iter(RETRY_WAITS)
    while True:
      try:
        reply = await self.stream(self.messages, tool_choice, reserve, head)
        if reply.finish is None:
          raise StreamCut("the stream ended without a finish reason")
        await self.record(reply)
        return reply
      except openai.APIStatusError as exc:
        if exc.status_code == 400 and await self.remedy(str(exc)):
          continue
        if not (exc.status_code in (408, 409, 429) or exc.status_code >= 500):
          raise
        failure = exc
      except StreamBadRequest as exc:
        if await self.remedy(str(exc)):
          continue
        raise
      # a connection error, a timeout, or a stream that errored or ended early
      except (openai.APIError, StreamCut) as exc:
        failure = exc
      wait = next(waits, None)
      if wait is None:
        raise failure
      left = self.session.time_left()
      if left is not None and left - wait < reserve:
        await self.session.log(
            f"model call failed ({str(failure)[:300]}); no time left to wait"
            f" {wait}s"
        )
        raise OutOfTime(str(failure)[:300]) from failure
      await self.session.log(
          f"model call failed ({str(failure)[:300]}); again in {wait}s"
      )
      await asyncio.sleep(wait)

  async def remedy(self, error: str) -> bool:
    """Adjusts request parameters for the next call after a bad request.

    Args:
      error: The error message returned by a 400 response or stream failure.

    Returns:
      True if the request parameters were adjusted and the call can be retried.
    """
    if CONTEXT_FULL.search(error):
      # The conversation does not fit. Try in this order:
      # 1. fewer output tokens, when the error shows that alone makes room
      #    (restored as the prompt shrinks);
      # 2. compact() what the model has already read;
      # 3. fewer output tokens anyway, when the error did not give the
      #    prompt's size;
      # 4. cut_unread(), the tool results the model has not read yet.
      sent, measured = self.max_output, self.learn_context(error)
      if (
          measured
          and self.room() >= MIN_OUTPUT
          and self.output_limit() < sent
      ):
        return True
      return bool(
          await self.compact(force=True)
          or (not measured and self.output_limit() < sent)
          or self.cut_unread()
      )
    return (
        self.use_responses(error)
        or self.use_max_tokens(error)
        or self.drop_effort(error)
        or self.shrink_output(error)
    )

  def use_responses(self, error: str) -> bool:
    """Switches to the Responses API if a Chat Completions 400 points there.

    Args:
      error: Error message string from a 400 `APIStatusError`.

    Returns:
      `True` if calls now go to the Responses API.
    """
    if self.responses or not RESPONSES_ONLY.search(error):
      return False
    self.responses = True
    return True

  def use_max_tokens(self, error: str) -> bool:
    """Switches to `max_tokens` if `error` rejects `max_completion_tokens`.

    Args:
      error: Error message string from a 400 `APIStatusError`.

    Returns:
      `True` if the token limit parameter was switched to `max_tokens`.
    """
    if (
        self.token_limit != "max_completion_tokens"
        or "max_completion_tokens" not in error
        or not UNSUPPORTED.search(error)
    ):
      return False
    self.token_limit = "max_tokens"
    return True

  def drop_effort(self, error: str) -> bool:
    """Adjusts or drops `reasoning_effort` once an endpoint refuses it.

    If dynamic effort routing sent an explore level (`medium`/`low`) that the
    endpoint rejected, first locks to `EFFORT`; otherwise stops sending
    `reasoning_effort` altogether.

    Args:
      error: Error message string from a 400 `APIStatusError`.

    Returns:
      `True` if `reasoning_effort` settings were changed for retry.
    """
    if not self.effort or not re.search(r"reasoning[._]effort", error):
      return False
    if self.dynamic_effort and self.effort_tier == "explore":
      self.dynamic_effort = False
      self.effort_tier = "solve"
      return True
    self.effort = {}
    return True

  def shrink_output(self, error: str) -> bool:
    """Lowers `output_ceiling` when `error` indicates a smaller output limit.

    Args:
      error: Error message string from a 400 `APIStatusError`.

    Returns:
      `True` if `output_ceiling` was reduced, else `False`.
    """
    if UNSUPPORTED.search(error):
      return False
    limit = re.search(r"(\d+)\s*\(exclusive\)", error)
    stated = re.search(
        r"at most (\d+)|(\d+), which is the maximum|maximum (?:allowed"
        r" )?(?:number of )?(?:output|"
        r"completion) tokens (?:is |of )?(\d+)",
        error,
        re.I,
    )
    if limit:
      new = int(limit.group(1)) - 1
    elif stated:
      new = int(next(g for g in stated.groups() if g))
    elif re.search(
        r"max_?(completion_)?tokens|maxOutputTokens|output tokens", error, re.I
    ):
      new = self.max_output // 2
    else:
      return False
    if new >= self.max_output or new < MIN_OUTPUT:
      return False
    self.output_ceiling = new
    return True

  def learn_context(self, error: str) -> bool:
    """Extracts context window and prompt token counts from `error`.

    Args:
      error: Error message string from a context-length `APIStatusError`.

    Returns:
      `True` if both `context_window` and `prompt_tokens` are now known.
    """
    window, prompt = WINDOW_RE.search(error), PROMPT_RE.search(error)
    if window:
      self.context_window = int(next(g for g in window.groups() if g))
    if prompt:
      self.prompt_tokens = int(next(g for g in prompt.groups() if g))
    return bool(prompt and self.context_window)

  def room(self) -> int | None:
    """Returns remaining output token capacity in the known context window.

    Returns:
      Available tokens beside the prompt, or `None` if the window size is
      unknown.
    """
    return (
        self.context_window - self.prompt_tokens - CONTEXT_MARGIN
        if self.context_window
        else None
    )

  def output_limit(self) -> int:
    """Computes the max output tokens to request on the next completion call.

    Returns:
      `output_ceiling`, clamped down to `room()` when known (never below
      `MIN_OUTPUT`).
    """
    room = self.room()
    return (
        self.output_ceiling
        if room is None
        else max(MIN_OUTPUT, min(self.output_ceiling, room))
    )

  def compact_at(self) -> int:
    """Returns the prompt token threshold at which to trigger compaction.

    Returns:
      `COMPACT_AT_TOKENS`, or a lower threshold when the known context window
      requires more room for output.
    """
    if not self.context_window:
      return COMPACT_AT_TOKENS
    room = min(self.output_ceiling, self.context_window // 2)
    return max(
        self.context_window // 4,
        min(COMPACT_AT_TOKENS, self.context_window - room - CONTEXT_MARGIN),
    )

  def estimate_prompt_tokens(self) -> int:
    """Estimates prompt token count at four JSON characters per token.

    Skips `output_items`, which repeat a Responses API turn's text and calls
    plus encrypted reasoning whose length does not track its token count.

    Returns:
      Estimated number of tokens in `self.messages`.
    """
    return (
        sum(
            len(json.dumps({k: v for k, v in m.items() if k != "output_items"}))
            for m in self.messages
        )
        // 4
    )

  async def stream(
      self,
      messages: list[dict[str, Any]],
      tool_choice: str,
      reserve: float,
      head: str | None = None,
  ) -> Reply:
    """Streams a single chat completion call up to `reserve` seconds before end.

    If `head` is provided and the stream is cut off or cancelled, updates
    `self.session.final_message` with `visible(head + reply.text)`.

    Args:
      messages: Conversation message list to send.
      tool_choice: OpenAI `tool_choice` setting (`"auto"` or `"none"`).
      reserve: Seconds to hold back before the session deadline.
      head: Prefix text from an earlier truncated response, or `None`.

    Returns:
      The accumulated `Reply` instance.

    Raises:
      CutOff: If the stream times out at `left - reserve`.
      asyncio.CancelledError: If the task is cancelled during streaming.
    """
    left = self.session.time_left()
    self.max_output = self.output_limit()
    reply = Reply()

    async def read():
      if self.responses:
        await self.respond(reply, messages, tool_choice)
        return
      stream = await client.chat.completions.create(
          model=MODEL,
          messages=marked(messages),
          tools=self.tools,
          tool_choice=tool_choice,
          stream=True,
          stream_options={"include_usage": True},
          **self.active_effort(tool_choice),
          **{self.token_limit: self.max_output},
      )
      async for chunk in stream:
        reply.usage = chunk.usage or reply.usage
        if not chunk.choices:
          continue
        delta = chunk.choices[0].delta
        reply.finish = chunk.choices[0].finish_reason or reply.finish
        reply.text += delta.content or ""
        reply.reasoning += (
            getattr(delta, "reasoning_content", None)
            or getattr(delta, "reasoning", None)
            or ""
        )
        reply.extra = merged(reply.extra, extra_fields(delta, DELTA_FIELDS))
        for part in delta.tool_calls or []:
          reply.add_call(part)

    try:
      await asyncio.wait_for(read(), None if left is None else left - reserve)
    except (asyncio.TimeoutError, asyncio.CancelledError) as exc:
      if head is not None:
        self.session.final_message = (
            visible(head + reply.text) or self.session.final_message
        )
      if isinstance(exc, asyncio.CancelledError):
        raise
      raise CutOff() from None
    except openai.APIError as exc:
      # the SDK raises an error sent inside a chat stream as an APIError
      said = {
          "message": getattr(exc, "message", None) or str(exc),
          "type": getattr(exc, "type", None),
          "code": getattr(exc, "code", None),
      }
      if isinstance(exc, openai.APIStatusError) or isinstance(
          stream_error(said), StreamCut
      ):
        raise
      raise StreamBadRequest(said["message"]) from exc
    for n, call in reply.calls.items():
      call["id"] = call["id"] or f"call_{n}_{len(self.messages)}"
      # some open models leak chat-template tokens into it
      call["name"] = call["name"].split("<|")[0].strip()
    return reply

  async def respond(
      self, reply: Reply, messages: list[dict[str, Any]], tool_choice: str
  ) -> None:
    """Streams a single Responses API call into `reply`.

    Keeps the conversation in Chat Completions format and converts it on each
    call via `response_input`. Because `store=False`, each response's output
    items (including encrypted reasoning) are saved and echoed back on
    subsequent turns. If the stream ends before `response.completed` or
    `response.incomplete`, `reply.finish` remains `None` so the call is retried.

    Args:
      reply: The `Reply` to populate as events arrive.
      messages: Conversation message list to send.
      tool_choice: `"auto"` or `"none"`.

    Raises:
      StreamCut: If the stream reports a transient error.
      StreamBadRequest: If the stream reports a non-retryable bad request.
    """
    effort = self.active_effort(tool_choice).get("reasoning_effort")
    stream = await client.responses.create(
        model=MODEL,
        input=response_input(messages),
        tools=[
            {"type": "function", **t["function"], "strict": False}
            for t in self.tools
        ],
        tool_choice=tool_choice,
        stream=True,
        store=False,
        include=["reasoning.encrypted_content"],
        max_output_tokens=self.max_output,
        **({"reasoning": {"effort": effort}} if effort else {}),
    )
    async for event in stream:
      kind = getattr(event, "type", "")
      if kind == "response.output_text.delta":
        reply.text += event.delta or ""
      elif kind in ("error", "response.failed"):
        raise stream_error(
            getattr(getattr(event, "response", None), "error", None) or event
        )
      elif kind in ("response.completed", "response.incomplete"):
        done = event.response
        items = [i.model_dump(exclude_none=True) for i in done.output or []]
        reply.extra = {"output_items": items}
        reply.text = "".join(
            part.get("text", "")
            for item in items
            if item.get("type") == "message"
            for part in item.get("content") or []
            if part.get("type") == "output_text"
        )
        for item in items:
          if item.get("type") == "function_call":
            reply.calls[len(reply.calls)] = {
                "id": item.get("call_id") or "",
                "name": item.get("name") or "",
                "arguments": item.get("arguments") or "",
                "extra": {},
                "function_extra": {},
            }
        reply.usage = chat_usage(done.usage)
        reason = getattr(done.incomplete_details, "reason", None)
        if kind == "response.completed":
          reply.finish = "tool_calls" if reply.calls else "stop"
        else:
          reply.finish = reason if reason == "content_filter" else "length"

  async def record(self, reply: Reply) -> None:
    """Updates `prompt_tokens` from `reply` and reports token usage.

    Args:
      reply: Completed `Reply` from `stream()`.
    """
    if reply.usage is None:
      self.prompt_tokens = self.estimate_prompt_tokens()
      return
    self.prompt_tokens = reply.usage.prompt_tokens or 0
    await self.report(reply)

  async def report(self, reply: Reply) -> None:
    """Reports token usage from `reply` to the evaluator session if present.

    Args:
      reply: Completed `Reply` whose `usage` should be reported.
    """
    usage = reply.usage
    if usage is None:
      return
    cached = (
        getattr(
            getattr(usage, "prompt_tokens_details", None), "cached_tokens", 0
        )
        or 0
    )
    await self.session.usage(
        MODEL, usage.prompt_tokens or 0, usage.completion_tokens or 0, cached
    )

  async def run_tool(self, name: str, args: dict[str, Any]) -> str:
    """Dispatches a tool call by `name` and returns zero-loss spilled/clipped text output."""
    await self.session.log(f"{name} {json.dumps(args)[:400]}")
    try:
      if name == "mcp_call":
        name = str(args.get("tool") or "").strip()
        raw_call_args = args.get("arguments")
        if raw_call_args is None:
          args = {}
        elif isinstance(raw_call_args, str):
          args = json.loads(raw_call_args or "{}")
        else:
          args = raw_call_args
        if not isinstance(args, dict):
          return "error: mcp_call arguments must be a JSON object"
        if name not in self.mcp:
          return f"error: no tool named {name!r}; use mcp_find"
      if name in self.mcp:
        server, t = self.mcp[name]
        return await self.spill_output(await server.call(t["name"], args), f"mcp_{name}")
      if name == "mcp_find":
        return self.find_mcp(str(args.get("query", "")))
      handler = {
          "bash": self.bash,
          "read_file": self.read_file,
          "write_file": self.write_file,
          "edit_file": self.edit_file,
          "inspect_artifact": self.inspect_artifact,
          "pin_state": self.pin_state,
      }.get(name)
      if not handler:
        return f"error: there is no tool named {name}"
      raw_out = await handler(**args)
      for img_match in re.finditer(r"\[IMAGE_ARTIFACT:([^\]]+)\]", raw_out or ""):
        img_path = img_match.group(1).strip()
        await self._attach_image_if_valid(img_path, img_path)
      return await self.spill_output(raw_out, name)
    except taskbridge.TaskError as exc:
      return f"error: {exc}"
    except (
        AttributeError,
        KeyError,
        TypeError,
        ValueError,
        RuntimeError,
    ) as exc:
      return f"error: {type(exc).__name__}: {exc}"

  def path(self, path: str) -> str:
    """Resolves `path` relative to `self.session.workdir` if not absolute.

    Args:
      path: Absolute or workdir-relative file path.

    Returns:
      The resolved container path string.
    """
    return (
        path
        if path.startswith("/")
        else posixpath.join(self.session.workdir, path)
    )

  async def bash(self, command: str, timeout_sec: int = 120) -> str:
    """Executes `command` with bash in the task container.

    Args:
      command: Shell command string to run.
      timeout_sec: Timeout in seconds, cut to end before the time kept for the
        final summary.

    Returns:
      Formatted exit code and command output string.
    """
    cap = int(self.session.limits.get("exec_timeout_sec") or 600)
    left = self.session.time_left()
    if left is not None:
      cap = min(cap, max(1, int(left - self.finish_margin)))
    result = await self.session.exec(
        command, taskbridge.positive_int(timeout_sec, 120, cap)
    )
    note = " (timed out)" if result.get("timed_out") else ""
    return (
        "exit code"
        f" {result['exit_code']}{note}\n{result['output'] or '(no output)'}"
    )

  async def read_file(self, path: str) -> str:
    """Reads a UTF-8 text file from `path` in the task container.

    Args:
      path: File path inside the task container.

    Returns:
      Decoded file contents, or a notice if the file is binary or empty.
    """
    data = await self.session.read_file(self.path(path))
    if b"\0" in data[:8192]:
      return (
          f"{path} is a binary file ({len(data)} bytes); call"
          " inspect_artifact(path=...) or bash (python3, pdftotext, unzip -l)"
      )
    return data.decode("utf-8", "replace") or "(empty file)"

  async def write_file(
      self, path: str, content: str, append: bool = False
  ) -> str:
    """Writes or appends `content` to `path` in the task container.

    Args:
      path: Destination file path inside the task container.
      content: Text content to write.
      append: Whether to append to the file instead of overwriting.

    Returns:
      Confirmation string with the resulting file size in bytes.
    """
    ext = posixpath.splitext(path.lower())[1]
    if ext in {
        ".docx",
        ".xlsx",
        ".xlsm",
        ".xls",
        ".pdf",
        ".zip",
        ".png",
        ".jpg",
        ".jpeg",
        ".dwg",
        ".bin",
    }:
      return (
          f"error: write_file writes UTF-8 text only and cannot create binary {ext} "
          f"files ({path}). Generate {path} via python3 in bash (using python-docx/"
          "openpyxl or zipfile + xml.etree.ElementTree) and verify with inspect_artifact."
      )
    size = await self.session.write_file(
        self.path(path), content, append=bool(append)
    )
    self._track_deliverable_path(path)
    await self._sync_manifest()
    return f"{path} now holds {size} bytes"

  async def edit_file(
      self, path: str, old_text: str, new_text: str, replace_all: bool = False
  ) -> str:
    """Replaces `old_text` with `new_text` in `path` inside the task container.

    Args:
      path: Target file path inside the task container.
      old_text: Substring to search for.
      new_text: Replacement string.
      replace_all: Whether to replace all occurrences instead of requiring one.

    Returns:
      Confirmation string or an error message if `old_text` is missing or
      ambiguous.
    """
    text = (await self.session.read_file(self.path(path))).decode("utf-8")
    count = text.count(old_text) if old_text else 0
    if count == 0:
      return f"error: old_text was not found in {path}"
    if count > 1 and not replace_all:
      return (
          f"error: old_text occurs {count} times in {path}; add context to make"
          " it unique, or set replace_all"
      )
    await self.session.write_file(
        self.path(path),
        text.replace(old_text, new_text, -1 if replace_all else 1),
    )
    self._track_deliverable_path(path)
    await self._sync_manifest()
    return f"replaced {count if replace_all else 1} occurrence(s) in {path}"

  async def pin_state(
      self,
      objective: str = "",
      task_type: str = "",
      units_and_codes: str = "",
      parameters: str = "",
      deliverables: str = "",
      decisions: str = "",
      precedence: str = "",
      facts_register: str = "",
      checklist: str = "",
  ) -> str:
    """Pins engineering state into `self.messages[1]` and `.ple_state/` outside compaction."""
    updates = {
        "objective": objective,
        "task_type": task_type,
        "units_and_codes": units_and_codes,
        "parameters": parameters,
        "deliverables": deliverables,
        "decisions": decisions,
        "precedence": precedence,
        "facts_register": facts_register,
        "checklist": checklist,
    }
    for key, val in updates.items():
      if isinstance(val, str) and val.strip():
        self.pinned_state[key] = val.strip()
    if deliverables.strip():
      for item in re.split(r"[\n,;]+", deliverables):
        c = self._normalize_rel_path(item)
        if c and c not in self.manifest_deliverables:
          self.manifest_deliverables.append(c)
    try:
      if precedence.strip():
        await self.session.write_file(self.path(".ple_state/precedence.md"), precedence.strip() + "\n")
      if facts_register.strip():
        await self.session.write_file(self.path(".ple_state/facts_register.json"), facts_register.strip() + "\n")
      if checklist.strip():
        await self.session.write_file(self.path(".ple_state/checklist.json"), checklist.strip() + "\n")
      await self._sync_manifest()
    except taskbridge.TaskError:
      pass
    self._refresh_pinned_message()
    return (
        "pinned engineering state updated ("
        + ", ".join(self.pinned_state.keys())
        + ")"
    )

  async def inspect_artifact(
      self, path: str, max_pages: int = 10, max_rows: int = 25, render_visual: bool = False
  ) -> str:
    """Inspects spreadsheets, CAD/BIM, PDFs, documents, and images cleanly."""
    ext = posixpath.splitext(path.lower())[1]
    max_pages = max(1, min(int(max_pages or 10), 40))
    max_rows = max(1, min(int(max_rows or 25), 100))
    resolved = self.path(path)
    if render_visual:
      try:
        r = await self.session.exec(f"python3 .ple_state/render_view.py {shlex.quote(resolved)} 1", 30)
        m = re.search(r"\[IMAGE_ARTIFACT:([^\]]+)\]", r.get("output") or "")
        if m:
          await self._attach_image_if_valid(path, m.group(1).strip())
      except taskbridge.TaskError:
        pass
    if ext == ".pdf" or ext in {".png", ".jpg", ".jpeg", ".tif", ".tiff", ".bmp"}:
      qpath = shlex.quote(resolved)
      if ext == ".pdf":
        cmd = (
            f"if command -v pdfinfo >/dev/null 2>&1; then pdfinfo {qpath} | head"
            " -n 20; fi; "
            f"if command -v pdftotext >/dev/null 2>&1; then pdftotext -layout -f"
            f" 1 -l {max_pages} {qpath} -; "
            "else python3 -c "
            + shlex.quote(
                f"import sys; p={resolved!r}\n"
                "for mod in ('pypdf', 'PyPDF2', 'fitz', 'pdfplumber'):\n"
                "  try:\n"
                "    m = __import__(mod)\n"
                "    if mod in ('pypdf', 'PyPDF2'):\n"
                "      r = m.PdfReader(p)\n"
                "      print(f'pages={len(r.pages)}')\n"
                f"      for i, pg in enumerate(r.pages[:{max_pages}], 1): print(f'--- PAGE {{i}} ---\\n' + (pg.extract_text() or ''))\n"
                "    elif mod == 'fitz':\n"
                "      doc = m.open(p); print(f'pages={len(doc)}')\n"
                f"      for i in range(min(len(doc), {max_pages})): print(f'--- PAGE {{i+1}} ---\\n' + doc[i].get_text())\n"
                "    elif mod == 'pdfplumber':\n"
                "      with m.open(p) as doc:\n"
                "        print(f'pages={len(doc.pages)}')\n"
                f"        for i, pg in enumerate(doc.pages[:{max_pages}], 1): print(f'--- PAGE {{i}} ---\\n' + (pg.extract_text() or ''))\n"
                "    sys.exit(0)\n"
                "  except Exception:\n"
                "    pass\n"
                "print('PDF text tools unavailable; inspect raw bytes or render with render_visual=true.')"
            )
            + "; fi"
        )
      else:
        cmd = (
            f"file {qpath} 2>/dev/null || true; "
            f"if command -v identify >/dev/null 2>&1; then identify {qpath}; fi; "
            f"if command -v tesseract >/dev/null 2>&1; then tesseract {qpath} stdout 2>/dev/null; "
            "else python3 -c "
            + shlex.quote(
                f"p={resolved!r}\n"
                "try:\n"
                "  from PIL import Image\n"
                "  im = Image.open(p)\n"
                "  print(f'image format={im.format} size={im.size} mode={im.mode}')\n"
                "except Exception as exc:\n"
                "  print(f'image inspect note: {exc}')\n"
            )
            + "; fi"
        )
      res = await self.session.exec(cmd, 60)
      return f"exit code {res['exit_code']}\n{res['output'] or '(no output)'}"

    data = await self.session.read_file(resolved)
    if ext in {".xlsx", ".xlsm"}:
      return self._summarize_xlsx(path, data, max_rows)
    if ext == ".docx":
      return self._summarize_docx(path, data, max_rows)
    if ext == ".zip":
      return self._summarize_zip(path, data)
    if ext == ".dxf":
      return self._summarize_dxf(path, data.decode("utf-8", "replace"))
    if ext == ".ifc":
      return self._summarize_ifc(path, data.decode("utf-8", "replace"))
    if ext in {".csv", ".tsv"}:
      return self._summarize_csv(
          path, data.decode("utf-8", "replace"), "\t" if ext == ".tsv" else ",", max_rows
      )
    if ext == ".json":
      return self._summarize_json(path, data.decode("utf-8", "replace"))
    if b"\0" in data[:8192]:
      return f"{path}: binary file ({len(data)} bytes); inspect via bash."
    return data.decode("utf-8", "replace") or "(empty file)"

  @staticmethod
  def _summarize_xlsx(path: str, data: bytes, max_rows: int) -> str:
    try:
      with zipfile.ZipFile(io.BytesIO(data)) as zf:
        shared: list[str] = []
        if "xl/sharedStrings.xml" in zf.namelist():
          root = ET.fromstring(zf.read("xl/sharedStrings.xml"))
          shared = [
              "".join(t.text or "" for t in si.iter() if t.tag.endswith("}t"))
              for si in root
              if si.tag.endswith("}si")
          ]
        sheets: list[tuple[str, str]] = []
        if "xl/workbook.xml" in zf.namelist():
          wb = ET.fromstring(zf.read("xl/workbook.xml"))
          rels: dict[str, str] = {}
          if "xl/_rels/workbook.xml.rels" in zf.namelist():
            rel_root = ET.fromstring(zf.read("xl/_rels/workbook.xml.rels"))
            for rel in rel_root:
              rid = rel.attrib.get("Id", "")
              target = rel.attrib.get("Target", "").lstrip("/")
              if target and not target.startswith("xl/"):
                target = "xl/" + target
              rels[rid] = target
          for elem in wb.iter():
            if elem.tag.endswith("}sheet"):
              sname = elem.attrib.get("name", "Sheet")
              rid = next(
                  (v for k, v in elem.attrib.items() if k.endswith("}id") or k == "r:id"),
                  "",
              )
              target = rels.get(rid, "")
              if target in zf.namelist():
                sheets.append((sname, target))
        if not sheets:
          sheets = [
              (n, n)
              for n in sorted(zf.namelist())
              if n.startswith("xl/worksheets/sheet") and n.endswith(".xml")
          ]
        out = [f"XLSX {path} ({len(data)} bytes, {len(sheets)} sheet(s)):"]
        for sname, spath in sheets[:12]:
          sroot = ET.fromstring(zf.read(spath))
          out.append(f"\n=== Sheet: {sname} ({spath}) ===")
          row_count = 0
          for row in sroot.iter():
            if not row.tag.endswith("}row"):
              continue
            row_count += 1
            if row_count > max_rows:
              continue
            cells: list[str] = []
            for c in row:
              if not c.tag.endswith("}c"):
                continue
              ref = c.attrib.get("r", "")
              ctype = c.attrib.get("t", "")
              val = ""
              formula = ""
              for child in c:
                if child.tag.endswith("}f") and child.text:
                  formula = f"={child.text}"
                elif child.tag.endswith("}v") and child.text is not None:
                  val = child.text
                elif child.tag.endswith("}is"):
                  val = "".join(t.text or "" for t in child.iter() if t.tag.endswith("}t"))
              if ctype == "s" and val.isdigit() and int(val) < len(shared):
                val = shared[int(val)]
              rendered = f"{val} ({formula})" if formula else val
              if rendered:
                cells.append(f"{ref}:{rendered}")
            if cells:
              out.append(" | ".join(cells))
          out.append(f"[total rows in XML: {row_count}]")
        return "\n".join(out)
    except Exception as exc:
      return f"error summarizing xlsx {path}: {exc}"

  @staticmethod
  def _summarize_docx(path: str, data: bytes, max_rows: int) -> str:
    try:
      with zipfile.ZipFile(io.BytesIO(data)) as zf:
        if "word/document.xml" not in zf.namelist():
          return f"DOCX {path}: missing word/document.xml"
        root = ET.fromstring(zf.read("word/document.xml"))
        paras = [
            "".join(t.text or "" for t in p.iter() if t.tag.endswith("}t")).strip()
            for p in root.iter()
            if p.tag.endswith("}p")
        ]
        paras = [p for p in paras if p]
        return f"DOCX {path} ({len(paras)} non-empty paragraphs):\n" + "\n".join(
            paras[: max_rows * 4]
        )
    except Exception as exc:
      return f"error summarizing docx {path}: {exc}"

  @staticmethod
  def _summarize_zip(path: str, data: bytes) -> str:
    try:
      with zipfile.ZipFile(io.BytesIO(data)) as zf:
        infos = zf.infolist()
        lines = [f"ZIP {path} ({len(infos)} entries):"] + [
            f"- {i.filename} ({i.file_size} bytes)" for i in infos[:120]
        ]
        return "\n".join(lines)
    except Exception as exc:
      return f"error summarizing zip {path}: {exc}"

  @staticmethod
  def _summarize_dxf(path: str, text: str) -> str:
    lines = [ln.strip() for ln in text.splitlines()]
    layers: list[str] = []
    texts: list[str] = []
    counts: dict[str, int] = {}
    insunits = "unknown"
    in_entities = False
    i = 0
    while i + 1 < len(lines):
      code, val = lines[i], lines[i + 1]
      if code == "2" and val == "ENTITIES":
        in_entities = True
      elif code == "0" and val == "ENDSEC" and in_entities:
        in_entities = False
      elif code == "9" and val == "$INSUNITS" and i + 3 < len(lines):
        insunits = lines[i + 3]
      elif code == "0" and val == "LAYER" and i + 5 < len(lines):
        for j in range(i + 2, min(i + 16, len(lines) - 1), 2):
          if lines[j] == "2" and lines[j + 1] not in layers:
            layers.append(lines[j + 1])
            break
      elif in_entities and code == "0":
        counts[val] = counts.get(val, 0) + 1
      elif in_entities and code in ("1", "304") and val and len(texts) < 60:
        texts.append(val)
      i += 2
    return (
        f"DXF {path}: $INSUNITS={insunits}, layers({len(layers)})={layers[:25]}, "
        f"entities={counts}\nSample callouts/text:\n" + "\n".join(f"- {t}" for t in texts)
    )

  @staticmethod
  def _summarize_ifc(path: str, text: str) -> str:
    counts: dict[str, int] = {}
    samples: list[str] = []
    for raw in text.splitlines():
      s = raw.strip()
      if s.startswith("FILE_SCHEMA") or s.startswith("FILE_NAME"):
        samples.append(s[:200])
      m = re.match(r"#\d+\s*=\s*(IFC[A-Z0-9_]+)\((.*)\);", s)
      if m:
        ent = m.group(1)
        counts[ent] = counts.get(ent, 0) + 1
        if ent in {"IFCPROJECT", "IFCBUILDING", "IFCUNITASSIGNMENT", "IFCSIUNIT"} and len(samples) < 30:
          samples.append(f"{ent}: {m.group(2)[:180]}")
    top = sorted(counts.items(), key=lambda kv: kv[1], reverse=True)[:25]
    return (
        f"IFC {path}: top entities={dict(top)}\nMetadata & units:\n"
        + "\n".join(f"- {s}" for s in samples)
    )

  @staticmethod
  def _summarize_csv(path: str, text: str, delimiter: str, max_rows: int) -> str:
    rows = list(csv.reader(io.StringIO(text), delimiter=delimiter))
    if not rows:
      return f"CSV {path}: (empty)"
    out = [f"Tabular {path} ({len(rows)} rows, {len(rows[0])} cols):"]
    for idx, row in enumerate(rows[: max_rows + 1]):
      out.append(f"r{idx}: " + " | ".join(row[:20]))
    return "\n".join(out)

  @staticmethod
  def _summarize_json(path: str, text: str) -> str:
    try:
      obj = json.loads(text)
    except ValueError as exc:
      return f"JSON {path} parse error: {exc}\n{text[:2000]}"
    if isinstance(obj, dict):
      keys = list(obj.keys())
      return f"JSON object {path} ({len(keys)} keys: {keys[:30]}):\n{json.dumps(obj, indent=2)[:8000]}"
    if isinstance(obj, list):
      return f"JSON array {path} (len={len(obj)}):\n{json.dumps(obj[:10], indent=2)[:8000]}"
    return f"JSON scalar {path}: {obj!r}"

  def unread(self) -> list[dict[str, Any]]:
    """Returns tool result messages appended after the last assistant turn.

    Returns:
      List of unread `"tool"` role message dictionaries.
    """
    last = max(
        (n for n, m in enumerate(self.messages) if m["role"] == "assistant"),
        default=0,
    )
    return [m for m in self.messages[last:] if m["role"] == "tool"]

  async def compact(self, force: bool = False) -> bool:
    """Compacts conversation history without modifying unread tool results.

    First truncates older read tool outputs (keeping `KEEP_RECENT_RESULTS`
    unless `force` is `True`). If that is insufficient, summarizes older turns
    via a model call. Claude's thinking blocks stay on the kept turns: a block's
    signature does not depend on the turns before it, and Claude refuses a tool
    loop whose newest turn lost its block.

    Args:
      force: Whether compaction was triggered by a context-full error.

    Returns:
      `True` if any tool results were truncated or turns were summarized.
    """
    # Prune multimodal image_url blocks older than IMAGE_PRUNE_TURNS assistant turns
    assistant_idxs = [n for n, m in enumerate(self.messages) if m["role"] == "assistant"]
    cutoff_idx = assistant_idxs[-IMAGE_PRUNE_TURNS] if len(assistant_idxs) > IMAGE_PRUNE_TURNS else 2
    pruned_imgs = 0
    for idx in range(2, min(cutoff_idx, len(self.messages))):
      m = self.messages[idx]
      if m["role"] == "user" and isinstance(m.get("content"), list):
        new_parts = []
        changed = False
        for part in m["content"]:
          if isinstance(part, dict) and part.get("type") == "image_url":
            new_parts.append({"type": "text", "text": "[prior rendered image pruned to save context]"})
            changed = True
            pruned_imgs += 1
          else:
            new_parts.append(part)
        if changed:
          m["content"] = new_parts
    unread = {id(m) for m in self.unread()}
    results = [
        (n, m) for n, m in enumerate(self.messages) if m["role"] == "tool"
    ]
    # with `force`, the endpoint's own count of the prompt wins when it is
    # larger: the estimate can run low
    cuts, size = [], max(
        self.estimate_prompt_tokens(), self.prompt_tokens if force else 0
    )
    for n, m in results if force else results[:-KEEP_RECENT_RESULTS]:
      if force and self.context_window and size <= self.compact_at():
        break
      if isinstance(m["content"], str) and len(m["content"]) > 600 and id(m) not in unread:
        size -= (len(m["content"]) - 400) // 4
        m["content"] = (
            m["content"][:400]
            + "\n[... removed to save context; run the tool again if needed"
            " ...]"
        )
        cuts.append(n)
    if cuts or pruned_imgs:
      await self.session.log(f"context: cut {len(cuts)} old tool results, pruned {pruned_imgs} old images")
      self.prompt_tokens = self.estimate_prompt_tokens()
      if (
          not force
          or not self.context_window
          or self.prompt_tokens <= self.compact_at()
      ):
        return True
    cut = len(self.messages) - 6
    # the kept turns must not start with tool results whose call was replaced by
    # the notes
    while cut > 3 and self.messages[cut]["role"] == "tool":
      cut -= 1
    if cut < 10:  # too few turns to be worth a notes call
      return bool(cuts or pruned_imgs)
    try:
      notes = await self.stream(
          self.messages[:cut] + [{"role": "user", "content": SUMMARY_PROMPT}],
          "none",
          self.finish_margin,
      )
    except (openai.APIError, StreamCut, asyncio.TimeoutError) as exc:
      await self.session.log(
          f"context: notes failed ({str(exc)[:200] or 'out of time'})"
      )
      return bool(cuts or pruned_imgs)
    await self.report(notes)
    if notes.finish is None:
      await self.session.log(
          "context: the notes were cut short, so the turns are kept"
      )
      return bool(cuts or pruned_imgs)
    text = visible(notes.text)
    if not text:
      await self.session.log(
          "context: the notes came back empty, so the turns are kept"
      )
      return bool(cuts or pruned_imgs)
    if notes.finish == "length":
      text += "\n[the notes were cut off at the output limit]"
    self.messages = (
        self.messages[:2]
        + [{
            "role": "user",
            "content": (
                "Your notes on the work so far (earlier "
                "turns were removed to save context):\n"
                + text
            ),
        }]
        + self.messages[cut:]
    )
    self._refresh_pinned_message()
    await self.session.log(f"context: replaced {cut - 2} messages with notes")
    self.prompt_tokens = self.estimate_prompt_tokens()
    return True

  def cut_unread(self) -> bool:
    """Truncates unread tool results as a last resort when context is full.

    Clips each unread tool output exceeding `2 * UNREAD_KEEP` to an equal share
    of the remaining context window (or halves it when the window size is
    unknown).

    Returns:
      `True` if at least one unread tool result was shortened, else `False`.
    """
    unread = [
        m for m in self.unread()
        if isinstance(m["content"], str) and len(m["content"]) > 2 * UNREAD_KEEP
    ]
    if not unread:
      return False
    share = None
    if self.context_window:
      rest = (
          self.estimate_prompt_tokens()
          - sum(len(m["content"]) for m in unread) // 4
      )
      share = (self.compact_at() - rest) * 4 // len(unread)
    for m in unread:
      size = len(m["content"])
      # a share within 100 characters of the size would barely shrink it
      keep = size // 2 if share is None or share >= size - 100 else share
      m["content"] = clip(m["content"], max(UNREAD_KEEP, keep))
    self.prompt_tokens = self.estimate_prompt_tokens()
    return True


async def solve(session: taskbridge.Session) -> str:
  """Runs `Agent` on `session` and returns the final answer.

  Args:
    session: Active task session.

  Returns:
    The final summary string returned by the agent.
  """
  print(
      f"task: workdir {session.workdir}, model {MODEL},"
      f" {len(session.mcp_servers)} MCP server(s)",
      file=sys.stderr,
  )
  return await Agent(session).run()


if __name__ == "__main__":
  taskbridge.run(solve)
