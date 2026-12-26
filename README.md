# Dellivery NDR Rescue

Contacts customers after a failed delivery on a WhatsApp-style chat (English, Hindi, Hinglish, Tamil), confirms what they want, and writes it back to the TMS. Node 20+, no dependencies.

## Run locally
```bash
npm test
# create a sandbox key (once)
curl -X POST https://d2fx6o52qv8n2b.cloudfront.net/v1/sandbox/tenants \
  -H 'Content-Type: application/json' -d '{"name":"my-team"}'
cp .env.example .env      # paste the key, set OPS_TOKEN
node --env-file=.env src/server.js
```
Open `http://localhost:3000/ops`, enter the ops token, type an AWB and press **Start conversation**, then **Open customer chat**.

## Deploy (Render)
1. Push this folder to a new public GitHub repo.
2. New → Web Service → pick the repo. Runtime: Docker.
3. Add the variables from `.env.example`.
4. Attach a persistent disk at `/app/data`, or data is lost on restart.

The live link must stay up until 31 Jan. A host that sleeps when idle stops reminders and polling.

## Webhook (optional)
Register `https://YOUR-APP/api/webhooks/ndr?secret=WEBHOOK_SECRET` with `POST /v1/webhooks`. Polling works without it.

## Test hooks
Set `EVAL_HOOKS=true`.
- `POST /api/eval/conversations` `{"awb","tms_api_key"}`
- `POST /api/eval/conversations/{id}/messages` `{"text"}`

## Eval
`npm run eval -- conversations.json` (edit the adapter at the top of `scripts/eval.js` to match the file).

## Brand settings
`brands.json`: languages, allowed actions, greeting.
