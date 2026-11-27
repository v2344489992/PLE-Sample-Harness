import { useEffect, useMemo, useState } from 'react';
import { ConfiguratorView } from './components/ConfiguratorView';
import { ProtocolLabView } from './components/ProtocolLabView';
import { RepoExplorerView } from './components/RepoExplorerView';
import { RunbookView } from './components/RunbookView';
import { Sidebar } from './components/Sidebar';
import { TopHeader } from './components/TopHeader';
import { auditSubmission } from './engine/auditor';
import { exportSubmissionBundleZip } from './engine/exporter';
import { generateRepositoryFiles } from './engine/generator';
import { DEFAULT_CONFIG } from './engine/presets';
import { SubmissionConfig, WorkbenchView } from './types/ple';

const CONFIG_STORAGE_KEY = 'ple-workbench-config-v1';
const RUNBOOK_STORAGE_KEY = 'ple-workbench-runbook-v1';

function loadSavedConfig(): SubmissionConfig {
  try {
    const raw = localStorage.getItem(CONFIG_STORAGE_KEY);
    if (!raw) return DEFAULT_CONFIG;
    return { ...DEFAULT_CONFIG, ...JSON.parse(raw) };
  } catch {
    return DEFAULT_CONFIG;
  }
}

function loadSavedRunbookIds(): string[] {
  try {
    const raw = localStorage.getItem(RUNBOOK_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export default function App() {
  const [config, setConfig] = useState<SubmissionConfig>(loadSavedConfig);
  const [completedStepIds, setCompletedStepIds] = useState<string[]>(loadSavedRunbookIds);
  const [activeView, setActiveView] = useState<WorkbenchView>('configurator');
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
  const [isExporting, setIsExporting] = useState(false);
  const [exportNotice, setExportNotice] = useState<string | null>(null);

  useEffect(() => {
    try {
      localStorage.setItem(CONFIG_STORAGE_KEY, JSON.stringify(config));
    } catch {
      // ignore storage quota failures
    }
  }, [config]);

  useEffect(() => {
    try {
      localStorage.setItem(RUNBOOK_STORAGE_KEY, JSON.stringify(completedStepIds));
    } catch {
      // ignore storage quota failures
    }
  }, [completedStepIds]);

  const files = useMemo(() => generateRepositoryFiles(config), [config]);
  const findings = useMemo(() => auditSubmission(config, files), [config, files]);

  const updateConfig = (patch: Partial<SubmissionConfig>) => {
    setConfig((prev) => ({ ...prev, ...patch }));
  };

  const handleResetDefaults = () => {
    setConfig(DEFAULT_CONFIG);
  };

  const handleToggleRunbookStep = (id: string) => {
    setCompletedStepIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]
    );
  };

  const handleExportBundle = async () => {
    setIsExporting(true);
    try {
      const filename = await exportSubmissionBundleZip(config, files);
      setExportNotice(`Exported ${filename} (${config.name}/ + external local_orch/)`);
      setTimeout(() => setExportNotice(null), 4500);
    } finally {
      setIsExporting(false);
    }
  };

  const handleJumpToFinding = (focusSection?: string) => {
    if (!focusSection) return;
    setTimeout(() => {
      const el = document.getElementById(`section-${focusSection}`);
      if (el) {
        el.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    }, 60);
  };

  return (
    <div className="min-h-screen bg-[#0B111E] text-slate-100 flex flex-col">
      <TopHeader
        activeView={activeView}
        onSelectView={setActiveView}
        onExportBundle={handleExportBundle}
        isExporting={isExporting}
        onToggleMobileSidebar={() => setMobileSidebarOpen((o) => !o)}
      />

      {exportNotice && (
        <div
          role="status"
          className="bg-amber-500/15 border-b border-amber-500/40 px-6 py-2 text-xs text-amber-200 flex items-center justify-between"
        >
          <span>{exportNotice}</span>
          <button
            type="button"
            onClick={() => setExportNotice(null)}
            className="text-amber-300 hover:text-white ml-4"
          >
            Dismiss
          </button>
        </div>
      )}

      <div className="flex flex-1 min-h-0">
        <Sidebar
          config={config}
          findings={findings}
          activeView={activeView}
          onApplyPreset={updateConfig}
          onResetDefaults={handleResetDefaults}
          onSelectView={setActiveView}
          onJumpToFinding={handleJumpToFinding}
          mobileOpen={mobileSidebarOpen}
          onCloseMobile={() => setMobileSidebarOpen(false)}
        />

        <main className="flex-1 min-w-0 overflow-y-auto">
          {activeView === 'configurator' && (
            <ConfiguratorView
              config={config}
              findings={findings}
              onChange={updateConfig}
              onNavigateView={setActiveView}
            />
          )}
          {activeView === 'explorer' && (
            <RepoExplorerView
              config={config}
              files={files}
              onChangeConfig={updateConfig}
            />
          )}
          {activeView === 'runbook' && (
            <RunbookView
              config={config}
              completedIds={completedStepIds}
              onToggleStep={handleToggleRunbookStep}
              onClearProgress={() => setCompletedStepIds([])}
            />
          )}
          {activeView === 'protocol' && <ProtocolLabView config={config} />}
        </main>
      </div>
    </div>
  );
}
