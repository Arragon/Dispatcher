import { realpathSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { parseSecretReference } from "@dispatcher/config";
import { observeSlackPost, SLACK_API, slackPostRouteHash, type MessagingFetch, type MessagingSecretResolver } from "@dispatcher/integrations";
import { acquireInstanceLock, identifyRestoreReconciliationTarget, readRestoreSlackPost, recordRestoreSlackPost } from "@dispatcher/persistence";
import { credentialFingerprint } from "./credential-context.js";
import { readLocalRestoreSnapshot } from "./local-backups.js";
import { contentHash } from "./task-publications.js";

interface RestoreSlackInput {
  targetDirectory: string;
  postId: string;
  messageId: string;
  credentialRef: string;
  resolveSecret: MessagingSecretResolver;
  fetch?: MessagingFetch;
}

function readSource(input: RestoreSlackInput, directory = input.targetDirectory) {
  if (!/^[a-f0-9]{64}$/.test(input.postId) || !/^[0-9]{1,20}\.[0-9]{1,12}$/.test(input.messageId) ||
      parseSecretReference(input.credentialRef).namespace !== "slack") throw Error("RESTORE_SLACK_INPUT_INVALID");
  const source = readLocalRestoreSnapshot(directory, path => readRestoreSlackPost(path, input.postId));
  const { botTokenRef, signingSecretRef, epochs } = source;
  const route = { apiBase: SLACK_API, botTokenRef, signingSecretRef };
  const credentials = credentialFingerprint([botTokenRef, signingSecretRef], key => epochs[key] ?? undefined);
  if (botTokenRef !== input.credentialRef ||
      slackPostRouteHash(route.apiBase, botTokenRef, contentHash({ route, credentials })) !== source.routeHash) {
    throw Error("RESTORE_SLACK_ROUTE_UNCONFIRMED");
  }
  return source;
}

async function observe(input: RestoreSlackInput, source: ReturnType<typeof readSource>) {
  if (source.state === "SENT") return source.messageId === input.messageId
    ? { state: "already-recorded", messageId: input.messageId } as const
    : { state: "unconfirmed" } as const;
  return observeSlackPost({
    post: source.identity, messageId: input.messageId,
    readToken: () => input.resolveSecret(input.credentialRef),
    ...(input.fetch ? { fetch: input.fetch } : {}),
  });
}

export async function observeRestoredSlackPost(input: RestoreSlackInput) {
  const source = readSource(input);
  const { snapshotSha256, connectorId, identity: { id: postId } } = source;
  return { snapshotSha256, connectorId, postId, activation: "blocked" as const, observation: await observe(input, source) };
}

export async function reconcileRestoredSlackPost(input: RestoreSlackInput & { confirmed: boolean }) {
  if (!input.confirmed) throw Error("RESTORE_CONFIRMATION_REQUIRED");
  const root = realpathSync(input.targetDirectory);
  const target = identifyRestoreReconciliationTarget(root);
  const lock = acquireInstanceLock(root);
  const activation = "blocked" as const;
  try {
    if (!isDeepStrictEqual(target, identifyRestoreReconciliationTarget(lock.dataDirectory))) {
      throw Error("RESTORE_REVIEW_SOURCE_CHANGED");
    }
    const source = readSource(input, lock.dataDirectory);
    const result = await observe(input, source);
    if (result.state !== "matched") return { ...result, activation };
    const receipt = recordRestoreSlackPost(lock.dataDirectory, target, source, result.messageId, new Date().toISOString());
    return { state: "recorded" as const, activation, receipt };
  } finally {
    lock.release();
  }
}
