import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  RotateCcw,
  ShieldAlert,
} from 'lucide-react';
import { useState } from 'react';
import { buildLlamaServerCommand } from '../engine/generator';
import {
  getLlamaSpecForModel,
  LLAMA_MODEL_SPECS,
  PROVIDER_PRESETS,
  WORKBENCH_PRESETS,
} from '../engine/presets';
import {
  AuditFinding,
  ExecutionPattern,
  HarnessArchitecture,
  LlamaKvCacheType,
  ProviderRoute,
  SubmissionConfig,
  ThinkingLevel,
  WorkbenchView,
} from '../types/ple';

interface ConfiguratorViewProps {
  config: SubmissionConfig;
  findings: AuditFinding[];
  onChange: (patch: Partial<SubmissionConfig>) => void;
  onResetDefaults: () => void;
  onNavigateView: (view: WorkbenchView) => void;
}

const EXECUTION_PATTERNS: Array<{
  id: ExecutionPattern;
  label: string;
  shortNote: string;
}> = [
  { id: 'docker-host', label: 'Docker Host', shortNote: 'Full Harbor 0.20.0 container eval' },
  { id: 'pc-vm-mcp', label: 'PC Linux VM', shortNote: 'Ubuntu/WSL2 + Streamable HTTP MCP' },
  { id: 'kaggle-pattern-a', label: 'Kaggle + Tunnel', shortNote: 'GPU server via cloudflared' },
  { id: 'kaggle-pattern-b', label: 'Kaggle Mock', shortNote: 'No-Docker notebook validation' },
];

export function ConfiguratorView({
  config,
  findings,
  onChange,
  onResetDefaults,
  onNavigateView,
}: ConfiguratorViewProps) {
  const [showAudit, setShowAudit] = useState<boolean>(() =>
    findings.some((f) => f.severity === 'fail')
  );
  const [auditFilter, setAuditFilter] = useState<'all' | 'issues' | 'pass'>('all');
  const [showServerTuning, setShowServerTuning] = useState<boolean>(
    config.providerRoute === 'local-llamacpp' ||
      config.executionPattern === 'kaggle-pattern-a' ||
      config.executionPattern === 'pc-vm-mcp'
  );
  const [showRuntime, setShowRuntime] = useState<boolean>(false);
  const [showPrompts, setShowPrompts] = useState<boolean>(false);
  const [copiedCmd, setCopiedCmd] = useState(false);

  const failCount = findings.filter((f) => f.severity === 'fail').length;
  const warnCount = findings.filter((f) => f.severity === 'warn').length;
  const passCount = findings.filter((f) => f.severity === 'pass').length;

  const activePreset = WORKBENCH_PRESETS.find(
    (preset) =>
      config.architecture === (preset.patch.architecture ?? config.architecture) &&
      config.providerRoute === (preset.patch.providerRoute ?? config.providerRoute) &&
      config.executionPattern === (preset.patch.executionPattern ?? config.executionPattern) &&
      (!preset.patch.modelId || config.modelId === preset.patch.modelId)
  );

  const handleProviderSwitch = (route: ProviderRoute) => {
    const preset = PROVIDER_PRESETS[route];
    const isClaude = preset.defaultModelId.toLowerCase().includes('claude');
    const llamaSpec = route === 'local-llamacpp' ? getLlamaSpecForModel(preset.defaultModelId) : null;
    if (route === 'local-llamacpp') setShowServerTuning(true);
    onChange({
      providerRoute: route,
      modelId: preset.defaultModelId,
      baseUrl: preset.defaultBaseUrl,
      apiKeyEnvVar: preset.defaultApiKeyEnvVar,
      enablePromptCaching: isClaude,
      omitSamplingParams: isClaude,
      maxTokens: isClaude ? 32000 : 16384,
      ...(llamaSpec
        ? {
            llamaHfRepo: llamaSpec.hfRepoQ4,
            llamaGgufPath: llamaSpec.ggufFilenameQ4,
            llamaContextSize: llamaSpec.defaultContext,
            llamaCpuMoe: llamaSpec.defaultCpuMoe,
            llamaKvCacheType: 'q4_0',
          }
        : {}),
    });
  };

  const applyLlamaModelSpec = (specKey: 'gemma4-26b-a4b' | 'inkling-2-mini') => {
    const spec = LLAMA_MODEL_SPECS[specKey];
    if (!spec) return;
    setShowServerTuning(true);
    onChange({
      providerRoute: 'local-llamacpp',
      modelId: spec.modelApi,
      baseUrl: 'http://127.0.0.1:8080/v1',
      apiKeyEnvVar: 'MODEL_API_KEY',
      llamaHfRepo: spec.hfRepoQ4,
      llamaGgufPath: spec.ggufFilenameQ4,
      llamaContextSize: spec.defaultContext,
      llamaCpuMoe: spec.defaultCpuMoe,
      llamaNCpuMoe: null,
      llamaKvCacheType: 'q4_0',
      llamaFlashAttn: true,
      llamaJinja: true,
    });
  };

  const scrollToSection = (section?: string) => {
    if (!section) return;
    if (section === 'workflow') setShowServerTuning(true);
    if (section === 'runtime') setShowRuntime(true);
    if (section === 'security' || section === 'prompts') setShowPrompts(true);
    setTimeout(() => {
      const el = document.getElementById(`section-${section}`);
      if (el) {
        el.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    }, 60);
  };

  const filteredFindings = findings.filter((f) => {
    if (auditFilter === 'issues') return f.severity !== 'pass';
    if (auditFilter === 'pass') return f.severity === 'pass';
    return true;
  });

  const activeProvider = PROVIDER_PRESETS[config.providerRoute];
  const activeLlamaSpec = getLlamaSpecForModel(config.modelId);
  const showLlamaSection =
    config.providerRoute === 'local-llamacpp' || config.executionPattern === 'kaggle-pattern-a';
  const llamaCommandPreview = buildLlamaServerCommand(config);

  const handleCopyLlamaCmd = async () => {
    await navigator.clipboard.writeText(llamaCommandPreview);
    setCopiedCmd(true);
    setTimeout(() => setCopiedCmd(false), 1500);
  };

  return (
    <div className="max-w-4xl mx-auto px-5 py-7 lg:px-8 space-y-6">
      {/* Header & Preset Selector */}
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4 border-b border-neutral-800 pb-5">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-white">Submission Setup</h1>
          <p className="text-sm text-neutral-400 mt-1">
            Configure your repository identity, model provider, and execution target.
          </p>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <select
            aria-label="Apply workflow preset"
            value={activePreset?.id ?? ''}
            onChange={(e) => {
              const found = WORKBENCH_PRESETS.find((p) => p.id === e.target.value);
              if (found) {
                onChange(found.patch);
                if (
                  found.patch.providerRoute === 'local-llamacpp' ||
                  found.patch.executionPattern === 'kaggle-pattern-a' ||
                  found.patch.executionPattern === 'pc-vm-mcp'
                ) {
                  setShowServerTuning(true);
                }
              }
            }}
            className="px-3 py-2 text-xs bg-neutral-950 border border-neutral-800 rounded-md text-neutral-100 focus:outline-none focus:border-white"
          >
            <option value="" disabled>
              Apply preset...
            </option>
            {WORKBENCH_PRESETS.map((p) => (
              <option key={p.id} value={p.id}>
                {p.label}
              </option>
            ))}
          </select>

          <button
            type="button"
            onClick={onResetDefaults}
            title="Reset to defaults"
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-neutral-300 bg-neutral-950 border border-neutral-800 hover:border-white hover:text-white rounded-md transition-colors whitespace-nowrap shrink-0"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            <span>Reset</span>
          </button>
        </div>
      </div>

      {/* Compact Readiness Bar */}
      <div className="bg-neutral-950 border border-neutral-800 rounded-lg">
        <div className="px-5 py-3.5 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3 text-xs">
            {failCount > 0 ? (
              <ShieldAlert className="w-4 h-4 text-white shrink-0" />
            ) : warnCount > 0 ? (
              <AlertTriangle className="w-4 h-4 text-neutral-300 shrink-0" />
            ) : (
              <CheckCircle2 className="w-4 h-4 text-white shrink-0" />
            )}
            <span className="font-medium text-white">
              {failCount > 0
                ? `${failCount} blocker${failCount > 1 ? 's' : ''} to fix before export`
                : warnCount > 0
                ? `${warnCount} advisory check${warnCount > 1 ? 's' : ''} to review`
                : 'All compliance checks pass'}
            </span>
            <span className="text-neutral-600" aria-hidden="true">·</span>
            <span className="font-mono tabular-nums text-neutral-400">
              {passCount} pass, {warnCount} warn, {failCount} fail
            </span>
          </div>

          <div className="flex items-center gap-4 shrink-0">
            <button
              type="button"
              onClick={() => onNavigateView('explorer')}
              className="text-xs text-neutral-400 hover:text-white transition-colors whitespace-nowrap"
            >
              Inspect Files
            </button>
            <button
              type="button"
              onClick={() => onNavigateView('dev-lab')}
              className="text-xs text-neutral-400 hover:text-white transition-colors whitespace-nowrap"
            >
              Evaluate Tasks
            </button>
            <button
              type="button"
              onClick={() => setShowAudit((v) => !v)}
              className="inline-flex items-center gap-1 text-xs font-medium text-white hover:text-neutral-300 whitespace-nowrap"
            >
              <span>{showAudit ? 'Hide Checks' : 'View Checks'}</span>
              {showAudit ? (
                <ChevronDown className="w-3.5 h-3.5" />
              ) : (
                <ChevronRight className="w-3.5 h-3.5" />
              )}
            </button>
          </div>
        </div>

        {showAudit && (
          <div className="border-t border-neutral-800 px-5 py-4 space-y-3">
            <div className="flex items-center justify-between gap-3">
              <span className="text-xs text-neutral-400">
                Validated against <span className="font-mono text-neutral-200">kit validate</span>,{' '}
                <span className="font-mono text-neutral-200">kit check</span>, and Kaggle rules
              </span>
              <div className="inline-flex p-0.5 bg-black border border-neutral-800 rounded-md">
                {(
                  [
                    ['all', 'All'],
                    ['issues', 'Issues'],
                    ['pass', 'Passed'],
                  ] as const
                ).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    onClick={() => setAuditFilter(key)}
                    className={`px-2.5 py-1 text-[11px] font-medium rounded transition-colors ${
                      auditFilter === key
                        ? 'bg-white text-black font-semibold'
                        : 'text-neutral-400 hover:text-white'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            <div className="divide-y divide-neutral-800">
              {filteredFindings.length === 0 ? (
                <div className="py-4 text-center text-xs text-neutral-400">
                  No findings match the current filter.
                </div>
              ) : (
                filteredFindings.map((finding) => (
                  <div
                    key={finding.id}
                    className="py-3 flex items-start justify-between gap-4 text-xs"
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span
                          className={`font-mono text-[11px] font-semibold ${
                            finding.severity === 'fail'
                              ? 'text-white underline underline-offset-2'
                              : finding.severity === 'warn'
                              ? 'text-neutral-200'
                              : 'text-neutral-400'
                          }`}
                        >
                          {finding.severity === 'pass'
                            ? 'PASS'
                            : finding.severity === 'warn'
                            ? 'WARN'
                            : 'BLOCKER'}
                        </span>
                        <span className="text-neutral-600" aria-hidden="true">·</span>
                        <span className="font-medium text-white">{finding.title}</span>
                        <span className="text-neutral-600" aria-hidden="true">·</span>
                        <span className="font-mono text-[11px] text-neutral-400">
                          {finding.ruleSource}
                        </span>
                      </div>
                      <p className="text-neutral-400 mt-1 leading-relaxed">{finding.detail}</p>
                      {finding.severity !== 'pass' && (
                        <p className="text-[11px] text-neutral-300 mt-1">
                          Action: {finding.remediation}
                        </p>
                      )}
                    </div>
                    {finding.focusSection && finding.severity !== 'pass' && (
                      <button
                        type="button"
                        onClick={() => scrollToSection(finding.focusSection)}
                        className="text-xs font-medium text-white hover:text-neutral-300 underline underline-offset-2 shrink-0"
                      >
                        Fix
                      </button>
                    )}
                  </div>
                ))
              )}
            </div>
          </div>
        )}
      </div>

      {/* Primary Configuration Panel */}
      <div className="bg-neutral-950 border border-neutral-800 rounded-lg divide-y divide-neutral-800">
        {/* 1. Identity & Architecture */}
        <section id="section-identity" className="p-6 space-y-4">
          <h2 className="text-sm font-semibold text-white">Repository &amp; Harness</h2>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-5">
            <div>
              <label htmlFor="sub-name" className="block text-xs font-medium text-neutral-300 mb-1.5">
                Submission Name
              </label>
              <input
                id="sub-name"
                type="text"
                value={config.name}
                onChange={(e) => onChange({ name: e.target.value })}
                placeholder="ple-agent-v1"
                className="w-full px-3 py-2 text-sm font-mono bg-black border border-neutral-800 rounded-md text-white placeholder:text-neutral-600 focus:outline-none focus:border-white"
              />
              <p className="text-[11px] text-neutral-400 mt-1.5">
                2–39 lowercase chars (<span className="font-mono">a-z</span>,{' '}
                <span className="font-mono">0-9</span>, <span className="font-mono">-</span>). Keep outside <span className="font-mono">ple/</span>.
              </p>
            </div>

            <div>
              <span className="block text-xs font-medium text-neutral-300 mb-1.5">
                Harness Architecture
              </span>
              <div className="grid grid-cols-3 gap-1 p-1 bg-black border border-neutral-800 rounded-md">
                {(
                  [
                    ['custom-openai', 'Custom OpenAI'],
                    ['modular-python', 'Modular Python'],
                    ['pi-template', 'Pi Template'],
                  ] as Array<[HarnessArchitecture, string]>
                ).map(([arch, label]) => (
                  <button
                    key={arch}
                    type="button"
                    onClick={() => onChange({ architecture: arch })}
                    className={`px-2 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap ${
                      config.architecture === arch
                        ? 'bg-white text-black font-semibold'
                        : 'text-neutral-400 hover:text-white'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <p className="text-[11px] text-neutral-400 mt-1.5">
                {config.architecture === 'custom-openai'
                  ? 'serve.py + taskbridge.py using the openai SDK.'
                  : config.architecture === 'modular-python'
                  ? 'Provider-agnostic llm/ & tools/ over taskbridge.py.'
                  : 'Official TypeScript Pi 1.1.0 + task-tools.ts template.'}
              </p>
            </div>
          </div>
        </section>

        {/* 2. Model & Provider */}
        <section id="section-provider" className="p-6 space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-white">Model &amp; Provider</h2>
            <span className="text-xs text-neutral-400">{activeProvider.label}</span>
          </div>

          <div className="grid grid-cols-3 gap-1.5 p-1 bg-black border border-neutral-800 rounded-md">
            {(['google-cloud', 'nvidia-nim', 'local-llamacpp'] as ProviderRoute[]).map((route) => {
              const active = config.providerRoute === route;
              return (
                <button
                  key={route}
                  type="button"
                  onClick={() => handleProviderSwitch(route)}
                  className={`px-3 py-2 text-xs font-medium rounded transition-colors whitespace-nowrap ${
                    active
                      ? 'bg-white text-black font-semibold'
                      : 'text-neutral-400 hover:text-white'
                  }`}
                >
                  {PROVIDER_PRESETS[route].shortLabel}
                </button>
              );
            })}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-5">
            <div>
              <label htmlFor="model-id" className="block text-xs font-medium text-neutral-300 mb-1.5">
                Model ID (<span className="font-mono">model_api</span>)
              </label>
              <input
                id="model-id"
                type="text"
                value={config.modelId}
                onChange={(e) => onChange({ modelId: e.target.value })}
                className="w-full px-3 py-2 text-xs font-mono bg-black border border-neutral-800 rounded-md text-white focus:outline-none focus:border-white"
              />
              <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1">
                {activeProvider.suggestedModels.map((m) => (
                  <button
                    key={m}
                    type="button"
                    onClick={() => {
                      const spec =
                        config.providerRoute === 'local-llamacpp' ? getLlamaSpecForModel(m) : null;
                      if (spec) {
                        applyLlamaModelSpec(spec.id as 'gemma4-26b-a4b' | 'inkling-2-mini');
                      } else {
                        onChange({ modelId: m });
                      }
                    }}
                    className="text-[11px] font-mono text-neutral-300 hover:text-white underline underline-offset-2"
                  >
                    {m.split('/').slice(-1)[0]}
                  </button>
                ))}
              </div>
            </div>

            {config.providerRoute === 'google-cloud' ? (
              <div>
                <label
                  htmlFor="vertex-proj"
                  className="block text-xs font-medium text-neutral-300 mb-1.5"
                >
                  Vertex Project (<span className="font-mono">VERTEXAI_PROJECT</span>)
                </label>
                <input
                  id="vertex-proj"
                  type="text"
                  value={config.vertexProject}
                  onChange={(e) => onChange({ vertexProject: e.target.value })}
                  className="w-full px-3 py-2 text-xs font-mono bg-black border border-neutral-800 rounded-md text-white focus:outline-none focus:border-white"
                />
                <p className="text-[11px] text-neutral-400 mt-1.5">
                  Used locally by <span className="font-mono">kit/model_proxy/start.sh</span>.
                </p>
              </div>
            ) : (
              <div>
                <label htmlFor="base-url" className="block text-xs font-medium text-neutral-300 mb-1.5">
                  Endpoint URL (<span className="font-mono">MODEL_BASE_URL</span>)
                </label>
                <input
                  id="base-url"
                  type="text"
                  value={config.baseUrl}
                  onChange={(e) => onChange({ baseUrl: e.target.value })}
                  className="w-full px-3 py-2 text-xs font-mono bg-black border border-neutral-800 rounded-md text-white focus:outline-none focus:border-white"
                />
                <p className="text-[11px] text-neutral-400 mt-1.5">
                  Key env var: <span className="font-mono text-neutral-300">{config.apiKeyEnvVar}</span>
                </p>
              </div>
            )}
          </div>
        </section>

        {/* 3. Execution Mode */}
        <section id="section-workflow" className="p-6 space-y-3">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-white">Execution Mode</h2>
            <span className="text-xs text-neutral-400">
              {EXECUTION_PATTERNS.find((p) => p.id === config.executionPattern)?.shortNote}
            </span>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-1.5 p-1 bg-black border border-neutral-800 rounded-md">
            {EXECUTION_PATTERNS.map((pat) => {
              const selected = config.executionPattern === pat.id;
              return (
                <button
                  key={pat.id}
                  type="button"
                  onClick={() => {
                    onChange({ executionPattern: pat.id });
                    if (pat.id === 'kaggle-pattern-a' || pat.id === 'pc-vm-mcp') {
                      setShowServerTuning(true);
                    }
                  }}
                  className={`px-3 py-2 text-xs font-medium rounded transition-colors whitespace-nowrap ${
                    selected
                      ? 'bg-white text-black font-semibold'
                      : 'text-neutral-400 hover:text-white'
                  }`}
                >
                  {pat.label}
                </button>
              );
            })}
          </div>
        </section>

        {/* Progressive Disclosure: Local Server, Tunnel & VM MCP */}
        <div>
          <button
            type="button"
            onClick={() => setShowServerTuning((v) => !v)}
            className="w-full px-6 py-4 flex items-center justify-between text-left hover:bg-neutral-900/50 transition-colors"
          >
            <div>
              <div className="text-sm font-semibold text-neutral-100">
                Local Server, Tunnel &amp; VM MCP Options
              </div>
              <div className="text-xs text-neutral-400 mt-0.5">
                llama-server Q4/KV tuning, Kaggle tunnel URL, and Streamable HTTP MCP endpoints
              </div>
            </div>
            {showServerTuning ? (
              <ChevronDown className="w-4 h-4 text-neutral-400 shrink-0" />
            ) : (
              <ChevronRight className="w-4 h-4 text-neutral-400 shrink-0" />
            )}
          </button>

          {showServerTuning && (
            <div className="px-6 pb-6 pt-3 space-y-5 border-t border-neutral-800">
              {showLlamaSection && (
                <div className="space-y-4">
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                    <span className="text-xs font-medium text-neutral-200">
                      llama-server Q4 &amp; KV Cache Configuration
                    </span>
                    <div className="flex items-center gap-2">
                      {(['gemma4-26b-a4b', 'inkling-2-mini'] as const).map((key) => {
                        const spec = LLAMA_MODEL_SPECS[key];
                        const active = activeLlamaSpec?.id === key;
                        return (
                          <button
                            key={key}
                            type="button"
                            onClick={() => applyLlamaModelSpec(key)}
                            className={`px-2.5 py-1 text-[11px] font-medium rounded border transition-colors whitespace-nowrap ${
                              active
                                ? 'bg-white text-black border-white font-semibold'
                                : 'bg-black border-neutral-800 text-neutral-300 hover:border-neutral-500'
                            }`}
                          >
                            {spec.label}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <div>
                      <span className="block text-[11px] text-neutral-400 mb-1.5">
                        Deployment Topology
                      </span>
                      <div className="grid grid-cols-2 gap-1 p-1 bg-black border border-neutral-800 rounded-md">
                        <button
                          type="button"
                          onClick={() =>
                            onChange({
                              llamaTopology: 'local-docker',
                              executionPattern:
                                config.executionPattern === 'kaggle-pattern-a'
                                  ? 'docker-host'
                                  : config.executionPattern,
                            })
                          }
                          className={`px-2 py-1.5 text-[11px] font-medium rounded transition-colors ${
                            config.llamaTopology === 'local-docker'
                              ? 'bg-white text-black font-semibold'
                              : 'text-neutral-400 hover:text-white'
                          }`}
                        >
                          Local Docker
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            onChange({
                              llamaTopology: 'kaggle-tunnel',
                              executionPattern: 'kaggle-pattern-a',
                            })
                          }
                          className={`px-2 py-1.5 text-[11px] font-medium rounded transition-colors ${
                            config.llamaTopology === 'kaggle-tunnel'
                              ? 'bg-white text-black font-semibold'
                              : 'text-neutral-400 hover:text-white'
                          }`}
                        >
                          Kaggle + Tunnel
                        </button>
                      </div>
                    </div>

                    <div>
                      <span className="block text-[11px] text-neutral-400 mb-1.5">
                        Q4 Model Source
                      </span>
                      <div className="grid grid-cols-2 gap-1 p-1 bg-black border border-neutral-800 rounded-md">
                        <button
                          type="button"
                          onClick={() => onChange({ llamaModelSource: 'hf' })}
                          className={`px-2 py-1.5 text-[11px] font-medium rounded transition-colors ${
                            config.llamaModelSource === 'hf'
                              ? 'bg-white text-black font-semibold'
                              : 'text-neutral-400 hover:text-white'
                          }`}
                        >
                          Hugging Face (-hf)
                        </button>
                        <button
                          type="button"
                          onClick={() => onChange({ llamaModelSource: 'local-gguf' })}
                          className={`px-2 py-1.5 text-[11px] font-medium rounded transition-colors ${
                            config.llamaModelSource === 'local-gguf'
                              ? 'bg-white text-black font-semibold'
                              : 'text-neutral-400 hover:text-white'
                          }`}
                        >
                          Local GGUF (-m)
                        </button>
                      </div>
                    </div>
                  </div>

                  <div>
                    <label
                      htmlFor="llama-source-val"
                      className="block text-[11px] text-neutral-400 mb-1"
                    >
                      {config.llamaModelSource === 'hf'
                        ? 'Hugging Face Repo (-hf)'
                        : 'Local GGUF Path (-m)'}
                    </label>
                    <input
                      id="llama-source-val"
                      type="text"
                      value={
                        config.llamaModelSource === 'hf' ? config.llamaHfRepo : config.llamaGgufPath
                      }
                      onChange={(e) =>
                        config.llamaModelSource === 'hf'
                          ? onChange({ llamaHfRepo: e.target.value })
                          : onChange({ llamaGgufPath: e.target.value })
                      }
                      className="w-full px-3 py-2 text-xs font-mono bg-black border border-neutral-800 rounded-md text-white focus:outline-none focus:border-white"
                    />
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                    <div>
                      <label
                        htmlFor="llama-ctx-main"
                        className="block text-[11px] text-neutral-400 mb-1"
                      >
                        Context (-c)
                      </label>
                      <input
                        id="llama-ctx-main"
                        type="number"
                        min={8192}
                        max={activeLlamaSpec?.maxContext || 1048576}
                        step={4096}
                        value={config.llamaContextSize}
                        onChange={(e) =>
                          onChange({
                            llamaContextSize: Math.max(8192, Number(e.target.value) || 131072),
                          })
                        }
                        className="w-full px-2.5 py-2 text-xs font-mono tabular-nums bg-black border border-neutral-800 rounded-md text-white focus:outline-none focus:border-white"
                      />
                    </div>
                    <div>
                      <label htmlFor="llama-ngl" className="block text-[11px] text-neutral-400 mb-1">
                        GPU Layers (-ngl)
                      </label>
                      <input
                        id="llama-ngl"
                        type="number"
                        min={0}
                        max={999}
                        value={config.llamaGpuLayers}
                        onChange={(e) =>
                          onChange({ llamaGpuLayers: Math.max(0, Number(e.target.value) || 0) })
                        }
                        className="w-full px-2.5 py-2 text-xs font-mono tabular-nums bg-black border border-neutral-800 rounded-md text-white focus:outline-none focus:border-white"
                      />
                    </div>
                    <div>
                      <label htmlFor="llama-kv" className="block text-[11px] text-neutral-400 mb-1">
                        KV Cache (-ctk / -ctv)
                      </label>
                      <select
                        id="llama-kv"
                        value={config.llamaKvCacheType}
                        onChange={(e) =>
                          onChange({ llamaKvCacheType: e.target.value as LlamaKvCacheType })
                        }
                        className="w-full px-2.5 py-2 text-xs font-mono bg-black border border-neutral-800 rounded-md text-white focus:outline-none focus:border-white"
                      >
                        <option value="q4_0">q4_0</option>
                        <option value="q8_0">q8_0</option>
                        <option value="f16">f16</option>
                      </select>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-5 text-xs text-neutral-300">
                    <label className="inline-flex items-center gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={config.llamaCpuMoe}
                        onChange={(e) => onChange({ llamaCpuMoe: e.target.checked })}
                        className="accent-white rounded"
                      />
                      <span className="font-mono">--cpu-moe</span>
                    </label>
                    <label className="inline-flex items-center gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={config.llamaFlashAttn}
                        onChange={(e) => onChange({ llamaFlashAttn: e.target.checked })}
                        className="accent-white rounded"
                      />
                      <span className="font-mono">-fa on</span>
                    </label>
                    <label className="inline-flex items-center gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={config.llamaJinja}
                        onChange={(e) => onChange({ llamaJinja: e.target.checked })}
                        className="accent-white rounded"
                      />
                      <span className="font-mono">--jinja</span>
                    </label>
                    {config.llamaCpuMoe && (
                      <div className="inline-flex items-center gap-2">
                        <label htmlFor="llama-ncpu" className="font-mono text-neutral-400">
                          --n-cpu-moe
                        </label>
                        <input
                          id="llama-ncpu"
                          type="number"
                          min={1}
                          max={64}
                          value={config.llamaNCpuMoe ?? ''}
                          placeholder="all"
                          onChange={(e) => {
                            const raw = e.target.value.trim();
                            onChange({ llamaNCpuMoe: raw ? Math.max(1, Number(raw)) : null });
                          }}
                          className="w-20 px-2 py-1 text-xs font-mono tabular-nums bg-black border border-neutral-800 rounded text-white"
                        />
                      </div>
                    )}
                  </div>

                  <div className="bg-black border border-neutral-800 rounded-md overflow-hidden">
                    <div className="px-3 py-2 border-b border-neutral-800 flex items-center justify-between text-[11px]">
                      <span className="font-mono text-neutral-400">
                        local_orch/start_llama_server.sh
                      </span>
                      <button
                        type="button"
                        onClick={handleCopyLlamaCmd}
                        className="inline-flex items-center gap-1 text-neutral-300 hover:text-white"
                      >
                        {copiedCmd ? <Check className="w-3 h-3 text-white" /> : <Copy className="w-3 h-3" />}
                        <span>{copiedCmd ? 'Copied' : 'Copy'}</span>
                      </button>
                    </div>
                    <pre className="p-3 text-[11px] font-mono text-neutral-200 overflow-x-auto leading-relaxed">
                      {llamaCommandPreview}
                    </pre>
                  </div>
                </div>
              )}

              {config.executionPattern === 'kaggle-pattern-a' && (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div>
                    <label htmlFor="tunnel-url" className="block text-xs text-neutral-300 mb-1.5">
                      Tunnel Public URL (cloudflared / ngrok)
                    </label>
                    <input
                      id="tunnel-url"
                      type="text"
                      value={config.localTunnelUrl}
                      onChange={(e) => onChange({ localTunnelUrl: e.target.value })}
                      className="w-full px-3 py-2 text-xs font-mono bg-black border border-neutral-800 rounded-md text-white focus:outline-none focus:border-white"
                    />
                  </div>
                  <div>
                    <label htmlFor="llama-ctx" className="block text-xs text-neutral-300 mb-1.5">
                      Server Context Window (-c)
                    </label>
                    <input
                      id="llama-ctx"
                      type="number"
                      min={8192}
                      step={4096}
                      value={config.llamaContextSize}
                      onChange={(e) =>
                        onChange({
                          llamaContextSize: Math.max(8192, Number(e.target.value) || 65536),
                        })
                      }
                      className="w-full px-3 py-2 text-xs font-mono tabular-nums bg-black border border-neutral-800 rounded-md text-white focus:outline-none focus:border-white"
                    />
                  </div>
                </div>
              )}

              {/* VM & Streamable HTTP MCP Servers (single source of truth shared with Evaluate) */}
              <div className="space-y-3 pt-2 border-t border-neutral-800">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <label className="inline-flex items-center gap-2 text-xs text-neutral-200 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={config.vmUseDocker}
                      onChange={(e) => onChange({ vmUseDocker: e.target.checked })}
                      className="accent-white rounded"
                    />
                    <span>Docker Engine enabled in VM (Harbor 0.20.0 grading)</span>
                  </label>

                  <button
                    type="button"
                    onClick={() => {
                      const existing = config.vmMcpServers ?? [];
                      const nextIdx = existing.length + 1;
                      onChange({
                        vmMcpServers: [
                          ...existing,
                          {
                            id: `mcp-${Date.now()}`,
                            name: `vm-mcp-${nextIdx}`,
                            url: `http://127.0.0.1:${8000 + nextIdx - 1}/mcp/`,
                            enabled: true,
                          },
                        ],
                      });
                    }}
                    className="px-2.5 py-1 text-[11px] font-medium bg-black border border-neutral-800 hover:border-white text-white rounded whitespace-nowrap"
                  >
                    + Add MCP Server
                  </button>
                </div>

                {(config.vmMcpServers ?? []).length > 0 && (
                  <div className="space-y-2">
                    {(config.vmMcpServers ?? []).map((srv) => (
                      <div key={srv.id} className="flex flex-col sm:flex-row sm:items-center gap-2">
                        <label className="inline-flex items-center gap-1.5 text-xs text-neutral-400 shrink-0 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={srv.enabled}
                            onChange={(e) =>
                              onChange({
                                vmMcpServers: (config.vmMcpServers ?? []).map((item) =>
                                  item.id === srv.id
                                    ? { ...item, enabled: e.target.checked }
                                    : item
                                ),
                              })
                            }
                            className="accent-white rounded"
                          />
                          <span>On</span>
                        </label>
                        <input
                          type="text"
                          aria-label="MCP server name"
                          value={srv.name}
                          onChange={(e) =>
                            onChange({
                              vmMcpServers: (config.vmMcpServers ?? []).map((item) =>
                                item.id === srv.id ? { ...item, name: e.target.value } : item
                              ),
                            })
                          }
                          className="sm:w-36 px-2.5 py-1.5 text-xs font-mono bg-black border border-neutral-800 rounded text-white"
                        />
                        <input
                          type="text"
                          aria-label="MCP Streamable HTTP URL"
                          value={srv.url}
                          onChange={(e) =>
                            onChange({
                              vmMcpServers: (config.vmMcpServers ?? []).map((item) =>
                                item.id === srv.id ? { ...item, url: e.target.value } : item
                              ),
                            })
                          }
                          className="flex-1 px-2.5 py-1.5 text-xs font-mono bg-black border border-neutral-800 rounded text-white"
                        />
                        <button
                          type="button"
                          onClick={() =>
                            onChange({
                              vmMcpServers: (config.vmMcpServers ?? []).filter(
                                (item) => item.id !== srv.id
                              ),
                            })
                          }
                          className="px-2 py-1.5 text-[11px] text-neutral-400 hover:text-white"
                        >
                          Remove
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>

        {/* Progressive Disclosure: Runtime Guardrails */}
        <div id="section-runtime">
          <button
            type="button"
            onClick={() => setShowRuntime((v) => !v)}
            className="w-full px-6 py-4 flex items-center justify-between text-left hover:bg-neutral-900/50 transition-colors"
          >
            <div>
              <div className="text-sm font-semibold text-neutral-100">
                Runtime Limits &amp; Model Flags
              </div>
              <div className="text-xs text-neutral-400 mt-0.5 font-mono tabular-nums">
                {config.agentTimeoutSec}s agent · {config.execTimeoutSec}s exec ·{' '}
                {config.maxTokens.toLocaleString()} max tokens · {config.mcpSummaryLimitKb} KB MCP cap
              </div>
            </div>
            {showRuntime ? (
              <ChevronDown className="w-4 h-4 text-neutral-400 shrink-0" />
            ) : (
              <ChevronRight className="w-4 h-4 text-neutral-400 shrink-0" />
            )}
          </button>

          {showRuntime && (
            <div className="px-6 pb-6 pt-3 space-y-4 border-t border-neutral-800">
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                <div>
                  <label htmlFor="agent-timeout" className="block text-[11px] text-neutral-400 mb-1">
                    Agent Timeout (s)
                  </label>
                  <input
                    id="agent-timeout"
                    type="number"
                    min={60}
                    max={21600}
                    value={config.agentTimeoutSec}
                    onChange={(e) =>
                      onChange({ agentTimeoutSec: Number(e.target.value) || 21600 })
                    }
                    className="w-full px-2.5 py-2 text-xs font-mono tabular-nums bg-black border border-neutral-800 rounded-md text-white focus:outline-none focus:border-white"
                  />
                </div>
                <div>
                  <label htmlFor="exec-timeout" className="block text-[11px] text-neutral-400 mb-1">
                    Exec Timeout (s)
                  </label>
                  <input
                    id="exec-timeout"
                    type="number"
                    min={10}
                    max={1800}
                    value={config.execTimeoutSec}
                    onChange={(e) => onChange({ execTimeoutSec: Number(e.target.value) || 120 })}
                    className="w-full px-2.5 py-2 text-xs font-mono tabular-nums bg-black border border-neutral-800 rounded-md text-white focus:outline-none focus:border-white"
                  />
                </div>
                <div>
                  <label htmlFor="max-tokens" className="block text-[11px] text-neutral-400 mb-1">
                    Max Tokens
                  </label>
                  <input
                    id="max-tokens"
                    type="number"
                    min={1024}
                    max={64000}
                    step={1024}
                    value={config.maxTokens}
                    onChange={(e) => onChange({ maxTokens: Number(e.target.value) || 32000 })}
                    className="w-full px-2.5 py-2 text-xs font-mono tabular-nums bg-black border border-neutral-800 rounded-md text-white focus:outline-none focus:border-white"
                  />
                </div>
                <div>
                  <label htmlFor="mcp-cap" className="block text-[11px] text-neutral-400 mb-1">
                    MCP Cap (KB)
                  </label>
                  <input
                    id="mcp-cap"
                    type="number"
                    min={8}
                    max={256}
                    value={config.mcpSummaryLimitKb}
                    onChange={(e) =>
                      onChange({ mcpSummaryLimitKb: Number(e.target.value) || 64 })
                    }
                    className="w-full px-2.5 py-2 text-xs font-mono tabular-nums bg-black border border-neutral-800 rounded-md text-white focus:outline-none focus:border-white"
                  />
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-6 text-xs text-neutral-300">
                <label className="inline-flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={config.enablePromptCaching}
                    onChange={(e) => onChange({ enablePromptCaching: e.target.checked })}
                    className="accent-white rounded"
                  />
                  <span>Ephemeral prompt caching</span>
                </label>
                <label className="inline-flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={config.omitSamplingParams}
                    onChange={(e) => onChange({ omitSamplingParams: e.target.checked })}
                    className="accent-white rounded"
                  />
                  <span>Omit temperature / top_p / top_k</span>
                </label>
              </div>

              {config.architecture === 'pi-template' && (
                <div>
                  <span className="block text-xs text-neutral-300 mb-1.5">Pi Thinking Level</span>
                  <div className="inline-flex p-1 bg-black border border-neutral-800 rounded-md gap-1">
                    {(['high', 'medium', 'low'] as ThinkingLevel[]).map((lvl) => (
                      <button
                        key={lvl}
                        type="button"
                        onClick={() => onChange({ thinkingLevel: lvl })}
                        className={`px-3 py-1 text-xs font-medium rounded capitalize transition-colors ${
                          config.thinkingLevel === lvl
                            ? 'bg-white text-black font-semibold'
                            : 'text-neutral-400 hover:text-white'
                        }`}
                      >
                        {lvl}
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Progressive Disclosure: System Prompt & Repo Privacy */}
        <div id="section-prompts">
          <button
            type="button"
            onClick={() => setShowPrompts((v) => !v)}
            className="w-full px-6 py-4 flex items-center justify-between text-left hover:bg-neutral-900/50 transition-colors"
          >
            <div>
              <div className="text-sm font-semibold text-neutral-100">
                System Prompt, Strategy Note &amp; Repository Privacy
              </div>
              <div className="text-xs text-neutral-400 mt-0.5">
                Edit agent instructions and <span className="font-mono">.env</span> commit policy
              </div>
            </div>
            {showPrompts ? (
              <ChevronDown className="w-4 h-4 text-neutral-400 shrink-0" />
            ) : (
              <ChevronRight className="w-4 h-4 text-neutral-400 shrink-0" />
            )}
          </button>

          {showPrompts && (
            <div className="px-6 pb-6 pt-3 space-y-4 border-t border-neutral-800">
              <div>
                <label htmlFor="harness-note" className="block text-xs text-neutral-300 mb-1.5">
                  <span className="font-mono">harness.py</span> NOTE Override
                </label>
                <textarea
                  id="harness-note"
                  rows={2}
                  value={config.harnessNote}
                  onChange={(e) => onChange({ harnessNote: e.target.value })}
                  className="w-full px-3 py-2 text-xs font-mono bg-black border border-neutral-800 rounded-md text-white focus:outline-none focus:border-white leading-relaxed"
                />
              </div>

              {(config.architecture === 'modular-python' ||
                config.architecture === 'custom-openai') && (
                <div>
                  <label htmlFor="sys-prompt" className="block text-xs text-neutral-300 mb-1.5">
                    <span className="font-mono">
                      {config.architecture === 'custom-openai'
                        ? 'serve.py SYSTEM'
                        : 'prompts/system.md'}
                    </span>
                  </label>
                  <textarea
                    id="sys-prompt"
                    rows={7}
                    value={config.systemPrompt}
                    onChange={(e) => onChange({ systemPrompt: e.target.value })}
                    className="w-full px-3 py-2 text-xs font-mono bg-black border border-neutral-800 rounded-md text-white focus:outline-none focus:border-white leading-relaxed"
                  />
                </div>
              )}

              <div id="section-security" className="pt-2 border-t border-neutral-800 space-y-2.5">
                <label className="flex items-start gap-2.5 cursor-pointer select-none text-xs">
                  <input
                    type="checkbox"
                    checked={config.includeDotEnv}
                    onChange={(e) => onChange({ includeDotEnv: e.target.checked })}
                    className="mt-0.5 accent-white rounded"
                  />
                  <span>
                    <span className="font-medium text-neutral-200">
                      Include committed <span className="font-mono">.env</span> file
                    </span>
                    <span className="block text-[11px] text-neutral-400">
                      Only allowed for private repos with the ple-submission GitHub App installed.
                    </span>
                  </span>
                </label>

                {config.includeDotEnv && (
                  <label className="flex items-start gap-2.5 cursor-pointer select-none pl-6 text-xs">
                    <input
                      type="checkbox"
                      checked={config.privateRepoConfirmed}
                      onChange={(e) => onChange({ privateRepoConfirmed: e.target.checked })}
                      className="mt-0.5 accent-white rounded"
                    />
                    <span className="text-neutral-200">
                      I confirm my GitHub submission repository is private with ple-submission installed.
                    </span>
                  </label>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
