import { Check, ChevronLeft, ChevronRight, Copy, Pause, Play, RotateCcw } from 'lucide-react';
import { useEffect, useState } from 'react';
import { buildProtocolScenario } from '../engine/protocolSim';
import { ProtocolScenarioId, SubmissionConfig } from '../types/ple';

interface ProtocolLabViewProps {
  config: SubmissionConfig;
}

const SCENARIOS: Array<{ id: ProtocolScenarioId; label: string }> = [
  { id: 'standard-run', label: 'Standard Task + MCP + >10 MB Write' },
  { id: 'graceful-cancel', label: 'Graceful Cancel Test' },
  { id: 'timeout-guard', label: 'Agent Timeout Reserve' },
];

export function ProtocolLabView({ config }: ProtocolLabViewProps) {
  const [scenario, setScenario] = useState<ProtocolScenarioId>('standard-run');
  const [activeIndex, setActiveIndex] = useState<number>(0);
  const [playing, setPlaying] = useState<boolean>(false);
  const [copied, setCopied] = useState<boolean>(false);

  const frames = buildProtocolScenario(scenario, config);
  const safeIndex = Math.min(activeIndex, frames.length - 1);
  const activeFrame = frames[safeIndex];

  useEffect(() => {
    if (!playing) return;
    const timer = setInterval(() => {
      setActiveIndex((prev) => {
        if (prev >= frames.length - 1) {
          setPlaying(false);
          return prev;
        }
        return prev + 1;
      });
    }, 1100);
    return () => clearInterval(timer);
  }, [playing, frames.length]);

  const handleScenarioChange = (next: ProtocolScenarioId) => {
    setPlaying(false);
    setScenario(next);
    setActiveIndex(0);
  };

  const handleCopyJson = async () => {
    if (!activeFrame) return;
    await navigator.clipboard.writeText(JSON.stringify(activeFrame.payload, null, 2));
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <div className="max-w-6xl mx-auto px-5 py-7 lg:px-8">
      <div className="mb-6 border-b border-slate-800/80 pb-5 flex flex-col xl:flex-row xl:items-end xl:justify-between gap-4">
        <div className="min-w-0 max-w-2xl">
          <h1 className="text-2xl font-bold tracking-tight text-slate-100">
            PLE WebSocket Protocol v1 Lab
          </h1>
          <p className="text-sm text-slate-400 mt-1.5 leading-relaxed">
            Step through the exact JSON message sequence exchanged between Harbor / <span className="font-mono text-slate-200">mock_eval.py</span> and{' '}
            <span className="font-mono text-slate-200">serve.py</span>.
          </p>
        </div>

        {/* Scenario Switcher */}
        <div className="inline-flex flex-wrap p-1 bg-[#111A2B] border border-slate-800 rounded-md gap-1 shrink-0 self-start xl:self-auto">
          {SCENARIOS.map((sc) => (
            <button
              key={sc.id}
              type="button"
              onClick={() => handleScenarioChange(sc.id)}
              className={`px-3 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap ${
                scenario === sc.id
                  ? 'bg-amber-500 text-slate-950 font-semibold'
                  : 'text-slate-400 hover:text-slate-100'
              }`}
            >
              {sc.label}
            </button>
          ))}
        </div>
      </div>

      {/* Transport Controls & Live Metrics Strip */}
      <div className="bg-[#111A2B] border border-slate-800/90 rounded-lg p-4 mb-6 flex flex-col md:flex-row md:items-center md:justify-between gap-4">
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => {
              setPlaying(false);
              setActiveIndex((i) => Math.max(0, i - 1));
            }}
            disabled={safeIndex === 0}
            className="p-2 rounded-md bg-[#0B111E] border border-slate-800 text-slate-300 hover:text-white disabled:opacity-40"
            aria-label="Previous protocol frame"
          >
            <ChevronLeft className="w-4 h-4" />
          </button>

          <button
            type="button"
            onClick={() => {
              if (safeIndex >= frames.length - 1) setActiveIndex(0);
              setPlaying((p) => !p);
            }}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-md bg-amber-500 hover:bg-amber-400 text-slate-950 text-xs font-semibold transition-colors whitespace-nowrap"
          >
            {playing ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
            <span>{playing ? 'Pause' : 'Play Sequence'}</span>
          </button>

          <button
            type="button"
            onClick={() => {
              setPlaying(false);
              setActiveIndex((i) => Math.min(frames.length - 1, i + 1));
            }}
            disabled={safeIndex >= frames.length - 1}
            className="p-2 rounded-md bg-[#0B111E] border border-slate-800 text-slate-300 hover:text-white disabled:opacity-40"
            aria-label="Next protocol frame"
          >
            <ChevronRight className="w-4 h-4" />
          </button>

          <button
            type="button"
            onClick={() => {
              setPlaying(false);
              setActiveIndex(0);
            }}
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-md bg-[#0B111E] border border-slate-800 text-slate-300 hover:text-white text-xs"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            <span>Reset</span>
          </button>
        </div>

        <div className="grid grid-cols-3 gap-6 text-xs">
          <div>
            <div className="text-slate-400">Frame</div>
            <div className="font-mono tabular-nums text-slate-100 font-semibold mt-0.5">
              {safeIndex + 1} / {frames.length}
            </div>
          </div>
          <div>
            <div className="text-slate-400">Elapsed / Cap</div>
            <div className="font-mono tabular-nums text-slate-100 font-semibold mt-0.5">
              {activeFrame?.timestampOffsetSec ?? 0}s / {config.agentTimeoutSec}s
            </div>
          </div>
          <div>
            <div className="text-slate-400">Write Chunk Cap</div>
            <div className="font-mono tabular-nums text-amber-400 font-semibold mt-0.5">
              {config.maxWriteChunkMb} MB
            </div>
          </div>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Timeline List */}
        <div className="lg:col-span-5 bg-[#111A2B] border border-slate-800/90 rounded-lg divide-y divide-slate-800/80 overflow-hidden">
          {frames.map((frame, idx) => {
            const isActive = idx === safeIndex;
            const isPast = idx < safeIndex;
            return (
              <button
                key={frame.id}
                type="button"
                onClick={() => {
                  setPlaying(false);
                  setActiveIndex(idx);
                }}
                className={`w-full text-left px-4 py-3 transition-colors ${
                  isActive
                    ? 'bg-amber-500/12'
                    : isPast
                    ? 'bg-[#111A2B] hover:bg-[#162032]'
                    : 'bg-[#0D1423] hover:bg-[#162032] opacity-80'
                }`}
              >
                <div className="flex items-center justify-between gap-2 text-[11px]">
                  <span
                    className={`font-mono font-semibold ${
                      isActive ? 'text-amber-400' : 'text-slate-300'
                    }`}
                  >
                    {frame.msgType}
                  </span>
                  <span className="font-mono text-slate-400 tabular-nums">
                    +{frame.timestampOffsetSec}s ·{' '}
                    {frame.direction === 'orchestrator->harness' ? 'Orch → Harness' : 'Harness → Orch'}
                  </span>
                </div>
                <div className="text-xs font-medium text-slate-100 mt-1">{frame.title}</div>
                {frame.byteNote && (
                  <div className="text-[11px] font-mono text-amber-300/90 mt-0.5">
                    {frame.byteNote}
                  </div>
                )}
              </button>
            );
          })}
        </div>

        {/* JSON Frame Inspector */}
        <div className="lg:col-span-7 bg-[#0B111E] border border-slate-800/90 rounded-lg overflow-hidden">
          {activeFrame && (
            <>
              <div className="bg-[#111A2B] px-5 py-4 border-b border-slate-800/80 flex items-start justify-between gap-4">
                <div className="min-w-0">
                  <div className="text-[11px] font-mono text-amber-400">
                    {activeFrame.direction === 'orchestrator->harness'
                      ? 'Orchestrator → Harness (serve.py)'
                      : 'Harness (taskbridge.py) → Orchestrator'}
                  </div>
                  <h2 className="text-base font-semibold text-slate-100 mt-0.5">
                    {activeFrame.title}
                  </h2>
                  <p className="text-xs text-slate-300 mt-1 leading-relaxed">
                    {activeFrame.summary}
                  </p>
                </div>

                <button
                  type="button"
                  onClick={handleCopyJson}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-200 bg-[#162032] border border-slate-700/80 hover:border-amber-500/60 rounded-md transition-colors whitespace-nowrap shrink-0"
                >
                  {copied ? (
                    <>
                      <Check className="w-3.5 h-3.5 text-emerald-400" />
                      <span>Copied</span>
                    </>
                  ) : (
                    <>
                      <Copy className="w-3.5 h-3.5" />
                      <span>Copy JSON</span>
                    </>
                  )}
                </button>
              </div>

              <pre className="p-5 text-xs font-mono text-slate-100 overflow-x-auto leading-relaxed">
                {JSON.stringify(activeFrame.payload, null, 2)}
              </pre>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
