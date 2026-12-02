import { RotateCcw } from 'lucide-react';
import { WORKBENCH_PRESETS } from '../engine/presets';
import { AuditFinding, SubmissionConfig, WorkbenchView } from '../types/ple';

interface SidebarProps {
  config: SubmissionConfig;
  findings: AuditFinding[];
  activeView: WorkbenchView;
  onApplyPreset: (patch: Partial<SubmissionConfig>) => void;
  onResetDefaults: () => void;
  onSelectView: (view: WorkbenchView) => void;
  onJumpToFinding: (focusSection?: string) => void;
  mobileOpen: boolean;
  onCloseMobile: () => void;
}

export function Sidebar({
  config,
  findings,
  activeView,
  onApplyPreset,
  onResetDefaults,
  onSelectView,
  onJumpToFinding,
  mobileOpen,
  onCloseMobile,
}: SidebarProps) {
  const failCount = findings.filter((f) => f.severity === 'fail').length;
  const warnCount = findings.filter((f) => f.severity === 'warn').length;
  const passCount = findings.filter((f) => f.severity === 'pass').length;

  const content = (
    <aside className="w-[272px] shrink-0 bg-[#0F172A] border-r border-slate-800/80 flex flex-col h-full overflow-y-auto">
      {/* Quick Presets */}
      <div className="p-5 border-b border-slate-800/80">
        <div className="flex items-center justify-between mb-3">
          <h2 className="text-xs font-semibold text-slate-300 tracking-wide">
            Workflow Presets
          </h2>
          <button
            type="button"
            onClick={onResetDefaults}
            title="Reset configuration to defaults"
            className="inline-flex items-center gap-1 text-xs text-slate-400 hover:text-amber-400 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-500 rounded px-1 py-0.5"
          >
            <RotateCcw className="w-3 h-3" />
            <span>Reset</span>
          </button>
        </div>

        <div className="space-y-1.5">
          {WORKBENCH_PRESETS.map((preset) => {
            const isSelected =
              config.architecture === (preset.patch.architecture ?? config.architecture) &&
              config.providerRoute === (preset.patch.providerRoute ?? config.providerRoute) &&
              config.executionPattern ===
                (preset.patch.executionPattern ?? config.executionPattern) &&
              (!preset.patch.modelId || config.modelId === preset.patch.modelId);

            return (
              <button
                key={preset.id}
                type="button"
                onClick={() => {
                  onApplyPreset(preset.patch);
                  onCloseMobile();
                }}
                className={`w-full text-left px-3 py-2.5 rounded-md border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-500 ${
                  isSelected
                    ? 'bg-amber-500/10 border-amber-500/50 text-slate-100'
                    : 'bg-[#111A2B] border-slate-800/90 text-slate-300 hover:border-slate-700 hover:text-white'
                }`}
              >
                <div className="text-xs font-semibold truncate">{preset.label}</div>
                <div className="text-[11px] text-slate-400 mt-0.5 truncate">{preset.subtitle}</div>
              </button>
            );
          })}
        </div>
      </div>

      {/* Active Target Summary */}
      <div className="p-5 border-b border-slate-800/80">
        <h2 className="text-xs font-semibold text-slate-300 tracking-wide mb-3">
          Active Target
        </h2>
        <dl className="space-y-2.5 text-xs">
          <div className="flex items-center justify-between gap-2">
            <dt className="text-slate-400">Repo slug</dt>
            <dd className="font-mono text-slate-100 truncate max-w-[140px]">{config.name || '—'}</dd>
          </div>
          <div className="flex items-center justify-between gap-2">
            <dt className="text-slate-400">Architecture</dt>
            <dd className="text-slate-200">
              {config.architecture === 'custom-openai'
                ? 'Custom OpenAI'
                : config.architecture === 'modular-python'
                ? 'Modular Python'
                : 'Pi Template'}
            </dd>
          </div>
          <div className="flex items-center justify-between gap-2">
            <dt className="text-slate-400">Provider</dt>
            <dd className="text-amber-400 font-medium">
              {config.providerRoute === 'google-cloud'
                ? 'Google Cloud'
                : config.providerRoute === 'nvidia-nim'
                ? 'NVIDIA NIM'
                : 'Local Server'}
            </dd>
          </div>
          <div className="flex items-center justify-between gap-2">
            <dt className="text-slate-400">Timeout cap</dt>
            <dd className="font-mono tabular-nums text-slate-200">{config.agentTimeoutSec}s</dd>
          </div>
        </dl>
      </div>

      {/* Live Readiness Gate */}
      <div className="p-5 flex-1">
        <h2 className="text-xs font-semibold text-slate-300 tracking-wide mb-3">
          Pre-Flight Readiness
        </h2>
        <div className="grid grid-cols-3 gap-2 mb-4 text-center">
          <div className="bg-[#111A2B] border border-slate-800/80 rounded-md py-2 px-1">
            <div className="font-mono text-base font-semibold tabular-nums text-emerald-400">
              {passCount}
            </div>
            <div className="text-[11px] text-slate-400">Pass</div>
          </div>
          <div className="bg-[#111A2B] border border-slate-800/80 rounded-md py-2 px-1">
            <div className="font-mono text-base font-semibold tabular-nums text-amber-400">
              {warnCount}
            </div>
            <div className="text-[11px] text-slate-400">Warn</div>
          </div>
          <div className="bg-[#111A2B] border border-slate-800/80 rounded-md py-2 px-1">
            <div className="font-mono text-base font-semibold tabular-nums text-red-400">
              {failCount}
            </div>
            <div className="text-[11px] text-slate-400">Fail</div>
          </div>
        </div>

        <div className="space-y-2">
          {findings
            .filter((f) => f.severity !== 'pass')
            .map((finding) => (
              <button
                key={finding.id}
                type="button"
                onClick={() => {
                  onSelectView('configurator');
                  onJumpToFinding(finding.focusSection);
                  onCloseMobile();
                }}
                className="w-full text-left p-2.5 rounded-md bg-[#111A2B] border border-slate-800 hover:border-slate-700 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-500"
              >
                <div className="flex items-center justify-between gap-2 text-[11px]">
                  <span
                    className={`font-semibold ${
                      finding.severity === 'fail' ? 'text-red-400' : 'text-amber-400'
                    }`}
                  >
                    {finding.severity === 'fail' ? 'Blocker' : 'Advisory'}
                  </span>
                  <span className="font-mono text-slate-400">{finding.ruleSource}</span>
                </div>
                <div className="text-xs text-slate-200 mt-1 leading-snug">{finding.title}</div>
              </button>
            ))}

          {failCount === 0 && warnCount === 0 && (
            <div className="p-3 rounded-md bg-[#111A2B] border border-slate-800 text-xs text-emerald-400">
              All automated kit checks pass with zero warnings.
            </div>
          )}
        </div>

        {/* Mobile view links when header nav is hidden */}
        <div className="mt-6 pt-5 border-t border-slate-800/80 md:hidden space-y-1">
          <div className="text-xs font-semibold text-slate-400 mb-2">Views</div>
          {(
            [
              ['configurator', 'Configurator'],
              ['explorer', 'Repo Explorer'],
              ['runbook', 'Runbook'],
              ['dev-lab', 'Dev & Eval Lab'],
              ['writeup', 'Stage 1 Writeup'],
            ] as Array<[WorkbenchView, string]>
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => {
                onSelectView(id);
                onCloseMobile();
              }}
              className={`w-full text-left px-3 py-2 rounded text-xs font-medium ${
                activeView === id
                  ? 'bg-amber-500/15 text-amber-400'
                  : 'text-slate-300 hover:bg-slate-800/60'
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      </div>
    </aside>
  );

  return (
    <>
      <div className="hidden lg:block h-[calc(100vh-3.5rem)] sticky top-14">{content}</div>
      {mobileOpen && (
        <div className="fixed inset-0 z-40 lg:hidden flex">
          <div
            className="fixed inset-0 bg-black/60"
            onClick={onCloseMobile}
            aria-hidden="true"
          />
          <div className="relative z-50 h-full">{content}</div>
        </div>
      )}
    </>
  );
}
