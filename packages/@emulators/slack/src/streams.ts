import type { Store, WebhookDispatcher } from "@emulators/core";
import { isCodeChannel, upsertAgentSessionForStatus } from "./agent-sessions.js";
import { slackNowMs } from "./clock.js";
import type {
  SlackChatStream,
  SlackJsonObject,
  SlackMessage,
  SlackStreamTask,
  SlackStreamTaskStatus,
} from "./entities.js";
import { dispatchSlackEvent } from "./events.js";
import { findSlackThreadParent, formatSlackMessage, slackBotMessageFields } from "./helpers.js";
import { getSlackStore } from "./store.js";

export const STREAM_TIMEOUT_MS = 10 * 60 * 1000;
export const STREAM_MARKDOWN_TEXT_LIMIT = 12_000;
export const STREAM_MAX_UNIQUE_TASKS = 50;
export const STREAM_MAX_TASK_SOURCES = 50;
export const STREAM_TASK_FIELD_LIMIT = 12_000;
export const STREAM_MAX_CHUNK_BLOCKS = 50;
export const STREAM_MAX_STOP_BLOCKS = 50;

const VALID_TASK_STATUSES = new Set<SlackStreamTaskStatus>(["pending", "in_progress", "complete", "error"]);

export interface StreamPayloadApplyResult {
  error?: string;
  warnings: string[];
  markdown_text: string;
  plan_title?: string;
  tasks: SlackStreamTask[];
  chunk_blocks: SlackJsonObject[];
}

export function applyStreamPayload(
  current: {
    markdown_text: string;
    plan_title?: string;
    tasks: SlackStreamTask[];
    chunk_blocks: SlackJsonObject[];
  },
  input: {
    markdown_text?: string;
    chunks?: unknown[];
  },
): StreamPayloadApplyResult {
  let nextText = current.markdown_text;
  let nextPlanTitle = current.plan_title;
  const nextTasks = current.tasks.map((t) => ({ ...t }));
  const nextChunkBlocks = [...current.chunk_blocks];
  const warnings: string[] = [];

  if (input.markdown_text !== undefined) {
    nextText += input.markdown_text;
    if (Array.from(nextText).length > STREAM_MARKDOWN_TEXT_LIMIT) {
      return { error: "msg_too_long", warnings: [], ...current };
    }
  }

  if (input.chunks !== undefined) {
    let droppedTasks = false;
    let droppedBlocks = false;

    for (const rawChunk of input.chunks) {
      if (!isObject(rawChunk) || typeof rawChunk.type !== "string") {
        return { error: "invalid_chunks", warnings: [], ...current };
      }

      if (rawChunk.type === "markdown_text") {
        if (typeof rawChunk.text !== "string") {
          return { error: "invalid_chunks", warnings: [], ...current };
        }
        nextText += rawChunk.text;
        if (Array.from(nextText).length > STREAM_MARKDOWN_TEXT_LIMIT) {
          return { error: "msg_too_long", warnings: [], ...current };
        }
      } else if (rawChunk.type === "task_update") {
        if (
          typeof rawChunk.id !== "string" ||
          !rawChunk.id ||
          typeof rawChunk.title !== "string" ||
          typeof rawChunk.status !== "string" ||
          !VALID_TASK_STATUSES.has(rawChunk.status as SlackStreamTaskStatus)
        ) {
          return { error: "invalid_chunks", warnings: [], ...current };
        }
        if (rawChunk.sources !== undefined) {
          if (!Array.isArray(rawChunk.sources) || rawChunk.sources.some((s) => !isObject(s))) {
            return { error: "invalid_chunks", warnings: [], ...current };
          }
          if (rawChunk.sources.length > STREAM_MAX_TASK_SOURCES) {
            return { error: "invalid_arguments", warnings: [], ...current };
          }
        }
        if (rawChunk.details !== undefined && typeof rawChunk.details !== "string") {
          return { error: "invalid_chunks", warnings: [], ...current };
        }
        if (rawChunk.output !== undefined && typeof rawChunk.output !== "string") {
          return { error: "invalid_chunks", warnings: [], ...current };
        }

        const existingIndex = nextTasks.findIndex((t) => t.id === rawChunk.id);
        if (existingIndex < 0 && nextTasks.length >= STREAM_MAX_UNIQUE_TASKS) {
          droppedTasks = true;
          continue;
        }

        const details =
          typeof rawChunk.details === "string" && Array.from(rawChunk.details).length <= STREAM_TASK_FIELD_LIMIT
            ? rawChunk.details
            : undefined;
        const output =
          typeof rawChunk.output === "string" && Array.from(rawChunk.output).length <= STREAM_TASK_FIELD_LIMIT
            ? rawChunk.output
            : undefined;

        const updatedTask: SlackStreamTask = {
          id: rawChunk.id,
          title: rawChunk.title,
          status: rawChunk.status as SlackStreamTaskStatus,
          ...(typeof rawChunk.hide_title === "boolean" ? { hide_title: rawChunk.hide_title } : {}),
          ...(isObject(rawChunk.icon) ? { icon: rawChunk.icon } : {}),
          ...(details !== undefined ? { details } : {}),
          ...(output !== undefined ? { output } : {}),
          ...(Array.isArray(rawChunk.sources) ? { sources: rawChunk.sources as SlackJsonObject[] } : {}),
        };

        if (existingIndex >= 0) {
          nextTasks[existingIndex] = updatedTask;
        } else {
          nextTasks.push(updatedTask);
        }
      } else if (rawChunk.type === "plan_update") {
        if (typeof rawChunk.title !== "string") {
          return { error: "invalid_chunks", warnings: [], ...current };
        }
        nextPlanTitle = rawChunk.title;
      } else if (rawChunk.type === "blocks") {
        if (!Array.isArray(rawChunk.blocks) || rawChunk.blocks.some((b) => !isObject(b))) {
          return { error: "invalid_blocks", warnings: [], ...current };
        }
        for (const block of rawChunk.blocks as SlackJsonObject[]) {
          const blockId = typeof block.block_id === "string" && block.block_id ? block.block_id : undefined;
          const existingIdx = blockId ? nextChunkBlocks.findIndex((b) => b.block_id === blockId) : -1;
          if (existingIdx >= 0) {
            nextChunkBlocks[existingIdx] = block;
          } else if (nextChunkBlocks.length < STREAM_MAX_CHUNK_BLOCKS) {
            nextChunkBlocks.push(block);
          } else {
            droppedBlocks = true;
          }
        }
      } else {
        return { error: "invalid_chunks", warnings: [], ...current };
      }
    }

    if (droppedTasks) warnings.push("too_many_tasks");
    if (droppedBlocks) warnings.push("too_many_blocks");
  }

  return {
    warnings,
    markdown_text: nextText,
    plan_title: nextPlanTitle,
    tasks: nextTasks,
    chunk_blocks: nextChunkBlocks,
  };
}

export function buildFinalizedStreamBlocks(stream: SlackChatStream): SlackJsonObject[] | undefined {
  const blocks: SlackJsonObject[] = [];

  if (stream.tasks.length > 0) {
    if (stream.task_display_mode === "plan") {
      blocks.push({
        type: "plan",
        title: stream.plan_title ?? "Plan",
        tasks: stream.tasks.map(formatTaskAsBlock),
      });
    } else {
      for (const task of stream.tasks) {
        if (task.status === "pending") continue;
        blocks.push(formatTaskAsBlock(task));
      }
    }
  }

  if (stream.chunk_blocks.length > 0) {
    blocks.push(...stream.chunk_blocks);
  }
  if (stream.stop_blocks && stream.stop_blocks.length > 0) {
    blocks.push(...stream.stop_blocks);
  }

  return blocks.length > 0 ? blocks : undefined;
}

function formatTaskAsBlock(task: SlackStreamTask): SlackJsonObject {
  return {
    type: "task_card",
    task_id: task.id,
    title: task.title,
    status: task.status,
    ...(task.hide_title !== undefined ? { hide_title: task.hide_title } : {}),
    ...(task.icon ? { icon: task.icon } : {}),
    ...(task.details !== undefined ? { details: task.details } : {}),
    ...(task.output !== undefined ? { output: task.output } : {}),
    ...(task.sources ? { sources: task.sources } : {}),
  };
}

/** Finalizes a stream into a regular message in ss.messages so conversations.history returns it. */
export async function finalizeStreamMessage(
  store: Store,
  webhooks: WebhookDispatcher | undefined,
  stream: SlackChatStream,
): Promise<SlackMessage> {
  const ss = getSlackStore(store);
  const existingMsg = ss.messages.findBy("channel_id", stream.channel_id).find((m) => m.ts === stream.ts);
  const blocks = buildFinalizedStreamBlocks(stream);

  if (existingMsg) {
    return ss.messages.update(existingMsg.id, {
      text: stream.markdown_text,
      ...(blocks ? { blocks } : {}),
      ...(stream.metadata ? { metadata: stream.metadata } : {}),
    })!;
  }

  const parent = findSlackThreadParent(store, stream.channel_id, stream.thread_ts, stream.ts);
  const inserted = ss.messages.insert({
    ts: stream.ts,
    channel_id: stream.channel_id,
    user: stream.user,
    text: stream.markdown_text,
    type: "message",
    subtype: "bot_message",
    ...(stream.thread_ts ? { thread_ts: stream.thread_ts } : {}),
    ...(parent?.user ? { parent_user_id: parent.user } : {}),
    ...(blocks ? { blocks } : {}),
    ...(stream.metadata ? { metadata: stream.metadata } : {}),
    ...(stream.username ? { username: stream.username } : {}),
    ...(stream.icon_url ? { icon_url: stream.icon_url } : {}),
    ...(stream.icon_emoji ? { icon_emoji: stream.icon_emoji } : {}),
    ...(stream.app_id ? { interaction_app_id: stream.app_id } : {}),
    ...(stream.bot_id ? slackBotMessageFields(store, stream.bot_id, stream.team_id, stream.app_id) : {}),
    unfurl_links: false,
    unfurl_media: false,
    reply_count: 0,
    reply_users: [],
    reactions: [],
  });

  if (parent) {
    const replyUsers = parent.reply_users.includes(stream.user)
      ? parent.reply_users
      : [...parent.reply_users, stream.user];
    ss.messages.update(parent.id, {
      reply_count: parent.reply_count + 1,
      reply_users: replyUsers,
    });
  }

  if (webhooks) {
    await dispatchSlackEvent(store, webhooks, stream.team_id, {
      ...formatSlackMessage(inserted),
      type: "message",
      channel: stream.channel_id,
    });
  }

  return inserted;
}

/** Finalizes any stream that has exceeded the 10-minute total duration limit. */
export async function reconcileExpiredStreams(store: Store, webhooks?: WebhookDispatcher): Promise<void> {
  const ss = getSlackStore(store);
  const now = slackNowMs(store);

  for (const stream of ss.streams.all()) {
    if (stream.state !== "streaming") continue;
    if (now - stream.started_at_ms < STREAM_TIMEOUT_MS) continue;

    const failedTasks: SlackStreamTask[] = stream.tasks.map((task) =>
      task.status === "pending" || task.status === "in_progress" ? { ...task, status: "error" } : task,
    );

    const updated = ss.streams.update(stream.id, {
      state: "timed_out",
      tasks: failedTasks,
    })!;

    await finalizeStreamMessage(store, webhooks, updated);

    if (updated.created_session) {
      const ch = ss.channels.findOneBy("channel_id", updated.channel_id);
      if (ch) {
        upsertAgentSessionForStatus(store, {
          channel: ch,
          threadTs: isCodeChannel(ch) ? undefined : updated.thread_ts,
          agentUserId: updated.user,
          status: "active",
          appId: updated.app_id,
        });
      }
    }
  }
}

/** Marks active streams for a session as stopped_by_user, finalizes them, and returns their timestamps. */
export async function stopStreamsForSession(
  store: Store,
  webhooks: WebhookDispatcher | undefined,
  channelId: string,
  threadTs?: string,
): Promise<string[]> {
  await reconcileExpiredStreams(store, webhooks);
  const ss = getSlackStore(store);
  const stoppedTs: string[] = [];

  for (const stream of ss.streams.findBy("channel_id", channelId)) {
    if (stream.state !== "streaming") continue;
    if (threadTs !== undefined && stream.thread_ts !== threadTs) continue;

    const updated = ss.streams.update(stream.id, { state: "stopped_by_user" })!;
    await finalizeStreamMessage(store, webhooks, updated);
    stoppedTs.push(updated.ts);
  }

  return stoppedTs;
}

function isObject(value: unknown): value is SlackJsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
