// TMS client: rate limiting, retries with backoff, pagination, idempotent writes.
import { createHash } from 'node:crypto';
import { log } from './pii.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const hash = (s) => createHash('sha256').update(s).digest('hex');

export class TmsError extends Error {
  constructor(message, status) { super(message); this.status = status; }
}

// Sliding window limiter: at most `limit` calls in any `windowMs`. One per API key.
class RateLimiter {
  constructor(limit, windowMs = 60_000) { this.limit = limit; this.windowMs = windowMs; this.calls = []; this.chain = Promise.resolve(); }
  take() {
    // Queue callers so two requests can never claim the same free slot.
    this.chain = this.chain.then(async () => {
      for (;;) {
        const now = Date.now();
        this.calls = this.calls.filter((t) => now - t < this.windowMs);
        if (this.calls.length < this.limit) { this.calls.push(now); return; }
        await sleep(this.windowMs - (now - this.calls[0]) + 5);
      }
    });
    return this.chain;
  }
}
const limiters = new Map();

export class TmsClient {
  constructor({ baseUrl, apiKey, rpm = 30, retries = 5, backoffMs = 500, timeoutMs = 10_000 }) {
    Object.assign(this, { baseUrl: baseUrl.replace(/\/$/, ''), apiKey, retries, backoffMs, timeoutMs });
    const id = `${this.baseUrl}|${hash(apiKey)}`;
    if (!limiters.has(id)) limiters.set(id, new RateLimiter(rpm));
    this.limiter = limiters.get(id);
  }

  async request(method, path, { body, idempotencyKey } = {}) {
    let lastError;
    for (let attempt = 0; attempt <= this.retries; attempt++) {
      await this.limiter.take();
      let retryAfterMs = 0;
      try {
        const headers = { Authorization: `Bearer ${this.apiKey}` };
        if (body) headers['Content-Type'] = 'application/json';
        // The SAME key goes on every retry, so a write whose response was lost is not applied twice.
        if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
        const res = await fetch(this.baseUrl + path, {
          method, headers, body: body ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        const text = await res.text();
        if (res.ok) return text ? JSON.parse(text) : {};
        lastError = new TmsError(`${method} ${path} -> ${res.status} ${text.slice(0, 200)}`, res.status);
        // Other 4xx errors will not fix themselves.
        if (res.status !== 429 && res.status < 500) throw lastError;
        retryAfterMs = Number(res.headers.get('retry-after') || 0) * 1000;
      } catch (err) {
        if (err instanceof TmsError) throw err;
        lastError = new TmsError(`${method} ${path} failed: ${err.message}`, 0); // network, timeout, bad JSON
      }
      if (attempt < this.retries) {
        const backoff = this.backoffMs * 2 ** attempt * (0.5 + Math.random() / 2);
        log('tms retry', { path, attempt: attempt + 1, error: lastError.message });
        await sleep(Math.max(retryAfterMs, backoff));
      }
    }
    throw lastError;
  }

  async listNdr({ status = 'open', perPage = 50, maxPages = 100 } = {}) {
    const items = [];
    let page = 1;
    for (let i = 0; page && i < maxPages; i++) {
      const res = await this.request('GET', `/v1/ndr?status=${status}&page=${page}&per_page=${perPage}`);
      items.push(...listOf(res));
      page = res.next_page;
    }
    return items;
  }

  async getNdr(awb) {
    const res = await this.request('GET', `/v1/ndr?awb=${encodeURIComponent(awb)}`);
    const rows = listOf(res);
    return rows.find((r) => r.awb === awb) || (res.awb === awb ? res : null);
  }

  getShipment(awb) { return this.request('GET', `/v1/shipments/${encodeURIComponent(awb)}`); }

  async checkPincode(pincode) {
    try {
      const r = await this.request('GET', `/v1/pincodes/${pincode}`);
      return { serviceable: (r.serviceable ?? r.is_serviceable ?? true) !== false, city: r.city };
    } catch (err) {
      if (err.status === 404 || err.status === 400) return { serviceable: false };
      throw err;
    }
  }

  // action: reattempt | address | payment-mode | rto | opt-out
  write(awb, action, body, idempotencyKey) {
    return this.request('POST', `/v1/shipments/${encodeURIComponent(awb)}/${action}`, { body, idempotencyKey });
  }

  registerWebhook(url) { return this.request('POST', '/v1/webhooks', { body: { url } }); }
}

export function listOf(res) {
  if (Array.isArray(res)) return res;
  return res.data || res.items || res.results || res.ndr || res.events || [];
}

// Same shipment + same NDR + same change = same key.
export function idempotencyKey(awb, ndrId, action, body) {
  return hash(JSON.stringify([awb, ndrId, action, body])).slice(0, 40);
}
