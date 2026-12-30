import type { Comment, CommentHook, CommentReply } from "../core/index.js";

export interface WebhookHookOptions {
  url: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
}

/**
 * Pushes comment lifecycle events to an external HTTP endpoint (e.g. a local agent daemon,
 * pi extension listener, Slack bridge, or GitHub Issue bot).
 */
export function createWebhookHook(options: WebhookHookOptions): CommentHook {
  const send = async (event: string, payload: unknown) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 5000);
    timer.unref?.();
    try {
      const res = await fetch(options.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(options.headers ?? {}),
        },
        body: JSON.stringify({ event, timestamp: new Date().toISOString(), payload }),
        signal: controller.signal,
      });
      if (!res.ok) {
        console.warn(
          `[sitenote:webhook] Delivery of ${event} to ${options.url} returned HTTP ${res.status}`,
        );
      }
    } catch (err) {
      console.warn(`[sitenote:webhook] Failed to deliver ${event} to ${options.url}:`, err);
    } finally {
      clearTimeout(timer);
    }
  };

  return {
    name: `webhook(${options.url})`,
    onCommentCreated: (comment: Comment) => send("comment.created", { comment }),
    onCommentUpdated: (comment: Comment) => send("comment.updated", { comment }),
    onReplyAdded: (comment: Comment, reply: CommentReply) =>
      send("comment.replied", { comment, reply }),
    onCommentDeleted: (id: string, pagePath?: string) =>
      send("comment.deleted", { id, ...(pagePath ? { pagePath } : {}) }),
  };
}

export function createConsoleLogHook(): CommentHook {
  return {
    name: "console-log",
    onCommentCreated(comment) {
      const target =
        comment.target.mode === "element"
          ? `<${comment.target.tagName}> ${comment.target.selector}`
          : "page";
      console.log(
        `[sitenote] +comment ${comment.id.slice(0, 8)} on ${comment.pagePath} (${target}): ${comment.body}`,
      );
    },
    onCommentUpdated(comment) {
      console.log(`[sitenote] ~comment ${comment.id.slice(0, 8)} status=${comment.status}`);
    },
    onReplyAdded(comment, reply) {
      console.log(`[sitenote] +reply on ${comment.id.slice(0, 8)}: ${reply.body}`);
    },
  };
}
