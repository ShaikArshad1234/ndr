// End-to-end tests against a fake TMS that returns 500s and loses responses after a write.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createApp } from '../src/server.js';
import { Store } from '../src/store.js';
import { extract } from '../src/nlu.js';
import { maskText } from '../src/pii.js';
import { allowedDates, weekday } from '../src/dates.js';

const listen = (server) => new Promise((r) => server.listen(0, () => r(`http://127.0.0.1:${server.address().port}`)));

async function setup({ loseFirstResponse = false } = {}) {
  const writes = new Map(); // idempotency key -> write
  let lost = false;
  const tms = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const send = (status, data) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/v1/ndr') {
      const awb = url.searchParams.get('awb') || 'AWB1';
      return send(200, { data: [{ id: `ndr-${awb}`, awb, reason_code: 'CUSTOMER_UNREACHABLE', language: 'en', customer_name: 'Asha' }], next_page: null });
    }
    if (url.pathname.startsWith('/v1/pincodes/')) return send(200, { serviceable: !url.pathname.endsWith('999999'), city: 'Bengaluru' });
    const action = url.pathname.split('/').pop();
    writes.set(req.headers['idempotency-key'], { action, body: JSON.parse(body) });
    if (loseFirstResponse && !lost) { lost = true; return send(500, { error: 'response lost' }); }
    send(200, { ok: true });
  });
  const tmsUrl = await listen(tms);
  const app = createApp({ env: { TMS_BASE_URL: tmsUrl, TMS_BACKOFF_MS: '1', TMS_RPM: '1000', EVAL_HOOKS: 'true', OPS_TOKEN: 't' }, store: new Store() });
  const url = await listen(app.server);
  const post = async (path, body) => (await fetch(url + path, { method: 'POST', body: JSON.stringify(body) })).json();
  const start = async (awb) => (await post('/api/eval/conversations', { awb, tms_api_key: `key-${awb}` })).conversation_id;
  const say = (id, text) => post(`/api/eval/conversations/${id}/messages`, { text });
  return { writes, app, url, start, say, close: () => { app.server.close(); tms.close(); } };
}

test('reschedule writes once even when the TMS loses the response', async () => {
  const s = await setup({ loseFirstResponse: true });
  const id = await s.start('AWB1');
  const date = allowedDates().at(-1);
  await s.say(id, `${date} evening`);
  await s.say(id, 'yes');
  await s.say(id, 'yes');
  assert.deepEqual([...s.writes.values()].map((w) => w.body.slot), ['evening']);
  s.close();
});

test('changing the slot and changing back writes each time', async () => {
  const s = await setup();
  const id = await s.start('AWB7');
  const date = allowedDates().at(-1);
  for (const slot of ['evening', 'morning', 'evening']) {
    await s.say(id, `${date} ${slot}`);
    await s.say(id, 'yes');
  }
  assert.deepEqual([...s.writes.values()].map((w) => w.body.slot), ['evening', 'morning', 'evening']);
  s.close();
});

test('confirmed cancel marks RTO exactly once', async () => {
  const s = await setup({ loseFirstResponse: true });
  const id = await s.start('AWB2');
  await s.say(id, 'cancel it, I did not order this');
  assert.equal(s.writes.size, 0, 'nothing is written before confirmation');
  await s.say(id, 'yes');
  await s.say(id, 'yes');
  assert.deepEqual([...s.writes.values()].map((w) => w.action), ['rto']);
  s.close();
});

test('new address is checked, confirmed and written', async () => {
  const s = await setup();
  const id = await s.start('AWB3');
  const bad = await s.say(id, 'Flat 2, MG Road, 999999');
  assert.match(bad.messages[0].text, /cannot deliver/);
  await s.say(id, '12 Park Street, Indiranagar, 560038');
  await s.say(id, 'yes');
  const [w] = [...s.writes.values()];
  assert.equal(w.action, 'address');
  assert.equal(w.body.pincode, '560038');
  s.close();
});

test('STOP opts out and silences the agent', async () => {
  const s = await setup();
  const id = await s.start('AWB4');
  await s.say(id, 'STOP');
  assert.deepEqual((await s.say(id, 'tomorrow morning')).messages, []);
  assert.deepEqual([...s.writes.values()].map((w) => w.action), ['opt-out']);
  s.close();
});

test('money requests get no promise, and ops routes need a token', async () => {
  const s = await setup();
  const id = await s.start('AWB5');
  const r = await s.say(id, 'give me a discount');
  assert.match(r.messages[0].text, /cannot offer/);
  assert.equal((await fetch(`${s.url}/api/ops/conversations`)).status, 401);
  s.close();
});

test('exactly one reminder', async () => {
  const s = await setup();
  const id = await s.start('AWB6');
  await s.app.agent.tick(0);
  await s.app.agent.tick(0);
  assert.equal(s.app.store.get(id).messages.length, 2);
  s.close();
});

test('understanding in four languages', () => {
  const today = '2026-12-22';
  assert.deepEqual([extract('kal shaam ko bhejo', today).date, extract('kal shaam ko bhejo', today).slot], ['2026-12-23', 'evening']);
  assert.equal(extract('परसों सुबह', today).date, '2026-12-24');
  assert.equal(extract('நாளை காலை', today).slot, 'morning');
  assert.equal(extract('mujhe nahi chahiye', today).intent, 'cancel');
  assert.notEqual(extract("please don't cancel", today).intent, 'cancel');
  assert.notEqual(extract('stop by tomorrow', today).intent, 'opt_out');
});

test('PII is masked and Sundays are never offered', () => {
  const out = maskText('Asha 9876543210 a@b.com 560038', ['Asha']);
  assert.doesNotMatch(out, /Asha|98765|a@b|560038/);
  assert.ok(allowedDates('2026-12-26').every((d) => weekday(d) !== 0));
});

test('denials and vague answers never cause a write', () => {
  const today = '2026-12-22';
  for (const t of ['I never refused it! deliver tomorrow morning', 'maine mana nahi kiya', 'return mat karna']) assert.notEqual(extract(t, today).intent, 'cancel', t);
  assert.notEqual(extract('not correct', today).intent, 'yes');
  assert.equal(extract('45 2nd cross koramangala', today).date, null);
  assert.equal(extract('naalai kaalai anuppunga', today).slot, 'morning');
  assert.equal(extract('tomorrow after 5pm', today).slot, 'evening');
});

test('pincode first, street second', async () => {
  const s = await setup();
  const id = await s.start('AWB8');
  await s.say(id, '560034');
  await s.say(id, '45 2nd cross, Koramangala');
  await s.say(id, 'yes');
  const [w] = [...s.writes.values()];
  assert.deepEqual([w.action, w.body.pincode], ['address', '560034']);
  s.close();
});
