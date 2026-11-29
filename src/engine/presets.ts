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
      'google-cloud/claude-sonnet-5-0',
      'google-cloud/gemini-3-pro',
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
    defaultModelId: 'openai-compatible/qwen2.5-coder-32b-instruct',
    suggestedModels: [
      'openai-compatible/qwen2.5-coder-32b-instruct',
      'openai-compatible/deepseek-r1-distill-qwen-32b',
      'openai-compatible/llama-3.3-70b-instruct',
    ],
    defaultBaseUrl: 'http://127.0.0.1:8000/v1',
    defaultApiKeyEnvVar: 'MODEL_API_KEY',
    description:
      'Self-hosted OpenAI-compatible server (--jinja enabled for tool calls). Ideal for protocol debugging or Kaggle GPU Pattern A + tunnel dev runs.',
  },
};

export const WORKBENCH_PRESETS: Array<{
  id: string;
  label: string;
  subtitle: string;
  patch: Partial<SubmissionConfig>;
}> = [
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
  {
    id: 'kaggle-pattern-a-gpu',
    label: 'Kaggle GPU + Tunnel (Pattern A)',
    subtitle: 'Kaggle vLLM/llama.cpp · Docker Host Orchestrator',
    patch: {
      architecture: 'modular-python',
      providerRoute: 'local-llamacpp',
      executionPattern: 'kaggle-pattern-a',
      modelId: 'openai-compatible/qwen2.5-coder-32b-instruct',
      baseUrl: 'http://127.0.0.1:8000/v1',
      apiKeyEnvVar: 'MODEL_API_KEY',
      enablePromptCaching: false,
      omitSamplingParams: false,
      maxTokens: 16384,
      llamaContextSize: 65536,
      includeDotEnv: false,
    },
  },
  {
    id: 'pi-template',
    label: 'Official Pi Template',
    subtitle: 'submission-template clone · NOTE / THINKING tweaks',
    patch: {
      architecture: 'pi-template',
      providerRoute: 'google-cloud',
      executionPattern: 'docker-host',
      modelId: 'google-cloud/claude-opus-5-5',
      baseUrl: 'http://127.0.0.1:4000',
      apiKeyEnvVar: 'ANTHROPIC_API_KEY',
      enablePromptCaching: true,
      omitSamplingParams: true,
      maxTokens: 32000,
      thinkingLevel: 'high',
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
  llamaContextSize: 65536,
  harnessNote: DEFAULT_HARNESS_NOTE,
  systemPrompt: DEFAULT_SYSTEM_PROMPT,
};
