import { parseSecretReference } from "@dispatcher/config";
import { observeLinearComment, type IntegrationFetch, type SecretResolver } from "@dispatcher/integrations";
import { readRestoreLinearComment } from "@dispatcher/persistence";
import { readLocalRestoreSnapshot } from "./local-backups.js";

export async function observeRestoredLinearComment(input: {
  targetDirectory: string;
  outboxId: string;
  credentialRef: string;
  resolveSecret: SecretResolver;
  fetch?: IntegrationFetch;
}) {
  const { targetDirectory, outboxId, credentialRef, resolveSecret, fetch } = input;
  if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(outboxId) ||
      parseSecretReference(credentialRef).namespace !== "linear") throw Error("RESTORE_LINEAR_INPUT_INVALID");

  const { identity, ...source } = readLocalRestoreSnapshot(
    targetDirectory, path => readRestoreLinearComment(path, outboxId),
  );
  const observation = await observeLinearComment({
    ...identity, readToken: () => resolveSecret(credentialRef),
    ...(fetch ? { fetch } : {}),
  });
  return {
    version: 1 as const, ...source, issueId: identity.issueId, observedAt: new Date().toISOString(),
    activation: "blocked" as const, observation,
  };
}
