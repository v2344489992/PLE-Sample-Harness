import {
  Check,
  CheckSquare,
  ChevronDown,
  ChevronRight,
  Copy,
  RefreshCw,
  Square,
} from 'lucide-react';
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
  const [showNotes, setShowNotes] = useState<boolean>(false);

  const steps = buildRunbookSteps(config);
  const completedCount = steps.filter((s) => completedIds.includes(s.id)).length;
  const pct = steps.length > 0 ? Math.round((completedCount / steps.length) * 100) : 0;

  const fetchVmStatus = useCallback(async () => {
    setLoadingVm(true);
    setVmError(null);
    try {
      const resp = await fetch('/api/vm/status');
      if (!resp.ok) throw new Error(`Status check failed (HTTP ${resp.status})`);
      const data = (await resp.json()) as VmStatusResponse;
      setVmStatus(data);
    } catch (err) {
      setVmError(err instanceof Error ? err.message : 'Failed checking host environment.');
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

  return (
    <div className="max-w-4xl mx-auto px-5 py-7 lg:px-8 space-y-6">
      <div className="border-b border-neutral-800 pb-5 flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-white">Execution Runbook</h1>
          <p className="text-sm text-neutral-400 mt-1">
            Tailored CLI sequence for <span className="font-mono text-neutral-200">{config.modelId}</span>
          </p>
        </div>

        <div className="flex items-center gap-4 shrink-0">
          <div className="text-right">
            <div className="text-xs font-mono tabular-nums text-neutral-200">
              {completedCount} / {steps.length} ({pct}%)
            </div>
            <div className="w-32 h-1.5 bg-neutral-900 rounded-full overflow-hidden mt-1 border border-neutral-800">
              <div
                className="h-full bg-white transition-all duration-200"
                style={{ width: `${pct}%` }}
              />
            </div>
          </div>
          {completedCount > 0 && (
            <button
              type="button"
              onClick={onClearProgress}
              className="text-xs text-neutral-400 hover:text-white transition-colors"
            >
              Reset
            </button>
          )}
        </div>
      </div>

      {/* Compact Host Environment Bar */}
      <div className="bg-neutral-950 border border-neutral-800 rounded-lg px-5 py-3.5 flex flex-wrap items-center justify-between gap-3 text-xs">
        {vmError ? (
          <span className="font-mono text-white">{vmError}</span>
        ) : vmStatus ? (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-neutral-300">
            <span className="font-mono text-white">
              {vmStatus.platform}/{vmStatus.arch}
            </span>
            <span className="text-neutral-600" aria-hidden="true">·</span>
            <span>
              Python{' '}
              <span className={vmStatus.python.ok ? 'text-white font-semibold' : 'text-neutral-400 underline'}>
                {vmStatus.python.ok ? 'OK' : 'Missing'}
              </span>
            </span>
            <span className="text-neutral-600" aria-hidden="true">·</span>
            <span>
              uv{' '}
              <span className={vmStatus.uv.ok ? 'text-white font-semibold' : 'text-neutral-400'}>
                {vmStatus.uv.ok ? 'OK' : 'Missing'}
              </span>
            </span>
            <span className="text-neutral-600" aria-hidden="true">·</span>
            <span>
              Docker{' '}
              <span className={vmStatus.dockerDaemonRunning ? 'text-white font-semibold' : 'text-neutral-400'}>
                {vmStatus.dockerDaemonRunning
                  ? 'Running'
                  : vmStatus.dockerInstalled
                  ? 'CLI Only'
                  : 'Off'}
              </span>
            </span>
            <span className="text-neutral-600" aria-hidden="true">·</span>
            <span>
              ple/{' '}
              <span className={vmStatus.pleSubmodulePresent ? 'text-white font-semibold' : 'text-neutral-400'}>
                {vmStatus.pleSubmodulePresent ? 'Ready' : 'Not Cloned'}
              </span>
            </span>
          </div>
        ) : (
          <span className="text-neutral-400">Checking host environment...</span>
        )}

        <button
          type="button"
          onClick={() => void fetchVmStatus()}
          disabled={loadingVm}
          className="inline-flex items-center gap-1.5 text-xs font-medium text-neutral-300 hover:text-white transition-colors whitespace-nowrap shrink-0"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loadingVm ? 'animate-spin' : ''}`} />
          <span>{loadingVm ? 'Checking...' : 'Refresh'}</span>
        </button>
      </div>

      {/* Checklist Steps */}
      <div className="bg-neutral-950 border border-neutral-800 rounded-lg divide-y divide-neutral-800">
        {steps.map((step) => {
          const done = completedIds.includes(step.id);
          return (
            <div key={step.id} className="p-5 space-y-2.5">
              <div className="flex items-start justify-between gap-4">
                <button
                  type="button"
                  onClick={() => onToggleStep(step.id)}
                  className="flex items-start gap-3 text-left group focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white rounded"
                >
                  {done ? (
                    <CheckSquare className="w-4 h-4 text-white shrink-0 mt-0.5" />
                  ) : (
                    <Square className="w-4 h-4 text-neutral-500 group-hover:text-white shrink-0 mt-0.5" />
                  )}
                  <div>
                    <div className="text-[11px] text-neutral-400">
                      <span>{step.phase}</span>
                      {step.critical && (
                        <>
                          <span className="mx-1.5 text-neutral-600" aria-hidden="true">·</span>
                          <span className="text-white font-medium">Required</span>
                        </>
                      )}
                    </div>
                    <h2
                      className={`text-sm font-semibold mt-0.5 ${
                        done ? 'text-neutral-500 line-through decoration-neutral-600' : 'text-white'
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
                    className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-neutral-200 bg-black border border-neutral-800 hover:border-white hover:text-white rounded-md transition-colors whitespace-nowrap shrink-0"
                  >
                    {copiedId === step.id ? (
                      <>
                        <Check className="w-3.5 h-3.5 text-white" />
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

              <p className="text-xs text-neutral-300 pl-7 leading-relaxed">{step.summary}</p>

              {step.command && (
                <pre className="ml-7 p-3 bg-black border border-neutral-800 rounded-md text-xs font-mono text-neutral-200 overflow-x-auto leading-relaxed">
                  {step.command}
                </pre>
              )}

              {step.notes && (
                <p className="text-[11px] text-neutral-400 pl-7">Note: {step.notes}</p>
              )}
            </div>
          );
        })}
      </div>

      {/* Collapsible Competition Constraints */}
      <div className="bg-neutral-950 border border-neutral-800 rounded-lg">
        <button
          type="button"
          onClick={() => setShowNotes((v) => !v)}
          className="w-full px-5 py-3.5 flex items-center justify-between text-left hover:bg-neutral-900/50 transition-colors"
        >
          <span className="text-xs font-semibold text-neutral-200">
            Submission Limits &amp; Documentation Notes
          </span>
          {showNotes ? (
            <ChevronDown className="w-4 h-4 text-neutral-400 shrink-0" />
          ) : (
            <ChevronRight className="w-4 h-4 text-neutral-400 shrink-0" />
          )}
        </button>

        {showNotes && (
          <div className="px-5 pb-5 pt-3 border-t border-neutral-800 grid grid-cols-1 md:grid-cols-2 gap-6 text-xs text-neutral-400 leading-relaxed">
            <ul className="space-y-1.5">
              <li>
                Repo size must stay under <span className="font-mono text-neutral-200">1 GiB</span>; no symlinks or single files over <span className="font-mono text-neutral-200">95 MiB</span>.
              </li>
              <li>
                Re-run single failed tasks with <span className="font-mono text-neutral-200">eval/run.py ../{config.name} --tasks &lt;id&gt;</span>.
              </li>
              <li>
                Leaderboard rank comes exclusively from the <span className="font-mono text-neutral-200">37</span> hidden test tasks.
              </li>
            </ul>
            <ul className="space-y-1.5">
              <li>
                Trust <span className="font-mono text-neutral-200">kit artifacts</span> output for exact dev task count (<span className="font-mono">29</span> vs <span className="font-mono">30</span>).
              </li>
              <li>
                Check <span className="font-mono text-neutral-200">docs/models.md</span> in your cloned <span className="font-mono">ple/</span> repo as authority.
              </li>
              <li>
                Serve containers have outbound access only to their configured model endpoint.
              </li>
            </ul>
          </div>
        )}
      </div>
    </div>
  );
}
