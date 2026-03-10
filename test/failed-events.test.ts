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

  it("replays a failed event by id and order remains failed when downstream is still down", async () => {
    const setup = await createTestApp("alwaysFail");
    cleanup = setup.cleanup;

    const payload = {
      eventId: "evt-replay-1",
      orderId: "ord-replay-1",
      occurredAt: new Date().toISOString(),
      amount: 3000,
      currency: "USD"
    };

    await setup.app.inject({ method: "POST", url: "/events/order-paid", payload });

    const failedEvents = await setup.app.inject({ method: "GET", url: "/failed-events" });
    const first = failedEvents.json()[0];

    const replayResponse = await setup.app.inject({
      method: "POST",
      url: `/replay/${first.id}`
    });

    expect(replayResponse.statusCode).toBe(200);
    expect(replayResponse.json().failedEventId).toBe(first.id);
    // Replay also fails because downstream is always down — order stays failed
    expect(replayResponse.json().result.ok).toBe(false);
    const order = await setup.app.inject({ method: "GET", url: `/orders/${payload.orderId}` });
    expect(order.json().status).toBe("failed");
  });

  it("returns 404 when replaying an unknown failed-event id", async () => {
    const setup = await createTestApp("success");
    cleanup = setup.cleanup;

    const response = await setup.app.inject({
      method: "POST",
      url: "/replay/does-not-exist"
    });

    expect(response.statusCode).toBe(404);
    expect(response.json().status).toBe("not_found");
  });

  it("does not create a failed_events record when the event ultimately succeeds after a retry", async () => {
    // failOncePerOrder: attempt 1 fails, attempt 2 succeeds.
    // failed_events is only inserted after ALL retries are exhausted, so a
    // transient failure that ultimately succeeds must not leave a phantom record.
    const setup = await createTestApp("failOncePerOrder");
    cleanup = setup.cleanup;

    const payload = {
      eventId: "evt-no-phantom",
      orderId: "ord-no-phantom",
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
    expect(res.json().status).toBe("accepted_with_warnings");
    expect(setup.getFulfilledCount(payload.orderId)).toBe(1);

    // No failed_events record — the event was ultimately fulfilled
    const failedEvents = await setup.app.inject({ method: "GET", url: "/failed-events" });
    expect(failedEvents.json().length).toBe(0);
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

  it("marks order as failed (not processing) after all retries are exhausted", async () => {
    const setup = await createTestApp("alwaysFail");
    cleanup = setup.cleanup;

    const payload = {
      eventId: "evt-fail-status",
      orderId: "ord-fail-status",
      occurredAt: new Date().toISOString(),
      amount: 500,
      currency: "USD"
    };

    await setup.app.inject({ method: "POST", url: "/events/order-paid", payload });

    const order = await setup.app.inject({ method: "GET", url: `/orders/${payload.orderId}` });
    expect(order.statusCode).toBe(200);
    // Order must be "failed", not stuck in "processing"
    expect(order.json().status).toBe("failed");
  });

  it("updates failureReason on failed_events when replay also fails", async () => {
    // The fake client alternates error types by attempt count (odd → server_error,
    // even → timeout). The initial call exhausts 3 attempts ending on server_error;
    // the replay exhausts 3 more ending on timeout. The record should reflect the
    // most recent reason so operators see current diagnostic information.
    const setup = await createTestApp("alwaysFail");
    cleanup = setup.cleanup;

    const payload = {
      eventId: "evt-reason-update",
      orderId: "ord-reason-update",
      occurredAt: new Date().toISOString(),
      amount: 500,
      currency: "USD"
    };

    await setup.app.inject({ method: "POST", url: "/events/order-paid", payload });

    const before = await setup.app.inject({ method: "GET", url: "/failed-events" });
    const record = before.json().find((e: { eventId: string }) => e.eventId === payload.eventId);
    expect(record).toBeDefined();
    const originalReason = record.failureReason;

    await setup.app.inject({ method: "POST", url: `/replay/${record.id}` });

    const after = await setup.app.inject({ method: "GET", url: "/failed-events" });
    const updated = after.json().find((e: { eventId: string }) => e.eventId === payload.eventId);
    expect(updated).toBeDefined();
    // Reason must reflect the replay's final error, not the original call's error
    expect(updated.failureReason).not.toBe(originalReason);
  });
});
