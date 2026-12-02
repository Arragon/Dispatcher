import { createHash } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { HistoryPage, HistoryRequest, NativeTurnFact } from "@dispatcher/domain";
import { AdapterContractError } from "./contracts.js";
import { OpenCodeV2Error, projectOpenCodeHistoryEntries } from "./opencode-server.js";

const digest = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export function openCodeDatabasePath(environment: NodeJS.ProcessEnv): string | undefined {
  const root = join(environment.XDG_DATA_HOME ?? join(homedir(), ".local", "share"), "opencode");
  const file = environment.OPENCODE_DB ?? "opencode.db";
  if (!file || file.length > 4096 || file === ":memory:" || Array.from(file).some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)) return;
  if (!isAbsolute(file) && !isAbsolute(root)) return;
  return resolve(root, file);
}

/** Bind physical SQLite and account metadata without reading credential values. */
export function readOpenCodeAccountBinding(database: string): string {
  const path = realpathSync(database);
  const stat = statSync(path);
  if (!stat.isFile()) throw new Error("OpenCode account storage is not a regular file");
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return accountBinding(db, path, stat.dev, stat.ino);
  } catch {
    throw new AdapterContractError("NATIVE_VERSION_UNSUPPORTED", "This OpenCode version has not qualified the native catalog schema");
  } finally {
    db.close();
  }
}

function accountBinding(db: DatabaseSync, path: string, dev: number, ino: number): string {
  return digest({
    path, dev, ino,
    state: db.prepare("SELECT id, active_account_id, active_org_id FROM account_state ORDER BY id").all(),
    accounts: db.prepare("SELECT id, url FROM account ORDER BY id").all(),
    credentials: db.prepare("SELECT id, integration_id, connector_id, method_id, active, time_updated FROM credential ORDER BY id").all(),
    control: db.prepare("SELECT email, url, active, time_updated FROM control_account ORDER BY email, url").all(),
  });
}

export interface OpenCodeHistoryStorageScope {
  database: string;
  workspace: string;
  account: string;
  fingerprint: string;
}

export interface OpenCodeStoredHistoryReceipt {
  version: 1;
  fingerprint: string;
  nativeSessionId: string;
  nativeMessageId: string;
  nativeTurnId: string;
  rangeFingerprint: string;
}

export function captureOpenCodeHistoryStorage(
  environment: NodeJS.ProcessEnv,
  workspacePath: string,
  executable: string,
): OpenCodeHistoryStorageScope | undefined {
  try {
    const configuredDatabase = openCodeDatabasePath(environment);
    if (!configuredDatabase) return;
    const database = realpathSync(configuredDatabase);
    const workspace = realpathSync(workspacePath);
    const workspaceStat = statSync(workspace, { bigint: true });
    const binary = realpathSync(executable);
    const binaryStat = statSync(binary, { bigint: true });
    if (!workspaceStat.isDirectory() || !binaryStat.isFile()) return;
    const account = readOpenCodeAccountBinding(database);
    const fingerprint = digest([
      "opencode", "2.2.0", account,
      workspace, String(workspaceStat.dev), String(workspaceStat.ino),
      binary, String(binaryStat.dev), String(binaryStat.ino), String(binaryStat.size), String(binaryStat.mtimeNs),
    ]);
    return { database, workspace, account, fingerprint };
  } catch {
    return;
  }
}

function unavailable(): never {
  throw new OpenCodeV2Error("OPENCODE_STORED_HISTORY_UNAVAILABLE");
}

function sequence(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function readHistoryStorage<T>(scope: OpenCodeHistoryStorageScope, read: (db: DatabaseSync) => T): T {
  const stat = statSync(scope.database, { bigint: true });
  if (!stat.isFile() || realpathSync(scope.database) !== scope.database) unavailable();
  const db = new DatabaseSync(scope.database, { readOnly: true });
  try {
    db.exec("BEGIN");
    if (accountBinding(db, scope.database, Number(stat.dev), Number(stat.ino)) !== scope.account) unavailable();
    const result = read(db);
    const current = statSync(scope.database, { bigint: true });
    if (current.dev !== stat.dev || current.ino !== stat.ino || realpathSync(scope.database) !== scope.database) unavailable();
    return result;
  } finally {
    db.close();
  }
}

function acceptedRange(db: DatabaseSync, workspace: string, sessionId: string, first: string, terminal: string) {
  const session = db.prepare("SELECT directory, project_id, version, parent_id, fork_session_id FROM session_v2 WHERE id=?").get(sessionId);
  if (!session || session.version !== "2.2.0" || typeof session.project_id !== "string" || !session.project_id ||
      typeof session.directory !== "string" || !isAbsolute(session.directory) || realpathSync(session.directory) !== workspace ||
      session.parent_id !== null || session.fork_session_id !== null) unavailable();

  const message = db.prepare("SELECT seq FROM session_message WHERE session_id=? AND id=? AND type=?");
  const start = message.get(sessionId, first, "user")?.seq;
  const end = message.get(sessionId, terminal, "idle")?.seq;
  if (!sequence(start) || !sequence(end) || end <= start) unavailable();
  return { start, end, fingerprint: digest([session.project_id, session.directory, start, end]) };
}

/** The owning live runtime must already have verified these two native messages. */
export function attestOpenCodeStoredHistory(scope: OpenCodeHistoryStorageScope, fact: NativeTurnFact): OpenCodeStoredHistoryReceipt | undefined {
  const { nativeSessionId, nativeMessageId, nativeTurnId } = fact;
  if (!nativeSessionId || !nativeMessageId || !nativeTurnId || !["completed", "failed"].includes(fact.state)) return;
  try {
    return readHistoryStorage(scope, db => {
      const range = acceptedRange(db, scope.workspace, nativeSessionId, nativeMessageId, nativeTurnId);
      return { version: 1, fingerprint: scope.fingerprint, nativeSessionId, nativeMessageId, nativeTurnId, rangeFingerprint: range.fingerprint };
    });
  } catch {
    return;
  }
}

function decodeCursor(cursor: string, receipt: OpenCodeStoredHistoryReceipt, start: number, end: number): number {
  if (cursor.length > 512 || !/^[A-Za-z0-9_-]+$/.test(cursor)) unavailable();
  const decoded: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  if (!Array.isArray(decoded) || decoded.length !== 4 || decoded[0] !== 1 || decoded[1] !== receipt.nativeSessionId ||
      decoded[2] !== receipt.rangeFingerprint || !sequence(decoded[3]) || decoded[3] < start || decoded[3] >= end) unavailable();
  return decoded[3];
}

export function readOpenCodeStoredHistory(scope: OpenCodeHistoryStorageScope, receipt: OpenCodeStoredHistoryReceipt, request: HistoryRequest): HistoryPage {
  if (receipt.version !== 1 || scope.fingerprint !== receipt.fingerprint || !Number.isSafeInteger(request.limit) ||
      request.limit < 1 || request.limit > 100) unavailable();
  return readHistoryStorage(scope, db => {
    const { nativeSessionId, nativeMessageId, nativeTurnId, rangeFingerprint } = receipt;
    const range = acceptedRange(db, scope.workspace, nativeSessionId, nativeMessageId, nativeTurnId);
    if (range.fingerprint !== rangeFingerprint) unavailable();
    const after = request.cursor === undefined ? range.start - 1 : decodeCursor(request.cursor, receipt, range.start, range.end);
    const rows = db.prepare(`
      SELECT id, type, seq, time_created,
        CASE WHEN length(CAST(data AS BLOB)) <= 65536 THEN data END AS payload
      FROM session_message WHERE session_id=? AND seq>? AND seq<=? ORDER BY seq LIMIT ?
    `).all(nativeSessionId, after, range.end, request.limit + 1);
    const page = rows.slice(0, request.limit);
    const entries = projectOpenCodeHistoryEntries(page.map(row => {
      if (typeof row.payload !== "string") unavailable();
      const payload: unknown = JSON.parse(row.payload);
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) unavailable();
      return { ...payload, id: row.id, type: row.type, time: { created: row.time_created } };
    }));
    const more = rows.length > request.limit;
    const nextCursor = more ? Buffer.from(JSON.stringify([1, nativeSessionId, rangeFingerprint, page.at(-1)?.seq])).toString("base64url") : undefined;
    return {
      version: 1, nativeSessionId, source: "opencode", state: "available", range: "retained-range", completeness: "partial",
      entries: entries.entries, ...(nextCursor ? { nextCursor } : {}),
      gaps: [...new Set([...entries.gaps, "OPENCODE_RETAINED_TURN", ...(more ? ["HISTORY_MORE_PAGES"] : [])])],
    };
  });
}
