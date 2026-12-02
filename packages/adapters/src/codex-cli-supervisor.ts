import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import { childExecutionEnvironment } from "@dispatcher/shared";
import { AdapterContractError, AdapterStartError, assertAdapterWriteAdmission } from "./contracts.js";
import type { CodexStartInput, CodexTurn, CodexTurnResult, NormalizedCodexEvent } from "./codex.js";
import type { CodexStopReceiptDestination } from "./codex-cli-stop-receipts.js";

export type CliLaunch = Pick<CodexStartInput, "executable" | "codexHome" | "workspacePath"> & { args: string[]; stopReceipt?: CodexStopReceiptDestination };
export type CliOwnerCommand = { type: "start"; request: CliLaunch } | { type: "cancel" };
export type CliOwnerEvent =
  | { type: "ready" }
  | { type: "started"; pid: number | undefined }
  | { type: "native-session"; id: string }
  | { type: "telemetry"; events: NormalizedCodexEvent[] }
  | { type: "settled"; result: CodexTurnResult; drainedAt?: string }
  | { type: "cancelled"; confirmed: boolean }
  | { type: "unknown" };

const startUnknown = () => new AdapterStartError("unknown", "CODEX_CLI_OWNER_UNKNOWN", "The Codex process owner did not confirm startup");
const startNotSent = () => new AdapterStartError("not-created", "CODEX_CLI_OWNER_UNAVAILABLE", "The Codex process owner did not receive a launch");
const stopUnknown = () => new AdapterContractError("CANCELLATION_UNCONFIRMED", "The Codex process owner did not confirm interruption");

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((accept, decline) => { resolve = accept; reject = decline; });
  return { promise, resolve, reject };
}

/** One isolated owner for the original CLI and one private channel from its caller. */
export class SupervisedCodexTurn implements CodexTurn {
  #pid: number | undefined;
  #completed = false;
  #drainedAt: string | undefined;
  #launchSent = false;
  #telemetry = new Map<NormalizedCodexEvent["type"], NormalizedCodexEvent>();
  #start = deferred<void>();
  #identity = deferred<string | undefined>();
  #outcome = deferred<CodexTurnResult>();
  #stop: ReturnType<typeof deferred<void>> | undefined;
  readonly #owner;

  constructor(request: CliLaunch, admission?: () => void) {
    const owner = fork(fileURLToPath(new URL("./codex-cli-owner.js", import.meta.url)), [], {
      detached: true,
      execArgv: [],
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      env: childExecutionEnvironment(process.env),
    });
    this.#owner = owner;
    void this.#start.promise.catch(() => undefined);
    void this.#outcome.promise.catch(() => undefined);

    const startup = setTimeout(() => onUnknown(), 10_000);
    startup.unref();
    const onUnknown = () => {
      clearTimeout(startup);
      this.#start.reject(this.#launchSent ? startUnknown() : startNotSent());
      this.#identity.resolve(undefined);
      this.#outcome.reject(new AdapterContractError("CODEX_CLI_OWNER_UNKNOWN", "The original Codex execution needs reconciliation"));
      this.#stop?.reject(stopUnknown());
      if (owner.connected) owner.disconnect();
    };
    owner.once("error", onUnknown);
    owner.once("disconnect", onUnknown);
    owner.once("exit", onUnknown);
    owner.on("message", (event: CliOwnerEvent) => {
      switch (event.type) {
        case "ready":
          if (this.#launchSent || !owner.connected) return;
          try { assertAdapterWriteAdmission(admission); }
          catch (error) {
            clearTimeout(startup);
            this.#start.reject(new AdapterStartError("not-created", (error as AdapterContractError).code, "Codex admission changed before launch"));
            if (owner.connected) owner.disconnect();
            return;
          }
          if (!owner.connected) return;
          this.#launchSent = true;
          owner.send({ type: "start", request } satisfies CliOwnerCommand, (error) => { if (error) onUnknown(); });
          break;
        case "started":
          clearTimeout(startup);
          this.#pid = event.pid;
          this.#start.resolve();
          break;
        case "native-session":
          if (this.#launchSent && typeof event.id === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(event.id)) {
            this.#identity.resolve(event.id);
          }
          break;
        case "telemetry":
          for (const item of event.events) this.#telemetry.set(item.type, item);
          break;
        case "settled":
          this.#identity.resolve(undefined);
          this.#drainedAt = event.drainedAt;
          this.#completed = true;
          for (const item of event.result.events) {
            if (item.type === "usage" || item.type === "resource") this.#telemetry.set(item.type, item);
          }
          this.#outcome.resolve(event.result);
          break;
        case "cancelled":
          if (event.confirmed) this.#stop?.resolve();
          else this.#stop?.reject(stopUnknown());
          break;
        case "unknown":
          onUnknown();
          break;
      }
    });
  }

  get processId(): number | undefined { return this.#pid; }
  status(): "running" | "completed" { return this.#completed ? "completed" : "running"; }
  ready(): Promise<void> { return this.#start.promise; }
  providerSessionIdentity(): Promise<string | undefined> { return this.#identity.promise; }
  result(): Promise<CodexTurnResult> { return this.#outcome.promise; }
  events(): NormalizedCodexEvent[] { return structuredClone([...this.#telemetry.values()]); }
  drainProof(): { producer: "owned-process-group"; completedAt: string } | undefined {
    if (this.#completed && this.#drainedAt) return { producer: "owned-process-group", completedAt: this.#drainedAt };
  }

  cancel(): Promise<void> {
    if (this.#stop) return this.#stop.promise;
    if (this.#completed) return Promise.resolve();
    if (!this.#owner.connected) return Promise.reject(stopUnknown());
    if (!this.#launchSent) {
      this.#owner.disconnect();
      return Promise.resolve();
    }
    const stop = this.#stop = deferred<void>();
    const deadline = setTimeout(() => {
      stop.reject(stopUnknown());
      if (this.#owner.connected) this.#owner.disconnect();
    }, 12_000);
    deadline.unref();
    void stop.promise.then(() => clearTimeout(deadline), () => clearTimeout(deadline));
    this.#owner.send({ type: "cancel" } satisfies CliOwnerCommand, (error) => {
      if (error) stop.reject(stopUnknown());
    });
    return stop.promise;
  }
}
