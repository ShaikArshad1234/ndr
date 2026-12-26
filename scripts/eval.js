// Replays sample conversations offline and reports outcome accuracy.
// Usage: npm run eval -- path/to/conversations.json   (JSON array or JSON Lines)
// Adjust the three adapter functions below to match the pilot pack's field names.
import { readFileSync } from 'node:fs';
import { Agent } from '../src/agent.js';
import { Store } from '../src/store.js';

const turnsOf = (s) => (s.messages || s.turns || s.conversation || [])
  .filter((m) => /customer|user/i.test(m.role || m.from || m.sender || ''))
  .map((m) => m.text || m.content || m.message);
const expectedOf = (s) => String(s.expected_outcome || s.outcome || s.label || '').toLowerCase();
const reasonCodeOf = (s) => s.reason_code || s.ndr_reason || s.reason || 'unreachable';

function normalise(label) {
  if (/opt|stop/.test(label)) return 'opted_out';
  if (/rto|cancel|refus/.test(label)) return 'rto';
  if (/resched|reattempt|slot/.test(label)) return 'reattempt';
  if (/address/.test(label)) return 'address_updated';
  if (/prepaid/.test(label)) return 'prepaid';
  return 'none';
}

const file = process.argv[2];
if (!file) { console.error('Usage: npm run eval -- <file>'); process.exit(1); }
const raw = readFileSync(file, 'utf8').trim();
const parsed = raw.startsWith('[') ? JSON.parse(raw) : raw.split('\n').map((line) => JSON.parse(line));
const samples = Array.isArray(parsed) ? parsed : parsed.conversations;

const fakeTms = { write: async () => ({}), checkPincode: async () => ({ serviceable: true }) };
const agent = new Agent(new Store(), () => fakeTms);
let correct = 0;
let scored = 0;
const misses = {};

for (const [i, sample] of samples.entries()) {
  const turns = turnsOf(sample);
  if (!turns.length || !expectedOf(sample)) continue;
  const { conversation: c } = agent.open({ awb: `EVAL${i}`, reason_code: reasonCodeOf(sample), language: sample.language }, 'eval');
  for (const text of turns) await agent.receive(c.id, text);
  if (c.pending) await agent.receive(c.id, 'yes'); // recordings may stop before our confirmation
  const want = normalise(expectedOf(sample));
  const got = c.outcome || 'none';
  scored++;
  if (got === want) correct++;
  else misses[`${want} -> ${got}`] = (misses[`${want} -> ${got}`] || 0) + 1;
}

if (!scored) console.log('No samples matched. Check the adapter functions at the top of scripts/eval.js.');
else console.log({ scored, accuracyPct: Math.round((correct / scored) * 1000) / 10, misses });
