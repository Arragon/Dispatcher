import {spawnSync} from "node:child_process";
import {createHash} from "node:crypto";
import {existsSync,mkdtempSync,readFileSync,realpathSync,renameSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {DatabaseSync} from "node:sqlite";
import {fileURLToPath} from "node:url";
import {afterEach,describe,expect,it} from "vitest";
import {DeliveryService,FakeScmConnector,ConnectorError,pullRequestIntent,SlackMessagingConnector,SlackPostJournal} from "@dispatcher/integrations";
import type {Run,VerificationEvidence} from "@dispatcher/domain";
import {DispatcherDatabase,ModelInvocationStore,migrations,inspectDispatcherDatabase,acquireInstanceLock,databaseWriterProtocol,
  approveOfflineRestoreHandover,identifyRestoreReconciliationTarget,readOfflineRestoreHandover} from "@dispatcher/persistence";
import {backupDirectoryIdentity,copyStableDatabaseSnapshot} from "../src/database-snapshot.js";
import {createLocalDatabaseBackup,restoreLocalDatabase,reviewLocalRestore} from "../src/local-backups.js";
import {activateOfflineRestore} from "../src/restore-activation.js";
import {observeRestoredGitHubPullRequest,reconcileRestoredGitHubPullRequest} from "../src/restore-github.js";
import {observeRestoredLinearComment,reconcileRestoredLinearComment} from "../src/restore-linear.js";
import {observeRestoredSlackPost,reconcileRestoredSlackPost} from "../src/restore-slack.js";
import {CredentialContext} from "../src/credential-context.js";
import {contentHash} from "../src/task-publications.js";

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
 it("hands a stopped, unchanged installation to one prepared restore through the CLI",async()=>{
  const directory=root(), source=join(directory,"dispatcher.sqlite"), now=new Date().toISOString();
  const database=new DispatcherDatabase(source);
  database.writeCanonicalTask("retained-task",0,{id:"retained-task",revision:1,state:"BACKLOG"},now);
  database.close();
  const bundle=join(root(),"bundle"), target=join(root(),"target"), other=join(root(),"other");
  const ordinary=join(root(),"ordinary"), unsealed=join(root(),"unsealed");
  await createLocalDatabaseBackup(directory,ordinary);
  restoreLocalDatabase(ordinary,unsealed,{execute:true,confirmed:true});
  const originalHash=hash(source), marker=source+".restore-pending";
  const cli=fileURLToPath(new URL("../src/cli.ts",import.meta.url));
  const activate=(copy:string,confirmed=true)=>spawnSync(process.execPath,["--import","tsx",cli,"restore","--activate",
   "--source-data-dir",directory,"--target-data-dir",copy,...(confirmed?["--confirm"]:[])],{timeout:5000});
  const unqualified=activate(unsealed);
  expect(unqualified.status).toBe(1);expect(unqualified.stderr.toString()).toContain("RESTORE_OFFLINE_ORIGIN_REQUIRED");
  expect(existsSync(marker)).toBe(false);
  const seal=spawnSync(process.execPath,["--import","tsx",cli,"backup","--data-dir",directory,
    "--out",bundle,"--seal-for-restore","--confirm"],{timeout:5000});
  expect(seal.status,seal.stderr.toString()).toBe(0);
  expect(JSON.parse(seal.stdout.toString())).toMatchObject({sourceSealed:true});
  expect(()=>new DispatcherDatabase(source)).toThrow("RESTORE_RECONCILIATION_REQUIRED");
  const sealed=readFileSync(marker,"utf8");
  for(const copy of [target,other])restoreLocalDatabase(bundle,copy,{execute:true,confirmed:true});
  const preview=activate(target,false);
  expect(preview.status,preview.stderr.toString()).toBe(0);
  expect(JSON.parse(preview.stdout.toString())).toMatchObject({state:"ready"});
  expect(readFileSync(marker,"utf8")).toBe(sealed);
  const lock=acquireInstanceLock(directory);
  try{
   const busy=activate(target);
   expect(busy.status).toBe(1);expect(busy.stderr.toString()).toContain("DATA_DIRECTORY_IN_USE");
  }finally{lock.release();}
  const done=activate(target);
  expect(done.status,done.stderr.toString()).toBe(0);
  expect(JSON.parse(done.stdout.toString())).toMatchObject({state:"activated"});
  expect(hash(source)).toBe(originalHash);
  expect(existsSync(marker)).toBe(true);
  expect(()=>new DispatcherDatabase(source)).toThrow("RESTORE_RECONCILIATION_REQUIRED");
  const restored=new DispatcherDatabase(join(target,"dispatcher.sqlite"));
  try{expect(restored.getCanonicalTask("retained-task")).toMatchObject({revision:1,document:{state:"BACKLOG"}});}
  finally{restored.close();}
  expect(JSON.parse(activate(target).stdout.toString())).toMatchObject({state:"already-activated"});
  const blocked=activate(other);
  expect(blocked.status).toBe(1);expect(blocked.stderr.toString()).toContain("RESTORE_SOURCE_ALREADY_FENCED");
  expect(inspectDispatcherDatabase(join(other,"dispatcher.sqlite")).reconciliationRequired).toBe(true);
 });
 it("retries a paired handover around database approval and leaves a changed target guarded",async()=>{
  const directory=root(), source=join(directory,"dispatcher.sqlite"), bundle=join(root(),"bundle"), target=join(root(),"target");
  const database=new DispatcherDatabase(source);
  database.close();
  const sealed=await createLocalDatabaseBackup(directory,bundle,{sealForRestore:true,confirmed:true});
  restoreLocalDatabase(bundle,target,{execute:true,confirmed:true});
  const targetPath=join(target,"dispatcher.sqlite"), targetIdentity=backupDirectoryIdentity(realpathSync(target));
  const args={sourceDirectory:directory,targetDirectory:target,confirmed:true};
  const changeTarget=(add:boolean)=>{
   const db=new DatabaseSync(targetPath);
   try{
    db.function("dispatcher_writer_protocol",{deterministic:true},()=>databaseWriterProtocol(db));
    if(add)db.exec("INSERT INTO entities(kind,id,document_json,updated_at) VALUES ('fixture','drift','{}','now')");
    else db.exec("DELETE FROM entities WHERE kind='fixture' AND id='drift'");
   }finally{db.close();}
  };
  changeTarget(true);
  expect(()=>activateOfflineRestore(args)).toThrow("RESTORE_ACTIVATION_TARGET_CHANGED");
  expect(readFileSync(source+".restore-pending","utf8")).toContain("offline-restore-seal");
  changeTarget(false);

  // Model a crash after assigning the source fence, then after committing
  // the target approval, without exposing the target to a regular opener.
  writeFileSync(source+".restore-pending",JSON.stringify({version:1,kind:"offline-restore-handover",
   targetIdentity,snapshotSha256:sealed.manifest.sha256,directoryIdentity:backupDirectoryIdentity(realpathSync(directory),false)})+"\n");
  expect(activateOfflineRestore({...args,confirmed:false})).toMatchObject({state:"ready"});
  const sourceLock=acquireInstanceLock(directory),targetLock=acquireInstanceLock(target);
  const snapshot=copyStableDatabaseSnapshot(source);
  try{
   approveOfflineRestoreHandover(target,identifyRestoreReconciliationTarget(target),targetIdentity,
    readOfflineRestoreHandover(targetPath,targetIdentity),snapshot.path);
  }finally{snapshot.close();targetLock.release();sourceLock.release();}
  expect(()=>new DispatcherDatabase(targetPath)).toThrow("RESTORE_RECONCILIATION_REQUIRED");
  changeTarget(true);
  expect(()=>activateOfflineRestore(args)).toThrow("RESTORE_ACTIVATION_TARGET_CHANGED");
  expect(existsSync(targetPath+".restore-pending")).toBe(true);
  changeTarget(false);
  expect(activateOfflineRestore(args)).toMatchObject({state:"activated"});
  expect(existsSync(targetPath+".restore-pending")).toBe(false);
 });
 it("keeps the owner unsealed when a configured messaging route has unqualified effects",async()=>{
  const directory=root(), source=join(directory,"dispatcher.sqlite");
  const database=new DispatcherDatabase(source);
  try{database.writeConfigState(0,{schemaVersion:1,updatedAt:new Date().toISOString(),document:{
   connectors:[{kind:"messaging",enabled:true}],
  }});}finally{database.close();}
  const bundle=join(root(),"bundle");
  await expect(createLocalDatabaseBackup(directory,bundle,{sealForRestore:true,confirmed:true}))
   .rejects.toThrow("RESTORE_EXTERNAL_ROUTING_REQUIRES_RECONCILIATION");
  expect(existsSync(source+".restore-pending")).toBe(false);
  expect(existsSync(bundle)).toBe(false);
 });
 it("starts a prepared restore from its sealed archive after the original SQLite file is lost",async()=>{
  const directory=root(), source=join(directory,"dispatcher.sqlite"), marker=source+".restore-pending";
  const bundle=join(root(),"bundle"), otherBundle=join(root(),"another-bundle"), target=join(root(),"target");
  const database=new DispatcherDatabase(source);
  try{database.writeCanonicalTask("retained-task",0,{id:"retained-task",revision:1,state:"BACKLOG"},new Date().toISOString());}
  finally{database.close();}
  await createLocalDatabaseBackup(directory,otherBundle);
  await createLocalDatabaseBackup(directory,bundle,{sealForRestore:true,confirmed:true});
  restoreLocalDatabase(bundle,target,{execute:true,confirmed:true});
  const savedMarker=readFileSync(marker);
  renameSync(source,join(directory,"discarded-fixture.sqlite"));
  const args={sourceDirectory:directory,targetDirectory:target,confirmed:true,bundleDirectory:bundle};
  expect(()=>activateOfflineRestore({...args,bundleDirectory:otherBundle})).toThrow("RESTORE_ACTIVATION_ARCHIVE_MISMATCH");
  expect(readFileSync(marker)).toEqual(savedMarker);
  const missingMarker=marker+".temporarily-moved";
  renameSync(marker,missingMarker);
  try{expect(()=>activateOfflineRestore(args)).toThrow("RESTORE_ACTIVATION_SOURCE_UNFENCED");}
  finally{renameSync(missingMarker,marker);}
  const targetPath=join(target,"dispatcher.sqlite"), writer=new DatabaseSync(targetPath);
  let originalDocument:string;
  try{
   writer.function("dispatcher_writer_protocol",{deterministic:true},()=>databaseWriterProtocol(writer));
   originalDocument=String(writer.prepare("SELECT document_json FROM entities WHERE kind='database-restore-barrier'").get()?.document_json);
   writer.prepare(`UPDATE entities SET document_json=json_set(document_json,'$.offlineOrigin.mainSha256',?)
     WHERE kind='database-restore-barrier'`).run("e".repeat(64));
  }finally{writer.close();}
  expect(()=>activateOfflineRestore(args)).toThrow("RESTORE_ACTIVATION_ARCHIVE_MISMATCH");
  expect(readFileSync(marker)).toEqual(savedMarker);
  const repair=new DatabaseSync(targetPath);
  try{
   repair.function("dispatcher_writer_protocol",{deterministic:true},()=>databaseWriterProtocol(repair));
   repair.prepare("UPDATE entities SET document_json=? WHERE kind='database-restore-barrier'").run(originalDocument);
  }finally{repair.close();}
  const cli=fileURLToPath(new URL("../src/cli.ts",import.meta.url));
  const result=spawnSync(process.execPath,["--import","tsx",cli,"restore","--activate","--bundle",bundle,
   "--source-data-dir",directory,"--target-data-dir",target,"--confirm"],{timeout:5000});
  expect(result.status,result.stderr.toString()).toBe(0);
  expect(JSON.parse(result.stdout.toString())).toMatchObject({state:"activated"});
  expect(existsSync(source)).toBe(false);
  expect(()=>new DispatcherDatabase(source)).toThrow("RESTORE_RECONCILIATION_REQUIRED");
  const restored=new DispatcherDatabase(targetPath);
  try{expect(restored.getCanonicalTask("retained-task")).toMatchObject({revision:1,document:{state:"BACKLOG"}});}
  finally{restored.close();}
  expect(activateOfflineRestore(args)).toMatchObject({state:"already-activated"});
 });
});

describe("restore review", () => {
  it("records a confirmed Slack post and its matching queued notice in a prepared copy", async () => {
    const directory = root(), bundle = join(root(), "bundle"), restored = join(root(), "restored");
    const source = join(directory, "dispatcher.sqlite"), database = join(restored, "dispatcher.sqlite");
    const db = new DispatcherDatabase(source);
    const connectorId = "slack", botTokenRef = "secret://slack/bot", signingSecretRef = "secret://slack/signing";
    const messageId = "1727006400.000123", threadId = "1727006300.001000", channel = "C123";
    const body = "Resource recovered for private Run 1.", recoveryId = "resource-recovery:run-1:1", noticeId = recoveryId + ":thread";
    const now = new Date().toISOString();
    let payload: Record<string, unknown> = {};
    try {
      db.writeConfigState(0, { schemaVersion: 1, updatedAt: now, document: { connectors: [{
        id: connectorId, definitionId: "messaging.slack", kind: "messaging", enabled: true,
        credentialRef: botTokenRef, settings: { signingSecretRef },
      }] } });
      const credentials = new CredentialContext(db);
      await credentials.change(botTokenRef, async () => {});
      const route = { apiBase: "https://slack.com/api", botTokenRef, signingSecretRef };
      const adapter = new SlackMessagingConnector({
        instance: { id: connectorId, definitionId: "messaging.slack", kind: "messaging", displayName: "Slack",
          enabled: true, health: "HEALTHY", revision: 1, updatedAt: now },
        botTokenRef, signingSecretRef, resolveSecret: async () => "fixture-token",
        postJournal: new SlackPostJournal(db),
        postContext: () => contentHash({ route, credentials: credentials.fingerprint(route) }),
        fetch: async (_url, request) => {
          payload = JSON.parse(String(request?.body));
          throw Error("The fixture provider accepted the post and lost the response");
        },
      });
      db.saveEntity("delivery-feedback", noticeId, {
        id: noticeId, version: 1, runId: "run-1", generation: 1, status: "NEEDS_REVIEW", body,
        resourceRecovery: { recoveryId },
      });
      await expect(adapter.reply({ channel, threadId, text: body }, noticeId)).rejects.toThrow("outcome is unknown");
    } finally {
      db.close();
    }
    const archive = await createLocalDatabaseBackup(directory, bundle);
    restoreLocalDatabase(bundle, restored, { execute: true, confirmed: true });
    const originalHash = hash(source), before = hash(database), markerBefore = hash(database + ".restore-pending");
    const postId = (payload.metadata as { event_payload: { dispatch_id: string } }).event_payload.dispatch_id;
    expect(reviewLocalRestore(restored).slackPosts).toEqual([expect.objectContaining({
      id: postId, connectorId, channel, threadId, state: "SENDING", attemptedAt: expect.any(String),
    })]);
    let matches = true, reads = 0;
    const input = {
      targetDirectory: restored, postId, messageId, credentialRef: botTokenRef,
      resolveSecret: async (reference: string) => { expect(reference).toBe(botTokenRef); return "fixture-token"; },
      fetch: async (url: string | URL | Request, request?: RequestInit) => {
        const address = new URL(String(url));
        expect(address.origin).toBe("https://slack.com");
        if (address.pathname === "/api/auth.test") return Response.json({ ok: true, bot_id: "B123" });
        expect(address.pathname).toBe("/api/conversations.replies");
        expect(request?.method).toBe("GET");
        expect(address.searchParams.get("channel")).toBe(channel);
        expect(address.searchParams.get("ts")).toBe(threadId);
        reads += 1;
        return Response.json({ ok: true, messages: matches
          ? [{ ...payload, type: "message", bot_id: "B123", ts: messageId }]
          : [] });
      },
    };
    const preview = await observeRestoredSlackPost(input);
    expect(preview).toMatchObject({ postId, snapshotSha256: archive.manifest.sha256,
      activation: "blocked", observation: { state: "matched", messageId } });
    expect(JSON.stringify(preview)).not.toContain(body);
    await expect(observeRestoredSlackPost({ ...input, credentialRef: "secret://slack/wrong" }))
      .rejects.toThrow("RESTORE_SLACK_ROUTE_UNCONFIRMED");
    await expect(reconcileRestoredSlackPost({ ...input, confirmed: false })).rejects.toThrow("RESTORE_CONFIRMATION_REQUIRED");
    matches = false;
    expect(await reconcileRestoredSlackPost({ ...input, confirmed: true })).toEqual({ state: "unconfirmed", activation: "blocked" });
    expect(hash(database)).toBe(before);
    matches = true;

    const mutate = (status: string) => {
      const writer = new DatabaseSync(database);
      try {
        writer.function("dispatcher_writer_protocol", { deterministic: true }, () => databaseWriterProtocol(writer));
        writer.prepare("UPDATE entities SET document_json=json_set(document_json,'$.status',?) WHERE kind='delivery-feedback' AND id=?")
          .run(status, noticeId);
      } finally {
        writer.close();
      }
    };
    await expect(reconcileRestoredSlackPost({ ...input, confirmed: true, fetch: async (url, request) => {
      if (String(url).includes("conversations.replies")) mutate("OBSOLETE");
      return input.fetch(url, request);
    } })).rejects.toThrow("RESTORE_REVIEW_SOURCE_CHANGED");
    mutate("NEEDS_REVIEW");

    const result = await reconcileRestoredSlackPost({ ...input, confirmed: true });
    expect(result).toMatchObject({ state: "recorded", activation: "blocked",
      receipt: { messageId, postId, connectorId, settledFeedbackId: noticeId } });
    expect(JSON.stringify(result)).not.toContain(body);
    const copy = new DatabaseSync(database, { readOnly: true });
    try {
      expect(copy.prepare("SELECT json_extract(document_json,'$.status') AS status FROM entities WHERE kind='delivery-feedback' AND id=?")
        .get(noticeId)).toEqual({ status: "SENT" });
      expect(copy.prepare("SELECT json_extract(document_json,'$.externalMessageId') AS messageId FROM entities WHERE kind='resource-recovery-notification' AND id=?")
        .get(recoveryId)).toEqual({ messageId });
    } finally { copy.close(); }
    expect(hash(source)).toBe(originalHash);
    expect(hash(database + ".restore-pending")).toBe(markerBefore);
    expect(inspectDispatcherDatabase(database).reconciliationRequired).toBe(true);
    expect(reviewLocalRestore(restored)).toMatchObject({ slackPosts: [], runNotifications: [], activation: "blocked" });

    const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
    const repeat = spawnSync(process.execPath, ["--import", "tsx", cli, "restore", "--reconcile",
      "--target-data-dir", restored, "--slack-post", postId, "--slack-message", messageId,
      "--credential-ref", botTokenRef, "--confirm"], { timeout: 5000 });
    expect(repeat.status, repeat.stderr.toString()).toBe(0);
    expect(JSON.parse(repeat.stdout.toString())).toEqual({ state: "already-recorded", messageId, activation: "blocked" });
    expect(reads).toBe(4);
  });

  it("observes a unique intact Linear comment across pages and holds ambiguous notifications", async () => {
    const directory = root(), bundle = join(root(), "bundle"), restored = join(root(), "restored");
    const db = new DispatcherDatabase(join(directory, "dispatcher.sqlite"));
    const issueId = "bd97583e-3aab-4ce5-8591-cd6c9b1763ca";
    const text = "private restore fixture comment", now = new Date().toISOString();
    try {
      db.writeCanonicalTask("task-1", 0, { id: "task-1", revision: 1 }, now);
      const configAt = new Date(Date.parse(now) - 1000).toISOString();
      db.writeConfigState(0, { schemaVersion: 1, updatedAt: configAt, document: { connectors: [
        { id: "linear-a", definitionId: "task.linear", kind: "task" },
        { id: "linear-custom", definitionId: "task.linear", kind: "task",
          settings: { endpoint: "https://custom.example/graphql" } },
      ] } });
      for (const [id, connectorId] of [["comment1", "linear-a"], ["custom-comment", "linear-custom"]] as const) {
        db.saveConnectorInstance({ id: connectorId, definitionId: "task.linear", kind: "task",
          document: {}, revision: 1, updatedAt: now });
        db.saveExternalBinding({ id: `binding:${id}`, canonicalEntityId: "task-1",
          connectorInstanceId: connectorId, entityType: "task", externalId: issueId,
          projectionState: "PENDING", document: {}, updatedAt: now });
        db.enqueueOutboxEvent({
          id, connectorInstanceId: connectorId, idempotencyKey: `command1:${connectorId}`,
          eventType: "task.comment", status: "PENDING", attempt: 1, availableAt: now, createdAt: now,
          payload: { operation: "comment", externalId: issueId, body: text, canonicalTaskId: "task-1", canonicalRevision: 1 },
        });
      }
      db.handle.prepare(`
        INSERT INTO outbox_events(id, connector_instance_id, idempotency_key, event_type, payload_json, status, attempt, available_at, created_at)
        SELECT 'malformed', connector_instance_id, 'malformed:linear-a', event_type, ?, status, attempt, available_at, created_at
        FROM outbox_events WHERE id='comment1'
      `).run("private malformed snapshot comment");
      db.handle.prepare(`
        INSERT INTO outbox_events(id, connector_instance_id, idempotency_key, event_type, payload_json, status, attempt, available_at, created_at)
        SELECT 'older-comment', connector_instance_id, 'older:linear-a', event_type, payload_json, status, attempt, available_at, ?
        FROM outbox_events WHERE id='comment1'
      `).run(new Date(Date.parse(now) - 2000).toISOString());
    } finally {
      db.close();
    }
    await createLocalDatabaseBackup(directory, bundle);
    restoreLocalDatabase(bundle, restored, { execute: true, confirmed: true });
    const database = join(restored, "dispatcher.sqlite"), before = hash(database);
    const marker = "<!-- dispatcher:command1:linear-a -->";
    const matching = { id: "comment-external-1", body: text + "\n\n" + marker };
    let ambiguous = false;
    const calls: Array<string | null> = [];
    const input = {
      targetDirectory: restored, outboxId: "comment1", credentialRef: "secret://linear/recovery",
      resolveSecret: async () => "fixture-token",
      fetch: async (url: unknown, request?: RequestInit) => {
        expect(String(url)).toBe("https://api.linear.app/graphql");
        const data = JSON.parse(String(request?.body));
        expect(data.query).toMatch(/^query RestoreComment/);
        expect(data.query).not.toContain("mutation");
        expect(data.variables.id).toBe(issueId);
        expect(request?.redirect).toBe("error");
        expect(String(request?.body)).not.toContain(text);
        calls.push(data.variables.after);
        const contents = data.variables.after ? [matching] :
          ambiguous ? [{ id: "comment-edited", body: "edited\n\n" + marker }] : [];
        return new Response(JSON.stringify({ data: { issue: { id: issueId, comments: {
          nodes: contents, pageInfo: { hasNextPage: !data.variables.after, endCursor: "second-page" },
        } } } }));
      },
    };
    const result = await observeRestoredLinearComment(input);
    expect(result).toMatchObject({
      outboxId: "comment1", activation: "blocked", observation: { state: "matched", commentId: matching.id },
    });
    expect(JSON.stringify(result)).not.toContain(text);
    ambiguous = true;
    expect((await observeRestoredLinearComment(input)).observation).toEqual({ state: "unconfirmed" });
    expect(calls).toEqual([null, "second-page", null, "second-page"]);
    await expect(observeRestoredLinearComment({
      ...input, outboxId: "missing", resolveSecret: async () => { throw Error("unexpected credential access"); },
    })).rejects.toThrow("RESTORE_LINEAR_IDENTITY_UNCONFIRMED");
    await expect(observeRestoredLinearComment({
      ...input, outboxId: "custom-comment", resolveSecret: async () => { throw Error("unexpected credential access"); },
    })).rejects.toThrow("RESTORE_LINEAR_ENDPOINT_UNCONFIRMED");
    await expect(observeRestoredLinearComment({
      ...input, outboxId: "older-comment", resolveSecret: async () => { throw Error("unexpected credential access"); },
    })).rejects.toThrow("RESTORE_LINEAR_ENDPOINT_UNCONFIRMED");
    await expect(observeRestoredLinearComment({
      ...input, outboxId: "malformed", resolveSecret: async () => { throw Error("unexpected credential access"); },
    })).rejects.toThrow(/^RESTORE_LINEAR_IDENTITY_UNCONFIRMED$/);
    await expect(observeRestoredLinearComment({
      ...input, fetch: async () => new Response("private malformed provider comment"),
    })).rejects.toThrow(/^Linear recovery returned invalid JSON$/);
    expect(hash(database)).toBe(before);
    expect(existsSync(database + ".restore-pending")).toBe(true);

    await expect(reconcileRestoredLinearComment({ ...input, confirmed: false }))
      .rejects.toThrow("RESTORE_CONFIRMATION_REQUIRED");
    await expect(reconcileRestoredLinearComment({ ...input, confirmed: true, targetDirectory: bundle }))
      .rejects.toThrow("RESTORE_REVIEW_NOT_PREPARED");
    expect(existsSync(join(bundle, ".controller-instance.sqlite"))).toBe(false);
    const lock = acquireInstanceLock(restored);
    try {
      await expect(reconcileRestoredLinearComment({ ...input, confirmed: true }))
        .rejects.toThrow("DATA_DIRECTORY_IN_USE");
    } finally {
      lock.release();
    }
    expect(await reconcileRestoredLinearComment({ ...input, confirmed: true })).toMatchObject({
      state: "unconfirmed", activation: "blocked",
    });
    expect(hash(database)).toBe(before);

    ambiguous = false;
    const setAttempt = (attempt: number) => {
      const writer = new DatabaseSync(database);
      try {
        writer.function("dispatcher_writer_protocol", { deterministic: true }, () => databaseWriterProtocol(writer));
        writer.prepare("UPDATE outbox_events SET attempt=? WHERE id='comment1'").run(attempt);
      } finally {
        writer.close();
      }
    };
    await expect(reconcileRestoredLinearComment({
      ...input, confirmed: true,
      fetch: async (url, request) => {
        setAttempt(2);
        return input.fetch(url, request);
      },
    })).rejects.toThrow("RESTORE_REVIEW_SOURCE_CHANGED");
    setAttempt(1);

    const replacement = join(root(), "replacement"), moved = join(root(), "moved");
    restoreLocalDatabase(bundle, replacement, { execute: true, confirmed: true });
    const replacementHash = hash(join(replacement, "dispatcher.sqlite"));
    let swapped = false;
    try {
      await expect(reconcileRestoredLinearComment({
        ...input, confirmed: true,
        fetch: async (url, request) => {
          if (!swapped) {
            renameSync(restored, moved);
            renameSync(replacement, restored);
            swapped = true;
          }
          return input.fetch(url, request);
        },
      })).rejects.toThrow("RESTORE_REVIEW_SOURCE_CHANGED");
      expect(hash(database)).toBe(replacementHash);
    } finally {
      if (swapped) {
        renameSync(restored, replacement);
        renameSync(moved, restored);
      }
    }
    const reconciled = await reconcileRestoredLinearComment({ ...input, confirmed: true });
    expect(reconciled).toMatchObject({
      state: "recorded", activation: "blocked",
      receipt: { outboxId: "comment1", issueId, commentId: matching.id },
    });
    expect(JSON.stringify(reconciled)).not.toContain(text);
    const check = new DatabaseSync(database, { readOnly: true });
    try {
      expect(check.prepare("SELECT status, attempt FROM outbox_events WHERE id='comment1'").get())
        .toEqual({ status: "DELIVERED", attempt: 1 });
      expect(check.prepare("SELECT COUNT(*) AS count FROM outbox_events WHERE status='PENDING'").get())
        .toEqual({ count: 3 });
    } finally {
      check.close();
    }
    expect(inspectDispatcherDatabase(database).reconciliationRequired).toBe(true);
    expect(existsSync(database + ".restore-pending")).toBe(true);
    expect(await reconcileRestoredLinearComment({
      ...input, confirmed: true, resolveSecret: async () => { throw Error("unexpected credential access"); },
    })).toMatchObject({ state: "already-recorded", receipt: reconciled.receipt });
    const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
    const retry = spawnSync(process.execPath, ["--import", "tsx", cli, "restore", "--reconcile",
      "--target-data-dir", restored, "--linear-outbox", "comment1",
      "--credential-ref", "secret://linear/recovery", "--confirm"], { timeout: 5000 });
    expect(retry.status, retry.stderr.toString()).toBe(0);
    expect(JSON.parse(retry.stdout.toString())).toMatchObject({ state: "already-recorded", receipt: reconciled.receipt });
  });

  it("checks the frozen pushed identity on GitHub without starting a restored Controller", async () => {
    const directory = root(), bundle = join(root(), "bundle"), restored = join(root(), "restored");
    const db = new DispatcherDatabase(join(directory, "dispatcher.sqlite"));
    const target = { version: 1, host: "github.com", repository: "acme/repo", remoteFingerprint: "f".repeat(64) };
    const commit = "a".repeat(40);
    const verification: VerificationEvidence = { state: "PASSED", commands: ["check"] };
    const now = new Date().toISOString();
    const request = {
      taskId: "task-1", run: { id: "run-1", generation: 2, leaseId: "lease-1" },
      repository: { owner: "acme", name: "repo" }, headBranch: "dispatch/run1", baseBranch: "main",
      idempotencyKey: "delivery:run-1:2", title: "Deliver recovery fixture",
      body: "Verified by Agent Dispatcher run run-1.", expectedHeadCommit: commit,
    };
    const intent = pullRequestIntent(request, "github");
    try {
      db.writeConfigState(0, { schemaVersion: 1, updatedAt: now, document: {
        connectors: [{ id: "github", definitionId: "scm.github", kind: "scm", enabled: true }],
      } });
      db.writeCanonicalTask("task-1", 0, { id: "task-1", state: "VERIFYING", currentRunId: "run-1" }, now);
      db.saveEntity("scm-pr-intent", intent.id, { version: 1, binding: intent.binding, commit, state: "PENDING" });
      db.saveDeliveryEvidence({ id: "foreign-pr", taskId: "another-task", runId: "another-run",
        connectorInstanceId: "github", kind: "pull-request", externalId: "401", document: {}, updatedAt: now });
      for (const runId of ["run-1", "foreign-branch"]) {
        const branch = "dispatch/run1";
        db.saveEntity("run", runId, { id: runId, taskId: "task-1", generation: 2, branch,
          state: "DELIVERING", leaseId: "lease-1", verification });
        db.saveEntity("run-contract", runId, { version: 1, goal: "Deliver recovery fixture", verification: ["check"],
          delivery: { type: "pull-request", repository: target.repository, baseBranch: "main", scmConnectorId: "github" } });
        db.saveEntity("run-delivery-selection", runId, {
          version: 1, scmConnectorId: "github", repository: target.repository, baseBranch: "main", target,
          configRevision: 1, reviewedAt: now, contextFingerprint: "5".repeat(64),
        });
        db.saveEntity("run-result", runId, {
          version: 1, runId, taskId: "task-1", generation: 2, deliveryType: "pull-request",
          deliveryState: "pushed", branch, verification, createdAt: now,
          push: { version: 1, runId, generation: 2, commit, target,
            branch: runId === "run-1" ? branch : "dispatch/foreign", pushedAt: now },
        });
      }
    } finally {
      db.close();
    }
    const archive = await createLocalDatabaseBackup(directory, bundle);
    restoreLocalDatabase(bundle, restored, { execute: true, confirmed: true });
    const database = join(restored, "dispatcher.sqlite"), before = hash(database);
    const calls: string[] = [];
    let missing = false;
    const input = {
      targetDirectory: restored, runId: "run-1", credentialRef: "secret://github/recovery",
      resolveSecret: async () => "fixture-token",
      fetch: async (input: string | URL | Request, init?: RequestInit) => {
        calls.push(init?.method ?? "GET");
        const url = new URL(String(input));
        expect(url.origin + url.pathname).toBe("https://api.github.com/repos/acme/repo/pulls");
        expect(url.searchParams.get("head")).toBe("acme:dispatch/run1");
        return new Response(JSON.stringify(missing ? [] : [{
          id: 401, number: 17, state: "open", html_url: "https://github.com/acme/repo/pull/17",
          body: "<!-- dispatcher:delivery:run-1:2 -->",
          head: { sha: commit, ref: "dispatch/run1", repo: { full_name: "acme/repo" } },
          base: { ref: "main", repo: { full_name: "acme/repo" } },
        }]));
      },
    };
    const observation = await observeRestoredGitHubPullRequest(input);
    expect(observation).toMatchObject({
      snapshotSha256: archive.manifest.sha256, runId: "run-1", generation: 2, activation: "blocked",
      observation: { state: "matched", pullRequest: { number: 17, headCommit: commit } },
    });
    expect(JSON.stringify(observation)).not.toContain("fixture-token");
    await expect(observeRestoredGitHubPullRequest({
      ...input, fetch: async () => new Response("private malformed provider response"),
    })).rejects.toThrow(/^RESTORE_GITHUB_RESPONSE_INVALID$/);
    await expect(observeRestoredGitHubPullRequest({
      targetDirectory: restored, runId: "foreign-branch", credentialRef: "secret://github/recovery",
      resolveSecret: async () => { throw Error("No credential access for an unbound run"); },
    })).rejects.toThrow("RESTORE_GITHUB_IDENTITY_UNCONFIRMED");
    expect(calls).toEqual(["GET"]);
    expect(hash(database)).toBe(before);
    expect(existsSync(database + ".restore-pending")).toBe(true);
    await expect(reconcileRestoredGitHubPullRequest({ ...input, confirmed: false }))
      .rejects.toThrow("RESTORE_CONFIRMATION_REQUIRED");
    missing = true;
    expect(await reconcileRestoredGitHubPullRequest({ ...input, confirmed: true }))
      .toMatchObject({ state: "unconfirmed", activation: "blocked" });
    expect(hash(database)).toBe(before);
    missing = false;
    await expect(reconcileRestoredGitHubPullRequest({ ...input, confirmed: true }))
      .rejects.toThrow("RESTORE_GITHUB_EVIDENCE_EXISTS");
    expect(hash(database)).toBe(before);
    const writer = new DatabaseSync(database);
    try {
      writer.function("dispatcher_writer_protocol", { deterministic: true }, () => databaseWriterProtocol(writer));
      writer.prepare("DELETE FROM delivery_evidence WHERE id='foreign-pr'").run();
    } finally {
      writer.close();
    }
    const recorded = await reconcileRestoredGitHubPullRequest({ ...input, confirmed: true });
    expect(recorded).toMatchObject({ state: "recorded", activation: "blocked",
      receipt: { runId: "run-1", pullRequest: { id: "401", headCommit: commit } } });
    const check = new DatabaseSync(database, { readOnly: true });
    try {
      const evidence = check.prepare("SELECT document_json FROM delivery_evidence WHERE run_id='run-1' ORDER BY kind").all()
        .map(row => JSON.parse(String(row.document_json)));
      expect(evidence).toMatchObject([
        { kind: "ci", externalId: commit, state: "PENDING" },
        { kind: "commit", externalId: commit, state: "READY" },
        { kind: "pull-request", externalId: "401", state: "READY", metadata: {
          idempotencyKey: "delivery:run-1:2", headCommit: commit, pullRequestNumber: 17,
        } },
      ]);
      expect(check.prepare("SELECT json_extract(document_json, '$.state') AS state FROM entities WHERE kind='run' AND id='run-1'").get())
        .toEqual({ state: "DELIVERING" });
      const savedIntent = JSON.parse(String(check.prepare(
        "SELECT document_json FROM entities WHERE kind='scm-pr-intent' AND id=?",
      ).get(intent.id)?.document_json));
      expect(savedIntent).toMatchObject({ state: "COMPLETE", binding: intent.binding, pullRequest: { id: "401" } });
      const resume = new DispatcherDatabase(":memory:");
      try {
        resume.saveEntity("scm-pr-intent", intent.id, savedIntent);
        for (const item of evidence) resume.saveDeliveryEvidence({ ...item, document: item });
        const adapter = new FakeScmConnector({ id: "github", definitionId: "scm.github", kind: "scm",
          displayName: "Fixture", enabled: true, health: "HEALTHY", revision: 1, updatedAt: now });
        adapter.failure = new ConnectorError("CONFLICT", "Confirmed PR must not be sent again");
        const run = JSON.parse(String(check.prepare(
          "SELECT document_json FROM entities WHERE kind='run' AND id='run-1'",
        ).get()?.document_json)) as Run;
        expect(await new DeliveryService(resume).deliver(adapter, {
          ...request, run, currentGeneration: run.generation, currentLeaseId: run.leaseId, verification,
        })).toMatchObject({ duplicate: true });
      } finally {
        resume.close();
      }
    } finally {
      check.close();
    }
    expect(await reconcileRestoredGitHubPullRequest({
      ...input, confirmed: true, resolveSecret: async () => { throw Error("unexpected credential access"); },
    })).toMatchObject({ state: "already-recorded", receipt: recorded.receipt });
    expect(inspectDispatcherDatabase(database).reconciliationRequired).toBe(true);
    const retry = spawnSync(process.execPath, ["--import", "tsx",
      fileURLToPath(new URL("../src/cli.ts", import.meta.url)), "restore", "--reconcile",
      "--target-data-dir", restored, "--github-run", "run-1",
      "--credential-ref", "secret://github/recovery", "--confirm"], { timeout: 5000 });
    expect(retry.status, retry.stderr.toString()).toBe(0);
    expect(JSON.parse(retry.stdout.toString())).toMatchObject({ state: "already-recorded", receipt: recorded.receipt });
  });

  it("lists records to reconcile from the prepared copy without exposing notification text", async () => {
    const directory = root();
    const db = new DispatcherDatabase(join(directory, "dispatcher.sqlite"));
    const now = new Date().toISOString();
    try {
      db.saveEntity("run", "run-1", { taskId: "task-1", generation: 2, state: "ACTIVE",
        recoveryReason: "private-notification-text" });
      const invocations = new ModelInvocationStore(db);
      for (const index of [2, 3]) {
        const runId = `run-${index}`, sessionId = `session-${index}`;
        const providerSessionId = `original-thread-${index}`, invocationId = `invocation-${index}`;
        const execution = { generation: 1, attempt: 1, leaseId: `lease-${index}` };
        db.saveEntity("run", runId, {
          id: runId, taskId: `task-${index}`, state: "RUNNER_UNAVAILABLE", sessionId, profileId: "codex-profile",
          ...execution, leaseId: index === 3 ? "new-lease" : execution.leaseId,
          providerId: "codex", executionSelection: { backendId: "codex-exec-json" },
          providerSessionId, recoveryReason: "NATIVE_OUTCOME_UNKNOWN",
        });
        db.saveEntity("adapter-session", sessionId, {
          id: sessionId, runId, profileId: "codex-profile", backendId: "codex-exec-json", providerSessionId,
          modelInvocationId: invocationId, turnId: invocationId, execution,
        });
        invocations.append({
          version: 1, id: invocationId, runId, sessionId, profileId: "codex-profile", backendId: "codex-exec-json",
          kind: "start", invokedAt: now, model: { id: null, options: {} }, execution,
        });
        invocations.appendCompletion({
          version: 1, invocationId, runId, sessionId, profileId: "codex-profile", backendId: "codex-exec-json",
          providerSessionId, producer: "owned-process-group", outcome: "cancelled", completedAt: now, execution,
        });
      }
      db.saveEntity("scm-pr-intent", "pr-intent-1", { state: "PENDING" });
      db.saveEntity("slack-post", "post-1", { connectorId: "slack-local", state: "SENDING",
        privateText: "private-notification-text" });
      db.saveEntity("delivery-feedback", "pending-feedback", { runId: "run-1", status: "PENDING",
        body: "private-notification-text" });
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
    const review = JSON.parse(result.stdout);
    expect(review).toMatchObject({
      snapshotSha256: archive.manifest.sha256, activation: "blocked", effectsAfterBackup: "unverified",
      runs: [
        { id: "run-1", taskId: "task-1", generation: 2, state: "ACTIVE" },
        { id: "run-2", taskId: "task-2", generation: 1, state: "RUNNER_UNAVAILABLE", sessionId: "session-2",
          providerId: "codex", providerSessionId: "original-thread-2", recoveryReason: "NATIVE_OUTCOME_UNKNOWN",
          ownedCodexStoppedAt: now },
        { id: "run-3", state: "RUNNER_UNAVAILABLE", recoveryReason: "NATIVE_OUTCOME_UNKNOWN" },
      ],
      outbox: [{ id: "notice-1", connectorInstanceId: "slack-local", status: "PENDING" }],
      slackPosts: [{ id: "post-1", connectorId: "slack-local", state: "SENDING" }],
      runNotifications: [{ id: "pending-feedback", runId: "run-1", status: "PENDING" }],
      delivery: [{ kind: "scm-pr-intent", id: "pr-intent-1", state: "PENDING" }],
    });
    expect(review.runs[2]).not.toHaveProperty("ownedCodexStoppedAt");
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
  it("hands over an ordinary online backup after verifying the stopped source and fencing it", async () => {
    const directory = root(), source = join(directory, "dispatcher.sqlite");
    const bundle = join(root(), "bundle"), restored = join(root(), "restored"), duplicate = join(root(), "another-copy");
    const lock = acquireInstanceLock(directory), writer = new DispatcherDatabase(source);
    const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
    const activate = (target: string, confirm = false) => spawnSync(process.execPath, ["--import", "tsx", cli,
      "restore", "--activate", "--source-data-dir", directory, "--target-data-dir", target, "--bundle", bundle,
      ...(confirm ? ["--confirm"] : [])], { timeout: 5000 });
    const sourceMarker = source + ".restore-pending";
    const runner = { id: "local", displayName: "Local", capabilities: ["embedded"], capacity: 1 };
    try {
      writer.writeConfigState(0, { schemaVersion: 1, updatedAt: new Date().toISOString(),
        document: { runners: [{ id: runner.id, mode: "embedded" }] } });
      writer.saveEntity("runner", runner.id, { ...runner, state: "ONLINE", lastSeenAt: "2026-12-01T00:00:00.000Z" });
      writer.writeCanonicalTask("retained-task", 0, { id: "retained-task", revision: 1, state: "BACKLOG" });
      await createLocalDatabaseBackup(directory, bundle, { online: true });
      for (const target of [restored, duplicate]) restoreLocalDatabase(bundle, target, { execute: true, confirmed: true });
      const busy = activate(restored, true);
      expect(busy.status).toBe(1);
      expect(busy.stderr.toString()).toContain("DATA_DIRECTORY_IN_USE");
      expect(existsSync(sourceMarker)).toBe(false);
    } finally {
      writer.close();
      lock.release();
    }

    const targetPath = join(restored, "dispatcher.sqlite"), archivedPath = join(bundle, "dispatcher.sqlite");
    const archiveHash = hash(archivedPath);
    const stagedSource = source + ".moved";
    renameSync(source, stagedSource);
    try {
      const missing = activate(restored, true);
      expect(missing.status).toBe(1);
      expect(missing.stderr.toString()).toContain("RESTORE_ACTIVATION_ORIGINAL_DATABASE_MISSING");
      expect(existsSync(sourceMarker)).toBe(false);
    } finally {
      renameSync(stagedSource, source);
    }

    const extra = new DispatcherDatabase(source);
    try {
      const at = new Date().toISOString();
      extra.saveEntity("native-runtime-local-disconnect", "empty-stop", { version: 1, id: "empty-stop", profileId: "pi", at, receipts: [] });
      extra.saveEntity("native-runtime-disconnect", "pi", { profileId: "pi", backendId: "pi-rpc", observedAt: at, receipts: [{ status: "unknown" }] });
      extra.saveEntity("runner", runner.id, { ...runner, state: "OFFLINE", lastSeenAt: at });
    } finally { extra.close(); }
    const changed = activate(restored, true);
    expect(changed.status).toBe(1);
    expect(changed.stderr.toString()).toContain("RESTORE_ACTIVATION_SOURCE_CHANGED");
    expect(existsSync(sourceMarker)).toBe(false);
    expect(inspectDispatcherDatabase(targetPath).reconciliationRequired).toBe(true);
    const repaired = new DispatcherDatabase(source);
    try {
      repaired.saveEntity("native-runtime-disconnect", "pi", {
        profileId: "pi", backendId: "pi-rpc", observedAt: new Date().toISOString(), receipts: [],
      });
    } finally { repaired.close(); }

    const originalHash = hash(source), preview = activate(restored);
    expect(preview.status, preview.stderr.toString()).toBe(0);
    expect(JSON.parse(preview.stdout.toString())).toMatchObject({ state: "ready", snapshotSha256: archiveHash });
    expect(existsSync(sourceMarker)).toBe(false);
    const done = activate(restored, true);
    expect(done.status, done.stderr.toString()).toBe(0);
    expect(JSON.parse(done.stdout.toString())).toMatchObject({ state: "activated", snapshotSha256: archiveHash });
    expect(hash(archivedPath)).toBe(archiveHash);
    expect(hash(source)).toBe(originalHash);
    expect(readFileSync(sourceMarker, "utf8")).toContain("online-backup-handover");
    expect(() => new DispatcherDatabase(source)).toThrow("RESTORE_RECONCILIATION_REQUIRED");
    const newOwner = new DispatcherDatabase(targetPath);
    try { expect(newOwner.getCanonicalTask("retained-task")).toMatchObject({ revision: 1, document: { state: "BACKLOG" } }); }
    finally { newOwner.close(); }
    expect(JSON.parse(activate(restored, true).stdout.toString())).toMatchObject({ state: "already-activated" });
    const blocked = activate(duplicate, true);
    expect(blocked.status).toBe(1);
    expect(blocked.stderr.toString()).toContain("RESTORE_SOURCE_ALREADY_FENCED");
    expect(inspectDispatcherDatabase(join(duplicate, "dispatcher.sqlite")).reconciliationRequired).toBe(true);
  });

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
