import {useState,type FormEvent} from "react";
import {useQuery} from "@tanstack/react-query";
import type {MutationFence,NativeCommandReceipt,Run} from "@dispatcher/domain";
import {api,ApiError} from "./api.js";

interface Question {
  id:string;
  state:string;
  question:{text:string;choices:string[]};
  fence:MutationFence;
}

export function NativeQuestions({run,onReply}:{run:Run;onReply:()=>Promise<unknown>}):React.JSX.Element|null {
  const path=`/api/agents/profiles/${encodeURIComponent(run.profileId)}/sessions/${encodeURIComponent(run.sessionId)}/requests`;
  const query=useQuery({
    queryKey:["native-questions",run.id,run.sessionId,run.generation,run.leaseId],
    queryFn:()=>api<{requests:Array<Partial<Question>&{id:string;type:string}>}>(path),
    retry:false,
    refetchInterval:3000,
  });
  const [message,setMessage]=useState("");
  const [submitted,setSubmitted]=useState<string>();
  const questions=(query.data?.requests??[]).filter((item):item is Question&{type:string}=>
    item.type==="input"&&item.state==="pending"&&item.id!==submitted&&Boolean(item.question&&item.fence?.runId===run.id&&item.fence.sessionId===run.sessionId&&item.fence.generation===run.generation&&item.fence.leaseId===run.leaseId));
  if(!questions.length&&!message&&!query.error)return null;
  return <section className="detail-section" aria-label="Codex 提问">
    <h3>Codex 提问</h3>
    {query.error&&<p role="alert">暂时无法读取问题。<button onClick={()=>void query.refetch()}>重新读取</button></p>}
    {!query.error&&questions.map(item=><QuestionReply key={item.id} item={item} path={path} onResult={(status,remove)=>{
      setMessage(status);
      if(remove)setSubmitted(item.id);
      void query.refetch();
      void onReply();
    }}/>)}
    {message&&<p role="status">{message}</p>}
  </section>;
}

function QuestionReply({item,path,onResult}:{item:Question;path:string;onResult:(message:string,remove:boolean)=>void}):React.JSX.Element {
  const [answer,setAnswer]=useState("");
  const [busy,setBusy]=useState(false);
  async function reply(event:FormEvent):Promise<void> {
    event.preventDefault();
    if(busy||!answer.trim())return;
    setBusy(true);
    try{
      const {receipt}=await api<{receipt:NativeCommandReceipt}>(`${path}/${encodeURIComponent(item.id)}/respond`,{
        method:"POST",
        body:JSON.stringify({fence:{...item.fence,commandId:crypto.randomUUID()},choice:{kind:"text",text:answer.trim()}}),
      });
      onResult(receipt.state==="unknown"?"回复结果待确认。请查看原回合进度。":receipt.state==="rejected"?"回复被拒绝。请刷新后查看当前问题。":"回复已提交到原回合。",receipt.state!=="rejected");
    }catch(error){
      const rejected=error instanceof ApiError&&error.status>=400&&error.status<500&&error.code!=="NATIVE_COMMAND_OUTCOME_UNKNOWN";
      onResult(rejected?"回复被拒绝。请刷新后查看当前问题。":"回复结果待确认。请查看原回合进度。",!rejected);
    }finally{setBusy(false);}
  }
  return <form className="workflow-card" onSubmit={event=>void reply(event)}>
    <p>{item.question.text}</p>
    {item.question.choices.length>0&&<div className="page-actions" aria-label="备选答案">{item.question.choices.map(choice=><button key={choice} type="button" disabled={busy} onClick={()=>setAnswer(choice)}>{choice}</button>)}</div>}
    <label>回复<textarea value={answer} maxLength={4096} disabled={busy} onChange={event=>setAnswer(event.target.value)} required /></label>
    <button className="primary" type="submit" disabled={busy||!answer.trim()}>{busy?"正在发送…":"回复 Codex"}</button>
  </form>;
}
