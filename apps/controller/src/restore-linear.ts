import { parseSecretReference } from "@dispatcher/config";
import { observeLinearComment, type IntegrationFetch, type SecretResolver } from "@dispatcher/integrations";
import { acquireInstanceLock, identifyRestoreReconciliationTarget, readRestoreLinearComment, readRestoreLinearReconciliation, recordRestoreLinearComment } from "@dispatcher/persistence";
import { realpathSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { readLocalRestoreSnapshot } from "./local-backups.js";

interface RestoreLinearInput {
  targetDirectory: string;
  outboxId: string;
  credentialRef: string;
  resolveSecret: SecretResolver;
  fetch?: IntegrationFetch;
}

function validateInput({ outboxId, credentialRef }: RestoreLinearInput) {
  if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(outboxId) ||
      parseSecretReference(credentialRef).namespace !== "linear") throw Error("RESTORE_LINEAR_INPUT_INVALID");
}

function observe(input: RestoreLinearInput, identity: ReturnType<typeof readRestoreLinearComment>["identity"]) {
  return observeLinearComment({
    ...identity, readToken: () => input.resolveSecret(input.credentialRef),
    ...(input.fetch ? { fetch: input.fetch } : {}),
  });
}

export async function observeRestoredLinearComment(input: RestoreLinearInput) {
  validateInput(input);
  const source = readLocalRestoreSnapshot(
    input.targetDirectory, path => readRestoreLinearComment(path, input.outboxId),
  );
  const { snapshotSha256, outboxId, connectorId, canonicalTaskId, canonicalRevision, identity } = source;
  const observation = await observe(input, identity);
  return {
    version: 1 as const, snapshotSha256, outboxId, connectorId, canonicalTaskId, canonicalRevision,
    issueId: identity.issueId, observedAt: new Date().toISOString(),
    activation: "blocked" as const, observation,
  };
}

export async function reconcileRestoredLinearComment(input: RestoreLinearInput & { confirmed: boolean }) {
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
      lock.dataDirectory, path => readRestoreLinearReconciliation(path, input.outboxId),
    );
    if (!source) return { state: "already-recorded" as const, activation, receipt: existing };
    const observation = await observe(input, source.identity);
    if (observation.state === "unconfirmed") return { state: observation.state, activation };
    const receipt = recordRestoreLinearComment(
      lock.dataDirectory, target, source, observation.commentId, new Date().toISOString(),
    );
    return { state: "recorded" as const, activation, receipt };
  } finally {
    lock.release();
  }
}
