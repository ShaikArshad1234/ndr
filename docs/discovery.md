# Discovery note: Dellivery NDR Rescue

> Draft from the public problem statement only. Add findings from the client brief and kick-off transcript before submitting.

## Users
- **Ops agent:** handles failed deliveries, today by phone.
- **End customer:** cash-on-delivery buyer; writes in English, Hindi, Hinglish or Tamil.
- **Ops head:** accountable for RTO cost and wrong actions.
- **Brand:** pays ₹150 to ₹200 for every return.

## Today's process
Delivery fails → NDR event in the TMS → ops calls the customer by hand → ops updates the TMS. About 18% of COD orders fail on the first attempt.

## Success metrics
| Metric | Definition | How measured |
|---|---|---|
| Re-attempt success | Rescued shipments delivered / rescued shipments | TMS delivery status |
| RTO rate | RTOs / NDRs, compared with a hold-out group still handled by phone | TMS |
| Contact response | Customers who reply / contacted | Console |
| Resolution | Resolved / contacted, and median time | Console |
| Wrong actions | Writes the customer disputes / all writes (target: 0) | Weekly audit of timelines |
| Cost per rescue | LLM plus messaging cost / rescues | Console |

"Rescued" in the console means a re-attempt was scheduled. It is not the same as delivered; week 1 must measure the gap.

## Scope
NDR intake, chat in four languages, confirmed write-backs (re-attempt, address, prepaid, RTO, opt-out), one reminder, ops console with takeover.

## Non-scope
Real WhatsApp Business onboarding, voice calls, payment collection, refunds or discounts, multiple server instances.

## Key decisions
- Nothing changes in the TMS (except opt-out) until the customer confirms.
- Replies are fixed templates. An LLM, if enabled, only picks an intent label.

## Risks
| Risk | Mitigation |
|---|---|
| Wrong reschedule or RTO | Explicit confirmation, idempotency keys, timeline |
| Customer message misread | Re-ask when unsure; human takeover |
| 30 requests/minute limit under load | Queueing limiter, capped polling |
| Lost responses from the TMS | Retry with the same idempotency key |
| PII exposure | Masked logs and prompts; token on ops API |
| Restart loses data on ephemeral hosting | Use a persistent disk; move to a database next |
