import type { Context, Store, WebhookDispatcher } from "@emulators/core";
import { slackNowMs } from "./clock.js";
import type {
  SlackAgentSession,
  SlackAgentSessionAgentState,
  SlackAgentSessionStatus,
  SlackChannel,
  SlackCodeChannelsConfig,
  SlackCodeChannelView,
  SlackOAuthApp,
} from "./entities.js";
import { normalizeSlackBotEvents } from "./helpers.js";
import { getSlackStore } from "./store.js";

export const AGENT_PROCESSING_TIMEOUT_MS = 60 * 60 * 1000;

export const VALID_AGENT_SESSION_STATUSES = new Set<SlackAgentSessionStatus>([
  "active",
  "processing",
  "suspended",
  "closed",
]);

export const VALID_PR_STATUSES = new Set(["open", "draft", "merged", "closed", "blocked", ""]);

export const VALID_CONTEXT_BAR_ICONS = new Set([
  "branch",
  "folder",
  "hierarchy",
  "life-ring",
  "link",
  "globe",
  "terminal",
  "code",
  "search",
  "lock",
]);

const STATUS_PRECEDENCE: Record<SlackAgentSessionStatus, number> = {
  suspended: 4,
  processing: 3,
  active: 2,
  closed: 1,
};

export function isCodeChannel(channel: SlackChannel | undefined): boolean {
  return Boolean(channel?.code_channel_meta);
}

export function agentSessionKey(channelId: string, threadTs?: string): string {
  return threadTs ? `${channelId}:${threadTs}` : channelId;
}

export function getCodeChannelsConfig(store: Store): SlackCodeChannelsConfig {
  return store.getData<SlackCodeChannelsConfig>("slack.code_channels") ?? {};
}

export function computeAggregatedSessionStatus(
  agentStatuses: Record<string, SlackAgentSessionAgentState>,
): SlackAgentSessionStatus {
  let best: SlackAgentSessionStatus | undefined;
  for (const state of Object.values(agentStatuses)) {
    if (!best || STATUS_PRECEDENCE[state.status] > STATUS_PRECEDENCE[best]) {
      best = state.status;
    }
  }
  return best ?? "active";
}

/** Transitions any agent stuck in processing for 1 hour or more back to active. */
export function reconcileAgentSessionTimeouts(store: Store, session: SlackAgentSession): SlackAgentSession {
  const now = slackNowMs(store);
  let changed = false;
  const nextStatuses: Record<string, SlackAgentSessionAgentState> = {};

  for (const [agentKey, state] of Object.entries(session.agent_statuses)) {
    if (
      state.status === "processing" &&
      state.processing_started_at !== undefined &&
      now - state.processing_started_at >= AGENT_PROCESSING_TIMEOUT_MS
    ) {
      changed = true;
      nextStatuses[agentKey] = {
        ...state,
        status: "active",
        processing_started_at: undefined,
      };
    } else {
      nextStatuses[agentKey] = state;
    }
  }

  if (!changed) return session;
  const nextAggregate = computeAggregatedSessionStatus(nextStatuses);
  return (
    getSlackStore(store).agentSessions.update(session.id, {
      agent_statuses: nextStatuses,
      status: nextAggregate,
    }) ?? session
  );
}

export function reconcileAllAgentSessionTimeouts(store: Store): void {
  const ss = getSlackStore(store);
  for (const session of ss.agentSessions.all()) {
    reconcileAgentSessionTimeouts(store, session);
  }
}

export function formatCodeChannelViewForProperty(view: SlackCodeChannelView): Record<string, unknown> {
  return {
    view_id: view.view_id,
    type: view.type,
    ...(view.file_id !== undefined && view.type !== "pull_request" && view.type !== "canvas"
      ? { file_id: view.file_id }
      : {}),
    ...(view.canvas_id ? { canvas_id: view.canvas_id } : {}),
    ...(view.view_key ? { view_key: view.view_key } : {}),
    ...(view.name !== undefined ? { name: view.name } : {}),
    ...(view.pr_url ? { pr_url: view.pr_url } : {}),
    date_added: view.date_added,
    content_version: view.content_version,
  };
}

export function formatCodeChannelViewForList(view: SlackCodeChannelView): Record<string, unknown> {
  const fileId = view.type === "canvas" ? view.canvas_id : view.type === "list" ? view.list_id : view.file_id;
  return {
    view_id: view.view_id,
    type: view.type,
    ...(view.view_key ? { view_key: view.view_key } : {}),
    ...(view.name !== undefined ? { name: view.name } : {}),
    ...(view.type !== "pull_request" && fileId ? { file_id: fileId } : {}),
    ...(view.pr_url ? { pr_url: view.pr_url } : {}),
    ...(view.owner_bot_user_id ? { owner_bot_user_id: view.owner_bot_user_id } : {}),
    content_version: view.content_version,
    date_added: view.date_added,
  };
}

export function formatCodeChannelProperties(store: Store, channel: SlackChannel): Record<string, unknown> | undefined {
  const meta = channel.code_channel_meta;
  if (!meta) return undefined;

  const ss = getSlackStore(store);
  const existingSession = ss.agentSessions.findOneBy("session_key", channel.channel_id);
  const session = existingSession ? reconcileAgentSessionTimeouts(store, existingSession) : undefined;
  const views = ss.codeChannelViews
    .findBy("channel_id", channel.channel_id)
    .filter((view) => view.type !== "list")
    .sort((a, b) => a.id - b.id)
    .map(formatCodeChannelViewForProperty);

  const codeChannelProps: Record<string, unknown> = {
    ...(meta.context_bar_items !== undefined ? { context_bar_items: meta.context_bar_items } : {}),
    ...(meta.summary_message !== undefined ? { summary_message: meta.summary_message } : {}),
    ...(meta.pr_status !== undefined && meta.pr_status !== "" ? { pr_status: meta.pr_status } : {}),
    ...(views.length > 0 ? { agent_session_views: views } : {}),
  };

  return {
    record_channel: {
      record_id: meta.record_id,
      record_type: "agent_channel",
    },
    agent_session: {
      status: session?.status ?? "active",
      encoded_agent_bot_user_ids: meta.encoded_agent_bot_user_ids,
      ...(session?.title ? { title: session.title } : {}),
      ...(meta.origin_link ? { origin_link: meta.origin_link } : {}),
    },
    code_channel: codeChannelProps,
    ...(meta.agent_resource ? { agent_resource: meta.agent_resource } : {}),
  };
}

/** Resolves the OAuth app associated with the calling request token or bot user, if any. */
export function resolveCallingOAuthApp(store: Store, c: Context, authUserId?: string): SlackOAuthApp | undefined {
  const ss = getSlackStore(store);
  const token = c.get("authToken");
  const tokenRecord = token ? ss.tokens.findOneBy("token", token) : undefined;
  if (tokenRecord?.app_id) {
    const byAppId = ss.oauthApps.findOneBy("app_id", tokenRecord.app_id);
    if (byAppId) return byAppId;
  }
  if (tokenRecord?.client_id) {
    const byClient = ss.oauthApps.findOneBy("client_id", tokenRecord.client_id);
    if (byClient) return byClient;
  }
  if (authUserId) {
    const byBotUser = ss.oauthApps.all().find((app) => app.bot_user_id === authUserId);
    if (byBotUser) return byBotUser;
    const bot = ss.bots.all().find((b) => b.user_id === authUserId);
    if (bot?.app_id) {
      const byBotApp = ss.oauthApps.findOneBy("app_id", bot.app_id);
      if (byBotApp) return byBotApp;
    }
  }
  return undefined;
}

/** Reports whether the calling app has features.code_channels.enabled enabled. */
export function isCodeChannelsFeatureEnabled(store: Store, app: SlackOAuthApp | undefined): boolean {
  if (app) {
    return app.features?.code_channels?.enabled === true;
  }
  // When no app record is bound to the token, check if there is a single seeded app that explicitly disabled it.
  const apps = getSlackStore(store).oauthApps.all();
  if (apps.length === 1 && apps[0]?.features?.code_channels?.enabled === false) {
    return false;
  }
  return true;
}

/** Reports whether the calling app (or workspace webhook) subscribes to the given event name. */
export function isSubscribedToSlackEvent(
  store: Store,
  webhooks: WebhookDispatcher,
  app: SlackOAuthApp | undefined,
  eventName: string,
): boolean {
  if (app) {
    const sub = app.event_subscriptions;
    if (!sub) return false;
    const events = normalizeSlackBotEvents(sub.bot_events) ?? [];
    return events.includes("*") || events.includes(eventName);
  }
  const slackSubs = webhooks.getSubscriptions("slack").filter((sub) => sub.active);
  return slackSubs.some((sub) => sub.events.includes("*") || sub.events.includes(eventName));
}

export function slugifyCodeChannelName(value: string): string {
  const slug = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80)
    .replace(/-+$/, "");
  return slug;
}

export function upsertAgentSessionForStatus(
  store: Store,
  params: {
    channel: SlackChannel;
    threadTs?: string;
    agentUserId: string;
    status: SlackAgentSessionStatus;
    title?: string;
    initiatorUserId?: string;
    appId?: string;
    identityOverride?: {
      shouldReplace: boolean;
      icon_emoji?: string;
      icon_url?: string;
      username?: string;
    };
  },
): SlackAgentSession {
  const ss = getSlackStore(store);
  const key = agentSessionKey(params.channel.channel_id, params.threadTs);
  const existingRaw = ss.agentSessions.findOneBy("session_key", key);
  const existing = existingRaw ? reconcileAgentSessionTimeouts(store, existingRaw) : undefined;
  const now = slackNowMs(store);

  const prevAgent = existing?.agent_statuses[params.agentUserId];
  const nextAgent: SlackAgentSessionAgentState = {
    status: params.status,
    processing_started_at: params.status === "processing" ? now : undefined,
    ...(params.identityOverride?.shouldReplace
      ? {
          ...(params.identityOverride.icon_emoji ? { icon_emoji: params.identityOverride.icon_emoji } : {}),
          ...(params.identityOverride.icon_url ? { icon_url: params.identityOverride.icon_url } : {}),
          ...(params.identityOverride.username ? { username: params.identityOverride.username } : {}),
        }
      : {
          ...(prevAgent?.icon_emoji ? { icon_emoji: prevAgent.icon_emoji } : {}),
          ...(prevAgent?.icon_url ? { icon_url: prevAgent.icon_url } : {}),
          ...(prevAgent?.username ? { username: prevAgent.username } : {}),
        }),
  };

  if (existing) {
    const nextStatuses = { ...existing.agent_statuses, [params.agentUserId]: nextAgent };
    const nextAggregate = computeAggregatedSessionStatus(nextStatuses);
    return ss.agentSessions.update(existing.id, {
      agent_statuses: nextStatuses,
      status: nextAggregate,
    })!;
  }

  const agentStatuses = { [params.agentUserId]: nextAgent };
  return ss.agentSessions.insert({
    session_key: key,
    channel_id: params.channel.channel_id,
    ...(params.threadTs ? { thread_ts: params.threadTs } : {}),
    team_id: params.channel.team_id,
    ...(params.title ? { title: params.title } : {}),
    ...(params.initiatorUserId ? { initiator_user_id: params.initiatorUserId } : {}),
    status: computeAggregatedSessionStatus(agentStatuses),
    agent_statuses: agentStatuses,
    ...(params.appId ? { created_by_app_id: params.appId } : {}),
  });
}
