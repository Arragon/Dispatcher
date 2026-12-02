import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { controllerTelemetry, countFileDescriptors } from "../../../benchmarks/telemetry.mjs";

it("reads the selected SQLite handle and HTTP counters from the measured process", async () => {
  const root = mkdtempSync(join(tmpdir(), "dispatcher-benchmark-telemetry-"));
  const dbPath = join(root, "dispatcher.sqlite");
  new DatabaseSync(dbPath).close();
  const preload = fileURLToPath(new URL("../../../benchmarks/telemetry-worker.mjs", import.meta.url));
  const child = spawn(process.execPath, ["--import", preload, "--input-type=module", "-e", `
    import { DatabaseSync } from "node:sqlite";
    import { createServer } from "node:http";
    import { once } from "node:events";
    import { setTimeout as delay } from "node:timers/promises";
    const other = new DatabaseSync(":memory:");
    other.prepare("SELECT 1").get();
    const db = new DatabaseSync(process.env.DISPATCHER_BENCHMARK_DB);
    db.exec("CREATE TABLE fixture(value INTEGER)");
    db.prepare("INSERT INTO fixture VALUES(0)").run();
    const server = createServer((_, response) => response.end("fixture")).listen(0, "127.0.0.1");
    await once(server, "listening");
    process.on("message", async message => {
      if (message !== "fixture-work") return;
      db.exec("INSERT INTO fixture VALUES(1), (2)");
      await (await fetch("http://127.0.0.1:" + server.address().port)).text();
      await delay(80);
      process.send("fixture-done");
    });
    process.send("fixture-ready");
  `], { env: { ...process.env, DISPATCHER_BENCHMARK_DB: dbPath }, stdio: ["ignore", "ignore", "pipe", "ipc"] });
  // Keep the error stream flowing while the child runs.
  child.stderr?.resume();
  const closed = once(child, "close");
  try {
    expect((await once(child, "message", { signal: AbortSignal.timeout(3000) }))[0]).toBe("fixture-ready");
    const initial = await controllerTelemetry(child, "start");
    expect(initial).toMatchObject({ rowsChanged: 1, httpReceived: 0, httpSent: 0 });
    const completed = once(child, "message", { signal: AbortSignal.timeout(3000) });
    child.send("fixture-work");
    expect((await completed)[0]).toBe("fixture-done");
    const sample = await controllerTelemetry(child, "sample");
    expect(sample).toMatchObject({ rowsChanged: 3, httpReceived: 1, httpSent: 1 });
    expect(sample.eventLoop.samples).toBeGreaterThan(0);
    expect(sample.eventLoop.p95Ms).toBeGreaterThan(0);
    if (process.platform === "darwin" || process.platform === "linux") {
      expect(await countFileDescriptors(child.pid!)).toBeGreaterThan(0);
    }
  } finally {
    child.kill();
    await closed;
    rmSync(root, { recursive: true, force: true });
  }
});
