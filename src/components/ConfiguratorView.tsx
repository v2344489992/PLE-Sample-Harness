import { AlertTriangle, Check, CheckCircle2, Copy, ShieldAlert } from 'lucide-react';
import { useState } from 'react';
import { buildLlamaServerCommand } from '../engine/generator';
import { getLlamaSpecForModel, LLAMA_MODEL_SPECS, PROVIDER_PRESETS } from '../engine/presets';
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
  onNavigateView: (view: WorkbenchView) => void;
}

const EXECUTION_PATTERNS: Array<{
  id: ExecutionPattern;
  label: string;
  summary: string;
}> = [
  {
    id: 'docker-host',
    label: 'Standard Docker Host',
    summary: 'Full Harbor 0.20.0 container eval, kit check, eval/run.py, and kit artifacts.',
  },
  {
    id: 'kaggle-pattern-a',
    label: 'Kaggle Pattern A (GPU + Tunnel)',
    summary: 'Serve vLLM/llama.cpp on Kaggle GPUs via cloudflared; orchestrate from Docker host.',
  },
  {
    id: 'kaggle-pattern-b',
    label: 'Kaggle Pattern B (No-Docker Mock)',
    summary: 'Run kit validate and local_orch/mock_eval.py inside a Kaggle Notebook before Docker handoff.',
  },
  {
    id: 'pc-vm-mcp',
    label: 'PC Linux VM (Docker + MCP)',
    summary: 'Run the workbench, Streamable HTTP MCP servers, and optional Docker Harbor eval inside a PC Linux VM or WSL2.',
  },
];

export function ConfiguratorView({
  config,
  findings,
  onChange,
  onNavigateView,
}: ConfiguratorViewProps) {
  const [auditFilter, setAuditFilter] = useState<'all' | 'issues' | 'pass'>('all');
  const [copiedCmd, setCopiedCmd] = useState(false);

  const handleProviderSwitch = (route: ProviderRoute) => {
    const preset = PROVIDER_PRESETS[route];
    const isClaude = preset.defaultModelId.toLowerCase().includes('claude');
    const llamaSpec = route === 'local-llamacpp' ? getLlamaSpecForModel(preset.defaultModelId) : null;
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
    const el = document.getElementById(`section-${section}`);
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  };

  const filteredFindings = findings.filter((f) => {
    if (auditFilter === 'issues') return f.severity !== 'pass';
    if (auditFilter === 'pass') return f.severity === 'pass';
    return true;
  });

  const activeProvider = PROVIDER_PRESETS[config.providerRoute];
  const activeLlamaSpec = getLlamaSpecForModel(config.modelId);
  const showLlamaPanel = config.providerRoute === 'local-llamacpp' || config.executionPattern === 'kaggle-pattern-a';
  const llamaCommandPreview = buildLlamaServerCommand(config);

  const handleCopyLlamaCmd = async () => {
    await navigator.clipboard.writeText(llamaCommandPreview);
    setCopiedCmd(true);
    setTimeout(() => setCopiedCmd(false), 1500);
  };

  return (
    <div className="max-w-6xl mx-auto px-5 py-7 lg:px-8">
      <div className="mb-7 flex flex-col sm:flex-row sm:items-end sm:justify-between gap-4 border-b border-slate-800/80 pb-5">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-100">
            Submission Directory Configurator
          </h1>
          <p className="text-sm text-slate-400 mt-1.5 max-w-2xl">
            Configure your PLE repository metadata, switch model routes, tune runtime guards, and audit compliance before exporting.
          </p>
        </div>
        <div className="flex items-center gap-3 shrink-0">
          <button
            type="button"
            onClick={() => onNavigateView('explorer')}
            className="px-3.5 py-2 text-xs font-medium text-slate-200 bg-[#162032] border border-slate-700/80 hover:border-amber-500/60 hover:text-white rounded-md transition-colors whitespace-nowrap shrink-0"
          >
            Inspect Generated Files
          </button>
          <button
            type="button"
            onClick={() => onNavigateView('runbook')}
            className="px-3.5 py-2 text-xs font-medium text-slate-200 bg-[#162032] border border-slate-700/80 hover:border-amber-500/60 hover:text-white rounded-md transition-colors whitespace-nowrap shrink-0"
          >
            Open CLI Runbook
          </button>
        </div>
      </div>

      <div className="grid grid-cols-1 xl:grid-cols-12 gap-7 items-start">
        {/* Left: Structured Configuration Forms */}
        <div className="xl:col-span-7 space-y-6">
          {/* 1. Identity & Architecture */}
          <section
            id="section-identity"
            className="bg-[#111A2B] border border-slate-800/90 rounded-lg p-6"
          >
            <h2 className="text-base font-semibold text-slate-100">
              01. Repository Identity & Harness Base
            </h2>
            <p className="text-xs text-slate-400 mt-1">
              Keep this repo as a sibling of <span className="font-mono text-slate-300">ple/</span>, never nested inside the competition clone.
            </p>

            <div className="mt-5 grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label htmlFor="sub-name" className="block text-xs font-medium text-slate-300 mb-1.5">
                  Submission Name (<span className="font-mono">submission.yaml</span>)
                </label>
                <input
                  id="sub-name"
                  type="text"
                  value={config.name}
                  onChange={(e) => onChange({ name: e.target.value })}
                  placeholder="ple-agent-v1"
                  className="w-full px-3 py-2 text-sm font-mono bg-[#0B111E] border border-slate-700/80 rounded-md text-slate-100 placeholder:text-slate-600 focus:outline-none focus:border-amber-500"
                />
                <p className="text-[11px] text-slate-400 mt-1.5">
                  2–39 chars of lowercase <span className="font-mono">a-z</span>, <span className="font-mono">0-9</span>, and <span className="font-mono">-</span>.
                </p>
              </div>

              <div>
                <span className="block text-xs font-medium text-slate-300 mb-1.5">
                  Harness Architecture
                </span>
                <div className="grid grid-cols-3 gap-1.5 p-1 bg-[#0B111E] border border-slate-800 rounded-md">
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
                          ? 'bg-amber-500 text-slate-950 font-semibold'
                          : 'text-slate-400 hover:text-slate-100'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                <p className="text-[11px] text-slate-400 mt-1.5">
                  {config.architecture === 'custom-openai'
                    ? 'Derived from ple/sample_submissions/custom-openai (serve.py + taskbridge.py, openai SDK).'
                    : config.architecture === 'modular-python'
                    ? 'Provider-agnostic llm/ & tools/ modules over taskbridge.py.'
                    : 'Mirrors official submission-template (Pi 1.1.0 + task-tools.ts).'}
                </p>
              </div>
            </div>
          </section>

          {/* 2. Provider & Model Switcher */}
          <section
            id="section-provider"
            className="bg-[#111A2B] border border-slate-800/90 rounded-lg p-6"
          >
            <h2 className="text-base font-semibold text-slate-100">
              02. Model Provider & Endpoint Switcher
            </h2>
            <p className="text-xs text-slate-400 mt-1">
              Switch between official Google-sponsored models, commercial NVIDIA NIM, or self-hosted servers without rewriting harness logic.
            </p>

            <div className="mt-4 grid grid-cols-3 gap-2 p-1 bg-[#0B111E] border border-slate-800 rounded-md">
              {(['google-cloud', 'nvidia-nim', 'local-llamacpp'] as ProviderRoute[]).map((route) => {
                const active = config.providerRoute === route;
                return (
                  <button
                    key={route}
                    type="button"
                    onClick={() => handleProviderSwitch(route)}
                    className={`px-3 py-2 text-xs font-medium rounded transition-colors whitespace-nowrap ${
                      active
                        ? 'bg-amber-500 text-slate-950 font-semibold'
                        : 'text-slate-400 hover:text-slate-100'
                    }`}
                  >
                    {PROVIDER_PRESETS[route].shortLabel}
                  </button>
                );
              })}
            </div>

            <p className="text-xs text-slate-300 mt-3 leading-relaxed">
              {activeProvider.description}
            </p>

            <div className="mt-4 grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label htmlFor="model-id" className="block text-xs font-medium text-slate-300 mb-1.5">
                  <span className="font-mono">model_api</span> Identifier
                </label>
                <input
                  id="model-id"
                  type="text"
                  value={config.modelId}
                  onChange={(e) => onChange({ modelId: e.target.value })}
                  className="w-full px-3 py-2 text-xs font-mono bg-[#0B111E] border border-slate-700/80 rounded-md text-slate-100 focus:outline-none focus:border-amber-500"
                />
                <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1">
                  {activeProvider.suggestedModels.map((m) => (
                    <button
                      key={m}
                      type="button"
                      onClick={() => {
                        const spec = config.providerRoute === 'local-llamacpp' ? getLlamaSpecForModel(m) : null;
                        if (spec) {
                          applyLlamaModelSpec(spec.id as 'gemma4-26b-a4b' | 'inkling-2-mini');
                        } else {
                          onChange({ modelId: m });
                        }
                      }}
                      className="text-[11px] font-mono text-amber-400/90 hover:text-amber-300 underline underline-offset-2"
                    >
                      {m.split('/').slice(-1)[0]}
                    </button>
                  ))}
                </div>
              </div>

              {config.providerRoute === 'google-cloud' ? (
                <div>
                  <label htmlFor="vertex-proj" className="block text-xs font-medium text-slate-300 mb-1.5">
                    Local Vertex Proxy Project (<span className="font-mono">VERTEXAI_PROJECT</span>)
                  </label>
                  <input
                    id="vertex-proj"
                    type="text"
                    value={config.vertexProject}
                    onChange={(e) => onChange({ vertexProject: e.target.value })}
                    className="w-full px-3 py-2 text-xs font-mono bg-[#0B111E] border border-slate-700/80 rounded-md text-slate-100 focus:outline-none focus:border-amber-500"
                  />
                  <p className="text-[11px] text-slate-400 mt-1.5">
                    Used only by <span className="font-mono">kit/model_proxy/start.sh</span> on your machine.
                  </p>
                </div>
              ) : (
                <div>
                  <label htmlFor="base-url" className="block text-xs font-medium text-slate-300 mb-1.5">
                    Endpoint Base URL (<span className="font-mono">MODEL_BASE_URL</span>)
                  </label>
                  <input
                    id="base-url"
                    type="text"
                    value={config.baseUrl}
                    onChange={(e) => onChange({ baseUrl: e.target.value })}
                    className="w-full px-3 py-2 text-xs font-mono bg-[#0B111E] border border-slate-700/80 rounded-md text-slate-100 focus:outline-none focus:border-amber-500"
                  />
                  <p className="text-[11px] text-slate-400 mt-1.5">
                    Key variable: <span className="font-mono text-slate-300">{config.apiKeyEnvVar}</span>
                    {config.providerRoute === 'local-llamacpp' && config.llamaTopology === 'local-docker' && (
                      <span> · Docker uses <span className="font-mono text-amber-300">host.docker.internal:8080/v1</span></span>
                    )}
                  </p>
                </div>
              )}
            </div>

            {showLlamaPanel && (
              <div className="mt-5 pt-5 border-t border-slate-800/80 space-y-4">
                <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
                  <div>
                    <h3 className="text-xs font-semibold text-slate-100">
                      llama-server Tuning Panel (Q4 Weights &amp; Quantized KV Cache)
                    </h3>
                    <p className="text-[11px] text-slate-400 mt-0.5">
                      {activeLlamaSpec
                        ? activeLlamaSpec.notes
                        : 'Configure Q4 GGUF weights, context window, KV cache quantization, and --cpu-moe offloading.'}
                    </p>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    {(['gemma4-26b-a4b', 'inkling-2-mini'] as const).map((key) => {
                      const spec = LLAMA_MODEL_SPECS[key];
                      const active = activeLlamaSpec?.id === key;
                      return (
                        <button
                          key={key}
                          type="button"
                          onClick={() => applyLlamaModelSpec(key)}
                          className={`px-2.5 py-1.5 text-[11px] font-medium rounded border transition-colors whitespace-nowrap ${
                            active
                              ? 'bg-amber-500/15 border-amber-500/60 text-amber-300'
                              : 'bg-[#0B111E] border-slate-800 text-slate-300 hover:border-slate-700'
                          }`}
                        >
                          {spec.label}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* Topology + Model Source */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div>
                    <span className="block text-[11px] font-medium text-slate-300 mb-1.5">
                      Deployment Topology
                    </span>
                    <div className="grid grid-cols-2 gap-1.5 p-1 bg-[#0B111E] border border-slate-800 rounded-md">
                      <button
                        type="button"
                        onClick={() =>
                          onChange({
                            llamaTopology: 'local-docker',
                            executionPattern:
                              config.executionPattern === 'kaggle-pattern-a' ? 'docker-host' : config.executionPattern,
                          })
                        }
                        className={`px-2 py-1.5 text-[11px] font-medium rounded transition-colors ${
                          config.llamaTopology === 'local-docker'
                            ? 'bg-amber-500 text-slate-950 font-semibold'
                            : 'text-slate-400 hover:text-slate-100'
                        }`}
                      >
                        Local Docker Host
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
                            ? 'bg-amber-500 text-slate-950 font-semibold'
                            : 'text-slate-400 hover:text-slate-100'
                        }`}
                      >
                        Kaggle + Tunnel
                      </button>
                    </div>
                  </div>

                  <div>
                    <span className="block text-[11px] font-medium text-slate-300 mb-1.5">
                      Q4 Model Source
                    </span>
                    <div className="grid grid-cols-2 gap-1.5 p-1 bg-[#0B111E] border border-slate-800 rounded-md">
                      <button
                        type="button"
                        onClick={() => onChange({ llamaModelSource: 'hf' })}
                        className={`px-2 py-1.5 text-[11px] font-medium rounded transition-colors ${
                          config.llamaModelSource === 'hf'
                            ? 'bg-amber-500 text-slate-950 font-semibold'
                            : 'text-slate-400 hover:text-slate-100'
                        }`}
                      >
                        Hugging Face (-hf)
                      </button>
                      <button
                        type="button"
                        onClick={() => onChange({ llamaModelSource: 'local-gguf' })}
                        className={`px-2 py-1.5 text-[11px] font-medium rounded transition-colors ${
                          config.llamaModelSource === 'local-gguf'
                            ? 'bg-amber-500 text-slate-950 font-semibold'
                            : 'text-slate-400 hover:text-slate-100'
                        }`}
                      >
                        Local GGUF (-m)
                      </button>
                    </div>
                  </div>
                </div>

                {/* Source Repo / Path */}
                <div>
                  <label htmlFor="llama-source-val" className="block text-[11px] font-medium text-slate-300 mb-1.5">
                    {config.llamaModelSource === 'hf'
                      ? 'Hugging Face Q4 GGUF Repo (-hf)'
                      : 'Local Q4 GGUF File Path (-m)'}
                  </label>
                  <input
                    id="llama-source-val"
                    type="text"
                    value={config.llamaModelSource === 'hf' ? config.llamaHfRepo : config.llamaGgufPath}
                    onChange={(e) =>
                      config.llamaModelSource === 'hf'
                        ? onChange({ llamaHfRepo: e.target.value })
                        : onChange({ llamaGgufPath: e.target.value })
                    }
                    className="w-full px-3 py-2 text-xs font-mono bg-[#0B111E] border border-slate-700/80 rounded-md text-slate-100 focus:outline-none focus:border-amber-500"
                  />
                </div>

                {/* Context, GPU Layers, KV Cache */}
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div>
                    <div className="flex items-center justify-between mb-1">
                      <label htmlFor="llama-ctx-main" className="text-[11px] font-medium text-slate-300">
                        Context (<span className="font-mono">-c</span>)
                      </label>
                      {activeLlamaSpec && (
                        <div className="flex items-center gap-2 text-[10px] font-mono">
                          <button
                            type="button"
                            onClick={() => onChange({ llamaContextSize: activeLlamaSpec.defaultContext })}
                            className="text-amber-400 hover:text-amber-300 underline"
                          >
                            {Math.round(activeLlamaSpec.defaultContext / 1024)}k
                          </button>
                          <button
                            type="button"
                            onClick={() => onChange({ llamaContextSize: activeLlamaSpec.maxContext })}
                            className="text-slate-400 hover:text-slate-200 underline"
                          >
                            Max {activeLlamaSpec.maxContext === 1048576 ? '1M' : `${Math.round(activeLlamaSpec.maxContext / 1024)}k`}
                          </button>
                        </div>
                      )}
                    </div>
                    <input
                      id="llama-ctx-main"
                      type="number"
                      min={8192}
                      max={activeLlamaSpec?.maxContext || 1048576}
                      step={4096}
                      value={config.llamaContextSize}
                      onChange={(e) =>
                        onChange({ llamaContextSize: Math.max(8192, Number(e.target.value) || 131072) })
                      }
                      className="w-full px-2.5 py-2 text-xs font-mono tabular-nums bg-[#0B111E] border border-slate-700/80 rounded-md text-slate-100 focus:outline-none focus:border-amber-500"
                    />
                  </div>

                  <div>
                    <label htmlFor="llama-ngl" className="block text-[11px] font-medium text-slate-300 mb-1">
                      GPU Layers (<span className="font-mono">-ngl</span>)
                    </label>
                    <input
                      id="llama-ngl"
                      type="number"
                      min={0}
                      max={999}
                      value={config.llamaGpuLayers}
                      onChange={(e) => onChange({ llamaGpuLayers: Math.max(0, Number(e.target.value) || 0) })}
                      className="w-full px-2.5 py-2 text-xs font-mono tabular-nums bg-[#0B111E] border border-slate-700/80 rounded-md text-slate-100 focus:outline-none focus:border-amber-500"
                    />
                  </div>

                  <div>
                    <label htmlFor="llama-kv" className="block text-[11px] font-medium text-slate-300 mb-1">
                      KV Cache (<span className="font-mono">-ctk / -ctv</span>)
                    </label>
                    <select
                      id="llama-kv"
                      value={config.llamaKvCacheType}
                      onChange={(e) => onChange({ llamaKvCacheType: e.target.value as LlamaKvCacheType })}
                      className="w-full px-2.5 py-2 text-xs font-mono bg-[#0B111E] border border-slate-700/80 rounded-md text-slate-100 focus:outline-none focus:border-amber-500"
                    >
                      <option value="q4_0">q4_0 (Q4 KV)</option>
                      <option value="q8_0">q8_0 (Q8 KV)</option>
                      <option value="f16">f16 (Unquantized)</option>
                    </select>
                  </div>
                </div>

                {/* Boolean Flags + --cpu-moe */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
                  <label className="flex items-start gap-2.5 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={config.llamaCpuMoe}
                      onChange={(e) => onChange({ llamaCpuMoe: e.target.checked })}
                      className="mt-0.5 accent-amber-500 rounded"
                    />
                    <span>
                      <span className="block text-xs font-medium text-slate-200 font-mono">
                        --cpu-moe
                      </span>
                      <span className="block text-[11px] text-slate-400">
                        Offload MoE FFN experts to CPU RAM (recommended for Gemma 4 26B-A4B).
                      </span>
                    </span>
                  </label>

                  {config.llamaCpuMoe && (
                    <div>
                      <label htmlFor="llama-ncpu" className="block text-[11px] text-slate-300 mb-1">
                        Optional <span className="font-mono">--n-cpu-moe</span> layer count
                      </label>
                      <input
                        id="llama-ncpu"
                        type="number"
                        min={1}
                        max={64}
                        value={config.llamaNCpuMoe ?? ''}
                        placeholder="All MoE layers (blank)"
                        onChange={(e) => {
                          const raw = e.target.value.trim();
                          onChange({ llamaNCpuMoe: raw ? Math.max(1, Number(raw)) : null });
                        }}
                        className="w-full px-2.5 py-1.5 text-xs font-mono tabular-nums bg-[#0B111E] border border-slate-700/80 rounded-md text-slate-100 placeholder:text-slate-600 focus:outline-none focus:border-amber-500"
                      />
                    </div>
                  )}

                  <label className="flex items-start gap-2.5 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={config.llamaFlashAttn}
                      onChange={(e) => onChange({ llamaFlashAttn: e.target.checked })}
                      className="mt-0.5 accent-amber-500 rounded"
                    />
                    <span>
                      <span className="block text-xs font-medium text-slate-200 font-mono">
                        -fa on (Flash Attention)
                      </span>
                      <span className="block text-[11px] text-slate-400">
                        Required for fast long-context KV cache quantization.
                      </span>
                    </span>
                  </label>

                  <label className="flex items-start gap-2.5 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={config.llamaJinja}
                      onChange={(e) => onChange({ llamaJinja: e.target.checked })}
                      className="mt-0.5 accent-amber-500 rounded"
                    />
                    <span>
                      <span className="block text-xs font-medium text-slate-200 font-mono">
                        --jinja (Tool Calling)
                      </span>
                      <span className="block text-[11px] text-slate-400">
                        Enables OpenAI <span className="font-mono">tool_calls</span> chat template support.
                      </span>
                    </span>
                  </label>
                </div>

                {/* Live Command Preview */}
                <div className="bg-[#0B111E] border border-slate-800 rounded-md overflow-hidden">
                  <div className="px-3 py-2 border-b border-slate-800/80 flex items-center justify-between">
                    <span className="text-[11px] font-mono text-slate-400">
                      local_orch/start_llama_server.sh command preview
                    </span>
                    <button
                      type="button"
                      onClick={handleCopyLlamaCmd}
                      className="inline-flex items-center gap-1 text-[11px] text-slate-300 hover:text-amber-300"
                    >
                      {copiedCmd ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
                      <span>{copiedCmd ? 'Copied' : 'Copy'}</span>
                    </button>
                  </div>
                  <pre className="p-3 text-[11px] font-mono text-amber-300/95 overflow-x-auto leading-relaxed">
                    {llamaCommandPreview}
                  </pre>
                </div>
              </div>
            )}
          </section>

          {/* 3. Execution Pattern */}
          <section
            id="section-workflow"
            className="bg-[#111A2B] border border-slate-800/90 rounded-lg p-6"
          >
            <h2 className="text-base font-semibold text-slate-100">
              03. Execution & Kaggle Workflow Mode
            </h2>
            <p className="text-xs text-slate-400 mt-1">
              Select how you plan to test dev tasks. External scripts are generated cleanly inside <span className="font-mono text-slate-300">local_orch/</span>.
            </p>

            <div className="mt-4 divide-y divide-slate-800/80 border border-slate-800/90 rounded-md overflow-hidden">
              {EXECUTION_PATTERNS.map((pat) => {
                const selected = config.executionPattern === pat.id;
                return (
                  <button
                    key={pat.id}
                    type="button"
                    onClick={() => onChange({ executionPattern: pat.id })}
                    className={`w-full text-left px-4 py-3 transition-colors flex items-start justify-between gap-4 ${
                      selected ? 'bg-amber-500/10' : 'bg-[#0B111E] hover:bg-[#0F172A]'
                    }`}
                  >
                    <div>
                      <div
                        className={`text-xs font-semibold ${
                          selected ? 'text-amber-400' : 'text-slate-200'
                        }`}
                      >
                        {pat.label}
                      </div>
                      <div className="text-xs text-slate-400 mt-0.5">{pat.summary}</div>
                    </div>
                    <span className="text-[11px] font-mono text-slate-400 shrink-0 pt-0.5">
                      {selected ? 'Active' : 'Select'}
                    </span>
                  </button>
                );
              })}
            </div>

            {config.executionPattern === 'kaggle-pattern-a' && (
              <div className="mt-4 grid grid-cols-1 sm:grid-cols-2 gap-4 pt-4 border-t border-slate-800/80">
                <div>
                  <label htmlFor="tunnel-url" className="block text-xs font-medium text-slate-300 mb-1.5">
                    Tunnel Public URL (cloudflared / ngrok)
                  </label>
                  <input
                    id="tunnel-url"
                    type="text"
                    value={config.localTunnelUrl}
                    onChange={(e) => onChange({ localTunnelUrl: e.target.value })}
                    className="w-full px-3 py-2 text-xs font-mono bg-[#0B111E] border border-slate-700/80 rounded-md text-slate-100 focus:outline-none focus:border-amber-500"
                  />
                </div>
                <div>
                  <label htmlFor="llama-ctx" className="block text-xs font-medium text-slate-300 mb-1.5">
                    Server Context Window (<span className="font-mono">-c</span>)
                  </label>
                  <input
                    id="llama-ctx"
                    type="number"
                    min={8192}
                    step={4096}
                    value={config.llamaContextSize}
                    onChange={(e) =>
                      onChange({ llamaContextSize: Math.max(8192, Number(e.target.value) || 65536) })
                    }
                    className="w-full px-3 py-2 text-xs font-mono tabular-nums bg-[#0B111E] border border-slate-700/80 rounded-md text-slate-100 focus:outline-none focus:border-amber-500"
                  />
                </div>
              </div>
            )}

            {config.executionPattern === 'pc-vm-mcp' && (
              <div className="mt-4 pt-4 border-t border-slate-800/80 space-y-4">
                <label className="flex items-start gap-2.5 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={config.vmUseDocker}
                    onChange={(e) => onChange({ vmUseDocker: e.target.checked })}
                    className="mt-0.5 accent-amber-500 rounded"
                  />
                  <span>
                    <span className="block text-xs font-medium text-slate-200">
                      Docker Engine enabled in VM (Harbor 0.20.0 + task MCP containers)
                    </span>
                    <span className="block text-[11px] text-slate-400">
                      Enable for full <span className="font-mono">kit check</span> and <span className="font-mono">eval/run.py</span> grading inside Ubuntu/WSL2. Uncheck to run lightweight <span className="font-mono">local_orch/mock_eval.py</span> + HTTP MCP without Docker.
                    </span>
                  </span>
                </label>

                <div className="bg-[#0B111E] border border-slate-800/90 rounded-md p-4 space-y-3">
                  <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
                    <div>
                      <div className="text-xs font-semibold text-slate-100">
                        VM Streamable HTTP MCP Servers (<span className="font-mono">MCP_SERVERS_JSON</span>)
                      </div>
                      <p className="text-[11px] text-slate-400 mt-0.5">
                        Generated <span className="font-mono">local_orch/vm_setup.sh</span> starts <span className="font-mono">local_orch/vm_mcp_server.py</span> on <span className="font-mono">http://127.0.0.1:8000/mcp/</span>.
                      </p>
                    </div>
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
                      className="px-2.5 py-1.5 text-[11px] font-medium bg-[#162032] border border-slate-700/80 hover:border-amber-500/60 text-amber-300 rounded whitespace-nowrap shrink-0"
                    >
                      + Add MCP Server
                    </button>
                  </div>

                  {(config.vmMcpServers ?? []).length === 0 ? (
                    <div className="text-[11px] text-slate-500 font-mono py-1">
                      No VM MCP servers configured. Click &ldquo;+ Add MCP Server&rdquo; to register a Streamable HTTP endpoint.
                    </div>
                  ) : (
                    <div className="space-y-2">
                      {(config.vmMcpServers ?? []).map((srv) => (
                        <div key={srv.id} className="flex flex-col sm:flex-row sm:items-center gap-2">
                          <label className="inline-flex items-center gap-2 text-xs text-slate-300 shrink-0 cursor-pointer">
                            <input
                              type="checkbox"
                              checked={srv.enabled}
                              onChange={(e) =>
                                onChange({
                                  vmMcpServers: (config.vmMcpServers ?? []).map((item) =>
                                    item.id === srv.id ? { ...item, enabled: e.target.checked } : item
                                  ),
                                })
                              }
                              className="accent-amber-500 rounded"
                            />
                            <span className="text-[11px] text-slate-400">On</span>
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
                            placeholder="vm-tools"
                            className="sm:w-36 px-2.5 py-1.5 text-xs font-mono bg-[#111A2B] border border-slate-700/80 rounded text-slate-100 focus:outline-none focus:border-amber-500"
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
                            placeholder="http://127.0.0.1:8000/mcp/"
                            className="flex-1 px-2.5 py-1.5 text-xs font-mono bg-[#111A2B] border border-slate-700/80 rounded text-slate-100 focus:outline-none focus:border-amber-500"
                          />
                          <button
                            type="button"
                            onClick={() =>
                              onChange({
                                vmMcpServers: (config.vmMcpServers ?? []).filter((item) => item.id !== srv.id),
                              })
                            }
                            className="px-2 py-1.5 text-[11px] text-slate-400 hover:text-red-300 border border-slate-800 hover:border-red-500/40 rounded whitespace-nowrap shrink-0"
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
          </section>

          {/* 4. Runtime Limits & Claude Prompt Caching */}
          <section
            id="section-runtime"
            className="bg-[#111A2B] border border-slate-800/90 rounded-lg p-6"
          >
            <h2 className="text-base font-semibold text-slate-100">
              04. Runtime Guardrails & Model Controls
            </h2>
            <p className="text-xs text-slate-400 mt-1">
              Protects against timeouts, oversized MCP <span className="font-mono">tools/list</span> responses, &gt;10 MB writes, and runaway Claude token billing.
            </p>

            <div className="mt-4 grid grid-cols-2 sm:grid-cols-4 gap-3">
              <div>
                <label htmlFor="agent-timeout" className="block text-[11px] text-slate-400 mb-1">
                  Agent Timeout (s)
                </label>
                <input
                  id="agent-timeout"
                  type="number"
                  min={60}
                  max={21600}
                  value={config.agentTimeoutSec}
                  onChange={(e) => onChange({ agentTimeoutSec: Number(e.target.value) || 21600 })}
                  className="w-full px-2.5 py-2 text-xs font-mono tabular-nums bg-[#0B111E] border border-slate-700/80 rounded-md text-slate-100 focus:outline-none focus:border-amber-500"
                />
              </div>
              <div>
                <label htmlFor="exec-timeout" className="block text-[11px] text-slate-400 mb-1">
                  Exec Timeout (s)
                </label>
                <input
                  id="exec-timeout"
                  type="number"
                  min={10}
                  max={1800}
                  value={config.execTimeoutSec}
                  onChange={(e) => onChange({ execTimeoutSec: Number(e.target.value) || 120 })}
                  className="w-full px-2.5 py-2 text-xs font-mono tabular-nums bg-[#0B111E] border border-slate-700/80 rounded-md text-slate-100 focus:outline-none focus:border-amber-500"
                />
              </div>
              <div>
                <label htmlFor="max-tokens" className="block text-[11px] text-slate-400 mb-1">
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
                  className="w-full px-2.5 py-2 text-xs font-mono tabular-nums bg-[#0B111E] border border-slate-700/80 rounded-md text-slate-100 focus:outline-none focus:border-amber-500"
                />
              </div>
              <div>
                <label htmlFor="mcp-cap" className="block text-[11px] text-slate-400 mb-1">
                  MCP Cap (KB)
                </label>
                <input
                  id="mcp-cap"
                  type="number"
                  min={8}
                  max={256}
                  value={config.mcpSummaryLimitKb}
                  onChange={(e) => onChange({ mcpSummaryLimitKb: Number(e.target.value) || 64 })}
                  className="w-full px-2.5 py-2 text-xs font-mono tabular-nums bg-[#0B111E] border border-slate-700/80 rounded-md text-slate-100 focus:outline-none focus:border-amber-500"
                />
              </div>
            </div>

            <div className="mt-4 grid grid-cols-1 sm:grid-cols-2 gap-3 pt-4 border-t border-slate-800/80">
              <label className="flex items-start gap-2.5 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={config.enablePromptCaching}
                  onChange={(e) => onChange({ enablePromptCaching: e.target.checked })}
                  className="mt-0.5 accent-amber-500 rounded"
                />
                <span>
                  <span className="block text-xs font-medium text-slate-200">
                    Ephemeral Prompt Caching
                  </span>
                  <span className="block text-[11px] text-slate-400">
                    Adds <span className="font-mono">cache_control</span> on system & newest message.
                  </span>
                </span>
              </label>

              <label className="flex items-start gap-2.5 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={config.omitSamplingParams}
                  onChange={(e) => onChange({ omitSamplingParams: e.target.checked })}
                  className="mt-0.5 accent-amber-500 rounded"
                />
                <span>
                  <span className="block text-xs font-medium text-slate-200">
                    Omit temperature / top_p / top_k
                  </span>
                  <span className="block text-[11px] text-slate-400">
                    Required posture for Claude Opus 5.5 reasoning.
                  </span>
                </span>
              </label>
            </div>

            {config.architecture === 'pi-template' && (
              <div className="mt-4 pt-4 border-t border-slate-800/80">
                <span className="block text-xs font-medium text-slate-300 mb-2">
                  Pi <span className="font-mono">THINKING</span> Level
                </span>
                <div className="inline-flex p-1 bg-[#0B111E] border border-slate-800 rounded-md gap-1">
                  {(['high', 'medium', 'low'] as ThinkingLevel[]).map((lvl) => (
                    <button
                      key={lvl}
                      type="button"
                      onClick={() => onChange({ thinkingLevel: lvl })}
                      className={`px-3 py-1 text-xs font-medium rounded capitalize transition-colors ${
                        config.thinkingLevel === lvl
                          ? 'bg-amber-500 text-slate-950 font-semibold'
                          : 'text-slate-400 hover:text-slate-100'
                      }`}
                    >
                      {lvl}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </section>

          {/* 5. Security & .env Policy */}
          <section
            id="section-security"
            className="bg-[#111A2B] border border-slate-800/90 rounded-lg p-6"
          >
            <h2 className="text-base font-semibold text-slate-100">
              05. Credentials & Repository Privacy
            </h2>
            <p className="text-xs text-slate-400 mt-1">
              By default, keys stay out of git and are injected via runtime environment variables or Kaggle Secrets.
            </p>

            <div className="mt-4 space-y-3">
              <label className="flex items-start gap-2.5 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={config.includeDotEnv}
                  onChange={(e) => onChange({ includeDotEnv: e.target.checked })}
                  className="mt-0.5 accent-amber-500 rounded"
                />
                <span>
                  <span className="block text-xs font-medium text-slate-200">
                    Include optional committed <span className="font-mono">.env</span> file
                  </span>
                  <span className="block text-[11px] text-slate-400">
                    Only valid when your submission repo is private and has the PLE-submission GitHub App installed.
                  </span>
                </span>
              </label>

              {config.includeDotEnv && (
                <label className="flex items-start gap-2.5 cursor-pointer select-none pl-6">
                  <input
                    type="checkbox"
                    checked={config.privateRepoConfirmed}
                    onChange={(e) => onChange({ privateRepoConfirmed: e.target.checked })}
                    className="mt-0.5 accent-amber-500 rounded"
                  />
                  <span className="text-xs text-amber-300">
                    I confirm my GitHub submission repository is private with the ple-submission GitHub App installed.
                  </span>
                </label>
              )}
            </div>
          </section>

          {/* 6. System Prompt & Strategy Note */}
          <section
            id="section-prompts"
            className="bg-[#111A2B] border border-slate-800/90 rounded-lg p-6"
          >
            <h2 className="text-base font-semibold text-slate-100">
              06. Agent Strategy Note & System Prompt
            </h2>
            <p className="text-xs text-slate-400 mt-1">
              Live-synced into <span className="font-mono">harness.py</span> (<span className="font-mono">NOTE</span>) and{' '}
              <span className="font-mono">prompts/system.md</span>.
            </p>

            <div className="mt-4 space-y-4">
              <div>
                <label htmlFor="harness-note" className="block text-xs font-medium text-slate-300 mb-1.5">
                  <span className="font-mono">harness.py</span> NOTE Override
                </label>
                <textarea
                  id="harness-note"
                  rows={2}
                  value={config.harnessNote}
                  onChange={(e) => onChange({ harnessNote: e.target.value })}
                  className="w-full px-3 py-2 text-xs font-mono bg-[#0B111E] border border-slate-700/80 rounded-md text-slate-100 focus:outline-none focus:border-amber-500 leading-relaxed"
                />
              </div>

              {(config.architecture === 'modular-python' || config.architecture === 'custom-openai') && (
                <div>
                  <label htmlFor="sys-prompt" className="block text-xs font-medium text-slate-300 mb-1.5">
                    <span className="font-mono">
                      {config.architecture === 'custom-openai' ? 'serve.py SYSTEM' : 'prompts/system.md'}
                    </span>
                  </label>
                  <textarea
                    id="sys-prompt"
                    rows={8}
                    value={config.systemPrompt}
                    onChange={(e) => onChange({ systemPrompt: e.target.value })}
                    className="w-full px-3 py-2 text-xs font-mono bg-[#0B111E] border border-slate-700/80 rounded-md text-slate-100 focus:outline-none focus:border-amber-500 leading-relaxed"
                  />
                </div>
              )}
            </div>
          </section>
        </div>

        {/* Right: Live Compliance Auditor */}
        <div className="xl:col-span-5 xl:sticky xl:top-20 space-y-5">
          <div className="bg-[#111A2B] border border-slate-800/90 rounded-lg p-6">
            <div className="flex items-center justify-between gap-3">
              <h2 className="text-base font-semibold text-slate-100">
                Live Compliance Auditor
              </h2>
              <div className="inline-flex p-0.5 bg-[#0B111E] border border-slate-800 rounded-md">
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
                        ? 'bg-amber-500 text-slate-950 font-semibold'
                        : 'text-slate-400 hover:text-slate-100'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            <p className="text-xs text-slate-400 mt-1.5">
              Validates configuration and generated source against <span className="font-mono">kit validate</span>,{' '}
              <span className="font-mono">kit check</span>, and Kaggle rules.
            </p>

            <div className="mt-4 divide-y divide-slate-800/80 border-t border-slate-800/80">
              {filteredFindings.length === 0 ? (
                <div className="py-6 text-center text-xs text-slate-400">
                  No findings match the current filter.
                </div>
              ) : (
                filteredFindings.map((finding) => {
                  const Icon =
                    finding.severity === 'pass'
                      ? CheckCircle2
                      : finding.severity === 'warn'
                      ? AlertTriangle
                      : ShieldAlert;

                  const statusColor =
                    finding.severity === 'pass'
                      ? 'text-emerald-400'
                      : finding.severity === 'warn'
                      ? 'text-amber-400'
                      : 'text-red-400';

                  const statusLabel =
                    finding.severity === 'pass'
                      ? 'Pass'
                      : finding.severity === 'warn'
                      ? 'Warning'
                      : 'Blocker';

                  return (
                    <div key={finding.id} className="py-3.5 first:pt-4 last:pb-1">
                      <div className="flex items-start justify-between gap-3">
                        <div className="flex items-start gap-2.5">
                          <Icon className={`w-4 h-4 shrink-0 mt-0.5 ${statusColor}`} />
                          <div>
                            <div className="text-xs font-semibold text-slate-100">
                              {finding.title}
                            </div>
                            <div className="text-[11px] text-slate-400 mt-0.5">
                              <span className={statusColor}>{statusLabel}</span>
                              <span className="mx-1.5 text-slate-600" aria-hidden="true">·</span>
                              <span className="font-mono">{finding.ruleSource}</span>
                            </div>
                          </div>
                        </div>

                        {finding.focusSection && finding.severity !== 'pass' && (
                          <button
                            type="button"
                            onClick={() => scrollToSection(finding.focusSection)}
                            className="text-[11px] font-medium text-amber-400 hover:text-amber-300 whitespace-nowrap shrink-0 underline underline-offset-2"
                          >
                            Fix
                          </button>
                        )}
                      </div>

                      <p className="text-xs text-slate-300/90 mt-2 pl-6 leading-relaxed">
                        {finding.detail}
                      </p>
                      {finding.severity !== 'pass' && (
                        <p className="text-[11px] text-slate-400 mt-1 pl-6">
                          Action: {finding.remediation}
                        </p>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          </div>

          <div className="bg-[#111A2B] border border-slate-800/90 rounded-lg p-5">
            <h3 className="text-xs font-semibold text-slate-200">
              Manifest Hash & Artifact Discipline
            </h3>
            <p className="text-xs text-slate-400 mt-1.5 leading-relaxed">
              <span className="font-mono text-slate-300">eval/run.py</span> records hashes of every harness file inside{' '}
              <span className="font-mono text-slate-300">artifacts/manifest.json</span>. Modifying any file in{' '}
              <span className="font-mono text-slate-300">{config.name}/</span> requires re-running the dev set and committing harness and artifacts in the exact same commit.
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}
