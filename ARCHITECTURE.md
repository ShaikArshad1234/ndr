# Architecture

```
TMS  --webhook / polling-->  server.js  -->  agent.js  <-->  chat.html (customer)
 ^                                            |    |
 +------------- tms.js (writes) -------------+    +-->  store.js  -->  ops.html
```

| File | Job |
|---|---|
| `src/tms.js` | Rate limit per key, retries with backoff and `Retry-After`, pagination, idempotency keys |
| `src/agent.js` | State machine, confirmation, write-back, reminder, metrics |
| `src/nlu.js` | Language, intent, date, slot, pincode, address; optional LLM fallback |
| `src/replies.js` | All customer-facing text |
| `src/dates.js` | IST dates: today to +3, no Sunday |
| `src/pii.js` | Masking for logs and prompts |
| `src/store.js` | JSON snapshot with atomic rename |

## States
`awaiting_customer` → `awaiting_confirmation` → `resolved`, with `write_pending` (TMS unreachable) and `opted_out`.

## Why a double reschedule cannot happen
1. Messages for one conversation are processed one at a time.
2. A write identical to the last successful one is skipped.
3. Retries of one write reuse one `Idempotency-Key`, so the TMS can ignore repeats.
4. A newer choice removes an older queued one.

Point 3 depends on the TMS honouring the header.

## Known limits
- Single process. The rate limiter, locks and store are in memory.
- A newer choice made while an earlier write's result is unknown is sent as a new write with the same sequence number but a different key; the latest write wins.
- Rule-based understanding will miss unusual phrasing.
- TMS response field names are read tolerantly because the sandbox docs do not specify them.
- Addresses are split by commas; city comes from the pincode check when available.
