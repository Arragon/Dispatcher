import { childExecutionEnvironment } from "@dispatcher/shared";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
const execute=promisify(execFile);
export function gitInspectionEnvironment():NodeJS.ProcessEnv {const env=childExecutionEnvironment(process.env);for(const key of Object.keys(env))if(key.startsWith("GIT_"))delete env[key];return {...env,GIT_OPTIONAL_LOCKS:"0",GIT_NO_LAZY_FETCH:"1",GIT_TERMINAL_PROMPT:"0"};}

export function gitUrlRewriteConfigured(keys:string):boolean {return keys.split("\0").some(key=>/^url\.[\s\S]*\.(insteadof|pushinsteadof)$/i.test(key));}

type StatusQuery = (args: string[], remainingMs: number) => Promise<string>;

function boundedQuery(query: StatusQuery, timeoutMs: number): (args: string[]) => Promise<string> {
 const deadline = Date.now() + timeoutMs;
 return args => {
  const remainingMs = deadline - Date.now();
  if (remainingMs < 1) throw Error("GIT_INSPECTION_TIMEOUT");
  return query(args, remainingMs);
 };
}

async function checkWorkspaceStatusPolicy(git: (args: string[]) => Promise<string>): Promise<void> {
 // Git status can invoke clean/process filters even without optional index locks.
 // Config includes/global drivers count too; an unqualified driver fails closed.
 // Both policy reads are passive. Settle every started query, including sync failures.
 const group=(commands:string[][])=>Promise.allSettled(commands.map(args=>Promise.resolve().then(()=>git(args))));
 const policies=await group([["config","--null","--get-regexp","^filter\\."],["config","--null","--get-regexp","^(extensions\\.partialclone|remote\\..*\\.promisor)$"]]);
 const policyOutput=policies.map(result=>{if(result.status==="fulfilled")return result.value;if((result.reason as {code?:unknown}).code===1)return "";throw result.reason;});
 if(policyOutput[0])throw Error("UNTRUSTED_GIT_FILTER_CONFIG");
 if(policyOutput[1])throw Error("UNQUALIFIED_GIT_PARTIAL_CLONE");
 // Index and HEAD reads are independent; neither visits submodule worktrees.
 // Their complete policy barrier must settle before status can traverse them.
 const gitlinks=await group([["ls-files","--stage","-z"],["ls-tree","-r","-z","HEAD"]]);
 const gitlinkOutput=gitlinks.map(result=>{if(result.status==="rejected")throw result.reason;return result.value;});
 if(gitlinkOutput.some(stdout=>stdout.split("\0").some(entry=>entry.startsWith("160000 "))))throw Error("UNQUALIFIED_GIT_SUBMODULE");
}

export async function assertWorkspaceStatusPolicy(query: StatusQuery, timeoutMs = 10_000): Promise<void> {
 await checkWorkspaceStatusPolicy(boundedQuery(query, timeoutMs));
}

export async function readWorkspaceStatus(path: string, timeoutMs = 10_000, query?: StatusQuery): Promise<string> {
 const options = { maxBuffer: 256 * 1024, env: gitInspectionEnvironment() };
 const git = boundedQuery(query ?? (async (args, timeout) => (await execute(
  "git", ["-C", path, "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", ...args],
  { ...options, timeout },
 )).stdout), timeoutMs);
 await checkWorkspaceStatusPolicy(git);
 return git(["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored=matching"]);
}
