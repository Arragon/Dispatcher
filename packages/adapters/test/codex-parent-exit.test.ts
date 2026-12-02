import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import type * as Codex from "../src/codex.js";
import type * as Generic from "../src/generic.js";
import type * as StopReceipts from "../src/codex-cli-stop-receipts.js";

it.runIf(process.platform === "darwin")("retains the original Codex identity before the active turn exits", async () => {
  const worktree = mkdtempSync(join(tmpdir(), "codex-owner-identity-"));
  const threadId = "718e5563-07e4-4cc1-992d-d67ab87fdd07";
  writeFileSync(join(worktree, "exec"), [
    "console.log(" + JSON.stringify(JSON.stringify({type:"thread.started",thread_id:threadId})) + ");",
    "process.once('SIGINT', () => process.exit(1));",
    "setInterval(() => {}, 1_000);",
  ].join("\n"));
  const {CodexAdapter,CodexCliBackend} = await import(new URL("../dist/codex.js",import.meta.url).href) as typeof Codex;
  const {MemorySessionStore} = await import(new URL("../dist/generic.js",import.meta.url).href) as typeof Generic;
  const store = new MemorySessionStore();
  const adapter = new CodexAdapter(
    {id:"fixture",alias:"Fixture",executable:process.execPath,codexHome:worktree},
    new CodexCliBackend({watchParentExit:true}),
    store,
  );
  try {
    const session = await adapter.start({
      runId:"fixture",workspacePath:worktree,execution:{generation:1,attempt:1,leaseId:"original-lease"},
    });
    await vi.waitFor(() => expect(store.load(session.id)).toMatchObject({
      state:"RUNNING",providerSessionId:threadId,modelInvocationId:session.modelInvocationId,
      execution:{generation:1,attempt:1,leaseId:"original-lease"},
    }));
    expect(adapter.hasActiveOperations()).toBe(true);
  } finally {
    await adapter.stopOwnedCliTurns();
    rmSync(worktree, {recursive:true,force:true});
  }
});

it.runIf(process.platform === "darwin")("does not launch after admission changes while the owner starts", async () => {
  const worktree = mkdtempSync(join(tmpdir(), "codex-owner-admission-"));
  const marker = join(worktree, "started");
  writeFileSync(join(worktree, "exec"), `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "started");`);
  const path = new URL("../dist/codex.js", import.meta.url).href;
  const { CodexAdapter, CodexCliBackend } = await import(path) as typeof Codex;
  const adapter = new CodexAdapter({ id: "fixture", alias: "Fixture", executable: process.execPath, codexHome: worktree },
    new CodexCliBackend({ watchParentExit: true }));
  let checks = 0;
  try {
    await expect(adapter.start({
      runId: "fixture", workspacePath: worktree, beforeSend: () => { if (++checks > 1) throw Error("revoked"); },
    })).rejects.toMatchObject({ creationOutcome: "not-created", code: "NATIVE_WRITE_ADMISSION_REJECTED" });
    expect(checks).toBe(2);
    expect(existsSync(marker)).toBe(false);
    expect(adapter.hasActiveOperations()).toBe(false);
  } finally {
    await adapter.stopOwnedCliTurns();
    rmSync(worktree, { recursive: true, force: true });
  }
});

it.runIf(process.platform === "darwin")("interrupts the original Codex tool and retains a receipt after the owning Controller dies", async () => {
  const worktree = mkdtempSync(join(tmpdir(), "codex-parent-exit-"));
  const ready = join(worktree, "started.json");
  const late = join(worktree, "late.txt");
  const adapter = new URL("../dist/codex.js", import.meta.url).href;
  const providerSessionId = "718e5563-07e4-4cc1-992d-d67ab87fdd07";
  const invocation = {
    runId: "original-run", sessionId: "original-session", profileId: "codex-profile",
    invocationId: "30b923f6-a6d9-4ddf-a4c4-93bd97fe3f37", execution: { generation: 2, attempt: 3, leaseId: "original-lease" },
  };
  const invokedAt = new Date().toISOString();
  const tool = `
    const fs = require("node:fs");
    fs.writeFileSync(${JSON.stringify(ready)}, JSON.stringify({ pid: process.pid, cli: process.ppid }));
    setTimeout(() => fs.writeFileSync(${JSON.stringify(late)}, "late write"), 1600);
  `;
  writeFileSync(join(worktree, "exec"), `
    const { spawn } = require("node:child_process");
    console.log(JSON.stringify({ type: "thread.started", thread_id: ${JSON.stringify(providerSessionId)} }));
    const tool = spawn(process.execPath, ["-e", ${JSON.stringify(tool)}], { detached: true, stdio: "ignore" });
    process.once("SIGINT", () => tool.kill("SIGTERM"));
    tool.once("exit", () => process.exit(1));
  `);
  const parent = spawn(process.execPath, ["--input-type=module", "-e", `
    import { CodexCliBackend } from ${JSON.stringify(adapter)};
    const turn = new CodexCliBackend({ watchParentExit: true, receiptDataDirectory: process.cwd() }).start({
      executable: process.execPath, codexHome: process.cwd(), workspacePath: process.cwd(), prompt: "fixture",
      ownerInvocation: ${JSON.stringify(invocation)},
    });
    await turn.ready?.();
    await turn.result();
  `], { cwd: worktree, stdio: "ignore" });
  const closed = once(parent, "close");
  const isAlive = (pid: number) => {
    try { process.kill(pid, 0); return true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return false; throw error; }
  };
  let started: { pid: number; cli: number } | undefined;
  try {
    await vi.waitFor(() => { started = JSON.parse(readFileSync(ready, "utf8")) as typeof started; });
    expect(isAlive(started!.pid)).toBe(true);
    expect(parent.kill("SIGKILL")).toBe(true);
    expect(await closed).toEqual([null, "SIGKILL"]);
    await delay(1800);
    expect(existsSync(late)).toBe(false);
    expect([started!.pid, started!.cli].every(pid => !isAlive(pid))).toBe(true);
    const receipt = JSON.parse(readFileSync(join(worktree, "codex-stop-receipts", `${invocation.invocationId}.json`), "utf8"));
    expect(receipt).toEqual({
      version: 1, ...invocation, backendId: "codex-exec-json", providerSessionId,
      producer: "owned-process-group", outcome: "cancelled", completedAt: expect.any(String),
    });
    const { readCodexStopReceipt } = await import(new URL("../dist/codex-cli-stop-receipts.js", import.meta.url).href) as typeof StopReceipts;
    expect(readCodexStopReceipt(worktree, invocation, providerSessionId, invokedAt)).toEqual(receipt);
    const wrongLease = { ...invocation, execution: { ...invocation.execution, leaseId: "other-lease" } };
    expect(readCodexStopReceipt(worktree, wrongLease, providerSessionId, invokedAt)).toBeUndefined();
  } finally {
    if (parent.exitCode === null && parent.signalCode === null) parent.kill("SIGKILL");
    await closed;
    if (started) for (const pid of [started.pid, started.cli]) {
      if (isAlive(pid)) process.kill(pid, "SIGKILL");
    }
    rmSync(worktree, { recursive: true, force: true });
  }
});
