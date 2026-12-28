// Runs the MCP server's tool calls, one at a time, off the server's own thread (see server.mjs).

import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parentPort } from 'node:worker_threads';
import { exportSession, describeResult } from '../lib/export.mjs';
import { listAll, resolveAny, loadAny, normalizeFrom, HARNESS } from '../lib/sources.mjs';
import { findProjectDir } from '../lib/locate.mjs';
import { renderMarkdown } from '../lib/render-markdown.mjs';
import { redactDeep } from '../lib/redact.mjs';
import { fmtTime, fmtBytes, truncate } from '../lib/util.mjs';

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let readCache = null; // the last rendered transcript, so paging doesn't re-render

/** The agent we were started by, from the client's name (env vars cover the CLI case). */
function clientHarness(clientName) {
  if (/codex/i.test(clientName)) return 'codex';
  if (/claude/i.test(clientName)) return 'claude';
  return null;
}

function sourceFor(a, clientName) {
  const f = normalizeFrom(a.source ?? 'auto');
  if (f !== 'auto') return f;
  return clientHarness(clientName) ?? (process.env.CODEX_THREAD_ID ? 'codex' : process.env.CLAUDE_CODE_SESSION_ID ? 'claude' : 'all');
}

/**
 * The user's project: the tool argument, the client's first root, or our cwd.
 * null when unknown — e.g. a Codex plugin starts us inside our own install folder.
 */
function projectCwd(a, roots) {
  if (a.project_path) return path.resolve(a.project_path);
  if (roots.length) return roots[0];
  const cwd = process.cwd();
  if (cwd === PACKAGE_ROOT || cwd.startsWith(PACKAGE_ROOT + path.sep)) return null;
  return cwd;
}

const text = (t, isError = false) => ({ content: [{ type: 'text', text: t }], ...(isError ? { isError: true } : {}) });

async function callTool(name, a, { clientName, roots }) {
  const cwd = projectCwd(a, roots);
  const from = sourceFor(a, clientName);
  switch (name) {
    case 'list_sessions': {
      const outsideProject = !cwd || (!a.project_path && !roots.length && from === 'claude' && !findProjectDir(cwd));
      const all = !!a.all_projects || outsideProject;
      const rows = listAll({ cwd, all, limit: a.limit ?? 20, query: a.search, from });
      if (!rows.length) return text(all ? 'No sessions found on this computer.' : `No sessions for ${cwd}. Try all_projects: true.`);
      const here = new Set([process.env.CLAUDE_CODE_SESSION_ID, process.env.CODEX_THREAD_ID].filter(Boolean));
      const lines = rows.map(
        (r) =>
          `- ${r.id}${here.has(r.id) ? ' (this session)' : ''} — ${HARNESS[r.source === 'codex' ? 'codex' : 'claude'].product} — ${truncate(r.title ?? '(untitled)', 80)} · ${fmtTime(r.modified ?? new Date(r.mtimeMs).toISOString())} · ${fmtBytes(r.size)}${r.cwd ? ` · ${r.cwd}` : ''}`,
      );
      return text(`${rows.length} session${rows.length === 1 ? '' : 's'}, newest first:\n${lines.join('\n')}`);
    }
    case 'read_session': {
      const info = resolveAny(a.session, { cwd, from });
      const opts = { detail: a.detail ?? 'conversation', thinking: a.thinking, maxOutput: a.max_output ?? 4000, redact: !!a.redact };
      const key = JSON.stringify([info.file, info.size, info.mtimeMs, opts]);
      if (readCache?.key !== key) {
        const talk = opts.detail === 'conversation'; // shows no tools or subagents, so don't load them
        readCache = null; // free the last one first
        let model = await loadAny(info, { subagents: !talk, lean: talk, media: false });
        if (opts.redact) model = redactDeep(model);
        readCache = { key, md: renderMarkdown(model, { ...opts, assets: null }) };
      }
      const md = readCache.md;
      const offset = Math.max(0, a.offset ?? 0);
      const max = a.max_chars ?? 60000;
      const page = md.slice(offset, offset + max);
      const end = offset + page.length;
      const footer = end < md.length ? `\n\n[unabridged: characters ${offset}–${end} of ${md.length}. Call read_session again with offset=${end} for more.]` : `\n\n[unabridged: end of transcript, ${md.length} characters.]`;
      return text(page + footer);
    }
    case 'export_session': {
      const r = await exportSession({
        session: a.session,
        from,
        cwd: cwd ?? os.homedir(),
        sessionCwd: cwd,
        formats: a.formats,
        detail: a.detail ?? 'conversation',
        thinking: a.thinking,
        outDir: a.output_dir,
        redact: !!a.redact,
        subagents: a.include_subagents !== false,
        images: a.include_images !== false,
        maxOutput: a.max_output ?? 0,
        raw: !!a.raw,
      });
      return text(describeResult(r));
    }
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

parentPort.on('message', async ({ name, args, ...client }) => {
  let result;
  try {
    result = await callTool(name, args, client);
  } catch (e) {
    result = text(`Error: ${e.message}`, true);
  }
  parentPort.postMessage(result);
});
