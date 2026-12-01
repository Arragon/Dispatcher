import {lstatSync} from "node:fs";
import {join,resolve} from "node:path";
import {acquireInstanceLock,createDispatcherBackup,restoreDispatcherBackup,readRestoreReview,DATABASE_ARCHIVE_MARKER} from "@dispatcher/persistence";
import {isDeepStrictEqual} from "node:util";
import {copyStableDatabaseSnapshot} from "./database-snapshot.js";

export async function createLocalDatabaseBackup(
  dataDirectory: string,
  bundleDirectory: string,
  options: { online?: boolean } = {},
) {
  const root=resolve(dataDirectory),source=join(root,"dispatcher.sqlite"),file=lstatSync(source);
  if(!file.isFile()||file.isSymbolicLink()||file.nlink!==1)throw Error("DATABASE_PATH_UNSAFE");
  const archive = async (path: string) => ({
    scope: "database-only" as const,
    secretStoreIncluded: false,
    nativeStorageIncluded: false,
    manifest: await createDispatcherBackup(path, resolve(bundleDirectory), options),
  });
  if (options.online) return archive(source);
  const ownership=acquireInstanceLock(root);
  try{
    const snapshot=copyStableDatabaseSnapshot(source,2*1024*1024*1024);
    try{return await archive(snapshot.path);}finally{snapshot.close();}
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
