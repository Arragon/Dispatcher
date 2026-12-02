import { expect, it } from "vitest";
import { runMixedTask } from "../../../benchmarks/mixed.mjs";

const selection = { model: "fixture-model", revision: "revision", contextFingerprint: "scope" };

it("follows one real publication identity through required verification", async () => {
  const calls: string[] = [];
  const request = async (path: string, body?: { verificationCommandIds?: string[] }, key?: string) => {
    calls.push(path);
    if (path.endsWith("/preview")) {
      expect(body?.verificationCommandIds).toEqual(["mixed-result"]);
      return { canCommit: true, publicationId: "publication", revision: 1, confirmation: { reviewHash: "hash" } };
    }
    if (path.endsWith("/commit")) {
      expect(key).toBeTruthy();
      return { state: "STARTED", taskId: "task", runId: "run" };
    }
    if (path.startsWith("/api/tasks/task?")) {
      return { document: { state: "REVIEW" }, currentRun: { id: "run" } };
    }
    return { result: { runId: "run", taskId: "task", deliveryType: "none", verification: { state: "PASSED" } } };
  };
  await expect(runMixedTask({ request, selection })).resolves.toMatchObject({ taskId: "task", runId: "run" });
  expect(calls.filter(path => path.endsWith("/commit"))).toEqual(["/api/task-publications/publication/commit"]);
});

it("keeps an unconfirmed publication from being started again", async () => {
  const calls: string[] = [];
  const request = async (path: string) => {
    calls.push(path);
    if (path.endsWith("/preview")) return { canCommit: true, publicationId: "publication", revision: 1, confirmation: { reviewHash: "hash" } };
    throw Error("response lost");
  };
  await expect(runMixedTask({ request, selection })).rejects.toThrow("response lost");
  expect(calls).toEqual(["/api/task-publications/preview", "/api/task-publications/publication/commit"]);
});
