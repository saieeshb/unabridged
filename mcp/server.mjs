#!/usr/bin/env node
// unabridged MCP server (stdio, newline-delimited JSON-RPC, no dependencies).
// Tools: list_sessions, read_session, export_session — over Claude Code and Codex sessions.

import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { VERSION } from '../lib/util.mjs';

const SUPPORTED = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

const SESSION_PROP = {
  type: 'string',
  description:
    'Which session: "current" (default: the session you are in when the host says so, else the newest one for project_path), "latest", "previous", a session id or id prefix, a path to a transcript, or words from its title.',
};
const SOURCE_PROP = {
  type: 'string',
  enum: ['auto', 'claude', 'codex', 'all'],
  description: "Which agent's sessions: claude (Claude Code), codex (OpenAI Codex), all, or auto (the agent this connector runs in; both when unknown).",
};
const PROJECT_PROP = { type: 'string', description: 'Project folder whose sessions to use (defaults to the folder your agent has open).' };
const DETAIL_PROP = {
  type: 'string',
  enum: ['conversation', 'standard', 'full'],
  description: 'conversation (default): only the prompts and replies. full: everything, including thinking, every tool call with its input and output, subagents, hooks and injected context. standard: full minus injected context.',
};

const TOOLS = [
  {
    name: 'list_sessions',
    title: 'List agent sessions',
    description: 'List Claude Code and Codex chat sessions stored on this computer, newest first, with id, agent, title, last activity, size and project folder.',
    inputSchema: {
      type: 'object',
      properties: {
        source: SOURCE_PROP,
        project_path: PROJECT_PROP,
        all_projects: { type: 'boolean', description: 'List sessions from every project folder.', default: false },
        search: { type: 'string', description: 'Only sessions whose id, title, first prompt or folder contains this text.' },
        limit: { type: 'integer', minimum: 1, maximum: 500, default: 20 },
      },
      additionalProperties: false,
    },
    annotations: { title: 'List agent sessions', readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'read_session',
    title: 'Read an agent session',
    description:
      'Return a Claude Code or Codex session as Markdown so it can be read, summarized or searched: by default just the conversation, or everything with detail "full". Long transcripts are paged: pass the returned offset to continue.',
    inputSchema: {
      type: 'object',
      properties: {
        session: SESSION_PROP,
        source: SOURCE_PROP,
        project_path: PROJECT_PROP,
        detail: { ...DETAIL_PROP, default: 'conversation' },
        max_chars: { type: 'integer', minimum: 1000, maximum: 400000, default: 60000, description: 'Characters to return in this page.' },
        offset: { type: 'integer', minimum: 0, default: 0, description: 'Character offset to start from (from a previous page).' },
        max_output: { type: 'integer', minimum: 0, default: 4000, description: 'Cut each tool output to this many characters (0 = no limit).' },
        thinking: { type: 'boolean', description: 'Include thinking blocks. Default: off for conversation, on for full and standard.' },
        redact: { type: 'boolean', default: false, description: 'Mask keys, tokens, passwords, emails and the home folder.' },
      },
      additionalProperties: false,
    },
    annotations: { title: 'Read an agent session', readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'export_session',
    title: 'Export an agent session',
    description:
      'Write a Claude Code or Codex session to files: by default just the conversation (prompts and replies); with detail "full", everything including tool calls, file reads, subagents and hooks. Markdown by default, or a self-contained HTML page, or JSON. Returns the file paths.',
    inputSchema: {
      type: 'object',
      properties: {
        session: SESSION_PROP,
        source: SOURCE_PROP,
        project_path: PROJECT_PROP,
        formats: { type: 'array', items: { type: 'string', enum: ['md', 'html', 'json', 'all'] }, default: ['md'], description: 'Markdown by default; add "html" for the searchable page, "json" for data, or "all".' },
        detail: { ...DETAIL_PROP, default: 'conversation' },
        thinking: { type: 'boolean', description: 'Include thinking blocks. Default: off for conversation, on for full and standard.' },
        output_dir: { type: 'string', description: 'Folder to write into (default: <project>/chat-exports, which git-ignores itself, or ~/chat-exports).' },
        redact: { type: 'boolean', default: false, description: 'Mask keys, tokens, passwords, emails and the home folder — use before sharing.' },
        include_subagents: { type: 'boolean', default: true },
        include_images: { type: 'boolean', default: true },
        max_output: { type: 'integer', minimum: 0, default: 0, description: 'Cut each tool output to this many characters (0 = no limit).' },
        raw: { type: 'boolean', default: false, description: 'Also copy the raw transcript files.' },
      },
      additionalProperties: false,
    },
    annotations: { title: 'Export an agent session', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
];

// ── tool calls ────────────────────────────────────────────────────────
//
// Each call runs in a worker thread (worker.mjs): reading a big transcript is long,
// CPU-bound work, and here it would keep us from answering anything else, a cancellation
// included. Stopping a call means terminating its worker.

const MAX_WORKERS = 4;
const workers = []; // { thread, job }; last is the one that read a session most recently
const queue = [];
const calls = new Map(); // request id → { id, message, slot }

let clientName = '';
let clientCanListRoots = false;
let roots = [];

const text = (t, isError = false) => ({ content: [{ type: 'text', text: t }], ...(isError ? { isError: true } : {}) });

function callTool(id, name, args) {
  if (!TOOLS.some((t) => t.name === name)) return fail(id, -32602, `Unknown tool: ${name}`);
  const job = { id, message: { name, args, clientName, roots }, slot: null };
  calls.set(id, job);
  queue.push(job);
  startQueued();
}

function startQueued() {
  while (queue.length) {
    // Prefer the last one: it still holds the transcript being paged through.
    const slot = workers.filter((w) => !w.job).pop() ?? (workers.length < MAX_WORKERS ? addWorker() : null);
    if (!slot) return;
    const job = queue.shift();
    slot.job = job;
    job.slot = slot;
    slot.thread.ref();
    slot.thread.postMessage(job.message);
  }
}

function addWorker() {
  const slot = { thread: new Worker(new URL('./worker.mjs', import.meta.url)), job: null };
  slot.thread.on('message', (result) => {
    if (slot.job?.message.name === 'read_session') workers.push(workers.splice(workers.indexOf(slot), 1)[0]);
    finish(slot, result);
    slot.thread.unref(); // an idle worker must not keep the server alive
    // One idle worker is enough; more would only hold memory.
    for (const w of workers.filter((x) => !x.job).slice(0, -1)) removeWorker(w);
    startQueued();
  });
  const died = (why) => {
    if (!workers.includes(slot)) return;
    removeWorker(slot);
    finish(slot, text(`Error: ${why}`, true));
    startQueued();
  };
  slot.thread.on('error', (e) => died(e.code === 'ERR_WORKER_OUT_OF_MEMORY' ? 'this session is too large to return at this detail level. Try detail "conversation".' : e.message));
  slot.thread.on('exit', () => died('the call stopped unexpectedly.'));
  workers.unshift(slot);
  return slot;
}

function removeWorker(slot) {
  workers.splice(workers.indexOf(slot), 1);
  slot.thread.terminate();
}

function finish(slot, result) {
  const { job } = slot;
  slot.job = null;
  if (!job) return;
  calls.delete(job.id);
  reply(job.id, result);
}

/** The client gave up on a call: stop the work. A cancelled request gets no response. */
function cancel(id) {
  const job = calls.get(id);
  if (!job) return;
  calls.delete(id);
  if (job.slot) {
    job.slot.job = null; // a result already on its way must not be sent
    removeWorker(job.slot);
  } else queue.splice(queue.indexOf(job), 1);
  startQueued();
}

// ── JSON-RPC over stdio ───────────────────────────────────────────────

const send = (m) => process.stdout.write(JSON.stringify(m) + '\n');
const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
const fail = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } });

let rootsSeq = 0;
function askForRoots() {
  if (clientCanListRoots) send({ jsonrpc: '2.0', id: `roots-${++rootsSeq}`, method: 'roots/list' });
}

function onResponse(msg) {
  if (typeof msg.id === 'string' && msg.id.startsWith('roots-') && Array.isArray(msg.result?.roots)) {
    roots = msg.result.roots
      .map((r) => {
        try {
          return r?.uri?.startsWith('file:') ? fileURLToPath(r.uri) : null;
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  }
}

function handle(msg) {
  if (Array.isArray(msg)) return msg.forEach(handle);
  if (!msg || typeof msg !== 'object') return;
  const { id, method, params } = msg;
  if (!method) return onResponse(msg); // a response to something we asked
  if (id === undefined || id === null) {
    if (method === 'notifications/initialized' || method === 'notifications/roots/list_changed') askForRoots();
    if (method === 'notifications/cancelled') cancel(params?.requestId);
    return;
  }
  try {
    switch (method) {
      case 'initialize': {
        const asked = params?.protocolVersion;
        clientName = String(params?.clientInfo?.name ?? '');
        clientCanListRoots = !!params?.capabilities?.roots;
        return reply(id, {
          protocolVersion: SUPPORTED.includes(asked) ? asked : SUPPORTED[1],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'unabridged', title: 'Unabridged: full agent chat export', version: VERSION },
          instructions:
            'Reads the Claude Code (~/.claude/projects) and Codex (~/.codex/sessions) chat transcripts stored on this computer. Use list_sessions to find one, read_session to read it as Markdown, export_session to write Markdown, HTML or JSON. By default these return only the conversation; pass detail "full" for every tool call, file read and subagent.',
        });
      }
      case 'ping':
        return reply(id, {});
      case 'tools/list':
        return reply(id, { tools: TOOLS });
      case 'tools/call':
        return callTool(id, params?.name, params?.arguments ?? {});
      case 'resources/list':
        return reply(id, { resources: [] });
      case 'resources/templates/list':
        return reply(id, { resourceTemplates: [] });
      case 'prompts/list':
        return reply(id, { prompts: [] });
      default:
        return fail(id, -32601, `Method not found: ${method}`);
    }
  } catch (e) {
    return fail(id, -32603, e.message);
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return fail(null, -32700, 'Parse error');
  }
  handle(msg);
});
// When stdin closes, calls still running are answered; then the event loop empties and the process exits.
