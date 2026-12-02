import { parseSecretReference } from "@dispatcher/config";
import { GitHubScmConnector, pullRequestDeliveryEvidence, pullRequestIntent, type IntegrationFetch, type SecretResolver } from "@dispatcher/integrations";
import { acquireInstanceLock, identifyRestoreReconciliationTarget, readRestoreGitHubIdentity,
  readRestoreGitHubReconciliation, recordRestoreGitHubPullRequest } from "@dispatcher/persistence";
import { realpathSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { readLocalRestoreSnapshot } from "./local-backups.js";

interface RestoreGitHubInput {
  targetDirectory: string;
  runId: string;
  credentialRef: string;
  resolveSecret: SecretResolver;
  fetch?: IntegrationFetch;
}

function validateInput({ runId, credentialRef }: RestoreGitHubInput) {
  if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(runId) ||
      parseSecretReference(credentialRef).namespace !== "github") {
    throw Error("RESTORE_GITHUB_INPUT_INVALID");
  }
}

async function observe(input: RestoreGitHubInput, identity: ReturnType<typeof readRestoreGitHubIdentity>["identity"]) {
  const { credentialRef, resolveSecret, fetch } = input;
  const connector = new GitHubScmConnector({
    instance: {
      id: "restore-github", definitionId: "scm.github", kind: "scm", displayName: "GitHub",
      enabled: true, health: "DEGRADED", revision: 1, updatedAt: new Date().toISOString(),
    },
    credentialRef,
    resolveSecret,
    ...(fetch ? { fetch } : {}),
    transport: {
      ensureBranch: async () => { throw Error("RESTORE_GITHUB_READ_ONLY"); },
      push: async () => { throw Error("RESTORE_GITHUB_READ_ONLY"); },
    },
  });
  try {
    return await connector.observePullRequest({ ...identity, signal: AbortSignal.timeout(10_000) });
  } catch (error) {
    if (error instanceof SyntaxError) throw Error("RESTORE_GITHUB_RESPONSE_INVALID", { cause: error });
    throw error;
  }
}

export async function observeRestoredGitHubPullRequest(input: RestoreGitHubInput) {
  validateInput(input);
  const { identity, ...source } = readLocalRestoreSnapshot(
    input.targetDirectory, path => readRestoreGitHubIdentity(path, input.runId),
  );
  const observation = await observe(input, identity);
  return {
    version: 1 as const, ...source, repository: identity.repository,
    headBranch: identity.headBranch, baseBranch: identity.baseBranch,
    expectedHeadCommit: identity.expectedHeadCommit, observedAt: new Date().toISOString(),
    activation: "blocked" as const, observation,
  };
}

export async function reconcileRestoredGitHubPullRequest(input: RestoreGitHubInput & { confirmed: boolean }) {
  if (!input.confirmed) throw Error("RESTORE_CONFIRMATION_REQUIRED");
  validateInput(input);
  const root = realpathSync(input.targetDirectory);
  const target = identifyRestoreReconciliationTarget(root);
  const lock = acquireInstanceLock(root);
  const activation = "blocked" as const;
  try {
    if (!isDeepStrictEqual(target, identifyRestoreReconciliationTarget(lock.dataDirectory))) {
      throw Error("RESTORE_REVIEW_SOURCE_CHANGED");
    }
    const { existing, source } = readLocalRestoreSnapshot(
      lock.dataDirectory, path => readRestoreGitHubReconciliation(path, input.runId),
    );
    if (!source) return { state: "already-recorded" as const, activation, receipt: existing };
    const observation = await observe(input, source.identity);
    if (observation.state === "unconfirmed") return { state: observation.state, activation };
    const { taskId, runId, generation, leaseId, title, connectorId, identity } = source;
    const { pullRequest } = observation, observedAt = new Date().toISOString();
    const intent = pullRequestIntent({
      ...identity, taskId, run: { id: runId, generation, leaseId }, title,
      body: `Verified by Agent Dispatcher run ${runId}.`,
    }, connectorId);
    const evidence = pullRequestDeliveryEvidence({ taskId, runId, generation, connectorInstanceId: connectorId,
      idempotencyKey: identity.idempotencyKey, commit: identity.expectedHeadCommit, pullRequest, now: observedAt });
    const receipt = recordRestoreGitHubPullRequest(lock.dataDirectory, target, source, intent, pullRequest, evidence, observedAt);
    return { state: "recorded" as const, activation, receipt };
  } finally {
    lock.release();
  }
}
