import JSZip from 'jszip';
import { GeneratedFile, SubmissionConfig } from '../types/ple';

export async function exportSubmissionBundleZip(
  config: SubmissionConfig,
  files: GeneratedFile[],
  writeupMarkdown?: string
): Promise<string> {
  const zip = new JSZip();
  const repoRootName = config.name.trim() || 'ple-submission';

  for (const file of files) {
    if (file.zone === 'submission') {
      zip.file(`${repoRootName}/${file.path}`, file.content);
    } else {
      // External scripts stay strictly outside the submission git directory
      zip.file(file.path, file.content);
    }
  }

  if (writeupMarkdown && writeupMarkdown.trim()) {
    zip.file('stage1_writeup/writeup_draft.md', writeupMarkdown);
  }

  // Include an empty placeholder README in local_orch/workdir so users see the scratch folder
  zip.file(
    'local_orch/workdir/.gitkeep',
    '# Scratch working directory used by mock_eval.py (never inside the submission git repo)\n'
  );

  const blob = await zip.generateAsync({ type: 'blob' });
  const filename = `${repoRootName}-workbench.zip`;
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return filename;
}

export function downloadSingleFile(file: GeneratedFile): void {
  const blob = new Blob([file.content], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = file.path.split('/').pop() || 'file.txt';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
