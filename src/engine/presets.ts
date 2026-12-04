import { ProviderRoute, SubmissionConfig } from '../types/ple';

export const DEFAULT_SYSTEM_PROMPT = `You are an autonomous physical engineering agent solving long-horizon mechanical, electrical, structural, and thermal tasks inside an isolated Linux workspace.

Core operating discipline:
1. Read the full task instruction carefully before executing any command.
2. Inspect all starting files in workdir immediately (ls -la, file headers, schemas, CAD/spreadsheet inputs).
3. Shell execution via exec is stateless per call: cd and exported shell variables do NOT persist between calls. Always pass explicit paths or chain commands with && inside a single exec call.
4. For MCP servers, inspect the summarized tool catalog first and invoke only the specific tools required for the current step.
5. Produce an early working deliverable at the exact requested path and filename, then refine and verify numerically in small, tested increments.
6. Keep track of remaining wall-clock budget and finalize all deliverables cleanly before timeout.`;

export const DEFAULT_HARNESS_NOTE = `Prioritize exact deliverable filenames, units, and tolerances requested in the prompt. Write and verify an early baseline artifact before deep optimization.`;

export interface LlamaModelSpec {
  id: string;
  label: string;
  modelApi: string;
  hfRepoQ4: string;
  ggufFilenameQ4: string;
  defaultContext: number;
  maxContext: number;
  defaultCpuMoe: boolean;
  notes: string;
}

export const LLAMA_MODEL_SPECS: Record<string, LlamaModelSpec> = {
  'gemma4-26b-a4b': {
    id: 'gemma4-26b-a4b',
    label: 'Gemma 4 26B-A4B (Q4 MoE)',
    modelApi: 'openai-compatible/gemma4-26b-a4b',
    hfRepoQ4: 'ggml-org/gemma-4-26B-A4B-it-GGUF:Q4_K_M',
    ggufFilenameQ4: './models/gemma-4-26B-A4B-it-Q4_K_M.gguf',
    defaultContext: 131072,
    maxContext: 262144,
    defaultCpuMoe: true,
    notes: '26B MoE (~4B active). Q4 weights + q4_0 KV cache + --cpu-moe fits long 131k–262k contexts on tight VRAM.',
  },
  'inkling-2-mini': {
    id: 'inkling-2-mini',
    label: 'Inkling-2-Mini (Q4)',
    modelApi: 'openai-compatible/inkling-2-mini',
    hfRepoQ4: 'inkling/inkling-2-mini-GGUF:Q4_K_M',
    ggufFilenameQ4: './models/inkling-2-mini-Q4_K_M.gguf',
    defaultContext: 262144,
    maxContext: 1048576,
    defaultCpuMoe: false,
    notes: 'Compact long-context model supporting 262k default up to 1M (1,048,576) tokens with Q4 weights and q4_0 KV cache.',
  },
};

export function getLlamaSpecForModel(modelId: string): LlamaModelSpec | null {
  const lower = modelId.toLowerCase();
  if (lower.includes('gemma4') || lower.includes('gemma-4')) return LLAMA_MODEL_SPECS['gemma4-26b-a4b'];
  if (lower.includes('inkling')) return LLAMA_MODEL_SPECS['inkling-2-mini'];
  return null;
}

export const PROVIDER_PRESETS: Record<
  ProviderRoute,
  {
    label: string;
    shortLabel: string;
    modelApiPrefix: string;
    defaultModelId: string;
    suggestedModels: string[];
    defaultBaseUrl: string;
    defaultApiKeyEnvVar: string;
    description: string;
  }
> = {
  'google-cloud': {
    label: 'Google Cloud Vertex (Official)',
    shortLabel: 'Google Cloud',
    modelApiPrefix: 'google-cloud/',
    defaultModelId: 'google-cloud/claude-opus-5-5',
    suggestedModels: [
      'google-cloud/claude-opus-5-5',
      'google-cloud/gemini-3.8-flash',
      'google-cloud/gemini-4-argon',
      'google-cloud/gpt-oss-120b',
      'google-cloud/gemma-4-26b',
    ],
    defaultBaseUrl: 'http://127.0.0.1:4000',
    defaultApiKeyEnvVar: 'ANTHROPIC_API_KEY',
    description:
      'Official evaluation route. Free on the Kaggle/PLE evaluation server; locally billed to your Vertex AI project via kit/model_proxy/start.sh.',
  },
  'nvidia-nim': {
    label: 'NVIDIA NIM (Commercial Key)',
    shortLabel: 'NVIDIA NIM',
    modelApiPrefix: 'openai-compatible/',
    defaultModelId: 'openai-compatible/nvidia/nemotron-3-ultra-550b-a55b',
    suggestedModels: [
      'openai-compatible/nvidia/nemotron-3-ultra-550b-a55b',
      'openai-compatible/nvidia/nemotron-3.5-super-vl-120b-a12b',
      'openai-compatible/nvidia/nemotron-3.5-lightning-30b-a3b',
    ],
    defaultBaseUrl: 'https://integrate.api.nvidia.com/v1',
    defaultApiKeyEnvVar: 'NVIDIA_API_KEY',
    description:
      'OpenAI-compatible commercial endpoint. Requires your own API key via Kaggle Secrets or a private repo .env; confirm Stage 2 eligibility in docs/models.md.',
  },
  'local-llamacpp': {
    label: 'Local llama.cpp / vLLM',
    shortLabel: 'Local Server',
    modelApiPrefix: 'openai-compatible/',
    defaultModelId: 'openai-compatible/gemma4-26b-a4b',
    suggestedModels: [
      'openai-compatible/gemma4-26b-a4b',
      'openai-compatible/inkling-2-mini',
      'openai-compatible/qwen2.5-coder-32b-instruct',
    ],
    defaultBaseUrl: 'http://127.0.0.1:8080/v1',
    defaultApiKeyEnvVar: 'MODEL_API_KEY',
    description:
      'Self-hosted llama-server (--jinja, Q4 weights, q4_0 KV cache, --cpu-moe). Runs via host.docker.internal for local Docker eval or cloudflared on Kaggle Pattern A.',
  },
};

export const WORKBENCH_PRESETS: Array<{
  id: string;
  label: string;
  subtitle: string;
  patch: Partial<SubmissionConfig>;
}> = [
  {
    id: 'custom-openai-gpt-oss',
    label: 'Custom OpenAI (gpt-oss 120B)',
    subtitle: 'ple/custom-openai · 90k compact · MCP auto',
    patch: {
      name: 'custom-openai',
      architecture: 'custom-openai',
      providerRoute: 'google-cloud',
      executionPattern: 'docker-host',
      modelId: 'google-cloud/gpt-oss-120b',
      baseUrl: 'http://127.0.0.1:4000',
      apiKeyEnvVar: 'MODEL_API_KEY',
      enablePromptCaching: false,
      omitSamplingParams: false,
      maxTokens: 32000,
      thinkingLevel: 'high',
      includeDotEnv: false,
    },
  },
  {
    id: 'official-claude',
    label: 'Official Claude Opus 5.5',
    subtitle: 'Modular Python · Docker Host · Vertex Proxy',
    patch: {
      architecture: 'modular-python',
      providerRoute: 'google-cloud',
      executionPattern: 'docker-host',
      modelId: 'google-cloud/claude-opus-5-5',
      baseUrl: 'http://127.0.0.1:4000',
      apiKeyEnvVar: 'ANTHROPIC_API_KEY',
      enablePromptCaching: true,
      omitSamplingParams: true,
      maxTokens: 32000,
      thinkingLevel: 'high',
      includeDotEnv: false,
    },
  },
  {
    id: 'llamacpp-gemma4',
    label: 'Gemma 4 26B-A4B (llama.cpp)',
    subtitle: 'Q4 + q4_0 KV · 131k ctx · --cpu-moe',
    patch: {
      architecture: 'modular-python',
      providerRoute: 'local-llamacpp',
      executionPattern: 'docker-host',
      modelId: 'openai-compatible/gemma4-26b-a4b',
      baseUrl: 'http://127.0.0.1:8080/v1',
      apiKeyEnvVar: 'MODEL_API_KEY',
      enablePromptCaching: false,
      omitSamplingParams: false,
      maxTokens: 16384,
      llamaTopology: 'local-docker',
      llamaModelSource: 'hf',
      llamaHfRepo: 'ggml-org/gemma-4-26B-A4B-it-GGUF:Q4_K_M',
      llamaGgufPath: './models/gemma-4-26B-A4B-it-Q4_K_M.gguf',
      llamaContextSize: 131072,
      llamaGpuLayers: 99,
      llamaCpuMoe: true,
      llamaNCpuMoe: null,
      llamaKvCacheType: 'q4_0',
      llamaFlashAttn: true,
      llamaJinja: true,
      includeDotEnv: false,
    },
  },
  {
    id: 'llamacpp-inkling',
    label: 'Inkling-2-Mini (llama.cpp)',
    subtitle: 'Q4 + q4_0 KV · 262k ctx (1M max)',
    patch: {
      architecture: 'modular-python',
      providerRoute: 'local-llamacpp',
      executionPattern: 'kaggle-pattern-a',
      modelId: 'openai-compatible/inkling-2-mini',
      baseUrl: 'http://127.0.0.1:8080/v1',
      apiKeyEnvVar: 'MODEL_API_KEY',
      enablePromptCaching: false,
      omitSamplingParams: false,
      maxTokens: 16384,
      llamaTopology: 'kaggle-tunnel',
      llamaModelSource: 'hf',
      llamaHfRepo: 'inkling/inkling-2-mini-GGUF:Q4_K_M',
      llamaGgufPath: './models/inkling-2-mini-Q4_K_M.gguf',
      llamaContextSize: 262144,
      llamaGpuLayers: 99,
      llamaCpuMoe: false,
      llamaNCpuMoe: null,
      llamaKvCacheType: 'q4_0',
      llamaFlashAttn: true,
      llamaJinja: true,
      includeDotEnv: false,
    },
  },
  {
    id: 'pc-vm-docker-mcp',
    label: 'PC Linux VM (Docker + MCP)',
    subtitle: 'Ubuntu/WSL2 · Docker + Streamable HTTP MCP',
    patch: {
      architecture: 'custom-openai',
      providerRoute: 'nvidia-nim',
      executionPattern: 'pc-vm-mcp',
      modelId: 'openai-compatible/nvidia/nemotron-3-ultra-550b-a55b',
      baseUrl: 'https://integrate.api.nvidia.com/v1',
      apiKeyEnvVar: 'NVIDIA_API_KEY',
      vmUseDocker: true,
      vmMcpServers: [
        {
          id: 'vm-local-mcp',
          name: 'vm-tools',
          url: 'http://127.0.0.1:8000/mcp/',
          enabled: true,
        },
      ],
      enablePromptCaching: false,
      omitSamplingParams: false,
      maxTokens: 16384,
      includeDotEnv: false,
    },
  },
  {
    id: 'kaggle-pattern-b-nim',
    label: 'Kaggle Notebook (Pattern B)',
    subtitle: 'No-Docker Mock Eval · NVIDIA NIM via Secrets',
    patch: {
      architecture: 'modular-python',
      providerRoute: 'nvidia-nim',
      executionPattern: 'kaggle-pattern-b',
      modelId: 'openai-compatible/nvidia/nemotron-3-ultra-550b-a55b',
      baseUrl: 'https://integrate.api.nvidia.com/v1',
      apiKeyEnvVar: 'NVIDIA_API_KEY',
      enablePromptCaching: false,
      omitSamplingParams: false,
      maxTokens: 16384,
      includeDotEnv: false,
    },
  },
];

export const DEFAULT_CONFIG: SubmissionConfig = {
  name: 'ple-agent-v1',
  architecture: 'modular-python',
  providerRoute: 'google-cloud',
  executionPattern: 'docker-host',
  modelId: 'google-cloud/claude-opus-5-5',
  baseUrl: 'http://127.0.0.1:4000',
  apiKeyEnvVar: 'ANTHROPIC_API_KEY',
  vertexProject: 'your-gcp-project-id',
  modelProxyUrl: 'http://127.0.0.1:4000',
  thinkingLevel: 'high',
  maxTokens: 32000,
  enablePromptCaching: true,
  omitSamplingParams: true,
  streamResponses: true,
  retryMaxAttempts: 5,
  agentTimeoutSec: 21600,
  execTimeoutSec: 120,
  mcpSummaryLimitKb: 64,
  maxWriteChunkMb: 10,
  includeDotEnv: false,
  privateRepoConfirmed: false,
  localTunnelUrl: 'https://your-quick-tunnel.trycloudflare.com/v1',
  vmUseDocker: true,
  vmMcpServers: [
    {
      id: 'vm-local-mcp',
      name: 'vm-tools',
      url: 'http://127.0.0.1:8000/mcp/',
      enabled: false,
    },
  ],
  llamaContextSize: 131072,
  llamaTopology: 'local-docker',
  llamaModelSource: 'hf',
  llamaHfRepo: 'ggml-org/gemma-4-26B-A4B-it-GGUF:Q4_K_M',
  llamaGgufPath: './models/gemma-4-26B-A4B-it-Q4_K_M.gguf',
  llamaGpuLayers: 99,
  llamaCpuMoe: true,
  llamaNCpuMoe: null,
  llamaKvCacheType: 'q4_0',
  llamaFlashAttn: true,
  llamaJinja: true,
  harnessNote: DEFAULT_HARNESS_NOTE,
  systemPrompt: DEFAULT_SYSTEM_PROMPT,
};
