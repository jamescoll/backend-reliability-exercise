import type { ProcessOrderPaidDependencies, ProcessOrderPaidResult } from "./process-order-paid.js";
import type { FailedEventsRepository } from "../repositories/failed-events-repository.js";
import type { OrderPaidEvent } from "../domain/events.js";
import { processOrderPaid } from "./process-order-paid.js";

export type ReplayResult = {
  failedEventId: string;
  result: ProcessOrderPaidResult;
};

export async function replayFailedEvent(
  failedEventsRepository: FailedEventsRepository,
  processingDependencies: ProcessOrderPaidDependencies,
  failedEventId: string
): Promise<ReplayResult | null> {
  const failed = failedEventsRepository.getById(failedEventId);
  if (!failed) {
    return null;
  }

  // Guard: already successfully replayed — don't re-process
  if (failed.replayedAt !== null) {
    const payload = JSON.parse(failed.payloadJson) as OrderPaidEvent;
    return {
      failedEventId,
      result: {
        ok: true,
        status: "already_processed",
        orderId: payload.orderId,
        eventId: payload.eventId,
        message: "Event was already successfully replayed"
      }
    };
  }

  const payload = JSON.parse(failed.payloadJson) as OrderPaidEvent;
  const result = await processOrderPaid(processingDependencies, payload);

  if (result.ok) {
    failedEventsRepository.markReplayed(failedEventId);
  } else {
    // Update the record with the most recent failure reason so operators always
    // see current diagnostic information when reviewing /failed-events.
    failedEventsRepository.updateFailureReason(payload.eventId, result.reason);
  }

  return {
    failedEventId,
    result
  };
}
