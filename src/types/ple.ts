export type WorkbenchView = 'configurator' | 'explorer' | 'runbook' | 'protocol';

export type HarnessArchitecture = 'modular-python' | 'pi-template';

export type ProviderRoute = 'google-cloud' | 'nvidia-nim' | 'local-llamacpp';

export type ExecutionPattern = 'docker-host' | 'kaggle-pattern-a' | 'kaggle-pattern-b';

export type ThinkingLevel = 'high' | 'medium' | 'low';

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
  llamaContextSize: number;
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
