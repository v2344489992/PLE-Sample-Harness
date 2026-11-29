import { AlertTriangle, Check, Copy, Download, FileText, Play, RefreshCw } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { LLAMA_MODEL_SPECS, PROVIDER_PRESETS } from '../engine/presets';
import { OFFLINE_29_DEV_TASKS } from '../engine/writeupData';
import { FailureCategory, SubmissionConfig } from '../types/ple';

const FAILURE_CATEGORIES: FailureCategory[] = [
  'None',
  'Drawing Callout',
  'Code Clause',
  'Unit Error',
  'Stopped Early',
  'Solver Setup',
  'Other',
];

interface ArtifactTestViewProps {
  config: SubmissionConfig;
  focusedTaskId?: string | null;
  onRecordTaskResult?: (
    taskId: string,
    summary: {
      tokensUsed: number;
      runtimeSec: number;
      finalMessage: string;
      deliverableCount: number;
      usable: boolean;
      failureCategory: FailureCategory;
      failureReason?: string;
    }
  ) => void;
}

interface NimStatusResponse {
  configured: boolean;
  endpoint: string;
  datasetRepo?: string;
}

interface NimTestResult {
  ok: boolean;
  taskId: string;
  model: string;
  durationMs: number;
  usage: {
    input_tokens: number;
    output_tokens: number;
  };
  finalMessage: string;
  suggestedFailureCategory?: FailureCategory;
  failureReason?: string;
  skippedFiles?: Array<{ path: string; reason: string }>;
  templateReference?: {
    available: boolean;
    finalMessage: string;
  };
  manifestPreview: {
    task_id: string;
    model_api: string;
    harness_sha256_prefix: string;
    usable: boolean;
    generated_at: string;
  };
  files: Array<{
    path: string;
    size: number;
    content: string;
    isDeliverable?: boolean;
  }>;
  trace: Array<{
    step: number;
    direction: string;
    type: string;
    summary: string;
    payload: unknown;
  }>;
}

type TestBackendMode = 'nim' | 'llamacpp';

const NIM_MODELS = PROVIDER_PRESETS['nvidia-nim'].suggestedModels.map((m) =>
  m.replace(/^openai-compatible\//, '')
);

const LLAMA_MODELS = [
  LLAMA_MODEL_SPECS['gemma4-26b-a4b'].id,
  LLAMA_MODEL_SPECS['inkling-2-mini'].id,
];

function isDeliverableFilePath(p: string): boolean {
  if (p === '.keep' || p.endsWith('/.keep')) return false;
  return p.startsWith('deliverables/') || p.startsWith('output/') || p.includes('/output/');
}

export function ArtifactTestView({
  config,
  focusedTaskId,
  onRecordTaskResult,
}: ArtifactTestViewProps) {
  const [status, setStatus] = useState<NimStatusResponse | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [loadingStatus, setLoadingStatus] = useState<boolean>(true);

  const [testBackend, setTestBackend] = useState<TestBackendMode>(() =>
    config.providerRoute === 'local-llamacpp' ? 'llamacpp' : 'nim'
  );
  const [selectedTaskId, setSelectedTaskId] = useState<string>(
    focusedTaskId || OFFLINE_29_DEV_TASKS[0]?.id || 'backfeed-energization-reply'
  );
  const [customInstruction, setCustomInstruction] = useState<string>('');
  const [starterSpec, setStarterSpec] = useState<string>('');
  const [selectedModel, setSelectedModel] = useState<string>(() => {
    const clean = config.modelId.replace(/^(openai-compatible|google-cloud)\//, '');
    return NIM_MODELS.includes(clean) ? clean : NIM_MODELS[0];
  });
  const [llamaEndpoint, setLlamaEndpoint] = useState<string>(() =>
    config.llamaTopology === 'kaggle-tunnel' || config.executionPattern === 'kaggle-pattern-a'
      ? config.localTunnelUrl
      : config.providerRoute === 'local-llamacpp' && config.baseUrl
      ? config.baseUrl
      : 'http://127.0.0.1:8080/v1'
  );
  const [llamaModel, setLlamaModel] = useState<string>(() => {
    const clean = config.modelId.replace(/^(openai-compatible|google-cloud)\//, '');
    return LLAMA_MODELS.includes(clean) ? clean : LLAMA_MODELS[0];
  });

  const [hfConfigured, setHfConfigured] = useState<boolean>(false);
  const [streamingPreview, setStreamingPreview] = useState<boolean>(false);
  const [streamedPreviewFiles, setStreamedPreviewFiles] = useState<Array<{ path: string; size: number }>>([]);
  const [streamError, setStreamError] = useState<string | null>(null);

  const [running, setRunning] = useState<boolean>(false);
  const [runError, setRunError] = useState<string | null>(null);
  const [result, setResult] = useState<NimTestResult | null>(null);
  const [selectedFilePath, setSelectedFilePath] = useState<string | null>(null);
  const [selectedFailureCategory, setSelectedFailureCategory] = useState<FailureCategory>('None');
  const [copiedFile, setCopiedFile] = useState<boolean>(false);
  const [savedToTracker, setSavedToTracker] = useState<boolean>(false);

  const previewSeqRef = useRef<number>(0);

  const fetchHfTaskPreview = useCallback(async (id: string) => {
    const seq = ++previewSeqRef.current;
    setStreamingPreview(true);
    setStreamError(null);
    try {
      const resp = await fetch(`/api/hf/task/${encodeURIComponent(id)}`);
      const data = await resp.json();
      if (seq !== previewSeqRef.current) return;
      if (!resp.ok) {
        setStreamError(data.error || `Failed streaming ${id} from Hugging Face.`);
        return;
      }
      if (data.instruction) {
        setCustomInstruction(data.instruction);
      } else {
        setStreamError(`No instruction.md found in dataset for "${id}".`);
      }
      setStreamedPreviewFiles(Array.isArray(data.files) ? data.files : []);
    } catch (err) {
      if (seq !== previewSeqRef.current) return;
      setStreamError(err instanceof Error ? err.message : 'Network error streaming Hugging Face task.');
    } finally {
      if (seq === previewSeqRef.current) {
        setStreamingPreview(false);
      }
    }
  }, []);

  useEffect(() => {
    const targetId = focusedTaskId || selectedTaskId;
    if (focusedTaskId && focusedTaskId !== selectedTaskId) {
      setSelectedTaskId(focusedTaskId);
    }
    if (hfConfigured && targetId) {
      fetchHfTaskPreview(targetId);
    }
  }, [focusedTaskId, hfConfigured, fetchHfTaskPreview]);

  const fetchStatus = useCallback(async () => {
    setLoadingStatus(true);
    setStatusError(null);
    try {
      const [nimResp, hfResp] = await Promise.all([fetch('/api/nim/status'), fetch('/api/hf/status')]);
      if (!nimResp.ok) {
        throw new Error(`Status check failed (${nimResp.status})`);
      }
      const data = (await nimResp.json()) as NimStatusResponse;
      setStatus(data);
      if (hfResp.ok) {
        const hfData = (await hfResp.json()) as { configured?: boolean };
        setHfConfigured(Boolean(hfData.configured));
      }
    } catch (err) {
      setStatusError(err instanceof Error ? err.message : 'Unable to reach test backend.');
    } finally {
      setLoadingStatus(false);
    }
  }, []);

  useEffect(() => {
    fetchStatus();
  }, [fetchStatus]);

  const handleTaskChange = (id: string) => {
    setSelectedTaskId(id);
    setStreamedPreviewFiles([]);
    setStreamError(null);
    setCustomInstruction('');
    if (hfConfigured) {
      fetchHfTaskPreview(id);
    }
  };

  const handleRunNimTest = async () => {
    setRunning(true);
    setRunError(null);
    setResult(null);
    setSavedToTracker(false);
    try {
      const resp = await fetch('/api/nim/test-artifact', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          taskId: selectedTaskId,
          modelId: selectedModel,
          customInstruction,
          starterSpec,
          systemPrompt: config.systemPrompt,
          harnessNote: config.harnessNote,
          maxTokens: Math.min(config.maxTokens, 8192),
        }),
      });
      const data = await resp.json();
      if (!resp.ok) {
        setRunError(data.error || `Test failed with status ${resp.status}`);
        return;
      }
      const typed = data as NimTestResult;
      const modelTag: FailureCategory =
        typed.suggestedFailureCategory && FAILURE_CATEGORIES.includes(typed.suggestedFailureCategory)
          ? typed.suggestedFailureCategory
          : typed.manifestPreview.usable
          ? 'None'
          : 'Stopped Early';
      setResult(typed);
      setSelectedFailureCategory(modelTag);
      const deliverable = typed.files.find((f) => f.isDeliverable || isDeliverableFilePath(f.path));
      setSelectedFilePath(deliverable?.path || typed.files[0]?.path || null);

      if (onRecordTaskResult) {
        const deliverableCount = typed.files.filter((f) => f.isDeliverable || isDeliverableFilePath(f.path)).length;
        onRecordTaskResult(typed.taskId, {
          tokensUsed: typed.usage.input_tokens + typed.usage.output_tokens,
          runtimeSec: Number((typed.durationMs / 1000).toFixed(1)),
          finalMessage: typed.finalMessage,
          deliverableCount,
          usable: typed.manifestPreview.usable,
          failureCategory: modelTag,
          failureReason: typed.failureReason,
        });
        setSavedToTracker(true);
      }
    } catch (err) {
      setRunError(err instanceof Error ? err.message : 'Network error executing artifact test.');
    } finally {
      setRunning(false);
    }
  };

  const handleRunLlamaTest = async () => {
    setRunning(true);
    setRunError(null);
    setResult(null);
    setSavedToTracker(false);

    const startedAt = Date.now();
    const trace: NimTestResult['trace'] = [];
    let sessionId: string | null = null;
    let totalIn = 0;
    let totalOut = 0;
    let finalMessage = '';

    const cleanEndpoint = llamaEndpoint.trim().replace(/\/+$/, '');
    if (!cleanEndpoint) {
      setRunError('Enter a valid llama-server OpenAI-compatible base URL (e.g. http://127.0.0.1:8080/v1).');
      setRunning(false);
      return;
    }

    try {
      const sessionResp = await fetch('/api/sandbox/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          taskId: selectedTaskId,
          starterSpec,
        }),
      });
      const sessionData = await sessionResp.json();
      if (!sessionResp.ok || !sessionData.sessionId) {
        throw new Error(sessionData.error || 'Failed to initialize isolated sandbox session.');
      }
      sessionId = sessionData.sessionId as string;

      const isPlaceholder = /^Solve dev task\s+/i.test(customInstruction.trim());
      const effectiveInstruction =
        (!isPlaceholder && customInstruction.trim()) ||
        (typeof sessionData.instruction === 'string' && sessionData.instruction.trim()) ||
        customInstruction.trim();
      if (!effectiveInstruction) {
        throw new Error(`No dataset instruction.md loaded for task "${selectedTaskId}".`);
      }

      trace.push({
        step: 1,
        direction: 'orchestrator->harness',
        type: 'task',
        summary: `Initialized sandbox for ${selectedTaskId} targeting ${cleanEndpoint} (${llamaModel})`,
        payload: {
          type: 'task',
          protocol: 1,
          session: selectedTaskId,
          seedFiles: sessionData.seedFiles,
        },
      });

      const sysPrompt =
        config.systemPrompt.trim() ||
        'You are a physical engineering agent. Inspect workdir, run Python calculations, write exact deliverable files, and summarize deliverables concisely.';

      const messages: Array<Record<string, unknown>> = [
        { role: 'system', content: sysPrompt },
        {
          role: 'user',
          content: `Current working directory: . (Important: if task instructions reference absolute paths like '/filesystem/...' or '/app/...', strip the leading '/' in Python scripts and use relative paths such as 'filesystem/...' from CWD '.'; create parent directories with os.makedirs(..., exist_ok=True)).\nSandbox Environment: Python 3.11 standard library ONLY (no internet, no pip/apt, no pandas/openpyxl — parse .xlsx via zipfile + xml.etree.ElementTree and write archives via zipfile).\nTask Instruction:\n${effectiveInstruction}\n\nUse the provided tools to inspect files (start with list_files), verify calculations in Python, write every requested deliverable file, and finish with a concise summary naming each deliverable path.`,
        },
      ];

      const maxTurns = 20;
      let turnsUsed = 0;
      for (let turn = 0; turn < maxTurns; turn++) {
        turnsUsed = turn + 1;
        const llmResp = await fetch(`${cleanEndpoint}/chat/completions`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer dummy-local-key',
          },
          body: JSON.stringify({
            model: llamaModel,
            messages,
            tools: sessionData.toolDefinitions,
            max_tokens: Math.min(config.maxTokens, 8192),
            temperature: 0.2,
          }),
        });

        if (!llmResp.ok) {
          const errText = await llmResp.text();
          throw new Error(`llama-server returned HTTP ${llmResp.status}: ${errText.slice(0, 400)}`);
        }

        const data = (await llmResp.json()) as {
          choices?: Array<{
            message?: {
              role?: string;
              content?: string | null;
              tool_calls?: Array<{
                id: string;
                type?: string;
                function: { name: string; arguments: string };
              }>;
            };
          }>;
          usage?: { prompt_tokens?: number; completion_tokens?: number };
        };

        const inTok = Number(data.usage?.prompt_tokens || 0);
        const outTok = Number(data.usage?.completion_tokens || 0);
        totalIn += inTok;
        totalOut += outTok;

        trace.push({
          step: trace.length + 1,
          direction: 'harness->orchestrator',
          type: 'usage',
          summary: `Turn ${turn + 1} usage (${inTok} in / ${outTok} out)`,
          payload: { model: llamaModel, input_tokens: inTok, output_tokens: outTok },
        });

        const msg = data.choices?.[0]?.message;
        if (!msg) break;
        messages.push(msg as Record<string, unknown>);

        const toolCalls = msg.tool_calls || [];
        if (toolCalls.length === 0) {
          finalMessage = (msg.content || '').trim();
          break;
        }

        for (const call of toolCalls) {
          let parsedArgs: Record<string, unknown> = {};
          try {
            parsedArgs = JSON.parse(call.function.arguments || '{}');
          } catch {
            parsedArgs = {};
          }

          const toolResp = await fetch('/api/sandbox/exec-tool', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              sessionId,
              name: call.function.name,
              arguments: parsedArgs,
            }),
          });
          const toolJson = await toolResp.json();
          const toolOutput = toolResp.ok
            ? String(toolJson.output || '')
            : `Tool error: ${toolJson.error || toolResp.status}`;

          trace.push({
            step: trace.length + 1,
            direction: 'harness->orchestrator',
            type: call.function.name === 'run_python' ? 'exec' : call.function.name,
            summary: `${call.function.name}(${JSON.stringify(parsedArgs).slice(0, 90)})`,
            payload: { tool: call.function.name, arguments: parsedArgs, output: toolOutput.slice(0, 1200) },
          });

          messages.push({
            role: 'tool',
            tool_call_id: call.id,
            content: toolOutput,
          });
        }
      }

      if (!finalMessage) {
        try {
          messages.push({
            role: 'user',
            content:
              'Tool budget reached or previous response was empty. Write your final_message.md response now in plain Markdown (no tool calls): summarize your engineering findings, exact deliverable path(s) created (if any), and any remaining blockers.',
          });
          const wrapResp = await fetch(`${cleanEndpoint}/chat/completions`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: 'Bearer dummy-local-key',
            },
            body: JSON.stringify({
              model: llamaModel,
              messages,
              max_tokens: Math.min(config.maxTokens, 8192),
              temperature: 0.2,
            }),
          });
          if (wrapResp.ok) {
            const wrapData = (await wrapResp.json()) as {
              choices?: Array<{ message?: { content?: string | null } }>;
              usage?: { prompt_tokens?: number; completion_tokens?: number };
            };
            const wIn = Number(wrapData.usage?.prompt_tokens || 0);
            const wOut = Number(wrapData.usage?.completion_tokens || 0);
            totalIn += wIn;
            totalOut += wOut;
            finalMessage = (wrapData.choices?.[0]?.message?.content || '').trim();
          }
        } catch {
          // fall through to deterministic fallback below
        }
      }

      if (!finalMessage) {
        finalMessage = `Agent stopped after ${turnsUsed} turns with ${llamaModel} without emitting a text summary.`;
      }

      trace.push({
        step: trace.length + 1,
        direction: 'harness->orchestrator',
        type: 'done',
        summary: 'Harness emitted final done message',
        payload: { type: 'done', final_message: finalMessage },
      });

      const finishResp = await fetch('/api/sandbox/finish', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sessionId,
          model: llamaModel,
          systemPrompt: sysPrompt,
        }),
      });
      sessionId = null;
      const finishData = await finishResp.json();
      if (!finishResp.ok) {
        throw new Error(finishData.error || 'Failed to finalize sandbox session.');
      }

      const producedList = (finishData.files || []) as NimTestResult['files'];
      const skippedWorkspaceFiles = Array.isArray(sessionData.skippedFiles)
        ? (sessionData.skippedFiles as Array<{ path: string; reason: string }>)
        : [];
      const usable = Boolean(finishData.manifestPreview?.usable);

      let modelTag: FailureCategory = usable ? 'None' : turnsUsed >= maxTurns ? 'Stopped Early' : 'Other';
      let failureReason = usable
        ? 'Deliverable written cleanly within turn budget.'
        : `Reached ${turnsUsed}/${maxTurns} sandbox turns without a new deliverable.`;

      let templateRef: { available: boolean; finalMessage: string } = { available: false, finalMessage: '' };
      try {
        const refResp = await fetch(`/api/ple/template-reference/${encodeURIComponent(finishData.taskId)}`);
        if (refResp.ok) {
          const refJson = (await refResp.json()) as { available?: boolean; finalMessage?: string };
          templateRef = {
            available: Boolean(refJson.available),
            finalMessage: String(refJson.finalMessage || ''),
          };
        }
      } catch {
        // optional baseline cross-check
      }

      try {
        const recentTraceText = trace
          .slice(-12)
          .map((t) => `#${t.step} [${t.type}] ${t.summary}`)
          .join('\n');
        const clsResp = await fetch(`${cleanEndpoint}/chat/completions`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer dummy-local-key',
          },
          body: JSON.stringify({
            model: llamaModel,
            messages: [
              {
                role: 'system',
                content:
                  'Classify this engineering agent run into exactly one failureCategory from: ["None", "Drawing Callout", "Code Clause", "Unit Error", "Stopped Early", "Solver Setup", "Other"]. Reply ONLY with JSON {"failureCategory":"...","failureReason":"..."}.',
              },
              {
                role: 'user',
                content: JSON.stringify({
                  taskId: finishData.taskId,
                  usable,
                  turnsUsed,
                  maxTurns,
                  skippedWorkspaceFiles,
                  finalMessage: finalMessage.slice(0, 350),
                  templateBaselineFinalMessage: templateRef.available ? templateRef.finalMessage.slice(0, 800) : null,
                  recentTraceText,
                }),
              },
            ],
            max_tokens: 180,
            temperature: 0,
          }),
        });
        if (clsResp.ok) {
          const clsData = (await clsResp.json()) as {
            choices?: Array<{ message?: { content?: string | null } }>;
          };
          const rawCls = (clsData.choices?.[0]?.message?.content || '').trim();
          const m = rawCls.match(/\{[\s\S]*\}/);
          if (m) {
            const parsed = JSON.parse(m[0]) as { failureCategory?: string; failureReason?: string };
            const valid = FAILURE_CATEGORIES.find(
              (c) => c.toLowerCase() === String(parsed.failureCategory || '').trim().toLowerCase()
            );
            if (valid && (usable || valid !== 'None')) {
              modelTag = valid;
            }
            if (typeof parsed.failureReason === 'string' && parsed.failureReason.trim()) {
              failureReason = parsed.failureReason.trim().slice(0, 220);
            }
          }
        }
      } catch {
        // retain deterministic fallback classification
      }

      const typed: NimTestResult = {
        ok: true,
        taskId: finishData.taskId,
        model: llamaModel,
        durationMs: Date.now() - startedAt,
        usage: { input_tokens: totalIn, output_tokens: totalOut },
        finalMessage,
        suggestedFailureCategory: modelTag,
        failureReason,
        skippedFiles: skippedWorkspaceFiles,
        templateReference: templateRef,
        manifestPreview: finishData.manifestPreview,
        files: producedList,
        trace,
      };
      setResult(typed);
      setSelectedFailureCategory(modelTag);
      const deliverable = typed.files.find((f) => f.isDeliverable || isDeliverableFilePath(f.path));
      setSelectedFilePath(deliverable?.path || typed.files[0]?.path || null);

      if (onRecordTaskResult) {
        const deliverableCount = typed.files.filter((f) => f.isDeliverable || isDeliverableFilePath(f.path)).length;
        onRecordTaskResult(typed.taskId, {
          tokensUsed: typed.usage.input_tokens + typed.usage.output_tokens,
          runtimeSec: Number((typed.durationMs / 1000).toFixed(1)),
          finalMessage: typed.finalMessage,
          deliverableCount,
          usable: typed.manifestPreview.usable,
          failureCategory: modelTag,
          failureReason,
        });
        setSavedToTracker(true);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed contacting local llama-server.';
      setRunError(
        `${msg}\n\nVerify llama-server is running with --jinja --host 0.0.0.0 --port 8080 and accepts requests from this browser origin.`
      );
      if (sessionId) {
        fetch('/api/sandbox/finish', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sessionId, model: llamaModel }),
        }).catch(() => {});
      }
    } finally {
      setRunning(false);
    }
  };

  const handleSaveToTracker = () => {
    if (!result || !onRecordTaskResult) return;
    const deliverableCount = result.files.filter((f) => f.isDeliverable || isDeliverableFilePath(f.path)).length;
    onRecordTaskResult(result.taskId, {
      tokensUsed: result.usage.input_tokens + result.usage.output_tokens,
      runtimeSec: Number((result.durationMs / 1000).toFixed(1)),
      finalMessage: result.finalMessage,
      deliverableCount,
      usable: result.manifestPreview.usable,
      failureCategory: selectedFailureCategory,
      failureReason: result.failureReason,
    });
    setSavedToTracker(true);
  };

  const activeFile =
    result?.files.find((f) => f.path === selectedFilePath) || result?.files[0] || null;

  const handleCopyFile = async () => {
    if (!activeFile) return;
    await navigator.clipboard.writeText(activeFile.content);
    setCopiedFile(true);
    setTimeout(() => setCopiedFile(false), 1500);
  };

  const isOfficialDevTask = OFFLINE_29_DEV_TASKS.some((t) => t.id === selectedTaskId);

  return (
    <div className="space-y-6">
      {/* Server Key Readiness Notice */}
      {!loadingStatus && !hfConfigured && (
        <div className="bg-[#111A2B] border border-amber-500/40 rounded-lg p-5 flex items-start gap-3">
          <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
          <div className="text-xs leading-relaxed">
            <div className="font-semibold text-amber-300">
              HF_TOKEN is not set in server environment
            </div>
            <p className="text-slate-300 mt-1">
              Add <span className="font-mono text-slate-100">HF_TOKEN</span> in AI Studio{' '}
              <span className="font-medium text-slate-100">Settings → Secrets</span> with read access to{' '}
              <span className="font-mono text-slate-100">google/physical-engineerings-last-exam</span> to stream dataset tasks.
            </p>
          </div>
        </div>
      )}

      {testBackend === 'nim' && status && !status.configured && (
        <div className="bg-[#111A2B] border border-amber-500/40 rounded-lg p-5 flex items-start gap-3">
          <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
          <div className="text-xs leading-relaxed">
            <div className="font-semibold text-amber-300">
              NVIDIA_API_KEY is not set in server environment
            </div>
            <p className="text-slate-300 mt-1">
              Add <span className="font-mono text-slate-100">NVIDIA_API_KEY</span> in AI Studio{' '}
              <span className="font-medium text-slate-100">Settings → Secrets</span>, or switch to{' '}
              <span className="font-medium text-slate-100">Local llama.cpp</span> mode below.
            </p>
          </div>
        </div>
      )}

      {statusError && (
        <div className="bg-[#111A2B] border border-red-500/40 rounded-lg p-4 text-xs text-red-300">
          {statusError}
        </div>
      )}

      {/* Test Configuration Card */}
      <div className="bg-[#111A2B] border border-slate-800/90 rounded-lg p-6">
        <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4 mb-5 pb-4 border-b border-slate-800/80">
          <div>
            <h2 className="text-base font-semibold text-slate-100">
              Run 1 Task First ({testBackend === 'nim' ? 'NVIDIA NIM Live Test' : 'Local llama.cpp Live Test'})
            </h2>
            <p className="text-xs text-slate-400 mt-0.5">
              Validates tool calling, Python execution, and deliverable output by streaming a single dataset task from{' '}
              <span className="font-mono text-slate-300">google/physical-engineerings-last-exam</span>.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-3 shrink-0">
            <div className="inline-flex p-0.5 bg-[#0B111E] border border-slate-800 rounded-md">
              <button
                type="button"
                onClick={() => setTestBackend('nim')}
                className={`px-3 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap ${
                  testBackend === 'nim'
                    ? 'bg-amber-500 text-slate-950 font-semibold'
                    : 'text-slate-400 hover:text-slate-100'
                }`}
              >
                NVIDIA NIM (Server Key)
              </button>
              <button
                type="button"
                onClick={() => setTestBackend('llamacpp')}
                className={`px-3 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap ${
                  testBackend === 'llamacpp'
                    ? 'bg-amber-500 text-slate-950 font-semibold'
                    : 'text-slate-400 hover:text-slate-100'
                }`}
              >
                Local llama.cpp (Browser → Sandbox)
              </button>
            </div>

            <button
              type="button"
              onClick={fetchStatus}
              disabled={loadingStatus}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-200 bg-[#162032] border border-slate-700/80 hover:border-amber-500/60 rounded-md transition-colors whitespace-nowrap shrink-0"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loadingStatus ? 'animate-spin' : ''}`} />
              <span>Refresh Secrets</span>
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
          <div>
            <label htmlFor="nim-task" className="block text-xs font-medium text-slate-300 mb-1.5">
              Dataset Task ID (29 Official Public Dev Tasks · HF Streaming)
            </label>
            <div className="flex gap-2">
              <select
                id="nim-task"
                value={isOfficialDevTask ? selectedTaskId : '__custom__'}
                onChange={(e) => {
                  if (e.target.value !== '__custom__') handleTaskChange(e.target.value);
                }}
                className="flex-1 px-3 py-2 text-xs font-mono bg-[#0B111E] border border-slate-700/80 rounded-md text-slate-100 focus:outline-none focus:border-amber-500"
              >
                <optgroup label="29 Official Public Dev Tasks (google/physical-engineerings-last-exam)">
                  {OFFLINE_29_DEV_TASKS.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.id} ({t.domain})
                    </option>
                  ))}
                </optgroup>
                {!isOfficialDevTask && (
                  <option value="__custom__">Dataset Task: {selectedTaskId}</option>
                )}
              </select>
            </div>
            <div className="mt-2 flex items-center gap-2">
              <input
                type="text"
                aria-label="Explicit dataset task ID"
                value={selectedTaskId}
                onChange={(e) => setSelectedTaskId(e.target.value)}
                className="flex-1 px-3 py-1.5 text-xs font-mono bg-[#0B111E] border border-slate-800 rounded-md text-slate-300 focus:outline-none focus:border-amber-500"
                placeholder="Or type any HF dataset task ID"
              />
              <button
                type="button"
                onClick={() => fetchHfTaskPreview(selectedTaskId)}
                disabled={streamingPreview || !hfConfigured}
                title={hfConfigured ? 'Stream instruction.md and input files for this dataset task' : 'Set HF_TOKEN in Secrets first'}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-[#162032] border border-slate-700/80 hover:border-amber-500/60 disabled:opacity-50 text-amber-300 rounded-md whitespace-nowrap"
              >
                <Download className="w-3.5 h-3.5" />
                <span>{streamingPreview ? 'Streaming...' : 'Stream Task from HF'}</span>
              </button>
            </div>
            {streamError && (
              <div className="mt-2 text-[11px] text-red-300 font-mono">{streamError}</div>
            )}
            {streamedPreviewFiles.length > 0 && (
              <div className="mt-2 text-[11px] text-emerald-400 font-mono">
                Streamed {streamedPreviewFiles.length} file(s):{' '}
                {streamedPreviewFiles.slice(0, 5).map((f) => f.path).join(', ')}
                {streamedPreviewFiles.length > 5 ? ` (+${streamedPreviewFiles.length - 5} more)` : ''}
              </div>
            )}
          </div>

          {testBackend === 'nim' ? (
            <div>
              <label htmlFor="nim-model" className="block text-xs font-medium text-slate-300 mb-1.5">
                NVIDIA NIM Model ID
              </label>
              <input
                id="nim-model"
                type="text"
                value={selectedModel}
                onChange={(e) => setSelectedModel(e.target.value)}
                className="w-full px-3 py-2 text-xs font-mono bg-[#0B111E] border border-slate-700/80 rounded-md text-slate-100 focus:outline-none focus:border-amber-500"
              />
              <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1">
                {NIM_MODELS.map((m) => (
                  <button
                    key={m}
                    type="button"
                    onClick={() => setSelectedModel(m)}
                    className="text-[11px] font-mono text-amber-400/90 hover:text-amber-300 underline underline-offset-2"
                  >
                    {m.split('/').slice(-1)[0]}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <div className="space-y-3">
              <div>
                <label htmlFor="llama-url" className="block text-xs font-medium text-slate-300 mb-1.5">
                  llama-server OpenAI Endpoint (Browser Direct)
                </label>
                <input
                  id="llama-url"
                  type="text"
                  value={llamaEndpoint}
                  onChange={(e) => setLlamaEndpoint(e.target.value)}
                  placeholder="http://127.0.0.1:8080/v1"
                  className="w-full px-3 py-2 text-xs font-mono bg-[#0B111E] border border-slate-700/80 rounded-md text-slate-100 focus:outline-none focus:border-amber-500"
                />
                <div className="mt-1.5 flex flex-wrap gap-x-3 gap-y-1 text-[11px] font-mono">
                  <button
                    type="button"
                    onClick={() => setLlamaEndpoint('http://127.0.0.1:8080/v1')}
                    className="text-amber-400/90 hover:text-amber-300 underline underline-offset-2"
                  >
                    127.0.0.1:8080/v1
                  </button>
                  <button
                    type="button"
                    onClick={() => setLlamaEndpoint(config.localTunnelUrl)}
                    className="text-slate-400 hover:text-slate-200 underline underline-offset-2"
                  >
                    Kaggle Tunnel URL
                  </button>
                </div>
              </div>

              <div>
                <label htmlFor="llama-model" className="block text-xs font-medium text-slate-300 mb-1.5">
                  Model Identifier
                </label>
                <input
                  id="llama-model"
                  type="text"
                  value={llamaModel}
                  onChange={(e) => setLlamaModel(e.target.value)}
                  className="w-full px-3 py-2 text-xs font-mono bg-[#0B111E] border border-slate-700/80 rounded-md text-slate-100 focus:outline-none focus:border-amber-500"
                />
                <div className="mt-1.5 flex flex-wrap gap-x-3 gap-y-1">
                  {LLAMA_MODELS.map((m) => (
                    <button
                      key={m}
                      type="button"
                      onClick={() => setLlamaModel(m)}
                      className="text-[11px] font-mono text-amber-400/90 hover:text-amber-300 underline underline-offset-2"
                    >
                      {m}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          )}
        </div>

        <div className="mt-4 grid grid-cols-1 lg:grid-cols-2 gap-4">
          <div>
            <label htmlFor="nim-instr" className="block text-xs font-medium text-slate-300 mb-1.5">
              Task Instruction
            </label>
            <textarea
              id="nim-instr"
              rows={4}
              value={customInstruction}
              onChange={(e) => setCustomInstruction(e.target.value)}
              className="w-full px-3 py-2 text-xs font-mono bg-[#0B111E] border border-slate-700/80 rounded-md text-slate-100 focus:outline-none focus:border-amber-500 leading-relaxed"
            />
          </div>
          <div>
            <label htmlFor="nim-spec" className="block text-xs font-medium text-slate-300 mb-1.5">
              Optional Extra Guidance File (extra_spec.txt)
            </label>
            <textarea
              id="nim-spec"
              rows={4}
              value={starterSpec}
              onChange={(e) => setStarterSpec(e.target.value)}
              placeholder="Optional notes or constraints written to extra_spec.txt alongside streamed dataset files..."
              className="w-full px-3 py-2 text-xs font-mono bg-[#0B111E] border border-slate-700/80 rounded-md text-slate-100 placeholder:text-slate-600 focus:outline-none focus:border-amber-500 leading-relaxed"
            />
          </div>
        </div>

        <div className="mt-5 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 pt-4 border-t border-slate-800/80">
          {testBackend === 'nim' ? (
            <div className="text-xs text-slate-400">
              Secrets:{' '}
              <span className={status?.configured ? 'text-emerald-400 font-medium' : 'text-amber-400 font-medium'}>
                {status?.configured ? 'NVIDIA_API_KEY OK' : 'NVIDIA_API_KEY unset'}
              </span>
              <span className="mx-1.5 text-slate-600" aria-hidden="true">·</span>
              <span className={hfConfigured ? 'text-emerald-400 font-medium' : 'text-amber-400 font-medium'}>
                {hfConfigured ? 'HF_TOKEN OK' : 'HF_TOKEN unset'}
              </span>
              <span className="mx-1.5 text-slate-600" aria-hidden="true">·</span>
              <span>Dataset-only Python 3.11 workdir</span>
            </div>
          ) : (
            <div className="text-xs text-slate-400">
              <span className="text-emerald-400 font-medium">Browser-direct /v1/chat/completions</span>
              <span className="mx-1.5 text-slate-600" aria-hidden="true">·</span>
              <span className={hfConfigured ? 'text-emerald-400 font-medium' : 'text-amber-400 font-medium'}>
                {hfConfigured ? 'HF_TOKEN OK' : 'HF_TOKEN unset'}
              </span>
              <span className="mx-1.5 text-slate-600" aria-hidden="true">·</span>
              <span>Dataset-only Python 3.11 sandbox (/api/sandbox/*)</span>
            </div>
          )}

          <button
            type="button"
            onClick={testBackend === 'nim' ? handleRunNimTest : handleRunLlamaTest}
            disabled={running || !hfConfigured || (testBackend === 'nim' && !status?.configured)}
            className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-slate-950 bg-amber-500 hover:bg-amber-400 disabled:opacity-50 disabled:cursor-not-allowed rounded-md transition-colors whitespace-nowrap shrink-0"
          >
            <Play className="w-3.5 h-3.5" />
            <span>
              {running
                ? 'Running 1-Task Agent Loop...'
                : testBackend === 'nim'
                ? 'Run 1-Artifact Test (NIM)'
                : 'Run 1-Artifact Test (llama.cpp)'}
            </span>
          </button>
        </div>
      </div>

      {runError && (
        <div className="bg-[#111A2B] border border-red-500/40 rounded-lg p-4 text-xs text-red-300 font-mono whitespace-pre-wrap">
          {runError}
        </div>
      )}

      {/* Results View */}
      {result && (
        <div className="space-y-6">
          <div className="bg-[#111A2B] border border-slate-800/90 rounded-lg p-5 space-y-4">
            <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
              <div className="grid grid-cols-2 sm:grid-cols-5 gap-5 text-xs flex-1">
                <div>
                  <div className="text-slate-400">Artifact Status</div>
                  <div
                    className={`font-semibold mt-1 ${
                      result.manifestPreview.usable ? 'text-emerald-400' : 'text-red-400'
                    }`}
                  >
                    {result.manifestPreview.usable ? 'Deliverable Written (Ungraded)' : 'No Deliverable Written'}
                  </div>
                </div>
                <div>
                  <div className="text-slate-400">Duration</div>
                  <div className="font-mono tabular-nums text-slate-100 font-semibold mt-1">
                    {(result.durationMs / 1000).toFixed(2)}s
                  </div>
                </div>
                <div>
                  <div className="text-slate-400">Cumulative Tokens</div>
                  <div className="font-mono tabular-nums text-slate-100 font-semibold mt-1">
                    {result.usage.input_tokens.toLocaleString()} in / {result.usage.output_tokens.toLocaleString()} out
                  </div>
                </div>
                <div>
                  <div className="text-slate-400">Model Failure Tag</div>
                  <select
                    aria-label="Model-assigned failure category"
                    value={selectedFailureCategory}
                    onChange={(e) => {
                      setSelectedFailureCategory(e.target.value as FailureCategory);
                      setSavedToTracker(false);
                    }}
                    className="mt-1 bg-[#0B111E] border border-slate-700/80 rounded px-2 py-1 text-xs text-amber-300 focus:outline-none focus:border-amber-500"
                  >
                    {FAILURE_CATEGORIES.map((cat) => (
                      <option key={cat} value={cat}>
                        {cat}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <div className="text-slate-400">Manifest Hash Prefix</div>
                  <div className="font-mono text-amber-400 font-semibold mt-1">
                    {result.manifestPreview.harness_sha256_prefix}
                  </div>
                </div>
              </div>

              {onRecordTaskResult && (
                <button
                  type="button"
                  onClick={handleSaveToTracker}
                  disabled={savedToTracker}
                  className="px-3.5 py-2 text-xs font-medium bg-[#162032] border border-slate-700/80 hover:border-amber-500/60 disabled:opacity-70 text-slate-100 rounded-md transition-colors whitespace-nowrap shrink-0"
                >
                  {savedToTracker ? 'Recorded in Task Tracker' : 'Update Task Tracker'}
                </button>
              )}
            </div>

            {result.failureReason && (
              <div className="text-xs text-slate-300 bg-[#0B111E] border border-slate-800/80 rounded px-3 py-2">
                <span className="font-semibold text-amber-400">Model Assessment ({selectedFailureCategory}): </span>
                {result.failureReason}
              </div>
            )}

            {result.skippedFiles && result.skippedFiles.length > 0 && (
              <div className="text-xs text-amber-300 bg-[#0B111E] border border-amber-500/30 rounded px-3 py-2 font-mono">
                Skipped {result.skippedFiles.length} large workspace file(s) due to stream cap:{' '}
                {result.skippedFiles.map((s) => `${s.path} (${s.reason})`).join(', ')}
              </div>
            )}
          </div>

          <div className="bg-[#111A2B] border border-slate-800/90 rounded-lg p-5 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <div className="text-xs font-mono font-semibold text-amber-400">
                artifacts/{result.taskId}/final_message.md
              </div>
              <span className="text-[11px] font-mono text-slate-400">
                {result.files.filter((f) => Boolean(f.isDeliverable || isDeliverableFilePath(f.path))).length} deliverable(s)
              </span>
            </div>
            <p className="text-xs text-slate-100 leading-relaxed whitespace-pre-wrap bg-[#0B111E] border border-slate-800/80 rounded p-3.5 max-h-60 overflow-y-auto">
              {result.finalMessage || '(No final_message.md text emitted by model)'}
            </p>
            {result.templateReference?.available && (
              <details className="pt-1">
                <summary className="text-[11px] font-mono text-slate-400 hover:text-amber-300 cursor-pointer select-none">
                  Post-run Cross-Check: submission-template baseline final_message.md (reference only)
                </summary>
                <pre className="mt-2 p-3 rounded bg-[#0B111E] border border-slate-800/90 text-[11px] font-mono text-slate-300 whitespace-pre-wrap max-h-56 overflow-y-auto leading-relaxed">
                  {result.templateReference.finalMessage}
                </pre>
              </details>
            )}
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
            <div className="lg:col-span-6 bg-[#0B111E] border border-slate-800/90 rounded-lg overflow-hidden">
              <div className="bg-[#111A2B] px-5 py-3.5 border-b border-slate-800/80 flex items-center justify-between gap-3">
                <div className="text-xs font-semibold text-slate-100 font-mono">
                  artifacts/{result.taskId}/ ({result.files.length} files)
                </div>
                {activeFile && (
                  <button
                    type="button"
                    onClick={handleCopyFile}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1 text-[11px] font-medium text-slate-200 bg-[#162032] border border-slate-700/80 hover:border-amber-500/60 rounded transition-colors"
                  >
                    {copiedFile ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
                    <span>{copiedFile ? 'Copied' : 'Copy'}</span>
                  </button>
                )}
              </div>

              <div className="p-2 border-b border-slate-800/80 flex flex-wrap gap-1 max-h-40 overflow-y-auto">
                {[...result.files]
                  .sort((a, b) => Number(Boolean(b.isDeliverable)) - Number(Boolean(a.isDeliverable)))
                  .map((f) => (
                    <button
                      key={f.path}
                      type="button"
                      onClick={() => setSelectedFilePath(f.path)}
                      className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded text-xs font-mono transition-colors ${
                        activeFile?.path === f.path
                          ? 'bg-amber-500/15 text-amber-300'
                          : f.isDeliverable
                          ? 'text-emerald-300 hover:bg-slate-800/60'
                          : 'text-slate-300 hover:bg-slate-800/60'
                      }`}
                    >
                      <FileText className="w-3 h-3" />
                      <span>{f.path}</span>
                    </button>
                  ))}
              </div>

              {activeFile && (
                <pre className="p-4 text-xs font-mono text-slate-100 overflow-x-auto max-h-[380px] leading-relaxed">
                  {activeFile.content}
                </pre>
              )}
            </div>

            <div className="lg:col-span-6 bg-[#111A2B] border border-slate-800/90 rounded-lg overflow-hidden">
              <div className="px-5 py-3.5 border-b border-slate-800/80 text-xs font-semibold text-slate-100">
                Live Protocol Trace ({result.trace.length} frames)
              </div>
              <div className="divide-y divide-slate-800/80 max-h-[520px] overflow-y-auto">
                {result.trace.map((item) => (
                  <div key={item.step} className="px-4 py-3 text-xs">
                    <div className="flex items-center justify-between gap-2 text-[11px] font-mono">
                      <span className="text-amber-400 font-semibold">
                        #{item.step} · {item.type}
                      </span>
                      <span className="text-slate-400">{item.direction}</span>
                    </div>
                    <div className="text-slate-200 mt-1">{item.summary}</div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
