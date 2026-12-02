import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, cpus, homedir, release, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { get } from "node:http";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { assessBenchmark, measureStorage, sampleProcess, summarizeSamples, trackOwnedProcess } from "./measurement.mjs";
import { captureBenchmarkRuntime, captureHarnessIdentity } from "./runtime.mjs";
import {seedHistoricalRuns,collectHistoryPages} from "./history.mjs";
import { prepareMixedLoad } from "./mixed.mjs";
import { startControllerMeasurements } from "./telemetry.mjs";
import Ajv2020Module from "ajv/dist/2020.js";

const Ajv2020 = Ajv2020Module.default ?? Ajv2020Module.Ajv2020 ?? Ajv2020Module;
const reportSchema = JSON.parse(readFileSync(new URL("./report.schema.json", import.meta.url), "utf8"));
const validateReport = new Ajv2020({ strict: false, validateFormats: false }).compile(reportSchema);

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : fallback;
};
const scenario = option("--scenario", "idle");
const mixed = scenario === "mixed";
const telemetryEnabled = mixed || args.includes("--runtime-telemetry");
const durationSeconds = Number(option("--duration", mixed ? "28800" : scenario === "idle" ? "600" : "5"));
const supported = new Set(["smoke", "idle", "dashboard-open", "one-run", "three-runs", "log-growth", "db-growth", "history", "mixed"]);
if (!supported.has(scenario)) throw new Error(`Unknown benchmark scenario: ${scenario}`);
if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) throw new Error("Duration must be a positive number");
const taskIntervalSeconds = Number(option("--mixed-task-interval", "1800"));
if (mixed && (!Number.isFinite(taskIntervalSeconds) || taskIntervalSeconds < 1)) throw Error("Mixed task interval must be at least one second");
const runtime = captureBenchmarkRuntime({ releaseDirectory: option("--release-dir"), controllerPath: resolve("apps/controller/dist/cli.js"), harness: captureHarnessIdentity() });

const port = 18_000 + Math.floor(Math.random() * 1_000);
const temporary = realpathSync(mkdtempSync(join(tmpdir(), "dispatcher-benchmark-")));
const dataDirectory = join(temporary, "data");
const logDirectory = join(dataDirectory, "logs");
const controller = runtime.cliPath;
const ownerToken = randomBytes(32).toString("base64url");
const authorization = { authorization: `Bearer ${ownerToken}` };
const startedAt = new Date().toISOString();
const limitations = [];
let child;
let owned;
let eventRequest;
let eventResponse;
let eventBytes = 0;
let startupFailed = false;
let report;
let failure;
let cleanup;
let historySeed,historyMeasurements;const workloadSamples=[];
let mixedWorkload, stopMixed, mixedMeasurements;
let controllerMeasurements, telemetry;

const delay = (milliseconds) => new Promise((resolveDelay) => setTimeout(resolveDelay, milliseconds));
async function waitForHealth() {
  const deadline = performance.now() + 5000;
  while (performance.now() < deadline) {
    if (startupFailed || child.exitCode !== null || child.signalCode !== null) throw new Error("CONTROLLER_START_FAILED");
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(Math.max(1, Math.min(1000, Math.ceil(deadline - performance.now())))) });
      await response.arrayBuffer();
      if (response.ok) return;
    } catch {
      // The Controller may still be starting; retry until the bounded deadline.
    }
    await delay(50);
  }
  throw new Error("Controller did not become healthy");
}

async function openDashboardEventStream() {
  await new Promise((resolveOpen, rejectOpen) => {
    eventRequest = get(`http://127.0.0.1:${port}/api/events`, { headers: authorization }, (response) => {
      eventResponse = response;
      if (response.statusCode !== 200) {
        response.resume();
        rejectOpen(new Error(`Dashboard event stream returned ${response.statusCode ?? "unknown"}`));
        return;
      }
      response.once("data", () => { eventRequest.setTimeout(0); resolveOpen(); });
      response.on("data", (chunk) => { eventBytes += chunk.length; });
    });
    eventRequest.once("error", rejectOpen);
    eventRequest.setTimeout(2000, () => eventRequest.destroy(new Error("DASHBOARD_STREAM_TIMEOUT")));
  });
}

try {
  if(scenario==="history"||mixed)historySeed=await seedHistoricalRuns(controller,dataDirectory,Number(option("--history-runs","1000")));
  const environment = { ...process.env, DISPATCHER_OWNER_TOKEN: ownerToken };
  delete environment.DISPATCHER_RELEASE_DIRECTORY; delete environment.DISPATCHER_RELEASE_SHA;
  Object.assign(environment, runtime.childEnvironment);
  const preload = telemetryEnabled ? ["--import", fileURLToPath(new URL("./telemetry-worker.mjs", import.meta.url))] : [];
  if (telemetryEnabled) environment.DISPATCHER_BENCHMARK_DB = join(dataDirectory, "dispatcher.sqlite");
  child = spawn(process.execPath, [...preload, controller, "serve", "--with-runner", "--port", String(port), "--data-dir", dataDirectory, "--log-dir", logDirectory], {
    env: environment,
    stdio: telemetryEnabled ? ["ignore", "ignore", "pipe", "ipc"] : ["ignore", "ignore", "pipe"],
  });
  owned = trackOwnedProcess(child);
  child.once("error", () => { startupFailed = true; });
  child.stderr.on("data", () => undefined);
  await waitForHealth();
  const storageBefore = measureStorage(dataDirectory, logDirectory);

  if (scenario === "dashboard-open" || mixed) {
    await openDashboardEventStream();
  }
  if (mixed) {
    const executable = realpathSync(option("--codex-executable") ?? execFileSync("which", ["codex"], { encoding: "utf8", timeout: 5000 }).trim());
    const codexHome = realpathSync(option("--codex-home", process.env.CODEX_HOME ?? join(homedir(), ".codex")));
    mixedWorkload = await prepareMixedLoad({
      origin: `http://127.0.0.1:${port}`, authorization, temporary, dataDirectory, historySeed,
      executable, codexHome, model: option("--codex-model", "gpt-6.1-sol"),
    });
  }
  if (scenario === "one-run" || scenario === "three-runs") {
    limitations.push("No real Agent workload is configured by this harness; idle measurements do not qualify one-run or three-runs.");
  }
  if (scenario === "log-growth") {
    for (let index = 0; index < 100; index += 1) {
      const response = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(2000) });
      await response.arrayBuffer(); if (!response.ok) throw new Error("LOG_WORKLOAD_FAILED");
    }
  }
  if (scenario === "db-growth") {
    for (let index = 0; index < 20; index += 1) {
      const response = await fetch(`http://127.0.0.1:${port}/api/runners`, { headers: authorization, signal: AbortSignal.timeout(2000) });
      await response.arrayBuffer(); if (!response.ok) throw new Error("METADATA_WORKLOAD_FAILED");
    }
    limitations.push("Database-growth currently issues metadata reads only; no representative historical Run fixture or write workload is generated.");
  }

  if(scenario==="history"){
    workloadSamples.push(sampleProcess(child.pid));let sampledAt=performance.now();
    historyMeasurements=await collectHistoryPages({origin:`http://127.0.0.1:${port}`,authorization,taskId:historySeed.taskId,expectedRuns:historySeed.runCount,onPage:()=>{if(performance.now()-sampledAt>=100){workloadSamples.push(sampleProcess(child.pid));sampledAt=performance.now();}}});
    limitations.push("Synthetic terminal Run metadata and Controller API pagination only; no browser rendering, native/provider workload or formal P4 acceptance. Page latency and response bytes include scoped Task metadata.");
  }

  if (telemetryEnabled) controllerMeasurements = await startControllerMeasurements(child);
  const samples = [...workloadSamples,sampleProcess(child.pid)];
  const deadline = samples[0].observedAtMs + durationSeconds * 1_000;
  const initialEventBytes = eventBytes;
  if (mixedWorkload) stopMixed = mixedWorkload.start({ deadline, taskIntervalMs: taskIntervalSeconds * 1000 });
  while (samples.length < 2 || performance.now() < deadline) {
    await delay(Math.min(1_000, Math.max(1, deadline - performance.now())));
    const sample = sampleProcess(child.pid);
    samples.push(sample);
    controllerMeasurements?.sample(sample.observedAtMs);
    if (mixedWorkload && (mixedWorkload.measurements.failure || eventResponse.destroyed)) break;
  }
  const finishWorkload = stopMixed;
  stopMixed = undefined;
  [mixedMeasurements, telemetry] = await Promise.all([finishWorkload?.(), controllerMeasurements?.finish()]);
  const measured = summarizeSamples(samples);
  const impactResponse = await fetch(`http://127.0.0.1:${port}/api/system-impact`, { headers: authorization, signal: AbortSignal.timeout(2000) });
  if (!impactResponse.ok) throw new Error(`System impact endpoint returned ${impactResponse.status}`);
  const impact = await impactResponse.json();
  const runtimeIntegrity = runtime.recheck();
  const mixedUnverified = mixedMeasurements && (
    mixedMeasurements.failure || mixedMeasurements.currentRun || !mixedMeasurements.completedRuns.length ||
    mixedMeasurements.nativeModelInvocations !== mixedMeasurements.completedRuns.length ||
    !mixedMeasurements.historyPasses || eventBytes <= initialEventBytes || impact.dashboardClients !== 1 || eventResponse.destroyed
  );
  const incompleteTelemetry = telemetryEnabled && (
    !telemetry?.eventLoop.samples || telemetry.sqlite.rowsChanged === null || telemetry.sqlite.rowsChanged < 0 ||
    telemetry.descriptors.samples.length < 2 || telemetry.errors.length
  );
  const assessment = runtimeIntegrity.state === "changed" || mixedUnverified || incompleteTelemetry ? "fail"
    : assessBenchmark(scenario, { ...measured, dashboardClients: impact.dashboardClients, runtimeQualified: runtimeIntegrity.qualified });
  if (scenario === "dashboard-open" && impact.dashboardClients !== 1) {
    limitations.push(`Dashboard event stream was not held open: expected 1 client, measured ${impact.dashboardClients}.`);
  }
  if (["idle", "dashboard-open"].includes(scenario) && measured.measuredSeconds < 600) limitations.push("Less than the frozen 10-minute baseline; CPU/RSS remain informational.");
  if (!runtimeIntegrity.qualified) limitations.push("Unpackaged or changed runtime: measurements do not qualify a fixed release candidate. Use --release-dir with a qualified staged artifact.");
  if (telemetryEnabled) {
    limitations.push("Runtime instrumentation covers the Controller process. SQLite total_changes counts affected rows on its primary connection, including subsequently rolled back changes. HTTP counts exclude provider subprocess traffic.");
  }
  if (mixed) {
    limitations.push("Workload includes real Codex compatibility runs, synthetic historical metadata reads, and an authenticated SSE stream. Driver request counts include setup. Browser rendering and provider network traffic require separate measurements.");
  } else {
    limitations.push("CPU and RSS cover the Controller process. Native descendants, browser history and synthetic SSE bursts require separate workloads.");
  }
  const storageAfter = measureStorage(dataDirectory, logDirectory);
  report = {
    schemaVersion: 1,
    scenario,
    startedAt,
    durationSeconds,
    environment: {
      platform: process.platform,
      architecture: process.arch,
      kernel: release(),
      cpuModel: cpus()[0]?.model ?? null,
      availableCpus: availableParallelism(),
      node: process.version,
      pid: child.pid,
      ...runtime.environment,
      runtimeIntegrity,
    },
    measurements: {
      ...measured,
      cpuBasis: "process-cumulative-time-delta-over-monotonic-window",
      samples,
      controllerReportedRssBytes: impact.rssBytes,
      ...storageAfter,
      storageBasis: "sqlite-main-wal-shm-and-structured-log-files",
      databaseGrowthBytes: storageAfter.databaseBytes - storageBefore.databaseBytes,
      logGrowthBytes: storageAfter.logBytes - storageBefore.logBytes,
      dashboardClients: impact.dashboardClients,
      ...(telemetry ? { telemetry } : {}),
      ...(historyMeasurements?{history:{...historySeed,...historyMeasurements}}:{}),
      ...(mixedMeasurements ? { mixed: {
        ...mixedMeasurements, historySeed, taskIntervalSeconds, sseBytes: eventBytes - initialEventBytes,
        maximumSampleGapMs: samples.slice(1).reduce((maximum, sample, index) => Math.max(maximum, sample.observedAtMs - samples[index].observedAtMs), 0),
      } } : {}),
      controllerLlmCallsSinceStart:typeof impact.llmCallsSinceStart==="number"?impact.llmCallsSinceStart:null,
      controllerLlmCallScope:impact.llmCallScope??null,
    },
    targets: mixed ? { plannedWindowSeconds: 28_800 } : { idleCpuPercentBelow: 1, rssBytesBelow: 250 * 1024 * 1024 },
    assessment,
    limitations,
  };
} catch (error) {
  failure = error;
} finally {
  if (stopMixed) try { await stopMixed(); } catch (error) { failure ??= error; }
  cleanup = owned ? await owned.stop() : { confirmed: !child, exitCode: null };
  eventResponse?.destroy();
  eventRequest?.destroy();
  if(!child){cleanup.notCreated=true;cleanup.retainedDirectory=temporary;console.error(JSON.stringify({code:"BENCHMARK_NOT_STARTED",...cleanup}));}
  else if (cleanup.confirmed && cleanup.exitCode === 0) {
    if (telemetryEnabled && (failure || report?.assessment === "fail")) cleanup.retainedDirectory = temporary;
    else rmSync(temporary, { recursive: true, force: true });
  }
  else {
    cleanup.retainedDirectory = temporary;
    child?.unref(); child?.stderr?.destroy();
    console.error(JSON.stringify({ code: "BENCHMARK_PROCESS_OR_GRACEFUL_EXIT_UNCONFIRMED", pid: child?.pid, ...cleanup }));
    process.exitCode = 1;
  }
}
if (failure) throw failure;
report.cleanup = cleanup;
if (!cleanup.confirmed || cleanup.exitCode !== 0) report.assessment = "fail";
const outputDirectory = resolve(".dispatcher", "benchmarks");
if (!validateReport(report)) throw new Error(`Invalid benchmark report: ${JSON.stringify(validateReport.errors)}`);
mkdirSync(outputDirectory, { recursive: true });
const output = join(outputDirectory, `${startedAt.replaceAll(":", "-")}-${scenario}.json`);
writeFileSync(output, JSON.stringify(report, null, 2), { mode: 0o600 });
const summaryMeasurements = { ...report.measurements };
delete summaryMeasurements.samples;
console.log(JSON.stringify({ report: output, assessment: report.assessment, measurements: summaryMeasurements, cleanup }, null, 2));
if (report.assessment === "fail") process.exitCode = 1;
