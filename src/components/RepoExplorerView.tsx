import { Check, Copy, Download, FileCode2, FolderGit2, Wrench } from 'lucide-react';
import { useEffect, useState } from 'react';
import { downloadSingleFile } from '../engine/exporter';
import { GeneratedFile, SubmissionConfig } from '../types/ple';

interface RepoExplorerViewProps {
  config: SubmissionConfig;
  files: GeneratedFile[];
  onChangeConfig: (patch: Partial<SubmissionConfig>) => void;
}

export function RepoExplorerView({ config, files, onChangeConfig }: RepoExplorerViewProps) {
  const [selectedId, setSelectedId] = useState<string>(files[0]?.id || 'submission.yaml');
  const [copiedId, setCopiedId] = useState<string | null>(null);

  useEffect(() => {
    if (!files.some((f) => f.id === selectedId)) {
      setSelectedId(files[0]?.id || 'submission.yaml');
    }
  }, [files, selectedId]);

  const activeFile = files.find((f) => f.id === selectedId) || files[0];
  const submissionFiles = files.filter((f) => f.zone === 'submission');
  const externalFiles = files.filter((f) => f.zone === 'external');

  const handleCopy = async (file: GeneratedFile) => {
    await navigator.clipboard.writeText(file.content);
    setCopiedId(file.id);
    setTimeout(() => setCopiedId((prev) => (prev === file.id ? null : prev)), 1500);
  };

  const lines = activeFile ? activeFile.content.split('\n') : [];

  return (
    <div className="max-w-6xl mx-auto px-5 py-7 lg:px-8 space-y-6">
      <div className="border-b border-neutral-800 pb-5 flex flex-col sm:flex-row sm:items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-white">Generated Files</h1>
          <p className="text-sm text-neutral-400 mt-1">
            Inspect <span className="font-mono text-neutral-200">{config.name}/</span> submission source and{' '}
            <span className="font-mono text-neutral-200">local_orch/</span> runner scripts.
          </p>
        </div>
        <div className="text-xs text-neutral-400 font-mono tabular-nums shrink-0">
          {submissionFiles.length} submission · {externalFiles.length} external
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* File Tree */}
        <div className="lg:col-span-4 bg-neutral-950 border border-neutral-800 rounded-lg overflow-hidden">
          <div className="px-4 py-3 border-b border-neutral-800 flex items-center gap-2 text-xs">
            <FolderGit2 className="w-4 h-4 text-white shrink-0" />
            <span className="font-semibold text-white font-mono truncate">{config.name}/</span>
            <span className="text-[11px] text-neutral-400 ml-auto shrink-0">Git</span>
          </div>

          <div className="p-2 space-y-0.5">
            {submissionFiles.map((file) => {
              const selected = activeFile?.id === file.id;
              return (
                <button
                  key={file.id}
                  type="button"
                  onClick={() => setSelectedId(file.id)}
                  className={`w-full text-left px-3 py-2 rounded-md text-xs font-mono flex items-center justify-between gap-2 transition-colors ${
                    selected
                      ? 'bg-white text-black font-semibold'
                      : 'text-neutral-300 hover:bg-neutral-900 hover:text-white'
                  }`}
                >
                  <span className="flex items-center gap-2 truncate">
                    <FileCode2 className="w-3.5 h-3.5 shrink-0 opacity-75" />
                    <span className="truncate">{file.path}</span>
                  </span>
                  {file.editableField && (
                    <span
                      className={`text-[10px] font-sans shrink-0 ${
                        selected ? 'text-black' : 'text-neutral-400'
                      }`}
                    >
                      Editable
                    </span>
                  )}
                </button>
              );
            })}
          </div>

          <div className="px-4 py-3 border-y border-neutral-800 flex items-center gap-2 text-xs">
            <Wrench className="w-4 h-4 text-neutral-400 shrink-0" />
            <span className="font-semibold text-neutral-200 font-mono truncate">local_orch/</span>
            <span className="text-[11px] text-neutral-400 ml-auto shrink-0">Local</span>
          </div>

          <div className="p-2 space-y-0.5">
            {externalFiles.map((file) => {
              const selected = activeFile?.id === file.id;
              return (
                <button
                  key={file.id}
                  type="button"
                  onClick={() => setSelectedId(file.id)}
                  className={`w-full text-left px-3 py-2 rounded-md text-xs font-mono flex items-center gap-2 transition-colors ${
                    selected
                      ? 'bg-white text-black font-semibold'
                      : 'text-neutral-300 hover:bg-neutral-900 hover:text-white'
                  }`}
                >
                  <FileCode2 className="w-3.5 h-3.5 shrink-0 opacity-75" />
                  <span className="truncate">{file.path}</span>
                </button>
              );
            })}
          </div>
        </div>

        {/* Code Viewer / Inline Editor */}
        <div className="lg:col-span-8 bg-black border border-neutral-800 rounded-lg overflow-hidden">
          {activeFile && (
            <>
              <div className="bg-neutral-950 px-5 py-3.5 border-b border-neutral-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="font-mono text-xs font-semibold text-white truncate">
                    {activeFile.zone === 'submission'
                      ? `${config.name}/${activeFile.path}`
                      : activeFile.path}
                  </div>
                  <p className="text-xs text-neutral-400 mt-0.5">{activeFile.purpose}</p>
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={() => handleCopy(activeFile)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-neutral-200 bg-black border border-neutral-800 hover:border-white hover:text-white rounded-md transition-colors whitespace-nowrap shrink-0"
                  >
                    {copiedId === activeFile.id ? (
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
                  <button
                    type="button"
                    onClick={() => downloadSingleFile(activeFile)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-black bg-white hover:bg-neutral-200 rounded-md transition-colors whitespace-nowrap shrink-0"
                  >
                    <Download className="w-3.5 h-3.5" />
                    <span>Save</span>
                  </button>
                </div>
              </div>

              {activeFile.editableField === 'systemPrompt' ? (
                <div className="p-4 space-y-2">
                  <div className="text-[11px] text-neutral-300">
                    Changes update prompts/system.md and your exported ZIP immediately.
                  </div>
                  <textarea
                    rows={18}
                    value={config.systemPrompt}
                    onChange={(e) => onChangeConfig({ systemPrompt: e.target.value })}
                    className="w-full p-4 text-xs font-mono bg-neutral-950 border border-neutral-800 rounded-md text-white focus:outline-none focus:border-white leading-relaxed"
                  />
                </div>
              ) : (
                <div className="overflow-x-auto max-h-[640px] overflow-y-auto p-4 text-xs font-mono leading-relaxed">
                  <table className="w-full border-collapse">
                    <tbody>
                      {lines.map((line, idx) => (
                        <tr key={idx} className="hover:bg-neutral-900/60">
                          <td className="select-none pr-4 text-right text-neutral-600 tabular-nums w-10 align-top">
                            {idx + 1}
                          </td>
                          <td className="text-neutral-200 whitespace-pre">{line || ' '}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
