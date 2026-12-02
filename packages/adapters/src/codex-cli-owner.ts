import { spawnDirectCodexCliTurn, type NormalizedCodexEvent } from "./codex.js";
import type { CliOwnerCommand, CliOwnerEvent } from "./codex-cli-supervisor.js";
import { publishCodexStopReceipt, type CodexStopReceiptDestination } from "./codex-cli-stop-receipts.js";

type Turn = ReturnType<typeof spawnDirectCodexCliTurn>;

function runOwner(): void {
  let turn: Turn | undefined;
  let stopReceipt: CodexStopReceiptDestination | undefined;
  let cancellation: Promise<boolean> | undefined;
  let finished = false;
  let sendingTelemetry = false;
  const telemetry = new Map<NormalizedCodexEvent["type"], NormalizedCodexEvent>();
  const send = (event: CliOwnerEvent, afterSend?: () => void) => {
    if (process.connected) process.send!(event, () => afterSend?.());
  };
  const close = () => {
    finished = true;
    if (process.connected) process.disconnect!();
  };
  const flushTelemetry = () => {
    if (sendingTelemetry || !process.connected || !telemetry.size) return;
    sendingTelemetry = true;
    const events = [...telemetry.values()];
    telemetry.clear();
    send({ type: "telemetry", events }, () => {
      sendingTelemetry = false;
      flushTelemetry();
    });
  };
  const stop = () => {
    if (!turn) return Promise.resolve(true);
    return cancellation ??= turn.cancel().then(() => true, () => false);
  };

  process.once("disconnect", () => {
    if (finished) return;
    // The detached owner still holds the actual child handle. A failed
    // interruption may leave tool groups outside that handle, so exit as
    // unconfirmed even when the CLI itself has gone away.
    void stop().then(async confirmed => {
      if (confirmed && turn && stopReceipt) {
        try {
          const result = await turn.result();
          const proof = turn.drainProof();
          if (result.state === "cancelled" && result.providerSessionId && proof) {
            publishCodexStopReceipt(stopReceipt, result.providerSessionId, proof.completedAt);
          }
        } catch { /* Recovery can only present a receipt that was successfully retained. */ }
      }
      process.exit(confirmed ? 0 : 1);
    });
  });
  process.on("message", (command: CliOwnerCommand) => {
    if (!process.connected || finished) return;
    if (command.type === "cancel") {
      void stop().then(confirmed => send({ type: "cancelled", confirmed }));
      return;
    }
    if (command.type !== "start" || turn) return;
    try {
      stopReceipt = command.request.stopReceipt;
      const original = turn = spawnDirectCodexCliTurn(command.request, event => {
        if (event.type !== "usage" && event.type !== "resource") return;
        telemetry.set(event.type, event);
        flushTelemetry();
      }, id => send({ type: "native-session", id }));
      send({ type: "started", pid: original.processId });
      void original.result().then(async result => {
        await cancellation;
        // The callback for a requested cancellation runs before final delivery.
        const proof = original.drainProof();
        send({ type: "settled", result, ...(proof ? { drainedAt: proof.completedAt } : {}) }, close);
      }, () => send({ type: "unknown" }, close));
    } catch {
      send({ type: "unknown" }, close);
    }
  });
  send({ type: "ready" });
}

if (process.connected) runOwner();
