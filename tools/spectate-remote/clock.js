// Follows a recording while the game writes it, reading only the bytes added since the last read, and says how far
// into the game it has got: where the watching client's view of the game is. The game writes each sync step to the
// file as it plays it (every 60-125 ms), so this is the spectator's own clock.
// Layout: docs/replay-format/stream.md. Every integer is little-endian.
'use strict';
const fs = require('fs');

const META_BYTES = 32;
const CHECKSUM_BYTES = 360;        // u32 0 marker, 8 rows of 11 i32, u32 clock
const MAX_SYNC_MS = 10000;         // sanity bounds, far above anything seen (250 ms, 968 bytes, 328 bytes)
const MAX_ACTION_BYTES = 65536;
const MAX_CHAT_BYTES = 65536;
const STEPS_TO_TELL = 10;          // as replay-parse.js: this many syncs with no camera record is a watched game
const READ_CHUNK = 4 * 1024 * 1024;

class RecordingClock {
    constructor(file) {
        this.file = file;
        this.reset();
    }

    reset() {
        this.pos = -1;           // absolute offset of the next operation; -1 until the prefix is read
        this.nextChapter = 0;
        this.time = 0;           // game ms reached
        this.syncs = 0;
        this.cameras = 0;        // camera records: only a game the recording's owner plays has them
        this.ended = false;      // the postgame block was reached
        this.broken = null;      // why the walk stopped, if the file isn't what was expected
        this.size = 0;
        this.writtenAt = 0;      // the file's last write (ms since 1970)
    }

    // true: a game the owner only watches; false: one they're playing; null: too early to tell
    get watched() {
        if (this.cameras) return false;
        return this.syncs >= STEPS_TO_TELL ? true : null;
    }

    // Reads what was added. Returns true when the game time moved on.
    poll() {
        let st;
        try { st = fs.statSync(this.file); } catch (e) { return false; }
        this.writtenAt = st.mtimeMs;
        if (st.size < this.size) this.reset();          // written again from the start
        if (st.size === this.size || this.ended || this.broken) { this.size = st.size; return false; }
        const before = this.time;
        let fd;
        try {
            fd = fs.openSync(this.file, 'r');
            if (this.pos < 0) {
                const head = Buffer.alloc(8);
                if (fs.readSync(fd, head, 0, 8, 0) < 8) return false;
                const bodyStart = head.readUInt32LE(0);
                this.nextChapter = head.readUInt32LE(4);
                if (bodyStart < 8 || bodyStart > st.size) { if (bodyStart > 64 * 1024 * 1024) this.broken = 'prefix'; return false; }
                if (st.size < bodyStart + META_BYTES) return false;
                this.pos = bodyStart + META_BYTES;
            }
            // Read from the next operation to the end, in chunks; a record cut off at the end waits for the next read
            while (this.pos < st.size && !this.ended && !this.broken) {
                const len = Math.min(READ_CHUNK, st.size - this.pos);
                const buf = Buffer.alloc(len);
                const got = fs.readSync(fd, buf, 0, len, this.pos);
                const used = this.walk(buf.subarray(0, got), this.pos);
                if (used === 0) break;
                this.pos += used;
            }
            this.size = st.size;
        } catch (e) {
            // The game may hold the file for a moment; the next read gets it
        } finally {
            if (fd !== undefined) try { fs.closeSync(fd); } catch (e) { }
        }
        return this.time !== before;
    }

    // Walks whole operations in buf (which starts at absolute offset base). Returns the bytes used.
    walk(buf, base) {
        let at = 0;
        const has = n => at + n <= buf.length;
        while (has(4)) {
            const op = buf.readUInt32LE(at);
            // A saved chapter: the body resumes at the offset it gives
            if (this.nextChapter && base + at === this.nextChapter) {
                if (!has(8)) break;
                const resume = buf.readUInt32LE(at + 4);
                const next = has(12) ? buf.readUInt32LE(at + 8) : null;
                if (next === null) break;
                if (resume <= base + at) { this.broken = 'chapter'; break; }
                this.nextChapter = next;
                // The caller reads again from there
                return resume - base;
            }
            if (op === 1) {
                if (!has(8)) break;
                const n = buf.readUInt32LE(at + 4);
                if (n < 4 || n > MAX_ACTION_BYTES) { this.broken = 'action length'; break; }
                if (!has(12 + n)) break;
                if (buf.readUInt32LE(at + 8 + n) !== this.time) { this.broken = 'action clock'; break; }
                at += 12 + n;
            } else if (op === 2) {
                if (!has(12)) break; // the step, and the next u32 that says whether a checksum block follows
                const step = buf.readUInt32LE(at + 4);
                if (step > MAX_SYNC_MS) { this.broken = 'sync step'; break; }
                const checksum = buf.readUInt32LE(at + 8) === 0;
                if (checksum && !has(8 + CHECKSUM_BYTES)) break;
                this.time += step;
                this.syncs++;
                at += 8 + (checksum ? CHECKSUM_BYTES : 0);
            } else if (op === 3) {
                if (!has(16)) break;
                this.cameras++;
                at += 16;
            } else if (op === 4) {
                if (!has(12)) break;
                if (buf.readInt32LE(at + 4) !== -1) { this.broken = 'chat'; break; }
                const n = buf.readUInt32LE(at + 8);
                if (n > MAX_CHAT_BYTES) { this.broken = 'chat length'; break; }
                if (!has(12 + n)) break;
                at += 12 + n;
            } else if (op === 5) {
                if (!has(12)) break;
                at += 12;
            } else if (op === 6) {
                this.ended = true;
                break;
            } else {
                this.broken = `op ${op}`;
                break;
            }
        }
        return at;
    }
}

module.exports = { RecordingClock };
