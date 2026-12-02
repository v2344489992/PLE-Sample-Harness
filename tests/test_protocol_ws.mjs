import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { WebSocket, WebSocketServer } from '../node_modules/ws/wrapper.mjs';

const execFileAsync = promisify(execFile);

const MAX_FRAME = 16 << 20;

function resolveConfined(baseDir, targetPath) {
  const cleaned = String(targetPath || '').replace(/^\/app\/?/, '').replace(/^\/+/, '');
  const resolved = path.resolve(baseDir, cleaned);
  if (resolved !== baseDir && !resolved.startsWith(baseDir + path.sep)) {
    throw new Error(`Path escapes workdir: ${targetPath}`);
  }
  return resolved;
}

async function startMockMcpHttpServer() {
  const sessionId = 'mcp-proto-v1-session';
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const msg = raw ? JSON.parse(raw) : {};
      const method = msg.method;
      const rpcId = msg.id ?? null;

      if (method === 'initialize') {
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Mcp-Session-Id': sessionId,
          'MCP-Protocol-Version': '2025-03-26',
        });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: rpcId,
            result: {
              protocolVersion: '2025-03-26',
              capabilities: { tools: {} },
              serverInfo: { name: 'proto-v1-mcp', version: '1.0' },
            },
          })
        );
        return;
      }

      if (method === 'notifications/initialized') {
        res.writeHead(202, { 'Content-Type': 'application/json' });
        res.end('{}');
        return;
      }

      if (method === 'tools/list') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: rpcId,
            result: {
              tools: [
                {
                  name: 'lookup_factor',
                  description: 'Returns design safety factor by material class.',
                  inputSchema: {
                    type: 'object',
                    properties: { material: { type: 'string' } },
                    required: ['material'],
                  },
                },
              ],
            },
          })
        );
        return;
      }

      if (method === 'tools/call') {
        const material = msg.params?.arguments?.material || 'steel';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: rpcId,
            result: {
              content: [{ type: 'text', text: JSON.stringify({ material, factor: 1.67 }) }],
            },
          })
        );
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: `Unknown MCP method: ${method}` }));
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  return { server, url: `http://127.0.0.1:${addr.port}/mcp` };
}

async function runProtocolV1HandshakeTest() {
  const workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'ple-proto-ws-'));
  const mcp = await startMockMcpHttpServer();
  const events = [];
  const activeChildren = new Set();

  // Simulated container harness WS server (Serve Protocol v1: harness listens, orchestrator connects)
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0, maxPayload: MAX_FRAME });
  await new Promise((resolve) => wss.once('listening', resolve));
  const wsPort = wss.address().port;

  try {
    const serverPromise = new Promise((resolve, reject) => {
      wss.once('connection', (ws) => {
        const pending = new Map();
        let reqSeq = 0;

        const callOrchestrator = (frame) =>
          new Promise((resCall, rejCall) => {
            const id = `req_${++reqSeq}`;
            pending.set(id, { resolve: resCall, reject: rejCall });
            ws.send(JSON.stringify({ ...frame, id }));
          });

        ws.on('message', async (raw) => {
          try {
            const msg = JSON.parse(raw.toString('utf8'));
            if (msg.type === 'result') {
              const entry = pending.get(msg.id);
              if (entry) {
                pending.delete(msg.id);
                entry.resolve(msg);
              }
              return;
            }
            if (msg.type === 'cancel') {
              for (const [id, entry] of pending.entries()) {
                pending.delete(id);
                entry.reject(new Error('Task cancelled by orchestrator'));
              }
              ws.send(JSON.stringify({ type: 'done', final_message: 'Cancelled cleanly.' }));
              return;
            }
            if (msg.type === 'task') {
              await ws.send(JSON.stringify({ type: 'log', text: `custom-openai started session=${msg.session}` }));

              // 1. write_file + append
              const part1 = Buffer.from('Header: Safety Check\n', 'utf8').toString('base64');
              const part2 = Buffer.from('Material=A992\n', 'utf8').toString('base64');
              const w1 = await callOrchestrator({
                type: 'write_file',
                path: 'output/report.txt',
                content_b64: part1,
                append: false,
              });
              assert.equal(w1.ok, true);
              const w2 = await callOrchestrator({
                type: 'write_file',
                path: 'output/report.txt',
                content_b64: part2,
                append: true,
              });
              assert.equal(w2.ok, true);

              // 2. read_file back
              const r1 = await callOrchestrator({ type: 'read_file', path: 'output/report.txt' });
              assert.equal(r1.ok, true);
              const decoded = Buffer.from(r1.content_b64, 'base64').toString('utf8');
              assert.equal(decoded, 'Header: Safety Check\nMaterial=A992\n');

              // 3. http proxy -> MCP initialize + tools/list + tools/call
              const initResp = await callOrchestrator({
                type: 'http',
                url: mcp.url,
                method: 'POST',
                headers: { 'content-type': 'application/json', accept: 'application/json' },
                body_b64: Buffer.from(
                  JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } })
                ).toString('base64'),
              });
              assert.equal(initResp.ok, true);
              assert.equal(initResp.status, 200);
              assert.equal(initResp.headers['mcp-session-id'], 'mcp-proto-v1-session');

              const callResp = await callOrchestrator({
                type: 'http',
                url: mcp.url,
                method: 'POST',
                headers: {
                  'content-type': 'application/json',
                  'mcp-session-id': initResp.headers['mcp-session-id'],
                },
                body_b64: Buffer.from(
                  JSON.stringify({
                    jsonrpc: '2.0',
                    id: 2,
                    method: 'tools/call',
                    params: { name: 'lookup_factor', arguments: { material: 'A992' } },
                  })
                ).toString('base64'),
              });
              assert.equal(callResp.ok, true);
              const callJson = JSON.parse(Buffer.from(callResp.body_b64, 'base64').toString('utf8'));
              assert.match(callJson.result.content[0].text, /1\.67/);

              // 4. exec python3 compute & append result
              const ex = await callOrchestrator({
                type: 'exec',
                command: `python3 -c "open('output/report.txt','a').write('Factor=1.67\\n'); print('OK')"`,
                timeout_sec: 15,
              });
              assert.equal(ex.exit_code, 0);
              assert.match(ex.output, /OK/);

              // 5. usage + done
              ws.send(JSON.stringify({ type: 'usage', model: 'gpt-oss-120b', input_tokens: 420, output_tokens: 95 }));
              ws.send(JSON.stringify({ type: 'done', final_message: 'Delivered output/report.txt with Factor=1.67.' }));
              resolve();
            }
          } catch (err) {
            reject(err);
          }
        });
      });
    });

    // Orchestrator WS client
    const client = new WebSocket(`ws://127.0.0.1:${wsPort}`, { maxPayload: MAX_FRAME });
    const donePromise = new Promise((resolve, reject) => {
      client.on('open', () => {
        const taskFrame = {
          type: 'task',
          protocol: 1,
          session: 'proto-v1-ws-check',
          instruction: 'Create output/report.txt using MCP lookup_factor.',
          workdir: '/app',
          timeout_sec: 120,
          mcp_servers: [{ name: 'codes', url: mcp.url }],
        };
        events.push({ direction: 'orchestrator->harness', type: 'task', summary: 'Sent Protocol v1 task handshake' });
        client.send(JSON.stringify(taskFrame));
      });

      client.on('message', async (raw) => {
        try {
          const msg = JSON.parse(raw.toString('utf8'));
          events.push({ direction: 'harness->orchestrator', type: msg.type, summary: msg.text || msg.path || msg.command || msg.final_message || msg.model || msg.type });

          if (msg.type === 'write_file') {
            const target = resolveConfined(workdir, msg.path);
            fs.mkdirSync(path.dirname(target), { recursive: true });
            const buf = Buffer.from(msg.content_b64 || '', 'base64');
            if (msg.append) fs.appendFileSync(target, buf);
            else fs.writeFileSync(target, buf);
            const size = fs.statSync(target).size;
            client.send(JSON.stringify({ type: 'result', id: msg.id, ok: true, size }));
          } else if (msg.type === 'read_file') {
            const target = resolveConfined(workdir, msg.path);
            const buf = fs.readFileSync(target);
            client.send(JSON.stringify({ type: 'result', id: msg.id, ok: true, content_b64: buf.toString('base64') }));
          } else if (msg.type === 'exec') {
            const { stdout, stderr } = await execFileAsync('bash', ['-c', msg.command], {
              cwd: workdir,
              timeout: (msg.timeout_sec || 30) * 1000,
              shell: false,
            });
            client.send(JSON.stringify({ type: 'result', id: msg.id, exit_code: 0, output: `${stdout}${stderr}`, timed_out: false }));
          } else if (msg.type === 'http') {
            const bodyBuf = Buffer.from(msg.body_b64 || '', 'base64');
            const httpResp = await fetch(msg.url, {
              method: msg.method || 'GET',
              headers: msg.headers || {},
              body: bodyBuf.length ? bodyBuf : undefined,
            });
            const ab = await httpResp.arrayBuffer();
            const hdrObj = {};
            httpResp.headers.forEach((v, k) => {
              hdrObj[k] = v;
            });
            client.send(
              JSON.stringify({
                type: 'result',
                id: msg.id,
                ok: true,
                status: httpResp.status,
                headers: hdrObj,
                body_b64: Buffer.from(ab).toString('base64'),
              })
            );
          } else if (msg.type === 'done') {
            resolve(msg);
          } else if (msg.type === 'error') {
            reject(new Error(msg.message));
          }
        } catch (err) {
          reject(err);
        }
      });

      client.on('error', reject);
    });

    const doneMsg = await donePromise;
    await serverPromise;
    client.close();

    const finalText = fs.readFileSync(path.join(workdir, 'output/report.txt'), 'utf8');
    assert.equal(finalText, 'Header: Safety Check\nMaterial=A992\nFactor=1.67\n');
    assert.match(doneMsg.final_message, /output\/report\.txt/);

    // Cancel path verification
    const cancelWs = new WebSocketServer({ host: '127.0.0.1', port: 0, maxPayload: MAX_FRAME });
    await new Promise((resolve) => cancelWs.once('listening', resolve));
    const cPort = cancelWs.address().port;

    let cancelDoneMessage = '';
    const cancelServerReady = new Promise((resolve) => {
      cancelWs.once('connection', (ws) => {
        ws.on('message', (raw) => {
          const msg = JSON.parse(raw.toString('utf8'));
          if (msg.type === 'task') {
            ws.send(JSON.stringify({ type: 'exec', id: 'sleep_1', command: 'sleep 5', timeout_sec: 10 }));
          } else if (msg.type === 'cancel') {
            ws.send(JSON.stringify({ type: 'done', final_message: 'Cancelled early.' }));
            resolve();
          }
        });
      });
    });

    const cancelClient = new WebSocket(`ws://127.0.0.1:${cPort}`, { maxPayload: MAX_FRAME });
    await new Promise((resolve, reject) => {
      cancelClient.on('open', () => {
        cancelClient.send(JSON.stringify({ type: 'task', protocol: 1, session: 'cancel-test', instruction: 'sleep', workdir: '/app' }));
      });
      cancelClient.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8'));
        if (msg.type === 'exec') {
          const child = spawn('bash', ['-c', msg.command], { cwd: workdir });
          activeChildren.add(child);
          child.on('exit', () => activeChildren.delete(child));
          setTimeout(() => {
            for (const ch of activeChildren) ch.kill('SIGKILL');
            cancelClient.send(JSON.stringify({ type: 'cancel' }));
          }, 80);
        } else if (msg.type === 'done') {
          cancelDoneMessage = msg.final_message;
          resolve();
        }
      });
      cancelClient.on('error', reject);
    });
    await cancelServerReady;
    cancelClient.close();
    cancelWs.close();
    assert.equal(cancelDoneMessage, 'Cancelled early.');

    console.log('[PASS] Live Serve Protocol v1 WebSocket (write_file+append, read_file, exec, http->MCP, usage, done, cancel)');
    if (process.argv.includes('--json')) {
      console.log(JSON.stringify({ ok: true, frames: events.length, deliverable: finalText.trim(), events }));
    }
  } finally {
    wss.close();
    mcp.server.close();
    fs.rmSync(workdir, { recursive: true, force: true });
  }
}

runProtocolV1HandshakeTest().catch((err) => {
  console.error('[FAIL] Protocol v1 WebSocket test:', err);
  process.exit(1);
});
