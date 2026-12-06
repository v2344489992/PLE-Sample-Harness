import { AlertTriangle, Check, Copy, Download, Plus, Trash2 } from 'lucide-react';
import { useMemo, useState } from 'react';
import {
  DevTaskRecord,
  FailureCategory,
  Stage1WriteupState,
  SubmissionConfig,
  WriteupSubTab,
} from '../types/ple';
import { Stage1Figures } from './Stage1Figures';

interface Stage1WriteupViewProps {
  config: SubmissionConfig;
  tasks: DevTaskRecord[];
  state: Stage1WriteupState;
  onChangeState: (next: Stage1WriteupState) => void;
}

const RUBRIC_CRITERIA: Array<{
  key: keyof Stage1WriteupState['rubricScores'];
  title: string;
  max: number;
  guidance: string;
}> = [
  {
    key: 'insight',
    title: '1. Insight & Failure Analysis',
    max: 25,
    guidance:
      'Show real dev-set failures (drawing callouts, code clauses, unit errors, early stops), controlled ablations (X raised dev score A -> B), and ideas that failed.',
  },
  {
    key: 'reasoning',
    title: '2. Engineering Reasoning',
    max: 25,
    guidance:
      'Compare your agent trajectory on a concrete dev task against a licensed engineer workflow (CAD/PDF reading, code tables, solvers).',
  },
  {
    key: 'crossModel',
    title: '3. Cross-Model Generalizability',
    max: 15,
    guidance:
      'Test on 29 public dev tasks with >= 2 models across families, report shared vs model-specific gains, and commit a single google-cloud/<id> in submission.yaml.',
  },
  {
    key: 'efficiency',
    title: '4. Efficiency & Scaling',
    max: 20,
    guidance:
      'Plot dev-set score against compute budget (tokens, calls, runtime, parallel attempts), mark the accuracy plateau, and estimate remaining headroom.',
  },
  {
    key: 'clarity',
    title: '5. Clarity & Visuals',
    max: 15,
    guidance:
      'Write for an ML researcher without civil/mechanical/electrical background, lead with headline finding, include 3 figures, and stay under 2,000 words.',
  },
];

function countWords(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).length;
}

export function Stage1WriteupView({
  config,
  tasks,
  state,
  onChangeState,
}: Stage1WriteupViewProps) {
  const [subTab, setSubTab] = useState<WriteupSubTab>('rubric');
  const [copiedDraft, setCopiedDraft] = useState(false);

  const wordCount = useMemo(() => countWords(state.markdownDraft), [state.markdownDraft]);
  const totalRubric =
    state.rubricScores.insight +
    state.rubricScores.reasoning +
    state.rubricScores.crossModel +
    state.rubricScores.efficiency +
    state.rubricScores.clarity;

  const isStage2ModelValid = config.modelId.startsWith('google-cloud/');
  const hasTwoModels = state.models.length >= 2;
  const underWordLimit = wordCount > 0 && wordCount <= 2000;

  const updateModel = (id: string, patch: Partial<Stage1WriteupState['models'][number]>) => {
    onChangeState({
      ...state,
      models: state.models.map((m) => (m.id === id ? { ...m, ...patch } : m)),
    });
  };

  const addModel = () => {
    onChangeState({
      ...state,
      models: [
        ...state.models,
        {
          id: `model-${Date.now()}`,
          label: 'Additional Model',
          modelApi: 'openai-compatible/custom-model',
          isStage2Target: false,
          tasksPassed: 0,
          totalTasks: 29,
          avgScore: 0,
          meanTokensPerTask: 40000,
          estimatedCostUsd: 0.25,
          sharedImprovements: '',
          modelSpecificNotes: '',
        },
      ],
    });
  };

  const STAGE1_MODEL_PRESETS = [
    {
      id: 'nemotron-3.5-super-vl-120b-a12b',
      label: 'Nemotron 3.5 Super VL 120B (API)',
      modelApi: 'openai-compatible/nvidia/nemotron-3.5-super-vl-120b-a12b',
      isStage2Target: false,
      tasksPassed: 0,
      totalTasks: 29,
      avgScore: 0,
      meanTokensPerTask: 38000,
      estimatedCostUsd: 0.12,
      sharedImprovements: 'Early deliverable check + unit verification script + MCP tool summary.',
      modelSpecificNotes: 'Multimodal VLM via NVIDIA NIM API; useful for CAD/PDF drawing callouts and fast iteration.',
    },
    {
      id: 'nemotron-3-ultra-550b-a55b',
      label: 'Nemotron 3 Ultra 550B (API)',
      modelApi: 'openai-compatible/nvidia/nemotron-3-ultra-550b-a55b',
      isStage2Target: false,
      tasksPassed: 0,
      totalTasks: 29,
      avgScore: 0,
      meanTokensPerTask: 44000,
      estimatedCostUsd: 0.24,
      sharedImprovements: 'Early deliverable check + unit verification script + MCP tool summary.',
      modelSpecificNotes: 'Flagship NIM reasoning API model; strong multi-step Python solver synthesis and code-clause checks.',
    },
    {
      id: 'inkling-2-mini',
      label: 'Inkling-2-Mini (Local)',
      modelApi: 'openai-compatible/inkling-2-mini',
      isStage2Target: false,
      tasksPassed: 0,
      totalTasks: 29,
      avgScore: 0,
      meanTokensPerTask: 36000,
      estimatedCostUsd: 0,
      sharedImprovements: 'Early deliverable check + unit verification script + MCP tool summary.',
      modelSpecificNotes: 'Local llama.cpp Q4_K_M + q4_0 KV cache (262k default / 1M max, -fa on, --jinja); $0 API cost.',
    },
    {
      id: 'gemma4-26b-a4b',
      label: 'Gemma 4 26B-A4B (Local)',
      modelApi: 'openai-compatible/gemma4-26b-a4b',
      isStage2Target: false,
      tasksPassed: 0,
      totalTasks: 29,
      avgScore: 0,
      meanTokensPerTask: 46000,
      estimatedCostUsd: 0,
      sharedImprovements: 'Early deliverable check + unit verification script + MCP tool summary.',
      modelSpecificNotes: 'Local llama.cpp Q4_K_M MoE + q4_0 KV cache (131k ctx, --cpu-moe, --jinja); $0 API cost.',
    },
  ];

  const addStage1PresetModel = (id: string) => {
    if (state.models.some((m) => m.id === id)) return;
    const preset = STAGE1_MODEL_PRESETS.find((m) => m.id === id);
    if (!preset) return;
    onChangeState({
      ...state,
      models: [...state.models, preset],
    });
  };

  const syncAllFourStage1Models = () => {
    const existingIds = new Set(state.models.map((m) => m.id));
    const missing = STAGE1_MODEL_PRESETS.filter((p) => !existingIds.has(p.id));
    if (missing.length === 0) {
      onChangeState({ ...state, models: STAGE1_MODEL_PRESETS });
      return;
    }
    onChangeState({
      ...state,
      models: [...state.models, ...missing],
    });
  };

  const addAblation = () => {
    onChangeState({
      ...state,
      ablations: [
        ...state.ablations,
        {
          id: `abl-${Date.now()}`,
          change: 'New controlled change',
          beforeScore: 0.5,
          afterScore: 0.55,
          worked: true,
          notes: '',
        },
      ],
    });
  };

  const addFailure = () => {
    onChangeState({
      ...state,
      failures: [
        ...state.failures,
        {
          id: `fail-${Date.now()}`,
          taskId: tasks[0]?.id || 'backfeed-energization-reply',
          category: 'Drawing Callout',
          summary: 'Describe observed failure...',
          rootCause: 'Root cause...',
          fixApplied: 'Mitigation tested...',
        },
      ],
    });
  };

  const addScalingPoint = () => {
    const last = state.scalingPoints[state.scalingPoints.length - 1];
    onChangeState({
      ...state,
      scalingPoints: [
        ...state.scalingPoints,
        {
          id: `sc-${Date.now()}`,
          label: `${Math.round(((last?.budgetValue || 60000) + 25000) / 1000)}k tok`,
          budgetValue: (last?.budgetValue || 60000) + 25000,
          devScore: Math.min(1, Number(((last?.devScore || 0.6) + 0.02).toFixed(2))),
          isPlateau: false,
        },
      ],
    });
  };

  const insertSnapshot = (kind: 'models' | 'ablations' | 'scaling') => {
    let snippet = '';
    if (kind === 'models') {
      const rows = state.models
        .map(
          (m) =>
            `| ${m.label} | \`${m.modelApi}\` | ${m.tasksPassed}/${m.totalTasks} | ${m.avgScore.toFixed(2)} | ${m.meanTokensPerTask.toLocaleString()} | $${m.estimatedCostUsd.toFixed(2)} |`
        )
        .join('\n');
      snippet = `\n\n| Model | model_api | Passed | Avg Score | Mean Tokens | Est. Cost/Task |\n|---|---|---:|---:|---:|---:|\n${rows}\n`;
    } else if (kind === 'ablations') {
      const rows = state.ablations
        .map(
          (a) =>
            `| ${a.change} | ${a.beforeScore.toFixed(2)} | ${a.afterScore.toFixed(2)} | ${a.worked ? 'Kept' : 'Reverted'} |`
        )
        .join('\n');
      snippet = `\n\n| Ablation Change | Before | After | Outcome |\n|---|---:|---:|---|\n${rows}\n`;
    } else {
      const rows = state.scalingPoints
        .map(
          (p) =>
            `| ${p.label} | ${p.budgetValue.toLocaleString()} | ${p.devScore.toFixed(2)} | ${p.isPlateau ? 'Plateau' : '—'} |`
        )
        .join('\n');
      snippet = `\n\n| Budget Label | ${state.budgetMetric} | Dev Score | Marker |\n|---|---:|---:|---|\n${rows}\n\n${state.plateauNote} ${state.headroomEstimate}\n`;
    }
    onChangeState({
      ...state,
      markdownDraft: `${state.markdownDraft.trimEnd()}${snippet}`,
    });
  };

  const handleCopyDraft = async () => {
    await navigator.clipboard.writeText(state.markdownDraft);
    setCopiedDraft(true);
    setTimeout(() => setCopiedDraft(false), 1500);
  };

  const handleDownloadMarkdown = () => {
    const blob = new Blob([state.markdownDraft], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${config.name || 'ple'}-stage1-writeup.md`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  return (
    <div className="max-w-5xl mx-auto px-5 py-7 lg:px-8 space-y-6">
      <div className="border-b border-neutral-800 pb-5 flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-white">Stage 1 Writeup</h1>
          <p className="text-sm text-neutral-400 mt-1">
            Score rubric readiness, organize ablation and scaling data, and draft under 2,000 words.
          </p>
        </div>

        <div className="inline-flex p-1 bg-neutral-950 border border-neutral-800 rounded-md gap-1 shrink-0 self-start sm:self-auto">
          {(
            [
              ['rubric', `Rubric (${totalRubric}/100)`],
              ['figures', 'Data & Figures'],
              ['draft', `Draft (${wordCount}/2,000w)`],
            ] as Array<[WriteupSubTab, string]>
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => setSubTab(id)}
              className={`px-3 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap ${
                subTab === id
                  ? 'bg-white text-black font-semibold'
                  : 'text-neutral-400 hover:text-white'
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {/* Compact Status Strip */}
      <div className="bg-neutral-950 border border-neutral-800 rounded-lg px-5 py-3.5 flex flex-wrap items-center justify-between gap-4 text-xs">
        <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
          <div>
            <span className="text-neutral-400 mr-2">Score:</span>
            <span className="font-mono tabular-nums font-semibold text-white">
              {totalRubric}/100
            </span>
          </div>
          <div>
            <span className="text-neutral-400 mr-2">Models:</span>
            <span
              className={`font-mono tabular-nums font-semibold ${
                hasTwoModels ? 'text-white' : 'text-neutral-400'
              }`}
            >
              {state.models.length} {hasTwoModels ? '(OK)' : '(Need 2+)'}
            </span>
          </div>
          <div>
            <span className="text-neutral-400 mr-2">Words:</span>
            <span
              className={`font-mono tabular-nums font-semibold ${
                underWordLimit ? 'text-white' : 'text-neutral-400'
              }`}
            >
              {wordCount}/2,000
            </span>
          </div>
          <div>
            <span className="text-neutral-400 mr-2">Stage 2 Target:</span>
            <span
              className={`font-mono font-medium ${
                isStage2ModelValid ? 'text-white' : 'text-neutral-300'
              }`}
            >
              {isStage2ModelValid ? config.modelId : 'Needs google-cloud/*'}
            </span>
          </div>
        </div>
      </div>

      <div className={subTab === 'rubric' ? 'block space-y-6' : 'hidden'}>
        {/* 100-Point Rubric Scorer */}
        <section className="bg-neutral-950 border border-neutral-800 rounded-lg p-6">
          <h2 className="text-base font-semibold text-white">
            Stage 1 Writeup Rubric Breakdown (100 Points)
          </h2>
          <p className="text-xs text-neutral-400 mt-1">
            Top 100 Stage 1 entries advance to Stage 2 after passing automated <span className="font-mono text-neutral-200">kit check</span> and <span className="font-mono text-neutral-200">artifacts/</span> verification.
          </p>

          <div className="mt-4 divide-y divide-neutral-800 border-t border-neutral-800">
            {RUBRIC_CRITERIA.map((crit) => {
              const val = state.rubricScores[crit.key];
              return (
                <div
                  key={crit.key}
                  className="py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-4"
                >
                  <div className="max-w-2xl">
                    <div className="text-xs font-semibold text-white">
                      {crit.title}{' '}
                      <span className="font-mono text-neutral-400 font-normal ml-1">
                        ({crit.max} pts max)
                      </span>
                    </div>
                    <p className="text-xs text-neutral-400 mt-1 leading-relaxed">{crit.guidance}</p>
                  </div>
                  <div className="flex items-center gap-3 shrink-0">
                    <input
                      type="range"
                      min={0}
                      max={crit.max}
                      value={val}
                      aria-label={`Self score for ${crit.title}`}
                      onChange={(e) =>
                        onChangeState({
                          ...state,
                          rubricScores: {
                            ...state.rubricScores,
                            [crit.key]: Number(e.target.value),
                          },
                        })
                      }
                      className="w-28 accent-white"
                    />
                    <span className="font-mono tabular-nums text-xs text-white w-14 text-right">
                      {val} / {crit.max}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        </section>

        {/* Controlled Ablations */}
        <section className="bg-neutral-950 border border-neutral-800 rounded-lg p-6">
          <div className="flex items-center justify-between gap-4 mb-4">
            <div>
              <h2 className="text-base font-semibold text-white">
                Controlled Ablations &amp; Ideas That Failed
              </h2>
              <p className="text-xs text-neutral-400 mt-0.5">
                Feeds Figure 1 and Criterion 1 (25 pts). Include reverted changes that hurt dev score.
              </p>
            </div>
            <button
              type="button"
              onClick={addAblation}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-black border border-neutral-700 hover:border-neutral-500 text-white rounded-md"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Add Ablation</span>
            </button>
          </div>

          <div className="divide-y divide-neutral-800 border-t border-neutral-800">
            {state.ablations.map((abl) => (
              <div
                key={abl.id}
                className="py-3 grid grid-cols-1 md:grid-cols-12 gap-3 items-center"
              >
                <input
                  type="text"
                  value={abl.change}
                  onChange={(e) =>
                    onChangeState({
                      ...state,
                      ablations: state.ablations.map((x) =>
                        x.id === abl.id ? { ...x, change: e.target.value } : x
                      ),
                    })
                  }
                  className="md:col-span-5 px-2.5 py-1.5 text-xs bg-black border border-neutral-800 rounded text-white focus:outline-none focus:border-white"
                  placeholder="Change tested"
                />
                <div className="md:col-span-3 flex items-center gap-2 text-xs">
                  <input
                    type="number"
                    step={0.01}
                    min={0}
                    max={1}
                    value={abl.beforeScore}
                    onChange={(e) =>
                      onChangeState({
                        ...state,
                        ablations: state.ablations.map((x) =>
                          x.id === abl.id ? { ...x, beforeScore: Number(e.target.value) } : x
                        ),
                      })
                    }
                    className="w-16 px-2 py-1.5 font-mono tabular-nums bg-black border border-neutral-800 rounded text-neutral-200 focus:outline-none focus:border-white"
                  />
                  <span className="text-neutral-500">→</span>
                  <input
                    type="number"
                    step={0.01}
                    min={0}
                    max={1}
                    value={abl.afterScore}
                    onChange={(e) =>
                      onChangeState({
                        ...state,
                        ablations: state.ablations.map((x) =>
                          x.id === abl.id ? { ...x, afterScore: Number(e.target.value) } : x
                        ),
                      })
                    }
                    className="w-16 px-2 py-1.5 font-mono tabular-nums bg-black border border-neutral-800 rounded text-white focus:outline-none focus:border-white"
                  />
                </div>
                <label className="md:col-span-3 flex items-center gap-2 text-xs text-neutral-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={abl.worked}
                    onChange={(e) =>
                      onChangeState({
                        ...state,
                        ablations: state.ablations.map((x) =>
                          x.id === abl.id ? { ...x, worked: e.target.checked } : x
                        ),
                      })
                    }
                    className="accent-white"
                  />
                  <span>{abl.worked ? 'Worked (Kept)' : 'Failed (Reverted)'}</span>
                </label>
                <div className="md:col-span-1 text-right">
                  <button
                    type="button"
                    onClick={() =>
                      onChangeState({
                        ...state,
                        ablations: state.ablations.filter((x) => x.id !== abl.id),
                      })
                    }
                    aria-label="Remove ablation"
                    className="p-1.5 text-neutral-500 hover:text-white"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            ))}
          </div>
        </section>

        {/* Real Failure Analysis & Engineering Trajectory */}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          <section className="bg-neutral-950 border border-neutral-800 rounded-lg p-6">
            <div className="flex items-center justify-between gap-4 mb-4">
              <h2 className="text-base font-semibold text-white">
                Real Dev-Set Failures
              </h2>
              <button
                type="button"
                onClick={addFailure}
                className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium bg-black border border-neutral-700 hover:border-neutral-500 text-white rounded"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Add Failure</span>
              </button>
            </div>
            <div className="divide-y divide-neutral-800 border-t border-neutral-800">
              {state.failures.map((f) => (
                <div key={f.id} className="py-3 space-y-2 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <input
                      type="text"
                      value={f.taskId}
                      onChange={(e) =>
                        onChangeState({
                          ...state,
                          failures: state.failures.map((x) =>
                            x.id === f.id ? { ...x, taskId: e.target.value } : x
                          ),
                        })
                      }
                      className="font-mono text-white bg-black border border-neutral-800 rounded px-2 py-1 flex-1 focus:outline-none focus:border-white"
                    />
                    <select
                      value={f.category}
                      onChange={(e) =>
                        onChangeState({
                          ...state,
                          failures: state.failures.map((x) =>
                            x.id === f.id ? { ...x, category: e.target.value as FailureCategory } : x
                          ),
                        })
                      }
                      className="bg-black border border-neutral-800 rounded px-2 py-1 text-neutral-200 focus:outline-none focus:border-white"
                    >
                      {(['Drawing Callout', 'Code Clause', 'Unit Error', 'Stopped Early', 'Solver Setup', 'Other'] as FailureCategory[]).map(
                        (c) => (
                          <option key={c} value={c}>
                            {c}
                          </option>
                        )
                      )}
                    </select>
                  </div>
                  <input
                    type="text"
                    value={f.summary}
                    onChange={(e) =>
                      onChangeState({
                        ...state,
                        failures: state.failures.map((x) =>
                          x.id === f.id ? { ...x, summary: e.target.value } : x
                        ),
                      })
                    }
                    className="w-full bg-black border border-neutral-800 rounded px-2.5 py-1.5 text-neutral-200 focus:outline-none focus:border-white"
                    placeholder="What went wrong?"
                  />
                  <input
                    type="text"
                    value={f.fixApplied}
                    onChange={(e) =>
                      onChangeState({
                        ...state,
                        failures: state.failures.map((x) =>
                          x.id === f.id ? { ...x, fixApplied: e.target.value } : x
                        ),
                      })
                    }
                    className="w-full bg-black border border-neutral-800 rounded px-2.5 py-1.5 text-neutral-400 focus:outline-none focus:border-white"
                    placeholder="Fix applied..."
                  />
                </div>
              ))}
            </div>
          </section>

          <section className="bg-neutral-950 border border-neutral-800 rounded-lg p-6">
            <div className="mb-4">
              <h2 className="text-base font-semibold text-white">
                Engineering Reasoning Walkthrough (25 pts)
              </h2>
              <p className="text-xs text-neutral-400 mt-0.5">
                Compare agent trajectory against a licensed engineer&apos;s workflow on{' '}
                <span className="font-mono text-neutral-200">{state.trajectoryTaskId}</span>.
              </p>
            </div>
            <div className="divide-y divide-neutral-800 border-t border-neutral-800">
              {state.trajectorySteps.map((step) => (
                <div key={step.id} className="py-3 text-xs space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-white">{step.phase}</span>
                    <select
                      value={step.outcome}
                      onChange={(e) =>
                        onChangeState({
                          ...state,
                          trajectorySteps: state.trajectorySteps.map((s) =>
                            s.id === step.id
                              ? { ...s, outcome: e.target.value as typeof step.outcome }
                              : s
                          ),
                        })
                      }
                      className="bg-black border border-neutral-800 rounded px-2 py-1 text-[11px] text-white focus:outline-none focus:border-white"
                    >
                      <option value="held-up">Held Up</option>
                      <option value="shortcut">Took Shortcut</option>
                      <option value="missing-skill">Missing Domain Skill</option>
                    </select>
                  </div>
                  <textarea
                    rows={2}
                    value={step.agentAction}
                    onChange={(e) =>
                      onChangeState({
                        ...state,
                        trajectorySteps: state.trajectorySteps.map((s) =>
                          s.id === step.id ? { ...s, agentAction: e.target.value } : s
                        ),
                      })
                    }
                    className="w-full bg-black border border-neutral-800 rounded px-2.5 py-1.5 text-neutral-200 focus:outline-none focus:border-white"
                  />
                  <div className="text-[11px] text-neutral-400">
                    Licensed Engineer: {step.licensedEngineerWorkflow}
                  </div>
                </div>
              ))}
            </div>
          </section>
        </div>
      </div>

      <div className={subTab === 'figures' ? 'block space-y-6' : 'hidden'}>
        {/* Cross-Model Generalizability Table */}
        <section className="bg-neutral-950 border border-neutral-800 rounded-lg p-6">
          <div className="space-y-3 mb-4">
            <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-3">
              <div>
                <h2 className="text-base font-semibold text-white">
                  Cross-Model Generalizability (15 pts)
                </h2>
                <p className="text-xs text-neutral-400 mt-0.5 leading-relaxed">
                  4 Stage 1 models configured — API:{' '}
                  <span className="font-mono text-neutral-200">nemotron-3.5-super-vl-120b-a12b</span>,{' '}
                  <span className="font-mono text-neutral-200">nemotron-3-ultra-550b-a55b</span> · Local:{' '}
                  <span className="font-mono text-neutral-200">inkling-2-mini</span>,{' '}
                  <span className="font-mono text-neutral-200">gemma4-26b-a4b</span>.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={syncAllFourStage1Models}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium bg-black border border-neutral-700 hover:border-neutral-500 text-white rounded-md whitespace-nowrap"
                >
                  <span>Load 4 Stage 1 Models</span>
                </button>
                <button
                  type="button"
                  onClick={addModel}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-black border border-neutral-700 hover:border-neutral-500 text-neutral-200 rounded-md whitespace-nowrap"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>Add Model</span>
                </button>
              </div>
            </div>

            {STAGE1_MODEL_PRESETS.some((p) => !state.models.some((m) => m.id === p.id)) && (
              <div className="flex flex-wrap items-center gap-2 text-[11px]">
                <span className="text-neutral-400">Quick-add missing Stage 1 model:</span>
                {STAGE1_MODEL_PRESETS.filter((p) => !state.models.some((m) => m.id === p.id)).map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => addStage1PresetModel(p.id)}
                    className="inline-flex items-center gap-1 px-2 py-1 bg-black border border-neutral-800 hover:border-neutral-500 text-white rounded font-mono"
                  >
                    <Plus className="w-3 h-3" />
                    <span>{p.id}</span>
                  </button>
                ))}
              </div>
            )}
          </div>

          {!isStage2ModelValid && (
            <div className="mb-4 p-3 rounded-md bg-black border border-neutral-700 flex items-start gap-2.5 text-xs text-neutral-200">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-white" />
              <span>
                Your active <span className="font-mono text-white">submission.yaml</span> currently specifies{' '}
                <span className="font-mono text-white">{config.modelId}</span>. Remember to switch <span className="font-mono text-white">model_api</span> to a single{' '}
                <span className="font-mono text-white">google-cloud/&lt;id&gt;</span> model before your Stage 2 commit.
              </span>
            </div>
          )}

          <div className="divide-y divide-neutral-800 border-t border-neutral-800">
            {state.models.map((m) => (
              <div key={m.id} className="py-4 space-y-3">
                <div className="grid grid-cols-1 md:grid-cols-12 gap-3 items-center text-xs">
                  <input
                    type="text"
                    aria-label={`Display label for ${m.id}`}
                    value={m.label}
                    onChange={(e) => updateModel(m.id, { label: e.target.value })}
                    className="md:col-span-3 px-2.5 py-1.5 bg-black border border-neutral-800 rounded text-white font-semibold focus:outline-none focus:border-white"
                  />
                  <input
                    type="text"
                    aria-label={`model_api for ${m.label}`}
                    value={m.modelApi}
                    onChange={(e) => updateModel(m.id, { modelApi: e.target.value })}
                    className="md:col-span-3 px-2.5 py-1.5 font-mono bg-black border border-neutral-800 rounded text-neutral-300 focus:outline-none focus:border-white"
                  />
                  <div className="md:col-span-2 flex items-center gap-1.5">
                    <span className="text-neutral-400">Pass:</span>
                    <input
                      type="number"
                      aria-label={`Tasks passed for ${m.label}`}
                      min={0}
                      max={29}
                      value={m.tasksPassed}
                      onChange={(e) => updateModel(m.id, { tasksPassed: Number(e.target.value) })}
                      className="w-14 px-2 py-1 font-mono tabular-nums bg-black border border-neutral-800 rounded text-white focus:outline-none focus:border-white"
                    />
                    <span className="text-neutral-500 font-mono">/29</span>
                  </div>
                  <div className="md:col-span-2 flex items-center gap-1.5">
                    <span className="text-neutral-400">Avg:</span>
                    <input
                      type="number"
                      aria-label={`Average score for ${m.label}`}
                      min={0}
                      max={1}
                      step={0.01}
                      value={m.avgScore}
                      onChange={(e) => updateModel(m.id, { avgScore: Number(e.target.value) })}
                      className="w-16 px-2 py-1 font-mono tabular-nums bg-black border border-neutral-800 rounded text-white focus:outline-none focus:border-white"
                    />
                  </div>
                  <div className="md:col-span-2 flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5">
                      <span className="text-neutral-400">Tok:</span>
                      <input
                        type="number"
                        aria-label={`Mean tokens per task for ${m.label}`}
                        step={1000}
                        value={m.meanTokensPerTask}
                        onChange={(e) =>
                          updateModel(m.id, { meanTokensPerTask: Number(e.target.value) })
                        }
                        className="w-20 px-2 py-1 font-mono tabular-nums bg-black border border-neutral-800 rounded text-white focus:outline-none focus:border-white"
                      />
                    </div>
                  </div>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-12 gap-3 text-xs items-center">
                  <input
                    type="text"
                    value={m.sharedImprovements}
                    onChange={(e) => updateModel(m.id, { sharedImprovements: e.target.value })}
                    placeholder="Changes that helped every model..."
                    className="md:col-span-5 px-2.5 py-1.5 bg-black border border-neutral-800 rounded text-neutral-300 focus:outline-none focus:border-white"
                  />
                  <input
                    type="text"
                    value={m.modelSpecificNotes}
                    onChange={(e) => updateModel(m.id, { modelSpecificNotes: e.target.value })}
                    placeholder="Model-specific behavior / cost trade-off..."
                    className="md:col-span-5 px-2.5 py-1.5 bg-black border border-neutral-800 rounded text-neutral-300 focus:outline-none focus:border-white"
                  />
                  <div className="md:col-span-2 flex items-center justify-between gap-2">
                    <label className="flex items-center gap-1.5 text-[11px] text-white cursor-pointer whitespace-nowrap">
                      <input
                        type="checkbox"
                        checked={m.isStage2Target}
                        onChange={(e) => updateModel(m.id, { isStage2Target: e.target.checked })}
                        className="accent-white"
                      />
                      <span>Stage 2</span>
                    </label>
                    {state.models.length > 1 && (
                      <button
                        type="button"
                        onClick={() =>
                          onChangeState({
                            ...state,
                            models: state.models.filter((x) => x.id !== m.id),
                          })
                        }
                        aria-label={`Remove ${m.label}`}
                        className="p-1.5 text-neutral-500 hover:text-white"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                </div>
              </div>
            ))}
          </div>
        </section>

        {/* Compute Budget Scaling Points */}
        <section className="bg-neutral-950 border border-neutral-800 rounded-lg p-6">
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 mb-4">
            <div>
              <h2 className="text-base font-semibold text-white">
                Efficiency &amp; Scaling Budget Points (20 pts)
              </h2>
              <p className="text-xs text-neutral-400 mt-0.5">
                Plot dev score vs compute budget, mark plateau, and quantify remaining headroom.
              </p>
            </div>
            <div className="flex items-center gap-2">
              <select
                value={state.budgetMetric}
                onChange={(e) =>
                  onChangeState({
                    ...state,
                    budgetMetric: e.target.value as Stage1WriteupState['budgetMetric'],
                  })
                }
                className="bg-black border border-neutral-800 rounded px-2.5 py-1.5 text-xs text-neutral-200 focus:outline-none focus:border-white"
              >
                <option value="tokens">Mean Tokens</option>
                <option value="calls">Model Calls</option>
                <option value="runtime_min">Runtime (min)</option>
                <option value="parallel_attempts">Parallel Attempts</option>
              </select>
              <button
                type="button"
                onClick={addScalingPoint}
                className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium bg-black border border-neutral-700 hover:border-neutral-500 text-white rounded"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Add Point</span>
              </button>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 mb-4">
            {state.scalingPoints.map((pt) => (
              <div key={pt.id} className="bg-black border border-neutral-800 rounded-md p-3 text-xs space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <input
                    type="text"
                    value={pt.label}
                    onChange={(e) =>
                      onChangeState({
                        ...state,
                        scalingPoints: state.scalingPoints.map((x) =>
                          x.id === pt.id ? { ...x, label: e.target.value } : x
                        ),
                      })
                    }
                    className="w-24 px-2 py-1 font-mono bg-neutral-950 border border-neutral-800 rounded text-white focus:outline-none focus:border-white"
                  />
                  <label className="flex items-center gap-1 text-[11px] text-white cursor-pointer">
                    <input
                      type="checkbox"
                      checked={pt.isPlateau}
                      onChange={(e) =>
                        onChangeState({
                          ...state,
                          scalingPoints: state.scalingPoints.map((x) =>
                            x.id === pt.id ? { ...x, isPlateau: e.target.checked } : x
                          ),
                        })
                      }
                      className="accent-white"
                    />
                    <span>Plateau</span>
                  </label>
                </div>
                <div className="flex items-center gap-2">
                  <input
                    type="number"
                    value={pt.budgetValue}
                    onChange={(e) =>
                      onChangeState({
                        ...state,
                        scalingPoints: state.scalingPoints.map((x) =>
                          x.id === pt.id ? { ...x, budgetValue: Number(e.target.value) } : x
                        ),
                      })
                    }
                    className="w-full px-2 py-1 font-mono tabular-nums bg-neutral-950 border border-neutral-800 rounded text-neutral-300 focus:outline-none focus:border-white"
                  />
                  <input
                    type="number"
                    step={0.01}
                    min={0}
                    max={1}
                    value={pt.devScore}
                    onChange={(e) =>
                      onChangeState({
                        ...state,
                        scalingPoints: state.scalingPoints.map((x) =>
                          x.id === pt.id ? { ...x, devScore: Number(e.target.value) } : x
                        ),
                      })
                    }
                    className="w-16 px-2 py-1 font-mono tabular-nums bg-neutral-950 border border-neutral-800 rounded text-white focus:outline-none focus:border-white"
                  />
                </div>
              </div>
            ))}
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
            <input
              type="text"
              value={state.plateauNote}
              onChange={(e) => onChangeState({ ...state, plateauNote: e.target.value })}
              placeholder="Plateau finding..."
              className="px-3 py-2 bg-black border border-neutral-800 rounded text-neutral-200 focus:outline-none focus:border-white"
            />
            <input
              type="text"
              value={state.headroomEstimate}
              onChange={(e) => onChangeState({ ...state, headroomEstimate: e.target.value })}
              placeholder="Remaining headroom estimate..."
              className="px-3 py-2 bg-black border border-neutral-800 rounded text-neutral-200 focus:outline-none focus:border-white"
            />
          </div>
        </section>

        {/* Exportable 3 Figures */}
        <Stage1Figures state={state} tasks={tasks} />
      </div>

      <div className={subTab === 'draft' ? 'block space-y-4' : 'hidden'}>
        <div className="bg-neutral-950 border border-neutral-800 rounded-lg p-4 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs text-neutral-400 mr-1">Insert Snapshot:</span>
            <button
              type="button"
              onClick={() => insertSnapshot('models')}
              className="px-2.5 py-1.5 text-xs bg-black border border-neutral-700 hover:border-neutral-500 text-neutral-200 rounded"
            >
              Cross-Model Table
            </button>
            <button
              type="button"
              onClick={() => insertSnapshot('ablations')}
              className="px-2.5 py-1.5 text-xs bg-black border border-neutral-700 hover:border-neutral-500 text-neutral-200 rounded"
            >
              Ablation Table
            </button>
            <button
              type="button"
              onClick={() => insertSnapshot('scaling')}
              className="px-2.5 py-1.5 text-xs bg-black border border-neutral-700 hover:border-neutral-500 text-neutral-200 rounded"
            >
              Scaling Summary
            </button>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <span
              className={`text-xs font-mono tabular-nums mr-2 ${
                underWordLimit ? 'text-white' : 'text-neutral-400'
              }`}
            >
              {wordCount} / 2,000 words
            </span>
            <button
              type="button"
              onClick={handleCopyDraft}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-black border border-neutral-700 hover:border-neutral-500 text-neutral-200 rounded"
            >
              {copiedDraft ? <Check className="w-3.5 h-3.5 text-white" /> : <Copy className="w-3.5 h-3.5" />}
              <span>{copiedDraft ? 'Copied' : 'Copy MD'}</span>
            </button>
            <button
              type="button"
              onClick={handleDownloadMarkdown}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold bg-white hover:bg-neutral-200 text-black rounded"
            >
              <Download className="w-3.5 h-3.5" />
              <span>Download writeup.md</span>
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          <div className="bg-black border border-neutral-800 rounded-lg overflow-hidden">
            <div className="bg-neutral-950 px-4 py-2.5 border-b border-neutral-800 text-xs font-semibold text-neutral-200">
              Markdown Editor (keep under 2,000 words, headline finding at top)
            </div>
            <textarea
              rows={24}
              value={state.markdownDraft}
              onChange={(e) => onChangeState({ ...state, markdownDraft: e.target.value })}
              className="w-full p-4 text-xs font-mono bg-black text-neutral-100 focus:outline-none leading-relaxed"
            />
          </div>

          <div className="bg-neutral-950 border border-neutral-800 rounded-lg overflow-hidden">
            <div className="bg-black px-4 py-2.5 border-b border-neutral-800 text-xs font-semibold text-neutral-200">
              Readable Preview
            </div>
            <div className="p-5 space-y-3 text-xs text-neutral-200 leading-relaxed max-h-[540px] overflow-y-auto">
              {state.markdownDraft.split('\n').map((line, i) => {
                if (line.startsWith('# ')) {
                  return (
                    <h3 key={i} className="text-lg font-bold text-white pt-1">
                      {line.slice(2)}
                    </h3>
                  );
                }
                if (line.startsWith('## ')) {
                  return (
                    <h4 key={i} className="text-sm font-semibold text-white pt-2 border-t border-neutral-800">
                      {line.slice(3)}
                    </h4>
                  );
                }
                if (line.startsWith('- ')) {
                  return (
                    <div key={i} className="pl-3 text-neutral-300">
                      • {line.slice(2)}
                    </div>
                  );
                }
                if (line.startsWith('|')) {
                  return (
                    <div key={i} className="font-mono text-[11px] text-neutral-300 whitespace-pre overflow-x-auto">
                      {line}
                    </div>
                  );
                }
                if (!line.trim()) return <div key={i} className="h-1" />;
                return <p key={i} className="text-neutral-300">{line}</p>;
              })}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
