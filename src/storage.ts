import fs from 'fs';
import path from 'path';
import type { KeyValueStorage } from './types';

/**
 * Persistent string key/value store backed by one JSON file. Reads are served
 * from memory; writes are coalesced and flushed atomically (write temp file,
 * then rename) so a crash mid-write cannot corrupt existing state.
 */
export class JsonFileStorage implements KeyValueStorage {
    private data: Record<string, string> = {};
    private flushTimer: ReturnType<typeof setTimeout> | undefined;
    private dirty = false;

    constructor(readonly file: string, private flushDelayMs = 250) {
        try {
            const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
            if (parsed && typeof parsed === 'object')
                for (const [k, v] of Object.entries(parsed))
                    if (typeof v === 'string') this.data[k] = v;
        } catch (e: any) {
            if (e?.code !== 'ENOENT') throw new Error(`cannot read state file ${file}: ${e?.message || e}`);
        }
    }

    getItem(key: string): string | null {
        return Object.prototype.hasOwnProperty.call(this.data, key) ? this.data[key] : null;
    }

    setItem(key: string, value: string): void {
        if (this.data[key] === value) return;
        this.data[key] = String(value);
        this.scheduleFlush();
    }

    removeItem(key: string): void {
        if (!Object.prototype.hasOwnProperty.call(this.data, key)) return;
        delete this.data[key];
        this.scheduleFlush();
    }

    keys(): string[] {
        return Object.keys(this.data);
    }

    private scheduleFlush() {
        this.dirty = true;
        if (this.flushTimer) return;
        this.flushTimer = setTimeout(() => {
            this.flushTimer = undefined;
            this.flush();
        }, this.flushDelayMs);
    }

    /** Write pending changes now (also called on shutdown). */
    flush(): void {
        if (this.flushTimer) { clearTimeout(this.flushTimer); this.flushTimer = undefined; }
        if (!this.dirty) return;
        this.dirty = false;
        fs.mkdirSync(path.dirname(this.file), { recursive: true });
        const tmp = `${this.file}.${process.pid}.tmp`;
        // State holds camera credentials: keep it private to the service user.
        fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2) + '\n', { mode: 0o600 });
        fs.renameSync(tmp, this.file);
    }

    /** Delete the backing file (used when a camera is removed). */
    destroy(): void {
        if (this.flushTimer) { clearTimeout(this.flushTimer); this.flushTimer = undefined; }
        this.dirty = false;
        this.data = {};
        try { fs.unlinkSync(this.file); } catch { }
    }
}
