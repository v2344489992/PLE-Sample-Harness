import { DevTaskRecord } from '../types/ple';

interface ParsedManifest {
  tasks?: Record<string, Record<string, unknown>>;
  results?: Record<string, Record<string, unknown>>;
  [key: string]: unknown;
}

export function inferDomain(taskId: string): DevTaskRecord['domain'] {
  const s = taskId.toLowerCase();
  if (/beam|truss|weld|seismic|diaphragm|slab|column|baseplate|roof-deck|shoring|frame|eor|struct/.test(s)) return 'Structural';
  if (/fin|thermal|heat|hx|cold|cooling|fire|les-mesh|pcb|hvac|duct/.test(s)) return 'Thermal';
  if (/rc|buck|circuit|motor|feeder|switch|ground|volt|elec|backfeed|solar|cable|division-26|permission-to-operate|capacity-response|device-takeoff/.test(s)) return 'Electrical';
  if (/wall|culvert|footing|foundation|compaction|spillway|storm|pile|bridge|soil|site-model|landscape|conveyance|estimate|civil/.test(s)) return 'Civil';
  if (/flange|gear|vessel|pump|shaft|spring|mep-routing|mech/.test(s)) return 'Mechanical';
  return 'General';
}

export async function parseImportedArtifactsFiles(
  fileList: FileList,
  existingTasks: DevTaskRecord[]
): Promise<{
  updatedTasks: DevTaskRecord[];
  matchedCount: number;
  usableCount: number;
  manifestDetected: boolean;
}> {
  const byId = new Map<string, DevTaskRecord>();
  for (const t of existingTasks) {
    byId.set(t.id, { ...t });
  }

  let manifest: ParsedManifest | null = null;
  const perTaskFinalMessages = new Map<string, string>();
  const perTaskFileCounts = new Map<string, number>();

  const files = Array.from(fileList);
  for (const file of files) {
    const rel = (file.webkitRelativePath || file.name).replace(/\\/g, '/');
    const parts = rel.split('/').filter(Boolean);

    // Detect manifest.json at root or artifacts/manifest.json
    if (parts[parts.length - 1] === 'manifest.json') {
      try {
        manifest = JSON.parse(await file.text()) as ParsedManifest;
      } catch {
        // ignore malformed manifest
      }
      continue;
    }

    // Match <artifacts>/<task_id>/final_message.md or <task_id>/files/...
    const artifactsIdx = parts.indexOf('artifacts');
    const taskPartIdx = artifactsIdx >= 0 ? artifactsIdx + 1 : parts.length >= 2 ? 0 : -1;
    if (taskPartIdx >= 0 && taskPartIdx < parts.length - 1) {
      const taskId = parts[taskPartIdx];
      if (!taskId || taskId === 'manifest.json') continue;
      const remainder = parts.slice(taskPartIdx + 1).join('/');
      if (remainder === 'final_message.md') {
        const txt = await file.text();
        perTaskFinalMessages.set(taskId, txt.trim().slice(0, 320));
      } else if (remainder.startsWith('files/') && !remainder.endsWith('.gitkeep')) {
        perTaskFileCounts.set(taskId, (perTaskFileCounts.get(taskId) || 0) + 1);
      }
    }
  }

  // Merge manifest entries if available
  const manifestTasks = (manifest?.tasks || manifest?.results || {}) as Record<
    string,
    Record<string, unknown>
  >;

  const allIds = new Set<string>([
    ...Object.keys(manifestTasks),
    ...perTaskFinalMessages.keys(),
    ...perTaskFileCounts.keys(),
  ]);

  let matchedCount = 0;
  let usableCount = 0;

  for (const taskId of allIds) {
    const meta = manifestTasks[taskId] || {};
    const existing = byId.get(taskId);
    const deliverableCount =
      typeof meta.deliverable_count === 'number'
        ? meta.deliverable_count
        : perTaskFileCounts.get(taskId) || 0;
    const finalMsg =
      perTaskFinalMessages.get(taskId) ||
      (typeof meta.final_message === 'string' ? meta.final_message.slice(0, 320) : existing?.finalMessagePreview || '');

    const rawStatus = String(meta.status || '').toLowerCase();
    const score = typeof meta.score === 'number' ? meta.score : existing?.score ?? null;
    const tokensUsed =
      typeof meta.tokens === 'number'
        ? meta.tokens
        : typeof meta.total_tokens === 'number'
        ? meta.total_tokens
        : existing?.tokensUsed ?? null;
    const runtimeSec =
      typeof meta.runtime_sec === 'number'
        ? meta.runtime_sec
        : typeof meta.duration_sec === 'number'
        ? meta.duration_sec
        : existing?.runtimeSec ?? null;

    let status: DevTaskRecord['status'] = 'missing';
    if (rawStatus === 'refused' || rawStatus === 'failed' || rawStatus === 'error') {
      status = 'failed';
    } else if (rawStatus === 'usable' || rawStatus === 'passed' || deliverableCount > 0 || finalMsg.length > 0) {
      status = 'usable';
    }

    if (status === 'usable') usableCount += 1;
    matchedCount += 1;

    byId.set(taskId, {
      id: taskId,
      domain: existing?.domain || inferDomain(taskId),
      title: existing?.title || taskId.replace(/[-_]/g, ' '),
      checksum: existing?.checksum,
      status,
      score,
      tokensUsed,
      runtimeSec,
      deliverableCount,
      finalMessagePreview: finalMsg,
      failureCategory: existing?.failureCategory || 'None',
      source: 'imported-artifacts',
    });
  }

  return {
    updatedTasks: Array.from(byId.values()),
    matchedCount,
    usableCount,
    manifestDetected: Boolean(manifest),
  };
}
