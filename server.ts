import 'dotenv/config';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import express from 'express';
import type { Request, Response } from 'express';

const execFileAsync = promisify(execFile);

const NIM_CHAT_URL = 'https://integrate.api.nvidia.com/v1/chat/completions';
const PORT = Number(process.env.PORT || 3000);

interface NimTaskSeed {
  id: string;
  title: string;
  instruction: string;
  files: Record<string, string>;
}

const SAMPLE_TASKS: Record<string, NimTaskSeed> = {
  'beam-deflection-01': {
    id: 'beam-deflection-01',
    title: 'Cantilever Beam Stress & Deflection',
    instruction:
      'Inspect /app/beam_spec.json, compute tip deflection (mm) and maximum bending stress (MPa) in Python using Euler-Bernoulli beam theory, and write deliverables/beam_report.json with keys max_bending_stress_mpa, tip_deflection_mm, and safety_factor.',
    files: {
      'beam_spec.json': JSON.stringify(
        {
          length_m: 1.8,
          tip_load_n: 4200,
          youngs_modulus_gpa: 210,
          yield_strength_mpa: 355,
          cross_section_rectangular_mm: { width: 45, height: 80 },
        },
        null,
        2
      ),
    },
  },
  'thermal-fin-02': {
    id: 'thermal-fin-02',
    title: 'Pin Fin Steady-State Heat Transfer',
    instruction:
      'Inspect /app/fin_params.csv, calculate fin efficiency and total heat dissipation rate (W) for an insulated-tip cylindrical aluminum pin fin using Python, and write deliverables/thermal_summary.json.',
    files: {
      'fin_params.csv':
        'parameter,value,unit\ndiameter_mm,10,mm\nlength_mm,120,mm\nk_w_mk,205,W/(m*K)\nh_w_m2k,42,W/(m^2*K)\nt_base_c,95,C\nt_amb_c,25,C\n',
    },
  },
  'circuit-rc-03': {
    id: 'circuit-rc-03',
    title: 'RC Step Response & Settling Time',
    instruction:
      'Inspect /app/circuit_net.json, compute time constant tau (ms), 99% settling time (ms), and capacitor voltage at t = 15 ms in Python, and write deliverables/transient_output.json.',
    files: {
      'circuit_net.json': JSON.stringify(
        {
          v_source_v: 12.0,
          r_ohm: 4700,
          c_uf: 2.2,
          eval_time_ms: 15,
        },
        null,
        2
      ),
    },
  },
};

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
      description: 'Read a UTF-8 file relative to workdir.',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' } },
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

function collectFilesRecursive(baseDir: string, currentDir: string, out: Array<{ path: string; size: number; content: string }>) {
  for (const entry of fs.readdirSync(currentDir, { withFileTypes: true })) {
    const full = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      collectFilesRecursive(baseDir, full, out);
    } else if (entry.isFile()) {
      const rel = path.relative(baseDir, full).replace(/\\/g, '/');
      const raw = fs.readFileSync(full);
      out.push({
        path: rel,
        size: raw.byteLength,
        content: raw.subarray(0, 32768).toString('utf8'),
      });
    }
  }
}

async function runApp() {
  const app = express();
  app.use(express.json({ limit: '1mb' }));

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
        const treeData = (await treeResp.json()) as { tree?: Array<{ path?: string }> };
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

    // 2. Also check google-research/ple dev_set.yaml for task IDs / checksums
    try {
      const devSetResp = await fetch(
        'https://raw.githubusercontent.com/google-research/ple/main/dev_set.yaml',
        {
          headers: { 'User-Agent': 'ple-submission-workbench' },
          signal: AbortSignal.timeout(8000),
        }
      );
      if (devSetResp.ok) {
        const text = await devSetResp.text();
        const idMatches = text.matchAll(/(?:^|\n)\s*-?\s*(?:id|task_id|name)\s*:\s*["']?([a-zA-Z0-9._-]+)["']?/g);
        for (const m of idMatches) {
          const id = m[1];
          if (id && !seen.has(id)) {
            seen.add(id);
            discovered.push({ id, source: 'github' });
          }
        }
      } else {
        notes.push(`google-research/ple dev_set.yaml returned HTTP ${devSetResp.status}`);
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

  app.get('/api/nim/status', (_req: Request, res: Response) => {
    const key = process.env.NVIDIA_API_KEY?.trim() || '';
    res.json({
      configured: key.length > 0,
      endpoint: NIM_CHAT_URL,
      tasks: Object.values(SAMPLE_TASKS).map((t) => ({
        id: t.id,
        title: t.title,
        instruction: t.instruction,
      })),
    });
  });

  app.post('/api/nim/test-artifact', async (req: Request, res: Response) => {
    const apiKey = process.env.NVIDIA_API_KEY?.trim();
    if (!apiKey) {
      res.status(400).json({
        error:
          'NVIDIA_API_KEY is not configured in server environment. Add NVIDIA_API_KEY in AI Studio Settings -> Secrets and retry.',
      });
      return;
    }

    const body = req.body as Record<string, unknown>;
    const rawModel = typeof body.modelId === 'string' ? body.modelId.trim() : '';
    const modelName = rawModel.replace(/^(openai-compatible|google-cloud)\//, '') || 'nvidia/nemotron-3-ultra-550b-a55b';
    const requestedTaskId = typeof body.taskId === 'string' && body.taskId.trim() ? body.taskId.trim().replace(/[^a-zA-Z0-9._-]/g, '_') : 'beam-deflection-01';
    const seed = SAMPLE_TASKS[requestedTaskId];
    const taskId = requestedTaskId;
    const customInstruction =
      typeof body.customInstruction === 'string' && body.customInstruction.trim().length > 0
        ? body.customInstruction.trim()
        : seed?.instruction || `Solve engineering task ${taskId} and write deliverables/result.json.`;
    const starterSpec = typeof body.starterSpec === 'string' && body.starterSpec.trim().length > 0 ? body.starterSpec.trim() : '';
    const systemPrompt =
      typeof body.systemPrompt === 'string' && body.systemPrompt.trim().length > 0
        ? body.systemPrompt.trim()
        : 'You are a physical engineering agent. Inspect workdir, run Python calculations, write exact deliverable files, and summarize deliverables concisely.';
    const maxTokens = Math.min(Math.max(Number(body.maxTokens) || 4096, 256), 8192);

    const tempWorkdir = fs.mkdtempSync(path.join(os.tmpdir(), 'ple-nim-test-'));
    const trace: Array<{
      step: number;
      direction: string;
      type: string;
      summary: string;
      payload: unknown;
    }> = [];

    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let finalMessage = '';
    const startedAt = Date.now();

    try {
      const seedFiles: Record<string, string> = seed
        ? { ...seed.files }
        : {
            'task_input.txt':
              starterSpec ||
              `Task ID: ${taskId}\nNote: Official HuggingFace dev dataset files are gated. Provide input specs in Starter Spec or run on Docker host via eval/run.py --tasks ${taskId}.\n`,
          };

      if (seed && starterSpec) {
        seedFiles['extra_spec.txt'] = starterSpec;
      }

      for (const [relPath, fileContent] of Object.entries(seedFiles)) {
        const dest = resolveConfinedPath(tempWorkdir, relPath);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, fileContent, 'utf8');
      }

      trace.push({
        step: 1,
        direction: 'orchestrator->harness',
        type: 'task',
        summary: `Initialized isolated workdir for ${taskId} using ${modelName}`,
        payload: {
          type: 'task',
          protocol: 1,
          session: taskId,
          instruction: customInstruction,
          workdir: '/app',
        },
      });

      const messages: Array<Record<string, unknown>> = [
        { role: 'system', content: systemPrompt },
        {
          role: 'user',
          content: `Current working directory: . (use relative paths such as beam_spec.json and deliverables/beam_report.json inside Python scripts; create parent directories with os.makedirs(..., exist_ok=True)).\nTask Instruction:\n${customInstruction}\n\nUse the provided tools to inspect files, verify calculations in Python, write the requested deliverable, and finish with a concise summary naming each deliverable path.`,
        },
      ];

      const maxTurns = 8;
      for (let turn = 0; turn < maxTurns; turn++) {
        const nimResp = await fetch(NIM_CHAT_URL, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            model: modelName,
            messages,
            tools: TOOL_DEFINITIONS,
            max_tokens: maxTokens,
            temperature: 0.2,
          }),
          signal: AbortSignal.timeout(90000),
        });

        if (!nimResp.ok) {
          const errText = await nimResp.text();
          res.status(502).json({
            error: `NVIDIA NIM returned HTTP ${nimResp.status}: ${errText.slice(0, 500)}`,
            trace,
          });
          return;
        }

        const data = (await nimResp.json()) as {
          choices?: Array<{
            message?: {
              role?: string;
              content?: string | null;
              tool_calls?: Array<{
                id: string;
                type: string;
                function: { name: string; arguments: string };
              }>;
            };
          }>;
          usage?: { prompt_tokens?: number; completion_tokens?: number };
        };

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

        messages.push(msg as Record<string, unknown>);
        const toolCalls = msg.tool_calls || [];

        if (toolCalls.length === 0) {
          finalMessage = (msg.content || '').trim() || 'Task completed.';
          break;
        }

        for (const call of toolCalls) {
          let args: Record<string, unknown> = {};
          try {
            args = JSON.parse(call.function.arguments || '{}');
          } catch {
            args = {};
          }

          let toolOutput = '';
          const fnName = call.function.name;

          try {
            if (fnName === 'list_files') {
              const listed: Array<{ path: string; size: number; content: string }> = [];
              collectFilesRecursive(tempWorkdir, tempWorkdir, listed);
              toolOutput = JSON.stringify(listed.map((f) => ({ path: f.path, size: f.size })));
            } else if (fnName === 'read_file') {
              const target = resolveConfinedPath(tempWorkdir, String(args.path || ''));
              toolOutput = fs.existsSync(target)
                ? fs.readFileSync(target, 'utf8').slice(0, 20000)
                : `ERROR: file not found (${String(args.path || '')})`;
            } else if (fnName === 'write_file') {
              const rel = String(args.path || '');
              const target = resolveConfinedPath(tempWorkdir, rel);
              fs.mkdirSync(path.dirname(target), { recursive: true });
              const content = String(args.content || '');
              fs.writeFileSync(target, content, 'utf8');
              toolOutput = `Wrote ${Buffer.byteLength(content, 'utf8')} bytes to ${rel}`;
            } else if (fnName === 'run_python') {
              const scriptRel = String(args.script_name || 'solve.py').replace(/[^a-zA-Z0-9._/-]/g, '_');
              const target = resolveConfinedPath(tempWorkdir, scriptRel.endsWith('.py') ? scriptRel : `${scriptRel}.py`);
              fs.mkdirSync(path.dirname(target), { recursive: true });
              fs.writeFileSync(target, String(args.code || ''), 'utf8');
              const { stdout, stderr } = await execFileAsync('python3', [target], {
                cwd: tempWorkdir,
                timeout: 15000,
                shell: false,
              });
              toolOutput = `exit_code=0\n${stdout}${stderr}`.slice(0, 12000);
            } else {
              toolOutput = `Unknown tool: ${fnName}`;
            }
          } catch (toolErr) {
            toolOutput = `Tool error: ${toolErr instanceof Error ? toolErr.message : String(toolErr)}`;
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
            tool_call_id: call.id,
            content: toolOutput,
          });
        }
      }

      if (!finalMessage) {
        finalMessage = `Completed ${maxTurns} agent turns for ${taskId}. Inspect generated deliverables in artifacts/${taskId}/files.`;
      }

      trace.push({
        step: trace.length + 1,
        direction: 'harness->orchestrator',
        type: 'done',
        summary: 'Harness emitted final done message',
        payload: { type: 'done', final_message: finalMessage },
      });

      const producedFiles: Array<{ path: string; size: number; content: string }> = [];
      collectFilesRecursive(tempWorkdir, tempWorkdir, producedFiles);

      const harnessHash = crypto
        .createHash('sha256')
        .update(`${modelName}:${systemPrompt}:${taskId}`)
        .digest('hex')
        .slice(0, 16);

      res.json({
        ok: true,
        taskId,
        model: modelName,
        durationMs: Date.now() - startedAt,
        usage: {
          input_tokens: totalInputTokens,
          output_tokens: totalOutputTokens,
        },
        finalMessage,
        manifestPreview: {
          task_id: taskId,
          model_api: `openai-compatible/${modelName}`,
          harness_sha256_prefix: harnessHash,
          usable: producedFiles.some((f) => f.path.startsWith('deliverables/')),
          generated_at: new Date().toISOString(),
        },
        files: producedFiles,
        trace,
      });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Unexpected server error running NIM artifact test',
        trace,
      });
    } finally {
      fs.rmSync(tempWorkdir, { recursive: true, force: true });
    }
  });

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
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

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`PLE Workbench server listening on http://0.0.0.0:${PORT}`);
  });
}

runApp();
