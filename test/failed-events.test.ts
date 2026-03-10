import { afterEach, describe, expect, it } from "vitest";
import { createTestApp } from "./helpers/test-app.js";

let cleanup: (() => Promise<void>) | null = null;

afterEach(async () => {
  if (cleanup) {
    await cleanup();
    cleanup = null;
  }
});

describe("failed-events and replay", () => {
  it("records at least one downstream failure in failed-events", async () => {
    const setup = await createTestApp("alwaysFail");
    cleanup = setup.cleanup;

    const payload = {
      eventId: "evt-fail-1",
      orderId: "ord-fail-1",
      occurredAt: new Date().toISOString(),
      amount: 2500,
      currency: "USD"
    };

    const response = await setup.app.inject({
      method: "POST",
      url: "/events/order-paid",
      payload
    });

    expect(response.statusCode).toBe(202);

    const failedEvents = await setup.app.inject({ method: "GET", url: "/failed-events" });
    expect(failedEvents.statusCode).toBe(200);
    expect(failedEvents.json().length).toBeGreaterThan(0);
  });

  it("replays a failed event by id", async () => {
    const setup = await createTestApp("alwaysFail");
    cleanup = setup.cleanup;

    const payload = {
      eventId: "evt-replay-1",
      orderId: "ord-replay-1",
      occurredAt: new Date().toISOString(),
      amount: 3000,
      currency: "USD"
    };

    await setup.app.inject({
      method: "POST",
      url: "/events/order-paid",
      payload
    });

    const failedEvents = await setup.app.inject({ method: "GET", url: "/failed-events" });
    const first = failedEvents.json()[0];

    const replayResponse = await setup.app.inject({
      method: "POST",
      url: `/replay/${first.id}`
    });

    expect(replayResponse.statusCode).toBe(200);
    expect(replayResponse.json().failedEventId).toBe(first.id);
  });

  it("does not double-fulfill when replaying an event that was already fulfilled", async () => {
    // failOncePerOrder: attempt 1 fails (records a failed_events entry),
    // attempt 2 succeeds — so the event IS fulfilled inside the original call.
    // Replaying that failed_events record must be a no-op.
    const setup = await createTestApp("failOncePerOrder");
    cleanup = setup.cleanup;

    const payload = {
      eventId: "evt-replay-guard",
      orderId: "ord-replay-guard",
      occurredAt: new Date().toISOString(),
      amount: 1000,
      currency: "USD"
    };

    const res = await setup.app.inject({
      method: "POST",
      url: "/events/order-paid",
      payload
    });
    expect(res.statusCode).toBe(202);
    // Event ultimately fulfilled (with one retry)
    expect(setup.getFulfilledCount(payload.orderId)).toBe(1);

    // A failed_events record exists from the first-attempt failure
    const failedEvents = await setup.app.inject({ method: "GET", url: "/failed-events" });
    expect(failedEvents.json().length).toBeGreaterThan(0);
    const record = failedEvents.json()[0];

    // Replaying must return already_processed and must NOT call fulfillShipment again
    const replayRes = await setup.app.inject({
      method: "POST",
      url: `/replay/${record.id}`
    });
    expect(replayRes.statusCode).toBe(200);
    expect(replayRes.json().result.status).toBe("already_processed");
    expect(setup.getFulfilledCount(payload.orderId)).toBe(1);
  });

  it("does not create duplicate failed_events rows on replay failure", async () => {
    const setup = await createTestApp("alwaysFail");
    cleanup = setup.cleanup;

    const payload = {
      eventId: "evt-no-dup-fail",
      orderId: "ord-no-dup-fail",
      occurredAt: new Date().toISOString(),
      amount: 500,
      currency: "USD"
    };

    await setup.app.inject({ method: "POST", url: "/events/order-paid", payload });

    const before = await setup.app.inject({ method: "GET", url: "/failed-events" });
    const countBefore = before.json().filter((e: { eventId: string }) => e.eventId === payload.eventId).length;
    expect(countBefore).toBe(1);

    // Replay also fails — should not insert a second failed_events row
    const record = before.json()[0];
    await setup.app.inject({ method: "POST", url: `/replay/${record.id}` });

    const after = await setup.app.inject({ method: "GET", url: "/failed-events" });
    const countAfter = after.json().filter((e: { eventId: string }) => e.eventId === payload.eventId).length;
    expect(countAfter).toBe(1);
  });
});
