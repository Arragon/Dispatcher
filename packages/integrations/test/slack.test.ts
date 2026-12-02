import { createHmac } from "node:crypto";
import { DispatcherDatabase } from "@dispatcher/persistence";
import { describe, expect, it, vi } from "vitest";
import {
  AttentionNotificationPolicy,
  ConnectorError,
  ConversationBindingService,
  MemoryMessagingStateStore,
  MessagingIdentityService,
  SecureDashboardLinkIssuer,
  SlackMessagingConnector,
  SlackPostJournal,
  type SlackConnectorOptions,
} from "../src/index.js";

const fixedNow = new Date("2026-09-22T12:00:00.000Z");
const signingSecret = "signing-secret";
const timestamp = String(Math.floor(fixedNow.getTime() / 1_000));

function connector(fetcher: SlackConnectorOptions["fetch"] = async () => new Response(JSON.stringify({ ok: true, ts: "123.456" }), { status: 200 }),
  options: Partial<SlackConnectorOptions> = {}): SlackMessagingConnector {
  return new SlackMessagingConnector({
    instance: { id: "slack-main", definitionId: "messaging.slack", kind: "messaging", displayName: "Slack", enabled: true, health: "HEALTHY", revision: 1, updatedAt: fixedNow.toISOString() },
    signingSecretRef: "secret://slack/signing",
    botTokenRef: "secret://slack/bot",
    resolveSecret: async (reference) => reference.endsWith("signing") ? signingSecret : "xoxb-hidden",
    fetch: fetcher,
    clock: () => fixedNow,
    ...options,
  });
}

function signed(body: string): Record<string, string> {
  return {
    "content-type": "application/json",
    "x-slack-request-timestamp": timestamp,
    "x-slack-signature": `v0=${createHmac("sha256", signingSecret).update(`v0:${timestamp}:${body}`).digest("hex")}`,
  };
}

describe("Slack MessagingAdapter v1", () => {
  it("verifies exact raw bytes, normalizes threads and rejects replay", async () => {
    const adapter = connector();
    const body = JSON.stringify({ event_id: "Ev1", event: { type: "message", ts: "100.1", thread_ts: "99.9", channel: "C1", user: "U1", text: "task status INH-42" } });
    await expect(adapter.ingress(Buffer.from(body), signed(body))).resolves.toMatchObject({
      kind: "message",
      message: { conversationId: "C1", threadId: "99.9", principalExternalId: "U1", text: "task status INH-42", idempotencyKey: "slack-main:Ev1" },
    });
    await expect(adapter.ingress(Buffer.from(body), signed(body))).rejects.toMatchObject({ code: "CONFLICT" });
    const altered = `${body} `;
    await expect(adapter.ingress(Buffer.from(altered), signed(body))).rejects.toMatchObject({ code: "AUTH" });
  });

  it("deduplicates outbound replies and keeps tokens out of results", async () => {
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ ok: true, ts: "123.456" }), { status: 200 }));
    const adapter = connector(fetcher);
    const first = await adapter.reply!({ channel: "C1", threadId: "99.9", text: "Ready" }, "reply-1");
    const duplicate = await adapter.reply!({ channel: "C1", threadId: "99.9", text: "Ready" }, "reply-1");
    expect(first).toEqual(duplicate);
    expect(fetcher).toHaveBeenCalledOnce();
    expect(JSON.stringify(first)).not.toContain("xoxb-hidden");
  });

  it("holds a lost Slack reply after restarting and never retries it on a different route", async () => {
    const db = new DispatcherDatabase(":memory:");
    try {
      const lost = vi.fn(async () => { throw Error("private provider response was lost"); });
      const adapter = connector(lost, { postJournal: new SlackPostJournal(db) });
      const message = { channel: "C1", threadId: "99.9", text: "some private text" };
      await expect(adapter.reply(message, "stable-ack")).rejects.toThrow(/outcome is unknown/i);
      const freshFetch = vi.fn(async () => new Response(JSON.stringify({ ok: true, ts: "123.456" })));
      const restarted = connector(freshFetch, { postJournal: new SlackPostJournal(db) });
      await expect(restarted.reply({ ...message, text: "different generated reply" }, "stable-ack")).rejects.toThrow(/outcome is unknown/i);
      await expect(restarted.reply({ ...message, channel: "C2" }, "stable-ack")).rejects.toThrow(/changed/i);
      expect(lost).toHaveBeenCalledOnce();
      expect(freshFetch).not.toHaveBeenCalled();
      expect(JSON.stringify(db.listEntities("slack-post"))).not.toContain(message.text);
    } finally { db.close(); }
  });

  it("remembers a 429 retry window, stamps the accepted reply, and reuses its saved ID", async () => {
    const db = new DispatcherDatabase(":memory:");
    try {
      let now = fixedNow, limited = true, connectorContext = "initial-config";
      const fetcher = vi.fn<NonNullable<SlackConnectorOptions["fetch"]>>(async () => limited
        ? new Response(null, { status: 429, headers: { "Retry-After": "2" } })
        : new Response(JSON.stringify({ ok: true, ts: "123.456", channel: "C1" })));
      const make = () => connector(fetcher, { postJournal: new SlackPostJournal(db), clock: () => now,
        postContext: () => connectorContext });
      const message = { channel: "C1", threadId: "99.9", text: "Ready" };
      await expect(make().reply(message, "rate-limit")).rejects.toMatchObject({ code: "RATE_LIMITED" });
      limited = false;
      await expect(make().reply(message, "rate-limit")).rejects.toMatchObject({ code: "RATE_LIMITED" });
      connectorContext = "updated-display-setting";
      await expect(make().reply({ ...message, channel: "C2" }, "another-post")).rejects.toMatchObject({ code: "RATE_LIMITED" });
      connectorContext = "initial-config";
      expect(fetcher).toHaveBeenCalledOnce();
      now = new Date(now.getTime() + 2_000);
      expect(await make().reply({ ...message, text: "Freshly rendered" }, "rate-limit")).toEqual({ externalMessageId: "123.456" });
      expect(await make().reply(message, "rate-limit")).toEqual({ externalMessageId: "123.456" });
      expect(fetcher).toHaveBeenCalledTimes(2);
      const body = JSON.parse(String(fetcher.mock.calls[1]?.[1]?.body));
      expect(body).toMatchObject({ text: "Freshly rendered", thread_ts: "99.9", metadata: {
        event_type: "dispatcher_message", event_payload: { dispatch_id: expect.stringMatching(/^[a-f0-9]{64}$/) },
      } });
    } finally { db.close(); }
  });

  it("rechecks the caller's authority after loading credentials and before recording or sending", async () => {
    const db = new DispatcherDatabase(":memory:");
    try {
      let current = true;
      const fetcher = vi.fn();
      const adapter = connector(fetcher, { postJournal: new SlackPostJournal(db),
        resolveSecret: async () => { current = false; return "fixture"; } });
      await expect(adapter.reply({ channel: "C1", text: "Recovery update", assertCurrent: () => {
        if (!current) throw Error("Run authority changed");
      } }, "stale-recovery")).rejects.toThrow("Run authority changed");
      expect(fetcher).not.toHaveBeenCalled();
      expect(db.listEntities("slack-post")).toEqual([]);
    } finally { db.close(); }
  });

  it("uploads declared files once in the original thread", async () => {
    const fetcher = vi.fn(async (input: string | URL | Request) => new Response(JSON.stringify(String(input).endsWith("/files.upload") ? { ok: true, file: { id: "F1" } } : { ok: true, ts: "123.456" }), { status: 200 }));
    const adapter = connector(fetcher);
    const message = { channel: "C1", threadId: "99.9", text: "Evidence", files: [{ name: "gate.txt", content: new TextEncoder().encode("passed"), mediaType: "text/plain" }] };
    await adapter.reply!(message, "reply-file-1");
    await adapter.reply!(message, "reply-file-1");
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(String(fetcher.mock.calls[1]![0]).endsWith("/files.upload")).toBe(true);
    expect(fetcher.mock.calls[1]![1]?.body).toBeInstanceOf(FormData);
  });

  it("enforces linked principals, one intervention per thread and stale generation checks", () => {
    const store = new MemoryMessagingStateStore();
    const identities = new MessagingIdentityService(store);
    expect(() => identities.authorize("slack-main", "U1")).toThrow(ConnectorError);
    identities.link({ connectorInstanceId: "slack-main", externalPrincipalId: "U1", principalId: "user-1", roles: ["operator"] });
    expect(identities.authorize("slack-main", "U1", "operator")).toMatchObject({ principalId: "user-1" });
    const conversations = new ConversationBindingService(store);
    const waiting = conversations.bind({ connectorInstanceId: "slack-main", conversationId: "C1", threadId: "T1", taskId: "task-1", runId: "run-1", sessionId: "session-1", generation: 3, state: "WAITING_USER" });
    expect(() => conversations.resume(waiting.id, { expectedRevision: 1, generation: 2 })).toThrow(ConnectorError);
    expect(conversations.resume(waiting.id, { expectedRevision: 1, generation: 3 })).toMatchObject({ state: "ACTIVE", revision: 2, sessionId: "session-1" });
  });

  it("notifies attention states once per cooldown and issues short-lived dashboard tickets", () => {
    const policy = new AttentionNotificationPolicy(1_000);
    expect(policy.shouldNotify({ taskId: "task-1", state: "RUNNING", generation: 1, now: fixedNow })).toBe(false);
    expect(policy.shouldNotify({ taskId: "task-1", state: "WAITING_USER", generation: 1, now: fixedNow })).toBe(true);
    expect(policy.shouldNotify({ taskId: "task-1", state: "WAITING_USER", generation: 1, now: fixedNow })).toBe(false);
    expect(policy.shouldNotify({ taskId: "task-1", state: "REVIEW_READY", generation: 1, now: fixedNow })).toBe(true);
    expect(policy.shouldNotify({ taskId: "connector-1", state: "SYNC_CONFLICT", generation: 1, now: fixedNow })).toBe(true);
    expect(policy.shouldNotify({ taskId: "runner-1", state: "RUNNER_OFFLINE", generation: 1, now: fixedNow })).toBe(true);
    const issuer = new SecureDashboardLinkIssuer("https://dispatcher.example", "ticket-key");
    const url = new URL(issuer.issue({ principalId: "user-1", taskId: "task-1", expiresAt: "2026-09-22T12:05:00.000Z" }));
    expect(issuer.verify(url.searchParams.get("ticket")!, fixedNow)).toMatchObject({ principalId: "user-1", taskId: "task-1" });
    expect(url.toString()).not.toContain("xoxb");
  });
});

describe("ConversationBinding optional control epoch", () => {
  const input = {
    connectorInstanceId: "slack-main", conversationId: "C1", threadId: "T1",
    taskId: "task-1", runId: "run-1", sessionId: "exact-native-session",
    generation: 3, state: "WAITING_USER" as const,
  };
  type BindInput = Parameters<ConversationBindingService["bind"]>[0] & { controlEpoch?: number };

  it("leaves genuinely legacy bindings without an epoch and accepts a first epoch of zero", () => {
    const store = new MemoryMessagingStateStore();
    const conversations = new ConversationBindingService(store);
    const legacy = conversations.bind(input, fixedNow.toISOString());
    expect(legacy).toEqual({ ...input, id: "slack-main:C1:T1", revision: 1, updatedAt: fixedNow.toISOString() });
    expect(legacy).not.toHaveProperty("controlEpoch");
    expect(conversations.bind(input, fixedNow.toISOString())).toEqual(legacy);
    const zero = conversations.bind({ ...input, threadId: "T0", controlEpoch: 0 } as BindInput, fixedNow.toISOString());
    expect(zero).toEqual({ ...input, threadId: "T0", controlEpoch: 0, id: "slack-main:C1:T0", revision: 1, updatedAt: fixedNow.toISOString() });
    expect(store.getConversation(zero.id)).toEqual(zero);
  });

  it("increments revision once per effective epoch change and fences stale resumes", () => {
    const store = new MemoryMessagingStateStore();
    const conversations = new ConversationBindingService(store);
    const legacy = conversations.bind(input, fixedNow.toISOString());
    const known = conversations.bind({ ...input, controlEpoch: 1 } as BindInput, "2026-09-22T12:00:01.000Z");
    expect(known).toEqual({ ...input, controlEpoch: 1, id: legacy.id, revision: 2, updatedAt: "2026-09-22T12:00:01.000Z" });
    expect(conversations.bind({ ...input, controlEpoch: 1 } as BindInput, known.updatedAt)).toEqual(known);
    const omitted = conversations.bind({ ...input, state: "ACTIVE" }, "2026-09-22T12:00:02.000Z");
    expect(omitted).toEqual({ ...known, state: "ACTIVE", updatedAt: "2026-09-22T12:00:02.000Z" });
    const advanced = conversations.bind({ ...input, controlEpoch: 2 } as BindInput, "2026-09-22T12:00:03.000Z");
    expect(advanced).toEqual({ ...known, controlEpoch: 2, revision: 3, updatedAt: "2026-09-22T12:00:03.000Z" });
    expect(() => conversations.resume(advanced.id, { expectedRevision: known.revision, generation: input.generation })).toThrowError(expect.objectContaining({ code: "CONFLICT" }));
    expect(store.getConversation(advanced.id)).toEqual(advanced);
    const resumed = conversations.resume(advanced.id, { expectedRevision: advanced.revision, generation: input.generation }, "2026-09-22T12:00:04.000Z");
    expect(resumed).toEqual({ ...advanced, state: "ACTIVE", revision: 4, updatedAt: "2026-09-22T12:00:04.000Z" });
    expect(() => conversations.resume(advanced.id, { expectedRevision: resumed.revision, generation: input.generation })).toThrowError(expect.objectContaining({ code: "CONFLICT" }));
    expect(store.getConversation(advanced.id)).toEqual(resumed);
  });

  it.each([-1, 0.5, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1, "1", null, true, {}])("rejects invalid epoch %s before writing a new or existing binding", (invalid) => {
    const store = new MemoryMessagingStateStore();
    const conversations = new ConversationBindingService(store);
    const current = conversations.bind({ ...input, controlEpoch: 1 } as BindInput, fixedNow.toISOString());
    const save = vi.spyOn(store, "saveConversation");
    for (const threadId of [input.threadId, "new-thread"]) {
      const id = `${input.connectorInstanceId}:${input.conversationId}:${threadId}`;
      const before = store.getConversation(id);
      expect(() => conversations.bind({ ...input, threadId, controlEpoch: invalid as unknown as number } as BindInput)).toThrowError(expect.objectContaining({ name: "ConnectorError", code: "CONFLICT" }));
      expect(store.getConversation(id)).toEqual(before);
    }
    expect(store.getConversation(current.id)).toEqual(current);
    expect(save).not.toHaveBeenCalled();
  });

  it("rejects epoch regression without mutating any stored binding field", () => {
    const store = new MemoryMessagingStateStore();
    const conversations = new ConversationBindingService(store);
    const current = conversations.bind({ ...input, controlEpoch: 1 } as BindInput, fixedNow.toISOString());
    const save = vi.spyOn(store, "saveConversation");
    expect(() => conversations.bind({ ...input, sessionId: "must-not-replace", state: "ACTIVE", controlEpoch: 0 } as BindInput)).toThrowError(expect.objectContaining({ code: "CONFLICT" }));
    expect(store.getConversation(current.id)).toEqual(current);
    expect(save).not.toHaveBeenCalled();
  });

  it.each([
    { taskId: "other-task" }, { runId: "other-run" }, { generation: 4 },
  ])("preserves intervention conflict checks for %s", (changed) => {
    const store = new MemoryMessagingStateStore();
    const conversations = new ConversationBindingService(store);
    const current = conversations.bind({ ...input, controlEpoch: 1 } as BindInput, fixedNow.toISOString());
    const save = vi.spyOn(store, "saveConversation");
    expect(() => conversations.bind({ ...input, ...changed, controlEpoch: 2 } as BindInput)).toThrowError(expect.objectContaining({ code: "CONFLICT" }));
    expect(store.getConversation(current.id)).toEqual(current);
    expect(save).not.toHaveBeenCalled();
  });
});

it.each([0,7,undefined])("normalizes a signed Slack action's optional control epoch %s",async controlEpoch=>{
  const body=JSON.stringify({type:"block_actions",user:{id:"U1"},channel:{id:"C1"},container:{message_ts:"10",thread_ts:"9"},actions:[{action_id:"workflow.approve",value:JSON.stringify({expectedRevision:3,generation:1,...(controlEpoch===undefined?{}:{controlEpoch})})}]});
  const result=await connector().ingress(Buffer.from(body),signed(body));
  expect(result.message?.action).toEqual({id:"workflow.approve",value:JSON.stringify({expectedRevision:3,generation:1,...(controlEpoch===undefined?{}:{controlEpoch})}),expectedRevision:3,generation:1,...(controlEpoch===undefined?{}:{controlEpoch})});
  if(controlEpoch===undefined)expect(Object.hasOwn(result.message!.action!,"controlEpoch")).toBe(false);
});
it.each([-1,1.5,Number.MAX_SAFE_INTEGER+1,"2",null])("rejects invalid supplied signed Slack control epoch %j",async controlEpoch=>{
  const body=JSON.stringify({type:"block_actions",user:{id:"U1"},channel:{id:"C1"},container:{message_ts:"10"},actions:[{action_id:"control",value:JSON.stringify({controlEpoch})}]});
  await expect(connector().ingress(Buffer.from(body),signed(body))).rejects.toMatchObject({code:"INVALID_EVENT"});
});
