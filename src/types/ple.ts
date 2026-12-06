export type WorkbenchView = 'configurator' | 'explorer' | 'runbook' | 'dev-lab';

export type DevLabSubTab = 'tasks' | 'nim-test' | 'protocol';

export type HarnessArchitecture = 'custom-openai' | 'modular-python' | 'pi-template';

export type ProviderRoute = 'google-cloud' | 'nvidia-nim' | 'local-llamacpp';

export type ExecutionPattern = 'docker-host' | 'pc-vm-mcp' | 'kaggle-pattern-a' | 'kaggle-pattern-b';

export interface VmMcpServerConfig {
  id: string;
  name: string;
  url: string;
  enabled: boolean;
}

export type ThinkingLevel = 'high' | 'medium' | 'low';

export type LlamaTopology = 'local-docker' | 'kaggle-tunnel';

export type LlamaModelSource = 'hf' | 'local-gguf';

export type LlamaKvCacheType = 'q4_0' | 'q8_0' | 'f16';

export interface SubmissionConfig {
  name: string;
  architecture: HarnessArchitecture;
  providerRoute: ProviderRoute;
  executionPattern: ExecutionPattern;
  modelId: string;
  baseUrl: string;
  apiKeyEnvVar: string;
  vertexProject: string;
  modelProxyUrl: string;
  thinkingLevel: ThinkingLevel;
  maxTokens: number;
  enablePromptCaching: boolean;
  omitSamplingParams: boolean;
  streamResponses: boolean;
  retryMaxAttempts: number;
  agentTimeoutSec: number;
  execTimeoutSec: number;
  mcpSummaryLimitKb: number;
  maxWriteChunkMb: number;
  includeDotEnv: boolean;
  privateRepoConfirmed: boolean;
  localTunnelUrl: string;
  vmUseDocker: boolean;
  vmMcpServers: VmMcpServerConfig[];
  llamaContextSize: number;
  llamaTopology: LlamaTopology;
  llamaModelSource: LlamaModelSource;
  llamaHfRepo: string;
  llamaGgufPath: string;
  llamaGpuLayers: number;
  llamaCpuMoe: boolean;
  llamaNCpuMoe: number | null;
  llamaKvCacheType: LlamaKvCacheType;
  llamaFlashAttn: boolean;
  llamaJinja: boolean;
  harnessNote: string;
  systemPrompt: string;
}

export type FileZone = 'submission' | 'external';

export interface GeneratedFile {
  id: string;
  zone: FileZone;
  path: string;
  language: 'yaml' | 'python' | 'markdown' | 'bash' | 'typescript' | 'json' | 'text';
  purpose: string;
  content: string;
  editableField?: 'systemPrompt' | 'harnessNote';
}

export type AuditSeverity = 'pass' | 'warn' | 'fail';

export type RuleSource = 'kit validate' | 'kit check' | 'kit artifacts' | 'kaggle';

export interface AuditFinding {
  id: string;
  severity: AuditSeverity;
  ruleSource: RuleSource;
  title: string;
  detail: string;
  remediation: string;
  focusSection?: string;
}

export interface RunbookStep {
  id: string;
  phase: string;
  title: string;
  summary: string;
  command?: string;
  notes?: string;
  critical?: boolean;
}

export type ProtocolScenarioId = 'standard-run' | 'graceful-cancel' | 'timeout-guard';

export interface ProtocolFrame {
  id: string;
  stepIndex: number;
  timestampOffsetSec: number;
  direction: 'orchestrator->harness' | 'harness->orchestrator';
  msgType: 'task' | 'exec' | 'read_file' | 'write_file' | 'http' | 'result' | 'usage' | 'log' | 'cancel' | 'done';
  title: string;
  summary: string;
  payload: Record<string, unknown>;
  byteNote?: string;
}

export type DevTaskStatus = 'untested' | 'usable' | 'missing' | 'failed';

export type FailureCategory =
  | 'None'
  | 'Drawing Callout'
  | 'Code Clause'
  | 'Unit Error'
  | 'Stopped Early'
  | 'Solver Setup'
  | 'Other';

export interface DevTaskRecord {
  id: string;
  domain: 'Structural' | 'Mechanical' | 'Electrical' | 'Civil' | 'Thermal' | 'General';
  title: string;
  checksum?: string;
  status: DevTaskStatus;
  score: number | null;
  gradingStatus?: 'graded' | 'provisional' | 'docker-required' | 'ungraded';
  gradingDetail?: string;
  tokensUsed: number | null;
  runtimeSec: number | null;
  deliverableCount: number;
  finalMessagePreview: string;
  failureCategory: FailureCategory;
  source: 'catalog' | 'github' | 'imported-artifacts' | 'nim-live';
}
