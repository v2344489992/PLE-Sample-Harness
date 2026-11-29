import { ProtocolFrame, ProtocolScenarioId, SubmissionConfig } from '../types/ple';

export function buildProtocolScenario(
  scenarioId: ProtocolScenarioId,
  config: SubmissionConfig
): ProtocolFrame[] {
  const modelClean = config.modelId.replace(/^(google-cloud|openai-compatible)\//, '');

  const baseFrames: ProtocolFrame[] = [
    {
      id: 'f-task',
      stepIndex: 0,
      timestampOffsetSec: 0,
      direction: 'orchestrator->harness',
      msgType: 'task',
      title: 'Task Handshake & Limits',
      summary: `Harbor sends instruction, workdir, ${config.agentTimeoutSec}s timeout budget, and attached MCP servers immediately after WebSocket connect.`,
      payload: {
        type: 'task',
        protocol: 1,
        session: 'dev-beam-buckling-04',
        instruction:
          'Analyze bracket_load.step and spec.xlsx in /app, run FEA verification, and write /app/deliverables/stress_report.json and /app/deliverables/mesh_summary.csv.',
        workdir: '/app',
        limits: {
          agent_timeout_sec: config.agentTimeoutSec,
          exec_timeout_sec: config.execTimeoutSec,
          max_output_bytes: 100000,
          max_write_bytes: 10000000,
        },
        mcp_servers: [
          { name: 'cad-inspector', url: 'http://127.0.0.1:9001/mcp' },
          { name: 'spreadsheet-engine', url: 'http://127.0.0.1:9002/mcp' },
        ],
      },
    },
    {
      id: 'f-mcp-list',
      stepIndex: 1,
      timestampOffsetSec: 2,
      direction: 'harness->orchestrator',
      msgType: 'http',
      title: 'MCP Discovery (Streamable HTTP tools/list)',
      summary: 'tools/mcp.py sends initialize + notifications/initialized + tools/list via bridge.http(url=...) before the first model turn.',
      payload: {
        type: 'http',
        id: 'req-001',
        url: 'http://127.0.0.1:9001/mcp',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          'Mcp-Session-Id': 'sess-9a41f',
          'MCP-Protocol-Version': '2025-03-26',
        },
        body_b64: 'eyJqc29ucnBjIjoiMi4wIiwiaWQiOjIsIm1ldGhvZCI6InRvb2xzL2xpc3QiLCJwYXJhbXMiOnt9fQ==',
        timeout_sec: 120,
      },
    },
    {
      id: 'f-mcp-res',
      stepIndex: 2,
      timestampOffsetSec: 3,
      direction: 'orchestrator->harness',
      msgType: 'result',
      title: 'Large MCP Schema Summarized',
      summary: `542 KB raw tools/list body_b64 is decoded & compressed by tools/mcp.py to under ${config.mcpSummaryLimitKb} KB before entering LLM context.`,
      byteNote: `542 KB raw -> ${Math.min(18, config.mcpSummaryLimitKb)} KB summary`,
      payload: {
        type: 'result',
        id: 'req-001',
        ok: true,
        status: 200,
        headers: { 'content-type': 'application/json' },
        body_b64: 'eyJqc29ucnBjIjoiMi4wIiwiaWQiOjIsInJlc3VsdCI6eyJ0b29scyI6Wy4uLl19fQ==',
        truncated: false,
      },
    },
    {
      id: 'f-exec',
      stepIndex: 3,
      timestampOffsetSec: 8,
      direction: 'harness->orchestrator',
      msgType: 'exec',
      title: 'Stateless Shell Inspection',
      summary: 'Runs bash -c with explicit path chaining because cd and env vars do not persist between exec requests.',
      payload: {
        type: 'exec',
        id: 'req-002',
        command: 'cd /app && ls -la && python3 -c "import openpyxl; print(openpyxl.__version__)"',
        timeout_sec: config.execTimeoutSec,
      },
    },
    {
      id: 'f-exec-res',
      stepIndex: 4,
      timestampOffsetSec: 10,
      direction: 'orchestrator->harness',
      msgType: 'result',
      title: 'Exec Output Returned',
      summary: 'Returns exit_code=0 and stdout/stderr capped at 100 KB.',
      payload: {
        type: 'result',
        id: 'req-002',
        exit_code: 0,
        output: 'total 2480\n-rw-r--r-- 1 root root 184210 bracket_load.step\n-rw-r--r-- 1 root root 41900 spec.xlsx\n3.1.5',
        truncated: false,
        timed_out: false,
      },
    },
  ];

  if (scenarioId === 'graceful-cancel') {
    return [
      ...baseFrames,
      {
        id: 'f-usage-1',
        stepIndex: 5,
        timestampOffsetSec: 18,
        direction: 'harness->orchestrator',
        msgType: 'usage',
        title: 'Model Turn Usage Emitted',
        summary: config.enablePromptCaching
          ? 'Reports input, output, and ephemeral cache_read_tokens after model call.'
          : 'Reports input and output tokens after model call.',
        payload: {
          type: 'usage',
          model: modelClean,
          input_tokens: 14820,
          output_tokens: 940,
          cache_read_tokens: config.enablePromptCaching ? 11200 : 0,
        },
      },
      {
        id: 'f-cancel',
        stepIndex: 6,
        timestampOffsetSec: 21,
        direction: 'orchestrator->harness',
        msgType: 'cancel',
        title: 'Orchestrator Sends Cancel',
        summary: 'kit check --cancel-test or user abort triggers {"type": "cancel"} while agent is active.',
        payload: {
          type: 'cancel',
          reason: 'cancel_test_verification',
        },
      },
      {
        id: 'f-done-cancel',
        stepIndex: 7,
        timestampOffsetSec: 22,
        direction: 'harness->orchestrator',
        msgType: 'done',
        title: 'Immediate Done Response',
        summary: 'TaskBridge aborts in-flight LLM retries and sends done immediately.',
        payload: {
          type: 'done',
          final_message: 'Session cancelled cleanly. Deliverables written so far: none yet.',
        },
      },
    ];
  }

  if (scenarioId === 'timeout-guard') {
    const nearLimit = Math.max(60, config.agentTimeoutSec - 85);
    return [
      ...baseFrames,
      {
        id: 'f-log-guard',
        stepIndex: 5,
        timestampOffsetSec: nearLimit,
        direction: 'harness->orchestrator',
        msgType: 'log',
        title: 'Wall-Clock Reserve Triggered',
        summary: `Elapsed ${nearLimit}s approaches ${config.agentTimeoutSec}s limit (90s reserve); harness stops starting new turns.`,
        payload: {
          type: 'log',
          text: `Approaching timeout (${nearLimit}.0s/${config.agentTimeoutSec}s); requesting final summary.`,
        },
      },
      {
        id: 'f-write-guard',
        stepIndex: 6,
        timestampOffsetSec: nearLimit + 3,
        direction: 'harness->orchestrator',
        msgType: 'write_file',
        title: 'Flush Early Deliverable',
        summary: 'Saves verified baseline JSON deliverable before container kills the process.',
        payload: {
          type: 'write_file',
          id: 'req-003',
          path: '/app/deliverables/stress_report.json',
          content_b64: 'eyJ2b25fbWlzZXNfbWF4X21wYSI6IDE4NC42LCAic2FmZXR5X2ZhY3RvciI6IDIuMTF9',
          append: false,
        },
      },
      {
        id: 'f-done-guard',
        stepIndex: 7,
        timestampOffsetSec: nearLimit + 4,
        direction: 'harness->orchestrator',
        msgType: 'done',
        title: 'Done Sent Before Timeout',
        summary: 'Concise final_message names exact deliverable paths for rubric judges.',
        payload: {
          type: 'done',
          final_message: 'Completed baseline FEA verification prior to timeout. Deliverable: /app/deliverables/stress_report.json.',
        },
      },
    ];
  }

  // standard-run
  return [
    ...baseFrames,
    {
      id: 'f-usage-std',
      stepIndex: 5,
      timestampOffsetSec: 22,
      direction: 'harness->orchestrator',
      msgType: 'usage',
      title: 'Model Call Usage Logged',
      summary: config.enablePromptCaching
        ? 'Ephemeral cache_control hits reduce repeated system/history token billing.'
        : 'Emits token usage frame after completion.',
      payload: {
        type: 'usage',
        model: modelClean,
        input_tokens: 18400,
        output_tokens: 1620,
        cache_read_tokens: config.enablePromptCaching ? 14900 : 0,
      },
    },
    {
      id: 'f-write-1',
      stepIndex: 6,
      timestampOffsetSec: 34,
      direction: 'harness->orchestrator',
      msgType: 'write_file',
      title: 'Chunk 1 of Large Deliverable (>10 MB)',
      summary: `tools/files.py splits a 14.2 MB mesh CSV into ${config.maxWriteChunkMb} MB base64 chunks; chunk 1 sets append: false.`,
      byteNote: `Chunk 1/2 · ${config.maxWriteChunkMb}.0 MB · append=false`,
      payload: {
        type: 'write_file',
        id: 'req-003',
        path: '/app/deliverables/mesh_summary.csv',
        content_b64: 'bm9kZV9pZCx4LHkseixzdHJlc3NfbXBhCjEsMC4wLDAuMCwwLjAsMTQuMgo...',
        append: false,
      },
    },
    {
      id: 'f-write-2',
      stepIndex: 7,
      timestampOffsetSec: 36,
      direction: 'harness->orchestrator',
      msgType: 'write_file',
      title: 'Chunk 2 Append (>10 MB Cap)',
      summary: 'Second chunk streams remaining 4.2 MB using append: true so the container never rejects an oversized payload.',
      byteNote: 'Chunk 2/2 · 4.2 MB · append=true',
      payload: {
        type: 'write_file',
        id: 'req-004',
        path: '/app/deliverables/mesh_summary.csv',
        content_b64: 'OTk4MTIsMTIuNCw0LjEsMS44LDE4NC42Cg==',
        append: true,
      },
    },
    {
      id: 'f-done-std',
      stepIndex: 8,
      timestampOffsetSec: 42,
      direction: 'harness->orchestrator',
      msgType: 'done',
      title: 'Task Completed Cleanly',
      summary: 'Final message lists every deliverable and exact path for rubric judges.',
      payload: {
        type: 'done',
        final_message:
          'Completed FEA bracket analysis. Deliverables: /app/deliverables/stress_report.json (peak von Mises 184.6 MPa, SF=2.11), /app/deliverables/mesh_summary.csv (14.2 MB).',
      },
    },
  ];
}
