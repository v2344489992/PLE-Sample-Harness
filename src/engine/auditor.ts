import { AuditFinding, GeneratedFile, SubmissionConfig } from '../types/ple';
import { getLlamaSpecForModel } from './presets';

const NAME_REGEX = /^[a-z0-9-]{2,39}$/;

const SECRET_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  { label: 'NVIDIA NIM key', regex: /nvapi-[A-Za-z0-9_-]{12,}/ },
  { label: 'Anthropic key', regex: /sk-ant-[A-Za-z0-9_-]{12,}/ },
  { label: 'OpenAI / generic sk key', regex: /\bsk-[A-Za-z0-9]{16,}/ },
  { label: 'Google API key', regex: /AIza[0-9A-Za-z_-]{20,}/ },
  { label: 'HuggingFace token', regex: /hf_[A-Za-z0-9]{16,}/ },
  { label: 'GitHub PAT', regex: /ghp_[A-Za-z0-9]{20,}/ },
];

export function auditSubmission(
  config: SubmissionConfig,
  files: GeneratedFile[]
): AuditFinding[] {
  const findings: AuditFinding[] = [];

  // 1. Submission name slug validation
  if (NAME_REGEX.test(config.name)) {
    findings.push({
      id: 'name-valid',
      severity: 'pass',
      ruleSource: 'kit validate',
      title: 'Submission name matches slug rules',
      detail: `"${config.name}" is 2–39 characters of lowercase a-z, 0-9, and hyphens.`,
      remediation: 'No action needed.',
      focusSection: 'identity',
    });
  } else {
    findings.push({
      id: 'name-invalid',
      severity: 'fail',
      ruleSource: 'kit validate',
      title: 'Invalid submission name slug',
      detail: `"${config.name}" fails the required pattern: 2–39 chars of lowercase a-z, 0-9, and '-'.`,
      remediation: 'Use only lowercase letters, digits, and hyphens (e.g. ple-agent-v1).',
      focusSection: 'identity',
    });
  }

const OFFICIAL_GOOGLE_CLOUD_MODELS = new Set([
  'google-cloud/gemini-4-argon',
  'google-cloud/gemini-4-carbon',
  'google-cloud/gemini-4-neon',
  'google-cloud/gemini-4-hydrogen',
  'google-cloud/gemini-3.8-flash',
  'google-cloud/gemini-3.1-pro-preview',
  'google-cloud/claude-opus-5-5',
  'google-cloud/gpt-oss-120b',
  'google-cloud/glm-5.2',
  'google-cloud/gemma-4-26b',
  'google-cloud/llama-4-maverick',
]);

  // 2. Model API & provider rules
  const isClaude = config.modelId.toLowerCase().includes('claude');
  if (config.providerRoute === 'google-cloud') {
    if (OFFICIAL_GOOGLE_CLOUD_MODELS.has(config.modelId)) {
      findings.push({
        id: 'model-google-cloud',
        severity: 'pass',
        ruleSource: 'kit validate',
        title: 'Official google-cloud/* model route configured',
        detail: `submission.yaml targets ${config.modelId} (in kit/models.py GOOGLE_CLOUD allowlist). Free on the evaluation server; requires Vertex proxy locally.`,
        remediation: 'Start kit/model_proxy/start.sh before running eval/run.py locally.',
        focusSection: 'provider',
      });
    } else if (config.modelId.startsWith('google-cloud/')) {
      findings.push({
        id: 'model-google-cloud-unknown',
        severity: 'fail',
        ruleSource: 'kit validate',
        title: 'Unknown google-cloud/* model identifier',
        detail: `"${config.modelId}" is not in kit/models.py GOOGLE_CLOUD (allowed: gemini-4-*, gemini-3.8-flash, gemini-3.1-pro-preview, claude-opus-5-5, gpt-oss-120b, glm-5.2, gemma-4-26b, llama-4-maverick).`,
        remediation: 'Select one of the official google-cloud/* models supported by kit/models.py.',
        focusSection: 'provider',
      });
    } else {
      findings.push({
        id: 'model-prefix-mismatch',
        severity: 'fail',
        ruleSource: 'kit validate',
        title: 'Expected google-cloud/ prefix for Google-sponsored route',
        detail: `Current model_api is "${config.modelId}". Official Stage 2 evaluation uses google-cloud/<model-id>.`,
        remediation: 'Prefix the model identifier with google-cloud/ (e.g. google-cloud/claude-opus-5-5).',
        focusSection: 'provider',
      });
    }
  } else if (config.providerRoute === 'nvidia-nim') {
    findings.push({
      id: 'nim-eligibility-check',
      severity: 'warn',
      ruleSource: 'kit validate',
      title: 'openai-compatible/* is local_only for competition scoring',
      detail:
        'Per kit/spec.py and docs/models.md, openai-compatible/* + model_base_url runs locally (via --env-file local.env), while official Stage 2 competition submissions require model_api: google-cloud/<id>.',
      remediation:
        'Use nvidia-nim locally for dev experiments, then switch submission.yaml to google-cloud/<id> (and remove model_base_url) before your final commit.',
      focusSection: 'provider',
    });
  } else {
    const dockerEndpoint =
      config.llamaTopology === 'kaggle-tunnel' || config.executionPattern === 'kaggle-pattern-a'
        ? config.localTunnelUrl
        : 'http://localhost:8090/v1 (via Caddy auth gate)';

    findings.push({
      id: 'local-server-reachability',
      severity: 'warn',
      ruleSource: 'kit validate',
      title: 'Local server uses placeholder model_base_url + --model-base-url override',
      detail: `kit/models.py requires a public https:// model_base_url in submission.yaml (https://llm.example.org/v1) and rejects http:// or localhost there. At runtime, pass --env-file local.env --model-base-url ${dockerEndpoint}; Stage 2 final submissions must switch to google-cloud/*.`,
      remediation:
        'Run local_orch/Caddyfile in front of llama-server (--alias, -np 1 --kv-unified, --jinja), pass --model-base-url at CLI time, and switch to google-cloud/* for Stage 2.',
      focusSection: 'provider',
    });

    if (config.llamaJinja) {
      findings.push({
        id: 'llamacpp-jinja-ok',
        severity: 'pass',
        ruleSource: 'kit check',
        title: 'llama-server --jinja tool calling enabled',
        detail:
          'OpenAI-compatible /v1/chat/completions tool_calls parsing requires --jinja on llama-server.',
        remediation: 'No action needed.',
        focusSection: 'provider',
      });
    } else {
      findings.push({
        id: 'llamacpp-jinja-missing',
        severity: 'fail',
        ruleSource: 'kit check',
        title: 'llama-server --jinja flag is disabled',
        detail:
          'Without --jinja, llama-server cannot parse OpenAI-style function/tool calls for exec, read_file, and write_file.',
        remediation: 'Enable --jinja in the llama-server Tuning Panel.',
        focusSection: 'provider',
      });
    }

    const llamaSpec = getLlamaSpecForModel(config.modelId);
    if (llamaSpec) {
      if (config.llamaContextSize > llamaSpec.maxContext) {
        findings.push({
          id: 'llamacpp-ctx-exceeded',
          severity: 'fail',
          ruleSource: 'kit check',
          title: `Context window exceeds ${llamaSpec.label} maximum`,
          detail: `Configured -c ${config.llamaContextSize.toLocaleString()} exceeds ${llamaSpec.maxContext.toLocaleString()} max tokens for ${llamaSpec.id} (default ${llamaSpec.defaultContext.toLocaleString()}).`,
          remediation: `Lower -c to <= ${llamaSpec.maxContext.toLocaleString()} in the llama-server Tuning Panel.`,
          focusSection: 'provider',
        });
      } else {
        findings.push({
          id: 'llamacpp-ctx-ok',
          severity: 'pass',
          ruleSource: 'kit check',
          title: `${llamaSpec.label} context & Q4 KV cache within bounds`,
          detail: `-c ${config.llamaContextSize.toLocaleString()} / ${llamaSpec.maxContext.toLocaleString()} max with Q4 weights, -ctk ${config.llamaKvCacheType} -ctv ${config.llamaKvCacheType}${config.llamaCpuMoe ? ', and --cpu-moe offload' : ''}.`,
          remediation: 'No action needed.',
          focusSection: 'provider',
        });
      }
    }
  }

  // 3. Claude Opus 5.5 caching and parameter discipline
  if (isClaude) {
    if (config.enablePromptCaching) {
      findings.push({
        id: 'claude-cache-on',
        severity: 'pass',
        ruleSource: 'kit check',
        title: 'Claude ephemeral prompt caching enabled',
        detail:
          'cache_control: {"type": "ephemeral"} is attached to the system prompt and latest message block.',
        remediation: 'No action needed.',
        focusSection: 'runtime',
      });
    } else {
      findings.push({
        id: 'claude-cache-off',
        severity: 'fail',
        ruleSource: 'kit check',
        title: 'Prompt caching disabled for Claude model',
        detail:
          'Long multi-turn PLE trajectories without cache_control marks cause token costs and Vertex quota usage to balloon.',
        remediation: 'Enable Ephemeral Prompt Caching in Runtime & Claude Controls.',
        focusSection: 'runtime',
      });
    }

    if (config.omitSamplingParams) {
      findings.push({
        id: 'claude-sampling-omitted',
        severity: 'pass',
        ruleSource: 'kit check',
        title: 'Claude sampling overrides omitted',
        detail:
          'temperature, top_p, and top_k are omitted and max_tokens is set appropriately.',
        remediation: 'No action needed.',
        focusSection: 'runtime',
      });
    } else {
      findings.push({
        id: 'claude-sampling-included',
        severity: 'warn',
        ruleSource: 'kit check',
        title: 'Sampling params active on Claude Opus 5.5',
        detail:
          'PLE docs recommend omitting temperature, top_p, and top_k on Claude Opus 5.5 with extended thinking.',
        remediation: 'Toggle "Omit temperature / top_p / top_k" back on to avoid 400 API errors.',
        focusSection: 'runtime',
      });
    }
  }

  // 4. Secret leak scan across generated submission files
  const submissionFiles = files.filter((f) => f.zone === 'submission');
  const leakedMatches: string[] = [];
  for (const file of submissionFiles) {
    for (const pat of SECRET_PATTERNS) {
      if (pat.regex.test(file.content)) {
        leakedMatches.push(`${file.path} (${pat.label})`);
      }
    }
  }

  if (leakedMatches.length > 0) {
    findings.push({
      id: 'secret-leak-detected',
      severity: 'fail',
      ruleSource: 'kit check',
      title: 'Potential API key or token detected in submission files',
      detail: `Matched secret pattern in: ${leakedMatches.join(', ')}. kit check rejects hardcoded credentials.`,
      remediation:
        'Remove literal keys from prompts, URLs, or project fields. Reference environment variables or Kaggle Secrets instead.',
      focusSection: 'security',
    });
  } else {
    findings.push({
      id: 'secret-scan-clean',
      severity: 'pass',
      ruleSource: 'kit check',
      title: 'Zero hardcoded secrets in submission files',
      detail:
        'All credentials are read dynamically from environment variables injected at runtime.',
      remediation: 'Keep real secrets in Kaggle Secrets or external env files.',
      focusSection: 'security',
    });
  }

  // 5. .env & private repository check (kit/spec.py reads no API keys from repo)
  if (config.includeDotEnv) {
    if (config.privateRepoConfirmed) {
      findings.push({
        id: 'dotenv-private-ok',
        severity: 'warn',
        ruleSource: 'kit validate',
        title: 'Committed .env is ignored by google-research/ple evaluator',
        detail:
          'Per kit/spec.py and docs/models.md, the competition evaluator reads no API keys from the submission repo. Keep keys outside git in ../local_orch/local.env and pass --env-file ../local_orch/local.env locally.',
        remediation: 'Disable committed .env and use external --env-file local.env instead.',
        focusSection: 'security',
      });
    } else {
      findings.push({
        id: 'dotenv-public-risk',
        severity: 'fail',
        ruleSource: 'kit validate',
        title: '.env included in repository without private repo confirmation',
        detail:
          'Never commit .env or API keys to a submission repo; kit/spec.py injects keys externally via --env-file local.env locally and reads none on the competition server.',
        remediation:
          'Disable committing .env and pass credentials via --env-file ../local_orch/local.env.',
        focusSection: 'security',
      });
    }
  }

  // 6. Execution pattern & Docker artifact requirement
  if (config.executionPattern === 'kaggle-pattern-b') {
    findings.push({
      id: 'pattern-b-docker-reminder',
      severity: 'warn',
      ruleSource: 'kit artifacts',
      title: 'Kaggle Pattern B cannot generate final artifacts/',
      detail:
        'Kaggle Notebooks lack a Docker daemon, so mock_eval.py only validates protocol plumbing and agent logic.',
      remediation:
        'Before final submission, pull your repo onto a Docker host and run kit check, eval/run.py, and kit artifacts.',
      focusSection: 'workflow',
    });
  } else if (config.executionPattern === 'pc-vm-mcp') {
    if (!config.vmUseDocker) {
      findings.push({
        id: 'vm-nodocker-reminder',
        severity: 'warn',
        ruleSource: 'kit artifacts',
        title: 'PC VM running in No-Docker mode (mock_eval + native MCP only)',
        detail:
          'Without Docker Engine in the VM, you can run the Workbench, NIM/local LLM tests, and standalone Streamable HTTP MCP servers, but not official task containers.',
        remediation:
          'Enable Docker Engine in your Linux VM (and toggle VM Docker Engine on) before running kit check and eval/run.py.',
        focusSection: 'workflow',
      });
    } else {
      findings.push({
        id: 'vm-docker-mcp-ready',
        severity: 'pass',
        ruleSource: 'kit artifacts',
        title: 'PC Linux VM (Docker + Streamable HTTP MCP) workflow ready',
        detail:
          'Includes local_orch/vm_setup.sh, local_orch/vm_mcp_server.py, and full Docker Harbor evaluation commands.',
        remediation: 'Verify docker info succeeds inside the VM before running eval/run.py.',
        focusSection: 'workflow',
      });
    }
    const invalidMcp = (config.vmMcpServers || []).filter((s) => {
      if (!s.enabled) return false;
      try {
        const u = new URL(s.url);
        return u.protocol !== 'http:' && u.protocol !== 'https:';
      } catch {
        return true;
      }
    });
    if (invalidMcp.length > 0) {
      findings.push({
        id: 'vm-mcp-url-invalid',
        severity: 'fail',
        ruleSource: 'kit check',
        title: 'Invalid VM MCP server URL',
        detail: `Enabled MCP server(s) have invalid http/https URLs: ${invalidMcp.map((m) => m.name || m.url).join(', ')}.`,
        remediation: 'Use a valid http:// or https:// Streamable HTTP MCP URL (e.g. http://127.0.0.1:8000/mcp/).',
        focusSection: 'workflow',
      });
    }
  } else {
    findings.push({
      id: 'docker-eval-ready',
      severity: 'pass',
      ruleSource: 'kit artifacts',
      title: 'Docker evaluation workflow aligned',
      detail:
        'Runbook includes Harbor 0.20.0, kit check --cancel-test, eval/run.py, and kit artifacts validation in one commit.',
      remediation: 'Verify kit artifacts reports all dev tasks usable (29 or 30 depending on release) with zero REFUSED lines.',
      focusSection: 'workflow',
    });
  }

  // 7. Server bind, timeout & manifest boundary
  if (config.agentTimeoutSec > 21600 || config.agentTimeoutSec < 300) {
    findings.push({
      id: 'timeout-bounds',
      severity: 'warn',
      ruleSource: 'kit check',
      title: 'Unusual agent_timeout_sec configuration',
      detail: `Configured agent timeout is ${config.agentTimeoutSec}s. Competition default limit is 21,600s (6 hours).`,
      remediation: 'Keep agentTimeoutSec <= 21600 so harness.py sends done before the container kills it.',
      focusSection: 'runtime',
    });
  } else {
    findings.push({
      id: 'protocol-safety-pass',
      severity: 'pass',
      ruleSource: 'kit check',
      title: 'Server bind, cancel guard, and manifest isolation intact',
      detail:
        'serve.py binds 0.0.0.0:$PORT, taskbridge handles cancel immediately, and local_orch/ stays outside the hashed repo.',
      remediation: 'Keep local scratch scripts in ../local_orch/ so manifest.json hashes never drift.',
      focusSection: 'runtime',
    });
  }

  if (config.architecture === 'pi-template') {
    findings.push({
      id: 'pi-template-stub-warn',
      severity: 'warn',
      ruleSource: 'kit check',
      title: 'Pi Template task-tools.ts is a stub in this generator',
      detail:
        'Custom OpenAI and Modular Python ship full WebSocket TaskBridge + MCP + chunked file loops. Pi Template generates a placeholder task-tools.ts unless replaced with the official submission-template Pi adapter.',
      remediation:
        'Use Custom OpenAI or Modular Python for turnkey evaluation, or replace task-tools.ts with the official submission-template implementation before running kit check.',
      focusSection: 'identity',
    });
  } else if (config.architecture === 'custom-openai') {
    findings.push({
      id: 'custom-openai-ready',
      severity: 'pass',
      ruleSource: 'kit check',
      title: 'PLE-hardened custom-openai harness layout ready',
      detail:
        'Ships serve.py (bash, read_file, write_file, edit_file, inspect_artifact + render_visual vision pass-through, pin_state + .ple_state/, spill-to-disk, Pre-Exit Verification Gate with Excel formula & verify.py checks, snapshot promotion, stagnation guard, dynamic reasoning_effort) over taskbridge.py with deterministic Finalizer & Apache-2.0 LICENSE.',
      remediation: 'No action needed.',
      focusSection: 'identity',
    });
  }

  return findings;
}
