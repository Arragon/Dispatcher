import { subscribe } from "node:diagnostics_channel";
import { existsSync, realpathSync } from "node:fs";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";

const configuredPath = process.env.DISPATCHER_BENCHMARK_DB;
if (!configuredPath || !process.channel) throw Error("BENCHMARK_TELEMETRY_CONTEXT_MISSING");
const databasePath = existsSync(configuredPath) ? realpathSync(configuredPath) : configuredPath;
const originalPrepare = DatabaseSync.prototype.prepare;
let countRowsChanged;

// The benchmark's first prepare on the primary database identifies the handle.
// Restore the method immediately after capturing it. Other databases are excluded.
DatabaseSync.prototype.prepare = function (...args) {
  const location = this.location();
  if (location === databasePath || location === configuredPath) {
    countRowsChanged = originalPrepare.call(this, "SELECT total_changes() AS count");
    DatabaseSync.prototype.prepare = originalPrepare;
  }
  return originalPrepare.apply(this, args);
};

const delay = monitorEventLoopDelay({ resolution: 20 });
delay.enable();
let httpReceived = 0;
let httpSent = 0;
subscribe("http.server.request.start", () => { httpReceived++; });
subscribe("http.client.request.start", () => { httpSent++; });
subscribe("undici:request:create", () => { httpSent++; });

process.on("message", message => {
  if (message?.type !== "benchmark-telemetry" || !["start", "sample"].includes(message.action)) return;
  if (message.action === "start") {
    delay.reset();
    httpReceived = 0;
    httpSent = 0;
  }
  try {
    const rowsChanged = countRowsChanged?.get().count ?? null;
    const eventLoop = {
      samples: delay.count,
      p50Ms: delay.count ? delay.percentile(50) / 1e6 : null,
      p95Ms: delay.count ? delay.percentile(95) / 1e6 : null,
      maximumMs: delay.count ? delay.max / 1e6 : null,
    };
    process.send({ type: message.type, id: message.id, observedAtMs: performance.now(), rowsChanged, eventLoop, httpReceived, httpSent });
  } catch {
    process.send({ type: message.type, id: message.id, error: "BENCHMARK_TELEMETRY_UNAVAILABLE" });
  }
});
process.channel.unref();
