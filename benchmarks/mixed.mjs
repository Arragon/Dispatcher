import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { collectHistoryPages } from "./history.mjs";

const profileId = "mixed-codex";
const repositoryId = "mixed-repository";
const checkId = "mixed-result";

export async function runMixedTask({ request, selection, signal, onPublication }) {
  const draft = {
    schemaVersion: 1, clientDraftId: randomUUID(), title: "Mixed workload file verification",
    description: "In this disposable worktree, create only mixed-result.txt containing the word ready followed by a newline. Report completion. Leave staging and delivery to Dispatcher.",
    projectId: "local:" + repositoryId, repositoryId, scopePaths: ["."],
    acceptanceCriteria: ["mixed-result.txt contains ready and one newline."],
    verificationCommandIds: [checkId], startMode: "dispatch", delivery: { type: "none" },
    execution: {
      profileId, selectionMode: "manual", selectionType: "explicit-model", nativeModelId: selection.model,
      nativeParameters: { reasoningEffort: "low" }, catalogRevision: selection.revision,
      contextFingerprint: selection.contextFingerprint, allowUnconfirmedModelAccess: true,
    },
  };
  const preview = await request("/api/task-publications/preview", draft);
  if (!preview.canCommit || !preview.publicationId || !preview.confirmation?.reviewHash) throw Error("MIXED_PUBLICATION_BLOCKED");
  onPublication?.({ publicationId: preview.publicationId });
  const receipt = await request("/api/task-publications/" + encodeURIComponent(preview.publicationId) + "/commit", {
    revision: preview.revision, reviewHash: preview.confirmation.reviewHash, confirmation: { accepted: true },
  }, randomUUID());
  const { runId, taskId } = receipt;
  if (receipt.state !== "STARTED" || !runId || !taskId) throw Error("MIXED_RUN_NOT_STARTED");
  const identity = { publicationId: preview.publicationId, taskId, runId };
  onPublication?.(identity);
  const taskPath = "/api/tasks/" + encodeURIComponent(taskId) + "?runsOffset=0&runsLimit=1";
  const deadline = performance.now() + 120_000;
  while (performance.now() < deadline) {
    signal?.throwIfAborted();
    const task = await request(taskPath);
    if (task.currentRun?.id !== runId) throw Error("MIXED_RUN_IDENTITY_CHANGED");
    if (task.document?.state === "REVIEW") {
      const { result } = await request("/api/runs/" + encodeURIComponent(runId) + "/result");
      if (result?.runId !== runId || result.taskId !== taskId || result.deliveryType !== "none" || result.verification?.state !== "PASSED") {
        throw Error("MIXED_VERIFICATION_UNCONFIRMED");
      }
      return identity;
    }
    if (["FAILED", "WAITING_USER", "WAITING_RESOURCE", "CANCELLED"].includes(task.document?.state)) throw Error("MIXED_RUN_" + task.document.state);
    await delay(1000, undefined, { signal });
  }
  throw Error("MIXED_RUN_TIMEOUT");
}

export async function prepareMixedLoad({ origin, authorization, temporary, dataDirectory, historySeed, codexHome, executable, model }) {
  const repository = join(temporary, "mixed-source");
  const git = (...args) => execFileSync("git", args, { stdio: "pipe", timeout: 5000 });
  git("init", "--initial-branch=main", repository);
  writeFileSync(join(repository, "README.md"), "Disposable Dispatcher mixed workload\n");
  git("-C", repository, "add", "--", "README.md");
  git("-C", repository, "-c", "user.name=Dispatcher benchmark", "-c", "user.email=dispatcher-benchmark@local.invalid", "commit", "-m", "baseline");

  const lifetime = new AbortController();
  const signal = lifetime.signal;
  const measurements = {
    model, requestCount: 0, completedRuns: [], currentRun: null, historyPasses: 0,
    historyPages: 0, maximumHistoryPageMs: 0, failure: null,
  };
  async function countedFetch(url, options) {
    measurements.requestCount++;
    return fetch(url, { ...options, signal: AbortSignal.any([signal, options.signal]) });
  }
  async function request(path, body, key) {
    const headers = { ...authorization, ...(body ? { "content-type": "application/json" } : {}), ...(key ? { "idempotency-key": key } : {}) };
    const response = await countedFetch(origin + path, {
      method: body ? "POST" : "GET", headers, body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(60_000),
    });
    const result = await response.json();
    if (!response.ok) throw Error("MIXED_HTTP_" + response.status + "_" + (result.code ?? "UNKNOWN"));
    return result;
  }
  const { config, revision } = await request("/api/config");
  config.connectors = [];
  config.agentProfiles = [{ id: profileId, alias: "Mixed benchmark", provider: "codex", runnerId: "local", enabled: true, settings: { executable, codexHome } }];
  config.repositories = [{
    id: repositoryId, root: repository, runnerId: "local", defaultBaseRef: "main", scopePaths: ["."],
    verificationCommands: [{
      id: checkId, file: process.execPath,
      args: ["-e", "process.exit(require('node:fs').readFileSync('mixed-result.txt','utf8')==='ready\\n'?0:83)"],
      required: true, timeoutMs: 5000, outputLimitBytes: 1024,
    }],
  }];
  const { plan } = await request("/api/config/plans", { baseRevision: revision, config });
  const applied = await request("/api/config/plans/" + encodeURIComponent(plan.id) + "/apply", { confirmed: true });
  if (applied.state !== "APPLIED") throw Error("MIXED_CONFIG_NOT_APPLIED");
  async function readSelection() {
    const catalog = await request("/api/agents/profiles/" + profileId + "/models?repositoryId=" + repositoryId);
    if (catalog.freshness !== "native-fresh" || !catalog.entries.some(entry => entry.id === model && entry.parameterOptions?.reasoningEffort?.includes("low"))) {
      throw Error("MIXED_CODEX_MODEL_UNAVAILABLE");
    }
    return { model, revision: catalog.revision, contextFingerprint: catalog.contextFingerprint };
  }

  function start({ taskIntervalMs, deadline }) {
    async function repeat(interval, work) {
      try {
        while (!signal.aborted && performance.now() < deadline) {
          const started = performance.now();
          await work();
          const remaining = Math.min(deadline, started + interval) - performance.now();
          if (remaining > 0) await delay(remaining, undefined, { signal });
        }
      } catch (error) {
        if (signal.aborted) return;
        measurements.failure = error.message;
        lifetime.abort();
      }
    }
    const jobs = Promise.all([
      repeat(taskIntervalMs, async () => {
        const selection = await readSelection();
        const run = await runMixedTask({ request, selection, signal, onPublication: current => { measurements.currentRun = current; } });
        measurements.completedRuns.push(run);
        measurements.currentRun = null;
      }),
      repeat(300_000, async () => {
        const history = await collectHistoryPages({
          origin, authorization, taskId: historySeed.taskId, expectedRuns: historySeed.runCount, fetcher: countedFetch,
        });
        measurements.historyPasses++;
        measurements.historyPages += history.pages;
        measurements.maximumHistoryPageMs = Math.max(measurements.maximumHistoryPageMs, history.latencyMs.maximum);
      }),
    ]);
    return async () => {
      lifetime.abort();
      await jobs;
      const database = new DatabaseSync(join(dataDirectory, "dispatcher.sqlite"), { readOnly: true });
      try {
        const row = database.prepare("SELECT count(*) AS count FROM native_model_invocations").get();
        return { ...measurements, nativeModelInvocations: row.count };
      } finally {
        database.close();
      }
    };
  }
  return { measurements, start };
}
