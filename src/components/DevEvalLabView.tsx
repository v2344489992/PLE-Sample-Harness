import { Check, Copy, Download, FolderUp, Play, RefreshCw, Search } from 'lucide-react';
import { ChangeEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { inferDomain, parseImportedArtifactsFiles } from '../engine/artifactParser';
import {
  DevLabSubTab,
  DevTaskRecord,
  FailureCategory,
  SubmissionConfig,
} from '../types/ple';
import { ArtifactTestView, DatasetStoreSummary } from './ArtifactTestView';
import { ProtocolLabView } from './ProtocolLabView';

interface DevEvalLabViewProps {
  config: SubmissionConfig;
  onUpdateConfig: (patch: Partial<SubmissionConfig>) => void;
  tasks: DevTaskRecord[];
  onUpdateTasks: (tasks: DevTaskRecord[]) => void;
  activeSubTab: DevLabSubTab;
  onSelectSubTab: (tab: DevLabSubTab) => void;
  onActiveProcessChange?: (proc: { label: string; targetSubTab: DevLabSubTab } | null) => void;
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
  onUpdateConfig,
  tasks,
  onUpdateTasks,
  activeSubTab,
  onSelectSubTab,
  onActiveProcessChange,
}: DevEvalLabViewProps) {
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | DevTaskRecord['status']>('all');
  const [focusTaskId, setFocusTaskId] = useState<string>(tasks[0]?.id || 'backfeed-energization-reply');
  const [defaultRunScope, setDefaultRunScope] = useState<'single' | 'batch'>('single');
  const [syncing, setSyncing] = useState(false);
  const [syncNotice, setSyncNotice] = useState<string | null>(null);
  const [copiedFocusCmd, setCopiedFocusCmd] = useState(false);
  const dirInputRef = useRef<HTMLInputElement | null>(null);

  const [storeStatus, setStoreStatus] = useState<DatasetStoreSummary | null>(null);
  const [downloadingStore, setDownloadingStore] = useState(false);
  const [syncJobId, setSyncJobId] = useState<string | null>(null);
  const [syncProgressText, setSyncProgressText] = useState<string | null>(null);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [testProcessLabel, setTestProcessLabel] = useState<string | null>(null);

  useEffect(() => {
    if (!onActiveProcessChange) return;
    if (testProcessLabel) {
      onActiveProcessChange({ label: testProcessLabel, targetSubTab: 'nim-test' });
    } else if (downloadingStore) {
      onActiveProcessChange({
        label: syncProgressText || 'Caching dataset tasks...',
        targetSubTab: 'tasks',
      });
    } else {
      onActiveProcessChange(null);
    }
  }, [testProcessLabel, downloadingStore, syncProgressText, onActiveProcessChange]);

  const fetchStoreStatus = useCallback(async () => {
    try {
      const resp = await fetch('/api/dataset/status');
      if (!resp.ok) return;
      const data = (await resp.json()) as DatasetStoreSummary & { ok?: boolean };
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

  const handleDownloadAllOnce = useCallback(async () => {
    setDownloadingStore(true);
    setSyncError(null);
    setSyncProgressText('Starting dataset sync...');
    try {
      const startResp = await fetch('/api/dataset/sync/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          taskIds: tasks.map((t) => t.id),
          forceRefresh: false,
        }),
      });
      const startData = (await startResp.json()) as {
        ok?: boolean;
        jobId?: string;
        totalTasks?: number;
        error?: string;
      };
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
          `${st.completedCount}/${st.totalTasks} checked · ${st.syncedCount} downloaded (${mb} MB), ${st.skippedCachedCount} cached${
            st.currentTaskId ? ` · ${st.currentTaskId}` : ''
          }`
        );
        if (st.status !== 'running') {
          if (st.status === 'error') {
            setSyncError(st.error || 'Dataset download failed.');
          } else if (st.failedTasks && st.failedTasks.length > 0) {
            setSyncError(
              `${st.failedTasks.length} task(s) failed: ${st.failedTasks[0].taskId}`
            );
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
  }, [tasks, fetchStoreStatus]);

  const handleCancelDownload = useCallback(async () => {
    if (!syncJobId) return;
    await fetch(`/api/dataset/sync/cancel/${encodeURIComponent(syncJobId)}`, {
      method: 'POST',
    }).catch(() => {});
  }, [syncJobId]);

  const usableCount = tasks.filter((t) => t.status === 'usable').length;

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
          if (prev)
            return { ...prev, source: prev.source === 'imported-artifacts' ? prev.source : 'github' };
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
      setSyncNotice('GitHub sync failed; kept current catalog.');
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
      `Imported ${res.matchedCount} task folders (${res.usableCount} usable${
        res.manifestDetected ? ', manifest parsed' : ''
      }).`
    );
    e.target.value = '';
  };

  const handleFailureCategoryChange = (taskId: string, category: FailureCategory) => {
    onUpdateTasks(tasks.map((t) => (t.id === taskId ? { ...t, failureCategory: category } : t)));
  };

  const handleRecordNimResult = useCallback(
    (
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
        typeof summary.score === 'number' ? summary.score : summary.usable ? null : 0.0;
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
        finalMessagePreview:
          (summary.failureReason
            ? `[${summary.failureCategory || 'None'}] ${summary.failureReason} — `
            : '') + summary.finalMessage.slice(0, 180),
        failureCategory: summary.failureCategory ?? existing?.failureCategory ?? 'None',
        source: 'nim-live',
      };
      if (existing) {
        onUpdateTasks(tasks.map((t) => (t.id === taskId ? updatedRecord : t)));
      } else {
        onUpdateTasks([updatedRecord, ...tasks]);
      }
      void fetchStoreStatus();
    },
    [tasks, onUpdateTasks, fetchStoreStatus]
  );

  return (
    <div className="max-w-6xl mx-auto px-5 py-7 lg:px-8 space-y-6">
      <div className="border-b border-neutral-800 pb-5 flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-white">Evaluation Lab</h1>
          <p className="text-sm text-neutral-400 mt-1">
            Browse dev tasks, run live single or batch tests, and inspect Protocol v1 frames.
          </p>
        </div>

        <div className="inline-flex p-1 bg-neutral-950 border border-neutral-800 rounded-md gap-1 shrink-0 self-start sm:self-auto">
          {(
            [
              ['tasks', `Tasks (${usableCount}/${tasks.length})`],
              ['nim-test', testProcessLabel ? 'Run Test (Active)' : 'Run Test'],
              ['protocol', 'Protocol'],
            ] as Array<[DevLabSubTab, string]>
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => onSelectSubTab(id)}
              className={`px-3 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap ${
                activeSubTab === id
                  ? 'bg-white text-black font-semibold'
                  : 'text-neutral-400 hover:text-white'
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      <div className={activeSubTab === 'tasks' ? 'block space-y-4' : 'hidden'}>
        {/* Unified Action & Focus Bar */}
        <div className="bg-neutral-950 border border-neutral-800 rounded-lg px-5 py-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="text-xs text-neutral-300">
              Focus task:{' '}
              <span className="font-mono font-semibold text-white">{focusTaskId}</span>
              <span className="mx-2 text-neutral-700" aria-hidden="true">·</span>
              <span className="font-mono tabular-nums text-neutral-400">
                {cachedTaskIdSet.size}/{tasks.length} cached locally
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  setDefaultRunScope('single');
                  onSelectSubTab('nim-test');
                }}
                className="px-3 py-1.5 text-xs font-semibold bg-white hover:bg-neutral-200 text-black rounded-md transition-colors whitespace-nowrap"
              >
                Run Focus Task
              </button>
              <button
                type="button"
                onClick={() => {
                  setDefaultRunScope('batch');
                  onSelectSubTab('nim-test');
                }}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-black border border-neutral-700 hover:border-neutral-500 text-neutral-200 rounded-md transition-colors whitespace-nowrap"
              >
                <Play className="w-3 h-3" />
                <span>Batch Run</span>
              </button>
              <button
                type="button"
                onClick={handleCopySingleCmd}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-black border border-neutral-700 hover:border-neutral-500 text-neutral-300 rounded-md transition-colors whitespace-nowrap"
              >
                {copiedFocusCmd ? (
                  <Check className="w-3 h-3 text-white" />
                ) : (
                  <Copy className="w-3 h-3" />
                )}
                <span>{copiedFocusCmd ? 'Copied CLI' : 'Copy CLI'}</span>
              </button>
              <button
                type="button"
                onClick={handleSyncGitHub}
                disabled={syncing}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-black border border-neutral-700 hover:border-neutral-500 text-neutral-300 rounded-md transition-colors whitespace-nowrap"
              >
                <RefreshCw className={`w-3 h-3 ${syncing ? 'animate-spin' : ''}`} />
                <span>{syncing ? 'Syncing...' : 'Sync GitHub'}</span>
              </button>
              <button
                type="button"
                onClick={() => dirInputRef.current?.click()}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-black border border-neutral-700 hover:border-neutral-500 text-neutral-300 rounded-md transition-colors whitespace-nowrap"
              >
                <FolderUp className="w-3 h-3" />
                <span>Import</span>
              </button>
              <input
                ref={dirInputRef}
                type="file"
                multiple
                webkitdirectory=""
                onChange={handleImportDirectory}
                className="hidden"
              />
              <button
                type="button"
                onClick={() => void handleDownloadAllOnce()}
                disabled={
                  downloadingStore ||
                  (!storeStatus?.hfConfigured && cachedTaskIdSet.size < tasks.length)
                }
                title={
                  storeStatus?.hfConfigured
                    ? 'Cache all 29 task inputs locally'
                    : 'Set HF_TOKEN to download uncached tasks'
                }
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-black border border-neutral-700 hover:border-neutral-500 disabled:opacity-40 text-white rounded-md transition-colors whitespace-nowrap"
              >
                <Download className="w-3 h-3" />
                <span>{downloadingStore ? 'Caching...' : 'Cache Store'}</span>
              </button>
              {downloadingStore && syncJobId && (
                <button
                  type="button"
                  onClick={() => void handleCancelDownload()}
                  className="px-2.5 py-1.5 text-xs font-medium bg-black border border-neutral-600 hover:border-white text-white rounded-md whitespace-nowrap"
                >
                  Cancel
                </button>
              )}
            </div>
          </div>

          {(syncProgressText || syncError || syncNotice) && (
            <div className="text-[11px] font-mono pt-1 space-y-1">
              {syncProgressText && <div className="text-neutral-200">{syncProgressText}</div>}
              {syncError && <div className="text-white">Error: {syncError}</div>}
              {syncNotice && <div className="text-neutral-300">{syncNotice}</div>}
            </div>
          )}
        </div>

        {/* Search & Status Filter */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="relative flex-1 max-w-sm">
            <Search className="w-3.5 h-3.5 text-neutral-500 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Filter tasks..."
              className="w-full pl-8 pr-3 py-2 text-xs bg-neutral-950 border border-neutral-800 rounded-md text-neutral-100 placeholder:text-neutral-500 focus:outline-none focus:border-white"
            />
          </div>

          <div className="inline-flex p-0.5 bg-neutral-950 border border-neutral-800 rounded-md self-start sm:self-auto">
            {(['all', 'usable', 'missing', 'untested', 'failed'] as const).map((st) => (
              <button
                key={st}
                type="button"
                onClick={() => setStatusFilter(st)}
                className={`px-2.5 py-1 text-[11px] font-medium rounded capitalize transition-colors ${
                  statusFilter === st
                    ? 'bg-white text-black font-semibold'
                    : 'text-neutral-400 hover:text-white'
                }`}
              >
                {st}
              </button>
            ))}
          </div>
        </div>

        {/* Tasks Table */}
        <div className="bg-neutral-950 border border-neutral-800 rounded-lg overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-neutral-800 text-neutral-400 bg-black">
                  <th className="py-2.5 px-4 font-medium">Task</th>
                  <th className="py-2.5 px-3 font-medium">Domain</th>
                  <th className="py-2.5 px-3 font-medium">Store</th>
                  <th className="py-2.5 px-3 font-medium">Status</th>
                  <th className="py-2.5 px-3 font-medium text-right">Score</th>
                  <th className="py-2.5 px-3 font-medium text-right">Tokens</th>
                  <th className="py-2.5 px-3 font-medium">Failure Tag</th>
                  <th className="py-2.5 px-4 font-medium text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-neutral-800/80">
                {filteredTasks.map((t) => {
                  const isFocus = t.id === focusTaskId;
                  const isCached = cachedTaskIdSet.has(t.id);
                  const statusColor =
                    t.status === 'usable'
                      ? 'text-white font-semibold'
                      : t.status === 'failed' || t.status === 'missing'
                      ? 'text-neutral-300 font-semibold'
                      : 'text-neutral-500';

                  return (
                    <tr
                      key={t.id}
                      className={`h-10 transition-colors ${
                        isFocus ? 'bg-neutral-900' : 'hover:bg-neutral-900/60'
                      }`}
                    >
                      <td className="py-2 px-4">
                        <div className="font-mono text-white font-medium">{t.id}</div>
                        <div className="text-[11px] text-neutral-400 truncate max-w-[260px]">
                          {t.title}
                        </div>
                      </td>
                      <td className="py-2 px-3 text-neutral-300">{t.domain}</td>
                      <td
                        className={`py-2 px-3 font-mono text-[11px] ${
                          isCached ? 'text-white' : 'text-neutral-500'
                        }`}
                      >
                        {isCached ? 'Local' : 'Remote'}
                      </td>
                      <td className={`py-2 px-3 capitalize ${statusColor}`}>
                        {t.status}
                      </td>
                      <td className="py-2 px-3 text-right font-mono tabular-nums text-neutral-200">
                        {t.score !== null ? (
                          <span
                            title={
                              t.gradingDetail ||
                              (t.gradingStatus === 'provisional'
                                ? 'Provisional rubric score'
                                : 'Graded score')
                            }
                            className={t.score >= 0.7 ? 'text-white font-semibold' : 'text-neutral-400'}
                          >
                            {t.score.toFixed(2)}
                            {t.gradingStatus === 'provisional' ? '*' : ''}
                          </span>
                        ) : t.status === 'usable' ? (
                          <span className="text-neutral-400">
                            {t.gradingStatus === 'docker-required' ? 'Docker Req' : 'Ungraded'}
                          </span>
                        ) : (
                          '—'
                        )}
                      </td>
                      <td className="py-2 px-3 text-right font-mono tabular-nums text-neutral-300">
                        {t.tokensUsed !== null ? t.tokensUsed.toLocaleString() : '—'}
                      </td>
                      <td className="py-2 px-3">
                        <select
                          aria-label={`Failure category for ${t.id}`}
                          value={t.failureCategory}
                          onChange={(e) =>
                            handleFailureCategoryChange(
                              t.id,
                              e.target.value as FailureCategory
                            )
                          }
                          className="bg-black border border-neutral-800 rounded px-2 py-1 text-[11px] text-neutral-200 focus:outline-none focus:border-white"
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
                          className="text-[11px] font-medium text-white hover:text-neutral-300 underline underline-offset-2"
                        >
                          Test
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

      <div className={activeSubTab === 'nim-test' ? 'block' : 'hidden'}>
        <ArtifactTestView
          config={config}
          onUpdateConfig={onUpdateConfig}
          focusedTaskId={focusTaskId}
          initialRunScope={defaultRunScope}
          tasks={tasks}
          onRecordTaskResult={handleRecordNimResult}
          datasetStatus={storeStatus}
          cachedTaskIdSet={cachedTaskIdSet}
          syncingStore={downloadingStore}
          syncProgressText={syncProgressText}
          syncJobId={syncJobId}
          onSyncStoreOnce={handleDownloadAllOnce}
          onCancelSync={handleCancelDownload}
          onRefreshStoreStatus={fetchStoreStatus}
          onProcessStatusChange={setTestProcessLabel}
        />
      </div>

      <div className={activeSubTab === 'protocol' ? 'block' : 'hidden'}>
        <ProtocolLabView config={config} />
      </div>
    </div>
  );
}
