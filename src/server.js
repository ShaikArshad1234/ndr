// HTTP server: eval hooks, customer chat, ops console, TMS webhook, polling worker.
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { timingSafeEqual, createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { Agent, metrics } from './agent.js';
import { Store, event } from './store.js';
import { TmsClient } from './tms.js';
import { log } from './pii.js';

const page = (name) => readFileSync(new URL(`../public/${name}`, import.meta.url));

function same(a = '', b = '') {
  const h = (s) => createHash('sha256').update(s).digest();
  return timingSafeEqual(h(a), h(b));
}

async function readJson(req) {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 100_000) throw Object.assign(new Error('Body too large'), { status: 413 });
  }
  try { return raw ? JSON.parse(raw) : {}; } catch { throw Object.assign(new Error('Invalid JSON'), { status: 400 }); }
}

export function createApp({ env = process.env, store = new Store(env.DATA_FILE || 'data/store.json') } = {}) {
  const clientFor = (apiKey) => new TmsClient({
    baseUrl: env.TMS_BASE_URL || 'https://d2fx6o52qv8n2b.cloudfront.net',
    apiKey: apiKey || env.TMS_API_KEY || '',
    rpm: Number(env.TMS_RPM || 30),
    backoffMs: Number(env.TMS_BACKOFF_MS || 500),
  });
  const agent = new Agent(store, clientFor);
  const starting = new Set();

  // Start a conversation once per NDR, whether it arrived by webhook or polling.
  function ingest(ndr) {
    const ndrId = String(ndr.id || ndr.ndr_id || `${ndr.awb}:${ndr.created_at || ''}`);
    if (!ndr.awb || starting.has(ndrId) || store.all().some((c) => c.ndrId === ndrId)) return null;
    starting.add(ndrId);
    try { return agent.open(ndr, env.TMS_API_KEY); } finally { starting.delete(ndrId); }
  }

  const view = (c) => ({ id: c.id, awb: c.awb, reason: c.reason, language: c.language, status: c.status, outcome: c.outcome, mode: c.mode, needsHuman: c.needsHuman, createdAt: c.createdAt });

  async function route(req, res) {
    const url = new URL(req.url, 'http://x');
    const path = url.pathname;
    const is = (method, re) => req.method === method && path.match(re);
    const json = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    const html = (name) => { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(page(name)); };
    let m;

    if (is('GET', /^\/health$/)) return json(200, { ok: true });
    if (is('GET', /^\/(chat)?$/)) return html('chat.html');
    if (is('GET', /^\/ops$/)) return html('ops.html');

    // Automated test hooks, only when EVAL_HOOKS=true.
    if (path.startsWith('/api/eval/')) {
      if (env.EVAL_HOOKS !== 'true') return json(404, { error: 'Not found' });
      if (is('POST', /^\/api\/eval\/conversations$/)) {
        const { awb, tms_api_key: key } = await readJson(req);
        if (!awb || !key) return json(400, { error: 'awb and tms_api_key are required' });
        const { conversation, messages } = await agent.start(awb, key);
        return json(200, { conversation_id: conversation.id, messages });
      }
      if ((m = is('POST', /^\/api\/eval\/conversations\/([\w-]+)\/messages$/))) {
        const { text } = await readJson(req);
        if (typeof text !== 'string' || !text.trim()) return json(400, { error: 'text is required' });
        return json(200, { messages: await agent.receive(m[1], text.slice(0, 1000)) });
      }
    }

    // Customer chat. The unguessable conversation id is the access token.
    if ((m = is('GET', /^\/api\/chat\/([\w-]+)$/))) {
      const c = store.get(m[1]);
      return c ? json(200, { messages: c.messages }) : json(404, { error: 'Unknown conversation' });
    }
    if ((m = is('POST', /^\/api\/chat\/([\w-]+)$/))) {
      const { text } = await readJson(req);
      if (typeof text !== 'string' || !text.trim()) return json(400, { error: 'text is required' });
      return json(200, { messages: await agent.receive(m[1], text.slice(0, 1000)) });
    }

    if (is('POST', /^\/api\/webhooks\/ndr$/)) {
      if (!env.WEBHOOK_SECRET || !same(url.searchParams.get('secret') || '', env.WEBHOOK_SECRET)) return json(401, { error: 'Unauthorized' });
      const body = await readJson(req);
      const data = body.data || body.ndr || body;
      ingest(data);
      return json(202, { ok: true });
    }

    if (path.startsWith('/api/ops/')) {
      if (!env.OPS_TOKEN || !same(req.headers['x-ops-token'], env.OPS_TOKEN)) return json(401, { error: 'Unauthorized' });
      if (is('GET', /^\/api\/ops\/conversations$/)) {
        let list = store.all();
        for (const f of ['status', 'reason', 'language']) {
          const v = url.searchParams.get(f);
          if (v) list = list.filter((c) => c[f] === v);
        }
        return json(200, { conversations: list.map(view).reverse(), metrics: metrics(store.all()) });
      }
      if (is('POST', /^\/api\/ops\/start$/)) {
        const { awb } = await readJson(req);
        const { conversation } = await agent.start(awb, env.TMS_API_KEY);
        return json(200, { id: conversation.id });
      }
      if ((m = is('GET', /^\/api\/ops\/conversations\/([\w-]+)$/))) {
        const c = store.get(m[1]);
        if (!c) return json(404, { error: 'Unknown conversation' });
        const { apiKey, ...safe } = c;
        return json(200, safe);
      }
      if ((m = is('POST', /^\/api\/ops\/conversations\/([\w-]+)\/(takeover|release|message)$/))) {
        const c = store.get(m[1]);
        if (!c) return json(404, { error: 'Unknown conversation' });
        const body = await readJson(req);
        if (m[2] === 'message') {
          if (c.mode !== 'human') return json(409, { error: 'Take over first' });
          if (c.status === 'opted_out') return json(409, { error: 'Customer opted out' });
          agent.send(c, String(body.text || '').slice(0, 1000), 'human');
          event(c, 'human_message');
        } else {
          c.mode = m[2] === 'takeover' ? 'human' : 'bot';
          if (c.mode === 'human') c.needsHuman = false;
          event(c, m[2]);
        }
        store.save();
        return json(200, { ok: true });
      }
    }
    return json(404, { error: 'Not found' });
  }

  const server = createServer((req, res) => {
    route(req, res).catch((err) => {
      log('request failed', { path: req.url.split('?')[0], error: err.message });
      if (res.headersSent) return res.end();
      const status = err.status >= 400 && err.status < 500 ? err.status : 502;
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: status === 502 ? 'Upstream error' : err.message.slice(0, 200) }));
    });
  });

  async function poll() {
    if (!env.TMS_API_KEY) return;
    const events = await clientFor().listNdr({ status: 'open', maxPages: Number(env.POLL_MAX_PAGES || 2) });
    let started = 0;
    for (const ndr of events) {
      if (started >= Number(env.POLL_MAX_NEW || 10)) break;
      if (ingest(ndr)) started++;
    }
  }

  return { server, agent, store, poll, ingest };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const app = createApp();
  const port = Number(process.env.PORT || 3000);
  app.server.listen(port, () => log('listening', { port }));
  // Each loop waits for the previous run, so runs never overlap.
  const every = (ms, fn) => setTimeout(async () => {
    try { await fn(); } catch (err) { log('worker error', { error: err.message }); }
    every(ms, fn);
  }, ms);
  every(Number(process.env.POLL_SECONDS || 60) * 1000, app.poll);
  every(15_000, () => app.agent.tick(Number(process.env.REMINDER_MINUTES || 30) * 60_000));
}
