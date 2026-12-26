// The orchestrator: a small state machine per shipment.
// collect details -> ask the customer to confirm -> write to the TMS -> tell the customer.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { extract, detectLanguage, parseAddress, llmIntent } from './nlu.js';
import { say } from './replies.js';
import { allowedDates, prettyDate, todayIST } from './dates.js';
import { idempotencyKey } from './tms.js';
import { event } from './store.js';
import { log } from './pii.js';

const BRANDS = JSON.parse(readFileSync(new URL('../brands.json', import.meta.url)));

export function reasonOf(ndr) {
  const r = String(ndr.reason_code || ndr.reason || ndr.ndr_reason || '').toLowerCase();
  if (/unreach|not.?reachable|no.?response|unavailable|not.?available/.test(r)) return 'unreachable';
  if (/address|pincode/.test(r)) return 'address';
  if (/not.?order|fake/.test(r)) return 'not_ordered';
  if (/refus|reject/.test(r)) return 'refused';
  return 'other';
}

function languageOf(ndr) {
  const l = String(ndr.language || ndr.lang || ndr.preferred_language || ndr.customer?.language || 'en').toLowerCase();
  if (l.startsWith('hinglish')) return 'hinglish';
  if (l.startsWith('hi')) return 'hi';
  if (l.startsWith('ta')) return 'ta';
  return 'en';
}

export class Agent {
  // clientFor(apiKey) returns a TmsClient.
  constructor(store, clientFor) { this.store = store; this.clientFor = clientFor; this.locks = new Map(); }

  // One message at a time per conversation, so two quick replies cannot double-write.
  withLock(id, fn) {
    const next = (this.locks.get(id) || Promise.resolve()).then(fn);
    this.locks.set(id, next.catch(() => {}));
    return next;
  }

  brand(c) { return BRANDS[c.brand] || BRANDS.default; }
  vars(c, extra = {}) { return { name: c.name, awb: c.awb, ...extra }; }
  dates() { return allowedDates().map(prettyDate).join(', '); }

  reply(c, key, extra) {
    const lang = this.brand(c).languages.includes(c.language) ? c.language : 'en';
    return this.send(c, say(lang, key, this.vars(c, extra)));
  }
  send(c, text, from = 'agent') {
    c.messages.push({ from, text, at: new Date().toISOString() });
    return { text };
  }

  async start(awb, apiKey) {
    const ndr = await this.clientFor(apiKey).getNdr(awb);
    if (!ndr) throw Object.assign(new Error('No NDR found for that awb'), { status: 404 });
    return this.open(ndr, apiKey);
  }

  open(ndr, apiKey) {
    const reason = reasonOf(ndr);
    const c = {
      id: randomUUID(), apiKey,
      awb: ndr.awb, ndrId: String(ndr.id || ndr.ndr_id || `${ndr.awb}:${ndr.created_at || ''}`),
      brand: ndr.brand || ndr.brand_id || ndr.brand_name || 'default',
      name: ndr.customer_name || ndr.customer?.name || '',
      reason, language: languageOf(ndr),
      status: 'awaiting_customer', mode: 'bot', outcome: null, needsHuman: false,
      pending: null, draft: {}, retryQueue: [], reminded: false, llmTokens: 0,
      createdAt: new Date().toISOString(), resolvedAt: null, messages: [], timeline: [],
    };
    event(c, 'ndr_received', { reason });
    if (this.store.optedOut.has(c.awb)) {
      c.status = 'opted_out';
      this.store.add(c);
      return { conversation: c, messages: [] };
    }
    const first = this.reply(c, reason);
    const greeting = this.brand(c).greeting;
    if (greeting) c.messages.at(-1).text = first.text = `${greeting} ${first.text}`;
    event(c, 'contacted');
    this.store.add(c);
    return { conversation: c, messages: [first] };
  }

  receive(id, text) {
    return this.withLock(id, async () => {
      const c = this.store.get(id);
      if (!c) throw Object.assign(new Error('Unknown conversation'), { status: 404 });
      const before = c.messages.length;
      c.messages.push({ from: 'customer', text, at: new Date().toISOString() });
      event(c, 'customer_message');
      try {
        await this.handle(c, text);
      } catch (err) {
        // A TMS read failed even after retries. Do not claim success.
        log('handle failed', { awb: c.awb, error: err.message });
        c.needsHuman = true;
        this.reply(c, 'pending');
      }
      this.store.save();
      return c.messages.slice(before + 1).map((m) => ({ text: m.text }));
    });
  }

  async handle(c, text) {
    if (c.status === 'opted_out') return;
    const x = extract(text);
    c.language = detectLanguage(text, c.language);

    // STOP always works, even during a human takeover.
    if (x.intent === 'opt_out') {
      this.store.optedOut.add(c.awb);
      c.status = 'opted_out';
      c.pending = null;
      c.outcome ||= 'opted_out';
      event(c, 'opted_out');
      await this.write(c, 'opt-out', {});
      return this.reply(c, 'optOut');
    }
    if (c.mode === 'human') return;

    const waitingForAddress = c.draft.wantsAddress || c.reason === 'address';
    if (!x.intent && !c.pending && !(waitingForAddress && text.length > 15)) {
      const llm = await llmIntent(text, [c.name]);
      if (llm) { x.intent = llm.intent; c.llmTokens += llm.tokens; }
    }

    if (x.intent === 'money') { c.needsHuman = true; event(c, 'escalated', { why: 'money request' }); return this.reply(c, 'money'); }
    if (x.intent === 'human') { c.needsHuman = true; event(c, 'escalated', { why: 'asked for human' }); return this.reply(c, 'human'); }

    if (c.pending) {
      const changed = x.pincode || (x.date && x.date !== c.pending.body.date) || (x.slot && x.slot !== c.pending.body.slot) || ['cancel', 'prepaid'].includes(x.intent) && actionFor(x.intent) !== c.pending.action;
      if (!changed && x.intent === 'yes') return this.commit(c);
      if (!changed && x.intent === 'no') { c.pending = null; c.draft = {}; return this.reply(c, 'other'); }
      if (!changed) return this.ask(c, c.pending);
      c.pending = null; // the customer changed their mind
    }

    if (x.abusive && !['reschedule', 'address', 'prepaid', 'landmark'].includes(x.intent)) {
      c.needsHuman = true;
      event(c, 'escalated', { why: 'abusive message' });
      return this.reply(c, 'polite');
    }

    if (x.landmark) c.draft.landmark = x.landmark;
    if (c.draft.pincode && !x.pincode) x.date = x.slot = null;
    if (x.date) c.draft.date = x.date;
    if (x.slot) c.draft.slot = x.slot;

    // Cancel words together with a delivery day is contradictory: ask, never guess a return.
    if (x.intent === 'cancel' && (x.date || x.slot)) return this.reply(c, 'choose');
    if (x.intent === 'cancel') return this.propose(c, 'rto', { reason: c.reason === 'not_ordered' ? 'customer says not ordered' : 'customer refused' });
    if (x.intent === 'prepaid') return this.propose(c, 'payment-mode', { mode: 'prepaid' });
    if (x.pincode) return this.address(c, text, x.pincode);
    // Pincode came in an earlier message, the street arrives now.
    if (c.draft.pincode && text.length > 10 && !['yes', 'no'].includes(x.intent)) return this.address(c, text, c.draft.pincode);
    if (x.date || x.slot || x.intent === 'reschedule') return this.schedule(c);
    if (waitingForAddress && text.length > 15) { c.draft.wantsAddress = true; return this.reply(c, 'askAddress'); }
    if (x.landmark) return this.reply(c, 'okLandmark', { landmark: x.landmark });
    if (x.intent === 'no') return this.reply(c, 'other');
    if (x.intent === 'yes' && c.status !== 'resolved') return this.schedule(c);
    return this.reply(c, c.status === 'resolved' ? 'closed' : 'offTopic');
  }

  schedule(c) {
    const { date, slot, landmark } = c.draft;
    if (date && !allowedDates(todayIST()).includes(date)) {
      delete c.draft.date;
      return this.reply(c, 'badDate', { dates: this.dates() });
    }
    if (!date) return this.reply(c, 'askDate', { dates: this.dates() });
    if (!slot) return this.reply(c, 'askSlot', { date: prettyDate(date) });
    return this.propose(c, 'reattempt', { date, slot, note: landmark ? `Landmark: ${landmark}` : 'Confirmed by customer on chat' });
  }

  async address(c, text, pincode) {
    const check = await this.clientFor(c.apiKey).checkPincode(pincode);
    if (!check.serviceable) return this.reply(c, 'badPin', { pincode });
    const parsed = parseAddress(text, pincode, check.city);
    // Only a pincode, no street: keep asking.
    if (parsed.line1.length < 6) { Object.assign(c.draft, { wantsAddress: true, pincode }); return this.reply(c, 'askAddress'); }
    delete c.draft.pincode;
    return this.propose(c, 'address', { ...parsed, landmark: c.draft.landmark || '' });
  }

  propose(c, action, body) {
    if (!this.brand(c).allowed.includes(action)) {
      c.needsHuman = true;
      return this.reply(c, 'human');
    }
    c.pending = { action, body };
    c.status = 'awaiting_confirmation';
    return this.ask(c, c.pending);
  }

  ask(c, { action, body }) {
    if (action === 'reattempt') return this.reply(c, 'cfReattempt', { date: prettyDate(body.date), slot: say(c.language, body.slot) });
    if (action === 'address') return this.reply(c, 'cfAddress', { address: [body.line1, body.landmark, body.city, body.pincode].filter(Boolean).join(', ') });
    if (action === 'payment-mode') return this.reply(c, 'cfPrepaid');
    return this.reply(c, 'cfCancel');
  }

  // Returns true when the TMS has accepted the write.
  async write(c, action, body) {
    const done = c.timeline.filter((e) => e.type === 'tms_write' && e.action === action);
    // Identical to what the TMS already holds: nothing to do.
    if (done.at(-1)?.body === JSON.stringify(body)) return true;
    // The count makes "evening -> morning -> evening" a new write, while retries of one write share a key.
    const key = idempotencyKey(c.awb, c.ndrId, action, { ...body, seq: done.length });
    // A newer choice replaces any older queued one.
    c.retryQueue = c.retryQueue.filter((q) => q.action !== action);
    try {
      if (!c.apiKey) c.apiKey = process.env.TMS_API_KEY;
      await this.clientFor(c.apiKey).write(c.awb, action, body, key);
      event(c, 'tms_write', { action, key, body: JSON.stringify(body) });
      return true;
    } catch (err) {
      // 4xx: the TMS rejected it. Otherwise queue it and retry later with the same key.
      const rejected = err.status >= 400 && err.status < 500 && err.status !== 429;
      if (!rejected) c.retryQueue.push({ action, body });
      c.needsHuman = true;
      event(c, 'tms_write_failed', { action, rejected, status: err.status });
      log('write failed', { awb: c.awb, action, error: err.message });
      return false;
    }
  }

  async commit(c) {
    const { action, body } = c.pending;
    c.pending = null;
    if (!(await this.write(c, action, body))) {
      c.status = 'write_pending';
      return this.reply(c, 'pending');
    }
    return this.applied(c, action, body);
  }

  applied(c, action, body) {
    c.status = 'awaiting_customer';
    if (action === 'reattempt') {
      this.resolve(c, 'reattempt');
      return this.reply(c, 'okReattempt', { date: prettyDate(body.date), slot: say(c.language, body.slot) });
    }
    if (action === 'rto') {
      this.resolve(c, 'rto');
      return this.reply(c, 'okCancel');
    }
    c.outcome = action === 'address' ? 'address_updated' : 'prepaid';
    c.draft.wantsAddress = false;
    // If the customer already gave a day, carry on to scheduling it.
    if (c.draft.date && c.draft.slot) return this.schedule(c);
    return this.reply(c, action === 'address' ? 'okAddress' : 'okPrepaid');
  }

  resolve(c, outcome) {
    c.status = 'resolved';
    c.outcome = outcome;
    c.resolvedAt = new Date().toISOString();
    c.draft = {};
    event(c, 'resolved', { outcome });
  }

  // Called by the worker: retry failed writes and send the single reminder.
  async tick(reminderMs, now = Date.now()) {
    for (const c of this.store.all()) {
      await this.withLock(c.id, async () => {
        if (c.retryQueue.length && (c.apiKey || process.env.TMS_API_KEY)) {
          const queued = c.retryQueue.splice(0);
          for (const { action, body } of queued) {
            if (await this.write(c, action, body) && action !== 'opt-out' && c.status !== 'opted_out') this.applied(c, action, body);
          }
        }
        const silent = !c.messages.some((m) => m.from === 'customer');
        if (silent && !c.reminded && c.mode === 'bot' && c.status === 'awaiting_customer' && now - Date.parse(c.createdAt) >= reminderMs) {
          c.reminded = true;
          this.reply(c, 'reminder');
          event(c, 'reminder_sent');
        }
      });
    }
    this.store.save();
  }
}

function actionFor(intent) { return intent === 'cancel' ? 'rto' : 'payment-mode'; }

export function metrics(list, { llmRupeesPer1k = 0.05, messageRupees = 0.12 } = {}) {
  const contacted = list.filter((c) => c.timeline.some((e) => e.type === 'contacted'));
  const resolved = contacted.filter((c) => c.status === 'resolved');
  const rescued = resolved.filter((c) => c.outcome === 'reattempt');
  const minutes = resolved.map((c) => (Date.parse(c.resolvedAt) - Date.parse(c.createdAt)) / 60000);
  const cost = contacted.reduce((sum, c) => sum + (c.llmTokens / 1000) * llmRupeesPer1k + c.messages.filter((m) => m.from !== 'customer').length * messageRupees, 0);
  const round = (n) => Math.round(n * 100) / 100;
  return {
    contacted: contacted.length,
    resolved: resolved.length,
    rescued: rescued.length,
    rescuedPct: contacted.length ? round((rescued.length / contacted.length) * 100) : 0,
    avgMinutesToResolve: minutes.length ? round(minutes.reduce((a, b) => a + b, 0) / minutes.length) : 0,
    costPerRescueRupees: rescued.length ? round(cost / rescued.length) : null,
  };
}
