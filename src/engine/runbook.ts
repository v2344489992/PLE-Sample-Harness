import { RunbookStep, SubmissionConfig } from '../types/ple';
import { buildLlamaServerCommand } from './generator';

export function buildRunbookSteps(config: SubmissionConfig): RunbookStep[] {
  const steps: RunbookStep[] = [];
  const repoDir = `../${config.name || 'my-harness'}`;

  if (config.executionPattern === 'kaggle-pattern-b') {
    steps.push(
      {
        id: 'kb-1',
        phase: '01. Kaggle Notebook Setup',
        title: 'Clone google-research/ple and keep local_orch separate',
        summary:
          'Keep ple, your submission repository, and local_orch/ as sibling folders under /kaggle/working so scratch test scripts never pollute manifest.json hashes.',
        command: `cd /kaggle/working && pip install -q uv websockets httpx pydantic && git clone --depth 1 https://github.com/google-research/ple.git && mkdir -p local_orch/workdir`,
        notes: 'Turn Internet ON in Notebook settings and store any commercial tokens in Kaggle Secrets.',
      },
      {
        id: 'kb-2',
        phase: '02. Schema Validation',
        title: 'Run kit validate without Docker',
        summary:
          'Verify submission.yaml slug rules, model_api formatting, and environment rules directly inside Kaggle.',
        command: `cd /kaggle/working/ple && uv run python -m kit validate ../${config.name}`,
      },
      {
        id: 'kb-3',
        phase: '03. No-Docker Mock Eval',
        title: 'Start serve.py and test tool plumbing with mock_eval.py',
        summary:
          'Launches your WebSocket server and drives exec, read_file, write_file, and usage frames against /kaggle/working/local_orch/workdir.',
        command: `export PORT=8765 MODEL_BASE_URL="${config.baseUrl}" MODEL_API_KEY="$${config.apiKeyEnvVar}" MODEL_NAME="${config.modelId.replace(/^(google-cloud|openai-compatible)\//, '')}"\n(cd /kaggle/working/${config.name} && python3 serve.py) &\nSERVER_PID=$!\npython3 /kaggle/working/local_orch/mock_eval.py\nkill $SERVER_PID 2>/dev/null || true`,
        notes: 'Push commits from /kaggle/working frequently—session resets wipe local disk.',
      },
      {
        id: 'kb-4',
        phase: '04. Mandatory Docker Handoff',
        title: 'Move to a Docker host for kit check, eval/run.py, and artifacts',
        summary:
          'Kaggle Notebooks lack a Docker daemon. Final dev-set artifact generation and Harbor container checks must run on a machine with local Docker.',
        command: `uv tool install harbor==0.20.0 --with websockets\nuv run python -m kit check ${repoDir} --cancel-test\nuv run python eval/run.py ${repoDir}\nuv run python -m kit artifacts ${repoDir}`,
        critical: true,
      }
    );
  } else {
    steps.push(
      {
        id: 'dk-1',
        phase: '01. Prerequisites',
        title: 'Install Harbor 0.20.0 with WebSockets and verify local Docker',
        summary:
          'Ensure Git, Python 3.10+, uv, and a local Docker daemon are running (a remote DOCKER_HOST is rejected by kit check).',
        command: `uv tool install harbor==0.20.0 --with websockets`,
        notes: 'Export HF_TOKEN if the dev-set dataset is still gated/private.',
      },
      {
        id: 'dk-2',
        phase: '02. Clone Evaluator',
        title: 'Clone google-research/ple beside your submission repo',
        summary:
          'Keep your submission directory as a sibling of ple/, never nested inside the evaluator clone.',
        command: `git clone https://github.com/google-research/ple && cd ple`,
      }
    );

    if (config.executionPattern === 'kaggle-pattern-a') {
      const serverCmd =
        config.providerRoute === 'local-llamacpp'
          ? `${buildLlamaServerCommand(config)} &\n./cloudflared tunnel --url http://127.0.0.1:8080`
          : `./cloudflared tunnel --url http://127.0.0.1:8000`;
      steps.push({
        id: 'pa-3',
        phase: '03. Kaggle GPU Model Server',
        title:
          config.providerRoute === 'local-llamacpp'
            ? 'Launch llama-server (Q4 + KV cache) and expose via cloudflared'
            : 'Serve open-weights model on Kaggle GPUs and open a tunnel',
        summary:
          config.providerRoute === 'local-llamacpp'
            ? `Starts llama-server on port 8080 (-c ${config.llamaContextSize.toLocaleString()}, -ctk ${config.llamaKvCacheType} -ctv ${config.llamaKvCacheType}${config.llamaCpuMoe ? ', --cpu-moe' : ''}) and forwards via cloudflared.`
            : 'Run vLLM, SGLang, or llama-server --jinja on Kaggle (2xT4) and expose port 8000 via cloudflared or ngrok.',
        command: serverCmd,
        notes:
          'Copy the printed https://*.trycloudflare.com URL + /v1 into localTunnelUrl, check docs/local-models.md, and switch model_api to google-cloud/* before final Stage 2 commit.',
      });
    } else if (config.providerRoute === 'google-cloud') {
      steps.push({
        id: 'gc-3',
        phase: '03. Local Vertex Proxy',
        title: 'Start kit/model_proxy/start.sh against your Vertex AI project',
        summary:
          'On the official evaluation server google-cloud/* models are free; locally they bill to your Vertex project via the proxy.',
        command: `export VERTEXAI_PROJECT="${config.vertexProject}"\nexport MODEL_PROXY_URL="${config.modelProxyUrl}"\nexport MODEL_PROXY_KEY="local-proxy-secret"\n./kit/model_proxy/start.sh`,
      });
    } else if (config.providerRoute === 'local-llamacpp') {
      const effectiveUrl =
        config.llamaTopology === 'kaggle-tunnel'
          ? config.localTunnelUrl
          : 'http://host.docker.internal:8080/v1';
      steps.push({
        id: 'll-3',
        phase: '03. Local llama-server + Docker Bridge',
        title: 'Start llama-server outside repo and point Docker containers to host',
        summary:
          'Runs Q4 GGUF weights with quantized KV cache on 0.0.0.0:8080 so Harbor Docker containers reach the model via host.docker.internal.',
        command: `${buildLlamaServerCommand(config)}\n\n# In a second terminal on the Docker host:\nexport MODEL_BASE_URL="${effectiveUrl}"\nexport MODEL_API_KEY="dummy-local-key"\nexport MODEL_NAME="${config.modelId.replace(/^openai-compatible\//, '')}"`,
        notes:
          'On Linux Docker Engine, ensure container->host traffic resolves via --add-host=host.docker.internal:host-gateway.',
      });
    } else {
      steps.push({
        id: 'oc-3',
        phase: '03. Provider Environment',
        title: 'Export provider endpoint credentials outside the git repo',
        summary:
          'Keep API keys out of committed harness files unless using a private repo with .env and the ple-submission GitHub App.',
        command: `export MODEL_BASE_URL="${config.baseUrl}"\nexport MODEL_API_KEY="$${config.apiKeyEnvVar}"\nexport MODEL_NAME="${config.modelId.replace(/^openai-compatible\//, '')}"`,
      });
    }

    steps.push(
      {
        id: 'dk-4',
        phase: '04. Container Check',
        title: 'Run kit check with cancellation verification',
        summary:
          'Builds the linux/amd64 serve container, scans for leaked keys, verifies 0.0.0.0:$PORT binding within 120s, and tests cancel handling.',
        command: `uv run python -m kit check ${repoDir} --cancel-test`,
      },
      {
        id: 'dk-5',
        phase: '05. Dev Set Evaluation',
        title: 'Run eval/run.py to populate artifacts/',
        summary:
          'Executes every dev task and writes artifacts/ plus manifest.json hashes. Re-run any single failed task with --tasks <id>.',
        command: `uv run python eval/run.py ${repoDir}`,
        notes: 'Every dev task with missing or unusable artifacts scores 0.',
      },
      {
        id: 'dk-6',
        phase: '06. Artifact Audit',
        title: 'Confirm all dev tasks are usable with zero REFUSED lines',
        summary:
          'Checks artifact completeness, no symlinks, no files over 95 MiB, and valid manifest.json hashes.',
        command: `uv run python -m kit artifacts ${repoDir}`,
        critical: true,
      }
    );
  }

  steps.push({
    id: 'final-commit',
    phase: 'Final Step. Single-Commit Submission',
    title: 'Commit harness + artifacts together, verify, and push',
    summary:
      'Harness files and artifacts/ must live in the exact same commit under your personal GitHub account, keeping total repo history under 1 GiB.',
    command: `git -C ${repoDir} add -A && git -C ${repoDir} commit -m "harness and dev artifacts"\nuv run python -m kit check ${repoDir}`,
    notes: 'Confirm kit check finishes with "ready to submit", then submit the commit SHA on Kaggle.',
    critical: true,
  });

  return steps;
}
