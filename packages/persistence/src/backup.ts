import { createHash } from "node:crypto";
import { isGitDeliveryTarget, type DeliveryEvidence, type NativeModelInvocation, type NativeTurnCompletion, type Run } from "@dispatcher/domain";
import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import {acquireInstanceLock, INSTANCE_LOCK_FILE} from "./instance-lock.js";
import { DispatcherDatabase, migrations } from "./index.js";
import { assertDatabaseLocationOperational, assertDatabaseOperational, assertDatabaseSchema, databaseWriterProtocol, DATABASE_ARCHIVE_KIND, DATABASE_ARCHIVE_MARKER, DatabaseCompatibilityError, hasTable, RESTORE_BARRIER_KIND, restoreReconciliationRequired } from "./database-compatibility.js";

export interface BackupInventory {tasks:number;runs:number;sessions:number;evidence:number;pendingOutbox:number;unresolvedCommands:number;}
export interface DispatcherBackupManifest {version:1;databaseFile:"dispatcher.sqlite";capturedAt:string;schemaVersion:number;bytes:number;sha256:string;inventory:BackupInventory;}
export interface DatabaseInspection {schemaVersion:number;integrity:boolean;inventory:BackupInventory;reconciliationRequired:boolean;}
export interface DispatcherRestorePlan {version:1;applied:boolean;schemaVersion:number;snapshotSha256:string;inventory:BackupInventory;reconciliationRequired:true;}
export interface OfflineBackupOrigin { identity:string;mainSha256:string;walSha256:string|null;directoryIdentity?:string }
export interface OnlineBackupOrigin { mode: "online"; identity: string; directoryIdentity: string }
type BackupOrigin = OfflineBackupOrigin | OnlineBackupOrigin;
const RESTORE_ACTIVATION_KIND = "database-restore-activation";
export const RESTORE_PREPARED_MARKER = '{"version":1}\n';
const MAX_DATABASE_BYTES=2*1024*1024*1024;
function fail(code:string):never{throw new DatabaseCompatibilityError(code);}
export function backupDirectoryIdentity(directory: string, includeDatabase = true) {
  const identify = (path: string, isDirectory: boolean) => {
    const stat = lstatSync(path, { bigint: true });
    if ((isDirectory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1n) ||
        (stat.mode & 0o022n) !== 0n || (process.getuid && stat.uid !== BigInt(process.getuid()))) {
      throw Error("RESTORE_ACTIVATION_DIRECTORY_UNSAFE");
    }
    return [stat.dev.toString(), stat.ino.toString()];
  };
  return createHash("sha256").update(JSON.stringify([directory, identify(directory, true),
    ...(includeDatabase ? [identify(join(directory, "dispatcher.sqlite"), false)] : []),
    identify(join(directory, INSTANCE_LOCK_FILE), false),
  ])).digest("hex");
}
function regular(path:string,maxBytes:number):number {
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try{const info=fstatSync(fd);if(!info.isFile()||info.size<1||info.size>maxBytes)fail("BACKUP_FILE_INVALID");return fd;}catch(error){closeSync(fd);throw error;}
}
function digest(fd:number,destination?:number):{sha256:string;bytes:number} {
  const before=fstatSync(fd),chunk=Buffer.alloc(1024*1024),hash=createHash("sha256");let bytes=0;
  while(bytes<before.size){const count=readSync(fd,chunk,0,Math.min(chunk.length,before.size-bytes),bytes);if(!count)fail("BACKUP_FILE_CHANGED");hash.update(chunk.subarray(0,count));if(destination!==undefined){let written=0;while(written<count)written+=writeSync(destination,chunk,written,count-written);}bytes+=count;}
  const after=fstatSync(fd);if(after.size!==before.size||after.mtimeMs!==before.mtimeMs||readSync(fd,chunk,0,1,bytes)!==0)fail("BACKUP_FILE_CHANGED");
  return {sha256:hash.digest("hex"),bytes};
}
function inspect(db:DatabaseSync):DatabaseInspection {
  assertDatabaseSchema(db,migrations);if(!hasTable(db,"schema_migrations"))fail("DATABASE_SCHEMA_UNSUPPORTED");
  const count=(table:string,condition="")=>hasTable(db,table)?Number(db.prepare(`SELECT COUNT(*) AS count FROM ${table} ${condition}`).get()?.count):0;
  const integrity=db.prepare("PRAGMA integrity_check").all().length===1&&db.prepare("PRAGMA integrity_check").get()?.integrity_check==="ok"&&db.prepare("PRAGMA foreign_key_check").all().length===0;
  return {schemaVersion:Number(db.prepare("SELECT COALESCE(MAX(version),0) AS version FROM schema_migrations").get()?.version),integrity,reconciliationRequired:restoreReconciliationRequired(db),inventory:{tasks:count("canonical_tasks"),runs:count("entities","WHERE kind='run'"),sessions:count("entities","WHERE kind='session'"),evidence:count("delivery_evidence"),pendingOutbox:count("outbox_events","WHERE status!='DELIVERED'"),unresolvedCommands:count("interaction_commands","WHERE state IN ('RESERVED','SENDING','UNKNOWN')")}};
}
export function inspectDispatcherDatabase(path:string):DatabaseInspection {
  const fd=regular(path,MAX_DATABASE_BYTES);let db:DatabaseSync|undefined;
  try{db=new DatabaseSync(path,{readOnly:true,timeout:5000});const opened=fstatSync(fd),current=lstatSync(path);if(current.isSymbolicLink()||opened.dev!==current.dev||opened.ino!==current.ino)fail("BACKUP_FILE_CHANGED");return inspect(db);}finally{db?.close();closeSync(fd);}
}

function preparedRestoreProvenance(db: DatabaseSync) {
  const { integrity, schemaVersion, reconciliationRequired } = inspect(db);
  if (!integrity) fail("RESTORE_REVIEW_INTEGRITY_FAILED");
  if (!reconciliationRequired || db.prepare("SELECT 1 FROM entities WHERE kind=? LIMIT 1").get(DATABASE_ARCHIVE_KIND)) {
    fail("RESTORE_REVIEW_NOT_PREPARED");
  }
  const barrier = db.prepare(`
    SELECT id, json_extract(document_json, '$.version') AS version,
      json_extract(document_json, '$.state') AS state,
      substr(json_extract(document_json, '$.snapshotSha256'), 1, 65) AS snapshotSha256
    FROM entities WHERE kind=? LIMIT 2
  `).all(RESTORE_BARRIER_KIND);
  const provenance = barrier[0];
  if (barrier.length !== 1 || provenance?.id !== "active" || provenance.version !== 1 ||
      provenance.state !== "RECONCILIATION_REQUIRED" || typeof provenance.snapshotSha256 !== "string" ||
      !/^[a-f0-9]{64}$/.test(provenance.snapshotSha256)) {
    fail("RESTORE_REVIEW_BARRIER_INVALID");
  }
  return { schemaVersion, snapshotSha256: provenance.snapshotSha256 };
}

/** Reads a private copy of a prepared restore. Saved records describe the backup. */
function withPreparedRestore<T>(path: string, read: (db: DatabaseSync, schemaVersion: number, snapshotSha256: string) => T): T {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec("BEGIN");
    const { schemaVersion, snapshotSha256 } = preparedRestoreProvenance(db);
    return read(db, schemaVersion, snapshotSha256);
  } finally {
    db.close();
  }
}

function readOwnedCodexStopTime(db: DatabaseSync, runId: string): string | undefined {
  const row = db.prepare(`
    SELECT r.document_json AS run, s.document_json AS adapter, m.record_json AS invocation, c.record_json AS receipt
    FROM entities r
    JOIN entities s ON s.kind='adapter-session' AND s.id=json_extract(r.document_json,'$.sessionId')
      AND json_extract(s.document_json,'$.providerSessionId')=json_extract(r.document_json,'$.providerSessionId')
    JOIN native_model_invocations m ON m.run_id=r.id AND m.session_id=s.id
      AND m.id=json_extract(s.document_json,'$.modelInvocationId') AND m.id=json_extract(s.document_json,'$.turnId')
    JOIN native_turn_completions c ON c.invocation_id=m.id
    WHERE r.kind='run' AND r.id=?
  `).get(runId);
  if (!row) return;
  const run = JSON.parse(String(row.run)) as Run;
  const invocation = JSON.parse(String(row.invocation)) as NativeModelInvocation | null;
  const receipt = JSON.parse(String(row.receipt)) as NativeTurnCompletion | null;
  const adapter = JSON.parse(String(row.adapter)) as Pick<NativeModelInvocation, "runId" | "profileId" | "backendId" | "execution"> | null;
  if (!invocation || !receipt || run.id !== runId || !run.providerSessionId ||
      run.executionSelection?.backendId !== "codex-exec-json" || !Number.isSafeInteger(run.attempt) ||
      !Number.isSafeInteger(run.generation) || !run.leaseId) return;
  const execution = { generation: run.generation, attempt: run.attempt, leaseId: run.leaseId };
  const matchesRun = (record: NativeModelInvocation | NativeTurnCompletion) => record.version === 1 &&
    record.runId === runId && record.sessionId === run.sessionId && record.profileId === run.profileId &&
    record.backendId === "codex-exec-json" && isDeepStrictEqual(record.execution, execution);
  if (!adapter || adapter.runId !== run.id || adapter.profileId !== run.profileId ||
      adapter.backendId !== "codex-exec-json" || !isDeepStrictEqual(adapter.execution, execution) ||
      !matchesRun(invocation) || !matchesRun(receipt) || receipt.invocationId !== invocation.id ||
      receipt.producer !== "owned-process-group" || receipt.outcome !== "cancelled" ||
      receipt.providerSessionId !== run.providerSessionId ||
      (invocation.nativeSessionId !== undefined && invocation.nativeSessionId !== run.providerSessionId) ||
      typeof receipt.completedAt !== "string" || receipt.completedAt.length > 64 ||
      !(Date.parse(receipt.completedAt) >= Date.parse(invocation.invokedAt))) return;
  return receipt.completedAt;
}

export function readRestoreReview(path: string) {
  return withPreparedRestore(path, (db, schemaVersion, snapshotSha256) => {
    const rows = (query: string) => {
      const result = db.prepare(query + " LIMIT 1001").all();
      if (result.length > 1000 || result.some(row =>
        Object.values(row).some(value => typeof value === "string" && value.length > 512))) {
        fail("RESTORE_REVIEW_LIMIT");
      }
      return result;
    };
    const hasStopReceipts = hasTable(db, "native_model_invocations") && hasTable(db, "native_turn_completions");
    return {
      version: 1 as const, schemaVersion, snapshotSha256,
      activation: "blocked" as const, effectsAfterBackup: "unverified" as const,
      runs: rows(`
        SELECT substr(id, 1, 513) AS id,
          CASE json_type(document_json, '$.taskId') WHEN 'text'
            THEN substr(json_extract(document_json, '$.taskId'), 1, 513) END AS taskId,
          CASE json_type(document_json, '$.generation') WHEN 'integer'
            THEN json_extract(document_json, '$.generation') END AS generation,
          CASE json_type(document_json, '$.state') WHEN 'text'
            THEN substr(json_extract(document_json, '$.state'), 1, 513) END AS state,
          CASE json_type(document_json, '$.sessionId') WHEN 'text'
            THEN substr(json_extract(document_json, '$.sessionId'), 1, 513) END AS sessionId,
          CASE json_type(document_json, '$.providerId') WHEN 'text'
            THEN substr(json_extract(document_json, '$.providerId'), 1, 513) END AS providerId,
          CASE json_type(document_json, '$.providerSessionId') WHEN 'text'
            THEN substr(json_extract(document_json, '$.providerSessionId'), 1, 513) END AS providerSessionId,
          CASE WHEN json_extract(document_json, '$.recoveryReason') IN
            ('NATIVE_OUTCOME_UNKNOWN', 'VERIFICATION_OUTCOME_UNKNOWN', 'REMOTE_RECONCILE_REQUIRED', 'REMOTE_LEASE_INVALID')
            THEN json_extract(document_json, '$.recoveryReason') END AS recoveryReason
        FROM entities WHERE kind='run' ORDER BY id
      `).map(run => {
        if (!hasStopReceipts || run.providerId !== "codex" || run.state !== "RUNNER_UNAVAILABLE" ||
            run.recoveryReason !== "NATIVE_OUTCOME_UNKNOWN" || typeof run.id !== "string") return run;
        const ownedCodexStoppedAt = readOwnedCodexStopTime(db, run.id);
        return ownedCodexStoppedAt ? { ...run, ownedCodexStoppedAt } : run;
      }),
      outbox: rows(`
        SELECT substr(id, 1, 513) AS id, substr(connector_instance_id, 1, 513) AS connectorInstanceId,
          substr(status, 1, 513) AS status, attempt
        FROM outbox_events WHERE status<>'DELIVERED' ORDER BY id
      `),
      slackPosts: rows(`
        SELECT substr(id, 1, 513) AS id,
          substr(json_extract(document_json,'$.connectorId'),1,513) AS connectorId,
          substr(json_extract(document_json,'$.state'),1,513) AS state,
          substr(json_extract(document_json,'$.channel'),1,513) AS channel,
          substr(json_extract(document_json,'$.threadId'),1,513) AS threadId,
          substr(updated_at,1,513) AS attemptedAt
        FROM entities WHERE kind='slack-post'
          AND COALESCE(json_extract(document_json,'$.state'),'UNKNOWN')<>'SENT' ORDER BY id
      `),
      runNotifications: rows(`
        SELECT substr(id,1,513) AS id, substr(json_extract(document_json,'$.runId'),1,513) AS runId,
          substr(json_extract(document_json,'$.status'),1,513) AS status
        FROM entities WHERE kind='delivery-feedback'
          AND COALESCE(json_extract(document_json,'$.status'),'UNKNOWN') NOT IN ('SENT','OBSOLETE','DECLINED')
        ORDER BY id
      `),
      nativeBindings: rows(`
        SELECT substr(b.session_id, 1, 513) AS sessionId, substr(b.profile_id, 1, 513) AS profileId,
          substr(c.active_run_id, 1, 513) AS runId, c.epoch, c.state
        FROM native_bindings b LEFT JOIN session_controls c USING(session_id) ORDER BY b.session_id
      `),
      nativeCommands: rows(`
        SELECT substr(id, 1, 513) AS id, substr(session_id, 1, 513) AS sessionId, state, revision
        FROM interaction_commands
        WHERE state IN ('RESERVED','SENDING','UNKNOWN') OR json_extract(document_json, '$.nativeReceipt.state')='queued'
        ORDER BY id
      `),
      delivery: rows(`
        SELECT kind, substr(id, 1, 513) AS id, CASE json_type(document_json, '$.state') WHEN 'text'
            THEN substr(json_extract(document_json, '$.state'), 1, 513) END AS state
        FROM entities WHERE kind IN ('scm-pr-intent','local-git-delivery','git-push-delivery','native-snapshot-commit','local-git-command')
        ORDER BY kind,id
      `),
      deliveryEvidence: rows(`
        SELECT substr(id, 1, 513) AS id, substr(run_id, 1, 513) AS runId,
          substr(connector_instance_id, 1, 513) AS connectorInstanceId,
          substr(kind, 1, 513) AS kind, substr(external_id, 1, 513) AS externalId
        FROM delivery_evidence ORDER BY id
      `),
    };
  });
}

const GITHUB_RECONCILIATION_KIND = "restore-github-pr-receipt";

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function offlineBackupOrigin(value: unknown): OfflineBackupOrigin | undefined {
  const { identity, mainSha256, walSha256, directoryIdentity } = object(value);
  const digest = (part: unknown): part is string => typeof part === "string" && /^[a-f0-9]{64}$/.test(part);
  if (digest(identity) && digest(mainSha256) && (walSha256 === null || digest(walSha256)) &&
      (directoryIdentity === undefined || digest(directoryIdentity))) {
    return { identity, mainSha256, walSha256, ...(directoryIdentity ? { directoryIdentity } : {}) };
  }
}

function backupOrigin(value: unknown): BackupOrigin | undefined {
  const { mode, identity, directoryIdentity } = object(value);
  if (mode !== "online") return offlineBackupOrigin(value);
  if (typeof identity === "string" && typeof directoryIdentity === "string" &&
      [identity, directoryIdentity].every(part => /^[a-f0-9]{64}$/.test(part))) {
    return { mode, identity, directoryIdentity };
  }
}

function readBackupOrigin(record: Record<string, unknown>) {
  return backupOrigin(record.onlineOrigin ?? record.offlineOrigin);
}

export function readOfflineRestoreHandover(path: string, targetIdentity: string) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec("BEGIN");
    if (db.prepare("SELECT 1 FROM entities WHERE kind=? LIMIT 1").get(DATABASE_ARCHIVE_KIND)) {
      fail("RESTORE_ACTIVATION_NOT_PREPARED");
    }
    const read = (kind: string, id: string) => {
      const row = db.prepare(`SELECT CASE WHEN length(CAST(document_json AS BLOB))<=4096
        THEN document_json END AS document FROM entities WHERE kind=? AND id=?`).get(kind, id);
      return row && typeof row.document === "string" ? object(JSON.parse(row.document)) : {};
    };
    if (restoreReconciliationRequired(db)) {
      const { snapshotSha256 } = preparedRestoreProvenance(db);
      const origin = readBackupOrigin(read(RESTORE_BARRIER_KIND, "active"));
      if (!origin) fail("RESTORE_OFFLINE_ORIGIN_REQUIRED");
      return { origin, snapshotSha256, databaseApproved: false };
    }
    const receipt = read(RESTORE_ACTIVATION_KIND, targetIdentity);
    const origin = backupOrigin(receipt.origin);
    const snapshotSha256 = receipt.snapshotSha256;
    if (!origin || receipt.version !== 1 || typeof snapshotSha256 !== "string" || !/^[a-f0-9]{64}$/.test(snapshotSha256)) {
      fail("RESTORE_ACTIVATION_NOT_PREPARED");
    }
    const state = inspect(db);
    if (!state.integrity || state.reconciliationRequired) fail("RESTORE_ACTIVATION_NOT_PREPARED");
    return { origin, snapshotSha256, databaseApproved: true };
  } catch (error) {
    if (error instanceof SyntaxError) throw Error("RESTORE_ACTIVATION_NOT_PREPARED", { cause: error });
    throw error;
  } finally {
    db.close();
  }
}

/** Compares the database against the source with explicit exclusions for local recovery records. */
function assertOfflineRestoreContents(
  db: DatabaseSync, sourcePath: string, targetIdentity: string, archiveOrigin?: BackupOrigin, stoppedOnlineSource = false,
) {
  db.prepare("ATTACH DATABASE ? AS restore_source").run(sourcePath);
  if (archiveOrigin) {
    const row = db.prepare(`SELECT CASE WHEN length(CAST(document_json AS BLOB))<=4096 THEN document_json END AS document
      FROM restore_source.entities WHERE kind=? AND id='active'`).get(DATABASE_ARCHIVE_KIND);
    let origin: BackupOrigin | undefined;
    try {
      if (typeof row?.document === "string") origin = readBackupOrigin(object(JSON.parse(row.document)));
    } catch { fail("RESTORE_ACTIVATION_ARCHIVE_MISMATCH"); }
    if (!isDeepStrictEqual(origin, archiveOrigin)) fail("RESTORE_ACTIVATION_ARCHIVE_MISMATCH");
  }
  const schema = "SELECT type,name,tbl_name,sql FROM";
  const mainSchema = `${schema} main.sqlite_schema`, sourceSchema = `${schema} restore_source.sqlite_schema`;
  const differs = (a: string, b: string, ...args: string[]) =>
    db.prepare(`SELECT 1 FROM (${a} EXCEPT ${b}) LIMIT 1`).get(...args);
  if (differs(mainSchema, sourceSchema) || differs(sourceSchema, mainSchema)) {
    fail("RESTORE_ACTIVATION_TARGET_CHANGED");
  }
  for (const { name } of db.prepare("SELECT name FROM main.sqlite_schema WHERE type='table'").all()) {
    if (typeof name !== "string" || !/^[a-z_][a-z0-9_]*$/.test(name)) fail("RESTORE_ACTIVATION_TARGET_CHANGED");
    // Stopping an idle native profile can add or refresh an empty shutdown
    // report. Keep every recorded receipt and all other rows in the comparison.
    const emptyShutdown = name === "entities" && stoppedOnlineSource ? ` AND NOT COALESCE((
      (kind='native-runtime-disconnect'
        AND json_type(document_json,'$.profileId')='text'
        AND json_type(document_json,'$.backendId')='text'
        AND json_type(document_json,'$.observedAt')='text'
        AND (SELECT COUNT(*) FROM json_each(document_json))=4
      OR kind='native-runtime-local-disconnect'
        AND json_extract(document_json,'$.version')=1
        AND json_extract(document_json,'$.id')=id
        AND json_type(document_json,'$.profileId')='text'
        AND json_type(document_json,'$.at')='text'
        AND (SELECT COUNT(*) FROM json_each(document_json))=5)
      AND json_type(document_json,'$.receipts')='array'
      AND json_array_length(document_json,'$.receipts')=0), 0)` : "";
    const select = (schema: string) => {
      if (name !== "entities" || !stoppedOnlineSource) return `SELECT * FROM ${schema}."${name}"`;
      // The stopped embedded Runner refreshes its presence at shutdown.
      // Compare identity, configuration and all other fields unchanged.
      const stoppedEmbeddedRunner = `kind='runner' AND json_extract(document_json,'$.id')=id
        AND json_extract(document_json,'$.state') IN ('ONLINE','DEGRADED','OFFLINE')
        AND EXISTS (SELECT 1 FROM restore_source.config_state c, json_each(c.document_json,'$.runners') r
          WHERE json_extract(r.value,'$.mode')='embedded' AND json_extract(r.value,'$.id')=e.id)
        AND EXISTS (SELECT 1 FROM restore_source.entities local WHERE local.kind='runner' AND local.id=e.id
          AND json_extract(local.document_json,'$.state')='OFFLINE')`;
      return `SELECT kind,id,
        CASE WHEN ${stoppedEmbeddedRunner} THEN json_remove(document_json,'$.state','$.lastSeenAt') ELSE document_json END,
        CASE WHEN ${stoppedEmbeddedRunner} THEN '' ELSE updated_at END FROM ${schema}.entities e`;
    };
    const main = select("main");
    const where = name === "entities" ? " WHERE NOT ((kind=? AND id='active') OR (kind=? AND id=?))" + emptyShutdown : "";
    const filter = where ? [RESTORE_BARRIER_KIND, RESTORE_ACTIVATION_KIND, targetIdentity] : [];
    const archiveFilter = name === "entities" && archiveOrigin ? [DATABASE_ARCHIVE_KIND] : [];
    const source = `${select("restore_source")}${archiveFilter.length ? " WHERE NOT (kind=? AND id='active')" : emptyShutdown ? " WHERE 1" : ""}${emptyShutdown}`;
    // Compare counts as well as the set of rows. All operational tables have
    // a unique row key, and the SQLite schema above is also part of the proof.
    if (differs(main + where, source, ...filter, ...archiveFilter) ||
        differs(source, main + where, ...archiveFilter, ...filter) ||
        db.prepare(`SELECT (SELECT COUNT(*) FROM (${main + where})) <> (SELECT COUNT(*) FROM (${source})) AS differs`)
          .get(...filter, ...archiveFilter)?.differs !== 0) fail("RESTORE_ACTIVATION_TARGET_CHANGED");
  }
}

export function verifyOfflineRestoreContents(
  path: string, sourcePath: string, targetIdentity: string, archiveOrigin?: BackupOrigin, options: { stoppedOnlineSource?: boolean } = {},
) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec("BEGIN");
    assertOfflineRestoreContents(db, sourcePath, targetIdentity, archiveOrigin, options.stoppedOnlineSource);
  } finally { db.close(); }
}

function githubRestoreDocument(raw: unknown): Record<string, unknown> {
  if (typeof raw !== "string" || raw.length > 1048576) return {};
  try { return object(JSON.parse(raw)); }
  catch (cause) { throw Error("RESTORE_GITHUB_IDENTITY_UNCONFIRMED", { cause }); }
}

function githubRestoreEntity(db: DatabaseSync, kind: string, id: string) {
  return githubRestoreDocument(db.prepare(`
    SELECT CASE WHEN length(CAST(document_json AS BLOB))<=1048576 THEN document_json END AS document
    FROM entities WHERE kind=? AND id=?
  `).get(kind, id)?.document);
}

export function readRestoreGitHubIdentity(path: string, runId: string) {
  return withPreparedRestore(path, (db, _schemaVersion, snapshotSha256) =>
    savedGitHubPush(db, snapshotSha256, runId).source);
}

function savedGitHubPush(db: DatabaseSync, snapshotSha256: string, runId: string) {
  const read = (kind: string) => githubRestoreEntity(db, kind, runId);
  const run = read("run"), result = read("run-result"), selection = read("run-delivery-selection");
  const push = object(result.push), target = selection.target;
  const generation = run.generation;
  if (run.id !== runId || typeof run.taskId !== "string" || typeof generation !== "number" ||
      !Number.isSafeInteger(generation) || generation < 1 ||
      result.version !== 1 || result.runId !== runId || result.taskId !== run.taskId ||
      result.generation !== generation || result.deliveryType !== "pull-request" ||
      (result.deliveryState !== "pushed" && result.deliveryState !== "complete") ||
      push.version !== 1 || push.runId !== runId || push.generation !== generation ||
      typeof push.pushedAt !== "string" || !Number.isFinite(Date.parse(push.pushedAt)) ||
      !isGitDeliveryTarget(target) || target.host !== "github.com" ||
      selection.version !== 1 || selection.repository !== target.repository ||
      typeof selection.scmConnectorId !== "string" || !selection.scmConnectorId ||
      !isDeepStrictEqual(push.target, target) ||
      typeof selection.baseBranch !== "string" || typeof push.branch !== "string" ||
      push.branch !== run.branch || push.branch !== result.branch ||
      typeof push.commit !== "string" ||
      (result.prUrl !== undefined && typeof result.prUrl !== "string") ||
      (result.deliveryState === "complete" && (typeof result.prUrl !== "string" || run.prUrl !== result.prUrl)) ||
      (run.prUrl !== undefined && run.prUrl !== result.prUrl)) {
    fail("RESTORE_GITHUB_IDENTITY_UNCONFIRMED");
  }
  const [owner, name] = target.repository.split("/") as [string, string];
  const source = {
    snapshotSha256, runId, generation,
    identity: {
      repository: { owner, name }, headBranch: push.branch, baseBranch: selection.baseBranch,
      expectedHeadCommit: push.commit, idempotencyKey: `delivery:${runId}:${generation}`,
      ...(typeof result.prUrl === "string" ? { expectedPullRequestUrl: result.prUrl } : {}),
    },
  };
  return { source, run, result, selection, push };
}

function qualifiedRestoreGitHubReceipt(
  pr: Record<string, unknown>, identity: ReturnType<typeof readRestoreGitHubIdentity>["identity"],
) {
  const { id, number, url, state, headCommit } = pr;
  const invalid = () => fail("RESTORE_GITHUB_RECEIPT_INVALID");
  if (typeof id !== "string" || !/^[1-9][0-9]{0,31}$/.test(id) ||
      typeof number !== "number" || !Number.isSafeInteger(number) || number < 1 ||
      typeof url !== "string" || url.length > 512 ||
      (state !== "OPEN" && state !== "CLOSED" && state !== "MERGED") ||
      headCommit !== identity.expectedHeadCommit) invalid();
  let parsed: URL;
  try { parsed = new URL(String(url)); } catch { return invalid(); }
  const { owner, name } = identity.repository;
  if (parsed.origin !== "https://github.com" || parsed.href !== url || parsed.search || parsed.hash ||
      parsed.username || parsed.password || parsed.pathname.toLowerCase() !== `/${owner}/${name}/pull/${number}`.toLowerCase() ||
      (identity.expectedPullRequestUrl !== undefined && identity.expectedPullRequestUrl !== url)) invalid();
  return { id: String(id), number: Number(number), url: String(url), state, headCommit: identity.expectedHeadCommit };
}

function githubReconciliation(db: DatabaseSync, snapshotSha256: string, runId: string) {
  const saved = savedGitHubPush(db, snapshotSha256, runId);
  const { run, result, selection, source, push } = saved;
  const { identity } = source;
  const receipt = githubRestoreEntity(db, GITHUB_RECONCILIATION_KIND, runId);
  if (Object.keys(receipt).length > 0) {
    const pullRequest = qualifiedRestoreGitHubReceipt(object(receipt.pullRequest), identity);
    const { intentId, intentBinding, observedAt } = receipt;
    const intent = typeof intentId === "string" && /^[a-f0-9]{64}$/.test(intentId)
      ? githubRestoreEntity(db, "scm-pr-intent", intentId) : {};
    if (receipt.version !== 1 || receipt.snapshotSha256 !== snapshotSha256 ||
        receipt.runId !== runId || receipt.generation !== source.generation ||
        typeof observedAt !== "string" || !Number.isFinite(Date.parse(observedAt)) ||
        new Date(observedAt).toISOString() !== observedAt ||
        typeof intentBinding !== "string" || !/^[a-f0-9]{64}$/.test(intentBinding) ||
        intent.version !== 1 || intent.state !== "COMPLETE" || intent.binding !== intentBinding ||
        intent.commit !== identity.expectedHeadCommit || !isDeepStrictEqual(intent.pullRequest, pullRequest)) {
      fail("RESTORE_GITHUB_RECEIPT_INVALID");
    }
    const evidence = db.prepare(`
      SELECT kind, external_id AS externalId, json_extract(document_json,'$.url') AS url,
        json_extract(document_json,'$.state') AS state,
        json_extract(document_json,'$.metadata.headCommit') AS headCommit
      FROM delivery_evidence
      WHERE run_id=? AND task_id=? AND connector_instance_id=?
        AND json_extract(document_json, '$.metadata.idempotencyKey')=?
        AND json_extract(document_json, '$.metadata.generation')=?
      ORDER BY kind LIMIT 4
    `).all(runId, String(run.taskId), String(selection.scmConnectorId), identity.idempotencyKey, source.generation);
    if (!isDeepStrictEqual(evidence.map(row => ({ ...row })), [
      { kind: "ci", externalId: identity.expectedHeadCommit, url: null, state: "PENDING", headCommit: null },
      { kind: "commit", externalId: identity.expectedHeadCommit, url: null, state: "READY", headCommit: null },
      { kind: "pull-request", externalId: pullRequest.id, url: pullRequest.url, headCommit: identity.expectedHeadCommit,
        state: pullRequest.state === "CLOSED" ? "FAILED" : pullRequest.state === "MERGED" ? "MERGED" : "READY" },
    ])) fail("RESTORE_GITHUB_RECEIPT_INVALID");
    return { existing: { version: 1 as const, snapshotSha256, runId, generation: source.generation,
      pullRequest, observedAt } };
  }
  const task = db.prepare("SELECT revision, document_json FROM canonical_tasks WHERE id=?").get(String(run.taskId));
  const taskState = githubRestoreDocument(task?.document_json);
  const contract = githubRestoreEntity(db, "run-contract", runId), delivery = object(contract.delivery);
  const verification = object(run.verification);
  if (run.state !== "DELIVERING" || result.deliveryState !== "pushed" ||
      typeof run.leaseId !== "string" || !run.leaseId ||
      taskState.id !== run.taskId || taskState.currentRunId !== runId || taskState.state !== "VERIFYING" ||
      verification.state !== "PASSED" || !isDeepStrictEqual(verification, result.verification) ||
      !Array.isArray(contract.verification) || !isDeepStrictEqual(contract.verification, verification.commands) ||
      contract.version !== 1 || typeof contract.goal !== "string" || !contract.goal ||
      delivery.type !== "pull-request" ||
      (delivery.scmConnectorId !== undefined && delivery.scmConnectorId !== selection.scmConnectorId) ||
      typeof delivery.repository !== "string" || delivery.repository.toLowerCase() !== selection.repository ||
      (delivery.baseBranch ?? "main") !== selection.baseBranch) {
    fail("RESTORE_GITHUB_RECONCILIATION_UNCONFIRMED");
  }
  const config = db.prepare(`
    SELECT revision, updated_at AS updatedAt,
      CASE WHEN length(CAST(document_json AS BLOB))<=1048576 THEN document_json END AS document
    FROM config_state WHERE singleton=1
  `).get();
  const { connectors } = githubRestoreDocument(config?.document);
  const matches = Array.isArray(connectors) ? connectors.map(object).filter(item => item.id === selection.scmConnectorId) : [];
  const connector = matches[0], apiBase = object(connector?.settings).apiBase;
  const reviewedAt = typeof selection.reviewedAt === "string" ? Date.parse(selection.reviewedAt) : NaN;
  if (typeof config?.updatedAt !== "string" || config.revision !== selection.configRevision ||
      typeof result.createdAt !== "string" ||
      !(Date.parse(config.updatedAt) <= reviewedAt && reviewedAt <= Date.parse(result.createdAt)) ||
      typeof selection.contextFingerprint !== "string" || !/^[a-f0-9]{64}$/.test(selection.contextFingerprint) ||
      matches.length !== 1 || connector?.definitionId !== "scm.github" || connector.kind !== "scm" ||
      connector.enabled !== true || (connector.settings !== undefined && connector.settings !== object(connector.settings)) ||
      (apiBase !== undefined && apiBase !== "https://api.github.com")) {
    fail("RESTORE_GITHUB_ENDPOINT_UNCONFIRMED");
  }
  if (db.prepare("SELECT 1 FROM delivery_evidence WHERE run_id=? LIMIT 1").get(runId)) {
    fail("RESTORE_GITHUB_EVIDENCE_EXISTS");
  }
  return { source: { ...source, taskId: String(run.taskId), leaseId: run.leaseId, title: contract.goal,
    connectorId: String(selection.scmConnectorId), taskRevision: task?.revision,
    configRevision: config.revision, contextFingerprint: selection.contextFingerprint, pushedAt: push.pushedAt } };
}

export function readRestoreGitHubReconciliation(path: string, runId: string) {
  return withPreparedRestore(path, (db, _schemaVersion, snapshotSha256) =>
    githubReconciliation(db, snapshotSha256, runId));
}
export function readRestoreLinearComment(path: string, outboxId: string) {
  return withPreparedRestore(path, (db, _schemaVersion, snapshotSha256) =>
    linearCommentIdentity(db, snapshotSha256, outboxId));
}

function linearCommentIdentity(db: DatabaseSync, snapshotSha256: string, outboxId: string) {
  const object = (value: unknown): Record<string, unknown> =>
    value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const parse = (raw: string, code: string): Record<string, unknown> => {
    try { return object(JSON.parse(raw)); }
    catch (error) { throw Error(code, { cause: error }); }
  };
  const row = db.prepare(`
    SELECT o.connector_instance_id AS connectorId, o.idempotency_key AS key, o.created_at AS createdAt,
      o.status, o.attempt,
      CASE WHEN length(CAST(o.payload_json AS BLOB))<=1048576 THEN o.payload_json END AS payload
    FROM outbox_events o JOIN connector_instances c ON c.id=o.connector_instance_id
    WHERE o.id=? AND o.event_type='task.comment' AND o.status IN ('PENDING','DEAD')
      AND c.definition_id='task.linear' AND c.kind='task'
  `).get(outboxId);
  if (!row || typeof row.connectorId !== "string" || typeof row.key !== "string" ||
      !row.key.endsWith(":" + row.connectorId) || typeof row.payload !== "string") {
    fail("RESTORE_LINEAR_IDENTITY_UNCONFIRMED");
  }
  const { operation, canonicalTaskId, canonicalRevision, externalId, body } =
    parse(row.payload, "RESTORE_LINEAR_IDENTITY_UNCONFIRMED");
  if (operation !== "comment" || typeof canonicalTaskId !== "string" || typeof externalId !== "string" ||
      typeof body !== "string" || typeof canonicalRevision !== "number" ||
      !Number.isSafeInteger(canonicalRevision) || canonicalRevision < 1 ||
      !db.prepare(`
        SELECT 1 FROM external_bindings b JOIN canonical_tasks t ON t.id=b.canonical_entity_id
        WHERE b.connector_instance_id=? AND b.entity_type='task' AND b.external_id=?
          AND b.canonical_entity_id=? AND t.revision>=?
      `).get(row.connectorId, externalId, canonicalTaskId, canonicalRevision)) {
    fail("RESTORE_LINEAR_IDENTITY_UNCONFIRMED");
  }
  const configRow = db.prepare(`
    SELECT updated_at AS updatedAt,
      CASE WHEN length(CAST(document_json AS BLOB))<=1048576 THEN document_json END AS document
    FROM config_state WHERE singleton=1
  `).get();
  const endpointError = "RESTORE_LINEAR_ENDPOINT_UNCONFIRMED";
  // Without a per-attempt endpoint receipt, a later config can describe a
  // different destination from the one that accepted the original request.
  if (typeof configRow?.document !== "string" || typeof configRow.updatedAt !== "string" ||
      typeof row.createdAt !== "string" || !(Date.parse(configRow.updatedAt) < Date.parse(row.createdAt))) {
    fail(endpointError);
  }
  const { connectors } = parse(configRow.document, endpointError);
  if (!Array.isArray(connectors)) fail(endpointError);
  const matches = connectors.map(object).filter(connector => connector.id === row.connectorId);
  const connector = matches[0];
  if (matches.length !== 1 || connector?.definitionId !== "task.linear" || connector.kind !== "task" ||
      (connector.settings !== undefined && connector.settings !== object(connector.settings))) {
    fail(endpointError);
  }
  const endpoint = object(connector.settings).endpoint;
  if (endpoint !== undefined && endpoint !== "https://api.linear.app/graphql") fail(endpointError);
  return {
    snapshotSha256, outboxId, connectorId: row.connectorId, canonicalTaskId, canonicalRevision,
    status: row.status, attempt: row.attempt,
    identity: { issueId: externalId, body, idempotencyKey: row.key },
  };
}

const RESTORED_LINEAR_RECEIPT_KIND = "restore-linear-comment-receipt";

export function readRestoreLinearReconciliation(path: string, outboxId: string) {
  return withPreparedRestore(path, (db, _schemaVersion, snapshotSha256) => {
    const receipt = db.prepare(`
      SELECT json_extract(e.document_json, '$.issueId') AS issueId,
        json_extract(e.document_json, '$.commentId') AS commentId,
        json_extract(e.document_json, '$.observedAt') AS observedAt,
        o.connector_instance_id AS connectorId
      FROM entities e JOIN outbox_events o ON o.id=e.id
      WHERE e.kind=? AND e.id=? AND o.status='DELIVERED' AND o.event_type='task.comment'
        AND json_extract(e.document_json, '$.version')=1
        AND json_extract(e.document_json, '$.snapshotSha256')=?
        AND json_extract(e.document_json, '$.connectorId')=o.connector_instance_id
    `).get(RESTORED_LINEAR_RECEIPT_KIND, outboxId, snapshotSha256);
    if (!receipt) return { source: linearCommentIdentity(db, snapshotSha256, outboxId) };
    const { issueId, commentId, observedAt, connectorId } = receipt;
    if (typeof issueId !== "string" || typeof commentId !== "string" ||
        typeof observedAt !== "string" || !Number.isFinite(Date.parse(observedAt)) ||
        typeof connectorId !== "string") fail("RESTORE_LINEAR_RECEIPT_INVALID");
    return { existing: { version: 1 as const, snapshotSha256, outboxId, connectorId, issueId, commentId, observedAt } };
  });
}

export function identifyRestoreReconciliationTarget(directory: string) {
  const path = join(directory, "dispatcher.sqlite");
  const root = lstatSync(directory, { bigint: true });
  const marker = lstatSync(path + ".restore-pending", { bigint: true, throwIfNoEntry: false });
  if (!root.isDirectory() || !marker?.isFile() || marker.nlink !== 1n || marker.size < 1n ||
      marker.size > 4096n || lstatSync(join(directory, DATABASE_ARCHIVE_MARKER), { throwIfNoEntry: false })) {
    throw Error("RESTORE_REVIEW_NOT_PREPARED: supply the prepared restore directory.");
  }
  const main = lstatSync(path, { bigint: true });
  const lock = lstatSync(join(directory, INSTANCE_LOCK_FILE), { bigint: true });
  for (const file of [main, lock, ...["-wal", "-shm", "-journal"].map(suffix =>
    lstatSync(path + suffix, { bigint: true, throwIfNoEntry: false }))]) {
    if (file && (!file.isFile() || file.nlink !== 1n)) fail("DATABASE_PATH_UNSAFE");
  }
  const identity = ({ dev, ino }: { dev: bigint; ino: bigint }) => ({ dev, ino });
  return {
    root: identity(root), main: identity(main), lock: identity(lock),
    marker: { ...identity(marker), size: marker.size, mtime: marker.mtimeNs, ctime: marker.ctimeNs },
  };
}

/** Writes a prepared copy while the caller holds its Controller instance lock. */
function writePreparedRestore<T>(
  directory: string, target: ReturnType<typeof identifyRestoreReconciliationTarget>,
  write: (db: DatabaseSync, snapshotSha256: string) => T,
): T {
  const assertTarget = () => {
    if (!isDeepStrictEqual(identifyRestoreReconciliationTarget(directory), target)) fail("RESTORE_REVIEW_SOURCE_CHANGED");
  };
  assertTarget();
  const path = join(directory, "dispatcher.sqlite");
  const db = new DatabaseSync(path);
  try {
    assertTarget();
    db.exec("PRAGMA synchronous=FULL; BEGIN IMMEDIATE");
    const { snapshotSha256 } = preparedRestoreProvenance(db);
    const writerProtocol = databaseWriterProtocol(db);
    db.function("dispatcher_writer_protocol", { deterministic: true }, () => writerProtocol);
    const result = write(db, snapshotSha256);
    assertTarget();
    db.exec("COMMIT");
    return result;
  } finally {
    db.close();
  }
}

function restoreSlackPost(db: DatabaseSync, snapshotSha256: string, postId: string) {
  const invalid = "RESTORE_SLACK_IDENTITY_UNCONFIRMED";
  if (!/^[a-f0-9]{64}$/.test(postId)) fail(invalid);
  const readObject = (value: unknown) => {
    if (typeof value !== "string") fail(invalid);
    try { return object(JSON.parse(value)); }
    catch (cause) { throw Error(invalid, { cause }); }
  };
  const readEntity = (kind: string, id: string) => db.prepare(`
    SELECT CASE WHEN length(CAST(document_json AS BLOB))<=1048576 THEN document_json END AS document
    FROM entities WHERE kind=? AND id=?
  `).get(kind, id);
  const post = readObject(readEntity("slack-post", postId)?.document);
  const { connectorId, attemptId, channel, threadId, routeHash, requestHash, state, messageId } = post;
  if (post.version !== 1 || post.id !== postId || typeof connectorId !== "string" || !connectorId ||
      typeof attemptId !== "string" || !/^[a-f0-9-]{36}$/.test(attemptId) ||
      typeof channel !== "string" || !/^[CGD][A-Z0-9]{1,63}$/.test(channel) ||
      (threadId !== undefined && (typeof threadId !== "string" || !/^[0-9]{1,20}\.[0-9]{1,12}$/.test(threadId))) ||
      typeof routeHash !== "string" || typeof requestHash !== "string" ||
      ![routeHash, requestHash].every(digest => /^[a-f0-9]{64}$/.test(digest)) ||
      !(state === "SENDING" || state === "SENT" && typeof messageId === "string" && /^[0-9]{1,20}\.[0-9]{1,12}$/.test(messageId))) fail(invalid);

  const config = readObject(db.prepare(`
    SELECT CASE WHEN length(CAST(document_json AS BLOB))<=1048576 THEN document_json END AS document
    FROM config_state WHERE singleton=1
  `).get()?.document);
  const matches = Array.isArray(config.connectors) ? config.connectors.map(object).filter(entry => entry.id === connectorId) : [];
  const connector = matches[0], settings = object(connector?.settings);
  const botTokenRef = connector?.credentialRef, signingSecretRef = settings.signingSecretRef;
  if (matches.length !== 1 || connector?.definitionId !== "messaging.slack" || connector.kind !== "messaging" ||
      connector.enabled !== true || typeof botTokenRef !== "string" || typeof signingSecretRef !== "string" ||
      (settings.apiBase !== undefined && settings.apiBase !== "https://slack.com/api")) fail("RESTORE_SLACK_ROUTE_UNCONFIRMED");

  const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
  const epochs = Object.fromEntries([botTokenRef, signingSecretRef].map(reference => {
    const key = sha256(JSON.stringify(reference)), row = readEntity("credential-context", key);
    const epoch = row ? readObject(row.document).epoch : undefined;
    if (row && typeof epoch !== "string") fail("RESTORE_SLACK_ROUTE_UNCONFIRMED");
    return [key, typeof epoch === "string" ? epoch : null];
  }));

  // A feedback notice owns exactly one post key. Inbox workflows can post
  // several replies, so a text receipt alone cannot settle an inbox record.
  db.function("restore_slack_post_id", { deterministic: true }, id => sha256("slack.chat.postMessage\n" + String(id)));
  const records = db.prepare(`
    SELECT id FROM entities WHERE kind='delivery-feedback' AND restore_slack_post_id(id)=? LIMIT 2
  `).all(postId);
  if (records.length > 1) fail(invalid);
  const feedbackId = records[0]?.id;
  const feedback = typeof feedbackId === "string" ? readObject(readEntity("delivery-feedback", feedbackId)?.document) : undefined;
  if (feedback && (feedback.id !== feedbackId || feedback.version !== 1 || typeof feedback.body !== "string")) fail(invalid);
  return { snapshotSha256, connectorId, attemptId, routeHash, botTokenRef, signingSecretRef, epochs, post,
    identity: { id: postId, channel, ...(threadId ? { threadId } : {}), requestHash },
    state, messageId: typeof messageId === "string" ? messageId : undefined, feedback };
}

export function readRestoreSlackPost(path: string, postId: string) {
  return withPreparedRestore(path, (db, _schemaVersion, snapshotSha256) => restoreSlackPost(db, snapshotSha256, postId));
}

export function recordRestoreSlackPost(
  directory: string, target: ReturnType<typeof identifyRestoreReconciliationTarget>,
  expected: ReturnType<typeof readRestoreSlackPost>, messageId: string, observedAt: string,
) {
  return writePreparedRestore(directory, target, (db, snapshotSha256) => {
    const actual = restoreSlackPost(db, snapshotSha256, expected.identity.id);
    if (actual.state !== "SENDING" || !isDeepStrictEqual(actual, expected)) fail("RESTORE_REVIEW_SOURCE_CHANGED");
    if (!/^[0-9]{1,20}\.[0-9]{1,12}$/.test(messageId)) fail("RESTORE_SLACK_IDENTITY_UNCONFIRMED");
    const { identity, connectorId, feedback } = actual;
    const update = db.prepare("UPDATE entities SET document_json=?, updated_at=? WHERE kind=? AND id=?");
    update.run(JSON.stringify({ ...actual.post, state: "SENT", messageId }), observedAt, "slack-post", identity.id);
    let settledFeedbackId: string | undefined;
    if (feedback && (feedback.status === "PENDING" || feedback.status === "NEEDS_REVIEW")) {
      const text = identity.threadId ? feedback.body : "*Delivery status*\n" + String(feedback.body);
      const body = { channel: identity.channel, text, ...(identity.threadId ? { thread_ts: identity.threadId } : {}) };
      if (createHash("sha256").update(JSON.stringify(body)).digest("hex") === identity.requestHash) {
        settledFeedbackId = String(feedback.id);
        const recovery = object(feedback.resourceRecovery);
        if (feedback.resourceRecovery !== undefined) {
          if (typeof recovery.recoveryId !== "string" || settledFeedbackId !== recovery.recoveryId + ":thread" ||
              !identity.threadId) fail("RESTORE_SLACK_FEEDBACK_UNCONFIRMED");
          const existing = db.prepare("SELECT document_json AS document FROM entities WHERE kind=? AND id=?")
            .get("resource-recovery-notification", recovery.recoveryId);
          if (existing) {
            const receipt = object(JSON.parse(String(existing.document)));
            if (receipt.idempotencyKey !== recovery.recoveryId || receipt.externalMessageId !== messageId ||
                receipt.threadId !== identity.threadId) fail("RESTORE_SLACK_FEEDBACK_UNCONFIRMED");
          } else {
            const receipt = { idempotencyKey: recovery.recoveryId, externalMessageId: messageId, threadId: identity.threadId, sentAt: observedAt };
            db.prepare("INSERT INTO entities(kind,id,document_json,updated_at) VALUES (?,?,?,?)")
              .run("resource-recovery-notification", recovery.recoveryId, JSON.stringify(receipt), observedAt);
          }
        }
        update.run(JSON.stringify({ ...feedback, status: "SENT" }), observedAt, "delivery-feedback", settledFeedbackId);
      }
    }
    return { snapshotSha256, postId: identity.id, connectorId, messageId, ...(settledFeedbackId ? { settledFeedbackId } : {}) };
  });
}

export function recordRestoreLinearComment(
  directory: string, target: ReturnType<typeof identifyRestoreReconciliationTarget>,
  expected: ReturnType<typeof readRestoreLinearComment>, commentId: string, observedAt: string,
) {
  return writePreparedRestore(directory, target, (db, snapshotSha256) => {
    const actual = linearCommentIdentity(db, snapshotSha256, expected.outboxId);
    if (!isDeepStrictEqual(actual, expected)) fail("RESTORE_REVIEW_SOURCE_CHANGED");
    const { outboxId, connectorId, identity: { issueId } } = actual;
    const receipt = { version: 1 as const, snapshotSha256, outboxId, connectorId, issueId, commentId, observedAt };
    db.prepare("INSERT INTO entities(kind,id,document_json,updated_at) VALUES (?,?,?,?)")
      .run(RESTORED_LINEAR_RECEIPT_KIND, outboxId, JSON.stringify(receipt), observedAt);
    db.prepare("UPDATE outbox_events SET status='DELIVERED', delivered_at=?, error=NULL WHERE id=?")
      .run(observedAt, outboxId);
    return receipt;
  });
}

/** The source's startup fence must already be durable. The target file marker remains in place. */
export function approveOfflineRestoreHandover(
  directory: string, target: ReturnType<typeof identifyRestoreReconciliationTarget>,
  targetIdentity: string, handover: ReturnType<typeof readOfflineRestoreHandover>, sourcePath: string, sourceArchive = false,
) {
  writePreparedRestore(directory, target, (db, snapshotSha256) => {
    const row = db.prepare(`SELECT CASE WHEN length(CAST(document_json AS BLOB))<=4096 THEN document_json END AS document
      FROM entities WHERE kind=? AND id='active'`).get(RESTORE_BARRIER_KIND);
    const origin = typeof row?.document === "string" ? readBackupOrigin(object(JSON.parse(row.document))) : undefined;
    if (!origin || snapshotSha256 !== handover.snapshotSha256 || !isDeepStrictEqual(origin, handover.origin)) {
      fail("RESTORE_REVIEW_SOURCE_CHANGED");
    }
    assertOfflineRestoreContents(db, sourcePath, targetIdentity, sourceArchive ? handover.origin : undefined);
    db.prepare("INSERT INTO entities(kind,id,document_json,updated_at) VALUES (?,?,?,?)")
      .run(RESTORE_ACTIVATION_KIND, targetIdentity, JSON.stringify({ version: 1, origin, snapshotSha256 }), new Date().toISOString());
    db.prepare("DELETE FROM entities WHERE kind=? AND id='active'").run(RESTORE_BARRIER_KIND);
  });
}

export function recordRestoreGitHubPullRequest(
  directory: string, target: ReturnType<typeof identifyRestoreReconciliationTarget>,
  expected: NonNullable<ReturnType<typeof readRestoreGitHubReconciliation>["source"]>,
  intent: { id: string; binding: string },
  pullRequest: { id: string; number?: number; url: string; headCommit?: string; state: "OPEN" | "CLOSED" | "MERGED" },
  evidence: DeliveryEvidence[], observedAt: string,
) {
  return writePreparedRestore(directory, target, (db, snapshotSha256) => {
    const { source } = githubReconciliation(db, snapshotSha256, expected.runId);
    if (!source || !isDeepStrictEqual(source, expected)) fail("RESTORE_REVIEW_SOURCE_CHANGED");
    const { runId, generation, identity } = source;
    const qualified = qualifiedRestoreGitHubReceipt(pullRequest, identity);
    const commit = identity.expectedHeadCommit;
    const prior = db.prepare(`
      SELECT CASE WHEN length(CAST(document_json AS BLOB))<=1048576 THEN document_json END AS document
      FROM entities WHERE kind='scm-pr-intent' AND id=?
    `).get(intent.id);
    if (prior) {
      const document = githubRestoreDocument(prior.document), pr = object(document.pullRequest);
      if (document.version !== 1 || document.binding !== intent.binding || document.commit !== commit ||
          (document.state !== "PENDING" && (document.state !== "COMPLETE" ||
            pr.id !== pullRequest.id || pr.url !== pullRequest.url || pr.headCommit !== commit))) {
        fail("RESTORE_GITHUB_INTENT_CONFLICT");
      }
    }
    const receipt = { version: 1 as const, snapshotSha256, runId, generation, pullRequest: qualified, observedAt };
    const durableIntent = { version: 1, binding: intent.binding, commit, state: "COMPLETE", pullRequest: qualified };
    db.prepare(`
      INSERT INTO entities(kind,id,document_json,updated_at) VALUES ('scm-pr-intent',?,?,?)
      ON CONFLICT(kind,id) DO UPDATE SET document_json=excluded.document_json, updated_at=excluded.updated_at
    `).run(intent.id, JSON.stringify(durableIntent), observedAt);
    const saveEvidence = db.prepare(`
      INSERT INTO delivery_evidence(id,task_id,run_id,connector_instance_id,kind,external_id,document_json,updated_at)
      VALUES (?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING
    `);
    for (const item of evidence) {
      const { changes } = saveEvidence.run(item.id, item.taskId, item.runId, item.connectorInstanceId,
        item.kind, item.externalId, JSON.stringify(item), item.updatedAt);
      if (changes !== 1) fail("RESTORE_GITHUB_EVIDENCE_EXISTS");
    }
    db.prepare("INSERT INTO entities(kind,id,document_json,updated_at) VALUES (?,?,?,?)")
      .run(GITHUB_RECONCILIATION_KIND, runId,
        JSON.stringify({ ...receipt, intentId: intent.id, intentBinding: intent.binding }), observedAt);
    return receipt;
  });
}
export interface RecoveryInventory {
 version:1;schemaVersion:number;reconciliationRequired:boolean;unresolvedWorkspaceReferences:number;runIds:string[];
 references:Array<{kind:"run"|"session"|"adapter-session";id:string;path:string}>;
 processes:Array<{kind:"native-runtime"|"runner-process";id:string;pid?:number;runId?:string;claimedOwnership?:"owned"|"external";ownership:"unverified";orphan:boolean}>;
}
export function readRecoveryInventory(path:string):RecoveryInventory {
 const fd=regular(path,MAX_DATABASE_BYTES);let db:DatabaseSync|undefined;
 try{
  db=new DatabaseSync(path,{readOnly:true,timeout:5000});const opened=fstatSync(fd),current=lstatSync(path);if(current.isSymbolicLink()||opened.dev!==current.dev||opened.ino!==current.ino)fail("BACKUP_FILE_CHANGED");
  db.exec("BEGIN");const state=inspect(db);if(!state.integrity)fail("BACKUP_INTEGRITY_FAILED");
  return collectRecoveryInventory(db,state);
 }finally{db?.close();closeSync(fd);}
}
export function readRecoveryInventoryFromDatabase(database:DispatcherDatabase):RecoveryInventory {
 return database.transaction(()=>{
  const db=database.handle;assertDatabaseSchema(db,migrations);
  const state={schemaVersion:Number(db.prepare("SELECT COALESCE(MAX(version),0) AS version FROM schema_migrations").get()?.version),reconciliationRequired:restoreReconciliationRequired(db)};
  return collectRecoveryInventory(db,state);
 });
}
function collectRecoveryInventory(db:DatabaseSync,state:Pick<DatabaseInspection,"schemaVersion"|"reconciliationRequired">):RecoveryInventory {
  const records:Array<{kind:string;id:string;value:Record<string,unknown>}>=[];let bytes=0;
  for(const row of db.prepare("SELECT kind,id,CASE WHEN length(CAST(document_json AS BLOB))<=65536 THEN document_json ELSE NULL END AS document_json FROM entities WHERE kind IN ('run','session','adapter-session','native-runtime','runner-process') ORDER BY kind,id LIMIT 1001").iterate()){
   if(records.length>=1000||typeof row.document_json!=="string"||(bytes+=Buffer.byteLength(row.document_json))>4*1024*1024)fail("RECOVERY_INVENTORY_LIMIT");const value:unknown=JSON.parse(row.document_json);if(!value||typeof value!=="object"||Array.isArray(value)||typeof row.id!=="string"||row.id.length>512)fail("RECOVERY_INVENTORY_INVALID");records.push({kind:String(row.kind),id:row.id,value:value as Record<string,unknown>});
  }
  const runIds=new Set(records.filter(row=>row.kind==="run").map(row=>row.id)),result:RecoveryInventory={version:1,schemaVersion:state.schemaVersion,reconciliationRequired:state.reconciliationRequired,unresolvedWorkspaceReferences:0,runIds:[...runIds],references:[],processes:[]},workspacePaths=new Map<string,string>(),runWorkspacePaths=new Map<string,string>();
  for(const row of records.filter(row=>row.kind==="run")){const p=row.value.worktree;if(typeof p==="string"&&isAbsolute(p)&&p.length<=4096&&!p.includes("\0")){runWorkspacePaths.set(row.id,p);workspacePaths.set(row.id,p);const ref=row.value.executionRef as {workspaceId?:unknown;id?:unknown}|undefined;if(ref&&typeof ref.workspaceId==="string")workspacePaths.set(ref.workspaceId,p);if(ref&&typeof ref.id==="string")workspacePaths.set(ref.id,p);}}
  for(const row of records){
   const text=(value:unknown,max=512)=>typeof value==="string"&&value.length>0&&value.length<=max&&!value.includes("\0")?value:undefined;
   if(row.kind==="native-runtime"||row.kind==="runner-process"){
    const runId=text(row.value.runId),pid=Number.isSafeInteger(row.value.pid)&&Number(row.value.pid)>0?Number(row.value.pid):undefined,claim=row.value.ownership;
    if(!runId||!runWorkspacePaths.has(runId))result.unresolvedWorkspaceReferences++;
    result.processes.push({kind:row.kind,id:row.id,...(pid!==undefined?{pid}:{}),...(runId?{runId}:{}),...(claim==="owned"||claim==="external"?{claimedOwnership:claim}:{}),ownership:"unverified",orphan:!runId||!runIds.has(runId)});continue;
   }
   const ref=row.value.executionRef as {workspaceId?:unknown}|undefined,p=text(row.value.worktree,4096)??text(row.value.workspacePath,4096)??workspacePaths.get(text(ref?.workspaceId)??text(row.value.runId)??"");
   if(p&&isAbsolute(p))result.references.push({kind:row.kind as "run"|"session"|"adapter-session",id:row.id,path:resolve(p)});
   else if(row.kind==="adapter-session"||row.value.nativeSessionId!==undefined||row.value.worktree!==undefined||row.value.workspacePath!==undefined||ref?.workspaceId!==undefined||row.value.runId!==undefined)result.unresolvedWorkspaceReferences++;
  }
  if(hasTable(db,"native_bindings")){
   const retention=db.prepare("SELECT session_id,execution_ref_id AS workspace_key FROM native_bindings UNION ALL SELECT session_id,active_run_id AS workspace_key FROM session_controls UNION ALL SELECT session_id,NULL AS workspace_key FROM interaction_commands WHERE state IN ('RESERVED','SENDING','UNKNOWN') OR json_extract(document_json,'$.nativeReceipt.state')='queued' LIMIT 1001").all();if(retention.length>1000)fail("RECOVERY_INVENTORY_LIMIT");
   for(const row of retention){const sessionId=String(row.session_id),p=workspacePaths.get(String(row.workspace_key))??result.references.find(ref=>ref.kind==="session"&&ref.id===sessionId)?.path;if(!p){result.unresolvedWorkspaceReferences++;continue;}if(!result.references.some(ref=>ref.kind==="session"&&ref.id===sessionId&&ref.path===resolve(p)))result.references.push({kind:"session",id:sessionId,path:resolve(p)});}
  }
  return result;
}

function newDirectory(path:string):string {
  const full=resolve(path),directory=join(realpathSync(dirname(full)),basename(full));mkdirSync(directory,{mode:0o700});return directory;
}
function syncFile(path:string):void {const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW);try{fsyncSync(fd);}finally{closeSync(fd);}}
function syncDirectory(path:string):void {const fd=openSync(path,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);try{fsyncSync(fd);}finally{closeSync(fd);}}
function onlineBackupSourceIdentity(source: string): Array<{ dev: bigint; ino: bigint }> {
  assertDatabaseLocationOperational(source);
  if (lstatSync(source + "-journal", { throwIfNoEntry: false })) fail("ONLINE_BACKUP_WAL_REQUIRED");
  return ["", "-wal", "-shm"].map(suffix => {
    const file = lstatSync(source + suffix, { bigint: true, throwIfNoEntry: false });
    if (!file) fail(suffix ? "ONLINE_BACKUP_WAL_REQUIRED" : "BACKUP_FILE_CHANGED");
    if (!file.isFile() || file.nlink !== 1n || file.size > BigInt(MAX_DATABASE_BYTES)) {
      fail(suffix ? "ONLINE_BACKUP_SIDECAR_UNSAFE" : "BACKUP_FILE_INVALID");
    }
    return { dev: file.dev, ino: file.ino };
  });
}

function captureOnlineOrigin(source: string): OnlineBackupOrigin | undefined {
  if (basename(source) !== "dispatcher.sqlite") return undefined;
  const directory = realpathSync(dirname(source));
  if (!lstatSync(join(directory, INSTANCE_LOCK_FILE), { throwIfNoEntry: false })) return undefined;
  try {
    return { mode: "online", identity: backupDirectoryIdentity(directory), directoryIdentity: backupDirectoryIdentity(directory, false) };
  } catch (error) {
    if (error instanceof Error && error.message === "RESTORE_ACTIVATION_DIRECTORY_UNSAFE") return undefined;
    throw error;
  }
}

export async function createDispatcherBackup(
  sourcePath: string,
  bundlePath: string,
  options: { online?: boolean; offlineOrigin?: OfflineBackupOrigin } = {},
): Promise<DispatcherBackupManifest> {
  const source = resolve(sourcePath);
  const onlineIdentity = options.online ? onlineBackupSourceIdentity(source) : undefined;
  const onlineOrigin = options.online ? captureOnlineOrigin(source) : undefined;
  // A raw close on a live inode can release SQLite locks held by this process.
  const fd = onlineIdentity ? undefined : regular(source, MAX_DATABASE_BYTES);
  const assertOnlineIdentity = () => {
    if (!isDeepStrictEqual(onlineBackupSourceIdentity(source), onlineIdentity) ||
        !isDeepStrictEqual(captureOnlineOrigin(source), onlineOrigin)) fail("BACKUP_FILE_CHANGED");
  };
  let db: DatabaseSync | undefined;
  try{
    db = new DatabaseSync(source, { readOnly: true, timeout: 5000 });
    if (fd === undefined) {
      // Pin committed pages so concurrent writers cannot keep restarting the backup.
      db.exec("BEGIN");
      assertDatabaseOperational(db);
      if (db.prepare("PRAGMA journal_mode").get()?.journal_mode !== "wal") fail("ONLINE_BACKUP_WAL_REQUIRED");
      assertDatabaseSchema(db, migrations);
      if (!hasTable(db, "schema_migrations")) fail("DATABASE_SCHEMA_UNSUPPORTED");
      const pageCount = Number(db.prepare("PRAGMA page_count").get()?.page_count);
      const pageSize = Number(db.prepare("PRAGMA page_size").get()?.page_size);
      if (pageCount * pageSize > MAX_DATABASE_BYTES) fail("BACKUP_FILE_INVALID");
      assertOnlineIdentity();
    } else {
      const original = fstatSync(fd);
      const current = lstatSync(source);
      if (current.isSymbolicLink() || current.dev !== original.dev || current.ino !== original.ino) {
        fail("BACKUP_FILE_CHANGED");
      }
      inspect(db);
    }
    const directory=newDirectory(bundlePath),target=join(directory,"dispatcher.sqlite");writeFileSync(join(directory,DATABASE_ARCHIVE_MARKER),'{"version":1}\n',{flag:"wx",mode:0o600});syncFile(join(directory,DATABASE_ARCHIVE_MARKER));syncDirectory(directory);const targetFd=openSync(target,"wx",0o600);closeSync(targetFd);
    await backup(db,target);
    if (fd === undefined) {
      assertOnlineIdentity();
      db.exec("ROLLBACK");
    }
    const snapshot=new DatabaseSync(target);try{const writerProtocol=databaseWriterProtocol(snapshot);snapshot.function("dispatcher_writer_protocol",{deterministic:true},()=>writerProtocol);
      const archiveRecord = { version: 1, ...(onlineOrigin ? { onlineOrigin } : {}),
        ...(!options.online && options.offlineOrigin ? { offlineOrigin: options.offlineOrigin } : {}) };
      snapshot.prepare("INSERT OR REPLACE INTO entities(kind,id,document_json,updated_at) VALUES (?,?,?,?)").run(DATABASE_ARCHIVE_KIND,"active",JSON.stringify(archiveRecord),new Date().toISOString());snapshot.exec("PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode=DELETE;");}finally{snapshot.close();}
    const state=inspectDispatcherDatabase(target);if(!state.integrity)fail("BACKUP_INTEGRITY_FAILED");const snapshotFd=regular(target,MAX_DATABASE_BYTES);let fingerprint:{sha256:string;bytes:number};try{fingerprint=digest(snapshotFd);}finally{closeSync(snapshotFd);}
    const manifest:DispatcherBackupManifest={version:1,databaseFile:"dispatcher.sqlite",capturedAt:new Date().toISOString(),schemaVersion:state.schemaVersion,...fingerprint,inventory:state.inventory};syncFile(target);writeFileSync(join(directory,"manifest.json"),JSON.stringify(manifest,null,2)+"\n",{flag:"wx",mode:0o600});syncFile(join(directory,"manifest.json"));syncDirectory(directory);syncDirectory(dirname(directory));return manifest;
  }finally{db?.close();if(fd!==undefined)closeSync(fd);}
}
function readManifest(path:string):DispatcherBackupManifest {
  const fd=regular(path,64*1024);let value:unknown;try{const size=fstatSync(fd).size,bytes=Buffer.alloc(size);let count=0;while(count<size){const read=readSync(fd,bytes,count,size-count,count);if(!read)fail("BACKUP_MANIFEST_INVALID");count+=read;}if(fstatSync(fd).size!==size)fail("BACKUP_MANIFEST_INVALID");value=JSON.parse(bytes.toString("utf8"));}finally{closeSync(fd);}
  if(!value||typeof value!=="object"||Array.isArray(value))fail("BACKUP_MANIFEST_INVALID");const m=value as DispatcherBackupManifest;
  if(Object.keys(m).sort().join(",")!==["version","databaseFile","capturedAt","schemaVersion","bytes","sha256","inventory"].sort().join(",")||m.version!==1||m.databaseFile!=="dispatcher.sqlite"||typeof m.capturedAt!=="string"||!Number.isFinite(Date.parse(m.capturedAt))||!Number.isSafeInteger(m.schemaVersion)||m.schemaVersion<1||m.schemaVersion>migrations.at(-1)!.version||!Number.isSafeInteger(m.bytes)||m.bytes<1||m.bytes>MAX_DATABASE_BYTES||typeof m.sha256!=="string"||!/^[a-f0-9]{64}$/.test(m.sha256)||!m.inventory||typeof m.inventory!=="object"||Array.isArray(m.inventory)||Object.keys(m.inventory).sort().join(",")!==["tasks","runs","sessions","evidence","pendingOutbox","unresolvedCommands"].sort().join(",")||Object.values(m.inventory).some(v=>!Number.isSafeInteger(v)||v<0))fail("BACKUP_MANIFEST_INVALID");return m;
}
export function restoreDispatcherBackup(bundlePath:string,targetDirectory:string,options:{execute?:boolean;confirmed?:boolean}={}):DispatcherRestorePlan {
  if(options.execute&&!options.confirmed)fail("RESTORE_CONFIRMATION_REQUIRED");
  const bundle=realpathSync(bundlePath),manifest=readManifest(join(bundle,"manifest.json")),source=join(bundle,manifest.databaseFile),fd=regular(source,MAX_DATABASE_BYTES);
  try{
    for(const suffix of ["-wal","-shm","-journal"]) {
      try{lstatSync(source+suffix);}catch(error){if((error as NodeJS.ErrnoException).code==="ENOENT")continue;throw error;}
      fail("BACKUP_SIDECAR_UNSUPPORTED");
    }
    if(!isDeepStrictEqual(digest(fd),{sha256:manifest.sha256,bytes:manifest.bytes}))fail("BACKUP_CHECKSUM_MISMATCH");const inspection=inspectDispatcherDatabase(source);if(!inspection.integrity||inspection.schemaVersion!==manifest.schemaVersion||!isDeepStrictEqual(inspection.inventory,manifest.inventory))fail("BACKUP_INTEGRITY_FAILED");
    // Inspection cannot authorize replay: effects may have happened after capture.
    const plan:DispatcherRestorePlan={version:1,applied:false,schemaVersion:manifest.schemaVersion,snapshotSha256:manifest.sha256,inventory:manifest.inventory,reconciliationRequired:true};if(!options.execute)return plan;
    const directory=newDirectory(targetDirectory),ownership=acquireInstanceLock(directory);
    try{
    const target=join(directory,".restore-incomplete.sqlite");writeFileSync(join(directory,"dispatcher.sqlite.restore-pending"),RESTORE_PREPARED_MARKER,{flag:"wx",mode:0o600});syncFile(join(directory,"dispatcher.sqlite.restore-pending"));syncDirectory(directory);syncDirectory(dirname(directory));const output=openSync(target,"wx",0o600);try{if(!isDeepStrictEqual(digest(fd,output),{sha256:manifest.sha256,bytes:manifest.bytes}))fail("BACKUP_CHECKSUM_MISMATCH");fsyncSync(output);}finally{closeSync(output);}
    // Only this private staging copy loses the archive marker. The final filename
    // remains blocked by the durable restore-pending file throughout preparation.
    let origin: BackupOrigin | undefined;
    const staging=new DatabaseSync(target);try{const writerProtocol=databaseWriterProtocol(staging);staging.function("dispatcher_writer_protocol",{deterministic:true},()=>writerProtocol);
      const archive=staging.prepare(`SELECT CASE WHEN length(CAST(document_json AS BLOB))<=4096 THEN document_json END AS document
        FROM entities WHERE kind=? AND id='active'`).get(DATABASE_ARCHIVE_KIND);
      if(typeof archive?.document==="string")origin=readBackupOrigin(object(JSON.parse(archive.document)));
      staging.prepare("DELETE FROM entities WHERE kind=?").run(DATABASE_ARCHIVE_KIND);}finally{staging.close();}
    const restored=new DispatcherDatabase(target);try{restored.saveEntity(RESTORE_BARRIER_KIND,"active",{version:1,state:"RECONCILIATION_REQUIRED",snapshotSha256:manifest.sha256,capturedAt:manifest.capturedAt,restoredAt:new Date().toISOString(),
      ...(origin ? "mode" in origin ? { onlineOrigin: { ...origin } } : { offlineOrigin: { ...origin } } : {})});restored.checkpoint();}finally{restored.close();}syncFile(target);linkSync(target,join(directory,"dispatcher.sqlite"));unlinkSync(target);syncDirectory(directory);syncDirectory(dirname(directory));return {...plan,applied:true};
    }finally{ownership.release();}
  }finally{closeSync(fd);}
}
