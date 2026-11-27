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
    <div className="max-w-6xl mx-auto px-5 py-7 lg:px-8">
      <div className="mb-6 border-b border-slate-800/80 pb-5 flex flex-col sm:flex-row sm:items-end sm:justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-100">
            Dual-Zone Repository Explorer
          </h1>
          <p className="text-sm text-slate-400 mt-1.5 max-w-2xl">
            Inspect every generated file. Submission source stays clean inside{' '}
            <span className="font-mono text-slate-200">{config.name}/</span> while test and proxy runners remain separated in{' '}
            <span className="font-mono text-amber-400">local_orch/</span>.
          </p>
        </div>
        <div className="text-xs text-slate-400 font-mono tabular-nums shrink-0">
          {submissionFiles.length} submission files · {externalFiles.length} external scripts
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* File Tree Pane */}
        <div className="lg:col-span-4 bg-[#111A2B] border border-slate-800/90 rounded-lg overflow-hidden">
          <div className="px-4 py-3 border-b border-slate-800/80 flex items-center gap-2">
            <FolderGit2 className="w-4 h-4 text-amber-400 shrink-0" />
            <span className="text-xs font-semibold text-slate-100 font-mono truncate">
              {config.name}/
            </span>
            <span className="text-[11px] text-slate-400 ml-auto shrink-0">Git Repo</span>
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
                      ? 'bg-amber-500/15 text-amber-300'
                      : 'text-slate-300 hover:bg-slate-800/60 hover:text-white'
                  }`}
                >
                  <span className="flex items-center gap-2 truncate">
                    <FileCode2 className="w-3.5 h-3.5 shrink-0 opacity-75" />
                    <span className="truncate">{file.path}</span>
                  </span>
                  {file.editableField && (
                    <span className="text-[10px] font-sans text-amber-400/90 shrink-0">
                      Editable
                    </span>
                  )}
                </button>
              );
            })}
          </div>

          <div className="px-4 py-3 border-y border-slate-800/80 bg-[#0D1524] flex items-center gap-2">
            <Wrench className="w-4 h-4 text-slate-400 shrink-0" />
            <span className="text-xs font-semibold text-slate-200 font-mono truncate">
              local_orch/
            </span>
            <span className="text-[11px] text-slate-400 ml-auto shrink-0">Outside Git</span>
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
                      ? 'bg-amber-500/15 text-amber-300'
                      : 'text-slate-300 hover:bg-slate-800/60 hover:text-white'
                  }`}
                >
                  <FileCode2 className="w-3.5 h-3.5 shrink-0 opacity-75" />
                  <span className="truncate">{file.path}</span>
                </button>
              );
            })}
          </div>
        </div>

        {/* Code Viewer / Inline Editor Pane */}
        <div className="lg:col-span-8 bg-[#0B111E] border border-slate-800/90 rounded-lg overflow-hidden">
          {activeFile && (
            <>
              <div className="bg-[#111A2B] px-5 py-3.5 border-b border-slate-800/80 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex items-center gap-2 text-xs">
                    <span className="font-mono font-semibold text-slate-100 truncate">
                      {activeFile.zone === 'submission'
                        ? `${config.name}/${activeFile.path}`
                        : activeFile.path}
                    </span>
                    <span className="text-slate-600" aria-hidden="true">·</span>
                    <span className="text-slate-400">
                      {activeFile.zone === 'submission' ? 'Hashed in manifest.json' : 'External scratch script'}
                    </span>
                  </div>
                  <p className="text-xs text-slate-400 mt-1">{activeFile.purpose}</p>
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={() => handleCopy(activeFile)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-200 bg-[#162032] border border-slate-700/80 hover:border-amber-500/60 rounded-md transition-colors whitespace-nowrap shrink-0"
                  >
                    {copiedId === activeFile.id ? (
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
                  <button
                    type="button"
                    onClick={() => downloadSingleFile(activeFile)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-200 bg-[#162032] border border-slate-700/80 hover:border-amber-500/60 rounded-md transition-colors whitespace-nowrap shrink-0"
                  >
                    <Download className="w-3.5 h-3.5" />
                    <span>Save File</span>
                  </button>
                </div>
              </div>

              {activeFile.editableField === 'systemPrompt' ? (
                <div className="p-4">
                  <div className="text-[11px] text-amber-400 mb-2">
                    Live editor: changes update prompts/system.md and your exported ZIP bundle immediately.
                  </div>
                  <textarea
                    rows={18}
                    value={config.systemPrompt}
                    onChange={(e) => onChangeConfig({ systemPrompt: e.target.value })}
                    className="w-full p-4 text-xs font-mono bg-[#080D18] border border-slate-800 rounded-md text-slate-100 focus:outline-none focus:border-amber-500 leading-relaxed"
                  />
                </div>
              ) : (
                <div className="overflow-x-auto max-h-[640px] overflow-y-auto p-4 text-xs font-mono leading-relaxed">
                  <table className="w-full border-collapse">
                    <tbody>
                      {lines.map((line, idx) => (
                        <tr key={idx} className="hover:bg-slate-800/30">
                          <td className="select-none pr-4 text-right text-slate-600 tabular-nums w-10 align-top">
                            {idx + 1}
                          </td>
                          <td className="text-slate-200 whitespace-pre">{line || ' '}</td>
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
