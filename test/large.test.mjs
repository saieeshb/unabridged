// Big sessions, with made-up content: an archive that unpacks to more than 2 GiB (the size at
// which Buffer.indexOf stops honouring its offset), and a server that must stay responsive.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const JSONL = pathToFileURL(path.join(ROOT, 'lib', 'jsonl.mjs')).href;
const skip = typeof zlib.createZstdCompress === 'function' ? false : 'needs zstd (Node 22.15+)';
const limit = { timeout: 90_000 };
const HUGE = '01a30000-1111-7222-8333-444455556666';
const SMALL = '01a30000-2222-7222-8333-444455556666';
const BROKEN = '01a30000-3333-7222-8333-444455556666';
let tmp, day, archived, cwd, env, hugeFile;

const line = (type, payload) => JSON.stringify({ timestamp: '2026-01-02T10:00:00.000Z', type, payload }) + '\n';
const msg = (role, text) => line('response_item', { type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] });
const session = (id, prompt, reply) => line('session_meta', { id, cwd }) + msg('user', prompt) + msg('assistant', reply);
const rollout = (id) => `rollout-2026-01-02T10-00-00-${id}.jsonl`;

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'unabridged-large-'));
  cwd = path.join(tmp, 'work');
  day = path.join(tmp, 'codex', 'sessions', '2026', '01', '02');
  archived = path.join(tmp, 'codex', 'archived_sessions');
  for (const d of [cwd, day, archived, path.join(tmp, 'claude', 'projects')]) fs.mkdirSync(d, { recursive: true });
  env = { ...process.env, CODEX_HOME: path.join(tmp, 'codex'), CLAUDE_CONFIG_DIR: path.join(tmp, 'claude') };
  delete env.CLAUDE_CODE_SESSION_ID;
  delete env.CODEX_THREAD_ID;
  fs.writeFileSync(path.join(day, rollout(SMALL)), session(SMALL, 'SMALL-PROMPT', 'SMALL-REPLY'));
  if (skip) return;

  hugeFile = path.join(archived, `${rollout(HUGE)}.zst`);
  const filler = Buffer.from(line('world_state', { filler: 'x'.repeat(8 * 1024 * 1024) }));
  await pipeline(
    Readable.from((function* () {
      yield Buffer.from(session(HUGE, 'HUGE-FIRST-PROMPT', 'HUGE-FIRST-REPLY'));
      for (let n = 0; n <= 2 ** 31; n += filler.length) yield filler;
      yield Buffer.from(msg('user', 'HUGE-LAST-PROMPT') + msg('assistant', 'HUGE-LAST-REPLY'));
    })()),
    zlib.createZstdCompress(),
    fs.createWriteStream(hugeFile),
  );
  const whole = zlib.zstdCompressSync(Buffer.from(session(BROKEN, 'BROKEN-PROMPT', 'BROKEN-REPLY')));
  fs.writeFileSync(path.join(archived, `${rollout(BROKEN)}.zst`), whole.subarray(0, whole.length >> 1));
});

after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));

/** An MCP client. `order` records the ids in the order their replies came. */
async function connect() {
  const child = spawn(process.execPath, [path.join(ROOT, 'mcp', 'server.mjs')], { cwd, env, stdio: ['pipe', 'pipe', 'inherit'] });
  const waiting = new Map();
  const order = [];
  let buf = '';
  child.stdout.on('data', (d) => {
    buf += d;
    for (let i; (i = buf.indexOf('\n')) >= 0; buf = buf.slice(i + 1)) {
      const m = JSON.parse(buf.slice(0, i));
      order.push(m.id);
      waiting.get(m.id)?.(m);
    }
  });
  const exited = new Promise((r) => child.on('exit', r));
  const send = (m) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
  const request = (id, method, params) => new Promise((r) => (waiting.set(id, r), send({ id, method, params })));
  const tool = async (id, name, args) => (await request(id, 'tools/call', { name, arguments: args })).result.content[0].text;
  await request('init', 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  const close = () => (child.stdin.end(), exited);
  return { send, request, tool, order, close, kill: () => child.kill('SIGKILL') };
}

const LIST = { all_projects: true, source: 'all', limit: 15 };

test('lists and reads an archive that unpacks to more than 2 GiB', { skip, ...limit }, async (t) => {
  const s = await connect();
  t.after(s.kill);
  const list = await s.tool(1, 'list_sessions', LIST);
  for (const want of [HUGE, 'HUGE-FIRST-PROMPT', SMALL, 'SMALL-PROMPT', BROKEN]) assert.ok(list.includes(want), `lists ${want}`);
  const page = await s.tool(2, 'read_session', { session: HUGE });
  for (const want of ['HUGE-FIRST-REPLY', 'HUGE-LAST-PROMPT', 'HUGE-LAST-REPLY']) assert.ok(page.includes(want), `reads ${want}`);
  await s.close();
});

test('reading a 2 GiB archive does not hold it in memory', { skip, ...limit }, () => {
  const code = `const { forEachRecord } = await import(${JSON.stringify(JSONL)});
    let n = 0; const bad = await forEachRecord(${JSON.stringify(hugeFile)}, () => n++);
    console.log(JSON.stringify({ n, bad, mb: process.resourceUsage().maxRSS / 1024 }));`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const { n, bad, mb } = JSON.parse(r.stdout);
  assert.equal(bad, 0);
  assert.equal(n, 3 + Math.ceil((2 ** 31 + 1) / Buffer.byteLength(line('world_state', { filler: 'x'.repeat(8 * 1024 * 1024) }))) + 2);
  assert.ok(mb < 1024, `peak memory ${Math.round(mb)} MB`);
});

test('other calls are answered while a long one runs', { skip, ...limit }, async (t) => {
  const s = await connect();
  t.after(s.kill);
  const long = s.tool('long', 'read_session', { session: HUGE });
  await Promise.all([s.request('ping', 'ping'), s.tool('list', 'list_sessions', LIST)]);
  assert.ok(!s.order.includes('long'), 'ping and list came first');
  assert.ok((await long).includes('HUGE-LAST-REPLY'));
  await s.close();
});

test('a cancelled call stops, gets no reply, and leaves the server working', { skip, ...limit }, async (t) => {
  const s = await connect();
  t.after(s.kill);
  const dir = path.join(tmp, 'cancelled');
  // Four long calls fill every worker, so the fifth is cancelled while it waits.
  for (let i = 0; i < 5; i++) s.send({ id: `c${i}`, method: 'tools/call', params: { name: 'export_session', arguments: { session: HUGE, output_dir: dir } } });
  await s.request('ping', 'ping');
  for (let i = 0; i < 5; i++) s.send({ method: 'notifications/cancelled', params: { requestId: `c${i}` } });
  assert.ok((await s.tool('list', 'list_sessions', LIST)).includes(SMALL));
  await s.close(); // waits for any call still running, so an export that went on would show up
  assert.deepEqual(s.order, ['init', 'ping', 'list']);
  assert.ok(!fs.existsSync(dir), 'nothing was exported');
});

test('a running server notices new Codex sessions', limit, async (t) => {
  const s = await connect();
  t.after(s.kill);
  const id = '01a30000-4444-7222-8333-444455556666';
  assert.ok(!(await s.tool(1, 'list_sessions', LIST)).includes(id));
  fs.writeFileSync(path.join(day, rollout(id)), session(id, 'NEW-PROMPT', 'NEW-REPLY'));
  assert.ok((await s.tool(2, 'list_sessions', LIST)).includes('NEW-PROMPT'));
  await s.close();
});

test('a fork whose own details come late is still a subagent', limit, async () => {
  const id = '01a30000-5555-7222-8333-444455556666';
  const file = path.join(day, rollout(id));
  const parentMeta = line('session_meta', { id: SMALL, cwd, base_instructions: 'x'.repeat(700 * 1024) });
  fs.writeFileSync(file, parentMeta + line('session_meta', { id, cwd, parent_thread_id: SMALL }) + msg('assistant', 'x'.repeat(3 * 1024 * 1024)));
  const s = await connect();
  assert.ok(!(await s.tool(1, 'list_sessions', LIST)).includes(id));
  await s.close();
  fs.rmSync(file);
});

test('lines longer than a chunk, and characters split between chunks, survive', limit, async () => {
  const { forEachRecord, readJsonl } = await import(JSONL);
  const file = path.join(tmp, 'chunks.jsonl');
  const want = [{ a: 'é🙂'.repeat(700_000) }, { b: 1 }, { c: '🙂'.repeat(300_000) }];
  fs.writeFileSync(file, want.map((r) => JSON.stringify(r)).join('\n')); // no newline at the end
  const got = [];
  assert.equal(await forEachRecord(file, (r) => got.push(r)), 0);
  assert.deepEqual(got, want);
  assert.deepEqual(readJsonl(file).records, want);
});
