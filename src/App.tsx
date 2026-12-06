import { useEffect, useMemo, useState } from 'react';
import { ConfiguratorView } from './components/ConfiguratorView';
import { DevEvalLabView } from './components/DevEvalLabView';
import { RepoExplorerView } from './components/RepoExplorerView';
import { RunbookView } from './components/RunbookView';
import { Stage1WriteupView } from './components/Stage1WriteupView';
import { TopHeader } from './components/TopHeader';
import { auditSubmission } from './engine/auditor';
import { exportSubmissionBundleZip } from './engine/exporter';
import { generateRepositoryFiles } from './engine/generator';
import { DEFAULT_CONFIG } from './engine/presets';
import { DEFAULT_STAGE1_WRITEUP_STATE, OFFLINE_29_DEV_TASKS } from './engine/writeupData';
import {
  DevLabSubTab,
  DevTaskRecord,
  Stage1WriteupState,
  SubmissionConfig,
  WorkbenchView,
} from './types/ple';

const CONFIG_STORAGE_KEY = 'ple-workbench-config-v1';
const RUNBOOK_STORAGE_KEY = 'ple-workbench-runbook-v1';
const TASKS_STORAGE_KEY = 'ple-workbench-tasks-v1';
const WRITEUP_STORAGE_KEY = 'ple-workbench-writeup-v1';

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

function loadSavedTasks(): DevTaskRecord[] {
  try {
    const raw = localStorage.getItem(TASKS_STORAGE_KEY);
    if (!raw) return OFFLINE_29_DEV_TASKS;
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length === 0) return OFFLINE_29_DEV_TASKS;
    const REMOVED_PRECODED_IDS = new Set(['beam-deflection-01', 'thermal-fin-02', 'circuit-rc-03']);
    return (parsed as DevTaskRecord[])
      .filter((t) => !REMOVED_PRECODED_IDS.has(t.id))
      .map((t) =>
        t.source === 'nim-live' &&
        t.status === 'usable' &&
        t.score === 1 &&
        !t.gradingStatus
          ? { ...t, score: null }
          : t
      );
  } catch {
    return OFFLINE_29_DEV_TASKS;
  }
}

function loadSavedWriteup(): Stage1WriteupState {
  try {
    const raw = localStorage.getItem(WRITEUP_STORAGE_KEY);
    if (!raw) return DEFAULT_STAGE1_WRITEUP_STATE;
    const parsed = JSON.parse(raw) as Partial<Stage1WriteupState>;
    const merged: Stage1WriteupState = { ...DEFAULT_STAGE1_WRITEUP_STATE, ...parsed };
    const isUntouchedLegacyTwoModelDefault =
      Array.isArray(parsed.models) &&
      parsed.models.length === 2 &&
      parsed.models[0]?.id === 'nemotron-ultra-550b' &&
      parsed.models[1]?.id === 'claude-opus-5-5' &&
      parsed.models.every((m) => (m.tasksPassed || 0) === 0 && (m.avgScore || 0) === 0);

    if (isUntouchedLegacyTwoModelDefault) {
      merged.models = DEFAULT_STAGE1_WRITEUP_STATE.models;
      if (
        typeof parsed.markdownDraft === 'string' &&
        parsed.markdownDraft.includes('NVIDIA Nemotron 3 Ultra 550B** (`openai-compatible/nvidia/nemotron-3-ultra-550b-a55b`) and **Claude Opus 5.5**')
      ) {
        merged.markdownDraft = DEFAULT_STAGE1_WRITEUP_STATE.markdownDraft;
      }
    }
    return merged;
  } catch {
    return DEFAULT_STAGE1_WRITEUP_STATE;
  }
}

export default function App() {
  const [config, setConfig] = useState<SubmissionConfig>(loadSavedConfig);
  const [completedStepIds, setCompletedStepIds] = useState<string[]>(loadSavedRunbookIds);
  const [devTasks, setDevTasks] = useState<DevTaskRecord[]>(loadSavedTasks);
  const [writeupState, setWriteupState] = useState<Stage1WriteupState>(loadSavedWriteup);
  const [activeView, setActiveView] = useState<WorkbenchView>('configurator');
  const [devLabSubTab, setDevLabSubTab] = useState<DevLabSubTab>('tasks');
  const [isExporting, setIsExporting] = useState(false);
  const [exportNotice, setExportNotice] = useState<string | null>(null);
  const [activeEvalProcess, setActiveEvalProcess] = useState<{
    label: string;
    targetSubTab: DevLabSubTab;
  } | null>(null);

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

  useEffect(() => {
    try {
      localStorage.setItem(TASKS_STORAGE_KEY, JSON.stringify(devTasks));
    } catch {
      // ignore storage quota failures
    }
  }, [devTasks]);

  useEffect(() => {
    try {
      localStorage.setItem(WRITEUP_STORAGE_KEY, JSON.stringify(writeupState));
    } catch {
      // ignore storage quota failures
    }
  }, [writeupState]);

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
      const filename = await exportSubmissionBundleZip(config, files, writeupState.markdownDraft);
      setExportNotice(`Exported ${filename} (${config.name}/ + local_orch/ + stage1_writeup/)`);
      setTimeout(() => setExportNotice(null), 4500);
    } finally {
      setIsExporting(false);
    }
  };

  const handleJumpToActiveProcess = () => {
    setActiveView('dev-lab');
    if (activeEvalProcess?.targetSubTab) {
      setDevLabSubTab(activeEvalProcess.targetSubTab);
    }
  };

  return (
    <div className="min-h-screen bg-black text-neutral-100 flex flex-col">
      <TopHeader
        activeView={activeView}
        onSelectView={setActiveView}
        onExportBundle={handleExportBundle}
        isExporting={isExporting}
        activeProcessLabel={activeEvalProcess?.label ?? null}
        onJumpToActiveProcess={handleJumpToActiveProcess}
      />

      {activeEvalProcess && activeView !== 'dev-lab' && (
        <div className="bg-neutral-950 border-b border-neutral-800 px-4 lg:px-8 py-2 text-xs text-neutral-200 flex items-center justify-between max-w-full">
          <span className="font-mono truncate">{activeEvalProcess.label}</span>
          <button
            type="button"
            onClick={handleJumpToActiveProcess}
            className="text-white underline underline-offset-2 hover:text-neutral-300 ml-4 shrink-0"
          >
            View Progress
          </button>
        </div>
      )}

      {exportNotice && (
        <div
          role="status"
          className="bg-neutral-950 border-b border-neutral-700 px-6 py-2 text-xs text-white flex items-center justify-between"
        >
          <span>{exportNotice}</span>
          <button
            type="button"
            onClick={() => setExportNotice(null)}
            className="text-neutral-400 hover:text-white ml-4"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Keep all panels mounted so switching views never aborts in-flight jobs or wipes local state */}
      <main className="flex-1 min-w-0">
        <div className={activeView === 'configurator' ? 'block' : 'hidden'}>
          <ConfiguratorView
            config={config}
            findings={findings}
            onChange={updateConfig}
            onResetDefaults={handleResetDefaults}
            onNavigateView={setActiveView}
          />
        </div>
        <div className={activeView === 'explorer' ? 'block' : 'hidden'}>
          <RepoExplorerView
            config={config}
            files={files}
            onChangeConfig={updateConfig}
          />
        </div>
        <div className={activeView === 'dev-lab' ? 'block' : 'hidden'}>
          <DevEvalLabView
            config={config}
            onUpdateConfig={updateConfig}
            tasks={devTasks}
            onUpdateTasks={setDevTasks}
            activeSubTab={devLabSubTab}
            onSelectSubTab={setDevLabSubTab}
            onActiveProcessChange={setActiveEvalProcess}
          />
        </div>
        <div className={activeView === 'runbook' ? 'block' : 'hidden'}>
          <RunbookView
            config={config}
            completedIds={completedStepIds}
            onToggleStep={handleToggleRunbookStep}
            onClearProgress={() => setCompletedStepIds([])}
          />
        </div>
        <div className={activeView === 'writeup' ? 'block' : 'hidden'}>
          <Stage1WriteupView
            config={config}
            tasks={devTasks}
            state={writeupState}
            onChangeState={setWriteupState}
          />
        </div>
      </main>
    </div>
  );
}
