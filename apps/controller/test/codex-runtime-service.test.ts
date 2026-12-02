import {execFileSync} from "node:child_process";
import {existsSync,mkdirSync,mkdtempSync,realpathSync,renameSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach,expect,it,vi} from "vitest";
import {CodexAdapter,CodexAppServerBackend,codexAppServerProtocolVersion,normalizeCodexCatalog,readCodexQuota,type CodexAppServerScope,type CodexNativeAuthority,type CodexRpcTransport,type CodexRpcRequest,type AgentAdapter,type NativePendingRequest,type NativeRequestHandle,type NativeReadRequest,type CodexReadRequest} from "@dispatcher/adapters";
import type {Run,MutationFence,HistoryPage} from "@dispatcher/domain";
import {DispatcherDatabase,InteractionStore,type JsonValue} from "@dispatcher/persistence";
import {ControllerService} from "../src/service.js";
import {EncryptedLocalSecretStore} from "@dispatcher/config";
import {isReadableManagedCodexRun,isReadableManagedOpenCodeRun} from "../src/start-recovery.js";
import type {PiExecutionRuntime} from "../src/pi-runtime.js";
import {admitRhizaNative} from "./fixtures/rhiza-native-admission.js";
const fixtures:Array<{service:ControllerService;root:string;manualClose?:boolean}>=[];
const codexNativeReader=async(input:CodexReadRequest)=>{
 input.signal?.throwIfAborted();
 if(input.method!=="account/rateLimits/read")throw Error(`Unexpected fixture Codex read ${input.method}`);
 return {rateLimits:{limitId:"fixture",primary:{usedPercent:0,windowDurationMins:300}}};
};
afterEach(async()=>{for(const f of fixtures.splice(0)){if(!f.manualClose)await f.service.stop();rmSync(f.root,{recursive:true,force:true});}vi.useRealTimers();});
const json=(value:unknown):JsonValue=>JSON.parse(JSON.stringify(value)) as JsonValue;
function registry(service:ControllerService){return (service as unknown as {agentAdapters:Map<string,AgentAdapter>}).agentAdapters;}
async function fixture(options:{nativeReader?:(input:CodexReadRequest)=>Promise<unknown>;bindingGate?:()=>Promise<void>;initializeGate?:()=>Promise<void>;onThreadStart?:(params:Record<string,unknown>)=>void;onPrompt?:(scope:CodexAppServerScope)=>void;onTurnStart?:(scope:CodexAppServerScope,incoming:(request:CodexRpcRequest)=>void,turnId:string)=>void;nativeRequests?:boolean;nativeReads?:boolean}={}){
 const root=realpathSync(mkdtempSync(join(tmpdir(),"dispatcher-native-compose-"))),home=join(root,"home"),repo=join(root,"repo");mkdirSync(home);mkdirSync(repo);
 execFileSync("git",["init","--initial-branch=main",repo]);execFileSync("git",["-C",repo,"config","user.email","fixture@example.invalid"]);execFileSync("git",["-C",repo,"config","user.name","Fixture"]);writeFileSync(join(repo,"README.md"),"fixture\n");execFileSync("git",["-C",repo,"add","README.md"]);execFileSync("git",["-C",repo,"commit","-m","fixture"]);
 const ports:Array<{scope:CodexAppServerScope;port:CodexAppServerBackend;calls:string[];disconnect:ReturnType<typeof vi.fn>;incoming:(request:CodexRpcRequest)=>void}>=[];
 const factory=vi.fn((scope:CodexAppServerScope,authority?:CodexNativeAuthority)=>{
  const calls:string[]=[],disconnect=vi.fn(async()=>({version:1 as const,connection:"closed" as const,ownedRoot:"exited" as const,callbacks:"drained" as const,backgroundTools:"unknown" as const,nativeSessionDeleted:false as const}));let turn=0,requestListener:((request:CodexRpcRequest)=>void)|undefined;
  const thread=()=>({id:`native:${scope.executionRefId}`,sessionId:`native:${scope.executionRefId}`,cwd:scope.workspacePath,ephemeral:false,cliVersion:codexAppServerProtocolVersion,model:"test-model",modelProvider:"openai",reasoningEffort:null,source:"appServer",status:{type:options.nativeReads&&options.nativeRequests&&turn>0?"active":"idle"},turns:[]});
  const rpc:CodexRpcTransport={request:async(method,params)=>{calls.push(method);if(method==="initialize"){await options.initializeGate?.();return {codexHome:home};}if(method==="thread/start")options.onThreadStart?.(params);if(method==="thread/start"||method==="thread/resume")return {thread:thread(),cwd:scope.workspacePath,model:"test-model",modelProvider:"openai",reasoningEffort:null,approvalPolicy:"on-request",approvalsReviewer:"user",sandbox:{type:"workspaceWrite",writableRoots:[],networkAccess:false}};if(method==="turn/start"){options.onPrompt?.(scope);const id=`turn:${++turn}`;options.onTurnStart?.(scope,request=>requestListener?.(request),id);return {turn:{id,status:options.nativeRequests?"inProgress":"completed",items:[]}};}if(method==="thread/read")return {thread:thread()};if(method==="thread/turns/list")return {data:[],nextCursor:null};throw Error(method);},notify:()=>{},onNotification:()=>()=>{},onDisconnect:()=>()=>{},onRequest:listener=>{requestListener=listener;return()=>{requestListener=undefined;};},close:async()=>{},disconnectLocal:disconnect};
  const readEvidence={version:1 as const,support:"supported" as const,level:"runtime-verified" as const,scopeFingerprint:scope.scopeFingerprint,evidenceRef:"fixture-only",verifiedAt:new Date().toISOString()};
  const qualifiedScope:CodexAppServerScope=options.nativeRequests||options.nativeReads?{...scope,evidence:{...(options.nativeRequests?{nativeApproval:readEvidence}:{}),...(options.nativeReads?{durableIdentity:readEvidence,historyRead:readEvidence}: {})}}:scope;
  const port=new CodexAppServerBackend(qualifiedScope,async()=>rpc,authority);
  if(options.bindingGate){const start=port.start.bind(port);vi.spyOn(port,"start").mockImplementation(input=>start({...input,onBinding:async binding=>{await options.bindingGate!();await input.onBinding?.(binding);}}));}
  ports.push({scope,port,calls,disconnect,incoming:request=>requestListener?.(request)});return port;
 });
 const nativeReader=options.nativeReader??codexNativeReader;
 const service=new ControllerService({dataDirectory:join(root,"data"),ownerToken:"fixture-owner",secretStore:new EncryptedLocalSecretStore(join(root,"vault"),"synthetic-codex-runtime-master"),withRunner:true,codexNativeReader:nativeReader,codexAppServerFactory:factory,directoryPicker:async()=>repo});const holder:{service:ControllerService;root:string;manualClose?:boolean}={service,root};fixtures.push(holder);await service.start({listen:false});
 const config=structuredClone(service.configuration.current().config);config.agentProfiles=[{id:"p",alias:"P",provider:"codex",runnerId:"local",settings:{codexHome:home,executable:"/fixture/codex"},nativeInteraction:{mode:"compatible",backendId:"codex-app-server",executionLocation:"managed-worktree"}}];config.repositories=[{id:"repo",root:repo,defaultBaseRef:"main",scopePaths:[],verificationCommands:[]}];service.configuration.applyPlan(service.configuration.buildPlan(config,"owner","fixture").id,{confirmed:true});
 const create=async(id:string)=>{
  const w=await service.workspaces.create({repositoryId:"repo",taskId:id,runId:id,attempt:1,baseRef:"main",scopePaths:[]});
  const context=service["resolveProfileExecutionContext"]("p","repo","start");
  const run:Run={executionSelection:{version:1,mode:"legacy",source:"legacy-config",selectionType:"native-default",profileId:"p",runnerId:"local",providerId:"codex",backendId:"codex-app-server",nativeParameters:{},contextFingerprint:context.fingerprint,configRevision:context.configRevision,selectedAt:new Date().toISOString()},id,taskId:`task:${id}`,sessionId:`session:${id}`,profileId:"p",providerId:"codex",runnerId:"local",state:"ACTIVE",generation:1,attempt:1,leaseId:`lease:${id}`,leaseExpiresAt:"2100-01-01T00:00:00Z",taskRevision:1,contractRevision:1,worktree:w.path,executionRef:{version:1,id:`execution:${id}`,kind:"managed-worktree",runnerId:"local",repositoryId:"repo",workspaceId:id,pathRef:`workspace:${id}`,branch:w.branch,baseRevision:w.baseRevision}};
  service.database.saveEntity("run-contract",id,json({version:1,revision:1,goal:"Fixture",scope:["."],acceptanceCriteria:["done"],verification:[],constraints:[],delivery:{type:"none"},workspace:{repositoryId:"repo",baseCommit:w.baseRevision,baseRef:"main"}}));
  service.database.writeCanonicalTask(run.taskId,0,json({id:run.taskId,projectId:"local:repo",state:"RUNNING",currentRunId:id}),new Date().toISOString());service.database.saveEntity("run",id,json(run));service.database.saveEntity("session",run.sessionId,json({id:run.sessionId,profileId:"p",providerId:"codex",resumable:true,executionRef:run.executionRef,createdAt:new Date().toISOString(),updatedAt:new Date().toISOString()}));new InteractionStore(service.database).initializeControl({sessionId:run.sessionId,activeRunId:run.id,exclusion:"none",at:new Date().toISOString()});return run;
 };
 const start=(run:Run)=>registry(service).get("p")!.start({runId:run.id,sessionId:run.sessionId,workspacePath:run.worktree,backendId:"codex-app-server",prompt:"fixture",executionSelection:run.executionSelection,beforeCreate:()=>{},beforeSend:()=>{},executionRef:run.executionRef,execution:{generation:1,attempt:1,leaseId:run.leaseId}});
 return {service,holder,root,home,repo,ports,factory,create,start,nativeReader};
}
// Source a499d84 assertions use current reviewed publication and immutable selection contracts.
async function endFixtureRun(f:Awaited<ReturnType<typeof fixture>>,run:Run):Promise<void>{
 await registry(f.service).get("p")!.result(run.sessionId);
 const current=f.service.database.getEntity("run",run.id) as unknown as Run;f.service.database.saveEntity("run",run.id,json({...current,state:"FAILED",endedAt:new Date().toISOString()}));
 const task=f.service.database.getCanonicalTask(run.taskId)!;f.service.database.writeCanonicalTask(run.taskId,task.revision,json({...task.document as object,state:"FAILED"}));
}
async function publication(f:Awaited<ReturnType<typeof fixture>>,verificationArgs=["-e","process.exit(0)"]){
 const headers={authorization:"Bearer fixture-owner"},config=structuredClone(f.service.configuration.current().config);config.repositories[0]!.scopePaths=["."];config.repositories[0]!.verificationCommands=[{id:"verify",file:process.execPath,args:verificationArgs,required:true,timeoutMs:5000,outputLimitBytes:1024}];f.service.configuration.applyPlan(f.service.configuration.buildPlan(config,"owner","publication fixture").id,{confirmed:true});
 registry(f.service).get("p")!.modelCatalog=async context=>normalizeCodexCatalog({data:[{model:"test-model",displayName:"Test",isDefault:true,hidden:false,defaultReasoningEffort:"low",supportedReasoningEfforts:[{reasoningEffort:"low"}]}]},context,"fixture-catalog-context",new Date().toISOString(),"codex-app-server");
 const catalog=(await f.service.app.inject({url:"/api/agents/profiles/p/models?repositoryId=repo",headers})).json();
 const execution={catalogRevision:catalog.revision,contextFingerprint:catalog.contextFingerprint,selectionMode:"manual",selectionType:"explicit-model",profileId:"p",nativeModelId:"test-model",nativeParameters:{},allowUnconfirmedModelAccess:true};
 const preview=await f.service.app.inject({method:"POST",url:"/api/task-publications/preview",headers,payload:{schemaVersion:1,clientDraftId:"startup-publication",title:"Startup approval",description:"Write a local result",projectId:"local:repo",repositoryId:"repo",acceptanceCriteria:["Result exists"],scopePaths:["."],verificationCommandIds:["verify"],startMode:"create-only",execution,delivery:{type:"none"}}});expect(preview.statusCode,preview.body).toBe(200);
 const p=preview.json(),created=await f.service.app.inject({method:"POST",url:`/api/task-publications/${p.publicationId}/commit`,headers:{...headers,"idempotency-key":"startup-create"},payload:{revision:p.revision,reviewHash:p.confirmation.reviewHash,confirmation:{accepted:true}}});expect(created.statusCode,created.body).toBe(200);
 const task=f.service.database.getCanonicalTask(created.json().taskId)!;expect(task.document).toMatchObject({state:"READY"});
 const review=await f.service.app.inject({method:"POST",url:`/api/tasks/${created.json().taskId}/publications/preview`,headers,payload:{expectedRevision:task.revision,execution}});expect(review.statusCode,review.body).toBe(200);const r=review.json();expect(r.canCommit).toBe(true);
 return {headers,task,request:{method:"POST" as const,url:`/api/task-publications/${r.publicationId}/commit`,headers:{...headers,"idempotency-key":"startup-dispatch"},payload:{revision:r.revision,reviewHash:r.confirmation.reviewHash,confirmation:{accepted:true}}}};
}
function publishedRun(f:Awaited<ReturnType<typeof fixture>>,body:{runId:string}):Run{return f.service.database.getEntity("run",body.runId) as unknown as Run;}
it("isolates runtime-service quota reads with abort-aware fixture responses",async()=>{
 const f=await fixture(),reader=f.service.options.codexNativeReader;expect(reader).toBeTypeOf("function");
 const profile={id:"fixture",alias:"Fixture",codexHome:"/fixture"};expect(await readCodexQuota({profile,request:reader!})).toMatchObject({periods:[{id:"fixture:primary",unit:"percent",remaining:"100"}]});
 const reason=Error("fixture quota aborted");await expect(readCodexQuota({profile,request:reader!,signal:AbortSignal.abort(reason)})).rejects.toBe(reason);
 for(const method of ["account/read","model/list"] as const)await expect(reader!({executable:"/fixture/codex",codexHome:"/fixture",workspacePath:"/fixture",method,params:{}})).rejects.toThrow("Unexpected fixture Codex read");
});
it("refreshes a qualified live native summary without waiting for turn completion or sending input",async()=>{
 let pending=true;const reply=vi.fn();const f=await fixture({nativeReads:true,nativeRequests:true,onTurnStart:(scope,incoming,turnId)=>incoming({id:"read-backed-approval",method:"item/commandExecution/requestApproval",params:{threadId:`native:${scope.executionRefId}`,turnId,itemId:"read-backed-item",startedAtMs:Date.now()},isPending:()=>pending,respond:value=>{pending=false;reply(value);},cancel:()=>{pending=false;},reject:()=>{pending=false;}})}),p=await publication(f),started=await f.service.app.inject(p.request);expect(started.statusCode,started.body).toBe(200);const run=publishedRun(f,started.json());await vi.waitFor(()=>expect(f.service.database.listEntities("native-request")).toHaveLength(1));
 const response=await f.service.app.inject({url:`/api/runs/${run.id}`,headers:p.headers});expect(response.statusCode,response.body).toBe(200);expect(response.json()).toMatchObject({nativeSession:{identity:"bound",state:"running",freshness:"fresh"}});const store=new InteractionStore(f.service.database);expect(store.observation(run.sessionId)).toMatchObject({state:"running",pendingTools:"unknown",pendingApprovals:"unknown",read:{readability:"readable"}});expect(f.service.database.getEntity("native-event-checkpoint",run.sessionId)).toMatchObject({needsSnapshot:false,needsHistory:false});expect(f.ports[0]!.calls.filter(m=>m==="turn/start")).toHaveLength(1);expect(f.ports[0]!.calls.filter(m=>m==="thread/read").length).toBeGreaterThan(0);expect(f.ports[0]!.calls.filter(m=>m==="thread/turns/list")).toHaveLength(1);expect(f.ports[0]!.calls).not.toContain("thread/resume");expect(store.control(run.sessionId)).toMatchObject({state:"AUTOMATED",epoch:1});
 const record=f.service.database.listEntities<JsonValue>("native-request")[0] as {id:string},answer=await f.service.app.inject({method:"POST",url:`/api/agents/profiles/p/sessions/${run.sessionId}/requests/${record.id}/respond`,headers:p.headers,payload:{fence:f.service["nativeInteractions"].fenceFor(run,"read-backed-answer"),choice:{kind:"allow",optionId:"accept-once"}}});expect(answer.statusCode,answer.body).toBe(409);expect(answer.json().code).toBe("NATIVE_STATE_UNKNOWN");expect(f.service.database.getEntity("native-external-checkpoint",run.sessionId)).toMatchObject({decision:{kind:"unverified",code:"NATIVE_EXTERNAL_OBSERVATION_INCOMPLETE"}});expect(reply).not.toHaveBeenCalled();expect(pending).toBe(true);expect(f.ports[0]!.calls.filter(m=>m==="turn/start")).toHaveLength(1);
});
it("does not query or create a native host from a summary with unknown read qualification",async()=>{
 const f=await fixture({nativeRequests:true}),run=await f.create("unknown-read");await f.start(run);const leaf=f.ports[0]!,before=leaf.calls.length,readHandle=vi.spyOn(leaf.port,"readHandle");const response=await f.service.app.inject({url:`/api/runs/${run.id}`,headers:{authorization:"Bearer fixture-owner"}});expect(response.statusCode).toBe(200);expect(response.json().nativeSession.state).toBe("unknown");expect(readHandle).not.toHaveBeenCalled();expect(leaf.calls).toHaveLength(before);expect(new InteractionStore(f.service.database).observation(run.sessionId)).toBeUndefined();
});
it("preserves Run details when a qualified native read handle refuses its physical scope",async()=>{
 const f=await fixture({nativeReads:true,nativeRequests:true}),run=await f.create("read-handle-failure");await f.start(run);vi.spyOn(f.ports[0]!.port,"readHandle").mockImplementation(()=>{throw Error("secret=private-read-scope");});const response=await f.service.app.inject({url:`/api/runs/${run.id}`,headers:{authorization:"Bearer fixture-owner"}});expect(response.statusCode,response.body).toBe(200);expect(response.json()).toMatchObject({run:{id:run.id},nativeSession:null,nativeSessionError:{code:"NATIVE_SUMMARY_UNAVAILABLE"}});expect(response.json().contract).toEqual(f.service.database.getEntity("run-contract",run.id));expect(response.body).not.toContain("private-read-scope");expect(new InteractionStore(f.service.database).observation(run.sessionId)).toBeUndefined();
});
it.each([false,true])("keeps Run details readable after actual directory drift with qualification=%s",async nativeReads=>{
 const f=await fixture({nativeReads,nativeRequests:true}),run=await f.create("physical-read-drift");await f.start(run);const leaf=f.ports[0]!,before=leaf.calls.length,readHandle=vi.spyOn(leaf.port,"readHandle");renameSync(run.worktree!,`${run.worktree}.old`);const response=await f.service.app.inject({url:`/api/runs/${run.id}`,headers:{authorization:"Bearer fixture-owner"}});expect(response.statusCode,response.body).toBe(200);expect(response.json().run.id).toBe(run.id);expect(response.json().nativeSession.state).toBe("unknown");expect(leaf.port.capabilities().durableIdentity.support).toBe("unknown");expect(readHandle).not.toHaveBeenCalled();expect(leaf.calls).toHaveLength(before);expect(new InteractionStore(f.service.database).observation(run.sessionId)).toBeUndefined();
});
it("refreshes qualified native state in a bounded background cycle without waiting for the live turn",async()=>{
 const f=await fixture({nativeReads:true,nativeRequests:true}),run=await f.create("background-read");await f.start(run);await f.service.runBackgroundCycle();expect(new InteractionStore(f.service.database).observation(run.sessionId)).toMatchObject({state:"running"});expect(f.service.database.getEntity("run",run.id)).toMatchObject({state:"ACTIVE"});expect(f.ports[0]!.calls.filter(m=>m==="turn/start")).toHaveLength(1);expect(f.ports[0]!.calls).not.toContain("thread/resume");
});
it("aborts the qualified observation history context when its read deadline expires",async()=>{
 const f=await fixture({nativeReads:true,nativeRequests:true}),run=await f.create("history-cancel");await f.start(run);const leaf=f.ports[0]!,held=Promise.withResolvers<void>();let read:NativeReadRequest|undefined;
 const history=vi.spyOn(leaf.port,"history").mockImplementation(async(ref,_input,context)=>{read=context;await held.promise;return {version:1,nativeSessionId:ref.nativeSessionId,state:"available",range:"native-history",source:"fixture",completeness:"complete",entries:[]};});vi.useFakeTimers({toFake:["Date","setTimeout","clearTimeout"]});const response=f.service.app.inject({url:"/api/runs/"+run.id,headers:{authorization:"Bearer fixture-owner"}}).then(value=>value);
 try{await vi.waitFor(()=>expect(history).toHaveBeenCalledOnce());await vi.advanceTimersByTimeAsync(5_001);expect((await response).json().nativeSession.state).toBe("running");expect(read?.signal).toBeInstanceOf(AbortSignal);expect(read?.signal.aborted).toBe(true);const checkpoint=f.service.database.getEntity("native-event-checkpoint",run.sessionId);expect(checkpoint).toMatchObject({needsHistory:true});held.resolve();await vi.advanceTimersByTimeAsync(1);expect(f.service.database.getEntity("native-event-checkpoint",run.sessionId)).toEqual(checkpoint);expect(leaf.calls.filter(method=>method==="turn/start")).toHaveLength(1);}
 finally{held.resolve();await vi.advanceTimersByTimeAsync(5_001);await response;vi.useRealTimers();}
});
it.each(["task","control","generation","lease","adapter","closed"] as const)("does not publish a native observation after %s changes during the read",async drift=>{
 const f=await fixture({nativeReads:true,nativeRequests:true}),run=await f.create("read-drift");await f.start(run);const leaf=f.ports[0]!,history=leaf.port.history.bind(leaf.port);let releaseRead!:()=>void;const gate=new Promise<void>(resolve=>{releaseRead=resolve;});const reading=vi.spyOn(leaf.port,"history").mockImplementation(async(ref,input)=>{await gate;return history(ref,input);});const response=f.service.app.inject({url:`/api/runs/${run.id}`,headers:{authorization:"Bearer fixture-owner"}}).then(value=>value);
 try{await vi.waitFor(()=>expect(reading).toHaveBeenCalledOnce());
  if(drift==="task"){const task=f.service.database.getCanonicalTask<JsonValue>(run.taskId)!;f.service.database.writeCanonicalTask(run.taskId,task.revision,{...task.document as object,title:"changed"} as JsonValue,new Date().toISOString());}
  else if(drift==="control"){const store=new InteractionStore(f.service.database),control=store.control(run.sessionId)!;store.compareAndSwapControl({sessionId:run.sessionId,expectedRevision:control.revision,expectedEpoch:control.epoch,actorId:"owner",event:{type:"conflict",at:new Date().toISOString()}});}
  else if(drift==="adapter")registry(f.service).set("p",{interaction:leaf.port} as AgentAdapter);
  else if(drift==="closed")f.service["codexRuntimes"].get("p")!.beginShutdown();
  else {const current=f.service.database.getEntity<JsonValue>("run",run.id) as unknown as Run;f.service.database.saveEntity("run",run.id,json({...current,...(drift==="generation"?{generation:2}:{leaseId:"changed"})}));}
  releaseRead();const result=await response;expect(result.json()).toMatchObject({nativeSession:null,nativeSessionError:{code:"NATIVE_SUMMARY_UNAVAILABLE"}});expect(new InteractionStore(f.service.database).observation(run.sessionId)).toBeUndefined();expect(leaf.calls.filter(m=>m==="turn/start")).toHaveLength(1);
 }finally{releaseRead();await response;}
});
it("retains a history gap and strips transcript content without granting write authority",async()=>{
 const f=await fixture({nativeReads:true,nativeRequests:true}),run=await f.create("read-gap");await f.start(run);const leaf=f.ports[0]!,binding=new InteractionStore(f.service.database).binding(run.sessionId)!;
 vi.spyOn(leaf.port,"history").mockResolvedValue({version:1,nativeSessionId:binding.nativeSessionId,state:"available",range:"native-history",source:"fixture",completeness:"partial",entries:[{id:"partial",kind:"user",text:"private-history-body"}],nextCursor:"next"});const response=await f.service.app.inject({url:`/api/runs/${run.id}`,headers:{authorization:"Bearer fixture-owner"}});expect(response.json().nativeSession.state).toBe("running");expect(f.service.database.getEntity("native-event-checkpoint",run.sessionId)).toMatchObject({needsHistory:true});expect(JSON.stringify(f.service.database.listEntities("native-event-checkpoint"))).not.toContain("private-history-body");expect(f.service["nativeInteractions"].authorizeInteraction({id:"owner",roles:["operator"]},"approval",f.service["nativeInteractions"].fenceFor(run,"gap-answer"))).toMatchObject({allowed:false,code:"NATIVE_STATE_UNKNOWN"});
});
it("marks native facts unknown when the read window changes",async()=>{
 const f=await fixture({nativeReads:true,nativeRequests:true}),run=await f.create("native-fact-drift");await f.start(run);const port=f.ports[0]!.port,inspect=port.inspect.bind(port);let reads=0;vi.spyOn(port,"inspect").mockImplementation(async(ref,input)=>({...await inspect(ref,input),reportedModel:{nativeSelectionId:++reads===1?"test-model":"changed-model"}}));const response=await f.service.app.inject({url:`/api/runs/${run.id}`,headers:{authorization:"Bearer fixture-owner"}});expect(response.json().nativeSession.state).toBe("unknown");expect(new InteractionStore(f.service.database).observation(run.sessionId)).toMatchObject({state:"unknown"});expect(f.service.database.getEntity("native-event-checkpoint",run.sessionId)).toMatchObject({needsSnapshot:true,needsHistory:true});expect(f.ports[0]!.calls.filter(m=>m==="turn/start")).toHaveLength(1);
});
it("does not overwrite a newer observer that commits while history is being read",async()=>{
 const f=await fixture({nativeReads:true,nativeRequests:true}),run=await f.create("newer-observer");await f.start(run);const leaf=f.ports[0]!,store=new InteractionStore(f.service.database),binding=store.binding(run.sessionId)!,history=leaf.port.history.bind(leaf.port);let releaseRead!:()=>void;const gate=new Promise<void>(resolve=>{releaseRead=resolve;}),reading=vi.spyOn(leaf.port,"history").mockImplementation(async(ref,input)=>{await gate;return history(ref,input);});const response=f.service.app.inject({url:`/api/runs/${run.id}`,headers:{authorization:"Bearer fixture-owner"}}).then(value=>value);
 try{await vi.waitFor(()=>expect(reading).toHaveBeenCalledOnce());store.saveObservation({sessionId:run.sessionId,observerGeneration:99,observerSequence:1,controlEpoch:1,observation:{...await leaf.port.inspect(binding),id:"newer",state:"idle"}});releaseRead();await response;expect(store.observation(run.sessionId)).toMatchObject({id:"newer",state:"idle"});expect(f.service.database.getEntity("native-event-checkpoint",run.sessionId)).toBeUndefined();}finally{releaseRead();await response;}
});
it.each(["timeout","shutdown"] as const)("closes a slow native history read on %s and ignores its late callback",async variant=>{
 const f=await fixture({nativeReads:true,nativeRequests:true}),run=await f.create("slow-read");await f.start(run);const leaf=f.ports[0]!;let releaseRead!:()=>void;const gate=new Promise<void>(resolve=>{releaseRead=resolve;}),reading=vi.spyOn(leaf.port,"history").mockImplementation(async ref=>{await gate;return {version:1,nativeSessionId:ref.nativeSessionId,state:"available",range:"native-history",source:"fixture",completeness:"complete",entries:[]};});vi.useFakeTimers({toFake:["Date","setTimeout","clearTimeout"]});const response=f.service.app.inject({url:`/api/runs/${run.id}`,headers:{authorization:"Bearer fixture-owner"}}).then(value=>value);
 try{await vi.waitFor(()=>expect(reading).toHaveBeenCalledOnce());const closing=variant==="shutdown"?f.service.stop():undefined;await vi.advanceTimersByTimeAsync(5_001);const result=await response;
  if(closing){await closing;f.holder.manualClose=true;expect(result.json().nativeSession).toBeNull();expect(f.service["nativeObservationReads"].size).toBe(0);}
  else {expect(result.json().nativeSession.state).toBe("running");expect(f.service.database.getEntity("native-event-checkpoint",run.sessionId)).toMatchObject({needsHistory:true});}
  releaseRead();await vi.advanceTimersByTimeAsync(1);expect(leaf.calls.filter(m=>m==="thread/turns/list")).toHaveLength(0);expect(leaf.calls.filter(m=>m==="turn/start")).toHaveLength(1);
 }finally{releaseRead();await response;vi.useRealTimers();}
});
it("retains an approval emitted during canonical startup without granting a write before a fresh observation",async()=>{
 let pending=true;const reply=vi.fn(),reject=vi.fn(()=>{pending=false;});
 const f=await fixture({nativeRequests:true,onTurnStart:(scope,incoming,turnId)=>incoming({id:"early-approval",method:"item/commandExecution/requestApproval",params:{threadId:`native:${scope.executionRefId}`,turnId,itemId:"early-item",startedAtMs:Date.now(),command:"private-startup-command"},isPending:()=>pending,respond:value=>{pending=false;reply(value);},cancel:()=>{pending=false;},reject})}),p=await publication(f);
 const started=await f.service.app.inject(p.request);expect(started.statusCode,started.body).toBe(200);const run=publishedRun(f,started.json()),store=new InteractionStore(f.service.database),leaf=f.ports[0]!;
 await vi.waitFor(()=>expect(f.service.database.listEntities("native-request")).toHaveLength(1));const record=f.service.database.listEntities<JsonValue>("native-request")[0] as unknown as {id:string;fence:MutationFence;request:NativePendingRequest};
 expect(record.fence.expectedTaskRevision).toBe(f.service.database.getCanonicalTask(run.taskId)!.revision);expect(JSON.stringify(record)).not.toContain("private-startup-command");expect(reject).not.toHaveBeenCalled();expect(pending).toBe(true);expect(f.service["nativeInteractions"].startForRun(run.id)).toMatchObject({state:"ACKNOWLEDGED"});
 const listing=await f.service.app.inject({url:`/api/agents/profiles/p/sessions/${run.sessionId}/requests`,headers:p.headers});expect(listing.json()).toMatchObject({supported:true,requests:[{id:record.id,state:"pending"}]});
 const url=`/api/agents/profiles/p/sessions/${run.sessionId}/requests/${record.id}/respond`,choice={kind:"allow",optionId:"accept-once"},fence=f.service["nativeInteractions"].fenceFor(run,"early-answer");
 const before=await f.service.app.inject({method:"POST",url,headers:p.headers,payload:{fence,choice}});expect(before.statusCode,before.body).toBe(409);expect(before.json().code).toBe("NATIVE_STATE_UNKNOWN");expect(reply).not.toHaveBeenCalled();expect(pending).toBe(true);
 const binding=store.binding(run.sessionId)!;store.saveObservation({sessionId:run.sessionId,observerGeneration:1,observerSequence:1,controlEpoch:store.control(run.sessionId)!.epoch,observation:await leaf.port.inspect(binding)});
 const response=await f.service.app.inject({method:"POST",url,headers:p.headers,payload:{fence,choice}});expect(response.statusCode,response.body).toBe(200);expect(response.json()).toMatchObject({receipt:{state:"unknown"}});expect(reply).toHaveBeenCalledExactlyOnceWith({decision:"accept"});expect(leaf.calls.filter(m=>m==="turn/start")).toHaveLength(1);
});
it.each(["task","control","generation","lease","adapter","settlement-fault"] as const)("refuses startup request metadata when %s changes before settlement",async drift=>{
 let pending=true;const reply=vi.fn();const f=await fixture({nativeRequests:true,onTurnStart:(scope,incoming,turnId)=>incoming({id:"early-approval",method:"item/commandExecution/requestApproval",params:{threadId:`native:${scope.executionRefId}`,turnId,itemId:"early-item",startedAtMs:Date.now()},isPending:()=>pending,respond:value=>{pending=false;reply(value);},cancel:()=>{pending=false;},reject:()=>{pending=false;}})}),p=await publication(f),adapter=registry(f.service).get("p")!,start=adapter.start.bind(adapter);
 let releaseStart!:()=>void;const gate=new Promise<void>(resolve=>{releaseStart=resolve;});vi.spyOn(adapter,"start").mockImplementation(async input=>{const session=await start(input);await gate;return session;});
 const dispatch=f.service.app.inject(p.request).then(result=>result);try{
  await vi.waitFor(()=>expect(f.service["nativeStartSettlements"].size).toBe(1));expect(pending).toBe(true);expect(f.service.database.listEntities("native-request")).toEqual([]);const run=f.service.database.listEntities<JsonValue>("run")[0] as unknown as Run;
  if(drift==="task"){const task=f.service.database.getCanonicalTask<JsonValue>(run.taskId)!;f.service.database.writeCanonicalTask(run.taskId,task.revision,{...task.document as object,title:"Changed while starting"} as JsonValue,new Date().toISOString());}
  else if(drift==="control"){const store=new InteractionStore(f.service.database),control=store.control(run.sessionId)!;store.compareAndSwapControl({sessionId:run.sessionId,expectedRevision:control.revision,expectedEpoch:control.epoch,actorId:"owner",event:{type:"conflict",at:new Date().toISOString()}});}
  else if(drift==="adapter")registry(f.service).set("p",{interaction:f.ports[0]!.port} as AgentAdapter);
  else if(drift==="settlement-fault"){const settle=f.service["nativeInteractions"].settleNativeStart.bind(f.service["nativeInteractions"]);vi.spyOn(f.service["nativeInteractions"],"settleNativeStart").mockImplementation((id,outcome)=>{if(outcome.kind==="created")throw Error("fixture settlement failure");return settle(id,outcome);});}
  else f.service.database.saveEntity("run",run.id,json({...run,...(drift==="generation"?{generation:2}:{leaseId:"changed"})}));
  releaseStart();await dispatch;await vi.waitFor(()=>expect(pending).toBe(false));expect(f.service.database.listEntities("native-request")).toEqual([]);expect(reply).not.toHaveBeenCalled();expect(f.ports[0]!.calls.filter(m=>m==="turn/start")).toHaveLength(1);expect(f.service["nativeStartSettlements"].size).toBe(0);
 }finally{releaseStart();await dispatch;}
});
it("drains startup request preparation when the Controller closes during settlement",async()=>{
 let pending=true;const reply=vi.fn();const f=await fixture({nativeRequests:true,onTurnStart:(scope,incoming,turnId)=>incoming({id:"early-approval",method:"item/commandExecution/requestApproval",params:{threadId:`native:${scope.executionRefId}`,turnId,itemId:"early-item",startedAtMs:Date.now()},isPending:()=>pending,respond:value=>{pending=false;reply(value);},cancel:()=>{pending=false;},reject:()=>{pending=false;}})}),p=await publication(f),adapter=registry(f.service).get("p")!,start=adapter.start.bind(adapter);
 let releaseStart!:()=>void;const gate=new Promise<void>(resolve=>{releaseStart=resolve;});vi.spyOn(adapter,"start").mockImplementation(async input=>{const session=await start(input);await gate;return session;});const dispatch=f.service.app.inject(p.request).then(result=>result);
 try{await vi.waitFor(()=>expect(f.service["nativeStartSettlements"].size).toBe(1));const closing=f.service.stop();releaseStart();await dispatch;await closing;f.holder.manualClose=true;expect(f.service["nativeStartSettlements"].size).toBe(0);expect(pending).toBe(false);expect(reply).not.toHaveBeenCalled();expect(f.ports[0]!.disconnect).toHaveBeenCalledOnce();}finally{releaseStart();await dispatch;}
});
it("dispatches canonical local publication once while refusing progression on missing native evidence across restart",async()=>{
 const f=await fixture({onPrompt:scope=>writeFileSync(join(scope.workspacePath,"result.txt"),"published\n")}),headers={authorization:"Bearer fixture-owner"};
 const p=await publication(f,["-e","require('node:fs').writeFileSync('verification-ran','unexpected')"]),request=p.request,taskId=(p.task.document as {id:string}).id;
 const started=await f.service.app.inject(request);expect(started.statusCode).toBe(200);const run=publishedRun(f,started.json());expect(run.executionRef.id).toBe(f.ports[0]!.scope.executionRefId);expect(run.providerSessionId).toBe(`native:${run.executionRef.id}`);expect((await f.service.app.inject(request)).json().runId).toBe(run.id);expect(f.ports[0]!.calls.filter(method=>method==="thread/start")).toHaveLength(1);
 await f.service.runBackgroundCycle();expect(f.service.database.getEntity("run",run.id)).toMatchObject({state:"ACTIVE",verification:{state:"PENDING"}});expect(f.service.database.getCanonicalTask(taskId)?.document).toMatchObject({state:"RUNNING"});expect(existsSync(join(run.worktree,"verification-ran"))).toBe(false);expect(f.service.database.listDeliveryEvidence(taskId)).toHaveLength(0);
 const denied=await f.service.app.inject({method:"POST",url:`/api/runs/${run.id}/advance`,headers});expect(denied.statusCode).toBe(409);expect(denied.json().code).toBe("NATIVE_STATE_UNKNOWN");
 await f.service.stop();const restored=new ControllerService({dataDirectory:join(f.root,"data"),ownerToken:"fixture-owner",withRunner:true,codexNativeReader:f.nativeReader,codexAppServerFactory:f.factory,directoryPicker:async()=>f.repo});
 try{await restored.start({listen:false});const retry=await restored.app.inject(request);expect(retry.statusCode).toBe(200);expect(retry.json().runId).toBe(run.id);expect(restored.database.getEntity("run",run.id)).toMatchObject({id:run.id,providerSessionId:run.providerSessionId});expect(f.factory).toHaveBeenCalledTimes(1);expect(new InteractionStore(restored.database).binding(run.sessionId)?.nativeSessionId).toBe(run.providerSessionId);}finally{await restored.stop();}
});
it("binds a new native thread without implicitly persisting Codex project trust",async()=>{
 const onThreadStart=vi.fn((params:Record<string,unknown>)=>{
  if(Object.hasOwn(params,"cwd"))writeFileSync(settings,"[projects.fixture]\ntrust_level = 'trusted'\n");
 });
 const onPrompt=vi.fn(),f=await fixture({onThreadStart,onPrompt});
 const settings=join(f.home,"config.toml"),p=await publication(f);
 const response=await f.service.app.inject(p.request);
 expect(response.statusCode,response.body).toBe(200);
 const run=publishedRun(f,response.json());
 expect(run.state).toBe("ACTIVE");
 expect(new InteractionStore(f.service.database).binding(run.sessionId)?.nativeThreadId).toBe(run.providerSessionId);
 expect(onThreadStart).toHaveBeenCalledOnce();
 expect(onPrompt).toHaveBeenCalledOnce();
 expect(existsSync(settings)).toBe(false);
});
it("instantiates configured App Server lazily per canonical managed execution and binds exact threads",async()=>{
 const f=await fixture();expect(registry(f.service).get("p")).toBeInstanceOf(CodexAdapter);expect(f.factory).not.toHaveBeenCalled();const a=await f.create("a"),b=await f.create("b");const [sa,sb]=await Promise.all([f.start(a),f.start(b)]);
 expect(f.ports).toHaveLength(2);expect(sa.nativeBinding).toMatchObject({backendId:"codex-app-server",executionRefId:a.executionRef!.id});expect(sb.nativeBinding?.nativeSessionId).not.toBe(sa.nativeBinding?.nativeSessionId);expect(new InteractionStore(f.service.database).binding(sa.id)).toEqual(sa.nativeBinding);expect(registry(f.service).get("p")!.interaction).toBeUndefined();
 await registry(f.service).get("p")!.status(sa.id);await expect(registry(f.service).get("p")!.send(sa.id,"second")).rejects.toMatchObject({code:"UNSUPPORTED_CAPABILITY"});expect(f.ports[0]!.calls.filter(m=>m==="thread/start")).toHaveLength(1);expect(f.ports[0]!.calls.filter(m=>m==="thread/resume")).toHaveLength(0);
});
it("allocates durable epochs above legacy request watermarks before opening scoped connections",async()=>{
 const f=await fixture(),a=await f.create("epoch-a"),b=await f.create("epoch-b");f.service.database.saveEntity("native-request-connection","legacy-session",{version:1,connectionId:"legacy",connectionEpoch:40});await f.start(a);await f.start(b);
 expect(f.factory.mock.calls.map(call=>call[1]?.connectionEpoch)).toEqual([41,42]);expect(f.service.database.getEntity("native-connection-epoch","controller")).toEqual({version:1,connectionEpoch:42});
 await f.service.stop();const restored=new ControllerService({dataDirectory:join(f.root,"data"),ownerToken:"fixture-owner",withRunner:true,codexNativeReader:f.nativeReader,codexAppServerFactory:f.factory});try{await restored.start({listen:false});expect(restored["nativeInteractions"].allocateNativeConnectionEpoch()).toBe(43);}finally{await restored.stop();}
});
it.each(["malformed","exhausted","storage-fault"] as const)("does not open a backend when epoch allocation is %s",async variant=>{
 const f=await fixture(),run=await f.create("epoch-failure");if(variant==="storage-fault"){const save=f.service.database.saveEntity.bind(f.service.database);vi.spyOn(f.service.database,"saveEntity").mockImplementation((kind,id,value)=>{if(kind==="native-connection-epoch")throw Error("fixture storage failure");return save(kind,id,value);});}else f.service.database.saveEntity("native-connection-epoch","controller",{version:1,connectionEpoch:variant==="malformed"?"broken":Number.MAX_SAFE_INTEGER});
 await expect(f.start(run)).rejects.toThrow();expect(f.factory).not.toHaveBeenCalled();
});
it.each(["current","conflict"] as const)("routes an original backend approval event through the exact runtime when control is %s",async state=>{
 const f=await fixture({nativeRequests:true}),run=await f.create("native-request"),session=await f.start(run),leaf=f.ports[0]!,store=new InteractionStore(f.service.database),control=store.control(session.id)!;
 expect(registry(f.service).get("p")!.interaction).toBeUndefined();store.saveObservation({sessionId:session.id,observerGeneration:1,observerSequence:1,controlEpoch:control.epoch,observation:await leaf.port.inspect(session.nativeBinding!)});
 if(state==="conflict")store.compareAndSwapControl({sessionId:session.id,expectedRevision:control.revision,expectedEpoch:control.epoch,actorId:"owner",event:{type:"conflict",at:new Date().toISOString()}});
 let pending=true;const reply=vi.fn(),reject=vi.fn(()=>{pending=false;});const incoming:CodexRpcRequest={id:"native-approval",method:"item/commandExecution/requestApproval",params:{threadId:session.nativeBinding!.nativeThreadId,turnId:"turn:1",itemId:"native-item",startedAtMs:Date.now(),command:"private-native-command-body"},isPending:()=>pending,respond:value=>{pending=false;reply(value);},cancel:()=>{pending=false;},reject};leaf.incoming(incoming);
 const records=f.service.database.listEntities<JsonValue>("native-request") as Array<{id:string;request:NativePendingRequest}>;
 if(state==="conflict"){expect(records).toEqual([]);expect(reject).toHaveBeenCalledOnce();expect(reply).not.toHaveBeenCalled();return;}
 expect(records).toHaveLength(1);expect(JSON.stringify(records)).not.toContain("private-native-command-body");expect(reject).not.toHaveBeenCalled();const headers={authorization:"Bearer fixture-owner"},url=`/api/agents/profiles/p/sessions/${session.id}/requests`;
 const metadata=records[0]!.request,unreserved=f.service["nativeInteractions"].fenceFor(run,"unreserved-response");
 await expect(leaf.port.requestHandle(session.nativeBinding!).respond(session.nativeBinding!,{commandId:unreserved.commandId,fence:unreserved,requestId:metadata.requestId,type:metadata.type,expectedRevision:metadata.revision,response:{kind:"allow",optionId:"accept-once"},connectionId:metadata.connectionId,connectionEpoch:metadata.connectionEpoch},()=>{})).rejects.toMatchObject({code:"CODEX_AUTHORITY_CHANGED"});expect(reply).not.toHaveBeenCalled();expect(incoming.isPending()).toBe(true);
 const list=await f.service.app.inject({url,headers});expect(list.json()).toMatchObject({supported:true,requests:[{id:records[0]!.id,state:"pending"}]});
 const fence=f.service["nativeInteractions"].fenceFor(run,"fixture-response"),response=await f.service.app.inject({method:"POST",url:`${url}/${records[0]!.id}/respond`,headers,payload:{fence,choice:{kind:"allow",optionId:"accept-once"}}});expect(response.statusCode,response.body).toBe(200);expect(response.json()).toMatchObject({receipt:{state:"unknown"}});expect(reply).toHaveBeenCalledExactlyOnceWith({decision:"accept"});expect(leaf.calls.filter(m=>m==="turn/start")).toHaveLength(1);
});
it("rejects an unadvertised human command checkpoint before creating an approval",async()=>{
  const f=await fixture({nativeRequests:true}),run=await f.create("human-command"),session=await f.start(run);
  const respond=vi.fn(),reject=vi.fn();
  f.ports[0]!.incoming({
    id:"unadvertised-checkpoint",method:"item/commandExecution/requestApproval",
    params:{threadId:session.nativeBinding!.nativeThreadId,turnId:"turn:1",itemId:"checkpoint",startedAtMs:Date.now(),kind:"humanCommand"},
    isPending:()=>true,respond,reject,cancel:()=>undefined,
  });
  expect(reject).toHaveBeenCalledOnce();
  expect(respond).not.toHaveBeenCalled();
  expect(f.service.database.listEntities("native-request")).toEqual([]);
});
async function pendingRequestFixture(kind:"permission"|"input"="permission"){
 const f=await fixture(),a=await f.create("approval-a"),b=await f.create("approval-b");const sa=await f.start(a),sb=await f.start(b),port=f.ports[0]!.port,binding=sa.nativeBinding!,scope=f.ports[0]!.scope.scopeFingerprint,store=new InteractionStore(f.service.database),control=store.control(sa.id)!;
 const now=new Date().toISOString(),event:NativePendingRequest={version:1,requestId:"fixture-request",revision:"fixture-revision",connectionId:"fixture-connection",connectionEpoch:1,type:kind,tool:{name:kind==="permission"?"write":"requestUserInput",scope:kind==="permission"?[a.executionRef!.pathRef]:[],risk:"high"},options:kind==="permission"?[{id:"once",kind:"allow-once"}]:[],expiresAt:new Date(Date.now()+60_000).toISOString()};
 const respond=vi.fn<NativeRequestHandle["respond"]>(async(_binding,response)=>({version:1,commandId:response.commandId,state:"accepted",nativeRequestId:event.requestId}));
 const inspect=vi.fn<NativeRequestHandle["inspectPending"]>(async(_binding,request)=>({version:1,requestId:request.requestId,connectionId:event.connectionId,connectionEpoch:1,state:"pending",request:event}));const handle:NativeRequestHandle={binding,scopeFingerprint:scope,connectionId:event.connectionId,connectionEpoch:1,isConnected:()=>true,inspectPending:inspect,respond};
 const capabilities=port.capabilities();vi.spyOn(port,"requestHandle").mockReturnValue(handle);
 if(kind==="permission"){
  vi.spyOn(port,"capabilities").mockReturnValue({...capabilities,nativeApproval:{version:1,support:"supported",level:"runtime-verified",scopeFingerprint:scope,evidenceRef:"fixture-only",verifiedAt:now}});
  store.saveObservation({sessionId:sa.id,observerGeneration:1,observerSequence:1,controlEpoch:control.epoch,observation:{version:1,id:"fixture-observation",nativeSessionId:binding.nativeSessionId,nativeThreadId:binding.nativeThreadId,scopeFingerprint:scope,observedAt:now,state:"running",pendingTools:"present",pendingApprovals:"present",historyMode:"native-revision",executionRefId:binding.executionRefId}});
 }else{
  handle.inputQuestion=request=>request.requestId===event.requestId?{text:"Choose a color",choices:["Blue","Orange"]}:undefined;
  respond.mockImplementation(async(_binding,response,beforeSend)=>{
   beforeSend?.();
   return {version:1,commandId:response.commandId,nativeRequestId:response.requestId,state:"unknown"};
  });
 }
 const fence:MutationFence={runId:a.id,sessionId:sa.id,commandId:"fixture-answer",generation:1,leaseId:a.leaseId,expectedTaskRevision:1,expectedCurrentRunId:a.id,expectedControlRevision:control.revision,expectedControlEpoch:control.epoch};
 const request=f.service["nativeInteractions"].registerNativeRequest(fence,event,{binding,scopeFingerprint:scope,port});
 const siblingRespond=vi.fn<NativeRequestHandle["respond"]>(),siblingHandle=vi.spyOn(f.ports[1]!.port,"requestHandle").mockReturnValue({...handle,binding:sb.nativeBinding!,scopeFingerprint:f.ports[1]!.scope.scopeFingerprint,respond:siblingRespond});
 return {...f,a,b,sa,sb,port,handle,event,inspect,store,fence,request,respond,siblingRespond,siblingHandle,headers:{authorization:"Bearer fixture-owner"},url:`/api/agents/profiles/p/sessions/${sa.id}/requests`,choice:{kind:"allow" as const,optionId:"once"}};
}
it("exposes and replies to an exact live input question without qualifying permissions",async()=>{
 const f=await pendingRequestFixture("input");
 expect(f.port.capabilities().nativeApproval.support).toBe("unknown");
 const result=await f.service.app.inject({url:f.url,headers:f.headers});
 expect(result.statusCode,result.body).toBe(200);
 expect(result.headers["cache-control"]).toBe("no-store");
 const question=result.json().requests[0];
 expect(question).toMatchObject({id:f.request.id,question:{text:"Choose a color",choices:["Blue","Orange"]},fence:{runId:f.a.id,sessionId:f.sa.id}});
 expect(JSON.stringify(f.service.database.listEntities("native-request"))).not.toContain("Choose a color");
 const viewer=f.service["nativeInteractions"].listNativeRequests({id:"viewer",roles:["viewer"],profileId:"p"},f.sa.id,f.port);
 expect(viewer[0]).not.toHaveProperty("question");
 const choice={kind:"text",text:"Blue"};
 const opts={method:"POST" as const,url:`${f.url}/${question.id}/respond`,headers:f.headers,payload:{choice,fence:{...question.fence,commandId:"answer-live-input"}}};
 const stale=await f.service.app.inject({...opts,payload:{...opts.payload,fence:{...opts.payload.fence,expectedTaskRevision:0}}});
 expect(stale.statusCode).not.toBe(200);
 expect(f.respond).not.toHaveBeenCalled();
 for(let i=0;i<2;i++){const reply=await f.service.app.inject(opts);expect(reply.statusCode,reply.body).toBe(200);expect(reply.json().receipt.state).toBe("unknown");}
 expect(f.respond).toHaveBeenCalledOnce();
 expect(f.siblingRespond).not.toHaveBeenCalled();
});
it.each(["reference","generation","lease","adapter","closed"] as const)("the captured native authority refuses a changed %s",async drift=>{
 const f=await pendingRequestFixture(),authority=f.factory.mock.calls[0]![1]!,binding=f.sa.nativeBinding!;expect(()=>authority.assert(binding,f.fence,"ingress")).not.toThrow();
 if(drift==="adapter")registry(f.service).set("p",{interaction:f.port} as AgentAdapter);
 else if(drift==="closed")f.service["codexRuntimes"].get("p")!.beginShutdown();
 else if(drift==="reference"){
  // Normal persistence already enforces immutability; simulate out-of-band drift.
  f.service.database.handle.prepare("UPDATE entities SET document_json=json_set(document_json,'$.executionRef.branch',?) WHERE kind='run' AND id=?").run("other",f.a.id);
 }
 else {const run=f.service.database.getEntity<JsonValue>("run",f.a.id) as unknown as Run;f.service.database.saveEntity("run",run.id,json({...run,...(drift==="generation"?{generation:2}:{leaseId:"other"})}));}
 expect(()=>authority.assert(binding,f.fence,"ingress")).toThrow();expect(()=>authority.fenceFor(binding)).toThrow();expect(f.respond).not.toHaveBeenCalled();
});
it("an old native host cannot acquire a new ingress fence after a control epoch changes",async()=>{
 const f=await pendingRequestFixture(),authority=f.factory.mock.calls[0]![1]!,binding=f.sa.nativeBinding!;expect(authority.fenceFor(binding)).toMatchObject({expectedControlEpoch:1});
 f.store.compareAndSwapControl({sessionId:f.sa.id,expectedRevision:1,expectedEpoch:1,actorId:"owner",event:{type:"conflict",at:new Date().toISOString()}});
 expect(()=>authority.fenceFor(binding)).toThrow();expect(()=>authority.assert(binding,f.fence,"approval")).toThrow();expect(f.respond).not.toHaveBeenCalled();
});
it("routes approvals to the current exact execution port while the profile has no aggregate port",async()=>{
 const f=await pendingRequestFixture();expect(registry(f.service).get("p")!.interaction).toBeUndefined();
 const list=await f.service.app.inject({url:f.url,headers:f.headers});expect(list.statusCode,list.body).toBe(200);expect(list.json()).toMatchObject({supported:true,requests:[{id:f.request.id,state:"pending"}]});
 const result=await f.service.app.inject({method:"POST",url:`${f.url}/${f.request.id}/respond`,headers:f.headers,payload:{choice:f.choice,fence:f.fence}});expect(result.statusCode,result.body).toBe(200);expect(result.json()).toMatchObject({receipt:{state:"accepted"}});expect(f.respond).toHaveBeenCalledOnce();expect(f.respond.mock.calls[0]![0]).toEqual(f.sa.nativeBinding);expect(f.siblingHandle).not.toHaveBeenCalled();expect(f.siblingRespond).not.toHaveBeenCalled();
});
it("rechecks the exact runtime after awaiting a pending approval probe",async()=>{
 const f=await pendingRequestFixture();Object.defineProperty(registry(f.service).get("p")!,"interaction",{value:f.port});const held=Promise.withResolvers<Awaited<ReturnType<NativeRequestHandle["inspectPending"]>>>();f.inspect.mockImplementation(()=>held.promise);
 const result=f.service.app.inject({method:"POST",url:`${f.url}/${f.request.id}/respond`,headers:f.headers,payload:{choice:f.choice,fence:f.fence}});await vi.waitFor(()=>expect(f.inspect).toHaveBeenCalledOnce());f.service["codexRuntimes"].get("p")!.beginShutdown();
 held.resolve({version:1,requestId:f.inspect.mock.calls[0]![1].requestId,connectionId:f.event.connectionId,connectionEpoch:1,state:"pending",request:f.event});const response=await result;expect(response.statusCode,response.body).toBe(200);expect(response.json()).toMatchObject({receipt:{state:"rejected",code:"NATIVE_REQUEST_CONNECTION_CHANGED"}});expect(f.respond).not.toHaveBeenCalled();
});
it.each(["runtime","adapter","binding"] as const)("rechecks the exact %s in the original response's final beforeSend guard",async variant=>{
 const f=await pendingRequestFixture();Object.defineProperty(registry(f.service).get("p")!,"interaction",{value:f.port});const held=Promise.withResolvers<void>(),nativeReply=vi.fn();
 f.respond.mockImplementation(async(_binding,response,beforeSend)=>{await held.promise;beforeSend();nativeReply();return {version:1,commandId:response.commandId,state:"accepted",nativeRequestId:f.event.requestId};});
 const result=f.service.app.inject({method:"POST",url:`${f.url}/${f.request.id}/respond`,headers:f.headers,payload:{choice:f.choice,fence:f.fence}});await vi.waitFor(()=>expect(f.respond).toHaveBeenCalledOnce());
 if(variant==="runtime")f.service["codexRuntimes"].get("p")!.beginShutdown();
 else if(variant==="adapter")registry(f.service).set("p",{interaction:f.port} as AgentAdapter);
 else f.service.database.handle.prepare("UPDATE entities SET document_json=json_set(document_json,'$.nativeBinding.nativeSessionId',?) WHERE kind='adapter-session' AND id=?").run("replaced",f.sa.id);
 held.resolve();const response=await result;
 expect(response.statusCode,response.body).toBe(200);expect(response.json()).toMatchObject({receipt:{state:"rejected",code:"NATIVE_REQUEST_CONNECTION_CHANGED"}});expect(nativeReply).not.toHaveBeenCalled();
});
it.each(["accepted","unknown"] as const)("reads the exact original %s receipt after the runtime closes without another response",async state=>{
 const f=await pendingRequestFixture();f.respond.mockResolvedValue({version:1,commandId:f.fence.commandId,state,nativeRequestId:f.event.requestId});const request={method:"POST" as const,url:`${f.url}/${f.request.id}/respond`,headers:f.headers,payload:{choice:f.choice,fence:f.fence}};
 const original=await f.service.app.inject(request);expect(original.statusCode,original.body).toBe(200);expect(original.json()).toMatchObject({receipt:{state}});f.service["codexRuntimes"].get("p")!.beginShutdown();
 const retry=await f.service.app.inject(request);expect(retry.statusCode,retry.body).toBe(200);expect(retry.json()).toEqual(original.json());expect(f.respond).toHaveBeenCalledOnce();
 const changed=await f.service.app.inject({...request,payload:{choice:{kind:"reject"},fence:f.fence}});expect(changed.statusCode,changed.body).toBe(409);expect(f.respond).toHaveBeenCalledOnce();
});
it.each(["binding-changed","runtime-closed","other-session"] as const)("does not borrow a profile callback when the exact execution is %s",async variant=>{
 const f=await pendingRequestFixture();Object.defineProperty(registry(f.service).get("p")!,"interaction",{value:f.port});
 let url=f.url,fence=f.fence;
 if(variant==="binding-changed"){
  // Simulate an out-of-band persisted mismatch; normal writes already reject it.
  f.service.database.handle.prepare("UPDATE entities SET document_json=json_set(document_json,'$.nativeBinding.nativeSessionId',?) WHERE kind='adapter-session' AND id=?").run("replaced",f.sa.id);
 }
 else if(variant==="runtime-closed")await f.service.disconnectNativeRuntime("p");
 else {url=`/api/agents/profiles/p/sessions/${f.sb.id}/requests`;fence={...f.fence,sessionId:f.sb.id,runId:f.b.id,leaseId:f.b.leaseId,expectedCurrentRunId:f.b.id};}
 if(variant!=="other-session"){const list=await f.service.app.inject({url,headers:f.headers});expect(list.statusCode,list.body).toBe(200);expect(list.json()).toMatchObject({supported:false});}
 const result=await f.service.app.inject({method:"POST",url:`${url}/${f.request.id}/respond`,headers:f.headers,payload:{choice:f.choice,fence}});expect(result.statusCode,result.body).toBe(409);expect(f.respond).not.toHaveBeenCalled();
});
it("rejects unregistered physical execution scope before native create",async()=>{
 const f=await fixture(),run=await f.create("a");run.worktree=f.home;f.service.database.saveEntity("run",run.id,json(run));await expect(f.start(run)).rejects.toMatchObject({creationOutcome:"not-created",code:"CODEX_SCOPE_CHANGED"});expect(f.factory).not.toHaveBeenCalled();
});
it("requires explicit local drain before replacing an idle App Server profile",async()=>{
 const f=await fixture(),run=await f.create("a");await f.start(run);await endFixtureRun(f,run);const before=f.service.configuration.current(),changed=structuredClone(before.config);changed.agentProfiles[0]!.alias="Changed";
 expect(()=>f.service.configuration.applyPlan(f.service.configuration.buildPlan(changed,"owner","fixture").id,{confirmed:true})).toThrow(expect.objectContaining({code:"NATIVE_RUNTIME_DRAIN_REQUIRED"}));expect(f.ports[0]!.disconnect).not.toHaveBeenCalled();expect(f.service.configuration.current()).toEqual(before);
 expect(await f.service.disconnectNativeRuntime("p")).toEqual([expect.objectContaining({connection:"closed",ownedRoot:"exited",callbacks:"drained"})]);f.service.configuration.applyPlan(f.service.configuration.buildPlan(changed,"owner","fixture").id,{confirmed:true});expect(f.ports[0]!.disconnect).toHaveBeenCalledTimes(1);expect(f.service.database.listEntities("native-runtime-local-disconnect")).toHaveLength(1);
});
it.each(["native-runtime-local-disconnect","native-read-barrier"])("retains a closed host when %s persistence fails and retries only its durable receipt",async kind=>{
 const f=await fixture(),run=await f.create("a");const session=await f.start(run);await endFixtureRun(f,run);const save=f.service.database.saveEntity.bind(f.service.database);let failed=false;
 const fault=vi.spyOn(f.service.database,"saveEntity").mockImplementation((...args)=>{if(args[0]===kind&&!failed){failed=true;throw Error("fixture durable write failed");}return save(...args);});
 await expect(f.service.disconnectNativeRuntime("p")).rejects.toThrow("fixture durable write failed");fault.mockRestore();expect(f.service.database.listEntities("native-runtime-local-disconnect")).toHaveLength(0);
 const changed=structuredClone(f.service.configuration.current().config);changed.agentProfiles[0]!.alias="Changed";
 expect(()=>f.service.configuration.applyPlan(f.service.configuration.buildPlan(changed,"owner","fixture").id,{confirmed:true})).toThrow(expect.objectContaining({code:"NATIVE_RUNTIME_DRAIN_REQUIRED"}));
 await f.service.disconnectNativeRuntime("p");expect(f.ports[0]!.disconnect).toHaveBeenCalledTimes(1);expect(f.service.database.listEntities("native-runtime-local-disconnect")).toHaveLength(1);expect(new InteractionStore(f.service.database).observation(session.id)?.state).toBe("unknown");
 f.service.configuration.applyPlan(f.service.configuration.buildPlan(changed,"owner","fixture").id,{confirmed:true});
});
it("persists cleanup and unknown native retention before closing its database",async()=>{
 const f=await fixture(),run=await f.create("a");const session=await f.start(run);await f.service.stop();expect(f.ports[0]!.disconnect).toHaveBeenCalledTimes(1);
 const db=new DispatcherDatabase(join(f.root,"data","dispatcher.sqlite"));try{expect(db.listEntities("native-runtime-local-disconnect")).toHaveLength(1);expect(new InteractionStore(db).binding(session.id)).toEqual(session.nativeBinding);expect(new InteractionStore(db).observation(session.id)?.state).toBe("unknown");expect(db.getEntity("session",session.id)).toBeDefined();}finally{db.close();}
});
it("rejects unauthenticated local-disconnect requests without touching the host",async()=>{
 const f=await fixture(),run=await f.create("a");await f.start(run);const response=await f.service.app.inject({method:"POST",url:"/api/agents/profiles/p/runtime/disconnect",payload:{confirmed:true}});expect(response.statusCode).toBe(401);expect(f.ports[0]!.disconnect).not.toHaveBeenCalled();
});
it("an explicit local disconnect requires confirmation and returns only normalized receipts",async()=>{
 const f=await fixture(),run=await f.create("a");await f.start(run);const headers={authorization:"Bearer fixture-owner"},url="/api/agents/profiles/p/runtime/disconnect";
 expect((await f.service.app.inject({method:"POST",url,headers,payload:{}})).statusCode).toBe(400);expect(f.ports[0]!.disconnect).not.toHaveBeenCalled();const result=await f.service.app.inject({method:"POST",url,headers,payload:{confirmed:true}});expect(result.statusCode).toBe(200);expect(result.json()).toMatchObject({receipts:[{callbacks:"drained",backgroundTools:"unknown",nativeSessionDeleted:false}]});
});
it("closes admission during initialization and refuses a late native ACK after shutdown",async()=>{
 let release!:()=>void;const gate=new Promise<void>(done=>{release=done;}),entered=vi.fn(()=>gate);const f=await fixture({initializeGate:entered}),run=await f.create("a");const starting=f.start(run);const outcome=starting.catch(error=>error);
 await vi.waitFor(()=>expect(entered).toHaveBeenCalledTimes(1));await f.service.stop();expect(await outcome).toMatchObject({creationOutcome:"not-created"});release();await new Promise(done=>setImmediate(done));expect(f.ports[0]!.calls).not.toContain("thread/start");expect(f.ports[0]!.disconnect).toHaveBeenCalledTimes(1);
});
it("preserves callback storage and an uncertain receipt when an admitted callback cannot drain",async()=>{
 let release!:()=>void;const gate=new Promise<void>(done=>{release=done;}),entered=vi.fn(()=>gate);const f=await fixture({bindingGate:entered}),run=await f.create("a");const outcome=f.start(run).catch(error=>error);await vi.waitFor(()=>expect(entered).toHaveBeenCalledTimes(1));vi.useFakeTimers();f.holder.manualClose=true;
 try{
  const stopped=f.service.stop().catch(error=>error);await vi.advanceTimersByTimeAsync(5_001);expect(await stopped).toMatchObject({code:"NATIVE_RUNTIME_CLEANUP_UNKNOWN"});expect(f.service.database.getEntity("run",run.id)).toBeDefined();
  const records=f.service.database.listEntities("native-runtime-local-disconnect") as Array<{receipts:Array<{callbacks:string}>}>;expect(records[0]!.receipts[0]!.callbacks).toBe("unknown");
  const changed=structuredClone(f.service.configuration.current().config);changed.agentProfiles[0]!.alias="Changed";expect(()=>f.service.configuration.applyPlan(f.service.configuration.buildPlan(changed,"owner","fixture").id,{confirmed:true})).toThrow();
 }finally{release();vi.useRealTimers();await outcome;await new Promise(done=>setImmediate(done));f.service.events.close();f.service.database.close();}
 expect(f.ports[0]!.calls).not.toContain("turn/start");
});
it("restores only unknown metadata after restart without opening a native connection",async()=>{
 const f=await fixture({nativeReads:true,nativeRequests:true}),run=await f.create("restart"),session=await f.start(run),store=new InteractionStore(f.service.database);
 const writes=f.service.database.handle.prepare("SELECT total_changes() AS count").get();expect(isReadableManagedCodexRun(f.service.database,run)).toBe(true);expect(isReadableManagedOpenCodeRun(f.service.database,run)).toBe(false);expect(f.service.database.handle.prepare("SELECT total_changes() AS count").get()).toEqual(writes);
 store.saveObservation({sessionId:run.sessionId,observerGeneration:1,observerSequence:1,controlEpoch:1,observation:await f.ports[0]!.port.inspect(session.nativeBinding!)});
 await f.service.stop();const restored=new ControllerService({dataDirectory:join(f.root,"data"),ownerToken:"fixture-owner",withRunner:true,codexNativeReader:f.nativeReader,codexAppServerFactory:f.factory});
 try{await restored.start({listen:false});expect(f.factory).toHaveBeenCalledOnce();const read=await restored.app.inject({url:`/api/runs/${run.id}`,headers:{authorization:"Bearer fixture-owner"}});expect(read.json()).toMatchObject({run:{id:run.id,sessionId:run.sessionId,state:"RUNNER_UNAVAILABLE",recoveryReason:"NATIVE_OUTCOME_UNKNOWN",resumePolicy:"manual"},nativeSession:{state:"unknown",mutationAvailable:false}});expect(new InteractionStore(restored.database).binding(run.sessionId)).toEqual(session.nativeBinding);expect(new InteractionStore(restored.database).observation(run.sessionId)).toMatchObject({state:"unknown",pendingTools:"unknown",pendingApprovals:"unknown"});const advance=await restored.app.inject({method:"POST",url:`/api/runs/${run.id}/advance`,headers:{authorization:"Bearer fixture-owner"}});expect(advance.statusCode).toBe(409);expect(f.factory).toHaveBeenCalledOnce();}finally{await restored.stop();}
});
it.each(["selection","binding","contract","control","canonical-provider","product","region","thread","parent","control-shape","adapter-thread"] as const)("keeps restart closed for corrupted native %s metadata without changing the original Run",async drift=>{
 const f=await fixture(),run=await f.create("corrupt-restart");await f.start(run);await f.service.stop();const db=new DispatcherDatabase(join(f.root,"data","dispatcher.sqlite"));
 if(drift==="selection")db.handle.prepare("UPDATE entities SET document_json=json_set(document_json,'$.executionSelection.contextFingerprint',?) WHERE kind='run' AND id=?").run("changed",run.id);
 if(drift==="binding")db.handle.prepare("UPDATE entities SET document_json=json_set(document_json,'$.nativeBinding.nativeSessionId',?) WHERE kind='adapter-session' AND id=?").run("other",run.sessionId);
 if(drift==="contract")db.saveEntity("run-contract",run.id,{version:1,revision:1,workspace:{repositoryId:"repo",baseCommit:"other"}});
 if(drift==="control"){const store=new InteractionStore(db),control=store.control(run.sessionId)!;db.handle.prepare("UPDATE session_controls SET document_json=? WHERE session_id=?").run(JSON.stringify({...control,activeRunId:"other"}),run.sessionId);}
 if(drift==="adapter-thread")db.handle.prepare("UPDATE entities SET document_json=json_set(document_json,'$.nativeBinding.nativeThreadId',?) WHERE kind='adapter-session' AND id=?").run("foreign-thread",run.sessionId);
 if(drift==="canonical-provider")db.handle.prepare("UPDATE entities SET document_json=json_set(document_json,'$.providerId',?) WHERE kind='session' AND id=?").run("pi",run.sessionId);
 if(["product","region","thread","parent"].includes(drift)){
  const field=drift==="thread"?"nativeThreadId":drift==="parent"?"parentSessionId":drift,value=drift==="product"?"pi":drift==="region"?"other-region":"other-thread";
  const binding=new InteractionStore(db).binding(run.sessionId)!;const changed={...binding,[field]:value};db.handle.prepare("UPDATE native_bindings SET document_json=? WHERE session_id=?").run(JSON.stringify(changed),run.sessionId);
  for(const kind of ["session","adapter-session"]){const row=db.getEntity(kind,run.sessionId)!;db.handle.prepare("UPDATE entities SET document_json=? WHERE kind=? AND id=?").run(JSON.stringify({...row as object,nativeBinding:changed}),kind,run.sessionId);}
 }
 if(drift==="control-shape"){const control=new InteractionStore(db).control(run.sessionId)!;db.handle.prepare("UPDATE session_controls SET document_json=? WHERE session_id=?").run(JSON.stringify({...control,epoch:"corrupt"}),run.sessionId);}
 const before=db.getEntity("run",run.id);db.close();expect(()=>new ControllerService({dataDirectory:join(f.root,"data"),ownerToken:"fixture-owner",withRunner:true,codexNativeReader:f.nativeReader,codexAppServerFactory:f.factory})).toThrow(expect.objectContaining({code:"NATIVE_CONTROL_RUNTIME_UNAVAILABLE"}));const checked=new DispatcherDatabase(join(f.root,"data","dispatcher.sqlite"));try{expect(checked.getEntity("run",run.id)).toEqual(before);expect(f.factory).toHaveBeenCalledOnce();}finally{checked.close();}
});
it.each(["pi-disconnect","codex-receipt"] as const)("drains both backend registries and closes HTTP when %s fails",async failure=>{
 const f=await fixture(),run=await f.create("mixed-shutdown");await f.start(run);const runtime={beginShutdown:vi.fn(),disconnectLocal:vi.fn(async()=>{if(failure==="pi-disconnect")throw Error("fixture Pi disconnect failed");return [{version:1,connection:"closed",ownedRoot:"not-created",callbacks:"drained",backgroundTools:"unknown",nativeSessionDeleted:false}];}),hasUnclosedHosts:()=>false};
 f.service["piRuntimes"].set("pi",runtime as unknown as PiExecutionRuntime);const save=f.service.database.saveEntity.bind(f.service.database),close=vi.spyOn(f.service.app,"close"),events=vi.spyOn(f.service.events,"close");
 const fault=vi.spyOn(f.service.database,"saveEntity").mockImplementation((...args)=>{if(failure==="codex-receipt"&&args[0]==="native-runtime-disconnect"&&args[1]==="p")throw Error("fixture Codex receipt failed");return save(...args);});f.holder.manualClose=true;
 try{await expect(f.service.stop()).rejects.toThrow(failure==="pi-disconnect"?"fixture Pi disconnect failed":"fixture Codex receipt failed");expect(runtime.beginShutdown).toHaveBeenCalledOnce();expect(runtime.disconnectLocal).toHaveBeenCalledOnce();expect(f.ports[0]!.disconnect).toHaveBeenCalledOnce();expect(close).toHaveBeenCalledOnce();expect(events).toHaveBeenCalledOnce();expect(f.service.database.getEntity("run",run.id)).toBeDefined();if(failure==="pi-disconnect")expect(f.service.database.getEntity("native-runtime-disconnect","p")).toMatchObject({backendId:"codex-app-server",receipts:[{callbacks:"drained",backgroundTools:"unknown",nativeSessionDeleted:false}]});else expect(f.service.database.getEntity("native-runtime-disconnect","pi")).toMatchObject({backendId:"pi-rpc"});}finally{fault.mockRestore();f.service.database.close();}
});
it("keeps an uncertain canonical creation bound to its original invocation after event persistence fails",async()=>{
 const f=await fixture(),p=await publication(f),save=f.service.database.saveEntity.bind(f.service.database);
 const fault=vi.spyOn(f.service.database,"saveEntity").mockImplementation((...args)=>{if(args[0]==="native-binding-event")throw Error("fixture observer storage failed");return save(...args);});let response;try{response=await f.service.app.inject(p.request);}finally{fault.mockRestore();}
 expect(response.statusCode,response.body).toBe(200);expect(response.json()).toMatchObject({state:"OUTCOME_UNKNOWN"});const run=publishedRun(f,response.json());expect(run).toMatchObject({state:"RUNNER_UNAVAILABLE",recoveryReason:"NATIVE_OUTCOME_UNKNOWN"});expect(new InteractionStore(f.service.database).command(`native-start:${run.id}`)?.state).toBe("UNKNOWN");expect(f.service.database.getEntity("adapter-session",run.sessionId)).toMatchObject({nativeIdentityIssue:"NATIVE_EVENT_PERSISTENCE_FAILED"});expect(f.ports[0]!.calls.filter(method=>method==="thread/start")).toHaveLength(1);expect(f.ports[0]!.calls).not.toContain("turn/start");
 const retry=await f.service.app.inject(p.request);expect(retry.json().runId).toBe(run.id);expect(f.factory).toHaveBeenCalledOnce();await f.service.stop();expect(()=>new ControllerService({dataDirectory:join(f.root,"data"),ownerToken:"fixture-owner",withRunner:true,codexNativeReader:f.nativeReader,codexAppServerFactory:f.factory})).toThrow(expect.objectContaining({code:"NATIVE_CONTROL_RUNTIME_UNAVAILABLE"}));expect(f.factory).toHaveBeenCalledOnce();
});
it("reads bounded authorized native history from only the exact selected execution without persisting transcript",async()=>{
 const f=await fixture({nativeReads:true}),a=await f.create("history-a"),b=await f.create("history-b"),sa=await f.start(a);await f.start(b);const leaf=f.ports[0]!,history=vi.spyOn(leaf.port,"history").mockResolvedValue({version:1,nativeSessionId:sa.nativeBinding!.nativeSessionId,state:"available",range:"native-history",source:"codex",completeness:"partial",entries:[{id:"entry",kind:"assistant",text:"Authorized native transcript",occurredAt:"2026-10-23T00:00:00Z"}],nextCursor:"native-next"}),other=vi.spyOn(f.ports[1]!.port,"history");
 const url=`/api/runs/${a.id}/history?cursor=native-before&limit=200`;expect((await f.service.app.inject({url})).statusCode).toBe(401);expect(history).not.toHaveBeenCalled();const response=await f.service.app.inject({url,headers:{authorization:"Bearer fixture-owner"}});expect(response.statusCode,response.body).toBe(200);expect(response.json()).toMatchObject({source:"native",page:{nativeSessionId:sa.nativeBinding!.nativeSessionId,entries:[{text:"Authorized native transcript",occurredAt:"2026-10-23T00:00:00Z"}],completeness:"partial",nextCursor:"native-next"}});expect(history).toHaveBeenCalledWith(sa.nativeBinding,{limit:100,cursor:"native-before"},expect.objectContaining({signal:expect.any(AbortSignal)}));expect(other).not.toHaveBeenCalled();expect(f.service.database.listEntities("native-history")).toEqual([]);expect(f.service.database.handle.prepare("SELECT COUNT(*) AS count FROM entities WHERE document_json LIKE ?").get("%Authorized native transcript%")!.count).toBe(0);expect(leaf.calls.filter(method=>method==="turn/start")).toHaveLength(1);expect(leaf.calls).not.toContain("thread/resume");
});
it("keeps unqualified history unknown without querying or recreating the native session",async()=>{
 const f=await fixture(),run=await f.create("unqualified-history");await f.start(run);const history=vi.spyOn(f.ports[0]!.port,"history"),before=f.ports[0]!.calls.length,response=await f.service.app.inject({url:`/api/runs/${run.id}/history`,headers:{authorization:"Bearer fixture-owner"}});expect(response.statusCode,response.body).toBe(200);expect(response.json()).toMatchObject({page:{state:"unknown",entries:[],completeness:"unknown"}});expect(history).not.toHaveBeenCalled();expect(f.ports[0]!.calls).toHaveLength(before);expect(f.factory).toHaveBeenCalledOnce();
});
it.each(["limit=0","limit=1000","limit=x","cursor=Bearer%20private-history-token","other=1","limit=1&limit=2"])("rejects malformed history query %s before provider reads",async query=>{
 const f=await fixture({nativeReads:true}),run=await f.create("invalid-history");await f.start(run);const history=vi.spyOn(f.ports[0]!.port,"history"),response=await f.service.app.inject({url:`/api/runs/${run.id}/history?${query}`,headers:{authorization:"Bearer fixture-owner"}});expect(response.statusCode,response.body).toBe(400);expect(response.json().code).toBe("INVALID_HISTORY_REQUEST");expect(response.body).not.toContain("private-history-token");expect(history).not.toHaveBeenCalled();
});
it.each(["adapter","runtime","generation","lease","selection","reference","shutdown"] as const)("refuses a late history page after exact %s authority changes",async drift=>{
 const f=await fixture({nativeReads:true}),run=await f.create("history-drift"),session=await f.start(run),held=Promise.withResolvers<HistoryPage>(),history=vi.spyOn(f.ports[0]!.port,"history").mockImplementation(()=>held.promise),response=f.service.app.inject({url:`/api/runs/${run.id}/history`,headers:{authorization:"Bearer fixture-owner"}}).then(value=>value);let closing:Promise<void>|undefined;
 try{await vi.waitFor(()=>expect(history).toHaveBeenCalledOnce());if(drift==="adapter")registry(f.service).set("p",{interaction:f.ports[0]!.port} as AgentAdapter);else if(drift==="runtime")f.service["codexRuntimes"].get("p")!.beginShutdown();else if(drift==="shutdown")closing=f.service.stop();else if(drift==="selection"||drift==="reference")f.service.database.handle.prepare(drift==="selection"?"UPDATE entities SET document_json=json_set(document_json,'$.executionSelection.contextFingerprint',?) WHERE kind='run' AND id=?":"UPDATE entities SET document_json=json_set(document_json,'$.executionRef.branch',?) WHERE kind='run' AND id=?").run("out-of-band-change",run.id);else{const current=f.service.database.getEntity("run",run.id) as unknown as Run;f.service.database.saveEntity("run",run.id,json({...current,...(drift==="generation"?{generation:2}:{leaseId:"changed"})}));}
  held.resolve({version:1,nativeSessionId:session.nativeBinding!.nativeSessionId,state:"available",range:"native-history",source:"codex",completeness:"complete",entries:[{id:"late",kind:"assistant",text:"Late private history body"}]});const result=await response;expect(result.statusCode,result.body).toBe(["generation","lease","selection","reference"].includes(drift)?403:409);expect(result.body).not.toContain("Late private history body");expect(f.ports[0]!.calls.filter(method=>method==="turn/start")).toHaveLength(1);if(closing){await closing;f.holder.manualClose=true;}else expect(f.service.database.listEntities("native-history")).toEqual([]);
 }finally{held.resolve({version:1,nativeSessionId:session.nativeBinding!.nativeSessionId,state:"unknown",range:"native-history",source:"codex",completeness:"unknown",entries:[]});await response;await closing;}
});
it("keeps an authorized terminal Run history readable without acquiring execution authority",async()=>{
 const f=await fixture({nativeReads:true}),run=await f.create("terminal-history");await f.start(run);await endFixtureRun(f,run);const response=await f.service.app.inject({url:`/api/runs/${run.id}/history`,headers:{authorization:"Bearer fixture-owner"}});expect(response.statusCode,response.body).toBe(200);expect(response.json()).toMatchObject({source:"native",page:{state:"available",entries:[]}});expect(f.ports[0]!.calls.filter(method=>method==="turn/start")).toHaveLength(1);expect(f.ports[0]!.calls).not.toContain("thread/resume");expect(f.service.database.getEntity("run",run.id)).toMatchObject({state:"FAILED"});
});
// C1 paired shared-predicate regressions: invocation identity is independent of Run identity.
it("admits the reserved Codex invocation independently of Run and native-start journal IDs",async()=>{
 const f=await fixture(),p=await publication(f),runtime=f.service["codexRuntimes"].get("p")!,start=runtime.start.bind(runtime);
 const observed=vi.spyOn(runtime,"start").mockImplementation(input=>{const run=f.service.database.getEntity("run",f.service.workspaces.get(input.workspacePath)!.runId) as unknown as Run;expect(input.commandId).toBeTruthy();expect(input.commandId).not.toBe(run.id);expect(input.commandId).not.toBe(f.service["nativeInteractions"].startForRun(run.id)!.id);expect(f.service.database.getEntity("adapter-session",run.sessionId)).toMatchObject({id:run.sessionId,runId:run.id,nativeInvocationId:input.commandId});return start(input);});
 const response=await f.service.app.inject(p.request);expect(response.statusCode,response.body).toBe(200);const run=publishedRun(f,response.json());expect(observed).toHaveBeenCalledOnce();expect(new InteractionStore(f.service.database).binding(run.sessionId)?.executionRefId).toBe(run.executionRef!.id);expect(f.ports[0]!.calls.filter(method=>method==="turn/start")).toHaveLength(1);
});
it.each(["invocation","reserved-session","selection","reference","generation","attempt","lease"] as const)("keeps Codex %s drift refused after shared authority extraction",async drift=>{
 const f=await fixture(),run=await f.create("paired"),runtime=f.service["codexRuntimes"].get("p")!,start=runtime.start.bind(runtime);
 vi.spyOn(runtime,"start").mockImplementation(input=>{
  if(drift==="invocation")input.commandId="stale-invocation";
  else {const kind=drift==="reserved-session"?"adapter-session":"run",id=kind==="run"?run.id:run.sessionId,path=drift==="reserved-session"?"id":drift==="selection"?"executionSelection.selectedAt":drift==="reference"?"executionRef.pathRef":drift==="lease"?"leaseId":drift;const value=drift==="generation"||drift==="attempt"?2:"changed";
   f.service.database.handle.prepare("UPDATE entities SET document_json=json_set(document_json,?,json(?)) WHERE kind=? AND id=?").run("$."+path,JSON.stringify(value),kind,id);
  }return start(input);
 });await expect(f.start(run)).rejects.toMatchObject({creationOutcome:"not-created"});expect(f.factory).not.toHaveBeenCalled();
});

async function admitNative(f:Awaited<ReturnType<typeof fixture>>){
 return admitRhizaNative(f.service,async context=>{
  const catalog=normalizeCodexCatalog({data:[{model:"test-model",displayName:"Synthetic",isDefault:true,hidden:false,defaultReasoningEffort:"low",supportedReasoningEfforts:[{reasoningEffort:"low"}]}]},context,"synthetic-native-context",new Date().toISOString(),"codex-app-server");
  for(const entry of catalog.entries)entry.access="account-listed";return catalog;
 });
}
it.each(["initialize","binding"] as const)("disconnects an accepted RHIZA native %s waiter before dependent drains and preserves unknown callbacks",async phase=>{
 const held=Promise.withResolvers<void>(),entered=vi.fn(()=>held.promise),f=await fixture(phase==="initialize"?{initializeGate:entered}:{bindingGate:entered});
 const accepted=await admitNative(f);await vi.waitFor(()=>expect(entered).toHaveBeenCalledOnce());
 const run=f.service.database.listEntities("run")[0] as unknown as Run,close=vi.spyOn(f.service.database,"close");
 expect(f.service.database.getEntity("task-rhiza-binding",run.taskId)).toMatchObject({jobId:accepted.receipt.jobId});
 vi.spyOn(f.service["localResults"],"close").mockImplementation(()=>f.service["rhizaJobs"].drain());
 f.holder.manualClose=true;vi.useFakeTimers();
 try{
  const stopping=f.service.stop().catch(error=>error);await vi.advanceTimersByTimeAsync(5_001);const result=await stopping;
  if(phase==="binding"){expect(result).toMatchObject({code:"NATIVE_RUNTIME_CLEANUP_UNKNOWN"});expect(close).not.toHaveBeenCalled();expect(f.service.database.getEntity("rhiza-job",accepted.receipt.jobId)).toMatchObject({dispatch:{state:"unknown"}});}
  else expect(result).toBeUndefined();
  expect(f.ports[0]!.disconnect).toHaveBeenCalledOnce();expect(f.ports[0]!.calls).not.toContain("turn/start");
 }finally{held.resolve();vi.useRealTimers();await f.service["rhizaJobs"].drain();await new Promise(done=>setImmediate(done));if(!close.mock.calls.length)f.service.database.close();}
 expect(f.ports[0]!.calls).not.toContain("turn/start");
});
it.each((["initialize","binding"] as const).flatMap(phase=>(["grant","lease","lineage","runtime","adapter"] as const).map(drift=>({phase,drift}))))("refuses a RHIZA native prompt after $drift changes during $phase",async({phase,drift})=>{
 const held=Promise.withResolvers<void>(),entered=vi.fn(()=>held.promise),f=await fixture(phase==="initialize"?{initializeGate:entered}:{bindingGate:entered}),accepted=await admitNative(f);await vi.waitFor(()=>expect(entered).toHaveBeenCalledOnce());
 const run=f.service.database.listEntities("run")[0] as unknown as Run,runtime=f.service["codexRuntimes"].get("p")!,adapter=registry(f.service).get("p")!;
 if(drift==="grant"){const config=structuredClone(f.service.configuration.current().config);config.rhizaIngress!.clients[0]!.enabled=false;f.service.configuration.applyPlan(f.service.configuration.buildPlan(config,"owner","revoke synthetic client").id,{confirmed:true});}
 else if(drift==="lease")f.service.database.saveEntity("run",run.id,json({...run,leaseId:"replaced"}));
 else if(drift==="lineage"){
  expect(()=>f.service.database.saveEntity("task-rhiza-binding",run.taskId,json({version:1,jobId:"foreign",clientId:"client-a"}))).toThrow("Frozen RHIZA job authority cannot change");
  // Simulate out-of-band corruption after proving supported writes preserve the immutable association.
  f.service.database.handle.prepare("UPDATE entities SET document_json=json_set(document_json,'$.jobId','foreign') WHERE kind='task-rhiza-binding' AND id=?").run(run.taskId);
 }
 else if(drift==="runtime")f.service["codexRuntimes"].delete("p");else registry(f.service).set("p",{} as AgentAdapter);
 try{held.resolve();await f.service["rhizaJobs"].drain();expect(f.ports[0]!.calls).not.toContain("turn/start");expect(f.service.database.getEntity("rhiza-job",accepted.receipt.jobId)).toMatchObject({dispatch:{state:"unknown"}});expect(f.service.database.handle.prepare("SELECT COUNT(*) AS n FROM native_model_invocations").get()?.n).toBe(0);}
 finally{held.resolve();f.service["codexRuntimes"].set("p",runtime);registry(f.service).set("p",adapter);}
});
it("records the model once after the native Codex prompt receipt without fabricating owned-turn proof",async()=>{
 const f=await fixture(),accepted=await admitNative(f);await f.service["rhizaJobs"].drain();const run=f.service.database.listEntities("run")[0] as unknown as Run;
 expect(f.service.database.getEntity("rhiza-job",accepted.receipt.jobId)).toMatchObject({dispatch:{state:"observed",runId:run.id}});
 const adapterSession=f.service.database.getEntity("adapter-session",run.sessionId) as {nativeInvocationId:string;nativeBinding:unknown;modelInvocationId?:string};
 expect(adapterSession.nativeInvocationId).toBeTruthy();expect(adapterSession.nativeBinding).toEqual(new InteractionStore(f.service.database).binding(run.sessionId));
 const records=f.service.database.handle.prepare("SELECT record_json FROM native_model_invocations WHERE run_id=?").all(run.id).map(row=>JSON.parse(String(row.record_json)));
 expect(records).toEqual([expect.objectContaining({id:adapterSession.modelInvocationId,runId:run.id,sessionId:run.sessionId,backendId:"codex-app-server",kind:"start",model:expect.objectContaining({id:run.executionSelection?.requestedModel})})]);
 expect(f.service.database.handle.prepare("SELECT COUNT(*) AS n FROM native_turn_completions").get()?.n).toBe(0);
});
