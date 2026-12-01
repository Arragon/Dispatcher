import {closeSync,constants,fstatSync,lstatSync,mkdtempSync,openSync,readSync,rmSync,writeSync} from "node:fs";
import {createHash} from "node:crypto";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {isDeepStrictEqual} from "node:util";
import {DatabaseCompatibilityError,INSTANCE_LOCK_FILE} from "@dispatcher/persistence";
function present(path:string):boolean {
  try{lstatSync(path);return true;}catch(error){if(error&&typeof error==="object"&&"code" in error&&error.code==="ENOENT")return false;throw error;}
}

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

export function snapshotFileHash(path:string):string {
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try{
    if(!fstatSync(fd).isFile())throw new DatabaseCompatibilityError("DIAGNOSTIC_SNAPSHOT_INVALID");
    const digest=createHash("sha256"),chunk=Buffer.alloc(64*1024);
    for(let bytes=readSync(fd,chunk,0,chunk.length,null);bytes;bytes=readSync(fd,chunk,0,chunk.length,null)){
      digest.update(chunk.subarray(0,bytes));
    }
    return digest.digest("hex");
  }finally{closeSync(fd);}
}
export function copyStableDatabaseSnapshot(path:string,maxFileBytes=256*1024*1024):{path:string;close():void}{
  const temporary=mkdtempSync(join(tmpdir(),"dispatcher-doctor-snapshot-")),descriptors:number[]=[],copies:Array<{source:string;fd:number;before:ReturnType<typeof signature>}>=[];
  function signature(fd:number){const value=fstatSync(fd,{bigint:true});return {dev:value.dev,ino:value.ino,size:value.size,mtime:value.mtimeNs,ctime:value.ctimeNs};}
  try{
    if(present(`${path}-journal`))throw new DatabaseCompatibilityError("DIAGNOSTIC_SOURCE_BUSY");
    const hadWal=present(`${path}-wal`);
    for(const source of [path,...(hadWal?[`${path}-wal`]:[])]){
      const fd=openSync(source,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);descriptors.push(fd);copies.push({source,fd,before:signature(fd)});
      const info=fstatSync(fd);if(!info.isFile()||info.nlink!==1||info.size>maxFileBytes)throw new DatabaseCompatibilityError("DIAGNOSTIC_SNAPSHOT_LIMIT");
    }
    const destination=join(temporary,"dispatcher.sqlite"),chunk=Buffer.alloc(64*1024);
    for(const copy of copies){
      const output=openSync(copy.source===path?destination:`${destination}-wal`,"wx",0o600);
      try{let position=0;while(position<Number(copy.before.size)){const count=readSync(copy.fd,chunk,0,Math.min(chunk.length,Number(copy.before.size)-position),position);if(count===0)throw new DatabaseCompatibilityError("DIAGNOSTIC_SOURCE_CHANGED");let written=0;while(written<count)written+=writeSync(output,chunk,written,count-written);position+=count;}}finally{closeSync(output);}
    }
    for(const copy of copies){const current=lstatSync(copy.source,{bigint:true});if(current.isSymbolicLink()||current.dev!==copy.before.dev||current.ino!==copy.before.ino||!isDeepStrictEqual(signature(copy.fd),copy.before))throw new DatabaseCompatibilityError("DIAGNOSTIC_SOURCE_CHANGED");}
    if(hadWal!==present(`${path}-wal`)||present(`${path}-journal`))throw new DatabaseCompatibilityError("DIAGNOSTIC_SOURCE_CHANGED");
    return {path:destination,close:()=>rmSync(temporary,{recursive:true,force:true})};
  }catch(error){rmSync(temporary,{recursive:true,force:true});throw error;}
  finally{for(const fd of descriptors)closeSync(fd);}
}
