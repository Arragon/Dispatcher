import type {NativeModelInvocation} from "@dispatcher/domain";
import {AdapterContractError,type AdapterSession} from "./contracts.js";
import type {SessionStore} from "./generic.js";

/** Record an owned submission or validated backend receipt. Keep prompt, argv and credentials out of the ledger. */
export function recordModelInvocation(store:SessionStore,session:AdapterSession,kind:NativeModelInvocation["kind"],model:NativeModelInvocation["model"],invokedAt=new Date().toISOString()):void {
  if(!session.turnId||!session.profileId)throw new AdapterContractError("MODEL_INVOCATION_UNKNOWN","Invocation identity is missing");
  const record:NativeModelInvocation={version:1,id:session.turnId,sessionId:session.id,runId:session.runId,profileId:session.profileId,backendId:session.backendId,kind,invokedAt,model:structuredClone(model),
    ...(session.providerSessionId?{nativeSessionId:session.providerSessionId}:{}),...(session.execution?{execution:structuredClone(session.execution)}:{}),...(session.executionSelection?{executionSelection:structuredClone(session.executionSelection)}:{})};
  if(record.executionSelection)delete record.executionSelection.routingDecision;
  store.recordModelInvocation?.(record);
  session.modelInvocationId=record.id;
}
