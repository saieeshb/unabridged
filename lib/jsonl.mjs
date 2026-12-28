// Reading JSONL transcripts of any size: line by line, in small chunks, so neither the
// file nor its decompressed text is ever held in memory whole.
//
// Don't go back to one big buffer. Past 2 GiB, Buffer.indexOf() clamps its start offset to
// 2^31-1 and keeps returning a newline that was already read, so a line loop never ends.

import fs from 'node:fs';
import zlib from 'node:zlib';
import { constants as bufferConstants } from 'node:buffer';

export const canZstd = typeof zlib.zstdDecompressSync === 'function';
const isZst = (file) => file.endsWith('.zst');
const NEEDS_ZSTD = 'Reading archived Codex sessions (.jsonl.zst) needs Node.js 22.15 or newer.';

// Records the exporter never reads; skipped before JSON.parse to save time and memory
// (api-request blobs alone can be most of a transcript's size).
const SKIP_PREFIXES = ['{"type":"api-request', '{"type":"file-history', '{"type":"queue-operation', '{"type":"atis-latch', '{"type":"bridge-session', '{"type":"frame-link', '{"type":"artifact-', '{"type":"mode"'].map((p) => Buffer.from(p));

/** Feed it chunks; it calls onRecord for every whole JSON line and counts the lines it can't parse. */
class LineReader {
  constructor(onRecord) {
    this.onRecord = onRecord;
    this.bad = 0;
    this.pieces = []; // the unfinished line, joined once at its end (joining per chunk is quadratic)
    this.pending = 0;
  }

  push(chunk) {
    let start = 0;
    for (let i = chunk.indexOf(10); i !== -1; i = chunk.indexOf(10, start)) {
      this.#endLine(chunk.subarray(start, i));
      start = i + 1;
    }
    if (start < chunk.length) this.#hold(chunk.subarray(start));
  }

  end() {
    this.#endLine(Buffer.alloc(0));
  }

  #hold(piece) {
    this.pending += piece.length;
    // A line too long to become a string can't be parsed; count its bytes, don't keep them.
    if (this.pending > bufferConstants.MAX_STRING_LENGTH) this.pieces = [];
    else this.pieces.push(Buffer.from(piece));
  }

  #endLine(piece) {
    let line = piece;
    if (this.pending) {
      const length = this.pending + piece.length;
      line = length > bufferConstants.MAX_STRING_LENGTH ? null : Buffer.concat([...this.pieces, piece], length);
      this.pieces = [];
      this.pending = 0;
    }
    if (!line) return void this.bad++;
    if (!line.length || SKIP_PREFIXES.some((p) => line.length >= p.length && line.subarray(0, p.length).equals(p))) return;
    const s = line.toString('utf8');
    if (!s.trim()) return;
    let record;
    try {
      record = JSON.parse(s);
    } catch {
      this.bad++;
      return;
    }
    this.onRecord(record);
  }
}

/** Read a small, uncompressed JSONL file at once. For transcripts use forEachRecord. */
export function readJsonl(file) {
  const records = [];
  const lines = new LineReader((r) => records.push(r));
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(1024 * 1024);
    for (let n; (n = fs.readSync(fd, buf, 0, buf.length, null)) > 0; ) lines.push(buf.subarray(0, n));
    lines.end();
  } finally {
    fs.closeSync(fd);
  }
  return { records, bad: lines.bad };
}

/**
 * Call onRecord for each record of a transcript (.jsonl, or .jsonl.zst), in order.
 * Stops at the size the file had when opened, since a live session keeps growing.
 * @returns {Promise<number>} how many lines could not be parsed
 */
export async function forEachRecord(file, onRecord) {
  if (isZst(file) && !canZstd) throw new Error(NEEDS_ZSTD);
  const { size } = fs.statSync(file);
  if (!size) return 0;
  const lines = new LineReader(onRecord);
  const input = fs.createReadStream(file, { end: size - 1, highWaterMark: 1024 * 1024 });
  let source = input;
  if (isZst(file)) {
    source = zlib.createZstdDecompress({ chunkSize: 1024 * 1024 });
    input.on('error', (e) => source.destroy(e));
    input.pipe(source);
  }
  try {
    for await (const chunk of source) lines.push(chunk);
  } finally {
    input.destroy();
  }
  lines.end();
  return lines.bad;
}

/**
 * The first records of a transcript, reading only its start (and unpacking only that much
 * of an archive). Reads further only while `enough(records)` is false. Unreadable → [].
 */
export function headRecords(file, max, enough = (records) => records.length > 0) {
  const zst = isZst(file);
  if (zst && !canZstd) return [];
  const limit = (zst ? 4 : 32) * 1024 * 1024;
  const unpack = { finishFlush: zlib.constants.ZSTD_e_continue, maxOutputLength: 64 * 1024 * 1024 };
  let tooMuch = false;
  let records = [];
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    for (let len = (zst ? 64 : 512) * 1024; ; len = tooMuch ? len >> 2 : len * 4) {
      const buf = Buffer.alloc(Math.min(len, size));
      const bytes = buf.subarray(0, fs.readSync(fd, buf, 0, buf.length, 0));
      const whole = len >= size;
      let data = bytes;
      try {
        // e_continue: return what the available input unpacks to, rather than fail on the missing rest.
        if (zst) data = zlib.zstdDecompressSync(bytes, unpack);
      } catch (e) {
        if (e.code !== 'ERR_BUFFER_TOO_LARGE' || records.length || len < 256) throw e;
        tooMuch = true; // very repetitive text: try with less of it
        continue;
      }
      const lines = data.toString('utf8').split('\n');
      if (!whole) lines.pop(); // cut off
      records = [];
      for (const l of lines.slice(0, max)) {
        try {
          records.push(JSON.parse(l));
        } catch {
          /* blank or corrupt line */
        }
      }
      if (whole || tooMuch || len >= limit || lines.length >= max || enough(records)) break;
    }
  } catch {
    /* unreadable or damaged: use what was read */
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  return records;
}
