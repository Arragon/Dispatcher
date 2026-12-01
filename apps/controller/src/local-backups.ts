import {lstatSync} from "node:fs";
import {join,resolve} from "node:path";
import {acquireInstanceLock,assertDatabaseLocationOperational,createDispatcherBackup,restoreDispatcherBackup,readRestoreReview,DATABASE_ARCHIVE_MARKER,type OfflineBackupOrigin} from "@dispatcher/persistence";
import {isDeepStrictEqual} from "node:util";
import {backupDirectoryIdentity,copyStableDatabaseSnapshot} from "./database-snapshot.js";
import {readQuiescentRestoreSource,sealLocalBackupSource} from "./restore-activation.js";

export async function createLocalDatabaseBackup(
  dataDirectory: string,
  bundleDirectory: string,
  options: { online?: boolean; sealForRestore?: boolean; confirmed?: boolean } = {},
) {
  if (options.sealForRestore && (!options.confirmed || options.online)) throw Error("RESTORE_SEAL_OFFLINE_CONFIRMATION_REQUIRED");
  const root=resolve(dataDirectory),source=join(root,"dispatcher.sqlite"),file=lstatSync(source);
  if(!file.isFile()||file.isSymbolicLink()||file.nlink!==1)throw Error("DATABASE_PATH_UNSAFE");
  if (options.sealForRestore) assertDatabaseLocationOperational(source);
  const archive = async (path: string, offlineOrigin?: OfflineBackupOrigin) => ({
    scope: "database-only" as const,
    secretStoreIncluded: false,
    nativeStorageIncluded: false,
    manifest: await createDispatcherBackup(path, resolve(bundleDirectory), { ...options, ...(offlineOrigin ? { offlineOrigin } : {}) }),
  });
  if (options.online) return archive(source);
  const ownership=acquireInstanceLock(root);
  try{
    const ownedSource = join(ownership.dataDirectory, "dispatcher.sqlite");
    if (options.sealForRestore) assertDatabaseLocationOperational(ownedSource);
    const identity = options.sealForRestore ? backupDirectoryIdentity(ownership.dataDirectory) : undefined;
    const snapshot=copyStableDatabaseSnapshot(ownedSource,2*1024*1024*1024);
    try{
      if (!identity) return await archive(snapshot.path);
      const origin = readQuiescentRestoreSource(snapshot.path, identity, backupDirectoryIdentity(ownership.dataDirectory, false));
      const result = await archive(snapshot.path, origin);
      sealLocalBackupSource(ownership.dataDirectory, origin, result.manifest.sha256);
      return { ...result, sourceSealed: true as const };
    }finally{snapshot.close();}
  }finally{ownership.release();}
}
export function restoreLocalDatabase(bundleDirectory:string,targetDirectory:string,options:{execute?:boolean;confirmed?:boolean}={}){
  return restoreDispatcherBackup(resolve(bundleDirectory),resolve(targetDirectory),options);
}

export function reviewLocalRestore(targetDirectory: string) {
  return readLocalRestoreSnapshot(targetDirectory, readRestoreReview);
}

export function readLocalRestoreSnapshot<T>(targetDirectory: string, read: (path: string) => T): T {
  const root = resolve(targetDirectory), source = join(root, "dispatcher.sqlite");
  const markerIdentity = () => {
    const stat = lstatSync(source + ".restore-pending", { bigint: true, throwIfNoEntry: false });
    if (!stat?.isFile() || stat.nlink !== 1n || stat.size < 1n || stat.size > 4096n ||
        lstatSync(join(root, DATABASE_ARCHIVE_MARKER), { throwIfNoEntry: false })) {
      throw Error("RESTORE_REVIEW_NOT_PREPARED: supply the prepared restore directory.");
    }
    return { dev: stat.dev, ino: stat.ino, size: stat.size, mtime: stat.mtimeNs, ctime: stat.ctimeNs };
  };
  const before = markerIdentity();
  const snapshot = copyStableDatabaseSnapshot(source, 2 * 1024 * 1024 * 1024);
  try {
    const review = read(snapshot.path);
    if (!isDeepStrictEqual(before, markerIdentity())) throw Error("RESTORE_REVIEW_SOURCE_CHANGED");
    return review;
  } finally {
    snapshot.close();
  }
}
