// An ACP agent (provider kind `acp`, here Kiro) on an SSH place (places.ts remoteAgent): the agent runs there in the
// task's folder, and its Dreamshift tools come back through SSH's reverse forward from a unix socket there to the turn's
// own socket here (mcpforward.ts), never the service's port. A fake `ssh` on the PATH runs the script with bash and
// makes the forward (the socket there proxies to the one here), so the whole path runs: the agent's bridge (node
// there) calls the task's MCP endpoint with its token.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { until } from './testuntil.ts';

// A short folder: the sockets below it must fit a unix socket path (104 bytes on macOS, whose os.tmpdir() is long).
const dir = fs.mkdtempSync(path.join(process.platform === 'win32' ? os.tmpdir() : '/tmp', 'td-acp-ssh-'));
const data = path.join(dir, 'data');
const log = path.join(dir, 'log');
const work = path.join(dir, 'work');
const bin = path.join(dir, 'bin');
const remoteBin = path.join(dir, '.local', 'bin');
for (const d of [data, log, work, bin, remoteBin]) fs.mkdirSync(d, { recursive: true });
process.env.TASKDESK_DATA = data;
process.env.HOME = dir;
process.env.TASKDESK_KIT_SECRETS = 'file';
process.env.TASKDESK_ACCOUNT_USAGE = 'off';
delete process.env.TASKDESK_MODE;

// The service's port: nothing may reach it from the place (the forward goes to the turn's own socket).
const hits: string[] = [];
const port = http.createServer((req, res) => {
  hits.push(req.url ?? '');
  res.writeHead(500).end();
});
await new Promise<void>((r) => port.listen(0, '127.0.0.1', () => r()));
process.env.TASKDESK_PORT = String((port.address() as { port: number }).port);

// The fake ssh: options up to the host, then the script. `-R <socket there>:<socket here>` becomes a unix socket that
// proxies to the one here (like sshd's streamlocal forward). The script runs with bash, stdio passed through.
fs.writeFileSync(
  path.join(bin, 'ssh'),
  `#!${process.execPath}
const net = require('node:net');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const a = process.argv.slice(2);
let i = 0, fwd = null;
while (i < a.length && a[i].startsWith('-')) {
  if (a[i] === '-R') fwd = a[i + 1];
  i += ['-o', '-R'].includes(a[i]) ? 2 : 1;
}
const host = a[i], script = a[i + 1];
if (script.includes('dummy-gemini-key')) throw new Error('key in SSH argv');
fs.appendFileSync(${JSON.stringify(path.join(log, 'ssh'))}, host + ' ' + (fwd ? 'R ' : '') + script.slice(0, 60) + '\\n');
let srv = null;
if (fwd) {
  const m = /^(.*):(\\/.*)$/.exec(fwd);
  if (!m) { console.error('ssh: only a socket-to-socket forward here: ' + fwd); process.exit(255); }
  srv = net.createServer((c) => { const u = net.connect(m[2]); c.pipe(u); u.pipe(c); c.on('error', () => {}); u.on('error', () => {}); });
  srv.listen(m[1]);
}
const go = () => {
  const c = spawn('bash', ['--norc', '-c', script], { stdio: 'inherit' });
  c.on('exit', (code) => { if (srv) srv.close(); process.exit(code ?? 1); });
};
srv ? srv.on('listening', go) : go();
`,
  { mode: 0o755 },
);
process.env.PATH = `${bin}:${path.dirname(process.execPath)}:${process.env.PATH}`;

// The agent on the place (Kiro's `kiro-cli` in ~/.local/bin there): on session/new it starts the taskdesk bridge the
// way an agent does and lists its tools; the prompt's answer says how many it got.
fs.writeFileSync(
  path.join(remoteBin, 'kiro-cli'),
  `#!${process.execPath}
const fs = require('node:fs');
const readline = require('node:readline');
const { spawn } = require('node:child_process');
const L = ${JSON.stringify(log)};
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
let tools = -1;
fs.appendFileSync(L + '/agent', JSON.stringify({ cwd: process.cwd(), key: process.env.KIRO_API_KEY ?? null }) + '\\n');
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') out({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  else if (m.method === 'session/new') {
    fs.appendFileSync(L + '/sessions', JSON.stringify(m.params) + '\\n');
    const s = m.params.mcpServers.find((x) => x.name === 'taskdesk');
    const env = { ...process.env, ...Object.fromEntries(s.env.map((e) => [e.name, e.value])) };
    const b = spawn(s.command, s.args, { env, stdio: ['pipe', 'pipe', 'inherit'] });
    b.stdout.once('data', (d) => {
      tools = JSON.parse(String(d)).result.tools.length;
      b.stdin.end();
      out({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'remote-1' } });
    });
    b.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) + '\\n');
  } else if (m.method === 'session/prompt') {
    const text = (m.params.prompt || []).map((p) => p.text || '').join('');
    const answer = text.includes('Reply with the JSON object only') ? '{"action":"escalate","reason":"done"}' : 'Ran there with ' + tools + ' tools.';
    out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'remote-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: answer } } } });
    out({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } });
  } else if (m.id !== undefined) out({ jsonrpc: '2.0', id: m.id, result: {} });
});
`,
  { mode: 0o755 },
);

fs.writeFileSync(path.join(data, 'settings.json'), JSON.stringify({ name: 'Sam' }));
fs.writeFileSync(path.join(data, 'providers.json'), JSON.stringify([
  { id: 'kiro', kind: 'acp', agent: 'kiro', name: 'Kiro', models: [''] },
  { id: 'gemini', kind: 'acp', agent: 'gemini', name: 'Gemini CLI', models: [''], key: 'AGENT_GEMINI_GEMINI_API_KEY' },
]));
fs.writeFileSync(path.join(data, 'places.json'), JSON.stringify([{ id: 'box', name: 'Box', ssh: 'box.example.com', home: dir }]));

const store = await import('./store.ts');
const { send, handleMcp } = await import('./runner.ts');
const { issuedMcpToken, mcpTokenFor } = await import('./authz.ts');
const { setMcpDispatch } = await import('./mcpdispatch.ts');
const { openMcpForward } = await import('./mcpforward.ts');

// The service's answer to a task's MCP message (index.ts dispatchMcp), noting what reached it.
const seen: { task: string; connector: string; body: unknown }[] = [];
setMcpDispatch(async (task, connector, body) => {
  seen.push({ task, connector, body });
  if (!connector && store.getTask(task)?.provider === 'gemini') return handleMcp(task, body as Parameters<typeof handleMcp>[1]);
  return { jsonrpc: '2.0', id: (body as { id: number }).id, result: { tools: [{ name: 'ask_user' }] } };
});
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));

test('an ACP agent on an SSH place runs there, in the folder there, with its Dreamshift tools through the forwarded socket', async () => {
  const t = store.createTask({ prompt: 'fix it', cwd: work, model: '', provider: 'kiro', place: 'box' });
  await send(t.id, 'hello', 'continue', 'person');
  await until('the turn ended', () => !store.getTask(t.id)?.busy && store.getEvents(t.id).some((e) => e.kind === 'assistant' && e.text.includes('Ran there')), 20_000, {
    detail: () => JSON.stringify(store.getEvents(t.id).map((e) => [e.kind, (e as { text?: string }).text?.slice(0, 200)])) + (fs.existsSync(path.join(log, 'ssh')) ? fs.readFileSync(path.join(log, 'ssh'), 'utf8') : ''),
  });
  assert.ok(store.getEvents(t.id).some((e) => e.kind === 'assistant' && e.text.includes('Ran there with 1 tools.')));
  // Over SSH with the forward, and the session's folder is the one there.
  assert.match(fs.readFileSync(path.join(log, 'ssh'), 'utf8'), /^box\.example\.com R cd /m);
  const sess = JSON.parse(fs.readFileSync(path.join(log, 'sessions'), 'utf8').trim().split('\n')[0]) as { cwd: string; mcpServers: { command: string; env: { name: string; value: string }[] }[] };
  assert.equal(sess.cwd, work);
  // The bridge is `node` there and goes through the socket, with a per-turn token (never the task's own token).
  const tk = sess.mcpServers.find((s) => s.env.some((e) => e.name === 'TASKDESK_MCP_SOCKET'));
  assert.equal(tk?.command, 'node');
  assert.equal(seen[0]?.task, t.id);
  assert.equal(seen[0]?.connector, '');
  assert.equal(issuedMcpToken(t.id), undefined, 'SSH turns use a per-turn token, not the task token');
  assert.deepEqual(hits, [], "nothing reached the service's port");
  // The turn's socket here is closed with the turn.
  await until('forward closed', () => !fs.readdirSync(path.join(data, 'fwd')).length, 5000);
  // The socket is gone when the turn's SSH ended.
  await until('socket removed', () => !fs.readdirSync(path.join(dir, '.taskdesk-mirror', 'sock')).length, 5000);
});

test("the turn's socket serves only that task's MCP endpoints, each call with its per-turn token, plus /ping", async () => {
  const fwd = await openMcpForward('t1', path.join(dir, 'fwd-test'));
  const call = (socketPath: string, url: string, headers: Record<string, string> = {}, method = 'POST') =>
    new Promise<number>((resolve, reject) => {
      const r = http.request({ socketPath, path: url, method, headers: { 'content-type': 'application/json', ...headers } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      r.on('error', reject);
      r.end(method === 'POST' ? JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) : undefined);
    });
  const token = { 'x-taskdesk-token': fwd.token };
  const before = seen.length;
  try {
    assert.equal((fs.statSync(fwd.path).mode & 0o777).toString(8), '600');
    assert.equal(await call(fwd.path, '/ping', {}, 'GET'), 204, 'liveness ping');
    assert.equal(await call(fwd.path, '/mcp/t1'), 403, 'no token');
    assert.equal(await call(fwd.path, '/mcp/t1', { 'x-taskdesk-token': 'wrong' }), 403, 'wrong token');
    assert.equal(await call(fwd.path, '/mcp/t1', { 'x-taskdesk-token': mcpTokenFor('t1') }), 403, 'task token refused on turn socket');
    assert.equal(await call(fwd.path, '/mcp/t2', { 'x-taskdesk-token': mcpTokenFor('t2') }), 404, 'another task');
    assert.equal(await call(fwd.path, '/api/terminal', { ...token, 'x-taskdesk': '1', host: '127.0.0.1' }), 404, 'the API');
    assert.equal(await call(fwd.path, '/mcp/t1', token, 'GET'), 405);
    assert.equal(seen.length, before);
    assert.equal(await call(fwd.path, '/mcp/t1', token), 200);
    assert.equal(await call(fwd.path, '/mcp/t1/github', token), 200);
    assert.deepEqual(seen.slice(before).map((x) => [x.task, x.connector]), [['t1', ''], ['t1', 'github']]);
    // A second turn gets its own token and refuses the first turn's token.
    const fwd2 = await openMcpForward('t1', path.join(dir, 'fwd-test'));
    try {
      assert.notEqual(fwd2.token, fwd.token);
      assert.equal(await call(fwd2.path, '/mcp/t1', token), 403, 'old turn token refused');
      assert.equal(await call(fwd2.path, '/mcp/t1', { 'x-taskdesk-token': fwd2.token }), 200);
    } finally {
      fwd2.close();
    }
  } finally {
    fwd.close();
  }
  assert.ok(!fs.existsSync(fwd.path));
});

test('when the hub stops answering /ping (silent SSH network drop), the remote watcher ends the agent', async () => {
  const { remoteAgent } = await import('./places.ts');
  const sockDir = path.join(dir, '.taskdesk-mirror', 'sock');
  fs.mkdirSync(sockDir, { recursive: true });
  const sock = path.join(sockDir, 'mcp-drop.sock');
  fs.rmSync(sock, { force: true });
  const fwd = await openMcpForward('drop-test', path.join(dir, 'fwd-drop'));
  const child = remoteAgent(
    { id: 'box', name: 'Box', ssh: 'box.example.com', home: dir },
    { cwd: work, bin: 'node', args: ['-e', 'setInterval(() => {}, 60000)'], sock, local: fwd.path, heartbeat: { intervalMs: 100, timeoutMs: 80, maxMisses: 3 } },
  );
  let exited: number | null = null;
  child.on('exit', (code) => { exited = code ?? -1; });
  try {
    // While /ping succeeds, the remote agent stays alive past several intervals.
    await new Promise((r) => setTimeout(r, 400)); // allow: let several 100ms heartbeat intervals pass to verify liveness
    assert.equal(exited, null, 'agent stays alive while hub answers /ping');
    // Close the hub's forward socket while the SSH shell's parent stays alive: simulates a silent network drop.
    fwd.close();
    await until('remote watcher ended the agent', () => exited !== null, 5000);
    assert.ok(!fs.existsSync(sock), 'remote socket removed');
  } finally {
    fwd.close();
    if (exited === null) child.kill('SIGKILL');
  }
});

test('Gemini on SSH recovers a long chat across profiles once and keeps earlier messages searchable', async () => {
  const { storeKeyFor } = await import('./providers.ts');
  storeKeyFor(null, 'AGENT_GEMINI_GEMINI_API_KEY', 'dummy-gemini-key');
  fs.writeFileSync(path.join(remoteBin, 'gemini'), `#!${process.execPath}
const fs = require('node:fs');
const home = process.env.GEMINI_CLI_HOME;
const settings = JSON.parse(fs.readFileSync(home + '/.gemini/settings.json', 'utf8'));
if (home !== process.env.HOME + '/.dreamshift-gemini-key' || settings.security.auth.selectedType !== 'gemini-api-key' || process.env.GEMINI_API_KEY !== 'dummy-gemini-key') process.exit(2);
let resumed = false;
let bridge;
const out = m => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') return out({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  if (method === 'session/load') {
    if (params.sessionId !== 'key-session') return out({ id, error: { code: -32603, message: 'Internal error' } });
    resumed = true;
    return out({ id, result: {} });
  }
  if (method === 'session/new') {
    bridge = params.mcpServers.find(s => s.name === 'taskdesk');
    return out({ id, result: { sessionId: 'key-session' } });
  }
  if (method === 'session/prompt') {
    // Background checks can quote the chat too. Only capture turns ending in the user's request.
    const prompt = params.prompt.map(part => part.text).join('');
    const turn = /CHAT_TURN_([01])$/.exec(prompt);
    if (turn) fs.writeFileSync(${JSON.stringify(path.join(log, 'gemini-turn-'))} + turn[1], prompt);
    let text = resumed ? 'resumed' : 'carried over';
    if (turn?.[1] === '0') {
      // Use the restarted session's actual MCP command, socket and turn token.
      const env = { ...process.env, ...Object.fromEntries(bridge.env.map(e => [e.name, e.value])) };
      const call = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'read_history', arguments: { query: 'silver' } } };
      const reply = require('node:child_process').execFileSync(bridge.command, bridge.args, {
        env, input: JSON.stringify(call) + '\\n', encoding: 'utf8', timeout: 5000,
      });
      const { result } = JSON.parse(reply);
      if (!result.isError && result.content.some(part => part.text.includes('Use silver for the header'))) text = 'found earlier instruction';
    }
    out({ method: 'session/update', params: { sessionId: 'key-session', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
    return out({ id, result: { stopReason: 'end_turn' } });
  }
  if (id !== undefined) out({ id, result: {} });
});
`, { mode: 0o755 });
  const t = store.createTask({ prompt: 'start', cwd: work, model: '', provider: 'gemini', place: 'box' });
  // 44 messages, over 60k characters. The first goal survives the 40k limit, a later instruction drops out.
  const messages = ['ORIGINAL_GOAL', 'Use silver for the header', ...Array(19).fill('Continue'), 'RECENT_DETAIL'];
  for (const text of messages) {
    store.addEvent(t.id, { kind: 'user', text, mode: 'continue', by: 'person' });
    store.addEvent(t.id, { kind: 'assistant', text: 'Progress '.repeat(320) });
  }
  store.updateTask(t.id, { sessionProvider: 'gemini', sessionId: 'old-session', sessionPlace: 'box' });
  for (const [i, answer] of ['found earlier instruction', 'resumed'].entries()) {
    await send(t.id, `CHAT_TURN_${i}`, 'continue', 'person');
    await until(answer, () => !store.getTask(t.id)?.busy && store.getEvents(t.id).some((e) => e.kind === 'assistant' && e.text === answer), 12000, {
      detail: () => JSON.stringify(store.getEvents(t.id).map((e) => [e.kind, 'text' in e && e.text?.slice(0, 200)])),
    });
    assert.equal(store.getTask(t.id)?.sessionId, 'key-session');
    assert.equal(store.getTask(t.id)?.place, 'box');
  }
  const first = fs.readFileSync(path.join(log, 'gemini-turn-0'), 'utf8');
  const second = fs.readFileSync(path.join(log, 'gemini-turn-1'), 'utf8');
  assert.ok(first.includes('ORIGINAL_GOAL') && first.includes('RECENT_DETAIL'));
  assert.ok(!first.includes('Use silver for the header'));
  assert.match(first, /if `read_history` is available/i);
  assert.match(first, /cannot send a question card.*missing in plain chat and pause/i);
  assert.match(first, /never use this fallback to request secrets or approval/i);
  assert.ok(!second.includes('ORIGINAL_GOAL') && !second.includes('RECENT_DETAIL'));

  const { toItem } = await import('../shared/items/chatitem.ts');
  const notices = store.getEvents(t.id).filter((e) => e.kind === 'activity' && e.text.includes('Dreamshift transcript'));
  assert.equal(notices.length, 1);
  const item = toItem(notices[0]);
  assert.ok(item?.type === 'activity');
  assert.equal(item.summaryKey, 'New Gemini session');
  assert.match(item.text, /older messages.*look them up/i);
  assert.match(item.text, /paste.*missing instructions.*lookup is unavailable/i);
  assert.ok(!JSON.stringify(store.getEvents(t.id)).includes('dummy-gemini-key'));
});
