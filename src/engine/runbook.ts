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
  } else if (config.executionPattern === 'pc-vm-mcp') {
    const enabledMcps = (config.vmMcpServers || []).filter((s) => s.enabled && s.name && s.url);
    const mcpEnvJson = JSON.stringify(enabledMcps.map((s) => ({ name: s.name, url: s.url })));
    const modelVal = config.modelId.replace(/^(google-cloud|openai-compatible)\//, '');

    steps.push(
      {
        id: 'vm-1',
        phase: '01. Linux VM & Workbench Setup',
        title: 'Bootstrap Ubuntu / WSL2 VM dependencies and start Workbench (:3000)',
        summary:
          'Checks Node 20+, Python 3.11+, uv, and optional Docker Engine, creates .env from .env.example, and starts the Workbench on port 3000.',
        command: `cp .env.example .env\nbash local_orch/vm_setup.sh`,
        notes: 'Forward TCP port 3000 in VirtualBox/VMware NAT settings to access http://localhost:3000 from your host PC.',
      },
      {
        id: 'vm-2',
        phase: '02. Streamable HTTP MCP Server',
        title: 'Start local VM MCP server (or task MCP container) on http://127.0.0.1:8000/mcp/',
        summary:
          'Runs a zero-dependency Streamable HTTP MCP server exposing vm_workspace_info, unit_convert, and record_mcp_action, or connect your own MCP endpoint in Dev & Eval Lab.',
        command: `python3 local_orch/vm_mcp_server.py`,
        notes: 'Uses Streamable HTTP JSON-RPC (POST /mcp/). If your MCP tool is stdio-only, wrap it with supergateway or mcp-proxy.',
      },
      {
        id: 'vm-3',
        phase: '03. Live Harness + MCP Test',
        title: 'Drive serve.py + mock_eval.py with MCP_SERVERS_JSON inside the VM',
        summary:
          'Passes live MCP server descriptors into the Serve Protocol v1 task frame and verifies end-to-end tool discovery and mcp_call proxying.',
        command: `export PORT=8765 MODEL_BASE_URL="${config.baseUrl}" MODEL_API_KEY="$${config.apiKeyEnvVar}" MODEL_NAME="${modelVal}"\nexport MCP_SERVERS_JSON='${mcpEnvJson}'\n(cd ${repoDir} && python3 serve.py) &\nSERVER_PID=$!\npython3 local_orch/mock_eval.py\nkill $SERVER_PID 2>/dev/null || true`,
      }
    );

    if (config.vmUseDocker) {
      const cliFlags =
        config.providerRoute === 'google-cloud'
          ? ''
          : ` --env-file ../local_orch/local.env --model-base-url "${
              config.providerRoute === 'local-llamacpp' && config.llamaTopology !== 'kaggle-tunnel'
                ? 'http://localhost:8090/v1'
                : config.providerRoute === 'local-llamacpp'
                ? config.localTunnelUrl
                : config.baseUrl
            }"`;
      steps.push({
        id: 'vm-4',
        phase: '04. VM Docker Evaluation',
        title: 'Run kit check, eval/run.py, and kit artifacts inside the VM',
        summary:
          'Uses Docker Engine inside the Linux VM to spin up official task containers, built-in task MCP servers (e.g. OpenProject/Word), and container graders.',
        command: `uv tool install harbor==0.20.0 --with websockets\ngit clone https://github.com/google-research/ple.git && cd ple\nuv run python -m kit check ${repoDir}${cliFlags} --cancel-test\nuv run python eval/run.py ${repoDir}${cliFlags}\nuv run python -m kit artifacts ${repoDir}`,
        critical: true,
      });
    } else {
      steps.push({
        id: 'vm-4-nodocker',
        phase: '04. No-Docker VM Verification',
        title: 'Run Python + WebSocket self-tests and kit validate without Docker',
        summary:
          'Validates submission manifest, tool calls, and live MCP proxying natively in the VM; install Docker Engine before generating official competition artifacts/.',
        command: `python3 tests/test_custom_openai_harness.py\nnode tests/test_protocol_ws.mjs`,
        notes: 'Enable Docker Engine in the VM (or check "Use Docker Engine in VM") when ready to run eval/run.py.',
      });
    }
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
          : 'http://localhost:8090/v1';
      steps.push({
        id: 'll-3',
        phase: '03. Local llama-server + Caddy Auth Gate',
        title: 'Start llama-server + local_orch/Caddyfile (:8090) outside repo',
        summary:
          'Matches docs/local-models.md: Caddy verifies Bearer $MODEL_API_KEY on :8090 and proxies /v1/* to llama-server (--alias, -np 1 --kv-unified, --jinja) without putting keys in submission.yaml.',
        command: `${buildLlamaServerCommand(config)}\n\n# In a second terminal outside ${repoDir}:\ncp ../local_orch/local.env.example ../local_orch/local.env\nset -a && source ../local_orch/local.env && set +a\ncaddy run --config ../local_orch/Caddyfile`,
        notes: `Pass --env-file ../local_orch/local.env --model-base-url ${effectiveUrl} to kit check and eval/run.py.`,
      });
    } else {
      steps.push({
        id: 'oc-3',
        phase: '03. Provider Environment',
        title: 'Create external local.env outside the git repo',
        summary:
          'kit/spec.py reads no API keys from the submission repo; pass provider credentials via --env-file ../local_orch/local.env.',
        command: `cp ../local_orch/local.env.example ../local_orch/local.env\n# Edit ../local_orch/local.env with your ${config.apiKeyEnvVar} (never commit inside ${repoDir})`,
      });
    }

    const cliFlags =
      config.providerRoute === 'google-cloud'
        ? ''
        : ` --env-file ../local_orch/local.env --model-base-url "${
            config.providerRoute === 'local-llamacpp' && config.llamaTopology !== 'kaggle-tunnel'
              ? 'http://localhost:8090/v1'
              : config.providerRoute === 'local-llamacpp'
                ? config.localTunnelUrl
                : config.baseUrl
          }"`;

    steps.push(
      {
        id: 'dk-4',
        phase: '04. Container Check',
        title: 'Run kit check with cancellation verification',
        summary:
          'Builds the linux/amd64 serve container, scans for leaked keys, verifies 0.0.0.0:$PORT binding within 120s, and tests cancel handling.',
        command: `uv run python -m kit check ${repoDir}${cliFlags} --cancel-test`,
      },
      {
        id: 'dk-5',
        phase: '05. Dev Set Evaluation',
        title: 'Run eval/run.py to populate artifacts/',
        summary:
          'Executes every dev task and writes artifacts/ plus manifest.json hashes. Re-run any single failed task with --tasks <id>.',
        command: `uv run python eval/run.py ${repoDir}${cliFlags}`,
        notes: 'Every dev task with missing or unusable artifacts scores 0. For local-model runs, set JUDGE_BASE_URL or MODEL_PROXY_URL if you want a separate LLM judge.',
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
