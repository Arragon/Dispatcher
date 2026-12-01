import {spawnSync} from "node:child_process";
import {createHash} from "node:crypto";
import {existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {DatabaseSync} from "node:sqlite";
import {fileURLToPath} from "node:url";
import {afterEach,describe,expect,it} from "vitest";
import {DispatcherDatabase,migrations,inspectDispatcherDatabase,acquireInstanceLock} from "@dispatcher/persistence";
import {createLocalDatabaseBackup,restoreLocalDatabase} from "../src/local-backups.js";
import {observeRestoredGitHubPullRequest} from "../src/restore-github.js";

const roots:string[]=[];function root(){const value=mkdtempSync(join(tmpdir(),"dispatcher-local-backup-"));roots.push(value);return value;}
afterEach(()=>{for(const path of roots.splice(0))rmSync(path,{recursive:true,force:true});});
const hash=(path:string)=>createHash("sha256").update(readFileSync(path)).digest("hex");
function fixture(version=8){const directory=root(),path=join(directory,"dispatcher.sqlite"),db=new DispatcherDatabase(path,migrations.slice(0,version));db.saveEntity("fixture","retained",{value:"preserve source records"});db.close();return {directory,path};}
describe("offline database backup and restore preparation",()=>{
 it("creates a verified database-only archive without changing source bytes or legacy schema",async()=>{
  const f=fixture(5),before=hash(f.path),bundle=join(root(),"bundle"),result=await createLocalDatabaseBackup(f.directory,bundle);
  expect(result).toMatchObject({scope:"database-only",secretStoreIncluded:false,nativeStorageIncluded:false,manifest:{schemaVersion:5,inventory:{tasks:0}}});expect(hash(f.path)).toBe(before);expect(result.manifest.sha256).toBe(hash(join(bundle,"dispatcher.sqlite")));expect(()=>new DispatcherDatabase(join(bundle,"dispatcher.sqlite"))).toThrowError(expect.objectContaining({code:"DATABASE_ARCHIVE_READ_ONLY"}));
 });
 it("refuses backup while another Controller owns the data directory and never creates the archive",async()=>{
  const f=fixture(),lock=acquireInstanceLock(f.directory),bundle=join(root(),"bundle"),before=hash(f.path);
  try{await expect(createLocalDatabaseBackup(f.directory,bundle)).rejects.toThrow("DATA_DIRECTORY_IN_USE");expect(existsSync(bundle)).toBe(false);expect(hash(f.path)).toBe(before);}finally{lock.release();}
 });
 it("does not initialize a missing source directory",async()=>{
  const directory=join(root(),"missing");await expect(createLocalDatabaseBackup(directory,join(root(),"bundle"))).rejects.toThrow();expect(existsSync(directory)).toBe(false);
 });
 it("previews restoration without creating a target and requires explicit execution confirmation",async()=>{
  const f=fixture(),bundle=join(root(),"bundle"),target=join(root(),"restored");await createLocalDatabaseBackup(f.directory,bundle);
  expect(restoreLocalDatabase(bundle,target)).toMatchObject({applied:false,reconciliationRequired:true});expect(existsSync(target)).toBe(false);
  expect(()=>restoreLocalDatabase(bundle,target,{execute:true})).toThrowError(expect.objectContaining({code:"RESTORE_CONFIRMATION_REQUIRED"}));expect(existsSync(target)).toBe(false);
 });
 it("restores only a new copy behind both barriers and does not downgrade the source archive",async()=>{
  const f=fixture(5),bundle=join(root(),"bundle"),target=join(root(),"restored");await createLocalDatabaseBackup(f.directory,bundle);const before=hash(join(bundle,"dispatcher.sqlite")),sourceBefore=hash(f.path);
  expect(restoreLocalDatabase(bundle,target,{execute:true,confirmed:true})).toMatchObject({applied:true,reconciliationRequired:true});expect(inspectDispatcherDatabase(join(target,"dispatcher.sqlite"))).toMatchObject({schemaVersion:19,reconciliationRequired:true,integrity:true});expect(existsSync(join(target,"dispatcher.sqlite.restore-pending"))).toBe(true);expect(()=>new DispatcherDatabase(join(target,"dispatcher.sqlite"))).toThrowError(expect.objectContaining({code:"RESTORE_RECONCILIATION_REQUIRED"}));expect(hash(join(bundle,"dispatcher.sqlite"))).toBe(before);
  expect(()=>restoreLocalDatabase(bundle,f.directory,{execute:true,confirmed:true})).toThrow();expect(hash(f.path)).toBe(sourceBefore);
 });
 it("rejects archive tampering before creating target data",async()=>{
  const f=fixture(),bundle=join(root(),"bundle"),target=join(root(),"restored");await createLocalDatabaseBackup(f.directory,bundle);writeFileSync(join(bundle,"dispatcher.sqlite"),"tampered bytes");expect(()=>restoreLocalDatabase(bundle,target,{execute:true,confirmed:true})).toThrowError(expect.objectContaining({code:"BACKUP_CHECKSUM_MISMATCH"}));expect(existsSync(target)).toBe(false);
 });
 it("exposes the same preview/prepare workflow through the actual CLI without starting Controller",()=>{
  const f=fixture(),bundle=join(root(),"bundle"),target=join(root(),"restored"),cli=fileURLToPath(new URL("../src/cli.ts",import.meta.url));
  const run=(args:string[])=>spawnSync(process.execPath,["--import","tsx",cli,...args],{timeout:5000});const backup=run(["backup","--data-dir",f.directory,"--out",bundle]);expect(backup.status,backup.stderr.toString()).toBe(0);expect(JSON.parse(backup.stdout.toString())).toMatchObject({scope:"database-only"});
  const preview=run(["restore","--bundle",bundle,"--target-data-dir",target]);expect(preview.status,preview.stderr.toString()).toBe(0);expect(JSON.parse(preview.stdout.toString())).toMatchObject({applied:false,reconciliationRequired:true});expect(existsSync(target)).toBe(false);
  const execute=run(["restore","--bundle",bundle,"--target-data-dir",target,"--execute","--confirm"]);expect(execute.status,execute.stderr.toString()).toBe(0);expect(JSON.parse(execute.stdout.toString())).toMatchObject({applied:true,reconciliationRequired:true});
 });
});

describe("restore review", () => {
  it("checks the frozen pushed identity on GitHub without starting a restored Controller", async () => {
    const directory = root(), bundle = join(root(), "bundle"), restored = join(root(), "restored");
    const db = new DispatcherDatabase(join(directory, "dispatcher.sqlite"));
    const target = { version: 1, host: "github.com", repository: "acme/repo", remoteFingerprint: "f".repeat(64) };
    const commit = "a".repeat(40);
    try {
      for (const runId of ["run-1", "foreign-branch"]) {
        const branch = "dispatch/run1";
        db.saveEntity("run", runId, { id: runId, taskId: "task-1", generation: 2, branch });
        db.saveEntity("run-delivery-selection", runId, {
          version: 1, scmConnectorId: "github", repository: target.repository, baseBranch: "main", target,
        });
        db.saveEntity("run-result", runId, {
          version: 1, runId, taskId: "task-1", generation: 2, deliveryType: "pull-request",
          deliveryState: "pushed", branch,
          push: { version: 1, runId, generation: 2, commit, target,
            branch: runId === "run-1" ? branch : "dispatch/foreign", pushedAt: new Date(0).toISOString() },
        });
      }
    } finally {
      db.close();
    }
    const archive = await createLocalDatabaseBackup(directory, bundle);
    restoreLocalDatabase(bundle, restored, { execute: true, confirmed: true });
    const database = join(restored, "dispatcher.sqlite"), before = hash(database);
    const calls: string[] = [];
    const observation = await observeRestoredGitHubPullRequest({
      targetDirectory: restored, runId: "run-1", credentialRef: "secret://github/recovery",
      resolveSecret: async () => "fixture-token",
      fetch: async (input, init) => {
        calls.push(init?.method ?? "GET");
        const url = new URL(String(input));
        expect(url.origin + url.pathname).toBe("https://api.github.com/repos/acme/repo/pulls");
        expect(url.searchParams.get("head")).toBe("acme:dispatch/run1");
        return new Response(JSON.stringify([{
          id: 401, number: 17, state: "open", html_url: "https://github.com/acme/repo/pull/17",
          body: "<!-- dispatcher:delivery:run-1:2 -->",
          head: { sha: commit, ref: "dispatch/run1", repo: { full_name: "acme/repo" } },
          base: { ref: "main", repo: { full_name: "acme/repo" } },
        }]));
      },
    });
    expect(observation).toMatchObject({
      snapshotSha256: archive.manifest.sha256, runId: "run-1", generation: 2, activation: "blocked",
      observation: { state: "matched", pullRequest: { number: 17, headCommit: commit } },
    });
    expect(JSON.stringify(observation)).not.toContain("fixture-token");
    await expect(observeRestoredGitHubPullRequest({
      targetDirectory: restored, runId: "foreign-branch", credentialRef: "secret://github/recovery",
      resolveSecret: async () => { throw Error("No credential access for an unbound run"); },
    })).rejects.toThrow("RESTORE_GITHUB_IDENTITY_UNCONFIRMED");
    expect(calls).toEqual(["GET"]);
    expect(hash(database)).toBe(before);
    expect(existsSync(database + ".restore-pending")).toBe(true);
  });

  it("lists records to reconcile from the prepared copy without exposing notification text", async () => {
    const directory = root();
    const db = new DispatcherDatabase(join(directory, "dispatcher.sqlite"));
    const now = new Date().toISOString();
    try {
      db.saveEntity("run", "run-1", { taskId: "task-1", generation: 2, state: "ACTIVE" });
      db.saveEntity("scm-pr-intent", "pr-intent-1", { state: "PENDING" });
      db.enqueueOutboxEvent({
        id: "notice-1", connectorInstanceId: "slack-local", idempotencyKey: "notice-key",
        eventType: "notice", payload: { text: "private-notification-text" },
        status: "PENDING", attempt: 1, availableAt: now, createdAt: now,
      });
    } finally {
      db.close();
    }
    const bundle = join(root(), "bundle"), target = join(root(), "restored");
    const archive = await createLocalDatabaseBackup(directory, bundle);
    restoreLocalDatabase(bundle, target, { execute: true, confirmed: true });
    const source = join(target, "dispatcher.sqlite"), before = hash(source);
    const marker = source + ".restore-pending", beforeMarker = hash(marker);
    const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
    const inspect = () => spawnSync(
      process.execPath, ["--import", "tsx", cli, "restore", "--review", "--target-data-dir", target],
      { encoding: "utf8", timeout: 5000 },
    );
    const result = inspect();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).not.toContain("private-notification-text");
    expect(JSON.parse(result.stdout)).toMatchObject({
      snapshotSha256: archive.manifest.sha256, activation: "blocked", effectsAfterBackup: "unverified",
      runs: [{ id: "run-1", taskId: "task-1", generation: 2, state: "ACTIVE" }],
      outbox: [{ id: "notice-1", connectorInstanceId: "slack-local", status: "PENDING" }],
      delivery: [{ kind: "scm-pr-intent", id: "pr-intent-1", state: "PENDING" }],
    });
    expect(hash(source)).toBe(before);
    expect(hash(marker)).toBe(beforeMarker);
    expect(existsSync(source + "-shm")).toBe(false);
    expect(() => new DispatcherDatabase(source))
      .toThrowError(expect.objectContaining({ code: "RESTORE_RECONCILIATION_REQUIRED" }));
    const ordinary = spawnSync(
      process.execPath, ["--import", "tsx", cli, "restore", "--review", "--target-data-dir", directory],
      { encoding: "utf8", timeout: 5000 },
    );
    expect(ordinary.status).toBe(1);
    expect(ordinary.stderr).toContain("RESTORE_REVIEW_NOT_PREPARED");
  });
});

describe("online database backup", () => {
  it("backs up committed WAL records through the CLI while a local writer owns the database", () => {
    const directory = root();
    const source = join(directory, "dispatcher.sqlite");
    const bundle = join(root(), "bundle");
    const restored = join(root(), "restored");
    const lock = acquireInstanceLock(directory);
    const writer = new DispatcherDatabase(source);
    try {
      writer.checkpoint();
      writer.saveEntity("fixture", "committed", { value: "committed in WAL" });
      writer.handle.exec("BEGIN IMMEDIATE");
      writer.saveEntity("fixture", "uncommitted", { value: "do not include" });

      const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
      const result = spawnSync(
        process.execPath,
        ["--import", "tsx", cli, "backup", "--online", "--data-dir", directory, "--out", bundle],
        { encoding: "utf8", timeout: 5000 },
      );
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({
        scope: "database-only",
        manifest: { sha256: hash(join(bundle, "dispatcher.sqlite")) },
      });

      writer.handle.exec("ROLLBACK");
      writer.saveEntity("fixture", "later", { value: "written after backup" });
      expect(restoreLocalDatabase(bundle, restored, { execute: true, confirmed: true }))
        .toMatchObject({ applied: true, reconciliationRequired: true });
      const restoredPath = join(restored, "dispatcher.sqlite");
      const copy = new DatabaseSync(restoredPath, { readOnly: true });
      try {
        const rows = copy.prepare("SELECT id, document_json FROM entities WHERE kind='fixture'").all();
        expect(rows).toEqual([{ id: "committed", document_json: '{"value":"committed in WAL"}' }]);
      } finally {
        copy.close();
      }
      expect(() => new DispatcherDatabase(restoredPath))
        .toThrowError(expect.objectContaining({ code: "RESTORE_RECONCILIATION_REQUIRED" }));
    } finally {
      writer.close();
      lock.release();
    }
  });

  it("rejects a restore-pending source before creating an online archive", async () => {
    const f = fixture();
    const bundle = join(root(), "bundle");
    writeFileSync(f.path + ".restore-pending", '{"version":1}');
    await expect(createLocalDatabaseBackup(f.directory, bundle, { online: true }))
      .rejects.toMatchObject({ code: "RESTORE_RECONCILIATION_REQUIRED" });
    expect(existsSync(bundle)).toBe(false);
  });

  it("preserves the caller's SQLite write lock when backing up in the same process", async () => {
    const directory = root();
    const source = join(directory, "dispatcher.sqlite");
    const writer = new DispatcherDatabase(source);
    try {
      writer.handle.exec("BEGIN IMMEDIATE");
      await createLocalDatabaseBackup(directory, join(root(), "bundle"), { online: true });
      const competitor = spawnSync(process.execPath, ["-e", `
        const {DatabaseSync} = require("node:sqlite");
        const db = new DatabaseSync(process.argv[1], {timeout: 0});
        try { db.exec("BEGIN IMMEDIATE"); }
        catch (error) { if (error.errcode !== 5) throw error; console.log("SQLITE_BUSY"); }
        finally { db.close(); }
      `, source], { encoding: "utf8", timeout: 5000 });
      expect(competitor.status, competitor.stderr).toBe(0);
      expect(competitor.stdout.trim()).toBe("SQLITE_BUSY");
      writer.handle.exec("ROLLBACK");
    } finally {
      writer.close();
    }
  });

  it("rejects an online switch in place of the required destination", () => {
    const directory = root(), workingDirectory = root();
    const writer = new DispatcherDatabase(join(directory, "dispatcher.sqlite"));
    try {
      const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
      const result = spawnSync(
        process.execPath,
        ["--import", import.meta.resolve("tsx"), cli, "backup", "--data-dir", directory, "--out", "--online"],
        { cwd: workingDirectory, encoding: "utf8", timeout: 5000 },
      );
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("Use backup --data-dir");
      expect(existsSync(join(workingDirectory, "--online"))).toBe(false);
    } finally {
      writer.close();
    }
  });
});
