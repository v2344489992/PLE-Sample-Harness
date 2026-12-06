import { Download } from 'lucide-react';
import { useRef } from 'react';
import { DevTaskRecord, Stage1WriteupState } from '../types/ple';

interface Stage1FiguresProps {
  state: Stage1WriteupState;
  tasks: DevTaskRecord[];
}

function downloadSvgElement(svgEl: SVGSVGElement | null, filename: string) {
  if (!svgEl) return;
  const serializer = new XMLSerializer();
  const source = serializer.serializeToString(svgEl);
  const blob = new Blob([source], { type: 'image/svg+xml;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${filename}.svg`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function downloadPngFromSvg(svgEl: SVGSVGElement | null, filename: string) {
  if (!svgEl) return;
  const serializer = new XMLSerializer();
  const source = serializer.serializeToString(svgEl);
  const svgBlob = new Blob([source], { type: 'image/svg+xml;charset=utf-8' });
  const url = URL.createObjectURL(svgBlob);
  const img = new Image();
  img.onload = () => {
    const scale = 2;
    const width = svgEl.viewBox.baseVal.width || 680;
    const height = svgEl.viewBox.baseVal.height || 300;
    const canvas = document.createElement('canvas');
    canvas.width = width * scale;
    canvas.height = height * scale;
    const ctx = canvas.getContext('2d');
    if (ctx) {
      ctx.fillStyle = '#000000';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.scale(scale, scale);
      ctx.drawImage(img, 0, 0, width, height);
      canvas.toBlob((pngBlob) => {
        if (!pngBlob) return;
        const pngUrl = URL.createObjectURL(pngBlob);
        const a = document.createElement('a');
        a.href = pngUrl;
        a.download = `${filename}.png`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(pngUrl), 1000);
      }, 'image/png');
    }
    URL.revokeObjectURL(url);
  };
  img.src = url;
}

export function Stage1Figures({ state, tasks }: Stage1FiguresProps) {
  const fig1Ref = useRef<SVGSVGElement | null>(null);
  const fig2Ref = useRef<SVGSVGElement | null>(null);
  const fig3Ref = useRef<SVGSVGElement | null>(null);

  // Figure 1 Data: Ablation steps + Failure category counts
  const failureCounts = new Map<string, number>();
  for (const f of state.failures) {
    failureCounts.set(f.category, (failureCounts.get(f.category) || 0) + 1);
  }
  for (const t of tasks) {
    if (t.failureCategory && t.failureCategory !== 'None') {
      failureCounts.set(t.failureCategory, (failureCounts.get(t.failureCategory) || 0) + 1);
    }
  }
  const failureEntries = Array.from(failureCounts.entries()).slice(0, 5);
  const maxFailCount = Math.max(1, ...failureEntries.map(([, c]) => c));

  // Figure 2 Data: Cross-Model
  const maxTokens = Math.max(1000, ...state.models.map((m) => m.meanTokensPerTask));

  // Figure 3 Data: Scaling Curve
  const sortedScaling = [...state.scalingPoints].sort((a, b) => a.budgetValue - b.budgetValue);
  const maxBudget = Math.max(1, ...sortedScaling.map((p) => p.budgetValue));
  const minBudget = Math.min(0, ...sortedScaling.map((p) => p.budgetValue));
  const budgetSpan = Math.max(1, maxBudget - minBudget);

  return (
    <div className="space-y-6">
      {/* Figure 1: Ablations & Failure Modes */}
      <div className="bg-neutral-950 border border-neutral-800 rounded-lg overflow-hidden">
        <div className="px-5 py-3.5 border-b border-neutral-800 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold text-white">
              Figure 1. Controlled Ablation Impact & Failure Breakdown
            </h3>
            <p className="text-xs text-neutral-400 mt-0.5">
              Supports Rubric Criterion 1 (Insight & Failure Analysis · 25 pts).
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => downloadSvgElement(fig1Ref.current, 'figure1_ablations_failures')}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-neutral-200 bg-black border border-neutral-700 hover:border-neutral-500 rounded transition-colors"
            >
              <Download className="w-3.5 h-3.5" />
              <span>SVG</span>
            </button>
            <button
              type="button"
              onClick={() => downloadPngFromSvg(fig1Ref.current, 'figure1_ablations_failures')}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-semibold text-black bg-white hover:bg-neutral-200 rounded transition-colors"
            >
              <Download className="w-3.5 h-3.5" />
              <span>PNG</span>
            </button>
          </div>
        </div>

        <div className="p-4 bg-black overflow-x-auto">
          <svg
            ref={fig1Ref}
            viewBox="0 0 720 260"
            className="w-full max-w-[720px] h-auto font-mono"
            role="img"
            aria-label="Controlled Ablation Impact and Failure Mode Breakdown Chart"
          >
            <rect width="720" height="260" fill="#000000" />
            <text x="20" y="26" fill="#FFFFFF" fontSize="13" fontWeight="600">
              A. Controlled Ablations (Dev Score)
            </text>
            <text x="410" y="26" fill="#FFFFFF" fontSize="13" fontWeight="600">
              B. Logged Failure Modes
            </text>

            {/* Left: Ablation bars */}
            {state.ablations.slice(0, 4).map((abl, idx) => {
              const y = 52 + idx * 48;
              const barW = Math.max(4, Math.min(200, abl.afterScore * 200));
              const delta = abl.afterScore - abl.beforeScore;
              const fill = delta > 0 ? '#FFFFFF' : delta < 0 ? '#525252' : '#A3A3A3';
              return (
                <g key={abl.id}>
                  <text x="20" y={y + 12} fill="#D4D4D4" fontSize="10">
                    {abl.change.slice(0, 34)}
                  </text>
                  <rect x="20" y={y + 18} width="200" height="12" rx="2" fill="#171717" />
                  <rect
                    x="20"
                    y={y + 18}
                    width={barW}
                    height="12"
                    rx="2"
                    fill={fill}
                    stroke={delta < 0 ? '#FFFFFF' : 'none'}
                    strokeDasharray={delta < 0 ? '3 2' : undefined}
                    strokeWidth={delta < 0 ? '1' : '0'}
                  />
                  <text x="228" y={y + 28} fill="#E5E5E5" fontSize="10">
                    {abl.afterScore.toFixed(2)} ({delta >= 0 ? `+${delta.toFixed(2)}` : delta.toFixed(2)})
                  </text>
                </g>
              );
            })}

            <line x1="385" y1="36" x2="385" y2="240" stroke="#262626" strokeWidth="1" />

            {/* Right: Failure counts */}
            {failureEntries.length === 0 ? (
              <text x="410" y="80" fill="#737373" fontSize="11">
                No failures logged yet.
              </text>
            ) : (
              failureEntries.map(([cat, count], idx) => {
                const y = 56 + idx * 38;
                const barW = Math.max(8, (count / maxFailCount) * 180);
                return (
                  <g key={cat}>
                    <text x="410" y={y + 10} fill="#D4D4D4" fontSize="10">
                      {cat}
                    </text>
                    <rect x="410" y={y + 16} width="180" height="10" rx="2" fill="#171717" />
                    <rect x="410" y={y + 16} width={barW} height="10" rx="2" fill="#FFFFFF" />
                    <text x="600" y={y + 25} fill="#FFFFFF" fontSize="10">
                      {count}
                    </text>
                  </g>
                );
              })
            )}
          </svg>
        </div>
      </div>

      {/* Figure 2: Cross-Model Generalizability */}
      <div className="bg-neutral-950 border border-neutral-800 rounded-lg overflow-hidden">
        <div className="px-5 py-3.5 border-b border-neutral-800 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold text-white">
              Figure 2. Cross-Model Generalizability (Accuracy vs. Mean Tokens)
            </h3>
            <p className="text-xs text-neutral-400 mt-0.5">
              Supports Rubric Criterion 3 (Cross-Model Generalizability · 15 pts).
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => downloadSvgElement(fig2Ref.current, 'figure2_cross_model')}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-neutral-200 bg-black border border-neutral-700 hover:border-neutral-500 rounded transition-colors"
            >
              <Download className="w-3.5 h-3.5" />
              <span>SVG</span>
            </button>
            <button
              type="button"
              onClick={() => downloadPngFromSvg(fig2Ref.current, 'figure2_cross_model')}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-semibold text-black bg-white hover:bg-neutral-200 rounded transition-colors"
            >
              <Download className="w-3.5 h-3.5" />
              <span>PNG</span>
            </button>
          </div>
        </div>

        <div className="p-4 bg-black overflow-x-auto">
          {(() => {
            const fig2Height = Math.max(240, 58 + state.models.length * 46);
            return (
              <svg
                ref={fig2Ref}
                viewBox={`0 0 720 ${fig2Height}`}
                className="w-full max-w-[720px] h-auto font-mono"
                role="img"
                aria-label="Cross-Model Score and Token Cost Comparison Chart"
              >
                <rect width="720" height={fig2Height} fill="#000000" />
                <text x="20" y="26" fill="#FFFFFF" fontSize="13" fontWeight="600">
                  Cross-Model Dev Score (White) &amp; Mean Tokens/Task (Gray)
                </text>

                <rect x="460" y="15" width="10" height="10" fill="#FFFFFF" />
                <text x="476" y="24" fill="#D4D4D4" fontSize="10">Avg Score</text>
                <rect x="560" y="15" width="10" height="10" fill="#A3A3A3" />
                <text x="576" y="24" fill="#D4D4D4" fontSize="10">Tokens/Task</text>

                {state.models.map((m, idx) => {
                  const y = 52 + idx * 46;
                  const scorePct = m.avgScore > 0 ? m.avgScore : m.totalTasks > 0 ? m.tasksPassed / m.totalTasks : 0;
                  const scoreW = Math.max(4, Math.min(260, scorePct * 260));
                  const tokW = Math.max(4, Math.min(260, (m.meanTokensPerTask / maxTokens) * 260));
                  return (
                    <g key={m.id}>
                      <text x="20" y={y + 10} fill="#FFFFFF" fontSize="11" fontWeight="600">
                        {m.label.slice(0, 32)} {m.isStage2Target ? '[Stage 2]' : ''}
                      </text>
                      <rect x="20" y={y + 16} width="260" height="8" rx="2" fill="#171717" />
                      <rect x="20" y={y + 16} width={scoreW} height="8" rx="2" fill="#FFFFFF" />
                      <text x="288" y={y + 23} fill="#FFFFFF" fontSize="10">
                        {(scorePct * 100).toFixed(0)}% ({m.tasksPassed}/{m.totalTasks})
                      </text>

                      <rect x="400" y={y + 16} width="220" height="8" rx="2" fill="#171717" />
                      <rect x="400" y={y + 16} width={(tokW * 220) / 260} height="8" rx="2" fill="#A3A3A3" />
                      <text x="628" y={y + 23} fill="#D4D4D4" fontSize="10">
                        {(m.meanTokensPerTask / 1000).toFixed(1)}k
                      </text>
                    </g>
                  );
                })}
              </svg>
            );
          })()}
        </div>
      </div>

      {/* Figure 3: Efficiency & Scaling Curve */}
      <div className="bg-neutral-950 border border-neutral-800 rounded-lg overflow-hidden">
        <div className="px-5 py-3.5 border-b border-neutral-800 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold text-white">
              Figure 3. Compute Budget Scaling & Plateau Curve
            </h3>
            <p className="text-xs text-neutral-400 mt-0.5">
              Supports Rubric Criterion 4 (Efficiency & Scaling · 20 pts).
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => downloadSvgElement(fig3Ref.current, 'figure3_scaling_plateau')}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-neutral-200 bg-black border border-neutral-700 hover:border-neutral-500 rounded transition-colors"
            >
              <Download className="w-3.5 h-3.5" />
              <span>SVG</span>
            </button>
            <button
              type="button"
              onClick={() => downloadPngFromSvg(fig3Ref.current, 'figure3_scaling_plateau')}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-semibold text-black bg-white hover:bg-neutral-200 rounded transition-colors"
            >
              <Download className="w-3.5 h-3.5" />
              <span>PNG</span>
            </button>
          </div>
        </div>

        <div className="p-4 bg-black overflow-x-auto">
          <svg
            ref={fig3Ref}
            viewBox="0 0 720 260"
            className="w-full max-w-[720px] h-auto font-mono"
            role="img"
            aria-label="Compute Scaling and Accuracy Plateau Curve"
          >
            <rect width="720" height="260" fill="#000000" />
            <text x="60" y="24" fill="#FFFFFF" fontSize="13" fontWeight="600">
              Dev-Set Score vs. Compute Budget ({state.budgetMetric})
            </text>

            {/* Gridlines */}
            {[0, 0.25, 0.5, 0.75, 1.0].map((val) => {
              const y = 210 - val * 160;
              return (
                <g key={val}>
                  <line x1="60" y1={y} x2="670" y2={y} stroke="#262626" strokeWidth="1" />
                  <text x="16" y={y + 4} fill="#A3A3A3" fontSize="10">
                    {val.toFixed(2)}
                  </text>
                </g>
              );
            })}

            {/* Polyline */}
            {sortedScaling.length > 1 && (
              <polyline
                fill="none"
                stroke="#FFFFFF"
                strokeWidth="2.5"
                points={sortedScaling
                  .map((pt) => {
                    const x = 80 + ((pt.budgetValue - minBudget) / budgetSpan) * 570;
                    const y = 210 - Math.min(1, Math.max(0, pt.devScore)) * 160;
                    return `${x},${y}`;
                  })
                  .join(' ')}
              />
            )}

            {/* Points & Plateau callout */}
            {sortedScaling.map((pt) => {
              const x = 80 + ((pt.budgetValue - minBudget) / budgetSpan) * 570;
              const y = 210 - Math.min(1, Math.max(0, pt.devScore)) * 160;
              return (
                <g key={pt.id}>
                  {pt.isPlateau && (
                    <>
                      <line
                        x1={x}
                        y1="44"
                        x2={x}
                        y2="210"
                        stroke="#FFFFFF"
                        strokeDasharray="4 4"
                        strokeWidth="1.2"
                      />
                      <text x={Math.min(x + 6, 560)} y="56" fill="#FFFFFF" fontSize="10" fontWeight="600">
                        Plateau ({pt.label})
                      </text>
                    </>
                  )}
                  <circle cx={x} cy={y} r="5" fill={pt.isPlateau ? '#FFFFFF' : '#A3A3A3'} stroke="#000000" strokeWidth="2" />
                  <text x={x - 14} y={y - 10} fill="#E5E5E5" fontSize="10">
                    {pt.devScore.toFixed(2)}
                  </text>
                  <text x={x - 20} y="232" fill="#A3A3A3" fontSize="10">
                    {pt.label}
                  </text>
                </g>
              );
            })}
          </svg>
        </div>
      </div>
    </div>
  );
}
