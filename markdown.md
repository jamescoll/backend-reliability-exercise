# Add targeted tests for high-risk behavior; fix order-level terminal-status regression bug

## Overview

A coverage analysis of the test suite identified three gaps against the high-risk behaviors introduced in previous PRs. Writing the missing tests uncovered a **live production bug** — a second event for an already-fulfilled order could silently re-fulfill it.

---

## Coverage gaps identified

**① `POST /replay/:id` with an unknown ID returning 404 was untested**
The route handler had the 404 branch but nothing exercised it. A future refactor of `getById` could silently break it.

**② Terminal-status guard for same `orderId`, different `eventId` was untested — and revealed a real bug**
See below.

**③ The existing replay smoke test proved almost nothing**
`"replays a failed event by id"` used `alwaysFail` mode, so the replay always also failed. The test only verified the HTTP response shape — it said nothing about what happened to the order or whether the result indicated success or failure.

---

## Bug found and fixed

**Symptom:** A second `OrderPaid` event carrying a different `eventId` but the same `orderId` as an already-fulfilled order would call `fulfillShipment` again, producing a duplicate fulfillment.

**Root cause:** The event-level `processedEventsRepository.has(event.eventId)` check only catches exact `eventId` duplicates. A new `eventId` passes that gate unconditionally. While `upsertReceived`'s `CASE WHEN orders.status IN ('fulfilled','failed')` guard correctly preserved the status in the `orders` table, the very next line — `ordersRepository.updateStatus(event.orderId, "processing", event.eventId)` — is an unconditional `UPDATE` that immediately overwrote it. The order was then handed off to the retry loop and `fulfillShipment` was called.

**Fix** — `src/services/process-order-paid.ts`:

An order-level terminal-status check is added immediately after the event-level `has()` check:

```ts
const existingOrder = deps.ordersRepository.getByOrderId(event.orderId);
if (existingOrder?.status === "fulfilled") {
  logger.info("Order already fulfilled — skipping processing");
  return { ok: true, status: "already_processed", ... };
}
```

This closes the gap between event-level deduplication (same `eventId`) and order-level deduplication (same `orderId`, any `eventId`). The comment in the code explicitly explains why both checks are necessary.

---

## Changes

### `src/services/process-order-paid.ts`

Added an order-level guard after the existing `processedEventsRepository.has()` check. If `getByOrderId` returns an order with `status === "fulfilled"`, processing exits immediately with `"already_processed"` before any mutable state is touched.

### `test/order-paid.test.ts`

Added: **`does not regress a fulfilled order when a second event arrives with a different eventId`**
Sends two events for the same `orderId` with different `eventId` values. Asserts `order.status === "fulfilled"` and `getFulfilledCount === 1` after the second delivery. This is the test that exposed the bug.

### `test/failed-events.test.ts`

Added: **`returns 404 when replaying an unknown failed-event id`**
Sends `POST /replay/does-not-exist`, asserts `statusCode === 404` and `status === "not_found"`.

Strengthened: **`replays a failed event by id and order remains failed when downstream is still down`**
Extended the existing replay smoke test to assert `result.ok === false` and `order.status === "failed"` after the replay, explicitly documenting that this test covers the "downstream still down" scenario.

---

## Tests

All 12 tests pass (`npm test`).

| Test | File | What it verifies |
|---|---|---|
| `does not regress a fulfilled order when a second event arrives with a different eventId` | `order-paid.test.ts` | **Bug regression guard** — order-level terminal-status check |
| `returns 404 when replaying an unknown failed-event id` | `failed-events.test.ts` | Route 404 branch |
| `replays a failed event by id and order remains failed when downstream is still down` | `failed-events.test.ts` | Replay result shape + order status after failed replay |

---

## What remains untestable with the current fake client

The `replayedAt !== null` guard in `replayFailedEvent` cannot be exercised with existing `FulfillmentMode` values — no mode exhausts all 3 retries on the initial call and then succeeds on replay. Covering this path would require a new mode (e.g. `"failNTimes"`) that tracks call counts across invocations. Worth adding if the fake client is extended.
