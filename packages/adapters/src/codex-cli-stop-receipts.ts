import { constants, closeSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { NativeTurnCompletion } from "@dispatcher/domain";

export type CodexOwnerInvocation = Pick<NativeTurnCompletion, "invocationId" | "runId" | "sessionId" | "profileId" | "execution">;
interface JournalIdentity { path: string; device: string; inode: string }
export interface CodexStopReceiptDestination { journal: JournalIdentity; invocation: CodexOwnerInvocation }
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const maxReceiptBytes = 8_192;

function journalIdentity(path: string): JournalIdentity | undefined {
  const stat = lstatSync(path, { bigint: true });
  const uid = process.getuid?.();
  if (uid === undefined || !stat.isDirectory() || stat.uid !== BigInt(uid) || (stat.mode & 0o077n) !== 0n || realpathSync(path) !== path) return;
  return { path, device: String(stat.dev), inode: String(stat.ino) };
}

function journalPath(dataDirectory: string): string {
  return join(realpathSync(dataDirectory), "codex-stop-receipts");
}

export function prepareCodexStopReceipt(dataDirectory: string, invocation: CodexOwnerInvocation): CodexStopReceiptDestination | undefined {
  if (!uuid.test(invocation.invocationId)) return;
  try {
    const path = journalPath(dataDirectory);
    mkdirSync(path, { recursive: true, mode: 0o700 });
    const journal = journalIdentity(path);
    if (journal) return { journal, invocation: structuredClone(invocation) };
  } catch { /* An unavailable journal leaves restart recovery unconfirmed. */ }
}

function completion(invocation: CodexOwnerInvocation, providerSessionId: string, completedAt: string): NativeTurnCompletion {
  return {
    version: 1, ...invocation, backendId: "codex-exec-json", providerSessionId,
    producer: "owned-process-group", outcome: "cancelled", completedAt,
  };
}

export function publishCodexStopReceipt(destination: CodexStopReceiptDestination, providerSessionId: string, completedAt: string): void {
  if (!uuid.test(destination.invocation.invocationId) || !uuid.test(providerSessionId) || !Number.isFinite(Date.parse(completedAt))) return;
  const { path } = destination.journal;
  if (!isDeepStrictEqual(journalIdentity(path), destination.journal)) return;
  const payload = JSON.stringify(completion(destination.invocation, providerSessionId, completedAt));
  if (Buffer.byteLength(payload) > maxReceiptBytes) return;
  const temporary = join(path, `.stop-${randomUUID()}.tmp`);
  const fd = openSync(temporary, "wx", 0o600);
  try {
    writeFileSync(fd, payload);
    fsyncSync(fd);
    if (isDeepStrictEqual(journalIdentity(path), destination.journal)) {
      linkSync(temporary, join(path, `${destination.invocation.invocationId}.json`));
    }
  } finally {
    closeSync(fd);
    unlinkSync(temporary);
  }
}

export function readCodexStopReceipt(dataDirectory: string, invocation: CodexOwnerInvocation, providerSessionId: string, invokedAt: string): NativeTurnCompletion | undefined {
  if (!uuid.test(invocation.invocationId) || !uuid.test(providerSessionId) || !Number.isFinite(Date.parse(invokedAt))) return;
  try {
    const path = journalPath(dataDirectory);
    const identity = journalIdentity(path);
    if (!identity) return;
    const fd = openSync(join(path, `${invocation.invocationId}.json`), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0 || stat.size > maxReceiptBytes) return;
      const buffer = Buffer.alloc(maxReceiptBytes + 1);
      const bytes = readSync(fd, buffer, 0, buffer.length, 0);
      if (bytes !== stat.size || bytes > maxReceiptBytes || !isDeepStrictEqual(journalIdentity(path), identity)) return;
      const receipt = JSON.parse(buffer.toString("utf8", 0, bytes)) as Partial<NativeTurnCompletion> | null;
      if (typeof receipt?.completedAt !== "string" || !(Date.parse(receipt.completedAt) >= Date.parse(invokedAt))) return;
      const expected = completion(invocation, providerSessionId, receipt.completedAt);
      if (isDeepStrictEqual(receipt, expected)) return expected;
    } finally {
      closeSync(fd);
    }
  } catch { /* Missing or invalid receipt leaves recovery unconfirmed. */ }
}
