import { AlertTriangle, Check, Copy, Download, FileText, Play, RefreshCw } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { LLAMA_MODEL_SPECS, PROVIDER_PRESETS } from '../engine/presets';
import { OFFLINE_29_DEV_TASKS } from '../engine/writeupData';
import { FailureCategory, SubmissionConfig, VmMcpServerConfig } from '../types/ple';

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
      score?: number | null;
      gradingStatus?: 'graded' | 'provisional' | 'docker-required' | 'ungraded';
      gradingDetail?: string;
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

interface McpProbeServerResult {
  name: string;
  url: string;
  reachable: boolean;
  error?: string;
  tools: Array<{ toolName?: string; qualifiedName?: string; name?: string; description: string }>;
}

interface McpProbeResponse {
  ok: boolean;
  reachableCount: number;
  totalTools: number;
  servers: McpProbeServerResult[];
}

interface GradingCriterionResult {
  id?: string;
  description: string;
  passed: boolean;
  points?: number;
  maxPoints?: number;
  reason?: string;
}

interface GradingOutcome {
  status: 'graded' | 'provisional' | 'docker-required' | 'ungraded';
  score: number | null;
  reward: number | null;
  rewardScale: number;
  mode: string;
  detail: string;
  verifierOutput?: string;
  criteriaResults?: GradingCriterionResult[];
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
  grading?: GradingOutcome;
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
    score?: number | null;
    grading_status?: string;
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

type TestBackendMode = 'nim' | 'llamacpp' | 'self-test';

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

function stripThinkText(text: string): string {
  return text
    .replace(/<think>[\s\S]*?<\/think>/g, '')
    .replace(/<think>[\s\S]*/g, '')
    .trim();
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
    config.architecture === 'custom-openai' && config.providerRoute !== 'local-llamacpp'
      ? 'self-test'
      : config.providerRoute === 'local-llamacpp'
      ? 'llamacpp'
      : 'nim'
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
  const [nimProgress, setNimProgress] = useState<string | null>(null);
  const [runError, setRunError] = useState<string | null>(null);
  const [result, setResult] = useState<NimTestResult | null>(null);
  const [selectedFilePath, setSelectedFilePath] = useState<string | null>(null);
  const [selectedFailureCategory, setSelectedFailureCategory] = useState<FailureCategory>('None');
  const [copiedFile, setCopiedFile] = useState<boolean>(false);
  const [savedToTracker, setSavedToTracker] = useState<boolean>(false);
  const [fallbackOnOverload, setFallbackOnOverload] = useState<boolean>(true);
  const [mcpServers, setMcpServers] = useState<VmMcpServerConfig[]>(() =>
    config.vmMcpServers && config.vmMcpServers.length > 0
      ? config.vmMcpServers
      : [{ id: 'vm-tools', name: 'vm-tools', url: 'http://127.0.0.1:8000/mcp/', enabled: false }]
  );
  const [envMcpServers, setEnvMcpServers] = useState<Array<{ name: string; url: string }>>([]);
  const [probingMcp, setProbingMcp] = useState<boolean>(false);
  const [mcpProbeError, setMcpProbeError] = useState<string | null>(null);
  const [mcpProbeResult, setMcpProbeResult] = useState<McpProbeResponse | null>(null);

  const previewSeqRef = useRef<number>(0);

  const safeReadJson = async <T = Record<string, unknown>>(resp: globalThis.Response, label: string): Promise<T> => {
    const raw = await resp.text();
    const trimmed = raw.trim();
    if (!trimmed) {
      throw new Error(`${label} returned an empty response (HTTP ${resp.status}).`);
    }
    if (trimmed.startsWith('<')) {
      throw new Error(
        `${label} returned an HTML page instead of JSON (HTTP ${resp.status}). Check that the backend server or model endpoint URL is running and returns JSON.`
      );
    }
    try {
      return JSON.parse(trimmed) as T;
    } catch (err) {
      throw new Error(
        `${label} returned invalid JSON (HTTP ${resp.status}): ${err instanceof Error ? err.message : 'parse error'}`
      );
    }
  };

  const fetchHfTaskPreview = useCallback(async (id: string) => {
    const seq = ++previewSeqRef.current;
    setStreamingPreview(true);
    setStreamError(null);
    try {
      const resp = await fetch(`/api/hf/task/${encodeURIComponent(id)}`);
      const data = await safeReadJson<{
        error?: string;
        instruction?: string;
        files?: Array<{ path: string; size: number }>;
      }>(resp, 'HF task stream');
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
      const [nimResp, hfResp, vmResp] = await Promise.all([
        fetch('/api/nim/status'),
        fetch('/api/hf/status'),
        fetch('/api/vm/status'),
      ]);
      if (!nimResp.ok) {
        throw new Error(`Status check failed (${nimResp.status})`);
      }
      const data = await safeReadJson<NimStatusResponse>(nimResp, 'NIM status');
      setStatus(data);
      if (hfResp.ok) {
        const hfData = await safeReadJson<{ configured?: boolean }>(hfResp, 'HF status');
        setHfConfigured(Boolean(hfData.configured));
      }
      if (vmResp.ok) {
        const vmData = await safeReadJson<{ envMcpServers?: Array<{ name: string; url: string }> }>(
          vmResp,
          'VM status'
        );
        setEnvMcpServers(Array.isArray(vmData.envMcpServers) ? vmData.envMcpServers : []);
      }
    } catch (err) {
      setStatusError(err instanceof Error ? err.message : 'Unable to reach test backend.');
    } finally {
      setLoadingStatus(false);
    }
  }, []);

  const getActiveMcpPayload = () =>
    mcpServers
      .filter((s) => s.enabled && s.name.trim() && s.url.trim())
      .map((s) => ({ name: s.name.trim(), url: s.url.trim(), enabled: true }));

  const handleProbeMcp = async () => {
    setProbingMcp(true);
    setMcpProbeError(null);
    try {
      const active = getActiveMcpPayload();
      const targets =
        active.length > 0
          ? active
          : mcpServers
              .filter((s) => s.name.trim() && s.url.trim())
              .map((s) => ({ name: s.name.trim(), url: s.url.trim(), enabled: true }));
      const resp = await fetch('/api/mcp/probe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ servers: targets }),
      });
      const data = await safeReadJson<McpProbeResponse & { error?: string }>(resp, 'MCP probe');
      if (!resp.ok) {
        throw new Error(data.error || `MCP probe failed (HTTP ${resp.status})`);
      }
      setMcpProbeResult(data);
    } catch (err) {
      setMcpProbeError(err instanceof Error ? err.message : 'Failed probing MCP servers.');
    } finally {
      setProbingMcp(false);
    }
  };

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

  const handleRunNimTest = async (modelOverride?: string) => {
    const modelToRun = modelOverride || selectedModel;
    if (modelOverride) {
      setSelectedModel(modelOverride);
    }
    setRunning(true);
    setNimProgress('Starting background NIM job...');
    setRunError(null);
    setResult(null);
    setSavedToTracker(false);
    try {
      const startResp = await fetch('/api/nim/test-artifact/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          taskId: selectedTaskId,
          modelId: modelToRun,
          customInstruction,
          starterSpec,
          systemPrompt: config.systemPrompt,
          harnessNote: config.harnessNote,
          maxTokens: Math.min(Math.max(config.maxTokens, 8192), 16384),
          fallbackOnOverload,
          mcpServers: getActiveMcpPayload(),
        }),
      });
      const startData = await safeReadJson<{ ok?: boolean; jobId?: string; maxTurns?: number; error?: string }>(
        startResp,
        'NIM test start'
      );
      if (!startResp.ok || !startData.jobId) {
        setRunError(startData.error || `Failed starting NIM test (HTTP ${startResp.status})`);
        return;
      }

      const jobId = startData.jobId;
      let typed: NimTestResult | null = null;
      let consecutivePollErrors = 0;

      for (let poll = 0; poll < 1800; poll++) {
        await new Promise((r) => setTimeout(r, 2000));
        let statusData: {
          status?: 'running' | 'done' | 'error';
          turnsUsed?: number;
          maxTurns?: number;
          tokensUsed?: number;
          maxTokenBudget?: number;
          statusMessage?: string;
          traceCount?: number;
          error?: string;
          result?: NimTestResult;
        };
        try {
          const statusResp = await fetch(`/api/nim/test-artifact/status/${encodeURIComponent(jobId)}`);
          statusData = await safeReadJson(statusResp, 'NIM test status');
          if (!statusResp.ok && statusResp.status === 404) {
            throw new Error(statusData.error || 'NIM job expired on server.');
          }
          consecutivePollErrors = 0;
        } catch (pollErr) {
          consecutivePollErrors++;
          if (consecutivePollErrors >= 5) {
            throw pollErr;
          }
          continue;
        }

        if (statusData.status === 'running') {
          const tokNote = statusData.tokensUsed
            ? ` · ${(statusData.tokensUsed / 1000).toFixed(0)}k tokens`
            : '';
          setNimProgress(
            statusData.statusMessage
              ? `Turn ${statusData.turnsUsed || 0}/${statusData.maxTurns || 80}${tokNote} · ${statusData.statusMessage}`
              : `Running Turn ${statusData.turnsUsed || 0}/${statusData.maxTurns || 80}${tokNote} · ${statusData.traceCount || 0} trace events`
          );
          continue;
        }
        if (statusData.status === 'error') {
          setRunError(statusData.error || 'NIM artifact test failed.');
          return;
        }
        if (statusData.status === 'done' && statusData.result) {
          typed = statusData.result;
          break;
        }
      }

      if (!typed) {
        setRunError('Timed out waiting for background NIM test job to finish.');
        return;
      }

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
          score: typed.grading?.score ?? (typed.manifestPreview.usable ? null : 0),
          gradingStatus: typed.grading?.status ?? (typed.manifestPreview.usable ? 'ungraded' : 'graded'),
          gradingDetail: typed.grading?.detail,
          failureCategory: modelTag,
          failureReason: typed.failureReason,
        });
        setSavedToTracker(true);
      }
    } catch (err) {
      setRunError(err instanceof Error ? err.message : 'Network error executing artifact test.');
    } finally {
      setRunning(false);
      setNimProgress(null);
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
          mcpServers: getActiveMcpPayload(),
        }),
      });
      const sessionData = await safeReadJson<{
        error?: string;
        sessionId?: string;
        instruction?: string;
        seedFiles?: string[];
        skippedFiles?: Array<{ path: string; reason: string }>;
        toolDefinitions?: unknown;
        liveMcpCatalog?: string;
      }>(sessionResp, 'Sandbox session');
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
        'You are an expert engineering agent working inside a Linux workdir with custom-openai tools (bash, read_file, write_file, edit_file). Write exact deliverable files and finish cleanly.';

      const seedFilesArr = Array.isArray(sessionData.seedFiles) ? (sessionData.seedFiles as string[]) : [];
      const seededList = seedFilesArr.slice(0, 35).join(', ');
      const hasFilesDir = seedFilesArr.some((f) => f.startsWith('files/'));
      const hasMcpHints =
        /openproject|mcp_servers/i.test(effectiveInstruction) ||
        seedFilesArr.some((f) => f.startsWith('tools/.apps_data/'));

      const liveMcpCatalog =
        typeof sessionData.liveMcpCatalog === 'string' ? sessionData.liveMcpCatalog.trim() : '';
      const filesDirHint = hasFilesDir
        ? '\nWorkspace Mapping Note: Task input folders (e.g. Correspondence/, Contracts/, Commissioning/, Equipment/, Standards/) are located under `files/` in this workdir. Save `/filesystem/...` deliverables to relative `filesystem/...`.'
        : '';
      const offlineMcpHint = liveMcpCatalog
        ? `\nLive VM Streamable HTTP MCP Servers Connected (discover schemas via mcp_find, invoke via mcp_call):\n${liveMcpCatalog}`
        : hasMcpHints
        ? '\nOffline Sandbox Note: Live Docker MCP services (such as OpenProject/Word at 127.0.0.1:8000/mcp/) are NOT running in this dataset-only sandbox. Do NOT waste turns trying to start Docker or curl localhost:8000. Generate file deliverables directly via Python stdlib (zipfile/xml for .docx/.xlsx) and write any MCP payload to `output/mcp_actions.json`.'
        : '';

      const maxTurns = 80;
      const MAX_CUMULATIVE_TOKENS = 3_000_000;
      const llamaMaxTokens = Math.min(Math.max(config.maxTokens, 8192), 16384);

      const messages: Array<Record<string, unknown>> = [
        { role: 'system', content: sysPrompt },
        {
          role: 'user',
          content: `Current working directory: . (relative paths only! If task instructions reference '/app/...' write to relative '...' without '/app/'; if instructions reference '/filesystem/...' use 'filesystem/...'; create parent directories with os.makedirs(..., exist_ok=True)).\nSeeded workspace files (${seedFilesArr.length}): ${seededList || 'none'}${filesDirHint}${offlineMcpHint}\nSandbox Environment: custom-openai tools (bash, read_file, write_file with append, edit_file with replace_all, inspect_artifact, pin_state${liveMcpCatalog ? ', mcp_find, mcp_call' : ''}) and Python 3.11 standard library ONLY (no internet, no pip/apt, no pandas/openpyxl — parse .xlsx via zipfile + xml.etree.ElementTree and use inspect_artifact for PDFs).\nTurn & Token Budget: ${maxTurns} turns max (up to 3M cumulative tokens). Spend ~6-12 turns inspecting relevant files, write an initial deliverable before half budget, verify it thoroughly, and end with a concise Markdown final summary.\nTask Instruction:\n${effectiveInstruction}\n\nUse the provided tools, verify calculations in code, write EVERY requested deliverable file to disk, and finish with a concise summary naming each deliverable path.`,
        },
      ];

      let turnsUsed = 0;
      let hasDeliverable = false;
      let emptyNudges = 0;
      let noDeliverableNudgeUsed = false;
      let tokenBudgetWarned = false;
      let finalHead = '';

      const compactLlamaMessages = (force: boolean, keepRecent: number = 8): number => {
        const toolIndices: number[] = [];
        for (let i = 2; i < messages.length; i++) {
          if (messages[i]?.role === 'tool') toolIndices.push(i);
        }
        const targets = force ? toolIndices : toolIndices.slice(0, Math.max(0, toolIndices.length - keepRecent));
        let cuts = 0;
        for (const idx of targets) {
          const c = String(messages[idx]?.content ?? '');
          if (c.length > 600) {
            messages[idx].content = c.slice(0, 400) + '\n[... removed to save context ...]';
            cuts++;
          }
        }
        return cuts;
      };

      const executeLlamaToolCalls = async (
        turnIdx: number,
        toolCalls: Array<{ id?: string; type?: string; function?: { name?: string; arguments?: string } }>,
        remainingAfterTurn: number
      ) => {
        for (let i = 0; i < toolCalls.length; i++) {
          const call = toolCalls[i];
          const fnName = call.function?.name || '';
          const callId = call.id || `call_${turnIdx}_${i}`;
          let parsedArgs: Record<string, unknown> = {};
          const rawArgs = call.function?.arguments;
          if (typeof rawArgs === 'object' && rawArgs !== null) {
            parsedArgs = rawArgs as Record<string, unknown>;
          } else {
            try {
              const parsed = JSON.parse(String(rawArgs || '{}'));
              parsedArgs =
                typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
                  ? (parsed as Record<string, unknown>)
                  : { _parseError: 'Tool arguments must be a JSON object' };
            } catch (parseErr) {
              parsedArgs = {
                _parseError: `Malformed or truncated JSON arguments (${parseErr instanceof Error ? parseErr.message : 'parse error'})`,
              };
            }
          }

          const toolResp = await fetch('/api/sandbox/exec-tool', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              sessionId,
              name: fnName,
              arguments: parsedArgs,
            }),
          });
          const toolJson = await safeReadJson<{ output?: string; error?: string; hasDeliverable?: boolean }>(
            toolResp,
            'Sandbox tool execution'
          );
          if (toolResp.ok && typeof toolJson.hasDeliverable === 'boolean') {
            hasDeliverable = toolJson.hasDeliverable;
          }
          let toolOutput = toolResp.ok
            ? String(toolJson.output || '')
            : `Tool error: ${toolJson.error || toolResp.status}`;
          if (i === toolCalls.length - 1 && remainingAfterTurn <= 4 && remainingAfterTurn > 0) {
            toolOutput += `\n\n[Turn budget notice: ${remainingAfterTurn} turn(s) remaining. Ensure all required deliverables are written to disk immediately.]`;
          }

          trace.push({
            step: trace.length + 1,
            direction: 'harness->orchestrator',
            type: fnName === 'bash' || fnName === 'run_python' ? 'exec' : fnName,
            summary: `${fnName}(${JSON.stringify(parsedArgs).slice(0, 90)})`,
            payload: { tool: fnName, arguments: parsedArgs, output: toolOutput.slice(0, 1200) },
          });

          messages.push({
            role: 'tool',
            tool_call_id: callId,
            content: toolOutput,
          });
        }

        if (remainingAfterTurn <= 4 && remainingAfterTurn > 0 && !hasDeliverable) {
          messages.push({
            role: 'user',
            content: `URGENT TURN BUDGET WARNING (${remainingAfterTurn} turn(s) remaining): Stop reading new files and IMMEDIATELY write every required deliverable file to disk right now via write_file or python3 in bash.`,
          });
        }
        const cumulativeAfterTools = totalIn + totalOut;
        if (cumulativeAfterTools >= Math.floor(MAX_CUMULATIVE_TOKENS * 0.9) && !tokenBudgetWarned && !hasDeliverable) {
          tokenBudgetWarned = true;
          messages.push({
            role: 'user',
            content: `URGENT TOKEN BUDGET WARNING (${cumulativeAfterTools.toLocaleString()} / ${MAX_CUMULATIVE_TOKENS.toLocaleString()} cumulative tokens used): Stop reading new files and IMMEDIATELY write every required deliverable file to disk right now.`,
          });
        }
      };

      for (let turn = 0; turn < maxTurns; turn++) {
        if (totalIn + totalOut >= MAX_CUMULATIVE_TOKENS) {
          trace.push({
            step: trace.length + 1,
            direction: 'orchestrator->harness',
            type: 'warn',
            summary: `Reached cumulative token budget (${(totalIn + totalOut).toLocaleString()} / ${MAX_CUMULATIVE_TOKENS.toLocaleString()}) after Turn ${turnsUsed}; finalizing deliverables and summary.`,
            payload: { tokensUsed: totalIn + totalOut, maxTokensBudget: MAX_CUMULATIVE_TOKENS, turnsUsed },
          });
          break;
        }
        turnsUsed = turn + 1;
        let msgChars = JSON.stringify(messages).length;
        if (msgChars > 260_000) {
          compactLlamaMessages(false);
          msgChars = JSON.stringify(messages).length;
          if (msgChars > 360_000) {
            compactLlamaMessages(false, 4);
          }
        }
        let llmResp = await fetch(`${cleanEndpoint}/chat/completions`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer dummy-local-key',
          },
          body: JSON.stringify({
            model: llamaModel,
            messages,
            tools: sessionData.toolDefinitions,
            max_tokens: llamaMaxTokens,
            temperature: 0.2,
          }),
        });

        if (llmResp.status === 400 && compactLlamaMessages(true) > 0) {
          llmResp = await fetch(`${cleanEndpoint}/chat/completions`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: 'Bearer dummy-local-key',
            },
            body: JSON.stringify({
              model: llamaModel,
              messages,
              tools: sessionData.toolDefinitions,
              max_tokens: llamaMaxTokens,
              temperature: 0.2,
            }),
          });
        }

        if (!llmResp.ok) {
          const errText = await llmResp.text();
          throw new Error(`llama-server returned HTTP ${llmResp.status}: ${errText.slice(0, 400)}`);
        }

        const data = await safeReadJson<{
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
        }>(llmResp, `Local model (${cleanEndpoint}/chat/completions)`);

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

        const choice = data.choices?.[0];
        const msg = choice?.message;
        if (!msg) break;

        const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
        const rawContent = typeof msg.content === 'string' ? msg.content : '';
        if (toolCalls.length > 0 || rawContent.trim().length > 0) {
          const sanitizedMsg: Record<string, unknown> = {
            role: 'assistant',
            content: rawContent,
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
        }

        if (toolCalls.length === 0) {
          const candidateText = stripThinkText(rawContent);
          if (!candidateText && emptyNudges < 2 && turn < maxTurns - 1) {
            emptyNudges++;
            messages.push({
              role: 'user',
              content:
                choice?.finish_reason === 'length'
                  ? 'Your previous response hit the output token limit before emitting a tool call or final answer. Keep reasoning minimal and issue a concise tool call (bash/write_file) or your final Markdown summary.'
                  : 'Your previous response was empty (likely truncated). Issue a concrete tool call (bash, write_file, or edit_file) to write the required deliverable(s), or return your concise final summary.',
            });
            continue;
          }
          if (candidateText && choice?.finish_reason === 'length' && turn < maxTurns - 1) {
            finalHead += candidateText + '\n';
            emptyNudges = 0;
            messages.push({
              role: 'user',
              content: 'Your reply was cut off at the output limit. Continue briefly from where it stopped.',
            });
            continue;
          }
          if (!hasDeliverable && !noDeliverableNudgeUsed && turn < maxTurns - 1) {
            noDeliverableNudgeUsed = true;
            messages.push({
              role: 'user',
              content:
                'WARNING: 0 new/modified deliverable files exist in the workspace yet. Do NOT stop with text only — use write_file or bash right now to write every required deliverable file to disk.',
            });
            continue;
          }
          finalMessage = (finalHead + candidateText).trim() || stripThinkText(msg.reasoning_content || '');
          break;
        }

        emptyNudges = 0;
        finalHead = '';
        await executeLlamaToolCalls(turn, toolCalls, maxTurns - (turn + 1));
      }

      if (!hasDeliverable) {
        try {
          messages.push({
            role: 'user',
            content:
              'FINAL DELIVERABLE FLUSH: No deliverable file has been written to disk yet. Immediately call write_file or bash right now to write the required deliverable file(s) using your computed results.',
          });
          const flushResp = await fetch(`${cleanEndpoint}/chat/completions`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: 'Bearer dummy-local-key',
            },
            body: JSON.stringify({
              model: llamaModel,
              messages,
              tools: sessionData.toolDefinitions,
              max_tokens: llamaMaxTokens,
              temperature: 0.2,
            }),
          });
          if (flushResp.ok) {
            const flushData = await safeReadJson<{
              choices?: Array<{
                message?: {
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
            }>(flushResp, 'Local model flush turn');
            totalIn += Number(flushData.usage?.prompt_tokens || 0);
            totalOut += Number(flushData.usage?.completion_tokens || 0);
            const flushMsg = flushData.choices?.[0]?.message;
            const flushCalls = Array.isArray(flushMsg?.tool_calls) ? flushMsg.tool_calls : [];
            if (flushMsg && (flushCalls.length > 0 || (flushMsg.content && flushMsg.content.trim()))) {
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
                await executeLlamaToolCalls(maxTurns, flushCalls, 0);
              } else if (!finalMessage) {
                finalMessage =
                  stripThinkText(flushMsg.content || '') ||
                  stripThinkText(flushMsg.reasoning_content || '');
              }
            }
          }
        } catch {
          // proceed to final wrap-up
        }
      }

      if (!finalMessage) {
        try {
          compactLlamaMessages(false);
          messages.push({
            role: 'user',
            content:
              'Tool budget reached or previous response was empty. Stop calling tools and write your final_message.md response now in plain Markdown: summarize your engineering findings, exact deliverable path(s) created (if any), and any remaining blockers.',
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
              max_tokens: Math.min(llamaMaxTokens, 4096),
              temperature: 0.2,
            }),
          });
          if (wrapResp.ok) {
            const wrapData = await safeReadJson<{
              choices?: Array<{ message?: { content?: string | null; reasoning_content?: string | null } }>;
              usage?: { prompt_tokens?: number; completion_tokens?: number };
            }>(wrapResp, 'Local model wrap-up turn');
            const wIn = Number(wrapData.usage?.prompt_tokens || 0);
            const wOut = Number(wrapData.usage?.completion_tokens || 0);
            totalIn += wIn;
            totalOut += wOut;
            finalMessage =
              stripThinkText(wrapData.choices?.[0]?.message?.content || '') ||
              stripThinkText(wrapData.choices?.[0]?.message?.reasoning_content || '');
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
          finalMessage,
        }),
      });
      sessionId = null;
      const finishData = await safeReadJson<{
        error?: string;
        taskId: string;
        grading?: GradingOutcome;
        manifestPreview: NimTestResult['manifestPreview'];
        files: NimTestResult['files'];
      }>(finishResp, 'Sandbox finish');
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
          const refJson = await safeReadJson<{ available?: boolean; finalMessage?: string }>(
            refResp,
            'Template reference'
          );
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
          const clsData = await safeReadJson<{
            choices?: Array<{ message?: { content?: string | null } }>;
          }>(clsResp, 'Failure classifier');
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
        grading: finishData.grading,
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
          score: typed.grading?.score ?? (typed.manifestPreview.usable ? null : 0),
          gradingStatus: typed.grading?.status ?? (typed.manifestPreview.usable ? 'ungraded' : 'graded'),
          gradingDetail: typed.grading?.detail,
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
      score: result.grading?.score ?? (result.manifestPreview.usable ? null : 0),
      gradingStatus: result.grading?.status ?? (result.manifestPreview.usable ? 'ungraded' : 'graded'),
      gradingDetail: result.grading?.detail,
      failureCategory: selectedFailureCategory,
      failureReason: result.failureReason,
    });
    setSavedToTracker(true);
  };

  const handleRunSelfTest = async () => {
    setRunning(true);
    setNimProgress('Running custom-openai-harness verification & Serve Protocol v1 WebSocket test...');
    setRunError(null);
    setResult(null);
    setSavedToTracker(false);
    try {
      const resp = await fetch('/api/harness/self-test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      });
      const data = await safeReadJson<NimTestResult & { error?: string }>(resp, 'custom-openai harness self-test');
      if (!resp.ok || !data.ok) {
        setRunError(data.error || `Harness self-test failed (HTTP ${resp.status}).`);
        return;
      }
      setResult(data);
      setSelectedFailureCategory('None');
      const preferred =
        data.files.find((f) => f.path === 'output/report.txt') ||
        data.files.find((f) => f.isDeliverable) ||
        data.files[0];
      setSelectedFilePath(preferred?.path || null);
    } catch (err) {
      setRunError(err instanceof Error ? err.message : 'Network error running custom-openai harness self-test.');
    } finally {
      setRunning(false);
      setNimProgress(null);
    }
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
      {testBackend !== 'self-test' && !loadingStatus && !hfConfigured && (
        <div className="bg-[#111A2B] border border-amber-500/40 rounded-lg p-5 flex items-start gap-3">
          <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
          <div className="text-xs leading-relaxed">
            <div className="font-semibold text-amber-300">
              HF_TOKEN is not set in server environment
            </div>
            <p className="text-slate-300 mt-1">
              Add <span className="font-mono text-slate-100">HF_TOKEN</span> in AI Studio{' '}
              <span className="font-medium text-slate-100">Settings → Secrets</span> with read access to{' '}
              <span className="font-mono text-slate-100">google/physical-engineerings-last-exam</span> to stream dataset tasks, or run the local{' '}
              <span className="font-medium text-slate-100">custom-openai Harness Test</span>.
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
              <span className="font-medium text-slate-100">Settings → Secrets</span>, switch to{' '}
              <span className="font-medium text-slate-100">Local llama.cpp</span>, or run{' '}
              <span className="font-medium text-slate-100">custom-openai Harness Test</span> without API keys.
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
              {testBackend === 'self-test'
                ? 'custom-openai Harness Verification Suite'
                : `Run 1 Task First (${testBackend === 'nim' ? 'NVIDIA NIM Live Test' : 'Local llama.cpp Live Test'})`}
            </h2>
            <p className="text-xs text-slate-400 mt-0.5">
              {testBackend === 'self-test'
                ? 'Validates custom-openai-harness against ple/kit/spec.py, serve.py tool calls, MCP discovery, remedy, compaction, cancel, and live Protocol v1 WebSocket frames.'
                : 'Validates custom-openai tool calling (bash, read_file, write_file, edit_file) and deliverable output on a streamed dataset task.'}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-3 shrink-0">
            <div className="inline-flex p-0.5 bg-[#0B111E] border border-slate-800 rounded-md">
              <button
                type="button"
                onClick={() => setTestBackend('self-test')}
                className={`px-3 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap shrink-0 ${
                  testBackend === 'self-test'
                    ? 'bg-amber-500 text-slate-950 font-semibold'
                    : 'text-slate-400 hover:text-slate-100'
                }`}
              >
                custom-openai Harness Test
              </button>
              <button
                type="button"
                onClick={() => setTestBackend('nim')}
                className={`px-3 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap shrink-0 ${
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
                className={`px-3 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap shrink-0 ${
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

        {testBackend === 'self-test' ? (
          <div className="bg-[#0B111E] border border-slate-800/90 rounded-md p-4 text-xs text-slate-300 space-y-2">
            <div className="font-semibold text-slate-100">
              Target Suite: <span className="font-mono text-amber-400">custom-openai-harness/</span>{' '}
              <span className="text-slate-500">·</span>{' '}
              <span className="font-mono text-slate-300">ple/sample_submissions/custom-openai</span>
            </div>
            <p className="text-slate-400 leading-relaxed">
              Runs <span className="font-mono text-slate-200">tests/test_custom_openai_harness.py</span> and{' '}
              <span className="font-mono text-slate-200">tests/test_protocol_ws.mjs</span> locally on the Node + Python 3.11 server: verifies{' '}
              <span className="font-mono text-slate-200">submission.yaml</span> against <span className="font-mono text-slate-200">ple/kit/spec.py</span>, exercises{' '}
              <span className="font-mono text-slate-200">serve.py</span> (<span className="font-mono text-slate-200">bash</span>,{' '}
              <span className="font-mono text-slate-200">read_file</span>, <span className="font-mono text-slate-200">write_file</span> w/ append,{' '}
              <span className="font-mono text-slate-200">edit_file</span>, MCP HTTP proxy, 400 <span className="font-mono text-slate-200">remedy()</span>,{' '}
              <span className="font-mono text-slate-200">compact()</span>, and <span className="font-mono text-slate-200">cancel</span>) plus a live WebSocket handshake.
            </p>
          </div>
        ) : (
        <>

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
              <label className="mt-3 flex items-center gap-2 text-xs text-slate-300 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={fallbackOnOverload}
                  onChange={(e) => setFallbackOnOverload(e.target.checked)}
                  className="rounded border-slate-700 bg-[#0B111E] text-amber-500 focus:ring-amber-500"
                />
                <span>Auto-failover to lighter NIM models on HTTP 503 Overload</span>
              </label>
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

        <div className="mt-4 bg-[#0B111E] border border-slate-800/90 rounded-md p-4 space-y-3">
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
            <div>
              <div className="text-xs font-semibold text-slate-100">
                VM Streamable HTTP MCP Servers (Optional Live Tool Proxy)
              </div>
              <p className="text-[11px] text-slate-400 mt-0.5">
                Enable local VM MCP servers (such as <span className="font-mono">python3 local_orch/vm_mcp_server.py</span> on <span className="font-mono">http://127.0.0.1:8000/mcp/</span>) to wire live <span className="font-mono">mcp_find</span> and <span className="font-mono">mcp_call</span> tools into tests.
                {envMcpServers.length > 0 && (
                  <span className="text-emerald-400 font-mono ml-1.5">
                    · {envMcpServers.length} env endpoint(s) detected
                  </span>
                )}
              </p>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => void handleProbeMcp()}
                disabled={probingMcp}
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-[11px] font-medium bg-[#162032] border border-slate-700/80 hover:border-amber-500/60 text-slate-100 rounded whitespace-nowrap shrink-0"
              >
                <RefreshCw className={`w-3 h-3 ${probingMcp ? 'animate-spin' : ''}`} />
                <span>{probingMcp ? 'Probing...' : 'Probe MCP Tools'}</span>
              </button>
              <button
                type="button"
                onClick={() =>
                  setMcpServers((prev) => [
                    ...prev,
                    {
                      id: `mcp-${Date.now()}`,
                      name: `vm-mcp-${prev.length + 1}`,
                      url: `http://127.0.0.1:${8000 + prev.length}/mcp/`,
                      enabled: true,
                    },
                  ])
                }
                className="px-2.5 py-1.5 text-[11px] font-medium bg-[#162032] border border-slate-700/80 hover:border-amber-500/60 text-amber-300 rounded whitespace-nowrap shrink-0"
              >
                + Add MCP
              </button>
            </div>
          </div>

          <div className="space-y-2">
            {mcpServers.map((srv) => (
              <div key={srv.id} className="flex flex-col sm:flex-row sm:items-center gap-2">
                <label className="inline-flex items-center gap-2 text-xs text-slate-300 shrink-0 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={srv.enabled}
                    onChange={(e) =>
                      setMcpServers((prev) =>
                        prev.map((item) => (item.id === srv.id ? { ...item, enabled: e.target.checked } : item))
                      )
                    }
                    className="accent-amber-500 rounded"
                  />
                  <span className="text-[11px] text-slate-400">Enable</span>
                </label>
                <input
                  type="text"
                  aria-label="Test MCP server name"
                  value={srv.name}
                  onChange={(e) =>
                    setMcpServers((prev) =>
                      prev.map((item) => (item.id === srv.id ? { ...item, name: e.target.value } : item))
                    )
                  }
                  placeholder="vm-tools"
                  className="sm:w-36 px-2.5 py-1.5 text-xs font-mono bg-[#111A2B] border border-slate-700/80 rounded text-slate-100 focus:outline-none focus:border-amber-500"
                />
                <input
                  type="text"
                  aria-label="Test MCP server Streamable HTTP URL"
                  value={srv.url}
                  onChange={(e) =>
                    setMcpServers((prev) =>
                      prev.map((item) => (item.id === srv.id ? { ...item, url: e.target.value } : item))
                    )
                  }
                  placeholder="http://127.0.0.1:8000/mcp/"
                  className="flex-1 px-2.5 py-1.5 text-xs font-mono bg-[#111A2B] border border-slate-700/80 rounded text-slate-100 focus:outline-none focus:border-amber-500"
                />
                <button
                  type="button"
                  onClick={() => setMcpServers((prev) => prev.filter((item) => item.id !== srv.id))}
                  className="px-2 py-1.5 text-[11px] text-slate-400 hover:text-red-300 border border-slate-800 hover:border-red-500/40 rounded whitespace-nowrap shrink-0"
                >
                  Remove
                </button>
              </div>
            ))}
          </div>

          {mcpProbeError && (
            <div className="text-[11px] font-mono text-red-300">{mcpProbeError}</div>
          )}

          {mcpProbeResult && (
            <div className="pt-2 border-t border-slate-800/80 space-y-1.5 text-[11px] font-mono">
              <div className="text-slate-300">
                Probe result:{' '}
                <span className={mcpProbeResult.reachableCount > 0 ? 'text-emerald-400' : 'text-amber-300'}>
                  {mcpProbeResult.reachableCount}/{mcpProbeResult.servers.length} reachable · {mcpProbeResult.totalTools} tool(s)
                </span>
              </div>
              {mcpProbeResult.servers.map((srv) => (
                <div key={`${srv.name}-${srv.url}`} className="text-slate-400">
                  <span className={srv.reachable ? 'text-emerald-400' : 'text-red-400'}>
                    [{srv.reachable ? 'OK' : 'UNREACHABLE'}]
                  </span>{' '}
                  <span className="text-slate-200">{srv.name}</span> ({srv.url}){' '}
                  {srv.reachable
                    ? `→ tools: ${srv.tools.map((t) => t.toolName || t.name || t.qualifiedName || 'tool').join(', ') || 'none'}`
                    : `→ ${srv.error || 'connection failed'}`}
                </div>
              ))}
            </div>
          )}
        </div>

        </>
        )}

        <div className="mt-5 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 pt-4 border-t border-slate-800/80">
          {testBackend === 'self-test' ? (
            <div className="text-xs text-slate-400">
              <span className="text-emerald-400 font-medium">Zero-secret local harness test</span>
              <span className="mx-1.5 text-slate-600" aria-hidden="true">·</span>
              <span>Python 3.11 + Node Serve Protocol v1 WebSocket + Streamable HTTP MCP</span>
            </div>
          ) : testBackend === 'nim' ? (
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
            onClick={() => {
              if (testBackend === 'self-test') void handleRunSelfTest();
              else if (testBackend === 'nim') void handleRunNimTest();
              else void handleRunLlamaTest();
            }}
            disabled={
              running ||
              (testBackend !== 'self-test' && (!hfConfigured || (testBackend === 'nim' && !status?.configured)))
            }
            className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-slate-950 bg-amber-500 hover:bg-amber-400 disabled:opacity-50 disabled:cursor-not-allowed rounded-md transition-colors whitespace-nowrap shrink-0"
          >
            <Play className="w-3.5 h-3.5" />
            <span>
              {running
                ? nimProgress || 'Running...'
                : testBackend === 'self-test'
                ? 'Run custom-openai Harness Test'
                : testBackend === 'nim'
                ? 'Run 1-Artifact Test (NIM)'
                : 'Run 1-Artifact Test (llama.cpp)'}
            </span>
          </button>
        </div>
      </div>

      {runError && (
        <div className="bg-[#111A2B] border border-red-500/40 rounded-lg p-4 space-y-3">
          <div className="text-xs text-red-300 font-mono whitespace-pre-wrap">{runError}</div>
          {(runError.includes('503') || runError.includes('Overloaded') || runError.includes('429')) && (
            <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-slate-800/80">
              {testBackend === 'nim' && (
                <button
                  type="button"
                  onClick={() => void handleRunNimTest()}
                  disabled={running}
                  className="px-3 py-1.5 text-xs font-medium bg-[#162032] border border-slate-700/80 hover:border-amber-500/60 text-slate-100 rounded-md whitespace-nowrap shrink-0"
                >
                  Retry NIM Test
                </button>
              )}
              {testBackend === 'nim' && selectedModel !== 'nvidia/nemotron-3.5-lightning-30b-a3b' && (
                <button
                  type="button"
                  onClick={() => void handleRunNimTest('nvidia/nemotron-3.5-lightning-30b-a3b')}
                  disabled={running}
                  className="px-3 py-1.5 text-xs font-medium bg-amber-500 hover:bg-amber-400 text-slate-950 font-semibold rounded-md whitespace-nowrap shrink-0"
                >
                  Try nemotron-3.5-lightning-30b-a3b
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  setTestBackend('self-test');
                  setRunError(null);
                  void handleRunSelfTest();
                }}
                disabled={running}
                className="px-3 py-1.5 text-xs font-medium bg-[#162032] border border-slate-700/80 hover:border-amber-500/60 text-amber-300 rounded-md whitespace-nowrap shrink-0"
              >
                Run custom-openai Harness Test (Local)
              </button>
            </div>
          )}
        </div>
      )}

      {/* Results View */}
      {result && (
        <div className="space-y-6">
          <div className="bg-[#111A2B] border border-slate-800/90 rounded-lg p-5 space-y-4">
            <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
              <div className="grid grid-cols-2 sm:grid-cols-6 gap-5 text-xs flex-1">
                <div>
                  <div className="text-slate-400">Artifact Status</div>
                  <div
                    className={`font-semibold mt-1 ${
                      result.manifestPreview.usable ? 'text-emerald-400' : 'text-red-400'
                    }`}
                  >
                    {result.manifestPreview.usable ? 'Deliverable Written' : 'No Deliverable Written'}
                  </div>
                </div>
                <div>
                  <div className="text-slate-400">Grader Score</div>
                  <div
                    className={`font-mono tabular-nums font-semibold mt-1 ${
                      result.grading?.score !== null && result.grading?.score !== undefined
                        ? result.grading.score >= 0.7
                          ? 'text-emerald-400'
                          : result.grading.score > 0
                          ? 'text-amber-300'
                          : 'text-red-400'
                        : 'text-amber-300/90'
                    }`}
                  >
                    {result.grading?.score !== null && result.grading?.score !== undefined
                      ? `${result.grading.score.toFixed(2)}${
                          result.grading.status === 'provisional' ? ' (Rubric)' : ''
                        }`
                      : result.grading?.status === 'docker-required'
                      ? 'Docker Req'
                      : result.manifestPreview.usable
                      ? 'Ungraded'
                      : '0.00'}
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

            {result.grading && (
              <div className="text-xs text-slate-200 bg-[#0B111E] border border-slate-800/80 rounded px-3.5 py-2.5 space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <span className="font-semibold text-amber-400">
                      Grader ({result.grading.mode}):{' '}
                    </span>
                    <span>{result.grading.detail}</span>
                  </div>
                </div>
                {result.grading.criteriaResults && result.grading.criteriaResults.length > 0 && (
                  <details className="pt-1">
                    <summary className="text-[11px] font-mono text-amber-300/90 hover:text-amber-200 cursor-pointer select-none">
                      View Criterion Breakdown ({result.grading.criteriaResults.filter((c) => c.passed).length}/
                      {result.grading.criteriaResults.length} passed)
                    </summary>
                    <div className="mt-2 space-y-1.5 max-h-56 overflow-y-auto">
                      {result.grading.criteriaResults.map((c, idx) => (
                        <div
                          key={`${c.id || idx}`}
                          className="p-2 rounded bg-[#111A2B] border border-slate-800/90 flex items-start justify-between gap-3"
                        >
                          <div className="space-y-0.5">
                            <div className="text-[11px] text-slate-100">
                              <span className="font-mono text-slate-400 mr-1.5">{c.id || `C${idx + 1}`}</span>
                              {c.description}
                            </div>
                            {c.reason && <div className="text-[11px] text-slate-400">{c.reason}</div>}
                          </div>
                          <span
                            className={`text-[11px] font-mono shrink-0 ${
                              c.passed ? 'text-emerald-400' : 'text-red-400'
                            }`}
                          >
                            {c.passed ? 'PASS' : 'FAIL'} ({c.points ?? (c.passed ? 1 : 0)}/{c.maxPoints ?? 1})
                          </span>
                        </div>
                      ))}
                    </div>
                  </details>
                )}
                {result.grading.verifierOutput && (
                  <details className="pt-1">
                    <summary className="text-[11px] font-mono text-slate-400 hover:text-slate-200 cursor-pointer select-none">
                      View Task Verifier Output
                    </summary>
                    <pre className="mt-2 p-2.5 rounded bg-[#111A2B] border border-slate-800/90 text-[11px] font-mono text-slate-300 whitespace-pre-wrap max-h-44 overflow-y-auto">
                      {result.grading.verifierOutput}
                    </pre>
                  </details>
                )}
              </div>
            )}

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
