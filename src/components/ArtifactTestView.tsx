import { AlertTriangle, Check, ChevronDown, ChevronRight, Copy, Download, FileText, Play, RefreshCw } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { LLAMA_MODEL_SPECS, PROVIDER_PRESETS } from '../engine/presets';
import { OFFLINE_29_DEV_TASKS } from '../engine/writeupData';
import { DevTaskRecord, FailureCategory, SubmissionConfig, VmMcpServerConfig } from '../types/ple';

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
  onUpdateConfig?: (patch: Partial<SubmissionConfig>) => void;
  focusedTaskId?: string | null;
  initialRunScope?: 'single' | 'batch';
  tasks?: DevTaskRecord[];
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
  datasetStatus: DatasetStoreSummary | null;
  cachedTaskIdSet: Set<string>;
  syncingStore: boolean;
  syncProgressText: string | null;
  syncJobId?: string | null;
  onSyncStoreOnce: () => Promise<void>;
  onCancelSync?: () => Promise<void>;
  onRefreshStoreStatus: () => Promise<void>;
  onProcessStatusChange?: (label: string | null) => void;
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

export interface DatasetStoreSummary {
  dataDir: string;
  hfConfigured: boolean;
  nimConfigured?: boolean;
  tasksCount: number;
  runsCount: number;
  totalBytes: number;
  cachedTasks: Array<{
    taskId: string;
    syncedAt: string;
    fileCount: number;
    testCount: number;
    totalBytes: number;
    hasRun: boolean;
    lastUsable: boolean | null;
    lastScore: number | null;
    lastGradingStatus: string | null;
  }>;
}

interface BatchRunRow {
  taskId: string;
  status: 'done' | 'error';
  usable: boolean;
  score: number | null;
  gradingStatus: 'graded' | 'provisional' | 'docker-required' | 'ungraded';
  gradingDetail: string;
  tokensUsed: number;
  runtimeSec: number;
  deliverableCount: number;
  failureCategory: FailureCategory;
  error?: string;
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
  onUpdateConfig,
  focusedTaskId,
  initialRunScope = 'single',
  tasks,
  onRecordTaskResult,
  datasetStatus,
  cachedTaskIdSet,
  syncingStore,
  syncProgressText,
  syncJobId,
  onSyncStoreOnce,
  onCancelSync,
  onRefreshStoreStatus,
  onProcessStatusChange,
}: ArtifactTestViewProps) {
  const [status, setStatus] = useState<NimStatusResponse | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [loadingStatus, setLoadingStatus] = useState<boolean>(true);

  const [runScope, setRunScope] = useState<'single' | 'batch'>(initialRunScope);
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
  const [streamSource, setStreamSource] = useState<'local-store' | 'huggingface' | null>(null);
  const [streamError, setStreamError] = useState<string | null>(null);

  const [batchSubset, setBatchSubset] = useState<'cached' | 'untested' | 'all29'>('cached');
  const [batchRunning, setBatchRunning] = useState<boolean>(false);
  const [batchJobId, setBatchJobId] = useState<string | null>(null);
  const [batchProgressText, setBatchProgressText] = useState<string | null>(null);
  const [batchResults, setBatchResults] = useState<BatchRunRow[]>([]);
  const batchCancelRef = useRef<boolean>(false);

  const [running, setRunning] = useState<boolean>(false);
  const [nimProgress, setNimProgress] = useState<string | null>(null);
  const [runError, setRunError] = useState<string | null>(null);
  const [result, setResult] = useState<NimTestResult | null>(null);
  const [selectedFilePath, setSelectedFilePath] = useState<string | null>(null);
  const [selectedFailureCategory, setSelectedFailureCategory] = useState<FailureCategory>('None');
  const [copiedFile, setCopiedFile] = useState<boolean>(false);
  const [savedToTracker, setSavedToTracker] = useState<boolean>(false);
  const [fallbackOnOverload, setFallbackOnOverload] = useState<boolean>(true);
  const [envMcpServers, setEnvMcpServers] = useState<Array<{ name: string; url: string }>>([]);
  const [probingMcp, setProbingMcp] = useState<boolean>(false);
  const [mcpProbeError, setMcpProbeError] = useState<string | null>(null);
  const [mcpProbeResult, setMcpProbeResult] = useState<McpProbeResponse | null>(null);
  const [showAdvancedOptions, setShowAdvancedOptions] = useState<boolean>(() =>
    Boolean(config.vmMcpServers?.some((s) => s.enabled))
  );

  const previewSeqRef = useRef<number>(0);
  const prevFocusedTaskRef = useRef<string | null | undefined>(focusedTaskId);

  const mcpServers = useMemo(() => config.vmMcpServers || [], [config.vmMcpServers]);

  const updateMcpServers = (updater: (prev: VmMcpServerConfig[]) => VmMcpServerConfig[]) => {
    const next = updater(mcpServers);
    onUpdateConfig?.({ vmMcpServers: next });
  };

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

  useEffect(() => {
    setRunScope(initialRunScope);
    if (initialRunScope === 'batch') {
      setTestBackend((prev) =>
        prev === 'self-test'
          ? config.providerRoute === 'local-llamacpp'
            ? 'llamacpp'
            : 'nim'
          : prev
      );
    }
  }, [initialRunScope, config.providerRoute]);

  useEffect(() => {
    if (running || batchRunning) return;
    const clean = config.modelId.replace(/^(openai-compatible|google-cloud)\//, '');
    if (NIM_MODELS.includes(clean)) {
      setSelectedModel(clean);
    }
    if (LLAMA_MODELS.includes(clean)) {
      setLlamaModel(clean);
    }
    if (config.llamaTopology === 'kaggle-tunnel' || config.executionPattern === 'kaggle-pattern-a') {
      if (config.localTunnelUrl) setLlamaEndpoint(config.localTunnelUrl);
    } else if (config.providerRoute === 'local-llamacpp' && config.baseUrl) {
      setLlamaEndpoint(config.baseUrl);
    }
  }, [
    config.modelId,
    config.providerRoute,
    config.baseUrl,
    config.localTunnelUrl,
    config.llamaTopology,
    config.executionPattern,
    running,
    batchRunning,
  ]);

  useEffect(() => {
    if (!onProcessStatusChange) return;
    if (batchRunning) {
      onProcessStatusChange(batchProgressText || 'Running batch evaluation...');
    } else if (running) {
      onProcessStatusChange(nimProgress || `Running ${selectedTaskId}...`);
    } else {
      onProcessStatusChange(null);
    }
  }, [running, batchRunning, nimProgress, batchProgressText, selectedTaskId, onProcessStatusChange]);

  const selectedTaskIsCached = cachedTaskIdSet.has(selectedTaskId);

  const fetchHfTaskPreview = useCallback(async (id: string) => {
    const seq = ++previewSeqRef.current;
    setStreamingPreview(true);
    setStreamError(null);
    setStreamSource(null);
    try {
      const resp = await fetch(`/api/hf/task/${encodeURIComponent(id)}`);
      const data = await safeReadJson<{
        error?: string;
        source?: 'local-store' | 'huggingface';
        instruction?: string;
        files?: Array<{ path: string; size: number }>;
      }>(resp, 'Task loader');
      if (seq !== previewSeqRef.current) return;
      if (!resp.ok) {
        setStreamError(data.error || `Failed loading ${id}.`);
        return;
      }
      if (data.source) setStreamSource(data.source);
      if (data.instruction) {
        setCustomInstruction(data.instruction);
      } else {
        setStreamError(`No instruction.md found in dataset for "${id}".`);
      }
      setStreamedPreviewFiles(Array.isArray(data.files) ? data.files : []);
    } catch (err) {
      if (seq !== previewSeqRef.current) return;
      setStreamError(err instanceof Error ? err.message : 'Network error loading task.');
    } finally {
      if (seq === previewSeqRef.current) {
        setStreamingPreview(false);
      }
    }
  }, []);

  useEffect(() => {
    let targetId = selectedTaskId;
    if (focusedTaskId && focusedTaskId !== prevFocusedTaskRef.current) {
      prevFocusedTaskRef.current = focusedTaskId;
      targetId = focusedTaskId;
      setSelectedTaskId(focusedTaskId);
    }
    if (targetId && (hfConfigured || cachedTaskIdSet.has(targetId))) {
      void fetchHfTaskPreview(targetId);
    }
  }, [focusedTaskId, selectedTaskId, hfConfigured, cachedTaskIdSet, fetchHfTaskPreview]);

  const fetchStatus = useCallback(async () => {
    setLoadingStatus(true);
    setStatusError(null);
    try {
      const [nimResp, hfResp, vmResp] = await Promise.all([
        fetch('/api/nim/status'),
        fetch('/api/hf/status'),
        fetch('/api/vm/status'),
        onRefreshStoreStatus(),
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
  }, [onRefreshStoreStatus]);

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
    void fetchStatus();
  }, [fetchStatus]);

  const handleTaskChange = (id: string) => {
    setSelectedTaskId(id);
    setStreamedPreviewFiles([]);
    setStreamSource(null);
    setStreamError(null);
    setCustomInstruction('');
    if (hfConfigured || cachedTaskIdSet.has(id)) {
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

  const runSingleLlamaTask = async (
    targetTaskId: string,
    instrOverride: string,
    specOverride: string
  ): Promise<NimTestResult> => {
    const startedAt = Date.now();
    const trace: NimTestResult['trace'] = [];
    let sessionId: string | null = null;
    let totalIn = 0;
    let totalOut = 0;
    let finalMessage = '';

    const cleanEndpoint = llamaEndpoint.trim().replace(/\/+$/, '');
    if (!cleanEndpoint) {
      throw new Error('Enter a valid llama-server OpenAI-compatible base URL (e.g. http://127.0.0.1:8080/v1).');
    }

    try {
      const sessionResp = await fetch('/api/sandbox/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          taskId: targetTaskId,
          starterSpec: specOverride,
          mcpServers: getActiveMcpPayload(),
        }),
      });
      const sessionData = await safeReadJson<{
        error?: string;
        source?: 'local-store' | 'huggingface';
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

      const isPlaceholder = /^Solve dev task\s+/i.test(instrOverride.trim());
      const effectiveInstruction =
        (!isPlaceholder && instrOverride.trim()) ||
        (typeof sessionData.instruction === 'string' && sessionData.instruction.trim()) ||
        instrOverride.trim();
      if (!effectiveInstruction) {
        throw new Error(`No dataset instruction.md loaded for task "${targetTaskId}".`);
      }

      trace.push({
        step: 1,
        direction: 'orchestrator->harness',
        type: 'task',
        summary: `Initialized sandbox for ${targetTaskId} (${sessionData.source || 'hf'}) targeting ${cleanEndpoint} (${llamaModel})`,
        payload: {
          type: 'task',
          protocol: 1,
          session: targetTaskId,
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
          finalMessage = (finalHead + candidateText).trim();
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
                finalMessage = stripThinkText(flushMsg.content || '');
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
            finalMessage = stripThinkText(wrapData.choices?.[0]?.message?.content || '');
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
          durationMs: Date.now() - startedAt,
          inputTokens: totalIn,
          outputTokens: totalOut,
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
      return typed;
    } catch (err) {
      if (sessionId) {
        fetch('/api/sandbox/finish', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sessionId, model: llamaModel }),
        }).catch(() => {});
      }
      throw err;
    }
  };

  const handleRunLlamaTest = async () => {
    setRunning(true);
    setRunError(null);
    setResult(null);
    setSavedToTracker(false);
    try {
      const typed = await runSingleLlamaTask(selectedTaskId, customInstruction, starterSpec);
      const modelTag = typed.suggestedFailureCategory || (typed.manifestPreview.usable ? 'None' : 'Stopped Early');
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
      void fetchStatus();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed contacting local llama-server.';
      setRunError(
        `${msg}\n\nVerify llama-server is running with --jinja --host 0.0.0.0 --port 8080 and accepts requests from this browser origin.`
      );
    } finally {
      setRunning(false);
    }
  };

  const batchQueuedTaskIds = useMemo(() => {
    const all29 = (tasks && tasks.length > 0 ? tasks : OFFLINE_29_DEV_TASKS).map((t) => t.id);
    if (batchSubset === 'cached') {
      const cached = Array.from(cachedTaskIdSet);
      return cached.length > 0 ? cached : [];
    }
    if (batchSubset === 'untested') {
      const taskStatusMap = new Map((tasks || []).map((t) => [t.id, t.status]));
      return all29.filter((id) => {
        const st = taskStatusMap.get(id);
        return !st || st === 'untested' || st === 'missing' || st === 'failed';
      });
    }
    return all29;
  }, [batchSubset, cachedTaskIdSet, tasks]);

  const handleRunBatchInference = async () => {
    if (batchQueuedTaskIds.length === 0) {
      setRunError('No tasks matched the selected batch filter. Download tasks into the local store first.');
      return;
    }
    setBatchRunning(true);
    setRunError(null);
    setBatchResults([]);
    batchCancelRef.current = false;

    if (testBackend === 'nim') {
      setBatchProgressText(`Starting batch NIM inference (${batchQueuedTaskIds.length} tasks)...`);
      try {
        const startResp = await fetch('/api/nim/batch-inference/start', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            taskIds: batchQueuedTaskIds,
            modelId: selectedModel,
            systemPrompt: config.systemPrompt,
            maxTokens: Math.min(Math.max(config.maxTokens, 8192), 16384),
            fallbackOnOverload,
            mcpServers: getActiveMcpPayload(),
          }),
        });
        const startData = await safeReadJson<{ batchId?: string; totalTasks?: number; error?: string }>(
          startResp,
          'Batch inference start'
        );
        if (!startResp.ok || !startData.batchId) {
          throw new Error(startData.error || `Failed starting batch inference (HTTP ${startResp.status})`);
        }
        const bid = startData.batchId;
        setBatchJobId(bid);

        const recordedSet = new Set<string>();
        for (let poll = 0; poll < 10800; poll++) {
          await new Promise((r) => setTimeout(r, 2000));
          const stResp = await fetch(`/api/nim/batch-inference/status/${encodeURIComponent(bid)}`);
          if (!stResp.ok) break;
          const st = await safeReadJson<{
            status: 'running' | 'done' | 'cancelled' | 'error';
            totalTasks: number;
            completedCount: number;
            currentTaskId: string | null;
            currentTaskMessage?: string;
            results: Array<{
              taskId: string;
              status: 'done' | 'error';
              usable: boolean;
              score: number | null;
              gradingStatus: 'graded' | 'provisional' | 'docker-required' | 'ungraded';
              gradingDetail: string;
              tokensUsed: number;
              runtimeSec: number;
              deliverableCount: number;
              finalMessage: string;
              failureCategory: string;
              failureReason: string;
              error?: string;
            }>;
            error?: string;
          }>(stResp, 'Batch inference status');

          const mappedRows: BatchRunRow[] = (st.results || []).map((r) => ({
            taskId: r.taskId,
            status: r.status,
            usable: r.usable,
            score: r.score,
            gradingStatus: r.gradingStatus,
            gradingDetail: r.gradingDetail,
            tokensUsed: r.tokensUsed,
            runtimeSec: r.runtimeSec,
            deliverableCount: r.deliverableCount,
            failureCategory: FAILURE_CATEGORIES.includes(r.failureCategory as FailureCategory)
              ? (r.failureCategory as FailureCategory)
              : 'Other',
            error: r.error,
          }));
          setBatchResults(mappedRows);

          for (const r of st.results || []) {
            if (!recordedSet.has(r.taskId)) {
              recordedSet.add(r.taskId);
              if (onRecordTaskResult) {
                onRecordTaskResult(r.taskId, {
                  tokensUsed: r.tokensUsed,
                  runtimeSec: r.runtimeSec,
                  finalMessage: r.finalMessage,
                  deliverableCount: r.deliverableCount,
                  usable: r.usable,
                  score: r.score,
                  gradingStatus: r.gradingStatus,
                  gradingDetail: r.gradingDetail,
                  failureCategory: FAILURE_CATEGORIES.includes(r.failureCategory as FailureCategory)
                    ? (r.failureCategory as FailureCategory)
                    : 'Other',
                  failureReason: r.failureReason,
                });
              }
            }
          }

          setBatchProgressText(
            `${st.completedCount}/${st.totalTasks} complete${
              st.currentTaskId ? ` · running ${st.currentTaskId} (${st.currentTaskMessage || 'working...'})` : ''
            }`
          );
          if (st.status !== 'running') {
            if (st.status === 'error') setRunError(st.error || 'Batch NIM inference failed.');
            break;
          }
        }
        await fetchStatus();
      } catch (err) {
        setRunError(err instanceof Error ? err.message : 'Batch NIM inference failed.');
      } finally {
        setBatchRunning(false);
        setBatchJobId(null);
      }
      return;
    }

    // Local llama.cpp sequential inference across stored tasks
    const rows: BatchRunRow[] = [];
    try {
      for (let i = 0; i < batchQueuedTaskIds.length; i++) {
        if (batchCancelRef.current) {
          setBatchProgressText(`Cancelled after ${i}/${batchQueuedTaskIds.length} task(s).`);
          break;
        }
        const tid = batchQueuedTaskIds[i];
        setBatchProgressText(`Running ${i + 1}/${batchQueuedTaskIds.length} · ${tid} via ${llamaModel}`);
        try {
          const typed = await runSingleLlamaTask(tid, '', '');
          const deliverableCount = typed.files.filter((f) => f.isDeliverable || isDeliverableFilePath(f.path)).length;
          const failureCategory = typed.suggestedFailureCategory || (typed.manifestPreview.usable ? 'None' : 'Stopped Early');
          const row: BatchRunRow = {
            taskId: tid,
            status: 'done',
            usable: typed.manifestPreview.usable,
            score: typed.grading?.score ?? (typed.manifestPreview.usable ? null : 0),
            gradingStatus: typed.grading?.status ?? (typed.manifestPreview.usable ? 'ungraded' : 'graded'),
            gradingDetail: typed.grading?.detail || '',
            tokensUsed: typed.usage.input_tokens + typed.usage.output_tokens,
            runtimeSec: Number((typed.durationMs / 1000).toFixed(1)),
            deliverableCount,
            failureCategory,
          };
          rows.push(row);
          setBatchResults([...rows]);
          if (onRecordTaskResult) {
            onRecordTaskResult(tid, {
              tokensUsed: row.tokensUsed,
              runtimeSec: row.runtimeSec,
              finalMessage: typed.finalMessage,
              deliverableCount,
              usable: row.usable,
              score: row.score,
              gradingStatus: row.gradingStatus,
              gradingDetail: row.gradingDetail,
              failureCategory,
              failureReason: typed.failureReason,
            });
          }
        } catch (taskErr) {
          const msg = taskErr instanceof Error ? taskErr.message : 'Local model inference failed.';
          const errRow: BatchRunRow = {
            taskId: tid,
            status: 'error',
            usable: false,
            score: 0,
            gradingStatus: 'graded',
            gradingDetail: msg,
            tokensUsed: 0,
            runtimeSec: 0,
            deliverableCount: 0,
            failureCategory: 'Other',
            error: msg,
          };
          rows.push(errRow);
          setBatchResults([...rows]);
        }
      }
      await fetchStatus();
    } finally {
      setBatchRunning(false);
    }
  };

  const handleCancelBatchInference = async () => {
    batchCancelRef.current = true;
    if (batchJobId) {
      await fetch(`/api/nim/batch-inference/cancel/${encodeURIComponent(batchJobId)}`, { method: 'POST' }).catch(() => {});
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
      {/* Compact Environment Notices */}
      {testBackend !== 'self-test' &&
        !loadingStatus &&
        !hfConfigured &&
        !(runScope === 'single' && selectedTaskIsCached) &&
        !(runScope === 'batch' && (datasetStatus?.tasksCount || 0) > 0) && (
          <div className="bg-neutral-950 border border-neutral-700 rounded-lg px-4 py-3 flex items-center gap-3 text-xs text-neutral-200">
            <AlertTriangle className="w-4 h-4 text-white shrink-0" />
            <span>
              Set <span className="font-mono text-white">HF_TOKEN</span> in Secrets to download remote tasks, or switch to{' '}
              <span className="font-semibold text-white">Harness Self-Test</span>.
            </span>
          </div>
        )}

      {testBackend === 'nim' && status && !status.configured && (
        <div className="bg-neutral-950 border border-neutral-700 rounded-lg px-4 py-3 flex items-center gap-3 text-xs text-neutral-200">
          <AlertTriangle className="w-4 h-4 text-white shrink-0" />
          <span>
            <span className="font-mono text-white">NVIDIA_API_KEY</span> is not set in Secrets. Add it, switch to Local llama.cpp, or run Harness Self-Test.
          </span>
        </div>
      )}

      {statusError && (
        <div className="bg-neutral-950 border border-neutral-600 rounded-lg p-4 text-xs text-white">
          Error: {statusError}
        </div>
      )}

      {/* Main Test Runner Panel */}
      <div className="bg-neutral-950 border border-neutral-800 rounded-lg divide-y divide-neutral-800">
        {/* Top Row: Backend & Scope Switcher + Refresh */}
        <div className="px-5 py-4 flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex p-1 bg-black border border-neutral-800 rounded-md gap-1">
              <button
                type="button"
                onClick={() => setTestBackend('self-test')}
                className={`px-3 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap shrink-0 ${
                  testBackend === 'self-test'
                    ? 'bg-white text-black font-semibold'
                    : 'text-neutral-400 hover:text-white'
                }`}
              >
                Harness Self-Test
              </button>
              <button
                type="button"
                onClick={() => setTestBackend('nim')}
                className={`px-3 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap shrink-0 ${
                  testBackend === 'nim'
                    ? 'bg-white text-black font-semibold'
                    : 'text-neutral-400 hover:text-white'
                }`}
              >
                NVIDIA NIM
              </button>
              <button
                type="button"
                onClick={() => setTestBackend('llamacpp')}
                className={`px-3 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap shrink-0 ${
                  testBackend === 'llamacpp'
                    ? 'bg-white text-black font-semibold'
                    : 'text-neutral-400 hover:text-white'
                }`}
              >
                Local llama.cpp
              </button>
            </div>

            {testBackend !== 'self-test' && (
              <div className="inline-flex p-1 bg-black border border-neutral-800 rounded-md gap-1">
                <button
                  type="button"
                  onClick={() => setRunScope('single')}
                  className={`px-3 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap shrink-0 ${
                    runScope === 'single'
                      ? 'bg-white text-black font-semibold'
                      : 'text-neutral-400 hover:text-white'
                  }`}
                >
                  Single
                </button>
                <button
                  type="button"
                  onClick={() => setRunScope('batch')}
                  className={`px-3 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap shrink-0 ${
                    runScope === 'batch'
                      ? 'bg-white text-black font-semibold'
                      : 'text-neutral-400 hover:text-white'
                  }`}
                >
                  Batch
                </button>
              </div>
            )}
          </div>

          <button
            type="button"
            onClick={() => void fetchStatus()}
            disabled={loadingStatus}
            className="inline-flex items-center gap-1.5 text-xs font-medium text-neutral-300 hover:text-white transition-colors whitespace-nowrap shrink-0"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loadingStatus ? 'animate-spin' : ''}`} />
            <span>Refresh</span>
          </button>
        </div>

        {/* Core Parameters */}
        <div className="p-5 space-y-5">
          {testBackend === 'self-test' ? (
            <div className="text-xs text-neutral-300 leading-relaxed">
              Runs <span className="font-mono text-white">tests/test_custom_openai_harness.py</span> and{' '}
              <span className="font-mono text-white">tests/test_protocol_ws.mjs</span> locally without API keys—verifying{' '}
              <span className="font-mono text-white">submission.yaml</span>, tool calls, MCP discovery, compaction, and WebSocket Protocol v1 frames.
            </div>
          ) : (
            <>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
                {runScope === 'single' ? (
                  <div className="min-w-0 space-y-2.5">
                    <label htmlFor="nim-task" className="block text-xs font-medium text-neutral-300">
                      Dev Task
                    </label>
                    <select
                      id="nim-task"
                      value={isOfficialDevTask ? selectedTaskId : '__custom__'}
                      onChange={(e) => {
                        if (e.target.value !== '__custom__') handleTaskChange(e.target.value);
                      }}
                      className="w-full px-3 py-2 text-xs font-mono bg-black border border-neutral-700 rounded-md text-white focus:outline-none focus:border-white"
                    >
                      <optgroup label="29 Official Public Dev Tasks">
                        {OFFLINE_29_DEV_TASKS.map((t) => (
                          <option key={t.id} value={t.id}>
                            {t.id} ({t.domain}){cachedTaskIdSet.has(t.id) ? ' [Cached]' : ''}
                          </option>
                        ))}
                      </optgroup>
                      {!isOfficialDevTask && (
                        <option value="__custom__">Dataset Task: {selectedTaskId}</option>
                      )}
                    </select>

                    <div className="flex items-center gap-2">
                      <input
                        type="text"
                        aria-label="Explicit dataset task ID"
                        value={selectedTaskId}
                        onChange={(e) => setSelectedTaskId(e.target.value)}
                        className="min-w-0 flex-1 px-3 py-1.5 text-xs font-mono bg-black border border-neutral-800 rounded-md text-neutral-200 focus:outline-none focus:border-white"
                        placeholder="Task ID"
                      />
                      <button
                        type="button"
                        onClick={() => void fetchHfTaskPreview(selectedTaskId)}
                        disabled={streamingPreview || (!hfConfigured && !selectedTaskIsCached)}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-black border border-neutral-700 hover:border-neutral-500 disabled:opacity-40 text-white rounded-md whitespace-nowrap shrink-0"
                      >
                        <Download className="w-3.5 h-3.5" />
                        <span>
                          {streamingPreview ? 'Loading...' : selectedTaskIsCached ? 'Load Store' : 'Load HF'}
                        </span>
                      </button>
                    </div>

                    {streamError && (
                      <div className="text-[11px] text-white font-mono">Error: {streamError}</div>
                    )}
                    {streamedPreviewFiles.length > 0 && (
                      <div className="text-[11px] text-neutral-300 font-mono">
                        {streamSource === 'local-store' ? 'Local' : 'HF'} ({streamedPreviewFiles.length} files)
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="space-y-3">
                    <div className="flex items-center justify-between gap-2">
                      <div>
                        <div className="text-xs font-medium text-white">Batch Task Subset</div>
                        <div className="text-[11px] font-mono tabular-nums text-neutral-400 mt-0.5">
                          {datasetStatus?.tasksCount ?? 0} stored · {batchQueuedTaskIds.length} queued
                        </div>
                      </div>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => void onSyncStoreOnce()}
                          disabled={syncingStore || !hfConfigured}
                          className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-[11px] font-medium bg-black border border-neutral-700 hover:border-neutral-500 disabled:opacity-40 text-white rounded whitespace-nowrap shrink-0"
                        >
                          <Download className="w-3 h-3" />
                          <span>{syncingStore ? 'Caching...' : 'Cache All 29'}</span>
                        </button>
                        {syncingStore && syncJobId && onCancelSync && (
                          <button
                            type="button"
                            onClick={() => void onCancelSync()}
                            className="px-2 py-1.5 text-[11px] font-medium bg-black border border-neutral-600 hover:border-white text-white rounded whitespace-nowrap shrink-0"
                          >
                            Cancel
                          </button>
                        )}
                      </div>
                    </div>
                    {syncProgressText && (
                      <div className="text-[11px] font-mono text-neutral-300">{syncProgressText}</div>
                    )}
                    <div className="inline-flex p-0.5 bg-black border border-neutral-800 rounded-md gap-1">
                      {(
                        [
                          ['cached', `Cached (${cachedTaskIdSet.size})`],
                          ['untested', 'Untested'],
                          ['all29', 'All 29'],
                        ] as const
                      ).map(([key, label]) => (
                        <button
                          key={key}
                          type="button"
                          onClick={() => setBatchSubset(key)}
                          className={`px-2.5 py-1 text-[11px] font-medium rounded transition-colors whitespace-nowrap shrink-0 ${
                            batchSubset === key
                              ? 'bg-white text-black font-semibold'
                              : 'text-neutral-400 hover:text-white'
                          }`}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {testBackend === 'nim' ? (
                  <div className="min-w-0 space-y-2">
                    <label htmlFor="nim-model" className="block text-xs font-medium text-neutral-300">
                      NVIDIA NIM Model
                    </label>
                    <input
                      id="nim-model"
                      type="text"
                      value={selectedModel}
                      onChange={(e) => setSelectedModel(e.target.value)}
                      className="w-full px-3 py-2 text-xs font-mono bg-black border border-neutral-700 rounded-md text-white focus:outline-none focus:border-white"
                    />
                    <div className="flex flex-wrap gap-x-3 gap-y-1">
                      {NIM_MODELS.map((m) => (
                        <button
                          key={m}
                          type="button"
                          onClick={() => setSelectedModel(m)}
                          className={`text-[11px] font-mono underline underline-offset-2 ${
                            selectedModel === m ? 'text-white font-semibold' : 'text-neutral-400 hover:text-white'
                          }`}
                        >
                          {m.split('/').slice(-1)[0]}
                        </button>
                      ))}
                    </div>
                    <label className="pt-1 flex items-center gap-2 text-xs text-neutral-300 cursor-pointer select-none">
                      <input
                        type="checkbox"
                        checked={fallbackOnOverload}
                        onChange={(e) => setFallbackOnOverload(e.target.checked)}
                        className="accent-white rounded"
                      />
                      <span>Auto-failover on HTTP 503 Overload</span>
                    </label>
                  </div>
                ) : (
                  <div className="min-w-0 space-y-3">
                    <div>
                      <label htmlFor="llama-url" className="block text-xs font-medium text-neutral-300 mb-1">
                        llama-server Endpoint
                      </label>
                      <input
                        id="llama-url"
                        type="text"
                        value={llamaEndpoint}
                        onChange={(e) => setLlamaEndpoint(e.target.value)}
                        placeholder="http://127.0.0.1:8080/v1"
                        className="w-full px-3 py-2 text-xs font-mono bg-black border border-neutral-700 rounded-md text-white focus:outline-none focus:border-white"
                      />
                    </div>
                    <div>
                      <label htmlFor="llama-model" className="block text-xs font-medium text-neutral-300 mb-1">
                        Model Identifier
                      </label>
                      <input
                        id="llama-model"
                        type="text"
                        value={llamaModel}
                        onChange={(e) => setLlamaModel(e.target.value)}
                        className="w-full px-3 py-2 text-xs font-mono bg-black border border-neutral-700 rounded-md text-white focus:outline-none focus:border-white"
                      />
                    </div>
                  </div>
                )}
              </div>

              {runScope === 'single' && (
                <div>
                  <label htmlFor="nim-instr" className="block text-xs font-medium text-neutral-300 mb-1.5">
                    Task Instruction
                  </label>
                  <textarea
                    id="nim-instr"
                    rows={4}
                    value={customInstruction}
                    onChange={(e) => setCustomInstruction(e.target.value)}
                    className="w-full px-3 py-2 text-xs font-mono bg-black border border-neutral-700 rounded-md text-white focus:outline-none focus:border-white leading-relaxed"
                  />
                </div>
              )}
            </>
          )}
        </div>

        {/* Progressive Disclosure: Extra Guidance & VM MCP Servers */}
        {testBackend !== 'self-test' && (
          <div>
            <button
              type="button"
              onClick={() => setShowAdvancedOptions((v) => !v)}
              className="w-full px-5 py-3 flex items-center justify-between text-left hover:bg-neutral-900/50 transition-colors"
            >
              <span className="text-xs font-medium text-neutral-300">
                Extra Guidance &amp; VM MCP Servers
                {mcpServers.some((s) => s.enabled) && (
                  <span className="text-white font-mono ml-2">
                    ({mcpServers.filter((s) => s.enabled).length} MCP active)
                  </span>
                )}
              </span>
              {showAdvancedOptions ? (
                <ChevronDown className="w-4 h-4 text-neutral-400" />
              ) : (
                <ChevronRight className="w-4 h-4 text-neutral-400" />
              )}
            </button>

            {showAdvancedOptions && (
              <div className="px-5 pb-5 pt-3 space-y-4 border-t border-neutral-800">
                {runScope === 'single' && (
                  <div>
                    <label htmlFor="nim-spec" className="block text-xs text-neutral-300 mb-1.5">
                      Optional <span className="font-mono">extra_spec.txt</span>
                    </label>
                    <textarea
                      id="nim-spec"
                      rows={3}
                      value={starterSpec}
                      onChange={(e) => setStarterSpec(e.target.value)}
                      placeholder="Optional notes written alongside task files..."
                      className="w-full px-3 py-2 text-xs font-mono bg-black border border-neutral-700 rounded-md text-white placeholder:text-neutral-600 focus:outline-none focus:border-white"
                    />
                  </div>
                )}

                <div className="space-y-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs font-medium text-neutral-300">
                      Streamable HTTP MCP Servers (synced with Setup)
                      {envMcpServers.length > 0 && (
                        <span className="text-white font-mono ml-2">
                          · {envMcpServers.length} env detected
                        </span>
                      )}
                    </span>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => void handleProbeMcp()}
                        disabled={probingMcp}
                        className="inline-flex items-center gap-1.5 px-2.5 py-1 text-[11px] font-medium bg-black border border-neutral-700 hover:border-neutral-500 text-neutral-200 rounded whitespace-nowrap"
                      >
                        <RefreshCw className={`w-3 h-3 ${probingMcp ? 'animate-spin' : ''}`} />
                        <span>{probingMcp ? 'Probing...' : 'Probe'}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          updateMcpServers((prev) => [
                            ...prev,
                            {
                              id: `mcp-${Date.now()}`,
                              name: `vm-mcp-${prev.length + 1}`,
                              url: `http://127.0.0.1:${8000 + prev.length}/mcp/`,
                              enabled: true,
                            },
                          ])
                        }
                        className="px-2.5 py-1 text-[11px] font-medium bg-black border border-neutral-700 hover:border-neutral-500 text-white rounded whitespace-nowrap"
                      >
                        + Add MCP
                      </button>
                    </div>
                  </div>

                  {mcpServers.length === 0 && (
                    <div className="text-xs text-neutral-500">
                      No MCP servers configured. Add one above or configure in Setup.
                    </div>
                  )}

                  {mcpServers.map((srv) => (
                    <div key={srv.id} className="flex flex-col sm:flex-row sm:items-center gap-2">
                      <label className="inline-flex items-center gap-1.5 text-xs text-neutral-300 shrink-0 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={srv.enabled}
                          onChange={(e) =>
                            updateMcpServers((prev) =>
                              prev.map((item) =>
                                item.id === srv.id ? { ...item, enabled: e.target.checked } : item
                              )
                            )
                          }
                          className="accent-white rounded"
                        />
                        <span>On</span>
                      </label>
                      <input
                        type="text"
                        aria-label="Test MCP server name"
                        value={srv.name}
                        onChange={(e) =>
                          updateMcpServers((prev) =>
                            prev.map((item) =>
                              item.id === srv.id ? { ...item, name: e.target.value } : item
                            )
                          )
                        }
                        className="sm:w-36 px-2.5 py-1.5 text-xs font-mono bg-black border border-neutral-700 rounded text-white focus:outline-none focus:border-white"
                      />
                      <input
                        type="text"
                        aria-label="Test MCP server Streamable HTTP URL"
                        value={srv.url}
                        onChange={(e) =>
                          updateMcpServers((prev) =>
                            prev.map((item) =>
                              item.id === srv.id ? { ...item, url: e.target.value } : item
                            )
                          )
                        }
                        className="flex-1 px-2.5 py-1.5 text-xs font-mono bg-black border border-neutral-700 rounded text-white focus:outline-none focus:border-white"
                      />
                      <button
                        type="button"
                        onClick={() =>
                          updateMcpServers((prev) => prev.filter((item) => item.id !== srv.id))
                        }
                        className="px-2 py-1.5 text-[11px] text-neutral-400 hover:text-white"
                      >
                        Remove
                      </button>
                    </div>
                  ))}

                  {mcpProbeError && (
                    <div className="text-[11px] font-mono text-white">Error: {mcpProbeError}</div>
                  )}

                  {mcpProbeResult && (
                    <div className="pt-2 space-y-1 text-[11px] font-mono text-neutral-300">
                      <div>
                        Probe:{' '}
                        <span className="text-white font-semibold">
                          {mcpProbeResult.reachableCount}/{mcpProbeResult.servers.length} reachable ·{' '}
                          {mcpProbeResult.totalTools} tools
                        </span>
                      </div>
                      {mcpProbeResult.servers.map((srv) => (
                        <div key={`${srv.name}-${srv.url}`} className="text-neutral-400">
                          <span className={srv.reachable ? 'text-white font-semibold' : 'text-neutral-300'}>
                            [{srv.reachable ? 'OK' : 'ERR'}]
                          </span>{' '}
                          {srv.name}:{' '}
                          {srv.reachable
                            ? srv.tools
                                .map((t) => t.toolName || t.name || t.qualifiedName || 'tool')
                                .join(', ') || 'none'
                            : srv.error || 'failed'}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
        )}

        {/* Run Footer */}
        <div className="px-5 py-4 flex flex-wrap items-center justify-between gap-3">
          <div className="text-xs text-neutral-400">
            {testBackend === 'self-test' ? (
              <span>Zero-secret local harness test</span>
            ) : testBackend === 'nim' ? (
              <span>
                {status?.configured ? 'NVIDIA_API_KEY OK' : 'NVIDIA_API_KEY unset'} ·{' '}
                {selectedTaskIsCached && runScope === 'single'
                  ? 'Local Store OK'
                  : hfConfigured
                  ? 'HF_TOKEN OK'
                  : 'HF_TOKEN unset'}
              </span>
            ) : (
              <span>Direct /v1/chat/completions + Sandbox</span>
            )}
          </div>

          <div className="flex items-center gap-2">
            {runScope === 'batch' && batchRunning && (
              <button
                type="button"
                onClick={() => void handleCancelBatchInference()}
                className="px-3 py-2 text-xs font-medium bg-black border border-neutral-600 hover:border-white text-white rounded-md whitespace-nowrap"
              >
                Stop Batch
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                if (testBackend === 'self-test') void handleRunSelfTest();
                else if (runScope === 'batch') void handleRunBatchInference();
                else if (testBackend === 'nim') void handleRunNimTest();
                else void handleRunLlamaTest();
              }}
              disabled={
                running ||
                batchRunning ||
                syncingStore ||
                (testBackend !== 'self-test' &&
                  runScope === 'single' &&
                  ((!hfConfigured && !selectedTaskIsCached) ||
                    (testBackend === 'nim' && !status?.configured))) ||
                (testBackend !== 'self-test' &&
                  runScope === 'batch' &&
                  (batchQueuedTaskIds.length === 0 ||
                    (testBackend === 'nim' && !status?.configured)))
              }
              className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-black bg-white hover:bg-neutral-200 disabled:opacity-40 disabled:cursor-not-allowed rounded-md transition-colors whitespace-nowrap shrink-0"
            >
              <Play className="w-3.5 h-3.5 shrink-0" />
              <span className="truncate max-w-xs">
                {running
                  ? nimProgress || 'Running...'
                  : batchRunning
                  ? batchProgressText || 'Running Batch...'
                  : testBackend === 'self-test'
                  ? 'Run Self-Test'
                  : runScope === 'batch'
                  ? `Run Batch (${batchQueuedTaskIds.length})`
                  : 'Run 1-Task Test'}
              </span>
            </button>
          </div>
        </div>
      </div>

      {(batchProgressText || batchResults.length > 0) && (
        <div className="bg-neutral-950 border border-neutral-800 rounded-lg overflow-hidden">
          <div className="px-5 py-3.5 border-b border-neutral-800 flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="text-xs font-semibold text-white">
                Sequential Batch Inference Results
              </div>
              {batchProgressText && (
                <div className="text-[11px] font-mono text-neutral-300 mt-0.5">{batchProgressText}</div>
              )}
            </div>
            <div className="text-[11px] font-mono tabular-nums text-neutral-400">
              {batchResults.filter((r) => r.usable).length} usable / {batchResults.length} finished
            </div>
          </div>
          {batchResults.length > 0 && (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-neutral-800 text-neutral-400 bg-black">
                    <th className="py-2 px-4 font-medium">Task ID</th>
                    <th className="py-2 px-3 font-medium">Outcome</th>
                    <th className="py-2 px-3 font-medium text-right">Score</th>
                    <th className="py-2 px-3 font-medium text-right">Tokens</th>
                    <th className="py-2 px-3 font-medium text-right">Runtime</th>
                    <th className="py-2 px-4 font-medium">Note</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-neutral-800/80">
                  {batchResults.map((row) => (
                    <tr key={row.taskId} className="h-9 hover:bg-neutral-900/60">
                      <td className="py-2 px-4 font-mono text-white">{row.taskId}</td>
                      <td
                        className={`py-2 px-3 font-medium ${
                          row.usable ? 'text-white font-semibold' : 'text-neutral-400'
                        }`}
                      >
                        {row.status === 'error' ? 'Error' : row.usable ? `Usable (${row.deliverableCount})` : 'No Deliverable'}
                      </td>
                      <td className="py-2 px-3 text-right font-mono tabular-nums text-neutral-200">
                        {row.score !== null ? row.score.toFixed(2) : row.gradingStatus === 'docker-required' ? 'Docker Req' : '—'}
                      </td>
                      <td className="py-2 px-3 text-right font-mono tabular-nums text-neutral-300">
                        {row.tokensUsed.toLocaleString()}
                      </td>
                      <td className="py-2 px-3 text-right font-mono tabular-nums text-neutral-300">
                        {row.runtimeSec.toFixed(1)}s
                      </td>
                      <td className="py-2 px-4 text-[11px] text-neutral-400 truncate max-w-[320px]">
                        {row.error || row.gradingDetail || row.failureCategory}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {runError && (
        <div className="bg-neutral-950 border border-neutral-600 rounded-lg p-4 space-y-3">
          <div className="text-xs text-white font-mono whitespace-pre-wrap">Error: {runError}</div>
          {(runError.includes('503') || runError.includes('Overloaded') || runError.includes('429')) && (
            <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-neutral-800">
              {testBackend === 'nim' && (
                <button
                  type="button"
                  onClick={() => void handleRunNimTest()}
                  disabled={running}
                  className="px-3 py-1.5 text-xs font-medium bg-black border border-neutral-700 hover:border-neutral-500 text-white rounded-md whitespace-nowrap shrink-0"
                >
                  Retry NIM Test
                </button>
              )}
              {testBackend === 'nim' && selectedModel !== 'nvidia/nemotron-3.5-lightning-30b-a3b' && (
                <button
                  type="button"
                  onClick={() => void handleRunNimTest('nvidia/nemotron-3.5-lightning-30b-a3b')}
                  disabled={running}
                  className="px-3 py-1.5 text-xs font-semibold bg-white hover:bg-neutral-200 text-black rounded-md whitespace-nowrap shrink-0"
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
                className="px-3 py-1.5 text-xs font-medium bg-black border border-neutral-700 hover:border-neutral-500 text-neutral-200 rounded-md whitespace-nowrap shrink-0"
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
          <div className="bg-neutral-950 border border-neutral-800 rounded-lg p-5 space-y-4">
            <div className="flex flex-col xl:flex-row xl:items-center xl:justify-between gap-4">
              <div className="grid grid-cols-2 sm:grid-cols-3 xl:grid-cols-6 gap-4 text-xs flex-1">
                <div>
                  <div className="text-neutral-400">Artifact Status</div>
                  <div
                    className={`font-semibold mt-1 ${
                      result.manifestPreview.usable ? 'text-white' : 'text-neutral-400'
                    }`}
                  >
                    {result.manifestPreview.usable ? 'Deliverable Written' : 'No Deliverable Written'}
                  </div>
                </div>
                <div>
                  <div className="text-neutral-400">Grader Score</div>
                  <div
                    className={`font-mono tabular-nums font-semibold mt-1 ${
                      result.grading?.score !== null && result.grading?.score !== undefined && result.grading.score >= 0.7
                        ? 'text-white'
                        : 'text-neutral-300'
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
                  <div className="text-neutral-400">Duration</div>
                  <div className="font-mono tabular-nums text-white font-semibold mt-1">
                    {(result.durationMs / 1000).toFixed(2)}s
                  </div>
                </div>
                <div>
                  <div className="text-neutral-400">Cumulative Tokens</div>
                  <div className="font-mono tabular-nums text-white font-semibold mt-1">
                    {result.usage.input_tokens.toLocaleString()} in / {result.usage.output_tokens.toLocaleString()} out
                  </div>
                </div>
                <div>
                  <div className="text-neutral-400">Model Failure Tag</div>
                  <select
                    aria-label="Model-assigned failure category"
                    value={selectedFailureCategory}
                    onChange={(e) => {
                      setSelectedFailureCategory(e.target.value as FailureCategory);
                      setSavedToTracker(false);
                    }}
                    className="mt-1 bg-black border border-neutral-700 rounded px-2 py-1 text-xs text-white focus:outline-none focus:border-white"
                  >
                    {FAILURE_CATEGORIES.map((cat) => (
                      <option key={cat} value={cat}>
                        {cat}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <div className="text-neutral-400">Manifest Hash Prefix</div>
                  <div className="font-mono text-white font-semibold mt-1">
                    {result.manifestPreview.harness_sha256_prefix}
                  </div>
                </div>
              </div>

              {onRecordTaskResult && (
                <button
                  type="button"
                  onClick={handleSaveToTracker}
                  disabled={savedToTracker}
                  className="px-3.5 py-2 text-xs font-medium bg-black border border-neutral-700 hover:border-neutral-500 disabled:opacity-60 text-white rounded-md transition-colors whitespace-nowrap shrink-0"
                >
                  {savedToTracker ? 'Recorded in Task Tracker' : 'Update Task Tracker'}
                </button>
              )}
            </div>

            {result.grading && (
              <div className="text-xs text-neutral-200 bg-black border border-neutral-800 rounded px-3.5 py-2.5 space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <span className="font-semibold text-white">
                      Grader ({result.grading.mode}):{' '}
                    </span>
                    <span>{result.grading.detail}</span>
                  </div>
                </div>
                {result.grading.criteriaResults && result.grading.criteriaResults.length > 0 && (
                  <details className="pt-1">
                    <summary className="text-[11px] font-mono text-neutral-300 hover:text-white cursor-pointer select-none">
                      View Criterion Breakdown ({result.grading.criteriaResults.filter((c) => c.passed).length}/
                      {result.grading.criteriaResults.length} passed)
                    </summary>
                    <div className="mt-2 space-y-1.5 max-h-56 overflow-y-auto">
                      {result.grading.criteriaResults.map((c, idx) => (
                        <div
                          key={`${c.id || idx}`}
                          className="p-2 rounded bg-neutral-950 border border-neutral-800 flex items-start justify-between gap-3"
                        >
                          <div className="space-y-0.5">
                            <div className="text-[11px] text-white">
                              <span className="font-mono text-neutral-400 mr-1.5">{c.id || `C${idx + 1}`}</span>
                              {c.description}
                            </div>
                            {c.reason && <div className="text-[11px] text-neutral-400">{c.reason}</div>}
                          </div>
                          <span
                            className={`text-[11px] font-mono shrink-0 ${
                              c.passed ? 'text-white font-semibold' : 'text-neutral-400'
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
                    <summary className="text-[11px] font-mono text-neutral-400 hover:text-white cursor-pointer select-none">
                      View Task Verifier Output
                    </summary>
                    <pre className="mt-2 p-2.5 rounded bg-neutral-950 border border-neutral-800 text-[11px] font-mono text-neutral-300 whitespace-pre-wrap max-h-44 overflow-y-auto">
                      {result.grading.verifierOutput}
                    </pre>
                  </details>
                )}
              </div>
            )}

            {result.failureReason && (
              <div className="text-xs text-neutral-300 bg-black border border-neutral-800 rounded px-3 py-2">
                <span className="font-semibold text-white">Model Assessment ({selectedFailureCategory}): </span>
                {result.failureReason}
              </div>
            )}

            {result.skippedFiles && result.skippedFiles.length > 0 && (
              <div className="text-xs text-neutral-200 bg-black border border-neutral-700 rounded px-3 py-2 font-mono">
                Skipped {result.skippedFiles.length} large workspace file(s) due to stream cap:{' '}
                {result.skippedFiles.map((s) => `${s.path} (${s.reason})`).join(', ')}
              </div>
            )}
          </div>

          <div className="bg-neutral-950 border border-neutral-800 rounded-lg p-5 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <div className="text-xs font-mono font-semibold text-white">
                artifacts/{result.taskId}/final_message.md
              </div>
              <span className="text-[11px] font-mono text-neutral-400">
                {result.files.filter((f) => Boolean(f.isDeliverable || isDeliverableFilePath(f.path))).length} deliverable(s)
              </span>
            </div>
            <p className="text-xs text-neutral-100 leading-relaxed whitespace-pre-wrap bg-black border border-neutral-800 rounded p-3.5 max-h-60 overflow-y-auto">
              {result.finalMessage || '(No final_message.md text emitted by model)'}
            </p>
            {result.templateReference?.available && (
              <details className="pt-1">
                <summary className="text-[11px] font-mono text-neutral-400 hover:text-white cursor-pointer select-none">
                  Post-run Cross-Check: submission-template baseline final_message.md (reference only)
                </summary>
                <pre className="mt-2 p-3 rounded bg-black border border-neutral-800 text-[11px] font-mono text-neutral-300 whitespace-pre-wrap max-h-56 overflow-y-auto leading-relaxed">
                  {result.templateReference.finalMessage}
                </pre>
              </details>
            )}
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
            <div className="lg:col-span-6 bg-black border border-neutral-800 rounded-lg overflow-hidden">
              <div className="bg-neutral-950 px-5 py-3.5 border-b border-neutral-800 flex items-center justify-between gap-3">
                <div className="text-xs font-semibold text-white font-mono">
                  artifacts/{result.taskId}/ ({result.files.length} files)
                </div>
                {activeFile && (
                  <button
                    type="button"
                    onClick={handleCopyFile}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1 text-[11px] font-medium text-neutral-200 bg-black border border-neutral-700 hover:border-neutral-500 rounded transition-colors"
                  >
                    {copiedFile ? <Check className="w-3 h-3 text-white" /> : <Copy className="w-3 h-3" />}
                    <span>{copiedFile ? 'Copied' : 'Copy'}</span>
                  </button>
                )}
              </div>

              <div className="p-2 border-b border-neutral-800 flex flex-wrap gap-1 max-h-40 overflow-y-auto">
                {[...result.files]
                  .sort((a, b) => Number(Boolean(b.isDeliverable)) - Number(Boolean(a.isDeliverable)))
                  .map((f) => (
                    <button
                      key={f.path}
                      type="button"
                      onClick={() => setSelectedFilePath(f.path)}
                      className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded text-xs font-mono transition-colors ${
                        activeFile?.path === f.path
                          ? 'bg-white text-black font-semibold'
                          : f.isDeliverable
                          ? 'text-white hover:bg-neutral-900'
                          : 'text-neutral-400 hover:bg-neutral-900 hover:text-white'
                      }`}
                    >
                      <FileText className="w-3 h-3" />
                      <span>{f.path}</span>
                    </button>
                  ))}
              </div>

              {activeFile && (
                <pre className="p-4 text-xs font-mono text-neutral-100 overflow-x-auto max-h-[380px] leading-relaxed">
                  {activeFile.content}
                </pre>
              )}
            </div>

            <div className="lg:col-span-6 bg-neutral-950 border border-neutral-800 rounded-lg overflow-hidden">
              <div className="px-5 py-3.5 border-b border-neutral-800 text-xs font-semibold text-white">
                Live Protocol Trace ({result.trace.length} frames)
              </div>
              <div className="divide-y divide-neutral-800 max-h-[520px] overflow-y-auto">
                {result.trace.map((item) => (
                  <div key={item.step} className="px-4 py-3 text-xs">
                    <div className="flex items-center justify-between gap-2 text-[11px] font-mono">
                      <span className="text-white font-semibold">
                        #{item.step} · {item.type}
                      </span>
                      <span className="text-neutral-400">{item.direction}</span>
                    </div>
                    <div className="text-neutral-200 mt-1">{item.summary}</div>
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
