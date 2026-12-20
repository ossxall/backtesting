import { jetstream } from "@nats-io/jetstream";
import { headers } from "@nats-io/nats-core";

import type { OnEventResult } from "../pipeline/on-event.js";
import type { CursorEvent } from "../events/cursor-event.js";

const ENGINE_SUBJECT = "engine.events";
const MAX_ENGINE_RESULT_PAYLOAD_BYTES = 64 * 1024 * 1024;

export class EngineResultTooLargeError extends Error {
  constructor(payloadBytes: number) {
    super(
      `Engine result is ${payloadBytes} bytes; NATS allows at most ${MAX_ENGINE_RESULT_PAYLOAD_BYTES}`,
    );
    this.name = "EngineResultTooLargeError";
  }
}

export async function publishEngineResult(
  js: ReturnType<typeof jetstream>,
  eventId: string,
  opSeq: number,
  result: OnEventResult,
): Promise<void> {
  const payload = new TextEncoder().encode(
    JSON.stringify({
      schema_version: 1,
      event_id: eventId,
      op_seq: opSeq,
      backtest_id: result.engine_state.backtest_id,
      cursor_index: result.engine_state.cursor_index,
      engine_state: result.engine_state,
      indicator_values: result.indicatorValues,
      indicator_markers: result.indicatorMarkers,
      strategy_signals: result.strategySignals,
      execution_intents: result.executionIntents,
      portfolio_snapshots: result.portfolioSnapshots,
    }),
  );
  if (payload.byteLength > MAX_ENGINE_RESULT_PAYLOAD_BYTES) {
    throw new EngineResultTooLargeError(payload.byteLength);
  }
  const messageHeaders = headers();
  messageHeaders.set("Master-Op-Seq", String(opSeq));
  await js.publish(ENGINE_SUBJECT, payload, {
    msgID: eventId,
    headers: messageHeaders,
    timeout: 5_000,
  });
}

export async function publishEngineFailure(
  js: ReturnType<typeof jetstream>,
  event: CursorEvent,
  error: unknown,
): Promise<void> {
  if (event.op_seq === null) {
    throw new Error("Cannot publish a failed cursor event without op_seq");
  }
  const message = error instanceof Error ? error.message : "Engine execution failed";
  const payload = new TextEncoder().encode(
    JSON.stringify({
      schema_version: 1,
      event_id: event.event_id,
      op_seq: event.op_seq,
      backtest_id: event.state.backtest_id,
      cursor_index: event.state.index,
      error: message.slice(0, 1_000),
    }),
  );
  const messageHeaders = headers();
  messageHeaders.set("Master-Op-Seq", String(event.op_seq));
  await js.publish(ENGINE_SUBJECT, payload, {
    msgID: event.event_id,
    headers: messageHeaders,
    timeout: 5_000,
  });
}
