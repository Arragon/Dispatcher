import { parseSecretReference } from "@dispatcher/config";
import { GitHubScmConnector, type IntegrationFetch, type SecretResolver } from "@dispatcher/integrations";
import { readRestoreGitHubIdentity } from "@dispatcher/persistence";
import { readLocalRestoreSnapshot } from "./local-backups.js";

export async function observeRestoredGitHubPullRequest(input: {
  targetDirectory: string;
  runId: string;
  credentialRef: string;
  resolveSecret: SecretResolver;
  fetch?: IntegrationFetch;
}) {
  const { targetDirectory, runId, credentialRef, resolveSecret, fetch } = input;
  if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(runId) ||
      parseSecretReference(credentialRef).namespace !== "github") {
    throw Error("RESTORE_GITHUB_INPUT_INVALID");
  }
  const { identity, ...source } = readLocalRestoreSnapshot(
    targetDirectory, path => readRestoreGitHubIdentity(path, runId),
  );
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
  const observation = await connector.observePullRequest({ ...identity, signal: AbortSignal.timeout(10_000) });
  return {
    version: 1 as const, ...source, repository: identity.repository,
    headBranch: identity.headBranch, baseBranch: identity.baseBranch,
    expectedHeadCommit: identity.expectedHeadCommit, observedAt: new Date().toISOString(),
    activation: "blocked" as const, observation,
  };
}
