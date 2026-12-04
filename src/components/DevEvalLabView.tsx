import { Check, Copy, Download, FolderUp, Play, RefreshCw, Search } from 'lucide-react';
import { ChangeEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { inferDomain, parseImportedArtifactsFiles } from '../engine/artifactParser';
import {
  DevLabSubTab,
  DevTaskRecord,
  FailureCategory,
  SubmissionConfig,
} from '../types/ple';
import { ArtifactTestView } from './ArtifactTestView';
import { ProtocolLabView } from './ProtocolLabView';

interface DatasetStoreTaskSummary {
  taskId: string;
  syncedAt: string;
  fileCount: number;
  testCount: number;
  totalBytes: number;
  hasRun: boolean;
  lastUsable: boolean | null;
  lastScore: number | null;
  lastGradingStatus: string | null;
}

interface DatasetStoreStatus {
  dataDir: string;
  hfConfigured: boolean;
  tasksCount: number;
  runsCount: number;
  totalBytes: number;
  cachedTasks: DatasetStoreTaskSummary[];
}

interface DevEvalLabViewProps {
  config: SubmissionConfig;
  tasks: DevTaskRecord[];
  onUpdateTasks: (tasks: DevTaskRecord[]) => void;
  activeSubTab: DevLabSubTab;
  onSelectSubTab: (tab: DevLabSubTab) => void;
}

const FAILURE_CATEGORIES: FailureCategory[] = [
  'None',
  'Drawing Callout',
  'Code Clause',
  'Unit Error',
  'Stopped Early',
  'Solver Setup',
  'Other',
];

export function DevEvalLabView({
  config,
  tasks,
  onUpdateTasks,
  activeSubTab,
  onSelectSubTab,
}: DevEvalLabViewProps) {
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | DevTaskRecord['status']>('all');
  const [focusTaskId, setFocusTaskId] = useState<string>(tasks[0]?.id || 'backfeed-energization-reply');
  const [defaultRunScope, setDefaultRunScope] = useState<'single' | 'batch'>('single');
  const [syncing, setSyncing] = useState(false);
  const [syncNotice, setSyncNotice] = useState<string | null>(null);
  const [copiedFocusCmd, setCopiedFocusCmd] = useState(false);
  const dirInputRef = useRef<HTMLInputElement | null>(null);

  const [storeStatus, setStoreStatus] = useState<DatasetStoreStatus | null>(null);
  const [downloadingStore, setDownloadingStore] = useState(false);
  const [syncJobId, setSyncJobId] = useState<string | null>(null);
  const [syncProgressText, setSyncProgressText] = useState<string | null>(null);
  const [syncError, setSyncError] = useState<string | null>(null);

  const fetchStoreStatus = useCallback(async () => {
    try {
      const resp = await fetch('/api/dataset/status');
      if (!resp.ok) return;
      const data = (await resp.json()) as DatasetStoreStatus & { ok?: boolean };
      setStoreStatus(data);
    } catch {
      // ignore initial status fetch errors
    }
  }, []);

  useEffect(() => {
    void fetchStoreStatus();
  }, [fetchStoreStatus]);

  const cachedTaskIdSet = useMemo(
    () => new Set((storeStatus?.cachedTasks || []).map((c) => c.taskId)),
    [storeStatus]
  );

  const handleDownloadAllOnce = async () => {
    setDownloadingStore(true);
    setSyncError(null);
    setSyncProgressText('Starting dataset sync into local store...');
    try {
      const startResp = await fetch('/api/dataset/sync/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          taskIds: tasks.map((t) => t.id),
          forceRefresh: false,
        }),
      });
      const startData = (await startResp.json()) as { ok?: boolean; jobId?: string; totalTasks?: number; error?: string };
      if (!startResp.ok || !startData.jobId) {
        setSyncError(startData.error || `Sync failed (HTTP ${startResp.status})`);
        return;
      }
      const jid = startData.jobId;
      setSyncJobId(jid);

      for (let poll = 0; poll < 3600; poll++) {
        await new Promise((r) => setTimeout(r, 1200));
        const stResp = await fetch(`/api/dataset/sync/status/${encodeURIComponent(jid)}`);
        if (!stResp.ok) break;
        const st = (await stResp.json()) as {
          status: 'running' | 'done' | 'error' | 'cancelled';
          totalTasks: number;
          completedCount: number;
          syncedCount: number;
          skippedCachedCount: number;
          bytesDownloaded: number;
          currentTaskId: string | null;
          failedTasks?: Array<{ taskId: string; error: string }>;
          error?: string;
        };
        const mb = (st.bytesDownloaded / 1048576).toFixed(1);
        setSyncProgressText(
          `${st.completedCount}/${st.totalTasks} checked · ${st.syncedCount} downloaded (${mb} MB), ${st.skippedCachedCount} already cached${
            st.currentTaskId ? ` · syncing ${st.currentTaskId}` : ''
          }`
        );
        if (st.status !== 'running') {
          if (st.status === 'error') {
            setSyncError(st.error || 'Dataset download failed.');
          } else if (st.failedTasks && st.failedTasks.length > 0) {
            setSyncError(`${st.failedTasks.length} task(s) failed: ${st.failedTasks[0].taskId} (${st.failedTasks[0].error})`);
          }
          break;
        }
      }
      await fetchStoreStatus();
    } catch (err) {
      setSyncError(err instanceof Error ? err.message : 'Failed downloading dataset tasks.');
    } finally {
      setDownloadingStore(false);
      setSyncJobId(null);
    }
  };

  const handleCancelDownload = async () => {
    if (!syncJobId) return;
    await fetch(`/api/dataset/sync/cancel/${encodeURIComponent(syncJobId)}`, { method: 'POST' }).catch(() => {});
  };

  const usableCount = tasks.filter((t) => t.status === 'usable').length;
  const issueCount = tasks.filter((t) => t.status === 'missing' || t.status === 'failed').length;

  const filteredTasks = useMemo(() => {
    const q = search.trim().toLowerCase();
    return tasks.filter((t) => {
      if (statusFilter !== 'all' && t.status !== statusFilter) return false;
      if (!q) return true;
      return (
        t.id.toLowerCase().includes(q) ||
        t.title.toLowerCase().includes(q) ||
        t.domain.toLowerCase().includes(q)
      );
    });
  }, [tasks, search, statusFilter]);

  const singleTaskCommand = `uv run python eval/run.py ../${config.name || 'my-harness'} --tasks ${focusTaskId}`;

  const handleCopySingleCmd = async () => {
    await navigator.clipboard.writeText(singleTaskCommand);
    setCopiedFocusCmd(true);
    setTimeout(() => setCopiedFocusCmd(false), 1500);
  };

  const handleSyncGitHub = async () => {
    setSyncing(true);
    setSyncNotice(null);
    try {
      const resp = await fetch('/api/ple/dev-tasks');
      const raw = await resp.text();
      if (raw.trim().startsWith('<')) {
        throw new Error(`Unexpected HTML response (HTTP ${resp.status})`);
      }
      const data = JSON.parse(raw) as {
        syncedFromGitHub: boolean;
        count: number;
        tasks: Array<{ id: string }>;
        notes?: string[];
      };

      if (data.syncedFromGitHub && data.tasks.length > 0) {
        const existingById = new Map(tasks.map((t) => [t.id, t]));
        const merged: DevTaskRecord[] = data.tasks.map((item) => {
          const prev = existingById.get(item.id);
          if (prev) return { ...prev, source: prev.source === 'imported-artifacts' ? prev.source : 'github' };
          return {
            id: item.id,
            domain: inferDomain(item.id),
            title: item.id.replace(/-/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()),
            status: 'untested',
            score: null,
            tokensUsed: null,
            runtimeSec: null,
            deliverableCount: 0,
            finalMessagePreview: '',
            failureCategory: 'None',
            source: 'github',
          };
        });
        onUpdateTasks(merged);
        setFocusTaskId(merged[0].id);
        setSyncNotice(`Synced ${merged.length} public dev tasks from GitHub.`);
      } else {
        setSyncNotice(
          `Using built-in 29-task catalog (${data.notes?.join('; ') || 'GitHub tree unavailable'}).`
        );
      }
    } catch {
      setSyncNotice('GitHub sync failed; kept current 29-task catalog.');
    } finally {
      setSyncing(false);
    }
  };

  const handleImportDirectory = async (e: ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files || files.length === 0) return;
    const res = await parseImportedArtifactsFiles(files, tasks);
    onUpdateTasks(res.updatedTasks);
    setSyncNotice(
      `Imported ${res.matchedCount} task folders locally (${res.usableCount} usable${
        res.manifestDetected ? ', manifest.json parsed' : ''
      }).`
    );
    e.target.value = '';
  };

  const handleFailureCategoryChange = (taskId: string, category: FailureCategory) => {
    onUpdateTasks(
      tasks.map((t) => (t.id === taskId ? { ...t, failureCategory: category } : t))
    );
  };

  const handleRecordNimResult = (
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
      failureCategory?: FailureCategory;
      failureReason?: string;
    }
  ) => {
    const existing = tasks.find((t) => t.id === taskId);
    const resolvedScore =
      typeof summary.score === 'number'
        ? summary.score
        : summary.usable
        ? null
        : 0.0;
    const updatedRecord: DevTaskRecord = {
      id: taskId,
      domain: existing?.domain || inferDomain(taskId),
      title: existing?.title || taskId.replace(/[-_]/g, ' '),
      status: summary.usable ? 'usable' : 'missing',
      score: resolvedScore,
      gradingStatus: summary.gradingStatus ?? (summary.usable ? 'ungraded' : 'graded'),
      gradingDetail: summary.gradingDetail,
      tokensUsed: summary.tokensUsed,
      runtimeSec: summary.runtimeSec,
      deliverableCount: summary.deliverableCount,
      finalMessagePreview: (summary.failureReason ? `[${summary.failureCategory || 'None'}] ${summary.failureReason} — ` : '') + summary.finalMessage.slice(0, 180),
      failureCategory: summary.failureCategory ?? existing?.failureCategory ?? 'None',
      source: 'nim-live',
    };
    if (existing) {
      onUpdateTasks(tasks.map((t) => (t.id === taskId ? updatedRecord : t)));
    } else {
      onUpdateTasks([updatedRecord, ...tasks]);
    }
  };

  return (
    <div className="max-w-6xl mx-auto px-5 py-7 lg:px-8">
      <div className="mb-6 border-b border-slate-800/80 pb-5 flex flex-col xl:flex-row xl:items-end xl:justify-between gap-4">
        <div className="min-w-0 max-w-2xl">
          <h1 className="text-2xl font-bold tracking-tight text-slate-100">
            Dev Suite &amp; Evaluation Lab
          </h1>
          <p className="text-sm text-slate-400 mt-1.5 leading-relaxed">
            Test 1 task first on NVIDIA NIM or Docker (<span className="font-mono text-slate-200">--tasks &lt;id&gt;</span>), sync the 29 public dev tasks from GitHub, and import local <span className="font-mono text-slate-200">artifacts/</span>.
          </p>
        </div>

        {/* Sub-tab Switcher */}
        <div className="inline-flex flex-wrap p-1 bg-[#111A2B] border border-slate-800 rounded-md gap-1 shrink-0 self-start xl:self-auto">
          {(
            [
              ['tasks', `29 Dev Tasks (${usableCount}/${tasks.length})`],
              ['nim-test', 'Live Test & Batch Runner'],
              ['protocol', 'Protocol v1 Simulator'],
            ] as Array<[DevLabSubTab, string]>
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => onSelectSubTab(id)}
              className={`px-3 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap ${
                activeSubTab === id
                  ? 'bg-amber-500 text-slate-950 font-semibold'
                  : 'text-slate-400 hover:text-slate-100'
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {activeSubTab === 'tasks' && (
        <div className="space-y-6">
          {/* 1-Task-First Spotlight */}
          <div className="bg-[#111A2B] border border-slate-800/90 rounded-lg p-5">
            <div className="flex flex-col gap-4">
              <div className="space-y-1">
                <div className="text-xs font-semibold text-amber-400">
                  Single-Task-First Workflow
                </div>
                <p className="text-xs text-slate-300 leading-relaxed">
                  Verify one task completely before launching a full 29-task Docker sweep. Active focus:{' '}
                  <span className="font-mono text-slate-100 font-semibold">{focusTaskId}</span>
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setDefaultRunScope('single');
                    onSelectSubTab('nim-test');
                  }}
                  className="px-3.5 py-2 text-xs font-semibold bg-amber-500 hover:bg-amber-400 text-slate-950 rounded-md transition-colors whitespace-nowrap shrink-0"
                >
                  Test Focus Task
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setDefaultRunScope('batch');
                    onSelectSubTab('nim-test');
                  }}
                  className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium bg-[#162032] border border-slate-700/80 hover:border-amber-500/60 text-amber-300 rounded-md transition-colors whitespace-nowrap shrink-0"
                >
                  <Play className="w-3.5 h-3.5" />
                  <span>Batch Run Stored Tasks</span>
                </button>
                <button
                  type="button"
                  onClick={handleSyncGitHub}
                  disabled={syncing}
                  className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium bg-[#162032] border border-slate-700/80 hover:border-amber-500/60 text-slate-200 rounded-md transition-colors whitespace-nowrap shrink-0"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${syncing ? 'animate-spin' : ''}`} />
                  <span>{syncing ? 'Syncing...' : 'Sync GitHub Catalog'}</span>
                </button>
                <button
                  type="button"
                  onClick={() => dirInputRef.current?.click()}
                  className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium bg-[#162032] border border-slate-700/80 hover:border-amber-500/60 text-slate-200 rounded-md transition-colors whitespace-nowrap shrink-0"
                >
                  <FolderUp className="w-3.5 h-3.5" />
                  <span>Import artifacts / runs</span>
                </button>
                <input
                  ref={dirInputRef}
                  type="file"
                  multiple
                  webkitdirectory=""
                  onChange={handleImportDirectory}
                  className="hidden"
                />
              </div>
            </div>

            <div className="mt-4 pt-4 border-t border-slate-800/80 flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3">
              <div className="text-xs space-y-0.5">
                <div className="font-semibold text-slate-100">
                  Single Local Dataset Store (<span className="font-mono text-amber-300">{storeStatus?.dataDir || './data/ple_dataset'}</span>)
                </div>
                <div className="text-[11px] text-slate-400 font-mono tabular-nums">
                  {cachedTaskIdSet.size} / {tasks.length} tasks stored locally
                  <span className="mx-1.5 text-slate-600" aria-hidden="true">·</span>
                  {((storeStatus?.totalBytes || 0) / 1048576).toFixed(1)} MB cached
                  <span className="mx-1.5 text-slate-600" aria-hidden="true">·</span>
                  {storeStatus?.runsCount ?? 0} saved run(s)
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => void handleDownloadAllOnce()}
                  disabled={downloadingStore || (!storeStatus?.hfConfigured && cachedTaskIdSet.size < tasks.length)}
                  title={
                    storeStatus?.hfConfigured
                      ? 'Download all task inputs and verifier tests once into PLE_DATA_DIR'
                      : 'Set HF_TOKEN in Secrets / .env to download uncached tasks'
                  }
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-[#162032] border border-slate-700/80 hover:border-amber-500/60 disabled:opacity-50 text-emerald-300 rounded-md transition-colors whitespace-nowrap shrink-0"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>{downloadingStore ? 'Downloading Store...' : 'Store All 29 Tasks Once'}</span>
                </button>
                {downloadingStore && syncJobId && (
                  <button
                    type="button"
                    onClick={() => void handleCancelDownload()}
                    className="px-2.5 py-1.5 text-xs font-medium bg-[#162032] border border-red-500/40 text-red-300 rounded-md whitespace-nowrap shrink-0"
                  >
                    Cancel
                  </button>
                )}
              </div>
            </div>

            {syncProgressText && (
              <div className="mt-2 text-[11px] font-mono text-amber-300">{syncProgressText}</div>
            )}
            {syncError && (
              <div className="mt-2 text-[11px] font-mono text-red-300">{syncError}</div>
            )}

            <div className="mt-4 flex flex-col sm:flex-row sm:items-center gap-2 bg-[#0B111E] border border-slate-800/90 rounded-md px-3 py-2">
              <code className="text-xs font-mono text-amber-100/95 flex-1 overflow-x-auto whitespace-nowrap">
                {singleTaskCommand}
              </code>
              <button
                type="button"
                onClick={handleCopySingleCmd}
                className="inline-flex items-center gap-1 text-xs text-slate-300 hover:text-amber-400 shrink-0"
              >
                {copiedFocusCmd ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                <span>{copiedFocusCmd ? 'Copied' : 'Copy CLI'}</span>
              </button>
            </div>

            {syncNotice && (
              <div className="mt-3 text-xs text-amber-300">{syncNotice}</div>
            )}
          </div>

          {/* Filter & Metrics Bar */}
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="relative flex-1 max-w-sm">
              <Search className="w-3.5 h-3.5 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Filter by task ID, domain, or title..."
                className="w-full pl-8 pr-3 py-2 text-xs bg-[#111A2B] border border-slate-800 rounded-md text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-amber-500"
              />
            </div>

            <div className="flex items-center gap-4 text-xs">
              <div className="font-mono tabular-nums text-slate-300">
                Usable: <span className="text-emerald-400 font-semibold">{usableCount}</span>
                <span className="mx-1.5 text-slate-600">/</span>
                Issues: <span className="text-red-400 font-semibold">{issueCount}</span>
                <span className="mx-1.5 text-slate-600">/</span>
                Total: <span className="text-slate-100 font-semibold">{tasks.length}</span>
              </div>

              <div className="inline-flex p-0.5 bg-[#111A2B] border border-slate-800 rounded-md">
                {(['all', 'usable', 'missing', 'untested', 'failed'] as const).map((st) => (
                  <button
                    key={st}
                    type="button"
                    onClick={() => setStatusFilter(st)}
                    className={`px-2.5 py-1 text-[11px] font-medium rounded capitalize transition-colors ${
                      statusFilter === st
                        ? 'bg-amber-500 text-slate-950 font-semibold'
                        : 'text-slate-400 hover:text-slate-100'
                    }`}
                  >
                    {st}
                  </button>
                ))}
              </div>
            </div>
          </div>

          {/* 29-Task Compact Data Grid */}
          <div className="bg-[#111A2B] border border-slate-800/90 rounded-lg overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-slate-800/90 text-slate-400 bg-[#0D1524]">
                    <th className="py-2.5 px-4 font-medium">Task ID</th>
                    <th className="py-2.5 px-3 font-medium">Domain</th>
                    <th className="py-2.5 px-3 font-medium">Data</th>
                    <th className="py-2.5 px-3 font-medium">Status</th>
                    <th className="py-2.5 px-3 font-medium text-right">Score</th>
                    <th className="py-2.5 px-3 font-medium text-right">Tokens</th>
                    <th className="py-2.5 px-3 font-medium">Failure Tag</th>
                    <th className="py-2.5 px-4 font-medium text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70">
                  {filteredTasks.map((t) => {
                    const isFocus = t.id === focusTaskId;
                    const isCached = cachedTaskIdSet.has(t.id);
                    const statusColor =
                      t.status === 'usable'
                        ? 'text-emerald-400'
                        : t.status === 'failed' || t.status === 'missing'
                        ? 'text-red-400'
                        : 'text-slate-400';

                    return (
                      <tr
                        key={t.id}
                        className={`h-10 transition-colors ${
                          isFocus ? 'bg-amber-500/8' : 'hover:bg-slate-800/35'
                        }`}
                      >
                        <td className="py-2 px-4">
                          <div className="font-mono text-slate-100 font-medium">{t.id}</div>
                          <div className="text-[11px] text-slate-400 truncate max-w-[260px]">
                            {t.title}
                          </div>
                        </td>
                        <td className="py-2 px-3 text-slate-300">{t.domain}</td>
                        <td className={`py-2 px-3 font-mono text-[11px] ${isCached ? 'text-emerald-400' : 'text-slate-500'}`}>
                          {isCached ? 'Local' : 'Remote'}
                        </td>
                        <td className={`py-2 px-3 font-medium capitalize ${statusColor}`}>
                          {t.status}
                        </td>
                        <td className="py-2 px-3 text-right font-mono tabular-nums text-slate-200">
                          {t.score !== null ? (
                            <span
                              title={t.gradingDetail || (t.gradingStatus === 'provisional' ? 'Provisional NIM rubric score' : 'Graded score')}
                              className={
                                t.score >= 0.7
                                  ? 'text-emerald-400'
                                  : t.score > 0
                                  ? 'text-amber-300'
                                  : 'text-red-400'
                              }
                            >
                              {t.score.toFixed(2)}
                              {t.gradingStatus === 'provisional' ? '*' : ''}
                            </span>
                          ) : t.status === 'usable' ? (
                            <span
                              title={
                                t.gradingDetail ||
                                'Deliverable written in live test; run eval/run.py & Import results.json for verified grader score'
                              }
                              className="text-amber-300/90"
                            >
                              {t.gradingStatus === 'docker-required' ? 'Docker Req' : 'Ungraded'}
                            </span>
                          ) : (
                            '—'
                          )}
                        </td>
                        <td className="py-2 px-3 text-right font-mono tabular-nums text-slate-300">
                          {t.tokensUsed !== null ? t.tokensUsed.toLocaleString() : '—'}
                        </td>
                        <td className="py-2 px-3">
                          <select
                            aria-label={`Failure category for ${t.id}`}
                            value={t.failureCategory}
                            onChange={(e) =>
                              handleFailureCategoryChange(t.id, e.target.value as FailureCategory)
                            }
                            className="bg-[#0B111E] border border-slate-800 rounded px-2 py-1 text-[11px] text-slate-300 focus:outline-none focus:border-amber-500"
                          >
                            {FAILURE_CATEGORIES.map((cat) => (
                              <option key={cat} value={cat}>
                                {cat}
                              </option>
                            ))}
                          </select>
                        </td>
                        <td className="py-2 px-4 text-right whitespace-nowrap">
                          <button
                            type="button"
                            onClick={() => {
                              setFocusTaskId(t.id);
                              setDefaultRunScope('single');
                              onSelectSubTab('nim-test');
                            }}
                            className="text-[11px] font-medium text-amber-400 hover:text-amber-300 underline underline-offset-2"
                          >
                            Test 1 Task
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {activeSubTab === 'nim-test' && (
        <ArtifactTestView
          config={config}
          focusedTaskId={focusTaskId}
          initialRunScope={defaultRunScope}
          tasks={tasks}
          onRecordTaskResult={handleRecordNimResult}
        />
      )}

      {activeSubTab === 'protocol' && <ProtocolLabView config={config} />}
    </div>
  );
}
