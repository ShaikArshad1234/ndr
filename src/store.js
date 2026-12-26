// In-memory store with a JSON snapshot on disk. TMS API keys are never written to disk.
import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export class Store {
  constructor(file = null) {
    this.file = file;
    this.conversations = new Map();
    this.optedOut = new Set();
    if (!file) return;
    try {
      const data = JSON.parse(readFileSync(file, 'utf8'));
      for (const c of data.conversations) this.conversations.set(c.id, c);
      this.optedOut = new Set(data.optedOut);
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
  }
  save() {
    if (!this.file) return;
    mkdirSync(dirname(this.file), { recursive: true });
    const conversations = [...this.conversations.values()].map(({ apiKey, ...rest }) => rest);
    writeFileSync(`${this.file}.tmp`, JSON.stringify({ conversations, optedOut: [...this.optedOut] }));
    renameSync(`${this.file}.tmp`, this.file); // atomic: a crash cannot leave half a file
  }
  add(c) { this.conversations.set(c.id, c); this.save(); }
  get(id) { return this.conversations.get(id); }
  all() { return [...this.conversations.values()]; }
}

export function event(c, type, detail = {}) {
  c.timeline.push({ at: new Date().toISOString(), type, ...detail });
}
