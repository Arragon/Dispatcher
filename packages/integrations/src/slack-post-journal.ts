import { randomUUID } from "node:crypto";
import type { DispatcherDatabase } from "@dispatcher/persistence";
import { ConnectorError } from "./contracts.js";

export const SLACK_POST_KIND = "slack-post";
const SLACK_POST_RATE_KIND = "slack-post-rate";

interface PostIdentity {
  id: string;
  connectorId: string;
  rateKey: string;
  routeHash: string;
  requestHash: string;
  channel: string;
  threadId?: string;
}

type PostOutcome =
  | { state: "SENDING" }
  | { state: "SENT"; messageId: string }
  | { state: "RETRY"; retryAt: number };

type PostRecord = PostIdentity & { version: 1; attemptId: string } & PostOutcome;

export class SlackPostUnconfirmed extends ConnectorError {
  constructor(readonly deliveryId?: string, message = "Slack post outcome is unknown. Verify the existing message before trying to send it again.") {
    super("TEMPORARY", message, {
      retryable: false, operation: "write",
    });
  }
}

/** A Slack request can leave the process only after its unique attempt commits. */
export class SlackPostJournal {
  constructor(private readonly db: DispatcherDatabase) {}

  read(id: string): PostRecord | undefined {
    return this.db.getEntity(SLACK_POST_KIND, id) as unknown as PostRecord | undefined;
  }

  private rateLimit(rateKey: string): number {
    const limit = this.db.getEntity(SLACK_POST_RATE_KIND, rateKey) as { retryAt?: number } | undefined;
    return limit?.retryAt !== undefined && Number.isSafeInteger(limit.retryAt) ? limit.retryAt : 0;
  }

  receipt(identity: PostIdentity, now: number): string | undefined {
    const stored = this.read(identity.id);
    let notBefore = this.rateLimit(identity.rateKey);
    if (stored !== undefined) {
      if (stored?.version !== 1 || stored.id !== identity.id || stored.connectorId !== identity.connectorId ||
          stored.rateKey !== identity.rateKey || stored.routeHash !== identity.routeHash || stored.channel !== identity.channel ||
          stored.threadId !== identity.threadId) {
        throw new SlackPostUnconfirmed(identity.id, "Slack post target or credential context changed. Verify the original delivery.");
      }
      if (stored.state === "SENT" && typeof stored.messageId === "string" && stored.messageId) return stored.messageId;
      if (stored.state !== "RETRY" || !Number.isSafeInteger(stored.retryAt)) throw new SlackPostUnconfirmed(identity.id);
      notBefore = Math.max(notBefore, stored.retryAt);
    }
    if (notBefore > now) {
      throw new ConnectorError("RATE_LIMITED", "Slack is still rate-limiting this post.", {
        retryable: true, retryAfterMs: notBefore - now, operation: "write",
      });
    }
    return undefined;
  }

  begin(identity: PostIdentity, now: number): { messageId: string } | { attemptId: string } {
    if (this.db.handle.isTransaction) throw new Error("SLACK_POST_REQUIRES_COMMITTED_INTENT");
    return this.db.transaction(() => {
      const messageId = this.receipt(identity, now);
      if (messageId) return { messageId };
      // A refused attempt did not reach Slack. A later attempt can render a
      // fresh reply for the same intent and route, such as a secure input link.
      const attemptId = randomUUID();
      this.db.saveEntity(SLACK_POST_KIND, identity.id, { ...identity, version: 1, attemptId, state: "SENDING" },
        new Date(now).toISOString());
      return { attemptId };
    });
  }

  finish(identity: PostIdentity, attemptId: string, outcome: Exclude<PostOutcome, { state: "SENDING" }> | undefined, now: number) {
    this.db.transaction(() => {
      const stored = this.read(identity.id);
      if (stored?.state !== "SENDING" || stored.attemptId !== attemptId ||
          stored.routeHash !== identity.routeHash || stored.requestHash !== identity.requestHash) {
        throw new SlackPostUnconfirmed(identity.id);
      }
      if (outcome) {
        this.db.saveEntity(SLACK_POST_KIND, identity.id, { ...identity, version: 1, attemptId, ...outcome },
          new Date(now).toISOString());
        if (outcome.state === "RETRY") {
          const retryAt = Math.max(this.rateLimit(identity.rateKey), outcome.retryAt);
          this.db.saveEntity(SLACK_POST_RATE_KIND, identity.rateKey, { retryAt }, new Date(now).toISOString());
        }
      } else {
        // Only a provider-confirmed refusal can release an attempted post.
        this.db.handle.prepare("DELETE FROM entities WHERE kind=? AND id=?").run(SLACK_POST_KIND, identity.id);
      }
    });
  }
}
