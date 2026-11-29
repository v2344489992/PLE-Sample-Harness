import 'dotenv/config';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import express from 'express';
import type { Request, Response } from 'express';

const execFileAsync = promisify(execFile);

async function parseUpstreamJson<T = unknown>(resp: globalThis.Response, label: string): Promise<T> {
  const raw = await resp.text();
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error(`${label} returned an empty response (HTTP ${resp.status}).`);
  }
  if (trimmed.startsWith('<')) {
    throw new Error(
      `${label} returned an HTML page (HTTP ${resp.status}) instead of JSON: ${trimmed.slice(0, 140)}`
    );
  }
  try {
    return JSON.parse(trimmed) as T;
  } catch (err) {
    throw new Error(
      `${label} returned invalid JSON (HTTP ${resp.status}): ${err instanceof Error ? err.message : 'parse error'}`
    );
  }
}

const NIM_CHAT_URL = 'https://integrate.api.nvidia.com/v1/chat/completions';
const PORT = Number(process.env.PORT || 3000);

const VALID_FAILURE_CATEGORIES = [
  'None',
  'Drawing Callout',
  'Code Clause',
  'Unit Error',
  'Stopped Early',
  'Solver Setup',
  'Other',
] as const;
type FailureCategory = (typeof VALID_FAILURE_CATEGORIES)[number];

async function fetchSubmissionTemplateReference(taskId: string): Promise<string | null> {
  if (!/^[a-zA-Z0-9._-]+$/.test(taskId)) return null;
  try {
    const url = `https://raw.githubusercontent.com/physical-engineerings-last-exam/submission-template/main/artifacts/${encodeURIComponent(
      taskId
    )}/final_message.md`;
    const resp = await fetch(url, {
      headers: { 'User-Agent': 'ple-submission-workbench' },
      signal: AbortSignal.timeout(5000),
    });
    if (!resp.ok) return null;
    const text = (await resp.text()).trim();
    return text ? text.slice(0, 3000) : null;
  } catch {
    return null;
  }
}

async function classifyFailureWithModel(params: {
  apiKey: string;
  modelName: string;
  taskId: string;
  usable: boolean;
  deliverablePaths: string[];
  turnsUsed: number;
  maxTurns: number;
  finalMessage: string;
  templateFinalMessage: string | null;
  skippedWorkspaceFiles: Array<{ path: string; reason: string }>;
  trace: Array<{ step: number; type: string; summary: string; payload: unknown }>;
}): Promise<{ failureCategory: FailureCategory; failureReason: string }> {
  const {
    apiKey,
    modelName,
    taskId,
    usable,
    deliverablePaths,
    turnsUsed,
    maxTurns,
    finalMessage,
    templateFinalMessage,
    skippedWorkspaceFiles,
    trace,
  } = params;

  const traceExcerpt = trace
    .slice(-14)
    .map((t) => {
      const p = t.payload as Record<string, unknown> | undefined;
      const out = typeof p?.output === 'string' ? p.output.slice(0, 260) : '';
      return `#${t.step} [${t.type}] ${t.summary}${out ? ` -> ${out}` : ''}`;
    })
    .join('\n');

  const heuristicFallback = (): { failureCategory: FailureCategory; failureReason: string } => {
    const joined = traceExcerpt.toLowerCase();
    if (!usable) {
      if (
        joined.includes('modulenotfounderror') ||
        joined.includes('no module named') ||
        joined.includes('tool error') ||
        joined.includes('filenotfounderror') ||
        skippedWorkspaceFiles.length > 0
      ) {
        return {
          failureCategory: 'Solver Setup',
          failureReason: 'Missing deliverable after Python package/file setup errors or skipped >100MB workspace files.',
        };
      }
      if (turnsUsed >= maxTurns) {
        return {
          failureCategory: 'Stopped Early',
          failureReason: `Reached ${turnsUsed}/${maxTurns} sandbox turns before writing deliverable.`,
        };
      }
      return {
        failureCategory: 'Other',
        failureReason: 'Agent finished without writing a new or modified deliverable file.',
      };
    }
    return { failureCategory: 'None', failureReason: 'Deliverable file written cleanly within turn budget.' };
  };

  try {
    const resp = await fetch(NIM_CHAT_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: modelName,
        messages: [
          {
            role: 'system',
            content:
              'Classify an engineering agent run into exactly one failureCategory from: ["None", "Drawing Callout", "Code Clause", "Unit Error", "Stopped Early", "Solver Setup", "Other"]. Return ONLY valid JSON with keys "failureCategory" and "failureReason" (1 concise sentence). Use "None" ONLY if usable=true and there were no blocking errors, unit issues, skipped critical files, or turn-limit cutoffs. If templateBaselineFinalMessage is provided, cross-check whether the deliverable format or key conclusion diverged from the reference baseline.',
          },
          {
            role: 'user',
            content: JSON.stringify({
              taskId,
              usable,
              deliverablePaths,
              turnsUsed,
              maxTurns,
              skippedWorkspaceFiles: skippedWorkspaceFiles.slice(0, 10),
              finalMessage: finalMessage.slice(0, 400),
              templateBaselineFinalMessage: templateFinalMessage ? templateFinalMessage.slice(0, 900) : null,
              recentTrace: traceExcerpt,
            }),
          },
        ],
        max_tokens: 180,
        temperature: 0,
      }),
      signal: AbortSignal.timeout(20000),
    });

    if (!resp.ok) return heuristicFallback();
    const data = (await resp.json()) as {
      choices?: Array<{ message?: { content?: string | null } }>;
    };
    const raw = (data.choices?.[0]?.message?.content || '').trim();
    const jsonMatch = raw.match(/\{[\s\S]*\}/);
    if (!jsonMatch) return heuristicFallback();
    const parsed = JSON.parse(jsonMatch[0]) as { failureCategory?: string; failureReason?: string };
    const matched = VALID_FAILURE_CATEGORIES.find(
      (c) => c.toLowerCase() === String(parsed.failureCategory || '').trim().toLowerCase()
    );
    if (!matched) return heuristicFallback();
    if (!usable && matched === 'None') return heuristicFallback();
    return {
      failureCategory: matched,
      failureReason: String(parsed.failureReason || '').trim().slice(0, 220) || heuristicFallback().failureReason,
    };
  } catch {
    return heuristicFallback();
  }
}



const TOOL_DEFINITIONS = [
  {
    type: 'function',
    function: {
      name: 'list_files',
      description: 'List all files currently inside the task workdir.',
      parameters: { type: 'object', properties: {}, required: [] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read a UTF-8 file relative to workdir (supports optional offset and limit for large files).',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          offset: { type: 'number', description: 'Optional character offset (default 0)' },
          limit: { type: 'number', description: 'Optional max characters to read (default 60000, max 120000)' },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'write_file',
      description: 'Write a UTF-8 file relative to workdir.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          content: { type: 'string' },
        },
        required: ['path', 'content'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'run_python',
      description: 'Write and execute a Python script inside workdir to compute numerical engineering results.',
      parameters: {
        type: 'object',
        properties: {
          script_name: { type: 'string', description: 'Relative filename like solve.py' },
          code: { type: 'string', description: 'Python 3 source code' },
        },
        required: ['script_name', 'code'],
      },
    },
  },
];

function resolveConfinedPath(baseDir: string, relativePath: string): string {
  const cleaned = relativePath.replace(/^\/app\/?/, '').replace(/^\/+/, '');
  const resolved = path.resolve(baseDir, cleaned);
  if (resolved !== baseDir && !resolved.startsWith(baseDir + path.sep)) {
    throw new Error(`Path escapes task workdir: ${relativePath}`);
  }
  return resolved;
}

const HF_DATASET_REPO = 'google/physical-engineerings-last-exam';

interface HfTreeEntry {
  type?: string;
  path?: string;
  size?: number;
}

interface StreamedHfTask {
  taskId: string;
  instruction: string;
  taskToml: string;
  workspaceFiles: Array<{ relPath: string; size: number; buffer: Buffer }>;
  skippedFiles: Array<{ path: string; reason: string }>;
}

async function streamSingleHfTask(
  taskId: string,
  hfToken: string,
  downloadFiles: boolean = true
): Promise<StreamedHfTask> {
  if (!/^[a-zA-Z0-9._-]+$/.test(taskId)) {
    throw new Error(`Invalid task ID format: ${taskId}`);
  }

  const entries: HfTreeEntry[] = [];
  let nextTreeUrl: string | null = `https://huggingface.co/api/datasets/${HF_DATASET_REPO}/tree/main/tasks/${encodeURIComponent(
    taskId
  )}?recursive=true`;

  for (let page = 0; page < 30 && nextTreeUrl; page++) {
    const treeResp: globalThis.Response = await fetch(nextTreeUrl, {
      headers: {
        Authorization: `Bearer ${hfToken}`,
        'User-Agent': 'ple-submission-workbench',
      },
      signal: AbortSignal.timeout(15000),
    });

    if (!treeResp.ok) {
      const errText = await treeResp.text().catch(() => '');
      throw new Error(
        `Hugging Face tree request failed (HTTP ${treeResp.status}). Verify HF_TOKEN has read access and you accepted terms on ${HF_DATASET_REPO}. ${errText.slice(0, 200)}`
      );
    }

    const pageEntries = await parseUpstreamJson<HfTreeEntry[]>(treeResp, 'Hugging Face tree API');
    if (Array.isArray(pageEntries)) {
      entries.push(...pageEntries);
    }

    const linkHeader: string = treeResp.headers.get('link') || '';
    const nextMatch: RegExpMatchArray | null = linkHeader.match(/<([^>]+)>;\s*rel="next"/i);
    nextTreeUrl = nextMatch ? nextMatch[1] : null;
  }

  const prefix = `tasks/${taskId}/`;

  let instruction = '';
  let taskToml = '';
  const workspaceFiles: Array<{ relPath: string; size: number; buffer: Buffer }> = [];
  const skippedFiles: Array<{ path: string; reason: string }> = [];

  let totalStreamedBytes = 0;
  const MAX_FILE_BYTES = 100 * 1024 * 1024;
  const MAX_TOTAL_BYTES = 350 * 1024 * 1024;

  const fetchHfFileBuffer = async (repoPath: string): Promise<Buffer> => {
    const encodedPath = repoPath
      .split('/')
      .map((seg) => encodeURIComponent(seg))
      .join('/');
    const fileUrl = `https://huggingface.co/datasets/${HF_DATASET_REPO}/resolve/main/${encodedPath}`;
    let resp = await fetch(fileUrl, {
      headers: {
        Authorization: `Bearer ${hfToken}`,
        'User-Agent': 'ple-submission-workbench',
      },
      redirect: 'manual',
      signal: AbortSignal.timeout(60000),
    });

    for (let hop = 0; hop < 5 && resp.status >= 300 && resp.status < 400; hop++) {
      const location = resp.headers.get('location');
      if (!location) break;
      const nextUrl = new URL(location, fileUrl);
      const isHfHost = nextUrl.hostname === 'huggingface.co' || nextUrl.hostname.endsWith('.huggingface.co');
      resp = await fetch(nextUrl.toString(), {
        headers: isHfHost
          ? { Authorization: `Bearer ${hfToken}`, 'User-Agent': 'ple-submission-workbench' }
          : { 'User-Agent': 'ple-submission-workbench' },
        redirect: 'manual',
        signal: AbortSignal.timeout(60000),
      });
    }

    if (!resp.ok) {
      const errBody = await resp.text().catch(() => '');
      throw new Error(`Failed streaming ${repoPath} (HTTP ${resp.status}): ${errBody.slice(0, 240)}`);
    }
    const ab = await resp.arrayBuffer();
    return Buffer.from(ab);
  };

  const toFetch: Array<{ repoPath: string; mappedRel: string; size: number }> = [];
  let instructionPath: string | null = null;
  let tomlPath: string | null = null;

  for (const entry of entries) {
    if (entry.type !== 'file' || !entry.path || !entry.path.startsWith(prefix)) continue;
    const relFromTask = entry.path.slice(prefix.length);
    const size = Number(entry.size || 0);

    // Exclude verifier/reference folders and Docker MCP server source boilerplate
    if (relFromTask.startsWith('tests/') || relFromTask.startsWith('solution/') || relFromTask === 'environment/Dockerfile') {
      skippedFiles.push({ path: relFromTask, reason: 'excluded-grader-or-docker' });
      continue;
    }
    if (
      relFromTask.startsWith('environment/tools/mcp_servers/') ||
      relFromTask.startsWith('environment/tools/helpers/') ||
      relFromTask.startsWith('environment/tools/runner/')
    ) {
      skippedFiles.push({ path: relFromTask, reason: 'excluded-docker-mcp-runtime' });
      continue;
    }

    if (relFromTask === 'instruction.md') {
      instructionPath = entry.path;
      continue;
    }

    if (relFromTask === 'task.toml') {
      tomlPath = entry.path;
      continue;
    }

    if (size > MAX_FILE_BYTES) {
      skippedFiles.push({ path: relFromTask, reason: `exceeds-${Math.round(MAX_FILE_BYTES / 1048576)}MB-limit` });
      continue;
    }
    if (totalStreamedBytes + size > MAX_TOTAL_BYTES) {
      skippedFiles.push({ path: relFromTask, reason: `exceeds-${Math.round(MAX_TOTAL_BYTES / 1048576)}MB-stream-cap` });
      continue;
    }

    const mappedRel = relFromTask.startsWith('environment/')
      ? relFromTask.slice('environment/'.length)
      : relFromTask;
    if (!mappedRel) continue;

    totalStreamedBytes += size;
    toFetch.push({ repoPath: entry.path, mappedRel, size });
  }

  const [instrBuf, tomlBuf] = await Promise.all([
    fetchHfFileBuffer(instructionPath || `tasks/${taskId}/instruction.md`).catch(() => null),
    tomlPath ? fetchHfFileBuffer(tomlPath).catch(() => null) : Promise.resolve(null),
  ]);
  if (instrBuf) instruction = instrBuf.toString('utf8').trim();
  if (tomlBuf) taskToml = tomlBuf.toString('utf8').trim();

  if (downloadFiles) {
    const BATCH = 6;
    for (let i = 0; i < toFetch.length; i += BATCH) {
      const slice = toFetch.slice(i, i + BATCH);
      const buffers = await Promise.all(slice.map((item) => fetchHfFileBuffer(item.repoPath)));
      slice.forEach((item, idx) => {
        workspaceFiles.push({ relPath: item.mappedRel, size: buffers[idx].byteLength, buffer: buffers[idx] });
      });
    }
  } else {
    for (const item of toFetch) {
      workspaceFiles.push({ relPath: item.mappedRel, size: item.size, buffer: Buffer.alloc(0) });
    }
  }

  return {
    taskId,
    instruction,
    taskToml,
    workspaceFiles,
    skippedFiles,
  };
}

function isBinaryBuffer(buf: Buffer, filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  if (['.xlsx', '.xlsm', '.xls', '.pdf', '.zip', '.png', '.jpg', '.jpeg', '.dwg', '.bin'].includes(ext)) {
    return true;
  }
  const sample = buf.subarray(0, 512);
  return sample.includes(0);
}

function snapshotDirectory(baseDir: string): Map<string, string> {
  const snaps = new Map<string, string>();
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        const rel = path.relative(baseDir, full).replace(/\\/g, '/');
        const raw = fs.readFileSync(full);
        snaps.set(rel, crypto.createHash('sha256').update(raw).digest('hex'));
      }
    }
  };
  walk(baseDir);
  return snaps;
}

function isNewOrModifiedDeliverable(
  relPath: string,
  size: number,
  currentHash: string,
  initialSnapshots?: Map<string, string>,
  scratchScripts?: Set<string>
): boolean {
  if (relPath === '.keep' || relPath.endsWith('/.keep') || size === 0) {
    return false;
  }
  const inDeliverableDir =
    relPath.startsWith('deliverables/') || relPath.startsWith('output/') || relPath.includes('/output/');
  if (relPath.endsWith('.py')) {
    if (scratchScripts?.has(relPath) && !inDeliverableDir) {
      return false;
    }
    if (!inDeliverableDir) {
      return false;
    }
  }
  if (initialSnapshots) {
    const prev = initialSnapshots.get(relPath);
    return prev === undefined || prev !== currentHash;
  }
  return inDeliverableDir;
}

function collectFilesRecursive(
  baseDir: string,
  currentDir: string,
  out: Array<{ path: string; size: number; content: string; isDeliverable?: boolean }>,
  initialSnapshots?: Map<string, string>,
  scratchScripts?: Set<string>
) {
  for (const entry of fs.readdirSync(currentDir, { withFileTypes: true })) {
    const full = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      collectFilesRecursive(baseDir, full, out, initialSnapshots, scratchScripts);
    } else if (entry.isFile()) {
      const rel = path.relative(baseDir, full).replace(/\\/g, '/');
      const raw = fs.readFileSync(full);
      const hash = crypto.createHash('sha256').update(raw).digest('hex');
      const isDeliv = isNewOrModifiedDeliverable(rel, raw.byteLength, hash, initialSnapshots, scratchScripts);
      out.push({
        path: rel,
        size: raw.byteLength,
        isDeliverable: isDeliv,
        content: isBinaryBuffer(raw, rel)
          ? `[Binary file: ${raw.byteLength} bytes]`
          : raw.subarray(0, 65536).toString('utf8'),
      });
    }
  }
}

async function executeSandboxTool(
  workdir: string,
  fnName: string,
  args: Record<string, unknown>,
  scratchScripts?: Set<string>
): Promise<string> {
  try {
    if (typeof args._parseError === 'string' && args._parseError) {
      return `Tool error: ${args._parseError}. Keep tool arguments valid JSON; for large files/scripts, write via a concise Python script in run_python.`;
    }
    if (fnName === 'list_files') {
      const listed: Array<{ path: string; size: number; content: string }> = [];
      collectFilesRecursive(workdir, workdir, listed);
      return JSON.stringify(listed.map((f) => ({ path: f.path, size: f.size })));
    }
    if (fnName === 'read_file') {
      const rel = String(args.path || '').trim();
      if (!rel) return 'ERROR: read_file requires a non-empty path.';
      const target = resolveConfinedPath(workdir, rel);
      if (!fs.existsSync(target) || fs.statSync(target).isDirectory()) {
        return `ERROR: file not found (${rel})`;
      }
      const raw = fs.readFileSync(target);
      if (isBinaryBuffer(raw, rel)) {
        return `Binary file (${raw.byteLength} bytes): ${rel}. Do not read as text; inspect/parse via run_python using Python 3.11 standard library (e.g. zipfile + xml.etree.ElementTree for .xlsx).`;
      }
      const text = raw.toString('utf8');
      const offset = Math.max(0, Number(args.offset) || 0);
      const limit = Math.min(Math.max(Number(args.limit) || 60000, 1000), 120000);
      const slice = text.slice(offset, offset + limit);
      if (offset + limit < text.length) {
        return `${slice}\n\n[Truncated at ${offset + slice.length}/${text.length} chars. Pass offset=${offset + slice.length} to read more.]`;
      }
      return slice;
    }
    if (fnName === 'write_file') {
      const rel = String(args.path || '').trim();
      if (!rel) return 'ERROR: write_file requires a non-empty path.';
      if (args.content === undefined || args.content === null) {
        return 'ERROR: write_file requires a content string.';
      }
      const target = resolveConfinedPath(workdir, rel);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const content = String(args.content);
      fs.writeFileSync(target, content, 'utf8');
      return `Wrote ${Buffer.byteLength(content, 'utf8')} bytes to ${rel}`;
    }
    if (fnName === 'run_python') {
      const rawScript = String(args.script_name || 'solve.py').trim() || 'solve.py';
      const scriptRel = rawScript.replace(/[^a-zA-Z0-9._/-]/g, '_');
      const normalizedRel = scriptRel.endsWith('.py') ? scriptRel : `${scriptRel}.py`;
      const target = resolveConfinedPath(workdir, normalizedRel);
      const code = String(args.code || '');
      if (!code.trim()) {
        return 'ERROR: run_python requires non-empty Python code.';
      }
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, code, 'utf8');
      scratchScripts?.add(path.relative(workdir, target).replace(/\\/g, '/'));
      try {
        const { stdout, stderr } = await execFileAsync('python3', [target], {
          cwd: workdir,
          timeout: 60000,
          maxBuffer: 8 * 1024 * 1024,
          shell: false,
        });
        return `exit_code=0\n${stdout}${stderr}`.slice(0, 24000);
      } catch (pyErr: unknown) {
        const e = pyErr as { code?: number | string; stdout?: string; stderr?: string; message?: string; killed?: boolean };
        const exitLabel = e.killed ? 'TIMED_OUT' : String(e.code ?? 1);
        const combined = `exit_code=${exitLabel}\n${e.stdout || ''}${e.stderr || e.message || ''}`;
        return combined.slice(0, 24000);
      }
    }
    return `Unknown tool: ${fnName}`;
  } catch (toolErr) {
    return `Tool error: ${toolErr instanceof Error ? toolErr.message : String(toolErr)}`;
  }
}

interface SandboxSession {
  id: string;
  taskId: string;
  workdir: string;
  initialSnapshots: Map<string, string>;
  scratchScripts: Set<string>;
  createdAt: number;
}

const SANDBOX_TTL_MS = 15 * 60 * 1000;
const sandboxSessions = new Map<string, SandboxSession>();

function cleanupExpiredSandboxes() {
  const now = Date.now();
  for (const [id, session] of sandboxSessions.entries()) {
    if (now - session.createdAt > SANDBOX_TTL_MS) {
      fs.rmSync(session.workdir, { recursive: true, force: true });
      sandboxSessions.delete(id);
    }
  }
}

async function runApp() {
  const app = express();
  const httpServer = http.createServer(app);
  app.use(express.json({ limit: '16mb' }));

  app.get('/api/ple/template-reference/:taskId', async (req: Request, res: Response) => {
    const taskId = String(req.params.taskId || '').trim();
    const text = await fetchSubmissionTemplateReference(taskId);
    res.json({
      available: Boolean(text),
      taskId,
      finalMessage: text || '',
    });
  });

  app.get('/api/ple/dev-tasks', async (_req: Request, res: Response) => {
    const discovered: Array<{ id: string; checksum?: string; source: 'github' }> = [];
    const seen = new Set<string>();
    const notes: string[] = [];

    // 1. Try reading task IDs from physical-engineerings-last-exam/submission-template artifacts/ tree
    try {
      const treeResp = await fetch(
        'https://api.github.com/repos/physical-engineerings-last-exam/submission-template/git/trees/main?recursive=1',
        {
          headers: { 'User-Agent': 'ple-submission-workbench', Accept: 'application/vnd.github+json' },
          signal: AbortSignal.timeout(8000),
        }
      );
      if (treeResp.ok) {
        const treeData = await parseUpstreamJson<{ tree?: Array<{ path?: string }> }>(
          treeResp,
          'GitHub repository tree API'
        );
        for (const item of treeData.tree || []) {
          const p = item.path || '';
          const match = p.match(/^artifacts\/([^/]+)\//);
          if (match && match[1] && match[1] !== 'manifest.json' && !seen.has(match[1])) {
            seen.add(match[1]);
            discovered.push({ id: match[1], source: 'github' });
          }
        }
      } else {
        notes.push(`submission-template tree returned HTTP ${treeResp.status}`);
      }
    } catch (err) {
      notes.push(`submission-template sync skipped: ${err instanceof Error ? err.message : 'network error'}`);
    }

    // 2. Also check google-research/ple eval/dev_set.yaml for task IDs
    try {
      const devSetResp = await fetch(
        'https://raw.githubusercontent.com/google-research/ple/main/eval/dev_set.yaml',
        {
          headers: { 'User-Agent': 'ple-submission-workbench' },
          signal: AbortSignal.timeout(8000),
        }
      );
      if (devSetResp.ok) {
        const text = await devSetResp.text();
        const idMatches = text.matchAll(/(?:^|\n)\s*-\s*id\s*:\s*["']?([a-zA-Z0-9._-]+)["']?/g);
        for (const m of idMatches) {
          const id = m[1];
          if (id && !seen.has(id)) {
            seen.add(id);
            discovered.push({ id, source: 'github' });
          }
        }
      } else {
        notes.push(`google-research/ple eval/dev_set.yaml returned HTTP ${devSetResp.status}`);
      }
    } catch (err) {
      notes.push(`google-research/ple sync skipped: ${err instanceof Error ? err.message : 'network error'}`);
    }

    res.json({
      syncedFromGitHub: discovered.length > 0,
      count: discovered.length,
      tasks: discovered,
      notes,
    });
  });

  app.get('/api/hf/status', (_req: Request, res: Response) => {
    const token = process.env.HF_TOKEN?.trim() || process.env.HUGGING_FACE_HUB_TOKEN?.trim() || '';
    res.json({
      configured: token.length > 0,
      repo: HF_DATASET_REPO,
    });
  });

  app.get('/api/hf/task/:taskId', async (req: Request, res: Response) => {
    const hfToken = process.env.HF_TOKEN?.trim() || process.env.HUGGING_FACE_HUB_TOKEN?.trim() || '';
    if (!hfToken) {
      res.status(400).json({
        error: 'HF_TOKEN is not configured in server environment. Add HF_TOKEN in AI Studio Settings -> Secrets.',
      });
      return;
    }

    const taskId = String(req.params.taskId || '').trim();
    try {
      const streamed = await streamSingleHfTask(taskId, hfToken, false);
      res.json({
        ok: true,
        repo: HF_DATASET_REPO,
        taskId: streamed.taskId,
        instruction: streamed.instruction,
        taskToml: streamed.taskToml,
        files: streamed.workspaceFiles.map((f) => ({ path: f.relPath, size: f.size })),
        skippedFiles: streamed.skippedFiles,
      });
    } catch (err) {
      res.status(502).json({
        error: err instanceof Error ? err.message : 'Failed streaming task from Hugging Face.',
      });
    }
  });

  app.get('/api/nim/status', (_req: Request, res: Response) => {
    const key = process.env.NVIDIA_API_KEY?.trim() || '';
    res.json({
      configured: key.length > 0,
      endpoint: NIM_CHAT_URL,
      datasetRepo: HF_DATASET_REPO,
    });
  });

  interface NimTraceEntry {
    step: number;
    direction: string;
    type: string;
    summary: string;
    payload: unknown;
  }

  interface NimTestJob {
    id: string;
    status: 'running' | 'done' | 'error';
    httpStatus: number;
    turnsUsed: number;
    maxTurns: number;
    trace: NimTraceEntry[];
    error?: string;
    result?: Record<string, unknown>;
    createdAt: number;
  }

  const NIM_JOB_TTL_MS = 20 * 60 * 1000;
  const nimJobs = new Map<string, NimTestJob>();

  const cleanupExpiredNimJobs = () => {
    const now = Date.now();
    for (const [id, job] of nimJobs.entries()) {
      if (now - job.createdAt > NIM_JOB_TTL_MS && job.status !== 'running') {
        nimJobs.delete(id);
      }
    }
  };

  const executeNimArtifactJob = async (
    job: NimTestJob,
    params: {
      apiKey: string;
      hfToken: string;
      modelName: string;
      taskId: string;
      starterSpec: string;
      systemPrompt: string;
      customInstruction: string;
      maxTokens: number;
    }
  ) => {
    const { apiKey, hfToken, modelName, taskId, starterSpec, systemPrompt, customInstruction, maxTokens } = params;
    const tempWorkdir = fs.mkdtempSync(path.join(os.tmpdir(), 'ple-nim-test-'));
    const scratchScripts = new Set<string>();
    const trace = job.trace;

    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let finalMessage = '';
    const startedAt = Date.now();

    try {
      const streamed = await streamSingleHfTask(taskId, hfToken);
      const streamedSkippedWorkspaceFiles = streamed.skippedFiles.filter(
        (s) => s.reason !== 'excluded-grader-or-docker' && s.reason !== 'excluded-docker-mcp-runtime'
      );
      const rawCustom = customInstruction.trim();
      const isPlaceholderInstr = !rawCustom || /^Solve dev task\s+/i.test(rawCustom);
      const effectiveInstruction =
        (streamed.instruction && isPlaceholderInstr ? streamed.instruction : rawCustom) ||
        streamed.instruction;
      if (!effectiveInstruction) {
        job.status = 'error';
        job.httpStatus = 422;
        job.error = `Dataset task "${taskId}" has no instruction.md in ${HF_DATASET_REPO}.`;
        return;
      }

      for (const wf of streamed.workspaceFiles) {
        const dest = resolveConfinedPath(tempWorkdir, wf.relPath);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, wf.buffer);
      }
      if (starterSpec) {
        const dest = resolveConfinedPath(tempWorkdir, 'extra_spec.txt');
        fs.writeFileSync(dest, starterSpec, 'utf8');
      }
      const streamedSummaryNote = ` (streamed ${streamed.workspaceFiles.length} workspace file(s) from ${HF_DATASET_REPO})`;

      const initialSnapshots = snapshotDirectory(tempWorkdir);
      const seededPreviewList = streamed.workspaceFiles
        .slice(0, 40)
        .map((f) => `${f.relPath} (${f.size} B)`)
        .join(', ');

      const hasDeliverableOnDisk = (): boolean => {
        const current: Array<{ path: string; size: number; content: string; isDeliverable?: boolean }> = [];
        collectFilesRecursive(tempWorkdir, tempWorkdir, current, initialSnapshots, scratchScripts);
        return current.some((f) => Boolean(f.isDeliverable));
      };

      const callNimWithRetry = async (payload: Record<string, unknown>) => {
        let lastResp: globalThis.Response | null = null;
        let lastErr: unknown = null;
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            const resp = await fetch(NIM_CHAT_URL, {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${apiKey}`,
                'Content-Type': 'application/json',
              },
              body: JSON.stringify(payload),
              signal: AbortSignal.timeout(90000),
            });
            lastResp = resp;
            if (resp.ok || (resp.status >= 400 && resp.status < 500 && resp.status !== 429)) {
              return resp;
            }
          } catch (err) {
            lastErr = err;
          }
          if (attempt < 2) {
            await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
          }
        }
        if (lastResp) return lastResp;
        throw lastErr instanceof Error ? lastErr : new Error('NIM request failed after retries');
      };

      trace.push({
        step: 1,
        direction: 'orchestrator->harness',
        type: 'task',
        summary: `Initialized isolated workdir for ${taskId} using ${modelName}${streamedSummaryNote}`,
        payload: {
          type: 'task',
          protocol: 1,
          session: taskId,
          instruction: effectiveInstruction.slice(0, 1200),
          workdir: '/app',
        },
      });

      const messages: Array<Record<string, unknown>> = [
        { role: 'system', content: systemPrompt },
        {
          role: 'user',
          content: `Current working directory: . (relative paths only! If task instructions reference '/app/...' write to relative '...' without '/app/'; if instructions reference '/filesystem/...' use 'filesystem/...'; create parent directories with os.makedirs(..., exist_ok=True)).\nSeeded workspace files (${streamed.workspaceFiles.length}): ${seededPreviewList || 'none'}\nSandbox Environment: Python 3.11 standard library ONLY (no internet, no pip/apt, no pandas/openpyxl — parse .xlsx via zipfile + xml.etree.ElementTree and write archives via zipfile).\nTask Instruction:\n${effectiveInstruction}\n\nUse the provided tools to verify calculations in Python, write EVERY requested deliverable file to disk (write_file for text/JSON/CSV/Markdown or run_python for binary .xlsx/.pdf/.zip), and finish with a concise summary naming each deliverable path.`,
        },
      ];

      const maxTurns = job.maxTurns;
      let turnsUsed = 0;
      let emptyNudges = 0;
      let noDeliverableNudgeUsed = false;

      const runToolCalls = async (
        turnIdx: number,
        toolCalls: Array<{ id?: string; type?: string; function?: { name?: string; arguments?: string } }>,
        remainingAfterTurn: number
      ) => {
        for (let i = 0; i < toolCalls.length; i++) {
          const call = toolCalls[i];
          const fnName = call.function?.name || '';
          const callId = call.id || `call_${turnIdx}_${i}`;
          let args: Record<string, unknown> = {};
          const rawArgs = call.function?.arguments;
          if (typeof rawArgs === 'object' && rawArgs !== null) {
            args = rawArgs as Record<string, unknown>;
          } else {
            try {
              const parsed = JSON.parse(String(rawArgs || '{}'));
              args =
                typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
                  ? (parsed as Record<string, unknown>)
                  : { _parseError: 'Tool arguments must be a JSON object' };
            } catch (parseErr) {
              args = {
                _parseError: `Malformed or truncated JSON arguments (${parseErr instanceof Error ? parseErr.message : 'parse error'})`,
              };
            }
          }

          let toolOutput = await executeSandboxTool(tempWorkdir, fnName, args, scratchScripts);
          if (i === toolCalls.length - 1 && remainingAfterTurn <= 3 && remainingAfterTurn > 0) {
            toolOutput += `\n\n[Turn budget notice: ${remainingAfterTurn} turn(s) remaining. Ensure all required deliverables are written to disk immediately.]`;
          }

          trace.push({
            step: trace.length + 1,
            direction: 'harness->orchestrator',
            type: fnName === 'run_python' ? 'exec' : fnName,
            summary: `${fnName}(${JSON.stringify(args).slice(0, 90)})`,
            payload: { tool: fnName, arguments: args, output: toolOutput.slice(0, 1200) },
          });

          messages.push({
            role: 'tool',
            tool_call_id: callId,
            content: toolOutput,
          });
        }
      };

      for (let turn = 0; turn < maxTurns; turn++) {
        turnsUsed = turn + 1;
        job.turnsUsed = turnsUsed;
        const nimResp = await callNimWithRetry({
          model: modelName,
          messages,
          tools: TOOL_DEFINITIONS,
          max_tokens: maxTokens,
          temperature: 0.2,
        });

        if (!nimResp.ok) {
          const errText = await nimResp.text();
          job.status = 'error';
          job.httpStatus = 502;
          job.error = `NVIDIA NIM returned HTTP ${nimResp.status}: ${errText.slice(0, 500)}`;
          return;
        }

        const data = await parseUpstreamJson<{
          choices?: Array<{
            finish_reason?: string | null;
            message?: {
              role?: string;
              content?: string | null;
              reasoning_content?: string | null;
              tool_calls?: Array<{
                id?: string;
                type?: string;
                function?: { name?: string; arguments?: string };
              }> | null;
            };
          }>;
          usage?: { prompt_tokens?: number; completion_tokens?: number };
        }>(nimResp, 'NVIDIA NIM');

        const usage = data.usage || {};
        const inTok = Number(usage.prompt_tokens || 0);
        const outTok = Number(usage.completion_tokens || 0);
        totalInputTokens += inTok;
        totalOutputTokens += outTok;

        trace.push({
          step: trace.length + 1,
          direction: 'harness->orchestrator',
          type: 'usage',
          summary: `Turn ${turn + 1} usage (${inTok} in / ${outTok} out)`,
          payload: {
            type: 'usage',
            model: modelName,
            input_tokens: inTok,
            output_tokens: outTok,
          },
        });

        const msg = data.choices?.[0]?.message;
        if (!msg) break;

        const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
        const sanitizedMsg: Record<string, unknown> = {
          role: 'assistant',
          content: msg.content ?? '',
        };
        if (toolCalls.length > 0) {
          sanitizedMsg.tool_calls = toolCalls.map((tc, i) => ({
            id: tc.id || `call_${turn}_${i}`,
            type: 'function',
            function: {
              name: tc.function?.name || '',
              arguments: typeof tc.function?.arguments === 'string'
                ? tc.function.arguments
                : JSON.stringify(tc.function?.arguments || {}),
            },
          }));
        }
        messages.push(sanitizedMsg);

        if (toolCalls.length === 0) {
          const candidateText = (msg.content || '').trim();
          if (!candidateText && emptyNudges < 1 && turn < maxTurns - 1) {
            emptyNudges++;
            messages.push({
              role: 'user',
              content:
                'Your previous response was empty (likely truncated during reasoning). Issue a concrete tool call (write_file or run_python) to write the required deliverable(s), or return your concise final summary.',
            });
            continue;
          }
          if (!hasDeliverableOnDisk() && !noDeliverableNudgeUsed && turn < maxTurns - 1) {
            noDeliverableNudgeUsed = true;
            messages.push({
              role: 'user',
              content:
                'WARNING: 0 new/modified deliverable files exist in the workspace yet. Do NOT stop with text only — use write_file or run_python right now to write every required deliverable file to disk.',
            });
            continue;
          }
          finalMessage = candidateText;
          break;
        }

        await runToolCalls(turn, toolCalls, maxTurns - (turn + 1));
      }

      // Final tool-enabled flush turn if the loop exited without writing any deliverable
      if (!hasDeliverableOnDisk()) {
        try {
          messages.push({
            role: 'user',
            content:
              'FINAL DELIVERABLE FLUSH: No deliverable file has been written to disk yet. Immediately call write_file or run_python right now to write the required deliverable file(s) using your computed results.',
          });
          const flushResp = await callNimWithRetry({
            model: modelName,
            messages,
            tools: TOOL_DEFINITIONS,
            max_tokens: maxTokens,
            temperature: 0.2,
          });
          if (flushResp.ok) {
            const flushData = await parseUpstreamJson<{
              choices?: Array<{
                message?: {
                  content?: string | null;
                  tool_calls?: Array<{
                    id?: string;
                    type?: string;
                    function?: { name?: string; arguments?: string };
                  }> | null;
                };
              }>;
              usage?: { prompt_tokens?: number; completion_tokens?: number };
            }>(flushResp, 'NVIDIA NIM flush turn');
            const fIn = Number(flushData.usage?.prompt_tokens || 0);
            const fOut = Number(flushData.usage?.completion_tokens || 0);
            totalInputTokens += fIn;
            totalOutputTokens += fOut;
            if (fIn || fOut) {
              trace.push({
                step: trace.length + 1,
                direction: 'harness->orchestrator',
                type: 'usage',
                summary: `Deliverable flush usage (${fIn} in / ${fOut} out)`,
                payload: { type: 'usage', model: modelName, input_tokens: fIn, output_tokens: fOut },
              });
            }
            const flushMsg = flushData.choices?.[0]?.message;
            const flushCalls = Array.isArray(flushMsg?.tool_calls) ? flushMsg.tool_calls : [];
            if (flushMsg) {
              messages.push({
                role: 'assistant',
                content: flushMsg.content ?? '',
                ...(flushCalls.length > 0
                  ? {
                      tool_calls: flushCalls.map((tc, i) => ({
                        id: tc.id || `call_flush_${i}`,
                        type: 'function',
                        function: {
                          name: tc.function?.name || '',
                          arguments: typeof tc.function?.arguments === 'string'
                            ? tc.function.arguments
                            : JSON.stringify(tc.function?.arguments || {}),
                        },
                      })),
                    }
                  : {}),
              });
              if (flushCalls.length > 0) {
                await runToolCalls(maxTurns, flushCalls, 0);
              } else if (!finalMessage && flushMsg.content) {
                finalMessage = flushMsg.content.trim();
              }
            }
          }
        } catch {
          // proceed to final collection & wrap-up
        }
      }

      const producedFiles: Array<{ path: string; size: number; content: string; isDeliverable?: boolean }> = [];
      collectFilesRecursive(tempWorkdir, tempWorkdir, producedFiles, initialSnapshots, scratchScripts);
      producedFiles.sort((a, b) => Number(Boolean(b.isDeliverable)) - Number(Boolean(a.isDeliverable)));

      const deliverablePaths = producedFiles.filter((f) => Boolean(f.isDeliverable)).map((f) => f.path);

      if (!finalMessage) {
        try {
          const recentSteps = trace
            .slice(-16)
            .map((t) => {
              const p = t.payload as Record<string, unknown> | undefined;
              const out = typeof p?.output === 'string' ? p.output.slice(0, 300) : '';
              return `#${t.step} [${t.type}] ${t.summary}${out ? ` => ${out}` : ''}`;
            })
            .join('\n');
          const wrapResp = await fetch(NIM_CHAT_URL, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${apiKey}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              model: modelName,
              messages: [
                {
                  role: 'system',
                  content:
                    'Write a concise plain-Markdown final_message.md summarizing an engineering agent run. State what was inspected, which deliverables were written (or explicitly state that 0 deliverables were written), and the exact technical/environment blockers.',
                },
                {
                  role: 'user',
                  content: JSON.stringify({
                    taskId,
                    turnsUsed,
                    maxTurns,
                    deliverablePaths,
                    instructionExcerpt: effectiveInstruction.slice(0, 1200),
                    recentTrace: recentSteps,
                  }),
                },
              ],
              max_tokens: 1024,
              temperature: 0.2,
            }),
            signal: AbortSignal.timeout(45000),
          });
          if (wrapResp.ok) {
            const wrapData = await parseUpstreamJson<{
              choices?: Array<{ message?: { content?: string | null; reasoning_content?: string | null } }>;
              usage?: { prompt_tokens?: number; completion_tokens?: number };
            }>(wrapResp, 'NVIDIA NIM wrap-up turn');
            const wIn = Number(wrapData.usage?.prompt_tokens || 0);
            const wOut = Number(wrapData.usage?.completion_tokens || 0);
            totalInputTokens += wIn;
            totalOutputTokens += wOut;
            if (wIn || wOut) {
              trace.push({
                step: trace.length + 1,
                direction: 'harness->orchestrator',
                type: 'usage',
                summary: `Final wrap-up usage (${wIn} in / ${wOut} out)`,
                payload: { type: 'usage', model: modelName, input_tokens: wIn, output_tokens: wOut },
              });
            }
            finalMessage = (
              wrapData.choices?.[0]?.message?.content ||
              wrapData.choices?.[0]?.message?.reasoning_content ||
              ''
            ).trim();
          } else {
            const wrapErr = await wrapResp.text().catch(() => '');
            trace.push({
              step: trace.length + 1,
              direction: 'harness->orchestrator',
              type: 'warn',
              summary: `Final wrap-up HTTP ${wrapResp.status}: ${wrapErr.slice(0, 120)}`,
              payload: { status: wrapResp.status },
            });
          }
        } catch (wrapEx) {
          trace.push({
            step: trace.length + 1,
            direction: 'harness->orchestrator',
            type: 'warn',
            summary: `Final wrap-up skipped: ${wrapEx instanceof Error ? wrapEx.message : String(wrapEx)}`,
            payload: {},
          });
        }
      }

      if (!finalMessage) {
        finalMessage = `Agent stopped after ${turnsUsed} turns for ${taskId} without emitting a text summary.`;
      }

      trace.push({
        step: trace.length + 1,
        direction: 'harness->orchestrator',
        type: 'done',
        summary: 'Harness emitted final done message',
        payload: { type: 'done', final_message: finalMessage },
      });

      const usable = deliverablePaths.length > 0;
      const templateFinalMessage = await fetchSubmissionTemplateReference(taskId);

      const classification = await classifyFailureWithModel({
        apiKey,
        modelName,
        taskId,
        usable,
        deliverablePaths,
        turnsUsed,
        maxTurns,
        finalMessage,
        templateFinalMessage,
        skippedWorkspaceFiles: streamedSkippedWorkspaceFiles,
        trace,
      });

      const harnessHash = crypto
        .createHash('sha256')
        .update(`${modelName}:${systemPrompt}:${taskId}`)
        .digest('hex')
        .slice(0, 16);

      job.status = 'done';
      job.httpStatus = 200;
      job.result = {
        ok: true,
        taskId,
        model: modelName,
        durationMs: Date.now() - startedAt,
        usage: {
          input_tokens: totalInputTokens,
          output_tokens: totalOutputTokens,
        },
        finalMessage,
        suggestedFailureCategory: classification.failureCategory,
        failureReason: classification.failureReason,
        skippedFiles: streamedSkippedWorkspaceFiles,
        templateReference: {
          available: Boolean(templateFinalMessage),
          finalMessage: templateFinalMessage || '',
        },
        manifestPreview: {
          task_id: taskId,
          model_api: `openai-compatible/${modelName}`,
          harness_sha256_prefix: harnessHash,
          usable,
          generated_at: new Date().toISOString(),
        },
        files: producedFiles,
        trace,
      };
    } catch (err) {
      job.status = 'error';
      job.httpStatus = 500;
      job.error = err instanceof Error ? err.message : 'Unexpected server error running NIM artifact test';
    } finally {
      fs.rmSync(tempWorkdir, { recursive: true, force: true });
    }
  };

  const validateNimRequest = (req: Request, res: Response) => {
    const apiKey = process.env.NVIDIA_API_KEY?.trim();
    if (!apiKey) {
      res.status(400).json({
        error:
          'NVIDIA_API_KEY is not configured in server environment. Add NVIDIA_API_KEY in AI Studio Settings -> Secrets and retry.',
      });
      return null;
    }

    const hfToken = process.env.HF_TOKEN?.trim() || process.env.HUGGING_FACE_HUB_TOKEN?.trim() || '';
    if (!hfToken) {
      res.status(400).json({
        error: 'HF_TOKEN is not configured in server environment. Add HF_TOKEN in Settings -> Secrets to stream dataset tasks.',
      });
      return null;
    }

    const body = req.body as Record<string, unknown>;
    const rawModel = typeof body.modelId === 'string' ? body.modelId.trim() : '';
    const modelName = rawModel.replace(/^(openai-compatible|google-cloud)\//, '') || 'nvidia/nemotron-3-ultra-550b-a55b';
    const taskId = typeof body.taskId === 'string' && body.taskId.trim() ? body.taskId.trim().replace(/[^a-zA-Z0-9._-]/g, '_') : '';
    if (!taskId) {
      res.status(400).json({ error: 'taskId is required to stream a task from the Hugging Face dataset.' });
      return null;
    }

    const starterSpec = typeof body.starterSpec === 'string' && body.starterSpec.trim().length > 0 ? body.starterSpec.trim() : '';
    const systemPrompt =
      typeof body.systemPrompt === 'string' && body.systemPrompt.trim().length > 0
        ? body.systemPrompt.trim()
        : 'You are a physical engineering agent. Inspect workdir, run Python calculations, write exact deliverable files, and summarize deliverables concisely.';
    const customInstruction = typeof body.customInstruction === 'string' ? body.customInstruction : '';
    const maxTokens = Math.min(Math.max(Number(body.maxTokens) || 8192, 512), 16384);

    return { apiKey, hfToken, modelName, taskId, starterSpec, systemPrompt, customInstruction, maxTokens };
  };

  // Async background NIM job start (<20ms response; avoids gateway/proxy idle timeouts)
  app.post('/api/nim/test-artifact/start', (req: Request, res: Response) => {
    cleanupExpiredNimJobs();
    const params = validateNimRequest(req, res);
    if (!params) return;

    const job: NimTestJob = {
      id: crypto.randomUUID(),
      status: 'running',
      httpStatus: 202,
      turnsUsed: 0,
      maxTurns: 24,
      trace: [],
      createdAt: Date.now(),
    };
    nimJobs.set(job.id, job);

    void executeNimArtifactJob(job, params);

    res.status(202).json({
      ok: true,
      jobId: job.id,
      status: job.status,
      maxTurns: job.maxTurns,
    });
  });

  app.get('/api/nim/test-artifact/status/:jobId', (req: Request, res: Response) => {
    cleanupExpiredNimJobs();
    const jobId = String(req.params.jobId || '').trim();
    const job = nimJobs.get(jobId);
    if (!job) {
      res.status(404).json({ error: 'NIM test job not found or expired.' });
      return;
    }

    res.json({
      ok: job.status !== 'error',
      jobId: job.id,
      status: job.status,
      turnsUsed: job.turnsUsed,
      maxTurns: job.maxTurns,
      traceCount: job.trace.length,
      error: job.error,
      result: job.status === 'done' ? job.result : undefined,
    });
  });

  app.post('/api/nim/test-artifact', async (req: Request, res: Response) => {
    cleanupExpiredNimJobs();
    const params = validateNimRequest(req, res);
    if (!params) return;

    const job: NimTestJob = {
      id: crypto.randomUUID(),
      status: 'running',
      httpStatus: 200,
      turnsUsed: 0,
      maxTurns: 24,
      trace: [],
      createdAt: Date.now(),
    };
    await executeNimArtifactJob(job, params);
    if (job.status === 'error') {
      res.status(job.httpStatus || 500).json({ error: job.error || 'NIM test failed', trace: job.trace });
      return;
    }
    res.json(job.result);
  });

  // Confined Python/file sandbox endpoints for browser-direct llama.cpp 1-task testing
  app.post('/api/sandbox/session', async (req: Request, res: Response) => {
    cleanupExpiredSandboxes();
    if (sandboxSessions.size >= 20) {
      const oldestKey = sandboxSessions.keys().next().value;
      if (oldestKey) {
        const old = sandboxSessions.get(oldestKey);
        if (old) fs.rmSync(old.workdir, { recursive: true, force: true });
        sandboxSessions.delete(oldestKey);
      }
    }

    const body = req.body as Record<string, unknown>;
    const rawTaskId =
      typeof body.taskId === 'string' && body.taskId.trim()
        ? body.taskId.trim().replace(/[^a-zA-Z0-9._-]/g, '_')
        : '';
    if (!rawTaskId) {
      res.status(400).json({ error: 'taskId is required to stream a task from the Hugging Face dataset.' });
      return;
    }

    const hfToken = process.env.HF_TOKEN?.trim() || process.env.HUGGING_FACE_HUB_TOKEN?.trim() || '';
    if (!hfToken) {
      res.status(400).json({
        error: 'HF_TOKEN is not set in server environment. Add HF_TOKEN in Settings -> Secrets and retry.',
      });
      return;
    }

    const starterSpec =
      typeof body.starterSpec === 'string' && body.starterSpec.trim().length > 0 ? body.starterSpec.trim() : '';

    const workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'ple-sandbox-'));
    const seededList: string[] = [];

    try {
      const streamed = await streamSingleHfTask(rawTaskId, hfToken);
      const streamedInstruction = streamed.instruction;
      const streamedSkippedWorkspaceFiles = streamed.skippedFiles.filter(
        (s) => s.reason !== 'excluded-grader-or-docker' && s.reason !== 'excluded-docker-mcp-runtime'
      );
      for (const wf of streamed.workspaceFiles) {
        const dest = resolveConfinedPath(workdir, wf.relPath);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, wf.buffer);
        seededList.push(wf.relPath);
      }
      if (starterSpec) {
        const dest = resolveConfinedPath(workdir, 'extra_spec.txt');
        fs.writeFileSync(dest, starterSpec, 'utf8');
        seededList.push('extra_spec.txt');
      }

      const sessionId = crypto.randomUUID();
      sandboxSessions.set(sessionId, {
        id: sessionId,
        taskId: rawTaskId,
        workdir,
        initialSnapshots: snapshotDirectory(workdir),
        scratchScripts: new Set<string>(),
        createdAt: Date.now(),
      });

      res.json({
        ok: true,
        sessionId,
        taskId: rawTaskId,
        instruction: streamedInstruction,
        seedFiles: seededList,
        skippedFiles: streamedSkippedWorkspaceFiles,
        toolDefinitions: TOOL_DEFINITIONS,
      });
    } catch (err) {
      fs.rmSync(workdir, { recursive: true, force: true });
      res.status(502).json({
        error: err instanceof Error ? err.message : 'Failed initializing sandbox session.',
      });
    }
  });

  app.post('/api/sandbox/exec-tool', async (req: Request, res: Response) => {
    cleanupExpiredSandboxes();
    const body = req.body as Record<string, unknown>;
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId : '';
    const session = sandboxSessions.get(sessionId);
    if (!session) {
      res.status(404).json({ error: 'Sandbox session not found or expired.' });
      return;
    }

    const fnName = typeof body.name === 'string' ? body.name : '';
    const args =
      body.arguments && typeof body.arguments === 'object' && !Array.isArray(body.arguments)
        ? (body.arguments as Record<string, unknown>)
        : {};

    const output = await executeSandboxTool(session.workdir, fnName, args, session.scratchScripts);
    const currentFiles: Array<{ path: string; size: number; content: string; isDeliverable?: boolean }> = [];
    collectFilesRecursive(session.workdir, session.workdir, currentFiles, session.initialSnapshots, session.scratchScripts);
    const hasDeliverable = currentFiles.some((f) => Boolean(f.isDeliverable));
    res.json({ ok: true, output, hasDeliverable });
  });

  app.post('/api/sandbox/finish', (req: Request, res: Response) => {
    const body = req.body as Record<string, unknown>;
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId : '';
    const session = sandboxSessions.get(sessionId);
    if (!session) {
      res.status(404).json({ error: 'Sandbox session not found or already closed.' });
      return;
    }

    const modelName = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : 'gemma4-26b-a4b';
    const systemPrompt = typeof body.systemPrompt === 'string' ? body.systemPrompt : '';

    try {
      const producedFiles: Array<{ path: string; size: number; content: string; isDeliverable?: boolean }> = [];
      collectFilesRecursive(session.workdir, session.workdir, producedFiles, session.initialSnapshots, session.scratchScripts);

      const harnessHash = crypto
        .createHash('sha256')
        .update(`${modelName}:${systemPrompt}:${session.taskId}`)
        .digest('hex')
        .slice(0, 16);

      res.json({
        ok: true,
        taskId: session.taskId,
        manifestPreview: {
          task_id: session.taskId,
          model_api: `openai-compatible/${modelName}`,
          harness_sha256_prefix: harnessHash,
          usable: producedFiles.some((f) => Boolean(f.isDeliverable)),
          generated_at: new Date().toISOString(),
        },
        files: producedFiles,
      });
    } finally {
      fs.rmSync(session.workdir, { recursive: true, force: true });
      sandboxSessions.delete(sessionId);
    }
  });

  // Ensure unknown /api/* paths and Express errors return JSON instead of Vite's <!doctype html>
  app.use('/api', (_req: Request, res: Response) => {
    res.status(404).json({ error: 'API route not found.' });
  });

  app.use((err: unknown, req: Request, res: Response, next: express.NextFunction) => {
    if (req.path.startsWith('/api')) {
      const status =
        typeof (err as { status?: number })?.status === 'number'
          ? (err as { status: number }).status
          : 500;
      res.status(status).json({
        error: err instanceof Error ? err.message : 'Internal API server error.',
      });
      return;
    }
    next(err);
  });

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true, ws: { server: httpServer } },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('/{*splat}', (_req: Request, res: Response) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`PLE Workbench server listening on http://0.0.0.0:${PORT}`);
  });
}

runApp();
