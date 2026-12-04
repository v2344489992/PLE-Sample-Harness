import { Check, CheckSquare, Copy, RefreshCw, Square } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { buildRunbookSteps } from '../engine/runbook';
import { SubmissionConfig } from '../types/ple';

interface VmStatusResponse {
  ok: boolean;
  platform: string;
  arch: string;
  nodeVersion: string;
  port: number;
  python: { ok: boolean; output: string };
  uv: { ok: boolean; output: string };
  dockerInstalled: boolean;
  dockerDaemonRunning: boolean;
  dockerDetail: string;
  git: { ok: boolean; output: string };
  pleSubmodulePresent: boolean;
  envMcpServers: Array<{ name: string; url: string }>;
  dataDir?: string;
  cachedTasksCount?: number;
}

interface RunbookViewProps {
  config: SubmissionConfig;
  completedIds: string[];
  onToggleStep: (id: string) => void;
  onClearProgress: () => void;
}

export function RunbookView({
  config,
  completedIds,
  onToggleStep,
  onClearProgress,
}: RunbookViewProps) {
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [vmStatus, setVmStatus] = useState<VmStatusResponse | null>(null);
  const [loadingVm, setLoadingVm] = useState<boolean>(false);
  const [vmError, setVmError] = useState<string | null>(null);

  const steps = buildRunbookSteps(config);
  const completedCount = steps.filter((s) => completedIds.includes(s.id)).length;
  const pct = steps.length > 0 ? Math.round((completedCount / steps.length) * 100) : 0;

  const fetchVmStatus = useCallback(async () => {
    setLoadingVm(true);
    setVmError(null);
    try {
      const resp = await fetch('/api/vm/status');
      if (!resp.ok) {
        throw new Error(`Status check failed (HTTP ${resp.status})`);
      }
      const data = (await resp.json()) as VmStatusResponse;
      setVmStatus(data);
    } catch (err) {
      setVmError(err instanceof Error ? err.message : 'Failed checking VM host environment.');
    } finally {
      setLoadingVm(false);
    }
  }, []);

  useEffect(() => {
    void fetchVmStatus();
  }, [fetchVmStatus]);

  const handleCopy = async (id: string, cmd: string) => {
    await navigator.clipboard.writeText(cmd);
    setCopiedId(id);
    setTimeout(() => setCopiedId((prev) => (prev === id ? null : prev)), 1500);
  };

  const configuredEnabledMcps = (config.vmMcpServers ?? []).filter((s) => s.enabled && s.url.trim());

  return (
    <div className="max-w-5xl mx-auto px-5 py-7 lg:px-8">
      <div className="mb-6 border-b border-slate-800/80 pb-5 flex flex-col sm:flex-row sm:items-end sm:justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-100">
            Execution & Submission Runbook
          </h1>
          <p className="text-sm text-slate-400 mt-1.5">
            Commands tailored for{' '}
            <span className="text-amber-400 font-medium">
              {config.executionPattern === 'docker-host'
                ? 'Standard Docker Host'
                : config.executionPattern === 'kaggle-pattern-a'
                ? 'Kaggle Pattern A (GPU + Tunnel)'
                : config.executionPattern === 'pc-vm-mcp'
                ? config.vmUseDocker
                  ? 'PC Linux VM (Docker + MCP)'
                  : 'PC Linux VM (No-Docker + MCP)'
                : 'Kaggle Pattern B (No-Docker Mock Eval)'}
            </span>
            <span className="mx-1.5 text-slate-600" aria-hidden="true">·</span>
            <span className="font-mono text-slate-300">{config.modelId}</span>
          </p>
        </div>

        <div className="flex items-center gap-4 shrink-0">
          <div className="text-right">
            <div className="text-xs font-mono tabular-nums text-slate-200">
              {completedCount} / {steps.length} steps ({pct}%)
            </div>
            <div className="w-36 h-1.5 bg-slate-800 rounded-full overflow-hidden mt-1">
              <div
                className="h-full bg-amber-500 transition-all duration-200"
                style={{ width: `${pct}%` }}
              />
            </div>
          </div>
          {completedCount > 0 && (
            <button
              type="button"
              onClick={onClearProgress}
              className="text-xs text-slate-400 hover:text-amber-400 transition-colors"
            >
              Reset
            </button>
          )}
        </div>
      </div>

      {/* Live VM & MCP Host Environment Readiness */}
      <div className="mb-6 bg-[#111A2B] border border-slate-800/90 rounded-lg p-5 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold text-slate-100">
              VM &amp; Streamable HTTP MCP Host Readiness
            </h2>
            <p className="text-xs text-slate-400 mt-0.5">
              Live check of the machine running this Workbench backend (local PC, Linux VM, WSL2, or container).
            </p>
          </div>
          <button
            type="button"
            onClick={() => void fetchVmStatus()}
            disabled={loadingVm}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-200 bg-[#162032] border border-slate-700/80 hover:border-amber-500/60 rounded-md transition-colors whitespace-nowrap shrink-0"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loadingVm ? 'animate-spin' : ''}`} />
            <span>{loadingVm ? 'Checking...' : 'Refresh Check'}</span>
          </button>
        </div>

        {vmError && (
          <div className="text-xs font-mono text-red-300 bg-[#0B111E] border border-red-500/40 rounded px-3 py-2">
            {vmError}
          </div>
        )}

        {vmStatus && (
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-4 text-xs bg-[#0B111E] border border-slate-800/80 rounded-md p-4">
            <div>
              <div className="text-slate-400">Host OS / Node</div>
              <div className="font-mono tabular-nums text-slate-100 font-semibold mt-1">
                {vmStatus.platform}/{vmStatus.arch}
              </div>
              <div className="font-mono tabular-nums text-[11px] text-slate-400 mt-0.5">
                {vmStatus.nodeVersion} · :{vmStatus.port}
              </div>
            </div>
            <div>
              <div className="text-slate-400">Python 3</div>
              <div className={`font-mono font-semibold mt-1 ${vmStatus.python.ok ? 'text-emerald-400' : 'text-red-400'}`}>
                {vmStatus.python.ok ? 'Ready' : 'Missing'}
              </div>
              <div className="font-mono text-[11px] text-slate-400 mt-0.5 truncate" title={vmStatus.python.output}>
                {vmStatus.python.output}
              </div>
            </div>
            <div>
              <div className="text-slate-400">uv CLI</div>
              <div className={`font-mono font-semibold mt-1 ${vmStatus.uv.ok ? 'text-emerald-400' : 'text-amber-300'}`}>
                {vmStatus.uv.ok ? 'Ready' : 'Not Installed'}
              </div>
              <div className="font-mono text-[11px] text-slate-400 mt-0.5 truncate" title={vmStatus.uv.output}>
                {vmStatus.uv.output}
              </div>
            </div>
            <div>
              <div className="text-slate-400">Docker Engine</div>
              <div
                className={`font-mono font-semibold mt-1 ${
                  vmStatus.dockerDaemonRunning
                    ? 'text-emerald-400'
                    : vmStatus.dockerInstalled
                    ? 'text-amber-300'
                    : 'text-slate-400'
                }`}
              >
                {vmStatus.dockerDaemonRunning
                  ? 'Daemon Running'
                  : vmStatus.dockerInstalled
                  ? 'CLI Only (Daemon Off)'
                  : 'Not Installed'}
              </div>
              <div className="font-mono text-[11px] text-slate-400 mt-0.5 truncate" title={vmStatus.dockerDetail}>
                {vmStatus.dockerDetail}
              </div>
            </div>
            <div>
              <div className="text-slate-400">ple/ Submodule</div>
              <div className={`font-mono font-semibold mt-1 ${vmStatus.pleSubmodulePresent ? 'text-emerald-400' : 'text-amber-300'}`}>
                {vmStatus.pleSubmodulePresent ? 'Cloned' : 'Not Cloned'}
              </div>
              <div className="font-mono text-[11px] text-slate-400 mt-0.5">
                {vmStatus.pleSubmodulePresent ? 'ple/eval found' : 'Run git clone ple'}
              </div>
            </div>
            <div>
              <div className="text-slate-400">MCP Endpoints</div>
              <div
                className={`font-mono font-semibold mt-1 ${
                  vmStatus.envMcpServers.length + configuredEnabledMcps.length > 0 ? 'text-emerald-400' : 'text-slate-300'
                }`}
              >
                {vmStatus.envMcpServers.length} env · {configuredEnabledMcps.length} config
              </div>
              <div className="font-mono text-[11px] text-slate-400 mt-0.5 truncate">
                {vmStatus.envMcpServers[0]?.url || configuredEnabledMcps[0]?.url || 'http://127.0.0.1:8000/mcp/'}
              </div>
            </div>
          </div>
        )}
        {vmStatus?.dataDir && (
          <div className="text-[11px] text-slate-400 flex flex-wrap items-center gap-2 pt-1">
            <span className="text-slate-300 font-medium">Single Dataset Store:</span>
            <span className="font-mono text-amber-300">{vmStatus.dataDir}</span>
            <span className="text-slate-600" aria-hidden="true">·</span>
            <span className="font-mono tabular-nums text-emerald-400">
              {vmStatus.cachedTasksCount ?? 0} task(s) stored locally
            </span>
          </div>
        )}
      </div>

      {/* Runbook Steps */}
      <div className="space-y-4">
        {steps.map((step) => {
          const done = completedIds.includes(step.id);
          return (
            <div
              key={step.id}
              className={`bg-[#111A2B] border rounded-lg p-5 transition-colors ${
                done ? 'border-emerald-500/40' : 'border-slate-800/90'
              }`}
            >
              <div className="flex items-start justify-between gap-4">
                <button
                  type="button"
                  onClick={() => onToggleStep(step.id)}
                  className="flex items-start gap-3 text-left group focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-500 rounded"
                >
                  {done ? (
                    <CheckSquare className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
                  ) : (
                    <Square className="w-4 h-4 text-slate-500 group-hover:text-amber-400 shrink-0 mt-0.5" />
                  )}
                  <div>
                    <div className="text-[11px] text-slate-400">
                      <span>{step.phase}</span>
                      {step.critical && (
                        <>
                          <span className="mx-1.5 text-slate-600" aria-hidden="true">·</span>
                          <span className="text-amber-400 font-medium">Mandatory Gate</span>
                        </>
                      )}
                    </div>
                    <h2
                      className={`text-sm font-semibold mt-0.5 ${
                        done ? 'text-slate-300 line-through decoration-slate-600' : 'text-slate-100'
                      }`}
                    >
                      {step.title}
                    </h2>
                  </div>
                </button>

                {step.command && (
                  <button
                    type="button"
                    onClick={() => handleCopy(step.id, step.command!)}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-slate-200 bg-[#162032] border border-slate-700/80 hover:border-amber-500/60 rounded-md transition-colors whitespace-nowrap shrink-0"
                  >
                    {copiedId === step.id ? (
                      <>
                        <Check className="w-3.5 h-3.5 text-emerald-400" />
                        <span>Copied</span>
                      </>
                    ) : (
                      <>
                        <Copy className="w-3.5 h-3.5" />
                        <span>Copy</span>
                      </>
                    )}
                  </button>
                )}
              </div>

              <p className="text-xs text-slate-300 mt-2.5 pl-7 leading-relaxed">{step.summary}</p>

              {step.command && (
                <pre className="mt-3 ml-7 p-3.5 bg-[#0B111E] border border-slate-800/90 rounded-md text-xs font-mono text-amber-100/95 overflow-x-auto leading-relaxed">
                  {step.command}
                </pre>
              )}

              {step.notes && (
                <p className="text-[11px] text-slate-400 mt-2.5 pl-7">Note: {step.notes}</p>
              )}
            </div>
          );
        })}
      </div>

      {/* Reference Constraints & Known Discrepancies */}
      <div className="mt-8 bg-[#111A2B] border border-slate-800/90 rounded-lg p-6">
        <h2 className="text-base font-semibold text-slate-100">
          Competition Constraints & Documentation Notes
        </h2>
        <div className="mt-4 grid grid-cols-1 md:grid-cols-2 gap-6 text-xs text-slate-300 leading-relaxed">
          <div className="space-y-2">
            <h3 className="font-semibold text-slate-200">Hard Submission Limits</h3>
            <ul className="space-y-1.5 text-slate-400">
              <li>
                Total git repository size must stay under <span className="font-mono text-slate-200">1 GiB</span> (old committed <span className="font-mono">artifacts/</span> remain in git history).
              </li>
              <li>
                No symlinks and no single artifact file over <span className="font-mono text-slate-200">95 MiB</span>; missing or unusable dev tasks score 0.
              </li>
              <li>
                Re-run a single failed task using <span className="font-mono text-slate-200">eval/run.py ../{config.name} --tasks &lt;id&gt;</span> without regenerating unaffected tasks.
              </li>
              <li>
                Leaderboard rank comes exclusively from the <span className="font-mono text-slate-200">37</span> hidden test tasks; dev score and reproduction checks are reference checks.
              </li>
            </ul>
          </div>

          <div className="space-y-2">
            <h3 className="font-semibold text-slate-200">Known Documentation Discrepancies</h3>
            <ul className="space-y-1.5 text-slate-400">
              <li>
                Dev set count differs between the README (<span className="font-mono text-slate-200">30</span> tasks) and template (<span className="font-mono text-slate-200">29</span> tasks). Trust <span className="font-mono text-slate-200">kit artifacts</span> output (<span className="font-mono">N of N dev tasks usable</span>).
              </li>
              <li>
                <span className="font-mono text-slate-200">AGENTS.md</span> lists 3 samples and 8 models while the README lists 8 samples and 13 models. Check <span className="font-mono text-slate-200">docs/models.md</span> in your cloned <span className="font-mono">ple/</span> repo as authority.
              </li>
              <li>
                Serve containers have outbound access only to their configured model endpoint—external web search or outside APIs are blocked.
              </li>
            </ul>
          </div>
        </div>
      </div>
    </div>
  );
}
