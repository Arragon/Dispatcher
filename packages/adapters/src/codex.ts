import {recordModelInvocation} from "./model-invocation.js";
import { childExecutionEnvironment } from "@dispatcher/shared";
import {readReadyTurnResult,rememberTurnResult,usageSnapshotUnavailable,type PassiveTurnResult} from "./usage-snapshot.js";
import {turnExecutionResource} from "./execution-resource.js";
import {assertSessionModelBinding,freezeExecutionSelection,sessionModel} from "./execution-selection.js";
import { OwnedProcessGroup } from "./owned-process.js";
import { SupervisedCodexTurn, type CliLaunch } from "./codex-cli-supervisor.js";
import { prepareCodexStopReceipt, type CodexOwnerInvocation } from "./codex-cli-stop-receipts.js";
import { readCodexCatalog, type CodexReadRequest } from "./codex-catalog.js";
import {readCodexQuota} from "./codex-quota.js";
import {isExecutionContextRef,validateExecutionBinding,type ModelCatalogContext,type AccountModelCatalog,type UsageObservationV1,type ExecutionContextRef,type ExecutionSelection,type NativeBinding,type NativeTurnFact} from "@dispatcher/domain";
import {NativeBindingEvents} from "./native-binding-events.js";
import type {NativeInteractionPort} from "./interaction-contracts.js";
import type {NativeRequestEvent} from "./native-requests.js";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import {setTimeout as delay} from "node:timers/promises";
import { promisify } from "node:util";
import {
  AdapterContractError,
  captureAdapterStartInput,
  localStartFailure,
  type AdapterStartInput,
  AdapterStartError,
  assertAdapterWriteAdmission,
  startPreparationFailure,
  type NativeEventSink,
  type NativeObserverBegin,
  validateManifest,
  type AdapterEvent,
  type AdapterManifest,
  type AdapterResult,
  type AdapterSession,
  type AgentAdapter,
} from "./contracts.js";
import { MemorySessionStore, startSessionId, type SessionStore } from "./generic.js";

const execFileAsync = promisify(execFile);

export interface CodexProfileConfig {
  id: string;
  alias: string;
  codexHome: string;
  executable?: string;
  model?: string;
}

export interface CodexDiscoveryResult {
  executable: string;
  version?: string;
  authenticated: boolean;
  profile: { id: string; alias: string };
  diagnostic?: string;
}

export type NormalizedCodexEvent =
  | { type: "activity"; summary: string }
  | { type: "usage"; summary: string;observedAt?:string; snapshot?:{revision:number;complete:boolean}; tokens: { input: number; output: number; cachedInput?: number;reasoningOutput?:number } }
  | { type: "waiting"; reason: string }
  | { type: "resource";observedAt?:string; state: "AVAILABLE"|"RATE_LIMITED" | "QUOTA_EXHAUSTED" | "AUTH_ERROR" | "PROVIDER_DOWN" | "UNKNOWN"; reason: string; resetsAt?: string; source: "event" | "error"|"probe"; confidence: "high" | "medium" | "low" }
  | { type: "failure"; reason: string };

export const codexManifest: AdapterManifest = {
  apiVersion: 1,
  id: "codex",
  displayName: "Codex",
  platforms: ["darwin", "linux", "win32"],
  configSchema: {
    type: "object",
    additionalProperties: false,
    required: ["id", "alias", "codexHome"],
    properties: {
      id: { type: "string", minLength: 1, pattern: "^[a-z0-9][a-z0-9._-]*$" },
      alias: { type: "string", minLength: 1 },
      codexHome: { type: "string", minLength: 1 },
      runnerId: { type: "string", minLength: 1, default: "local" },
      enabled: { type: "boolean", default: true, title: "Enable task dispatch" },
      executable: { type: "string", minLength: 1, default: "codex" },
      model: { type: "string", minLength: 1 },
    },
  },
  uiSchema: {},
  secretFields: [],
  probes: [
    { id: "codex-version", kind: "command", description: "Read Codex CLI version", timeoutMs: 3_000 },
    { id: "codex-auth", kind: "auth", description: "Check Codex login for this isolated CODEX_HOME", timeoutMs: 5_000 },
  ],
  backends: [{ id: "codex-exec-json", kind: "headless-cli", priority: 1, capabilities: ["code", "git", "start", "resume", "send", "status", "cancel", "result", "usage", "artifacts"] }],
  capabilities: { pause: false, resume: true, usage: true, diagnostics: true },
};

export interface CodexTurnResult {
  state: "completed" | "cancelled" | "failed" | "waiting";
  summary: string;
  providerSessionId?: string;
  events: NormalizedCodexEvent[];
}

export interface CodexTurn {
  readonly processId?: number | undefined;
  ready?():Promise<void>;
  cancel(): Promise<void>;
  status(): "running" | "completed";
  result(): Promise<CodexTurnResult>;
  events?():NormalizedCodexEvent[];
  snapshot?():Pick<CodexTurnResult,"events"|"providerSessionId">;
}

export interface CodexStartInput {
  executable:string;codexHome:string;workspacePath:string;prompt:string;model?:string;reasoningEffort?:string;providerSessionId?:string;commandId?:string;
  executionRef?:ExecutionContextRef;
  executionSelection?:ExecutionSelection;
  ownerInvocation?:CodexOwnerInvocation;
  beforePrompt?:()=>void;
  onPromptAccepted?:(receipt:{nativeSessionId:string;nativeTurnId:string;model:string;reasoningEffort?:string})=>void;
  onBinding?:(binding:NativeBinding)=>Promise<void>;
  onNativeEvent?:(fact:NativeTurnFact)=>void|Promise<void>;
}
export interface CodexBackend {
  readonly backendId?:"codex-exec-json"|"codex-app-server";
  readonly interaction?:NativeInteractionPort;
  hasActiveOperations?():boolean;
  diagnostics?(nativeSessionId:string):Record<string,unknown>;
  setNativeRequestSink?(sink:(event:NativeRequestEvent)=>void):void;
  start(input:CodexStartInput):CodexTurn;
}

export class CodexCliBackend implements CodexBackend {
  constructor(private readonly options: { watchParentExit?: boolean; receiptDataDirectory?: string } = {}) {}

  start(input: CodexStartInput): CodexTurn {
    const common = ["--json", "--skip-git-repo-check"];
    const model = input.model ? ["--model", input.model] : [];
    const effort = input.reasoningEffort ? ["-c",`model_reasoning_effort=${JSON.stringify(input.reasoningEffort)}`] : [];
    const args = input.providerSessionId
      ? ["exec", "resume", ...common, ...model, ...effort, input.providerSessionId, input.prompt]
      : ["exec", ...common, "--sandbox", "workspace-write", ...model, ...effort, "--cd", input.workspacePath, input.prompt];
    const request = { executable: input.executable, codexHome: input.codexHome, workspacePath: input.workspacePath, args };
    if (!this.options.watchParentExit) return spawnDirectCodexCliTurn(request);
    const stopReceipt = this.options.receiptDataDirectory && input.ownerInvocation
      ? prepareCodexStopReceipt(this.options.receiptDataDirectory, input.ownerInvocation) : undefined;
    return new SupervisedCodexTurn({ ...request, ...(stopReceipt ? { stopReceipt } : {}) }, input.beforePrompt);
  }
}

function ownerInvocation(session: AdapterSession): CodexOwnerInvocation | undefined {
  const { turnId, runId, id, profileId, execution } = session;
  if (turnId && profileId && execution?.leaseId) return {
    invocationId: turnId, runId, sessionId: id, profileId,
    execution: { generation: execution.generation, attempt: execution.attempt, leaseId: execution.leaseId },
  };
}

/** Direct child handle, used inside the isolated CLI owner and by standalone adapters. */
export function spawnDirectCodexCliTurn(
  input: CliLaunch,
  onEvent?: (event: NormalizedCodexEvent) => void,
  onProviderSession?: (id: string) => void,
): SpawnedCodexTurn {
  return new SpawnedCodexTurn(spawn(input.executable, input.args, {
    cwd: input.workspacePath,
    shell: false,
    detached: process.platform !== "win32",
    stdio: ["ignore", "pipe", "pipe"],
    env: childExecutionEnvironment(process.env, { PWD: input.workspacePath, CODEX_HOME: input.codexHome }),
  }), onEvent, onProviderSession);
}

const isOwnedCliTurn = (turn: CodexTurn | undefined): turn is SpawnedCodexTurn | SupervisedCodexTurn =>
  turn instanceof SpawnedCodexTurn || turn instanceof SupervisedCodexTurn;

class SpawnedCodexTurn implements CodexTurn {
  get processId(): number | undefined { return this.child.pid; }
  private completed = false;
  private drainedAt?:string;
  drainProof():{producer:"owned-process-group";completedAt:string}|undefined {const status=this.ownership.treeStatus();return this.drainedAt&&status.state==="empty"&&status.scope==="owned-process-group"?{producer:"owned-process-group",completedAt:this.drainedAt}:undefined;}
  private cancelled = false;
  private cancellation?:Promise<void>;
  private readonly outcome: Promise<CodexTurnResult>;
  private readonly normalExit:Promise<boolean>;
  private readonly ownership:OwnedProcessGroup;
  private readonly retainedEvents:NormalizedCodexEvent[]=[];
  private readonly criticalEvents=new Map<string,NormalizedCodexEvent>();
  private record(event:NormalizedCodexEvent):void{this.retainedEvents.push(event);if(this.retainedEvents.length>256)this.retainedEvents.shift();if(event.type!=="activity")this.criticalEvents.set(event.type,event);this.onEvent?.(event);}
  events():NormalizedCodexEvent[]{const events=[...this.retainedEvents];for(const event of this.criticalEvents.values())if(!events.includes(event))events.push(event);while(events.length>256)events.splice(Math.max(0,events.findIndex(event=>event.type==="activity")),1);return structuredClone(events);}

  constructor(
    private readonly child: ChildProcess,
    private readonly onEvent?: (event: NormalizedCodexEvent) => void,
    onProviderSession?: (id: string) => void,
  ) {
    this.ownership=new OwnedProcessGroup(child);
    this.normalExit=new Promise(resolve=>{
      child.once("exit",(code,signal)=>resolve(signal===null&&(code===0||code===1)));
      child.once("error",()=>resolve(false));
    });
    let stdout = "";
    let stderr = "";
    let providerSessionId: string | undefined;
    let completedTurn=false;
    let failedTurn=false;
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout = (stdout + chunk.toString("utf8")).slice(-131_072);
      const lines = stdout.split("\n");
      const tail = lines.pop() ?? "";
      stdout = tail;
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const event = JSON.parse(line) as Record<string, unknown>;
          if (event.type === "thread.started" && typeof event.thread_id === "string") {
            if (providerSessionId === undefined) onProviderSession?.(event.thread_id);
            providerSessionId = event.thread_id;
          }
          if(event.type==="turn.completed")completedTurn=true;
          if(event.type==="turn.failed"||event.type==="error")failedTurn=true;
          const normalized = normalizeCodexEvent(event);
          if (normalized)this.record(normalized.type==="usage"||normalized.type==="resource"?{...normalized,observedAt:new Date().toISOString()}:normalized);
        } catch {
          this.record({ type: "activity", summary: line.slice(0, 500) });
        }
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString("utf8")).slice(-16_384); });
    this.outcome = new Promise((resolve,reject) => {
      child.on("error", (error) => {
        stderr = error.message;
      });
      child.on("close", (code) => {void (async()=>{
        await this.ownership.stop();
        this.drainedAt=new Date().toISOString();
        this.completed = true;
        const normalized = code===0 ? undefined : normalizeCodexError(stderr);
        if (normalized)this.record(normalized.type==="resource"?{...normalized,observedAt:new Date().toISOString()}:normalized);
        const events=this.events();
        const last = events.findLast(e=>e.type==="failure"||e.type==="activity");
        const waiting = events.findLast((event) => event.type === "waiting");
        resolve({
          state: this.cancelled ? "cancelled" : waiting ? "waiting" : code === 0 && completedTurn && !failedTurn && providerSessionId ? "completed" : "failed",
          summary: last?.type === "failure" ? last.reason : last?.type === "activity" ? last.summary : waiting?.reason ?? (code === 0 ? "Codex completed" : stderr.slice(0, 500) || "Codex failed"),
          ...(providerSessionId ? { providerSessionId } : {}),
          events,
        });
      })().catch(reject);});
    });
    void this.outcome.catch(()=>undefined);
  }

  cancel(): Promise<void> {
    if(this.cancellation)return this.cancellation;
    if(this.completed)return Promise.resolve();
    this.cancelled = true;
    return this.cancellation=this.cancelOwnedTurn();
  }
  private async cancelOwnedTurn():Promise<void> {
    if(process.platform==="win32"){
      await this.ownership.stop();
      await this.outcome;
      return;
    }
    // Codex translates SIGINT into a turn interrupt and can clean up its own tool groups.
    const unconfirmed=()=>new AdapterContractError(
      "CANCELLATION_UNCONFIRMED","Codex did not confirm an orderly interrupt; inspect the original execution before continuing",
    );
    if(!this.child.kill("SIGINT")||!await this.waitForCancellation(this.normalExit,5000)){
      await this.ownership.stop();
      throw unconfirmed();
    }
    const result=await this.waitForCancellation(this.outcome,4500);
    if(!result?.providerSessionId)throw unconfirmed();
  }
  private async waitForCancellation<T>(work:Promise<T>,milliseconds:number):Promise<T|undefined> {
    const deadline=new AbortController();
    try{return await Promise.race([work,delay(milliseconds,undefined,{signal:deadline.signal,ref:false})]);}
    finally{deadline.abort();}
  }
  status(): "running" | "completed" { return this.completed ? "completed" : "running"; }
  async result(): Promise<CodexTurnResult> { return this.outcome; }
}

export class CodexAdapter implements AgentAdapter {
  readonly supportsExecutionSelection = true;
  readonly manifest:AdapterManifest;
  private readonly backendId:"codex-exec-json"|"codex-app-server";
  private readonly nativeEvents:NativeBindingEvents;
  get supportsExecutionRef():boolean{return this.backendId==="codex-app-server";}
  readonly interaction?:NativeInteractionPort;
  private readonly turns = new Map<string, CodexTurn>();
  private readonly usageResults=new WeakMap<object,PassiveTurnResult<CodexTurnResult>>();
  private pending = 0;
  private readonly sending = new Set<string>();
  private readonly cancelled=new Set<string>();
  private cliShutdown?: Promise<void>;

  hasActiveOperations(): boolean { return this.pending > 0 || this.sending.size > 0 || this.backend.hasActiveOperations?.()===true || [...this.turns.values()].some((turn) => turn.status() === "running"); }

  stopOwnedCliTurns(): Promise<void> {
    if (this.supportsExecutionRef) return Promise.resolve();
    return this.cliShutdown ??= this.drainOwnedCliTurns();
  }

  private async drainOwnedCliTurns(): Promise<void> {
    const stops: Promise<void>[] = [];
    for (const [sessionId, turn] of this.turns) {
      if (!isOwnedCliTurn(turn)) continue;
      const wasRunning = turn.status() === "running";
      stops.push((async () => {
        // Existing stop uncertainty survives a later close of the CLI's own process.
        await turn.cancel();
        if (!wasRunning) return;
        const session = this.require(sessionId);
        const result = await turn.result();
        assertSessionModelBinding(this.store.load(sessionId), session, result.providerSessionId);
        this.recordOwnedCompletion(session, turn, result);
      })());
    }
    const failures = (await Promise.allSettled(stops)).filter(result => result.status === "rejected");
    if (failures.length) throw new AggregateError(failures.map(result => result.reason), "Owned Codex CLI shutdown could not be confirmed");
  }

  private assertCliAdmission(): void {
    if (this.cliShutdown) throw new AdapterContractError("CODEX_CLI_SHUTTING_DOWN", "The Controller is stopping local Codex execution");
  }

  private async awaitCliLaunch(sessionId: string, turn: SupervisedCodexTurn): Promise<void> {
    try { await turn.ready(); }
    catch (error) {
      if (error instanceof AdapterStartError && error.creationOutcome === "not-created") {
        this.turns.delete(sessionId);
        this.update(sessionId, { state: "FAILED" });
      }
      throw error;
    }
  }

  constructor(
    readonly profile: CodexProfileConfig,
    private readonly backend: CodexBackend = new CodexCliBackend(),
    private readonly store: SessionStore = new MemorySessionStore(),
    private readonly catalogRequest?: (input:CodexReadRequest)=>Promise<unknown>,
  ) {
    this.backendId=backend.backendId??"codex-exec-json";this.nativeEvents=new NativeBindingEvents(store);
    if(backend.interaction)this.interaction=backend.interaction;
    this.manifest=validateManifest(this.supportsExecutionRef?{...codexManifest,backends:[{id:this.backendId,kind:"daemon",priority:1,capabilities:["code","git","start","status","result","usage","diagnostics"]}],capabilities:{...codexManifest.capabilities,resume:false}}:codexManifest);
  }

  setNativeEventSink(sink:NativeEventSink,onBegin:NativeObserverBegin):void{this.nativeEvents.setSink(sink,onBegin);}

  legacyInvocationDefaults():{backendId:string;model?:string}{return {backendId:this.backendId,...(this.profile.model?{model:this.profile.model}:{})};}

  modelCatalog(context:ModelCatalogContext & {workspacePath:string;signal?:AbortSignal}):Promise<AccountModelCatalog> {
    return readCodexCatalog({profile:this.profile,context,backendId:this.backendId,workspacePath:context.workspacePath,...(context.signal?{signal:context.signal}:{}),...(this.catalogRequest?{request:this.catalogRequest}:{})});
  }
  accountQuota(signal?:AbortSignal){return readCodexQuota({profile:this.profile,...(signal?{signal}:{}),...(this.catalogRequest?{request:this.catalogRequest}:{})});}
  async start(input: AdapterStartInput): Promise<AdapterSession> {
    this.assertCliAdmission();
    this.pending++;
    let invoked=false;
    try{
    const request=captureAdapterStartInput(input);
    const backendId=this.backendId;
    if(request.backendId!==undefined&&request.backendId!==backendId)throw new AdapterContractError("BACKEND_MISMATCH","Requested backend differs from the owning Codex adapter");
    const selection=freezeExecutionSelection(request.executionSelection,{profileId:this.profile.id,providerId:this.manifest.id,backendId,selection:true,reasoning:true});
    if(this.supportsExecutionRef){try{
      this.nativeEvents.assertAvailable();
      if(!request.sessionId||!request.execution||!isExecutionContextRef(request.executionRef)||request.executionRef.kind!=="managed-worktree"||!selection||typeof request.beforeCreate!=="function"||typeof request.beforeSend!=="function")throw new AdapterContractError("CODEX_START_INVALID","Native startup requires reserved execution and synchronous admission");
      if(Object.hasOwn(request,"modelSelection")||Object.hasOwn(request,"legacyModel"))throw new AdapterContractError("MODEL_LEGACY_REVIEW_REQUIRED","Native startup requires one canonical selection");
      const checked=validateExecutionBinding({profileId:this.profile.id,providerId:this.manifest.id,backendId,runnerId:request.executionRef.runnerId,executionRef:request.executionRef},selection,{repositoryId:request.executionRef.repositoryId,baseRevision:request.executionRef.baseRevision});
      if(!checked.valid)throw new AdapterContractError(checked.code,"Native startup context changed");
      assertAdapterWriteAdmission(request.beforeCreate);assertAdapterWriteAdmission(request.beforeSend);
    }catch(error){throw startPreparationFailure(error);}}
    const now = new Date().toISOString();
    const session: AdapterSession = {
      id: startSessionId(this.store,request.sessionId),
      runId: request.runId,
      ...(request.execution?{execution:request.execution}:{}),
      backendId,
      workspacePath: request.workspacePath,
      state: "STARTING",
      profileId: this.profile.id,
      ...(request.executionRef?{executionRef:request.executionRef}:{}),
      ...(selection?{executionSelection:selection}:{legacyModel:{...(this.profile.model?{id:this.profile.model}:{})}}),
      createdAt: now,
      updatedAt: now,
      turnId:randomUUID(),turnStartedAt:now,
    };
    this.store.save(session);
    assertSessionModelBinding(this.store.load(session.id),session);
    const model=sessionModel(session);
    const observer=this.supportsExecutionRef?this.nativeEvents.begin(session.id):undefined;
    const nativeOptions=observer?this.nativeEvents.startOptions(session,observer,"codex",()=>{assertAdapterWriteAdmission(request.beforeCreate);assertAdapterWriteAdmission(request.beforeSend);},"codex-thread"):undefined;
    try{assertAdapterWriteAdmission(request.beforeSend);}
    catch(error){this.update(session.id,{state:"FAILED"});throw new AdapterStartError("not-created",(error as AdapterContractError).code,"Native creation admission rejected before Codex invocation");}
    const invocation=this.backend instanceof CodexCliBackend?ownerInvocation(session):undefined;
    const backendInput:CodexStartInput={
      executable: this.profile.executable ?? "codex",
      codexHome: this.profile.codexHome,
      workspacePath: request.workspacePath,
      ...(typeof session.executionSelection?.nativeParameters.reasoningEffort==="string" ? {reasoningEffort:session.executionSelection.nativeParameters.reasoningEffort}:{}),
      prompt: request.prompt ?? "Inspect the task context and report readiness.",
      ...(invocation?{ownerInvocation:invocation}:{}),
      ...(model?{model}:{}),
      ...(nativeOptions&&observer?{...nativeOptions,onNativeEvent:observer,executionRef:session.executionRef!,executionSelection:selection!,commandId:this.require(session.id).nativeInvocationId!,
        onPromptAccepted:receipt=>{
          nativeOptions.beforeObserve();
          const current=this.require(session.id);
          if(current.providerSessionId!==receipt.nativeSessionId||current.turnId!==session.turnId||!receipt.nativeTurnId||current.modelInvocationId!==undefined)throw new AdapterContractError("MODEL_INVOCATION_UNKNOWN","Native prompt receipt does not own this invocation");
          recordModelInvocation(this.store,current,"start",{id:receipt.model,options:receipt.reasoningEffort?{reasoningEffort:receipt.reasoningEffort}:{}});
          this.store.save(current);
        },
      }:{}),
      ...(this.backend instanceof CodexCliBackend ? { beforePrompt: () => { this.assertCliAdmission(); assertAdapterWriteAdmission(request.beforeSend); } } : {}),
    };
    let turn:CodexTurn;
    try{invoked=true;turn=this.backend.start(backendInput);}catch(error){throw localStartFailure(error);}
    this.turns.set(session.id, turn);
    if(observer){
      if(!turn.ready)throw new AdapterStartError("unknown","NATIVE_READINESS_UNAVAILABLE","Native readiness requires reconciliation");
      await turn.ready();nativeOptions!.beforePrompt();
      if(turn.status()==="completed")return this.finishCurrentTurn(session.id);
      return this.update(session.id,{state:"RUNNING"});
    }
    if (turn instanceof SupervisedCodexTurn) await this.awaitCliLaunch(session.id, turn);
    session.state = "RUNNING";
    if (turn.processId !== undefined) session.processId = turn.processId;
    try { recordModelInvocation(this.store,session,"start",{id:model??null,options:typeof session.executionSelection?.nativeParameters.reasoningEffort==="string"?{reasoningEffort:session.executionSelection.nativeParameters.reasoningEffort}:{}});this.store.save(session); } catch (error) { await turn.cancel(); throw error; }
    if (turn instanceof SupervisedCodexTurn) {
      void turn.providerSessionIdentity().then(providerSessionId => {
        if (!providerSessionId || this.turns.get(session.id) !== turn) return;
        const current = this.store.load(session.id);
        if (!current || current.state !== "RUNNING" || current.turnId !== session.turnId
          || current.modelInvocationId !== session.modelInvocationId || current.providerSessionId !== undefined) return;
        assertSessionModelBinding(current, session, providerSessionId);
        this.store.save({...current,providerSessionId,updatedAt:new Date().toISOString()});
      }).catch(() => undefined);
    }
    return structuredClone(session);
    }catch(error){if(this.supportsExecutionRef&&!invoked)throw startPreparationFailure(error);throw error;}
    finally{this.pending--;}
  }

  async send(sessionId: string, message: string, beforeSend?:()=>void): Promise<AdapterEvent> {
    if(this.supportsExecutionRef)throw new AdapterContractError("UNSUPPORTED_CAPABILITY","Native continuation requires the qualified command path");
    this.assertCliAdmission();
    if (this.cancelled.has(sessionId)||this.require(sessionId).state === "CANCELLED") throw new AdapterContractError("SESSION_CANCELLED", "A cancelled Codex session cannot accept input");
    if(!this.turns.has(sessionId)&&["STARTING","RUNNING"].includes(this.require(sessionId).state))throw new AdapterContractError("SESSION_DETACHED","Inspect the original native process before continuing this session");
    if (this.sending.has(sessionId) || (this.require(sessionId).state === "RUNNING" && this.turns.get(sessionId)?.status() === "running")) throw new AdapterContractError("SESSION_BUSY", "Wait for the active Codex turn before sending another message");
    this.sending.add(sessionId);
    try {
    const expected=structuredClone(this.require(sessionId));
    const session = await this.finishCurrentTurn(sessionId);
    this.assertCliAdmission();
    assertSessionModelBinding(this.store.load(sessionId),expected);
    freezeExecutionSelection(session.executionSelection,{profileId:this.profile.id,providerId:this.manifest.id,backendId:"codex-exec-json",selection:true,reasoning:true});
    if (this.cancelled.has(sessionId)||this.require(sessionId).state === "CANCELLED") throw new AdapterContractError("SESSION_CANCELLED", "A cancelled Codex session cannot accept input");
    if (!session.providerSessionId) throw new AdapterContractError("SESSION_NOT_RESUMABLE", "Codex did not return a provider session id");
    const model=sessionModel(session);
    assertAdapterWriteAdmission(beforeSend);
    const turnStartedAt=new Date().toISOString();
    const pending: AdapterSession = { ...session, state: "STARTING",turnId:randomUUID(),turnStartedAt,updatedAt:turnStartedAt };
    this.store.save(pending);
    const invocation=this.backend instanceof CodexCliBackend?ownerInvocation(pending):undefined;
    assertAdapterWriteAdmission(beforeSend);
    const turn = this.backend.start({
      executable: this.profile.executable ?? "codex",
      codexHome: this.profile.codexHome,
      workspacePath: session.workspacePath,
      ...(typeof session.executionSelection?.nativeParameters.reasoningEffort==="string" ? {reasoningEffort:session.executionSelection.nativeParameters.reasoningEffort}:{}),
      prompt: message,
      providerSessionId: session.providerSessionId,
      ...(invocation?{ownerInvocation:invocation}:{}),
      ...(model?{model}:{}),
      ...(this.backend instanceof CodexCliBackend ? { beforePrompt: () => { this.assertCliAdmission(); assertAdapterWriteAdmission(beforeSend); } } : {}),
    });
    this.turns.set(sessionId, turn);
    if (turn instanceof SupervisedCodexTurn) await this.awaitCliLaunch(sessionId, turn);
    const persisted = { ...this.require(sessionId) }; delete persisted.processId;
    try { recordModelInvocation(this.store,persisted,"input",{id:model??null,options:typeof session.executionSelection?.nativeParameters.reasoningEffort==="string"?{reasoningEffort:session.executionSelection.nativeParameters.reasoningEffort}:{}});this.store.save({ ...persisted, state: "RUNNING", ...(turn.processId !== undefined ? { processId: turn.processId } : {}), updatedAt: new Date().toISOString() }); }
    catch (error) { await turn.cancel(); throw error; }
    return { type: "session.message", sessionId, occurredAt: new Date().toISOString(), data: { acceptedCharacters: message.length } };
    } finally { this.sending.delete(sessionId); }
  }
  async pause(): Promise<AdapterSession> { throw new AdapterContractError("UNSUPPORTED_CAPABILITY", "Codex exec does not support pausing a live turn"); }
  async resume(sessionId: string, beforeSend?:()=>void): Promise<AdapterSession> {
    await this.send(sessionId, "Continue from the existing task context.",beforeSend);
    return this.status(sessionId);
  }
  async cancel(sessionId: string, beforeSend?:()=>void): Promise<AdapterSession> {
    if(this.supportsExecutionRef)throw new AdapterContractError("CODEX_NATIVE_STOP_UNQUALIFIED","Native stop requires the qualified command path");
    this.pending++;
    try {
      const session=this.require(sessionId);
      const turn = this.turns.get(sessionId);
      if(!turn&&["STARTING","RUNNING"].includes(session.state))throw new AdapterContractError("SESSION_DETACHED","Native termination cannot be confirmed without owned process handles");
      assertAdapterWriteAdmission(beforeSend);
      this.cancelled.add(sessionId);
      if (turn) await turn.cancel();
      if(isOwnedCliTurn(turn)){
        const result=await turn.result();assertSessionModelBinding(this.store.load(sessionId),session,result.providerSessionId);this.recordOwnedCompletion(session,turn,result);
        return this.update(sessionId,{state:"CANCELLED",...(result.providerSessionId?{providerSessionId:result.providerSessionId}:{})});
      }
      return this.update(sessionId, { state: "CANCELLED" });
    } finally { this.pending--; }
  }
  async status(sessionId: string): Promise<AdapterSession> {
    const session = this.require(sessionId);
    const turn = this.turns.get(sessionId);
    if (!turn || turn.status() === "running") return structuredClone(session);
    return this.finishCurrentTurn(sessionId);
  }
  async result(sessionId: string): Promise<AdapterResult> {
    const session = await this.finishCurrentTurn(sessionId);
    const result = await this.turns.get(sessionId)?.result();
    return { sessionId, state: session.state, summary: result?.summary ?? `Codex session ${session.state.toLowerCase()}`, artifacts: [] };
  }
  async usage(sessionId: string): Promise<Record<string, unknown>> {
    const session=this.require(sessionId),turn=this.turns.get(sessionId);
    const snapshot=await readReadyTurnResult(turn,this.usageResults,!turn?.events);
    if(snapshot?.status==="failed")return usageSnapshotUnavailable();
    const result=snapshot?.value;let events:NormalizedCodexEvent[];
    try{events=turn?.events?.()??result?.events??[];}catch{return usageSnapshotUnavailable();}
    const resource=events.findLast(event=>event.type==="resource"),usage=events.findLast(event=>event.type==="usage"),tokens=usage?.tokens;
    const observedAt=usage?.observedAt??session.turnStartedAt??session.createdAt;
    const revision=usage?.snapshot;
    const observation:UsageObservationV1|undefined=tokens&&session.turnId?{
      version:1,eventId:revision?`${session.turnId}:usage:${revision.revision}`:`${session.turnId}:usage`,
      profileId:this.profile.id,runId:session.runId,sessionId:session.id,turnId:session.turnId,
      ...(revision&&session.providerSessionId?{nativeSessionId:session.providerSessionId}:{}),
      ...(revision&&session.execution?{generation:session.execution.generation,attempt:session.execution.attempt}:{}),
      scope:"turn",mode:"snapshot",observedAt,collectedAt:observedAt,source:"native-event",completeness:revision?.complete===false?"partial":"complete",
      metrics:[
        {name:"input",value:String(tokens.input),unit:"tokens"},{name:"output",value:String(tokens.output),unit:"tokens"},
        ...(tokens.cachedInput!==undefined?[{name:"cachedInput",value:String(tokens.cachedInput),unit:"tokens",includedIn:"input"}]:[]),
        ...(tokens.reasoningOutput!==undefined?[{name:"reasoningOutput",value:String(tokens.reasoningOutput),unit:"tokens",includedIn:"output"}]:[]),
      ],
    }:undefined;
    return { ...(resource ?? (result?.state==="completed" ? {state:"AVAILABLE",source:"event",confidence:"medium",reason:"Native turn completed; remaining quota was not reported"} : { state: "UNKNOWN", source: "event", confidence: "low" })),checkedAt:resource?.observedAt??(resource?.source==="probe"?snapshot?.observedAt??observedAt:observedAt), ...(tokens&&revision?.complete!==false ? { tokens, tokenScope: "latest-turn" } : {}),...(observation?{observations:[observation]}:{}) };
  }
  async usageObservations(sessionId:string):Promise<UsageObservationV1[]>{
    return (await this.usage(sessionId)).observations as UsageObservationV1[]??[];
  }
  async diagnostics(sessionId: string): Promise<Record<string, unknown>> {
    const session = this.require(sessionId);
    return { sessionId, profileId: session.profileId, alias: this.profile.alias, attached: this.turns.has(sessionId), resumable: !this.supportsExecutionRef&&Boolean(session.providerSessionId),...(session.providerSessionId?this.backend.diagnostics?.(session.providerSessionId):{}) };
  }

  private async finishCurrentTurn(sessionId: string): Promise<AdapterSession> {
    const session = this.require(sessionId);
    const turn = this.turns.get(sessionId);
    if (!turn || session.state === "CANCELLED") return structuredClone(session);
    const result = await turn.result();
    // Service shutdown interrupts the process while startup recovery retains the run.
    if (this.cliShutdown) return structuredClone(this.require(sessionId));
    rememberTurnResult(this.usageResults,turn,result);
    assertSessionModelBinding(this.store.load(sessionId),session,result.providerSessionId);
    if (this.cancelled.has(sessionId)||this.require(sessionId).state === "CANCELLED") return structuredClone(this.require(sessionId));
    this.recordOwnedCompletion(session,turn,result);
    return this.update(sessionId, {
      state: result.state === "completed" ? "COMPLETED" : result.state === "cancelled" ? "CANCELLED" : result.state === "waiting" ? "PAUSED" : "FAILED",
      executionResource:turnExecutionResource(result.events,result.state,new Date().toISOString()),
      ...(result.providerSessionId ? { providerSessionId: result.providerSessionId } : {}),
    });
  }
  private recordOwnedCompletion(session:AdapterSession,turn:CodexTurn,result:CodexTurnResult):void {
    const drain=isOwnedCliTurn(turn)?turn.drainProof():undefined;
    if(drain&&session.modelInvocationId&&session.profileId&&result.providerSessionId&&session.execution?.leaseId){
      this.store.recordTurnCompletion?.({version:1,invocationId:session.modelInvocationId,sessionId:session.id,runId:session.runId,profileId:session.profileId,backendId:session.backendId,providerSessionId:result.providerSessionId,outcome:result.state,...drain,execution:{generation:session.execution.generation,attempt:session.execution.attempt,leaseId:session.execution.leaseId}});
    }
  }
  private require(id: string): AdapterSession {
    const session = this.store.load(id);
    if (!session || session.profileId !== this.profile.id) throw new AdapterContractError("SESSION_NOT_FOUND", `Unknown session ${id}`);
    return session;
  }
  private update(id: string, changes: Partial<AdapterSession>): AdapterSession {
    const updated = { ...this.require(id), ...changes, updatedAt: new Date().toISOString() };
    this.store.save(updated);
    return structuredClone(updated);
  }
}

export async function probeCodexProfile(profile: CodexProfileConfig,context:{workspacePath?:string}={}): Promise<CodexDiscoveryResult> {
  const executable = profile.executable ?? "codex";
  const environment = childExecutionEnvironment(process.env, { CODEX_HOME: profile.codexHome,...(context.workspacePath?{PWD:context.workspacePath}:{}) });
  let version: string | undefined;
  try { version = (await execFileAsync(executable, ["--version"], { env: environment,...(context.workspacePath?{cwd:context.workspacePath}:{}), timeout: 3_000 })).stdout.trim(); }
  catch (error) { return { executable, authenticated: false, profile: { id: profile.id, alias: profile.alias }, diagnostic: error instanceof Error ? error.message.slice(0, 240) : "Codex executable unavailable" }; }
  try {
    await execFileAsync(executable, ["login", "status"], { env: environment,...(context.workspacePath?{cwd:context.workspacePath}:{}), timeout: 5_000 });
    return { executable, version, authenticated: true, profile: { id: profile.id, alias: profile.alias } };
  } catch {
    return { executable, version, authenticated: false, profile: { id: profile.id, alias: profile.alias }, diagnostic: "Authentication is required for this profile" };
  }
}

export function normalizeCodexEvent(event: Record<string, unknown>): NormalizedCodexEvent | undefined {
  const type = String(event.type ?? "");
  if (type === "item.completed") {
    const item = event.item && typeof event.item === "object" ? event.item as Record<string, unknown> : undefined;
    const summary = item?.type === "agent_message" && typeof item.text === "string" ? item.text.slice(0, 2_000) : type;
    return { type: "activity", summary };
  }
  if (type === "turn.completed") {
    const usage = event.usage as Record<string, unknown> | undefined;
    if (usage && Number.isSafeInteger(usage.input_tokens) && Number.isSafeInteger(usage.output_tokens) && Number(usage.input_tokens) >= 0 && Number(usage.output_tokens) >= 0) {
      return { type: "usage", summary: type, tokens: { input: Number(usage.input_tokens), output: Number(usage.output_tokens), ...(Number.isSafeInteger(usage.cached_input_tokens) && Number(usage.cached_input_tokens) >= 0 && Number(usage.cached_input_tokens) <= Number(usage.input_tokens) ? { cachedInput: Number(usage.cached_input_tokens) } : {}) } };
    }
    return { type: "activity", summary: type };
  }
  if (type.includes("approval") || type.includes("input_required")) return { type: "waiting", reason: type };
  if (type.includes("rate_limit") || type.includes("quota")) {
    const exhausted = type.includes("quota") || event.remaining === 0;
    return {
      type: "resource",
      state: exhausted ? "QUOTA_EXHAUSTED" : "RATE_LIMITED",
      reason: type,
      ...(typeof event.resets_at === "string" ? { resetsAt: event.resets_at } : {}),
      source: "event",
      confidence: "high",
    };
  }
  if (type === "error" || type === "turn.failed") return normalizeCodexError(String(event.message ?? objectMessage(event.error) ?? type));
  return undefined;
}

export function normalizeCodexError(message: string): NormalizedCodexEvent | undefined {
  if (!message.trim()) return undefined;
  const lower = message.toLowerCase();
  if (lower.includes("quota") || lower.includes("usage limit")) return { type: "resource", state: "QUOTA_EXHAUSTED", reason: "Codex usage limit reached", source: "error", confidence: "medium" };
  if (lower.includes("429") || lower.includes("rate limit")) return { type: "resource", state: "RATE_LIMITED", reason: "Codex rate limited", source: "error", confidence: "medium" };
  if (lower.includes("auth") || lower.includes("login") || lower.includes("unauthorized")) return { type: "resource", state: "AUTH_ERROR", reason: "Codex authentication required", source: "error", confidence: "medium" };
  if (lower.includes("unavailable") || lower.includes("connection")) return { type: "resource", state: "PROVIDER_DOWN", reason: "Codex provider unavailable", source: "error", confidence: "medium" };
  return { type: "failure", reason: message.slice(0, 500) };
}

function objectMessage(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (value && typeof value === "object" && "message" in value && typeof (value as { message?: unknown }).message === "string") return (value as { message: string }).message;
  return undefined;
}
