import {lstatSync} from "node:fs";
import {join,resolve} from "node:path";
import {acquireInstanceLock,createDispatcherBackup,restoreDispatcherBackup} from "@dispatcher/persistence";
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
