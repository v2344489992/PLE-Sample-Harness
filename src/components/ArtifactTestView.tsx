import { AlertTriangle, Check, Copy, FileText, Play, RefreshCw } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { PROVIDER_PRESETS } from '../engine/presets';
import { SubmissionConfig } from '../types/ple';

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
    }
  ) => void;
}

interface NimTaskSummary {
  id: string;
  title: string;
  instruction: string;
}

interface NimStatusResponse {
  configured: boolean;
  endpoint: string;
  tasks: NimTaskSummary[];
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
  }>;
  trace: Array<{
    step: number;
    direction: string;
    type: string;
    summary: string;
    payload: unknown;
  }>;
}

const NIM_MODELS = PROVIDER_PRESETS['nvidia-nim'].suggestedModels.map((m) =>
  m.replace(/^openai-compatible\//, '')
);

export function ArtifactTestView({
  config,
  focusedTaskId,
  onRecordTaskResult,
}: ArtifactTestViewProps) {
  const [status, setStatus] = useState<NimStatusResponse | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [loadingStatus, setLoadingStatus] = useState<boolean>(true);

  const [selectedTaskId, setSelectedTaskId] = useState<string>(focusedTaskId || 'beam-deflection-01');
  const [customInstruction, setCustomInstruction] = useState<string>('');
  const [starterSpec, setStarterSpec] = useState<string>('');
  const [selectedModel, setSelectedModel] = useState<string>(() => {
    const clean = config.modelId.replace(/^(openai-compatible|google-cloud)\//, '');
    return NIM_MODELS.includes(clean) ? clean : NIM_MODELS[0];
  });

  const [running, setRunning] = useState<boolean>(false);
  const [runError, setRunError] = useState<string | null>(null);
  const [result, setResult] = useState<NimTestResult | null>(null);
  const [selectedFilePath, setSelectedFilePath] = useState<string | null>(null);
  const [copiedFile, setCopiedFile] = useState<boolean>(false);
  const [savedToTracker, setSavedToTracker] = useState<boolean>(false);

  useEffect(() => {
    if (focusedTaskId) {
      setSelectedTaskId(focusedTaskId);
      const matched = status?.tasks.find((t) => t.id === focusedTaskId);
      if (matched) {
        setCustomInstruction(matched.instruction);
      } else {
        setCustomInstruction(
          `Solve dev task ${focusedTaskId}: inspect input files in workdir, run Python calculations, verify units, and write deliverables/result.json.`
        );
      }
    }
  }, [focusedTaskId, status]);

  const fetchStatus = useCallback(async () => {
    setLoadingStatus(true);
    setStatusError(null);
    try {
      const resp = await fetch('/api/nim/status');
      if (!resp.ok) {
        throw new Error(`Status check failed (${resp.status})`);
      }
      const data = (await resp.json()) as NimStatusResponse;
      setStatus(data);
      if (data.tasks.length > 0 && !customInstruction && !focusedTaskId) {
        setCustomInstruction(data.tasks[0].instruction);
      }
    } catch (err) {
      setStatusError(err instanceof Error ? err.message : 'Unable to reach test backend.');
    } finally {
      setLoadingStatus(false);
    }
  }, [customInstruction, focusedTaskId]);

  useEffect(() => {
    fetchStatus();
  }, [fetchStatus]);

  const handleTaskChange = (id: string) => {
    setSelectedTaskId(id);
    const matched = status?.tasks.find((t) => t.id === id);
    if (matched) {
      setCustomInstruction(matched.instruction);
    }
  };

  const handleRunTest = async () => {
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
          maxTokens: Math.min(config.maxTokens, 4096),
        }),
      });
      const data = await resp.json();
      if (!resp.ok) {
        setRunError(data.error || `Test failed with status ${resp.status}`);
        return;
      }
      const typed = data as NimTestResult;
      setResult(typed);
      const deliverable = typed.files.find((f) => f.path.startsWith('deliverables/'));
      setSelectedFilePath(deliverable?.path || typed.files[0]?.path || null);
    } catch (err) {
      setRunError(err instanceof Error ? err.message : 'Network error executing artifact test.');
    } finally {
      setRunning(false);
    }
  };

  const handleSaveToTracker = () => {
    if (!result || !onRecordTaskResult) return;
    const deliverableCount = result.files.filter((f) => f.path.startsWith('deliverables/')).length;
    onRecordTaskResult(result.taskId, {
      tokensUsed: result.usage.input_tokens + result.usage.output_tokens,
      runtimeSec: Number((result.durationMs / 1000).toFixed(1)),
      finalMessage: result.finalMessage,
      deliverableCount,
      usable: result.manifestPreview.usable,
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

  const isSmokeTask = Boolean(status?.tasks.some((t) => t.id === selectedTaskId));

  return (
    <div className="space-y-6">
      {/* Server Key Readiness Notice */}
      {status && !status.configured && (
        <div className="bg-[#111A2B] border border-amber-500/40 rounded-lg p-5 flex items-start gap-3">
          <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
          <div className="text-xs leading-relaxed">
            <div className="font-semibold text-amber-300">
              NVIDIA_API_KEY is not set in server environment
            </div>
            <p className="text-slate-300 mt-1">
              Add <span className="font-mono text-slate-100">NVIDIA_API_KEY</span> in AI Studio{' '}
              <span className="font-medium text-slate-100">Settings → Secrets</span>, then click Refresh Secret Status.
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
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 mb-4 pb-4 border-b border-slate-800/80">
          <div>
            <h2 className="text-base font-semibold text-slate-100">
              Run 1 Task First (NVIDIA NIM Live Test)
            </h2>
            <p className="text-xs text-slate-400 mt-0.5">
              Validates tool calling, Python solver execution, and deliverable output on a single isolated task before running all 29 tasks.
            </p>
          </div>
          <button
            type="button"
            onClick={fetchStatus}
            disabled={loadingStatus}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-200 bg-[#162032] border border-slate-700/80 hover:border-amber-500/60 rounded-md transition-colors whitespace-nowrap shrink-0"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loadingStatus ? 'animate-spin' : ''}`} />
            <span>Refresh Secret Status</span>
          </button>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
          <div>
            <label htmlFor="nim-task" className="block text-xs font-medium text-slate-300 mb-1.5">
              Target Task ID (Smoke Fixture or Catalog ID)
            </label>
            <div className="flex gap-2">
              <select
                id="nim-task"
                value={isSmokeTask ? selectedTaskId : '__custom__'}
                onChange={(e) => {
                  if (e.target.value !== '__custom__') handleTaskChange(e.target.value);
                }}
                className="flex-1 px-3 py-2 text-xs font-mono bg-[#0B111E] border border-slate-700/80 rounded-md text-slate-100 focus:outline-none focus:border-amber-500"
              >
                {(status?.tasks || []).map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.id} — {t.title}
                  </option>
                ))}
                {!isSmokeTask && (
                  <option value="__custom__">Catalog Task: {selectedTaskId}</option>
                )}
              </select>
            </div>
            <input
              type="text"
              aria-label="Explicit task ID"
              value={selectedTaskId}
              onChange={(e) => setSelectedTaskId(e.target.value)}
              className="mt-2 w-full px-3 py-1.5 text-xs font-mono bg-[#0B111E] border border-slate-800 rounded-md text-slate-300 focus:outline-none focus:border-amber-500"
              placeholder="Or type any task ID"
            />
          </div>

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
              Optional Starter Input Spec (for gated HF tasks)
            </label>
            <textarea
              id="nim-spec"
              rows={4}
              value={starterSpec}
              onChange={(e) => setStarterSpec(e.target.value)}
              placeholder="Optional JSON/CSV parameters written to task_input.txt inside the isolated workdir..."
              className="w-full px-3 py-2 text-xs font-mono bg-[#0B111E] border border-slate-700/80 rounded-md text-slate-100 placeholder:text-slate-600 focus:outline-none focus:border-amber-500 leading-relaxed"
            />
          </div>
        </div>

        <div className="mt-5 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 pt-4 border-t border-slate-800/80">
          <div className="text-xs text-slate-400">
            Server Secret:{' '}
            <span className={status?.configured ? 'text-emerald-400 font-medium' : 'text-amber-400 font-medium'}>
              {status?.configured ? 'NVIDIA_API_KEY configured' : 'NVIDIA_API_KEY unset'}
            </span>
            <span className="mx-1.5 text-slate-600" aria-hidden="true">·</span>
            <span>Isolated Python 3.11 workdir</span>
          </div>

          <button
            type="button"
            onClick={handleRunTest}
            disabled={running || !status?.configured}
            className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-slate-950 bg-amber-500 hover:bg-amber-400 disabled:opacity-50 disabled:cursor-not-allowed rounded-md transition-colors whitespace-nowrap shrink-0"
          >
            <Play className="w-3.5 h-3.5" />
            <span>{running ? 'Running 1-Task Agent Loop...' : 'Run 1-Artifact Test'}</span>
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
          <div className="bg-[#111A2B] border border-slate-800/90 rounded-lg p-5 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-6 text-xs flex-1">
              <div>
                <div className="text-slate-400">Artifact Status</div>
                <div
                  className={`font-semibold mt-1 ${
                    result.manifestPreview.usable ? 'text-emerald-400' : 'text-amber-400'
                  }`}
                >
                  {result.manifestPreview.usable ? 'Usable Deliverable' : 'No deliverables/ written'}
                </div>
              </div>
              <div>
                <div className="text-slate-400">Duration</div>
                <div className="font-mono tabular-nums text-slate-100 font-semibold mt-1">
                  {(result.durationMs / 1000).toFixed(2)}s
                </div>
              </div>
              <div>
                <div className="text-slate-400">Token Usage</div>
                <div className="font-mono tabular-nums text-slate-100 font-semibold mt-1">
                  {result.usage.input_tokens} in / {result.usage.output_tokens} out
                </div>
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
                className="px-3.5 py-2 text-xs font-medium bg-[#162032] border border-slate-700/80 hover:border-amber-500/60 text-slate-100 rounded-md transition-colors whitespace-nowrap shrink-0"
              >
                {savedToTracker ? 'Saved to Task Tracker' : 'Record in Task Tracker'}
              </button>
            )}
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
            <div className="lg:col-span-6 bg-[#0B111E] border border-slate-800/90 rounded-lg overflow-hidden">
              <div className="bg-[#111A2B] px-5 py-3.5 border-b border-slate-800/80 flex items-center justify-between gap-3">
                <div className="text-xs font-semibold text-slate-100 font-mono">
                  artifacts/{result.taskId}/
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

              <div className="p-2 border-b border-slate-800/80 flex flex-wrap gap-1">
                {result.files.map((f) => (
                  <button
                    key={f.path}
                    type="button"
                    onClick={() => setSelectedFilePath(f.path)}
                    className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded text-xs font-mono transition-colors ${
                      activeFile?.path === f.path
                        ? 'bg-amber-500/15 text-amber-300'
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

              <div className="bg-[#111A2B] px-5 py-4 border-t border-slate-800/80">
                <div className="text-[11px] font-mono text-amber-400 mb-1">final_message.md</div>
                <p className="text-xs text-slate-200 leading-relaxed whitespace-pre-wrap">
                  {result.finalMessage}
                </p>
              </div>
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
