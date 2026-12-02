import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readdir } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import { promisify } from "node:util";

const execute = promisify(execFile);

export function controllerTelemetry(child, action) {
  const id = randomUUID();
  return new Promise((resolve, reject) => {
    const settle = (complete, value) => {
      clearTimeout(deadline);
      child.off("message", onMessage);
      child.off("disconnect", onDisconnect);
      complete(value);
    };
    const onMessage = message => {
      if (message?.type !== "benchmark-telemetry" || message.id !== id) return;
      if (message.error) settle(reject, Error(message.error));
      else settle(resolve, message);
    };
    const onDisconnect = () => settle(reject, Error("BENCHMARK_TELEMETRY_DISCONNECTED"));
    const deadline = setTimeout(() => settle(reject, Error("BENCHMARK_TELEMETRY_TIMEOUT")), 3000);
    child.on("message", onMessage);
    child.once("disconnect", onDisconnect);
    try {
      child.send({ type: "benchmark-telemetry", id, action }, error => {
        if (error) settle(reject, error);
      });
    } catch (error) {
      settle(reject, error);
    }
  });
}

export async function countFileDescriptors(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) throw Error("BENCHMARK_DESCRIPTOR_PID_INVALID");
  if (process.platform === "linux") return (await readdir("/proc/" + pid + "/fd")).length;
  if (process.platform !== "darwin") return null;
  const { stdout } = await execute("/usr/sbin/lsof", ["-a", "-p", String(pid), "-Ff"], { timeout: 3000, maxBuffer: 1024 * 1024 });
  const count = stdout.split("\n").filter(line => /^f\d+$/.test(line)).length;
  if (!count) throw Error("BENCHMARK_DESCRIPTOR_SAMPLE_EMPTY");
  return count;
}

export async function startControllerMeasurements(child) {
  const descriptors = [];
  const errors = [];
  const started = performance.now();
  async function sampleDescriptors() {
    const observedAtMs = performance.now() - started;
    try {
      const count = await countFileDescriptors(child.pid);
      if (count === null) throw Error("BENCHMARK_DESCRIPTORS_UNSUPPORTED");
      descriptors.push({ observedAtMs, count });
    } catch (error) {
      errors.push(error.message);
    }
  }
  const [baseline] = await Promise.all([controllerTelemetry(child, "start"), sampleDescriptors()]);
  let pending;
  let nextDescriptorAt = performance.now() + 30_000;
  return {
    sample(observedAtMs) {
      if (observedAtMs < nextDescriptorAt || pending) return;
      nextDescriptorAt = observedAtMs + 30_000;
      pending = sampleDescriptors().finally(() => { pending = undefined; });
    },
    async finish() {
      const [snapshot] = await Promise.all([
        controllerTelemetry(child, "sample"),
        Promise.resolve(pending).then(sampleDescriptors),
      ]);
      const rowsChanged = Number.isSafeInteger(baseline.rowsChanged) && Number.isSafeInteger(snapshot.rowsChanged)
        ? snapshot.rowsChanged - baseline.rowsChanged : null;
      const maximumDescriptors = descriptors.length ? Math.max(...descriptors.map(sample => sample.count)) : null;
      return {
        observedSeconds: (snapshot.observedAtMs - baseline.observedAtMs) / 1000,
        eventLoop: snapshot.eventLoop,
        sqlite: { rowsChanged, initial: baseline.rowsChanged, final: snapshot.rowsChanged, basis: "primary-connection-total_changes" },
        http: { received: snapshot.httpReceived, sent: snapshot.httpSent, basis: "controller-node-http-and-undici-request-starts" },
        descriptors: { maximum: maximumDescriptors, samples: descriptors },
        errors: [...new Set(errors)],
      };
    },
  };
}
