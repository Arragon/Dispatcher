import { randomUUID } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, fsyncSync, openSync, readFileSync,
  realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { acquireInstanceLock, approveOfflineRestoreHandover, DATABASE_ARCHIVE_MARKER,
  identifyRestoreReconciliationTarget, readOfflineRestoreHandover, RESTORE_PREPARED_MARKER,
  verifyOfflineRestoreContents, type OfflineBackupOrigin,
} from "@dispatcher/persistence";
import { backupDirectoryIdentity, copyStableDatabaseSnapshot, snapshotFileHash } from "./database-snapshot.js";
import { inspectUpgradeSnapshot } from "./service-upgrade.js";

function readMarker(path: string): string | undefined {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1 || info.size > 4096 || (info.mode & 0o022) !== 0 ||
        (process.getuid && info.uid !== process.getuid())) throw Error("RESTORE_ACTIVATION_MARKER_INVALID");
    return readFileSync(fd, "utf8");
  } finally { closeSync(fd); }
}

function sync(path: string, directory = false): void {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | (directory ? constants.O_DIRECTORY : 0));
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function writeSourceFence(directory: string, marker: string, contents: string, previous: string | undefined) {
  const staging = join(directory, `.restore-handover-${randomUUID()}.tmp`);
  writeFileSync(staging, contents, { flag: "wx", mode: 0o600 });
  let installed = false;
  try {
    sync(staging);
    if (readMarker(marker) !== previous) throw Error("RESTORE_SOURCE_ALREADY_FENCED");
    // The source instance lock covers both this replacement and CLI startup.
    renameSync(staging, marker);
    installed = true;
    sync(directory, true);
  } finally {
    if (!installed) unlinkSync(staging);
  }
}

function sealText(origin: OfflineBackupOrigin, snapshotSha256: string) {
  return JSON.stringify({ version: 1, kind: "offline-restore-seal", identity: origin.identity, snapshotSha256,
    ...(origin.directoryIdentity ? { directoryIdentity: origin.directoryIdentity } : {}),
  }) + "\n";
}

/** The caller owns the stopped source from snapshot capture through publication of this fence. */
export function sealLocalBackupSource(directory: string, origin: OfflineBackupOrigin, snapshotSha256: string) {
  const identity = backupDirectoryIdentity(directory), path = join(directory, "dispatcher.sqlite");
  const snapshot = copyStableDatabaseSnapshot(path, 2 * 1024 * 1024 * 1024);
  try {
    const directoryIdentity = backupDirectoryIdentity(directory, false);
    if (!isDeepStrictEqual(origin, readQuiescentRestoreSource(snapshot.path, identity, directoryIdentity)) ||
        identity !== backupDirectoryIdentity(directory)) throw Error("RESTORE_ACTIVATION_SOURCE_CHANGED");
    writeSourceFence(directory, path + ".restore-pending", sealText(origin, snapshotSha256), undefined);
  } finally { snapshot.close(); }
}

export function readQuiescentRestoreSource(path: string, identity: string, directoryIdentity?: string) {
  let state: ReturnType<typeof inspectUpgradeSnapshot>;
  try { state = inspectUpgradeSnapshot(path); }
  catch (error) {
    if (error instanceof Error && error.message === "SERVICE_UPGRADE_NOT_QUIESCENT") {
      throw Error("RESTORE_SOURCE_NOT_QUIESCENT", { cause: error });
    }
    throw error;
  }
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    if (db.prepare(`SELECT 1 FROM config_state c WHERE
      json_extract(c.document_json,'$.integrations.slack.enabled')=1 OR
      json_extract(c.document_json,'$.rhizaIngress.enabled')=1 OR
      EXISTS(SELECT 1 FROM json_each(c.document_json,'$.connectors')
        WHERE json_extract(value,'$.kind')='messaging' AND json_extract(value,'$.enabled')=1) OR
      EXISTS(SELECT 1 FROM json_each(c.document_json,'$.runners') WHERE json_extract(value,'$.mode')='remote')
      LIMIT 1`).get()) throw Error("RESTORE_EXTERNAL_ROUTING_REQUIRES_RECONCILIATION");
    if (db.prepare("SELECT 1 FROM inbox_events WHERE status<>'PROCESSED' LIMIT 1").get() ||
        db.prepare("SELECT 1 FROM interaction_commands WHERE json_extract(document_json,'$.nativeReceipt.state')='queued' LIMIT 1").get() ||
        db.prepare(`SELECT 1 FROM entities WHERE
          (kind IN ('scm-pr-intent','local-git-delivery','git-push-delivery','native-snapshot-commit','native-snapshot-push')
            AND COALESCE(json_extract(document_json,'$.state'),'UNKNOWN')<>'COMPLETE') OR
          (kind='slack-post' AND COALESCE(json_extract(document_json,'$.state'),'UNKNOWN')<>'SENT') OR
          (kind='messaging-inbox' AND COALESCE(json_extract(document_json,'$.status'),'UNKNOWN')
            NOT IN ('DONE','IGNORED','DEAD_LETTER')) OR
          (kind='task-publication' AND json_extract(document_json,'$.receipt.state')='TASK_CREATED'
            AND json_extract(document_json,'$.draft.startMode')='dispatch') OR
          (kind='delivery-feedback' AND COALESCE(json_extract(document_json,'$.status'),'UNKNOWN') NOT IN ('SENT','OBSOLETE','DECLINED'))
          LIMIT 1`).get()) throw Error("RESTORE_SOURCE_NOT_QUIESCENT");
    return { identity, mainSha256: state.mainSha256, walSha256: state.walSha256, ...(directoryIdentity ? { directoryIdentity } : {}) };
  } finally { db.close(); }
}

/** Transfers a stopped source to one verified copy of the captured data. */
export function activateOfflineRestore(input: {
  sourceDirectory: string; targetDirectory: string; confirmed: boolean; bundleDirectory?: string;
}) {
  const source = realpathSync(input.sourceDirectory), target = realpathSync(input.targetDirectory);
  if (source === target || source.startsWith(target + sep) || target.startsWith(source + sep)) {
    throw Error("RESTORE_ACTIVATION_DIRECTORIES_OVERLAP");
  }
  const sourceDirectoryIdentity = backupDirectoryIdentity(source, false), targetIdentity = backupDirectoryIdentity(target);
  let sourceIdentity: string | undefined;
  const sourceArchive = input.bundleDirectory !== undefined;
  const [first, second] = [source, target].sort() as [string, string];
  const firstLock = acquireInstanceLock(first);
  try {
    const secondLock = acquireInstanceLock(second);
    try {
      const assertDirectories = () => {
        if (sourceDirectoryIdentity !== backupDirectoryIdentity(source, false) ||
            (sourceIdentity !== undefined && sourceIdentity !== backupDirectoryIdentity(source)) ||
            targetIdentity !== backupDirectoryIdentity(target)) {
          throw Error("RESTORE_REVIEW_SOURCE_CHANGED");
        }
      };
      assertDirectories();
      if ([source, target].some(directory => readMarker(join(directory, DATABASE_ARCHIVE_MARKER)) !== undefined)) {
        throw Error("RESTORE_ACTIVATION_NOT_PREPARED");
      }
      const sourcePath = join(source, "dispatcher.sqlite"), targetPath = join(target, "dispatcher.sqlite");
      const sourceMarker = sourcePath + ".restore-pending", targetMarker = targetPath + ".restore-pending";
      const targetMarkerBefore = readMarker(targetMarker);
      if (targetMarkerBefore !== undefined && targetMarkerBefore !== RESTORE_PREPARED_MARKER) {
        throw Error("RESTORE_ACTIVATION_NOT_PREPARED");
      }
      const targetSnapshot = copyStableDatabaseSnapshot(targetPath, 2 * 1024 * 1024 * 1024);
      let sourceSnapshot: ReturnType<typeof copyStableDatabaseSnapshot> | undefined;
      try {
        const plan = readOfflineRestoreHandover(targetSnapshot.path, targetIdentity);
        const { origin, snapshotSha256 } = plan;
        const online = "mode" in origin;
        const seal = online ? undefined : sealText(origin, snapshotSha256);
        const fence = JSON.stringify({ version: 1, kind: online ? "online-backup-handover" : "offline-restore-handover", targetIdentity, snapshotSha256,
          ...(origin.directoryIdentity ? { directoryIdentity: origin.directoryIdentity } : {}),
        }) + "\n";
        const existingFence = readMarker(sourceMarker);
        if (online && !sourceArchive && !(plan.databaseApproved && targetMarkerBefore === undefined)) {
          throw Error("RESTORE_ACTIVATION_ONLINE_BUNDLE_REQUIRED");
        }
        const requireOriginalFile = online ? existingFence === undefined
          : !(sourceArchive && origin.directoryIdentity !== undefined);
        if (requireOriginalFile) {
          if (!existsSync(sourcePath)) throw Error("RESTORE_ACTIVATION_ORIGINAL_DATABASE_MISSING");
          sourceIdentity = backupDirectoryIdentity(source);
        }
        if ((!plan.databaseApproved && targetMarkerBefore === undefined) ||
            (requireOriginalFile && origin.identity !== sourceIdentity) ||
            (!requireOriginalFile && origin.directoryIdentity !== sourceDirectoryIdentity)) {
          throw Error("RESTORE_ACTIVATION_ORIGIN_MISMATCH");
        }
        if (!online && existingFence === undefined) throw Error("RESTORE_ACTIVATION_SOURCE_UNFENCED");
        if (existingFence !== undefined && existingFence !== seal && existingFence !== fence) throw Error("RESTORE_SOURCE_ALREADY_FENCED");
        if (plan.databaseApproved && existingFence !== fence) throw Error("RESTORE_ACTIVATION_SOURCE_UNFENCED");
        if (plan.databaseApproved && targetMarkerBefore === undefined) {
          return { version: 1 as const, state: "already-activated" as const, snapshotSha256 };
        }

        const archivePath = input.bundleDirectory === undefined ? undefined : join(realpathSync(input.bundleDirectory), "dispatcher.sqlite");
        sourceSnapshot = copyStableDatabaseSnapshot(archivePath ?? sourcePath, 2 * 1024 * 1024 * 1024);
        if (archivePath !== undefined) {
          if (existsSync(sourceSnapshot.path + "-wal") || snapshotFileHash(sourceSnapshot.path) !== snapshotSha256) {
            throw Error("RESTORE_ACTIVATION_ARCHIVE_MISMATCH");
          }
        } else if (online || sourceIdentity === undefined || !isDeepStrictEqual(origin, readQuiescentRestoreSource(
          sourceSnapshot.path, sourceIdentity, origin.directoryIdentity === undefined ? undefined : sourceDirectoryIdentity,
        ))) {
          throw Error("RESTORE_ACTIVATION_SOURCE_CHANGED");
        }
        const targetProof = identifyRestoreReconciliationTarget(target);
        assertDirectories();
        // A committed approval can be retried while the target is still
        // fenced. Verify its current contents, rather than an earlier copy.
        verifyOfflineRestoreContents(
          plan.databaseApproved ? targetPath : targetSnapshot.path, sourceSnapshot.path, targetIdentity,
          sourceArchive ? origin : undefined,
        );
        if (online && existingFence === undefined) {
          // No seal covered the period since capture. Require both source
          // quiescence and equality with the verified archive before fencing.
          const original = copyStableDatabaseSnapshot(sourcePath, 2 * 1024 * 1024 * 1024);
          try {
            readQuiescentRestoreSource(original.path, origin.identity, sourceDirectoryIdentity);
            verifyOfflineRestoreContents(targetSnapshot.path, original.path, targetIdentity, undefined, { stoppedOnlineSource: true });
          } catch (error) {
            if (error instanceof Error && error.message === "RESTORE_ACTIVATION_TARGET_CHANGED") {
              throw Error("RESTORE_ACTIVATION_SOURCE_CHANGED: the original database has changed since the online backup.", { cause: error });
            }
            throw error;
          } finally { original.close(); }
          if (origin.directoryIdentity !== sourceDirectoryIdentity) throw Error("RESTORE_ACTIVATION_ORIGIN_MISMATCH");
        }
        if (!input.confirmed) return { version: 1 as const, state: "ready" as const, snapshotSha256 };
        assertDirectories();
        if (existingFence === undefined || existingFence === seal) writeSourceFence(source, sourceMarker, fence, existingFence);
        else {
          sync(sourceMarker);
          sync(source, true);
        }
        assertDirectories();
        if (!plan.databaseApproved) {
          approveOfflineRestoreHandover(target, targetProof, targetIdentity, plan, sourceSnapshot.path, sourceArchive);
        }
        assertDirectories();
        if (!isDeepStrictEqual(identifyRestoreReconciliationTarget(target), targetProof) ||
            readMarker(sourceMarker) !== fence || readMarker(targetMarker) !== RESTORE_PREPARED_MARKER) {
          throw Error("RESTORE_REVIEW_SOURCE_CHANGED");
        }
        unlinkSync(targetMarker);
        sync(target, true);
        return { version: 1 as const, state: "activated" as const, snapshotSha256 };
      } finally {
        try { sourceSnapshot?.close(); } finally { targetSnapshot.close(); }
      }
    } finally { secondLock.release(); }
  } finally { firstLock.release(); }
}
