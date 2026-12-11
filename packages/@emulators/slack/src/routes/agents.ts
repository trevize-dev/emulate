import { randomUUID } from "node:crypto";
import { isIP } from "node:net";
import type { Context, RouteContext } from "@emulators/core";
import {
  agentSessionKey,
  formatCodeChannelViewForList,
  getCodeChannelsConfig,
  isCodeChannel,
  isCodeChannelsFeatureEnabled,
  isSubscribedToSlackEvent,
  reconcileAgentSessionTimeouts,
  reconcileAllAgentSessionTimeouts,
  resolveCallingOAuthApp,
  slugifyCodeChannelName,
  upsertAgentSessionForStatus,
  VALID_AGENT_SESSION_STATUSES,
  VALID_CONTEXT_BAR_ICONS,
  VALID_PR_STATUSES,
} from "../agent-sessions.js";
import { advanceSlackClockMs, slackNowMs, slackNowSeconds } from "../clock.js";
import { isSlackConnectChannel } from "../connect.js";
import type {
  SlackAgentResource,
  SlackAgentSessionStatus,
  SlackChannel,
  SlackCodeChannelCommand,
  SlackCodeChannelMeta,
  SlackCodeChannelView,
  SlackCodeChannelViewType,
  SlackContextBarItem,
  SlackJsonObject,
  SlackMessage,
  SlackPrStatus,
  SlackUser,
} from "../entities.js";
import { dispatchSlackEvent, resolveSlackEventTeamId } from "../events.js";
import {
  canReadSlackConversation,
  findSlackThreadParent,
  formatSlackMessage,
  generateSlackId,
  generateTs,
  getSlackAuthUser,
  hasSlackMessageContent,
  isSlackChannelMember,
  normalizeSlackMessageText,
  parseSlackBody,
  parseSlackRichMessageFields,
  requireSlackScopes,
  slackBotMessageFields,
  slackError,
  slackMessageTextResponseMetadata,
  slackOk,
  slackResponseUrl,
} from "../helpers.js";
import { slackRequestHeaders } from "../signing.js";
import { getSlackStore } from "../store.js";
import { reconcileExpiredStreams, stopStreamsForSession } from "../streams.js";
import { isSlackBotToken, slackRequestToken } from "../tokens.js";
import { createSlackViewTrigger } from "../view-state.js";

const VIEW_CONTENT_MAX_BYTES = 1_000_000;
const MAX_PULL_REQUEST_VIEWS = 10;
const MAX_OTHER_VIEWS = 10;
const MAX_CHANNEL_TABS = 15;
const MAX_CONTEXT_BAR_ITEMS = 5;
const MAX_CHANNEL_COMMANDS = 10;
const MAX_CANVAS_COMMENTS = 100;
const MAX_CANVAS_REPLIES = 100;
const MAX_CANVAS_CONTENT_BYTES = 1_000_000;

const BUILTIN_SLASH_COMMANDS = new Set([
  "active",
  "apps",
  "archive",
  "away",
  "call",
  "close",
  "collapse",
  "dm",
  "dnd",
  "expand",
  "feed",
  "help",
  "invite",
  "invite_people",
  "join",
  "kick",
  "leave",
  "me",
  "msg",
  "mute",
  "open",
  "prefs",
  "remind",
  "remove",
  "rename",
  "search",
  "shortcuts",
  "shrug",
  "star",
  "status",
  "topic",
  "unmute",
  "who",
]);

const VALID_VIEW_TYPES = new Set<SlackCodeChannelViewType>([
  "html",
  "diff",
  "block_kit",
  "canvas",
  "list",
  "pull_request",
]);

const FORBIDDEN_CODE_CHANNEL_FIELDS = ["pr_url", "pr_number", "pr_title", "ci_url", "ci_state"] as const;

export function agentsRoutes(ctx: RouteContext): void {
  const { app, store, webhooks, baseUrl } = ctx;
  const ss = () => getSlackStore(store);

  const getAuthUserId = (authUser: { login: string }) => getSlackAuthUser(store, authUser)?.user_id ?? authUser.login;

  async function requireBotAuth(c: Context) {
    const authUser = c.get("authUser");
    if (!authUser) return { error: slackError(c, "not_authed") };
    const token = await slackRequestToken(c);
    if (!isSlackBotToken(store, token)) {
      return { error: slackError(c, "not_allowed_token_type") };
    }
    const authSlackUser = getSlackAuthUser(store, authUser);
    const authUserId = authSlackUser?.user_id ?? authUser.login;
    const tokenRecord = token ? ss().tokens.findOneBy("token", token) : undefined;
    const callingApp = resolveCallingOAuthApp(store, c, authUserId);
    return { authUser, authSlackUser, authUserId, token, tokenRecord, callingApp };
  }

  function formatWarnings(warnings: string[]): Record<string, unknown> {
    if (warnings.length === 0) return {};
    return {
      warning: warnings.join(","),
      response_metadata: { warnings },
    };
  }

  function isAssignedAgentBot(ch: SlackChannel, botUserId: string): boolean {
    return Boolean(ch.code_channel_meta?.encoded_agent_bot_user_ids.includes(botUserId));
  }

  function isChannelAgentBot(ch: SlackChannel, user: SlackUser | undefined, botUserId: string): boolean {
    if (!isSlackChannelMember(ch, user, botUserId)) return false;
    return isAssignedAgentBot(ch, botUserId) || Boolean(user?.is_bot);
  }

  function resolveUniqueChannelSlug(desired: string, excludeId?: number): string {
    const base = slugifyCodeChannelName(desired) || "agent-session";
    const isTaken = (name: string) =>
      ss()
        .channels.all()
        .some((ch) => !ch.is_im && !ch.is_mpim && ch.id !== excludeId && ch.name === name);
    if (!isTaken(base)) return base;
    for (let i = 2; i < 10_000; i++) {
      const suffix = `-${i}`;
      const candidate = `${base.slice(0, 80 - suffix.length)}${suffix}`;
      if (!isTaken(candidate)) return candidate;
    }
    return `${base.slice(0, 68)}-${generateSlackId("").toLowerCase()}`;
  }

  // agents.conversations.create
  app.post("/api/agents.conversations.create", async (c) => {
    const auth = await requireBotAuth(c);
    if ("error" in auth) return auth.error;

    const scopeError = requireSlackScopes(c, store, [["code_channels:manage", "channels:manage"]]);
    if (scopeError) return scopeError;

    if (!isCodeChannelsFeatureEnabled(store, auth.callingApp)) {
      return slackError(c, "feature_disabled");
    }

    const body = await parseSlackBody(c);
    const rawName = typeof body.name === "string" ? body.name.trim() : "";
    const sessionId =
      typeof body.session_id === "string" && body.session_id.trim() ? body.session_id.trim() : undefined;
    const originChannelId =
      typeof body.origin_channel_id === "string" && body.origin_channel_id.trim()
        ? body.origin_channel_id.trim()
        : undefined;
    const originMessageTs =
      typeof body.origin_message_ts === "string" && body.origin_message_ts.trim()
        ? body.origin_message_ts.trim()
        : undefined;
    const requestedTeamId = typeof body.team_id === "string" && body.team_id.trim() ? body.team_id.trim() : undefined;
    const explicitPrivate = parseOptionalSlackBoolean(body.is_private);
    if (body.is_private !== undefined && explicitPrivate === undefined) {
      return slackError(c, "invalid_arguments");
    }

    const hasOriginChannel = originChannelId !== undefined;
    const hasOriginMessage = originMessageTs !== undefined;
    if (hasOriginChannel !== hasOriginMessage) {
      return slackError(c, "invalid_origin_link");
    }
    const hasOrigin = hasOriginChannel && hasOriginMessage;
    if (!rawName && !hasOrigin) {
      return slackError(c, "name_or_origin_required");
    }

    let originChannel: SlackChannel | undefined;
    let originMessage: SlackMessage | undefined;
    if (hasOrigin) {
      originChannel = ss().channels.findOneBy("channel_id", originChannelId);
      if (!originChannel || !canReadSlackConversation(originChannel, auth.authSlackUser, auth.authUserId)) {
        return slackError(c, "invalid_origin_link");
      }
      if (originChannel.is_file_channel) {
        return slackError(c, "origin_channel_is_file_channel");
      }
      if (isSlackConnectChannel(store, originChannel)) {
        return slackError(c, "origin_channel_externally_shared");
      }
      originMessage = ss()
        .messages.findBy("channel_id", originChannel.channel_id)
        .find((m) => m.ts === originMessageTs);
      if (!originMessage) {
        return slackError(c, "invalid_origin_link");
      }

      const config = getCodeChannelsConfig(store);
      if (config.disabled_users && config.disabled_users.length > 0) {
        const author = ss().users.findOneBy("user_id", originMessage.user);
        const disabledSet = new Set(config.disabled_users);
        if (disabledSet.has(originMessage.user) || (author && disabledSet.has(author.name))) {
          return slackError(c, "user_not_enabled");
        }
      }
    }

    const defaultTeamId = ss().teams.all()[0]?.team_id ?? "T000000001";
    let resolvedTeamId = originChannel?.team_id ?? auth.tokenRecord?.team_id ?? defaultTeamId;
    if (requestedTeamId) {
      const team = ss().teams.findOneBy("team_id", requestedTeamId);
      if (!team) {
        return slackError(c, "team_not_found");
      }
      if (auth.tokenRecord?.team_id && auth.tokenRecord.team_id !== requestedTeamId) {
        // Workspace-level tokens must match their team; org-level apps check installation on that team.
        const hasOtherInstall = auth.callingApp?.app_id
          ? ss()
              .installations.findBy("app_id", auth.callingApp.app_id)
              .some((inst) => inst.team_id === requestedTeamId)
          : false;
        if (!hasOtherInstall) {
          return slackError(c, "team_not_found");
        }
      }
      resolvedTeamId = requestedTeamId;
    }

    if (auth.callingApp?.app_id) {
      const installedOnTeam = ss()
        .installations.findBy("app_id", auth.callingApp.app_id)
        .some((inst) => inst.team_id === resolvedTeamId);
      if (!installedOnTeam) {
        return slackError(c, "app_not_installed_on_team");
      }
    }

    if (sessionId) {
      const existing = ss()
        .channels.all()
        .find((ch) => ch.team_id === resolvedTeamId && ch.code_channel_meta?.session_id === sessionId);
      if (existing) {
        if (!canReadSlackConversation(existing, auth.authSlackUser, auth.authUserId)) {
          return slackError(c, "channel_not_viewable");
        }
        return slackOk(c, { channel_id: existing.channel_id });
      }
    }

    const derivedTitle =
      rawName ||
      originMessage?.text
        .replace(/<@[^>]+>/g, "")
        .trim()
        .slice(0, 80) ||
      "Agent session";
    const channelSlug = resolveUniqueChannelSlug(derivedTitle);
    const isPrivate =
      explicitPrivate !== undefined
        ? explicitPrivate
        : originChannel
          ? originChannel.is_private || Boolean(originChannel.is_im || originChannel.is_mpim)
          : false;

    const members = [...new Set([auth.authUserId, ...(originMessage?.user ? [originMessage.user] : [])])];
    const channelId = generateSlackId("C");
    const now = slackNowSeconds(store);
    const meta: SlackCodeChannelMeta = {
      record_id: `AC:${resolvedTeamId}:${channelId}`,
      ...(sessionId ? { session_id: sessionId } : {}),
      ...(hasOrigin ? { origin_link: { channel_id: originChannel!.channel_id, ts: originMessage!.ts } } : {}),
      encoded_agent_bot_user_ids: [auth.authUserId],
    };

    const created = ss().channels.insert({
      channel_id: channelId,
      team_id: resolvedTeamId,
      name: channelSlug,
      is_channel: !isPrivate,
      is_private: isPrivate,
      is_archived: false,
      code_channel_meta: meta,
      topic: { value: "", creator: "", last_set: 0 },
      purpose: { value: "", creator: auth.authUserId, last_set: now },
      members,
      creator: auth.authUserId,
      num_members: members.length,
    });

    upsertAgentSessionForStatus(store, {
      channel: created,
      agentUserId: auth.authUserId,
      status: "active",
      title: derivedTitle,
      initiatorUserId: originMessage?.user,
      appId: auth.callingApp?.app_id,
    });

    if (originMessage) {
      const existingAttachments = originMessage.attachments ?? [];
      const cardAttachment: SlackJsonObject = {
        type: "code_channel_card",
        channel_id: channelId,
        title: derivedTitle,
      };
      ss().messages.update(originMessage.id, {
        attachments: [...existingAttachments, cardAttachment],
      });
    }

    return slackOk(c, { channel_id: channelId });
  });

  // agents.conversations.setProperties
  app.post("/api/agents.conversations.setProperties", async (c) => {
    const auth = await requireBotAuth(c);
    if ("error" in auth) return auth.error;

    const scopeError = requireSlackScopes(c, store, [["code_channels:manage", "channels:manage"]]);
    if (scopeError) return scopeError;

    const body = await parseSlackBody(c);
    const channelId = typeof body.channel_id === "string" ? body.channel_id : "";
    if (!channelId) return slackError(c, "channel_not_found");

    const ch = ss().channels.findOneBy("channel_id", channelId);
    if (!ch) return slackError(c, "channel_not_found");
    if (!isCodeChannel(ch)) return slackError(c, "not_agent_channel");
    if (!isAssignedAgentBot(ch, auth.authUserId) || !isSlackChannelMember(ch, auth.authSlackUser, auth.authUserId)) {
      return slackError(c, "not_authorized");
    }

    const rawCodeChannel = parseJsonObjectField(body.code_channel);
    if (body.code_channel !== undefined && rawCodeChannel === undefined) {
      return slackError(c, "invalid_arguments");
    }
    const rawAgentResource = parseJsonObjectField(body.agent_resource);
    if (body.agent_resource !== undefined && rawAgentResource === undefined) {
      return slackError(c, "invalid_arguments");
    }

    const hasCodeChannelFields = rawCodeChannel !== undefined && Object.keys(rawCodeChannel).length > 0;
    const hasAgentResourceFields = rawAgentResource !== undefined && Object.keys(rawAgentResource).length > 0;
    const hasStatus = body.status !== undefined;
    const hasTitle = body.title !== undefined;

    if (!hasCodeChannelFields && !hasAgentResourceFields && !hasStatus && !hasTitle) {
      return slackError(c, "no_properties_provided");
    }

    let nextStatus: SlackAgentSessionStatus | undefined;
    if (hasStatus) {
      if (
        typeof body.status !== "string" ||
        !VALID_AGENT_SESSION_STATUSES.has(body.status as SlackAgentSessionStatus)
      ) {
        return slackError(c, "invalid_status");
      }
      nextStatus = body.status as SlackAgentSessionStatus;
    }

    let nextTitle: string | undefined;
    if (hasTitle) {
      if (typeof body.title !== "string" || body.title.trim().length === 0 || body.title.length > 200) {
        return slackError(c, "invalid_title");
      }
      nextTitle = body.title.trim();
    }

    const warnings: string[] = [];
    const nextMeta: SlackCodeChannelMeta = { ...ch.code_channel_meta! };

    if (rawCodeChannel) {
      for (const forbidden of FORBIDDEN_CODE_CHANNEL_FIELDS) {
        if (Object.hasOwn(rawCodeChannel, forbidden)) {
          return slackError(c, "invalid_arguments");
        }
      }

      if (Object.hasOwn(rawCodeChannel, "pr_status")) {
        const prStatus = rawCodeChannel.pr_status;
        if (typeof prStatus !== "string" || !VALID_PR_STATUSES.has(prStatus)) {
          return slackError(c, "invalid_pr_status");
        }
        nextMeta.pr_status = prStatus as SlackPrStatus;
      }

      if (Object.hasOwn(rawCodeChannel, "context_bar_items")) {
        if (!Array.isArray(rawCodeChannel.context_bar_items)) {
          return slackError(c, "invalid_arguments");
        }
        const rawItems = rawCodeChannel.context_bar_items;
        if (rawItems.length > MAX_CONTEXT_BAR_ITEMS) {
          warnings.push("too_many_context_bar_items");
        }
        const itemsToApply = rawItems.slice(0, MAX_CONTEXT_BAR_ITEMS);
        const normalizedItems: SlackContextBarItem[] = [];
        let actionWithUrlOverridden = false;

        for (const item of itemsToApply) {
          if (!isPlainObject(item)) return slackError(c, "invalid_arguments");
          if (typeof item.key !== "string" || item.key.length === 0 || item.key.length > 64) {
            return slackError(c, "invalid_arguments");
          }
          if (typeof item.label !== "string" || item.label.length === 0 || item.label.length > 128) {
            return slackError(c, "invalid_arguments");
          }
          if (item.icon !== undefined && (typeof item.icon !== "string" || !VALID_CONTEXT_BAR_ICONS.has(item.icon))) {
            return slackError(c, "invalid_arguments");
          }
          if (item.url !== undefined && (typeof item.url !== "string" || item.url.length > 2048)) {
            return slackError(c, "invalid_arguments");
          }
          if (item.item_type !== undefined && item.item_type !== "info" && item.item_type !== "action") {
            return slackError(c, "invalid_arguments");
          }

          let itemType: "info" | "action" | undefined =
            item.item_type === "info" || item.item_type === "action" ? item.item_type : undefined;
          if (item.url && itemType === "action") {
            itemType = "info";
            actionWithUrlOverridden = true;
          }

          normalizedItems.push({
            key: item.key,
            label: item.label,
            ...(item.icon ? { icon: item.icon } : {}),
            ...(item.url ? { url: item.url } : {}),
            ...(itemType ? { item_type: itemType } : {}),
            bot_user_id: auth.authUserId,
          });
        }

        if (actionWithUrlOverridden) {
          warnings.push("action_with_url_overridden_to_info");
        }
        nextMeta.context_bar_items = normalizedItems;
      }

      if (Object.hasOwn(rawCodeChannel, "summary_message")) {
        const summary = rawCodeChannel.summary_message;
        if (!isPlainObject(summary) || typeof summary.message_ts !== "string" || !summary.message_ts) {
          return slackError(c, "invalid_arguments");
        }
        if (summary.thread_ts !== undefined && typeof summary.thread_ts !== "string") {
          return slackError(c, "invalid_arguments");
        }
        const exists = ss()
          .messages.findBy("channel_id", ch.channel_id)
          .some((msg) => msg.ts === summary.message_ts);
        if (exists) {
          nextMeta.summary_message = {
            message_ts: summary.message_ts,
            ...(summary.thread_ts ? { thread_ts: summary.thread_ts } : {}),
          };
        } else {
          warnings.push("summary_message_not_found");
        }
      }
    }

    if (rawAgentResource) {
      const resource: SlackAgentResource = { ...(nextMeta.agent_resource ?? {}) };
      if (Object.hasOwn(rawAgentResource, "url")) {
        if (typeof rawAgentResource.url !== "string" || rawAgentResource.url.length > 2048) {
          return slackError(c, "invalid_arguments");
        }
        resource.url = rawAgentResource.url;
      }
      if (Object.hasOwn(rawAgentResource, "resource_type")) {
        if (typeof rawAgentResource.resource_type !== "string" || rawAgentResource.resource_type.length > 64) {
          return slackError(c, "invalid_arguments");
        }
        resource.resource_type = rawAgentResource.resource_type;
      }
      if (Object.hasOwn(rawAgentResource, "title")) {
        if (typeof rawAgentResource.title !== "string" || rawAgentResource.title.length > 255) {
          return slackError(c, "invalid_arguments");
        }
        resource.title = rawAgentResource.title;
      }
      if (Object.hasOwn(rawAgentResource, "provider")) {
        if (typeof rawAgentResource.provider !== "string" || rawAgentResource.provider.length > 64) {
          return slackError(c, "invalid_arguments");
        }
        resource.provider = rawAgentResource.provider;
      }
      nextMeta.agent_resource = resource;
    }

    ss().channels.update(ch.id, { code_channel_meta: nextMeta });

    if (nextStatus) {
      upsertAgentSessionForStatus(store, {
        channel: ch,
        agentUserId: auth.authUserId,
        status: nextStatus,
        appId: auth.callingApp?.app_id,
      });
    }
    if (nextTitle) {
      const session = ss().agentSessions.findOneBy("session_key", ch.channel_id);
      if (session) {
        ss().agentSessions.update(session.id, { title: nextTitle });
      }
    }

    return slackOk(c, {
      channel_id: ch.channel_id,
      ...formatWarnings(warnings),
    });
  });

  // agents.conversations.setView
  app.post("/api/agents.conversations.setView", async (c) => {
    const auth = await requireBotAuth(c);
    if ("error" in auth) return auth.error;

    const scopeError = requireSlackScopes(c, store, [["code_channels:manage", "channels:manage"]]);
    if (scopeError) return scopeError;

    const body = await parseSlackBody(c);
    const channelId = typeof body.channel_id === "string" ? body.channel_id : "";
    if (!channelId) return slackError(c, "channel_not_found");

    const ch = ss().channels.findOneBy("channel_id", channelId);
    if (!ch) return slackError(c, "channel_not_found");
    if (!isCodeChannel(ch)) return slackError(c, "not_agent_channel");
    if (!isChannelAgentBot(ch, auth.authSlackUser, auth.authUserId)) {
      return slackError(c, "not_authorized");
    }

    const config = getCodeChannelsConfig(store);
    const rawType = body.type === undefined ? "html" : body.type;
    if (typeof rawType !== "string" || !VALID_VIEW_TYPES.has(rawType as SlackCodeChannelViewType)) {
      return slackError(c, "invalid_view_type");
    }
    const viewType = rawType as SlackCodeChannelViewType;
    if (viewType === "pull_request" && config.pull_request_views_enabled === false) {
      return slackError(c, "invalid_view_type");
    }
    if (config.file_editing_disabled && (viewType === "html" || viewType === "diff" || viewType === "block_kit")) {
      return slackError(c, "file_editing_disabled");
    }

    const viewKey = typeof body.view_key === "string" && body.view_key.trim() ? body.view_key.trim() : undefined;
    const rawName =
      typeof body.name === "string" && body.name.length > 0
        ? body.name
        : typeof body.label === "string" && body.label.length > 0
          ? body.label
          : undefined;
    const rawContent = typeof body.content === "string" ? body.content : undefined;
    const rawFileId = typeof body.file_id === "string" && body.file_id.trim() ? body.file_id.trim() : undefined;
    const rawCanvasId = typeof body.canvas_id === "string" && body.canvas_id.trim() ? body.canvas_id.trim() : undefined;
    const rawListId = typeof body.list_id === "string" && body.list_id.trim() ? body.list_id.trim() : undefined;
    const rawPrUrl = typeof body.pr_url === "string" && body.pr_url.trim() ? body.pr_url.trim() : undefined;
    const rawCsp = parseJsonObjectField(body.csp);
    if (body.csp !== undefined && rawCsp === undefined) {
      return slackError(c, "invalid_arguments");
    }
    const rawAccessLevel = body.access_level;
    const accessLevel =
      rawAccessLevel === undefined
        ? undefined
        : rawAccessLevel === "read" || rawAccessLevel === "write" || rawAccessLevel === "comment"
          ? rawAccessLevel
          : "invalid";
    if (accessLevel === "invalid") return slackError(c, "invalid_arguments");
    const agentContentHash = typeof body.agent_content_hash === "string" ? body.agent_content_hash : undefined;
    const baseBranch = typeof body.base_branch === "string" ? body.base_branch : undefined;
    const headBranch = typeof body.head_branch === "string" ? body.head_branch : undefined;

    const channelViews = ss().codeChannelViews.findBy("channel_id", ch.channel_id);
    const warnings: string[] = [];

    let existing: SlackCodeChannelView | undefined;
    let resolvedContent: string | undefined;
    let resolvedBlocks: SlackJsonObject[] | undefined;
    let resolvedPrUrl: string | undefined;
    let resolvedFileId: string | undefined;
    let sourceKind: "content" | "file_id" | undefined;
    let resolvedName: string | undefined;

    if (viewType === "html") {
      if (!viewKey) return slackError(c, "missing_required_arg");
      const hasContent = rawContent !== undefined && rawContent.length > 0;
      const hasFileId = rawFileId !== undefined;
      if (hasContent && hasFileId) return slackError(c, "content_file_id_conflict");
      if (!hasContent && !hasFileId) return slackError(c, "missing_required_arg");
      if (hasFileId && rawCsp !== undefined) return slackError(c, "csp_file_id_conflict");
      if (rawCsp && !validateCspDomains(rawCsp)) return slackError(c, "invalid_csp_domain");

      existing = channelViews.find((v) => v.type === "html" && v.view_key === viewKey);
      if (existing && existing.owner_bot_user_id && existing.owner_bot_user_id !== auth.authUserId) {
        return slackError(c, "not_view_owner");
      }
      sourceKind = hasFileId ? "file_id" : "content";
      if (existing && existing.source_kind && existing.source_kind !== sourceKind) {
        return slackError(c, "view_source_conflict");
      }

      if (hasContent) {
        if (Buffer.byteLength(rawContent!, "utf8") > VIEW_CONTENT_MAX_BYTES) {
          return slackError(c, "content_too_large");
        }
        resolvedContent = rawContent;
        resolvedFileId = existing?.file_id ?? generateSlackId("F");
      } else {
        const file = ss().files.findOneBy("file_id", rawFileId!);
        if (!file || file.deleted || file.team_id !== ch.team_id || file.user !== auth.authUserId) {
          return slackError(c, "file_not_found");
        }
        const isHtmlFile = file.mimetype.toLowerCase().includes("text/html") || /\.html?$/i.test(file.name);
        if (!isHtmlFile) return slackError(c, "invalid_file_type");
        const decoded = file.content_base64 ? Buffer.from(file.content_base64, "base64") : Buffer.alloc(0);
        if (decoded.byteLength === 0 && file.size === 0) return slackError(c, "file_empty");
        if (Math.max(decoded.byteLength, file.size) > VIEW_CONTENT_MAX_BYTES) {
          return slackError(c, "content_too_large");
        }
        const attachedElsewhere = channelViews.some(
          (v) => v.file_id === rawFileId && !(v.type === "html" && v.view_key === viewKey),
        );
        if (attachedElsewhere) return slackError(c, "file_already_attached");
        resolvedContent = decoded.toString("utf8");
        resolvedFileId = file.file_id;
      }
      resolvedName = rawName ?? defaultViewNameFromKey(viewKey);
    } else if (viewType === "diff") {
      if (rawContent === undefined) return slackError(c, "missing_required_arg");
      if (Buffer.byteLength(rawContent, "utf8") > VIEW_CONTENT_MAX_BYTES) {
        return slackError(c, "content_too_large");
      }
      if (!viewKey) {
        existing = channelViews.find((v) => v.view_id === "code");
      } else {
        existing = channelViews.find((v) => v.type === "diff" && v.view_key === viewKey);
        if (!existing && rawContent.trim().length === 0) {
          return slackError(c, "missing_required_arg");
        }
        if (existing && existing.owner_bot_user_id && existing.owner_bot_user_id !== auth.authUserId) {
          return slackError(c, "not_view_owner");
        }
        resolvedName = rawName ?? existing?.name ?? "Diff";
      }
      resolvedContent = rawContent;
      resolvedFileId = existing?.file_id ?? generateSlackId("F");
    } else if (viewType === "block_kit") {
      if (!viewKey) return slackError(c, "missing_required_arg");
      const parsedBlocks = parseJsonArrayField(body.blocks);
      if (body.blocks === undefined) return slackError(c, "missing_required_arg");
      if (!parsedBlocks || parsedBlocks.length === 0 || parsedBlocks.some((b) => !isPlainObject(b))) {
        return slackError(c, "invalid_blocks");
      }
      existing = channelViews.find((v) => v.type === "block_kit" && v.view_key === viewKey);
      if (existing && existing.owner_bot_user_id && existing.owner_bot_user_id !== auth.authUserId) {
        return slackError(c, "not_view_owner");
      }
      resolvedBlocks = parsedBlocks as SlackJsonObject[];
      resolvedFileId = existing?.file_id ?? generateSlackId("F");
      resolvedName = rawName ?? defaultViewNameFromKey(viewKey);
    } else if (viewType === "canvas") {
      if (!rawCanvasId) return slackError(c, "missing_required_arg");
      const canvas = ss().canvases.findOneBy("canvas_id", rawCanvasId);
      if (!canvas) return slackError(c, "canvas_not_found");
      existing = channelViews.find((v) => v.type === "canvas" && v.canvas_id === rawCanvasId);
      if (existing && existing.owner_bot_user_id && existing.owner_bot_user_id !== auth.authUserId) {
        return slackError(c, "not_view_owner");
      }
      resolvedFileId = rawCanvasId;
      resolvedName = rawName ?? existing?.name;
    } else if (viewType === "list") {
      if (!rawListId) return slackError(c, "missing_required_arg");
      const list = ss().lists.findOneBy("list_id", rawListId);
      if (!list || (list.creator !== auth.authUserId && !list.channel_ids.includes(ch.channel_id))) {
        return slackError(c, "list_not_found");
      }
      existing = channelViews.find((v) => v.type === "list" && v.list_id === rawListId);
      if (existing && existing.owner_bot_user_id && existing.owner_bot_user_id !== auth.authUserId) {
        return slackError(c, "not_view_owner");
      }
      resolvedFileId = rawListId;
      resolvedName = rawName ?? existing?.name;
    } else if (viewType === "pull_request") {
      if (!viewKey || !rawPrUrl) return slackError(c, "missing_required_arg");
      const parsedPr = parseGithubPullRequestUrl(rawPrUrl);
      if ("error" in parsedPr) return slackError(c, parsedPr.error);
      resolvedPrUrl = parsedPr.canonicalUrl;
      existing = channelViews.find((v) => v.type === "pull_request" && v.view_key === viewKey);
      if (existing && existing.owner_bot_user_id && existing.owner_bot_user_id !== auth.authUserId) {
        return slackError(c, "not_view_owner");
      }
      resolvedFileId = "";
      resolvedName = rawName ?? defaultViewNameFromKey(viewKey);
      if (config.github_connected === false) {
        warnings.push("github_not_connected");
      }
    }

    // Check channel view and tab limits when creating a new view.
    if (!existing) {
      const addsTab = !(viewType === "pull_request" || (viewType === "diff" && !viewKey));
      if (addsTab) {
        const existingTabCount = channelViews.filter(
          (v) => !(v.type === "pull_request" || (v.type === "diff" && v.view_id === "code")),
        ).length;
        const extraTabs = store.getData<Record<string, number>>("slack.channel_extra_tabs")?.[ch.channel_id] ?? 0;
        if (existingTabCount + extraTabs >= MAX_CHANNEL_TABS) {
          return slackError(c, viewType === "canvas" ? "canvas_tab_creation_failed" : "view_creation_failed");
        }
      }

      if (viewType === "pull_request") {
        const prCount = channelViews.filter((v) => v.type === "pull_request").length;
        if (prCount >= MAX_PULL_REQUEST_VIEWS) {
          return slackError(c, "too_many_pull_request_views");
        }
      } else {
        const otherCount = channelViews.filter((v) => v.type !== "pull_request").length;
        if (otherCount >= MAX_OTHER_VIEWS) {
          return slackError(c, "too_many_views");
        }
      }
    }

    // Update channel branches when writing Code tab diff.
    if (viewType === "diff" && !viewKey && (baseBranch !== undefined || headBranch !== undefined)) {
      const nextMeta: SlackCodeChannelMeta = {
        ...ch.code_channel_meta!,
        ...(baseBranch !== undefined ? { base_branch: baseBranch } : {}),
        ...(headBranch !== undefined ? { head_branch: headBranch } : {}),
      };
      ss().channels.update(ch.id, { code_channel_meta: nextMeta });
    }

    const now = slackNowSeconds(store);
    let saved: SlackCodeChannelView;

    if (existing) {
      let nextVersion = existing.content_version + 1;
      let nextViewId = existing.view_id;

      if (viewType === "pull_request") {
        if (existing.pr_url === resolvedPrUrl && existing.name === resolvedName) {
          // Matching PR URL and label is a no-op that keeps content_version unchanged.
          return slackOk(c, {
            channel_id: ch.channel_id,
            view_id: existing.view_id,
            file_id: "",
            content_version: existing.content_version,
            type: existing.type,
            pr_url: existing.pr_url,
            ...formatWarnings(warnings),
          });
        }
        if (existing.pr_url === resolvedPrUrl) {
          nextVersion = existing.content_version;
        }
      } else if (viewType === "html" && sourceKind === "file_id" && existing.file_id !== resolvedFileId) {
        nextViewId = generateSlackId("Ct");
      }

      const nextBaseBranch =
        viewType === "diff" && viewKey
          ? baseBranch === ""
            ? undefined
            : (baseBranch ?? existing.base_branch)
          : (baseBranch ?? existing.base_branch);
      const nextHeadBranch =
        viewType === "diff" && viewKey
          ? headBranch === ""
            ? undefined
            : (headBranch ?? existing.head_branch)
          : (headBranch ?? existing.head_branch);

      saved = ss().codeChannelViews.update(existing.id, {
        view_id: nextViewId,
        name: resolvedName,
        file_id: resolvedFileId,
        ...(resolvedContent !== undefined ? { content: resolvedContent } : {}),
        ...(resolvedBlocks !== undefined ? { blocks: resolvedBlocks } : {}),
        ...(rawCsp !== undefined ? { csp: rawCsp } : {}),
        ...(resolvedPrUrl !== undefined ? { pr_url: resolvedPrUrl } : {}),
        ...(accessLevel !== undefined && viewType !== "list" ? { access_level: accessLevel } : {}),
        ...(agentContentHash !== undefined ? { agent_content_hash: agentContentHash } : {}),
        base_branch: nextBaseBranch,
        head_branch: nextHeadBranch,
        content_version: nextVersion,
      })!;
    } else {
      const viewId = viewType === "diff" && !viewKey ? "code" : generateSlackId("Ct");
      saved = ss().codeChannelViews.insert({
        view_id: viewId,
        channel_id: ch.channel_id,
        type: viewType,
        ...(viewKey && viewType !== "canvas" && viewType !== "list" ? { view_key: viewKey } : {}),
        ...(resolvedName !== undefined ? { name: resolvedName } : {}),
        file_id: resolvedFileId,
        ...(rawCanvasId && viewType === "canvas" ? { canvas_id: rawCanvasId } : {}),
        ...(rawListId && viewType === "list" ? { list_id: rawListId } : {}),
        ...(resolvedPrUrl ? { pr_url: resolvedPrUrl } : {}),
        ...(resolvedContent !== undefined ? { content: resolvedContent } : {}),
        ...(sourceKind ? { source_kind: sourceKind } : {}),
        ...(resolvedBlocks !== undefined ? { blocks: resolvedBlocks } : {}),
        ...(rawCsp !== undefined ? { csp: rawCsp } : {}),
        ...(viewType === "canvas" || viewType === "list" ? { access_level: accessLevel ?? "write" } : {}),
        ...(agentContentHash !== undefined ? { agent_content_hash: agentContentHash } : {}),
        ...(baseBranch ? { base_branch: baseBranch } : {}),
        ...(headBranch ? { head_branch: headBranch } : {}),
        ...(viewId !== "code" ? { owner_bot_user_id: auth.authUserId } : {}),
        content_version: 1,
        date_added: now,
      });

      if (viewType === "canvas" && rawCanvasId) {
        const canvas = ss().canvases.findOneBy("canvas_id", rawCanvasId);
        if (canvas && !canvas.channel_id) {
          ss().canvases.update(canvas.id, { channel_id: ch.channel_id });
        }
      }
      if (viewType === "list" && rawListId) {
        const list = ss().lists.findOneBy("list_id", rawListId);
        if (list && !list.channel_ids.includes(ch.channel_id)) {
          ss().lists.update(list.id, { channel_ids: [...list.channel_ids, ch.channel_id] });
        }
      }
    }

    return slackOk(c, {
      channel_id: ch.channel_id,
      view_id: saved.view_id,
      file_id: saved.file_id ?? "",
      ...(saved.canvas_id ? { canvas_id: saved.canvas_id } : {}),
      ...(saved.list_id ? { list_id: saved.list_id } : {}),
      ...(saved.pr_url ? { pr_url: saved.pr_url } : {}),
      content_version: saved.content_version,
      type: saved.type,
      ...formatWarnings(warnings),
    });
  });

  // agents.conversations.listViews
  app.post("/api/agents.conversations.listViews", async (c) => {
    const auth = await requireBotAuth(c);
    if ("error" in auth) return auth.error;

    const scopeError = requireSlackScopes(c, store, [["code_channels:manage", "channels:manage"]]);
    if (scopeError) return scopeError;

    const body = await parseSlackBody(c);
    const channelId = typeof body.channel_id === "string" ? body.channel_id : "";
    if (!channelId) return slackError(c, "channel_not_found");

    const ch = ss().channels.findOneBy("channel_id", channelId);
    if (!ch) return slackError(c, "channel_not_found");
    if (!isCodeChannel(ch)) return slackError(c, "not_agent_channel");
    if (!isChannelAgentBot(ch, auth.authSlackUser, auth.authUserId)) {
      return slackError(c, "not_authorized");
    }

    const allViews = ss()
      .codeChannelViews.findBy("channel_id", ch.channel_id)
      .sort((a, b) => a.id - b.id);

    const legacyHtmlViews = allViews
      .filter((v) => v.type === "html")
      .map((v) => ({
        view_id: v.view_id,
        view_key: v.view_key,
        file_id: v.file_id,
        label: v.name ?? "",
        content_version: v.content_version,
        date_added: v.date_added,
      }));

    return slackOk(c, {
      views: legacyHtmlViews,
      session_views: allViews.map(formatCodeChannelViewForList),
    });
  });

  // agents.conversations.removeView
  app.post("/api/agents.conversations.removeView", async (c) => {
    const auth = await requireBotAuth(c);
    if ("error" in auth) return auth.error;

    const scopeError = requireSlackScopes(c, store, [["code_channels:manage", "channels:manage"]]);
    if (scopeError) return scopeError;

    const body = await parseSlackBody(c);
    const channelId = typeof body.channel_id === "string" ? body.channel_id : "";
    if (!channelId) return slackError(c, "channel_not_found");

    const ch = ss().channels.findOneBy("channel_id", channelId);
    if (!ch) return slackError(c, "channel_not_found");
    if (!isCodeChannel(ch)) return slackError(c, "not_agent_channel");
    if (!isChannelAgentBot(ch, auth.authSlackUser, auth.authUserId)) {
      return slackError(c, "not_authorized");
    }

    const viewKey = typeof body.view_key === "string" && body.view_key.trim() ? body.view_key.trim() : undefined;
    const viewId = typeof body.view_id === "string" && body.view_id.trim() ? body.view_id.trim() : undefined;
    if ((viewKey !== undefined) === (viewId !== undefined)) {
      return slackError(c, "invalid_arguments");
    }

    const channelViews = ss().codeChannelViews.findBy("channel_id", ch.channel_id);
    let target: SlackCodeChannelView | undefined;
    if (viewId) {
      target = channelViews.find((v) => v.view_id === viewId);
    } else if (viewKey) {
      const matches = channelViews.filter(
        (v) =>
          v.view_id !== "code" &&
          (v.view_key === viewKey ||
            (v.type === "canvas" && v.canvas_id === viewKey) ||
            (v.type === "list" && v.list_id === viewKey)),
      );
      if (matches.length > 1) return slackError(c, "ambiguous_view_key");
      target = matches[0];
    }

    if (!target) return slackError(c, "view_not_found");

    const unrestrictedRemoval = target.view_id === "code" || target.type === "canvas" || target.type === "list";
    if (!unrestrictedRemoval && target.owner_bot_user_id && target.owner_bot_user_id !== auth.authUserId) {
      return slackError(c, "not_view_owner");
    }

    ss().codeChannelViews.delete(target.id);
    return slackOk(c, { channel_id: ch.channel_id, view_id: target.view_id });
  });

  // agents.conversations.archive
  app.post("/api/agents.conversations.archive", async (c) => {
    const auth = await requireBotAuth(c);
    if ("error" in auth) return auth.error;

    const scopeError = requireSlackScopes(c, store, [["code_channels:manage", "channels:manage"]]);
    if (scopeError) return scopeError;

    const body = await parseSlackBody(c);
    const channelId = typeof body.channel_id === "string" ? body.channel_id : "";
    const summaryMessageTs =
      typeof body.summary_message_ts === "string" && body.summary_message_ts.trim()
        ? body.summary_message_ts.trim()
        : undefined;
    if (!channelId) return slackError(c, "channel_not_found");

    const ch = ss().channels.findOneBy("channel_id", channelId);
    if (!ch) return slackError(c, "channel_not_found");
    if (!isCodeChannel(ch)) return slackError(c, "not_agent_channel");
    if (!isAssignedAgentBot(ch, auth.authUserId) || !isSlackChannelMember(ch, auth.authSlackUser, auth.authUserId)) {
      return slackError(c, "not_authorized");
    }
    if (getCodeChannelsConfig(store).archive_restricted) {
      return slackError(c, "restricted_action");
    }
    if (ch.is_archived) return slackError(c, "already_archived");

    let updatedMeta = ch.code_channel_meta!;
    if (summaryMessageTs) {
      const originLink = ch.code_channel_meta?.origin_link;
      if (!originLink) return slackError(c, "no_origin_link");

      const originChannel = ss().channels.findOneBy("channel_id", originLink.channel_id);
      if (!originChannel) return slackError(c, "origin_channel_not_found");

      const originMessage = ss()
        .messages.findBy("channel_id", originChannel.channel_id)
        .find((m) => m.ts === originLink.ts);
      if (!originMessage) return slackError(c, "origin_message_not_found");

      const summaryMessage = ss()
        .messages.findBy("channel_id", ch.channel_id)
        .find((m) => m.ts === summaryMessageTs);
      if (!summaryMessage) return slackError(c, "summary_message_not_found");

      updatedMeta = {
        ...updatedMeta,
        summary_message: {
          message_ts: summaryMessage.ts,
          ...(summaryMessage.thread_ts ? { thread_ts: summaryMessage.thread_ts } : {}),
        },
      };

      // Share the summary message back as a thread reply on the origin message.
      const replyTs = generateTs();
      const botId =
        auth.tokenRecord?.bot_id ??
        ss()
          .bots.all()
          .find((b) => b.user_id === auth.authUserId)?.bot_id;
      const sharedReply = ss().messages.insert({
        ts: replyTs,
        channel_id: originChannel.channel_id,
        user: auth.authUserId,
        text: summaryMessage.text,
        type: "message",
        thread_ts: originMessage.ts,
        parent_user_id: originMessage.user,
        ...(summaryMessage.blocks ? { blocks: summaryMessage.blocks } : {}),
        ...(summaryMessage.attachments ? { attachments: summaryMessage.attachments } : {}),
        ...(botId ? slackBotMessageFields(store, botId, originChannel.team_id, auth.callingApp?.app_id) : {}),
        reply_count: 0,
        reply_users: [],
        reactions: [],
      });

      const replyUsers = originMessage.reply_users.includes(auth.authUserId)
        ? originMessage.reply_users
        : [...originMessage.reply_users, auth.authUserId];
      ss().messages.update(originMessage.id, {
        reply_count: originMessage.reply_count + 1,
        reply_users: replyUsers,
      });

      await dispatchSlackEvent(store, webhooks, resolveSlackEventTeamId(c, store, originChannel.team_id), {
        ...formatSlackMessage(sharedReply),
        type: "message",
        channel: originChannel.channel_id,
      });
    }

    const archived = ss().channels.update(ch.id, {
      is_archived: true,
      code_channel_meta: updatedMeta,
    })!;

    await dispatchSlackEvent(store, webhooks, resolveSlackEventTeamId(c, store, archived.team_id), {
      type: archived.is_private ? "group_archive" : "channel_archive",
      channel: archived.channel_id,
      user: auth.authUserId,
    });

    return slackOk(c, {});
  });

  // agents.sessions.setStatus
  app.post("/api/agents.sessions.setStatus", async (c) => {
    const auth = await requireBotAuth(c);
    if ("error" in auth) return auth.error;

    const scopeError = requireSlackScopes(c, store, ["chat:write"]);
    if (scopeError) return scopeError;

    if (getCodeChannelsConfig(store).agent_tasks_disabled) {
      return slackError(c, "feature_disabled");
    }

    const body = await parseSlackBody(c);
    const channelId = typeof body.channel_id === "string" ? body.channel_id : "";
    const threadTs = typeof body.thread_ts === "string" && body.thread_ts.trim() ? body.thread_ts.trim() : undefined;
    const status = typeof body.status === "string" ? body.status : "";
    const title = typeof body.title === "string" ? body.title : undefined;
    const initiatorUserId =
      typeof body.initiator_user_id === "string" && body.initiator_user_id.trim()
        ? body.initiator_user_id.trim()
        : undefined;

    if (!channelId) return slackError(c, "channel_not_found");
    if (!VALID_AGENT_SESSION_STATUSES.has(status as SlackAgentSessionStatus)) {
      return slackError(c, "invalid_status");
    }

    const ch = ss().channels.findOneBy("channel_id", channelId);
    if (!ch) return slackError(c, "channel_not_found");
    if (!isSlackChannelMember(ch, auth.authSlackUser, auth.authUserId)) {
      return slackError(c, "not_authorized");
    }

    const codeChannel = isCodeChannel(ch);
    if (codeChannel && threadTs) {
      return slackError(c, "thread_ts_not_allowed");
    }
    if (!codeChannel && !threadTs) {
      return slackError(c, "thread_ts_required");
    }

    if (title !== undefined && title.length > 200) {
      return slackError(c, "invalid_arguments");
    }

    if (initiatorUserId) {
      const initiator = ss().users.findOneBy("user_id", initiatorUserId);
      if (!initiator || initiator.deleted || !isSlackChannelMember(ch, initiator, initiatorUserId)) {
        return slackError(c, "user_not_found");
      }
    }

    const iconEmoji = typeof body.icon_emoji === "string" && body.icon_emoji.length > 0 ? body.icon_emoji : undefined;
    const iconUrl = typeof body.icon_url === "string" && body.icon_url.length > 0 ? body.icon_url : undefined;
    const username = typeof body.username === "string" && body.username.length > 0 ? body.username : undefined;
    if (username !== undefined && username.length > 200) {
      return slackError(c, "invalid_arguments");
    }

    const hasIdentityOverride = iconEmoji !== undefined || iconUrl !== undefined || username !== undefined;
    if (hasIdentityOverride) {
      const customizeScopeError = requireSlackScopes(c, store, ["chat:write.customize"]);
      if (customizeScopeError) return customizeScopeError;
    }

    const session = upsertAgentSessionForStatus(store, {
      channel: ch,
      threadTs: codeChannel ? undefined : threadTs,
      agentUserId: auth.authUserId,
      status: status as SlackAgentSessionStatus,
      title: title?.trim() || undefined,
      initiatorUserId,
      appId: auth.callingApp?.app_id,
      identityOverride: {
        shouldReplace: hasIdentityOverride,
        icon_emoji: iconEmoji,
        icon_url: iconUrl,
        username,
      },
    });

    const warnings: string[] = [];
    if (!isSubscribedToSlackEvent(store, webhooks, auth.callingApp, "agent_session_stopped")) {
      warnings.push("missing_agent_session_stopped_event_subscription");
    }

    return slackOk(c, {
      status: session.status,
      agent_status: status,
      ...(session.title ? { title: session.title } : {}),
      ...formatWarnings(warnings),
    });
  });

  // agents.sessions.rename
  app.post("/api/agents.sessions.rename", async (c) => {
    const auth = await requireBotAuth(c);
    if ("error" in auth) return auth.error;

    const scopeError = requireSlackScopes(c, store, ["chat:write"]);
    if (scopeError) return scopeError;

    if (getCodeChannelsConfig(store).agent_tasks_disabled) {
      return slackError(c, "feature_disabled");
    }

    const body = await parseSlackBody(c);
    const channelId = typeof body.channel_id === "string" ? body.channel_id : "";
    const threadTs = typeof body.thread_ts === "string" && body.thread_ts.trim() ? body.thread_ts.trim() : undefined;
    const rawTitle = typeof body.title === "string" ? body.title.trim() : "";

    if (!channelId) return slackError(c, "channel_not_found");
    if (!rawTitle || rawTitle.length > 200) return slackError(c, "invalid_arguments");

    const ch = ss().channels.findOneBy("channel_id", channelId);
    if (!ch) return slackError(c, "channel_not_found");
    if (ch.is_archived) return slackError(c, "is_archived");
    if (!isSlackChannelMember(ch, auth.authSlackUser, auth.authUserId)) {
      return slackError(c, "not_authorized");
    }

    const codeChannel = isCodeChannel(ch);
    if (codeChannel && threadTs) {
      return slackError(c, "thread_ts_not_allowed");
    }
    if (!codeChannel && !threadTs) {
      return slackError(c, "thread_ts_required");
    }

    const key = agentSessionKey(ch.channel_id, codeChannel ? undefined : threadTs);
    const existing = ss().agentSessions.findOneBy("session_key", key);
    if (!existing) {
      return slackError(c, "session_not_found");
    }

    if (codeChannel) {
      const slug = slugifyCodeChannelName(rawTitle);
      if (!slug) return slackError(c, "invalid_name");
      const taken = ss()
        .channels.all()
        .some((other) => !other.is_im && !other.is_mpim && other.id !== ch.id && other.name === slug);
      if (taken) return slackError(c, "name_taken");

      if (slug !== ch.name) {
        const updatedChannel = ss().channels.update(ch.id, { name: slug })!;
        await dispatchSlackEvent(store, webhooks, resolveSlackEventTeamId(c, store, updatedChannel.team_id), {
          type: updatedChannel.is_private ? "group_rename" : "channel_rename",
          channel: {
            id: updatedChannel.channel_id,
            name: updatedChannel.name,
            created: Math.floor(new Date(updatedChannel.created_at).getTime() / 1000),
          },
        });
      }
    }

    ss().agentSessions.update(existing.id, { title: rawTitle });

    return slackOk(c, { title: rawTitle });
  });

  // Simulation helper: post a message as a specified user (triggers message, message.session, and app_mention).
  app.post("/_slack/simulate/message", async (c) => {
    const authUser = c.get("authUser");
    if (!authUser) return slackError(c, "not_authed");

    const body = await parseSlackBody(c);
    const channelRef =
      typeof body.channel === "string" ? body.channel : typeof body.channel_id === "string" ? body.channel_id : "";
    const userRef = typeof body.user === "string" ? body.user : getAuthUserId(authUser);
    const threadTs = typeof body.thread_ts === "string" && body.thread_ts.trim() ? body.thread_ts.trim() : undefined;

    const richMessage = parseSlackRichMessageFields(body);
    if (richMessage.error) return slackError(c, richMessage.error);
    const text = typeof body.text === "string" ? body.text : "";
    const normalizedText = normalizeSlackMessageText(text);
    if (!hasSlackMessageContent(text, richMessage.fields)) return slackError(c, "no_text");

    const ch =
      ss().channels.findOneBy("channel_id", channelRef) ??
      ss()
        .channels.all()
        .find((item) => !item.is_im && !item.is_mpim && item.name === channelRef);
    if (!ch) return slackError(c, "channel_not_found");
    if (ch.is_archived) return slackError(c, "is_archived");

    const user = ss().users.findOneBy("user_id", userRef) ?? ss().users.findOneBy("name", userRef);
    if (!user || user.deleted) return slackError(c, "user_not_found");
    if (!isSlackChannelMember(ch, user, user.user_id)) return slackError(c, "not_in_channel");

    const ts = generateTs();
    const parent = findSlackThreadParent(store, ch.channel_id, threadTs, ts);
    const msg = ss().messages.insert({
      ts,
      channel_id: ch.channel_id,
      user: user.user_id,
      text: normalizedText.text,
      type: "message",
      ...(threadTs ? { thread_ts: threadTs } : {}),
      ...(parent?.user ? { parent_user_id: parent.user } : {}),
      ...richMessage.fields,
      reply_count: 0,
      reply_users: [],
      reactions: [],
    });

    if (parent) {
      const replyUsers = parent.reply_users.includes(user.user_id)
        ? parent.reply_users
        : [...parent.reply_users, user.user_id];
      ss().messages.update(parent.id, {
        reply_count: parent.reply_count + 1,
        reply_users: replyUsers,
      });
    }

    const teamId = resolveSlackEventTeamId(c, store, ch.team_id);
    await dispatchSlackEvent(store, webhooks, teamId, {
      ...formatSlackMessage(msg),
      type: "message",
      channel: ch.channel_id,
    });

    if (!ch.is_im && !ch.is_mpim) {
      const mentionedUsers = new Set([...msg.text.matchAll(/<@([^<>\s|]+)(?:\|[^<>]*)?>/g)].map((match) => match[1]));
      if (mentionedUsers.size > 0) {
        for (const installation of ss().installations.findBy("team_id", teamId)) {
          if (!mentionedUsers.has(installation.bot_user_id)) continue;
          const botUser = ss().users.findOneBy("user_id", installation.bot_user_id);
          const bot = ss().bots.findOneBy("bot_id", installation.bot_id);
          if (
            !botUser ||
            !botUser.is_bot ||
            botUser.deleted ||
            !bot ||
            bot.deleted ||
            !isSlackChannelMember(ch, botUser, botUser.user_id)
          ) {
            continue;
          }
          await dispatchSlackEvent(
            store,
            webhooks,
            teamId,
            {
              ...formatSlackMessage(msg),
              type: "app_mention",
              channel: ch.channel_id,
              event_ts: msg.ts,
            },
            installation,
          );
        }
      }
    }

    return slackOk(c, {
      channel: ch.channel_id,
      ts,
      message: formatSlackMessage(msg),
      ...slackMessageTextResponseMetadata(normalizedText),
    });
  });

  // Simulation helper: simulate a user clicking the native Stop button on an agent session.
  app.post("/_slack/simulate/session-stop", async (c) => {
    const authUser = c.get("authUser");
    if (!authUser) return slackError(c, "not_authed");

    const body = await parseSlackBody(c);
    const channelRef =
      typeof body.channel === "string" ? body.channel : typeof body.channel_id === "string" ? body.channel_id : "";
    const threadTs = typeof body.thread_ts === "string" && body.thread_ts.trim() ? body.thread_ts.trim() : undefined;

    const ch =
      ss().channels.findOneBy("channel_id", channelRef) ??
      ss()
        .channels.all()
        .find((item) => !item.is_im && !item.is_mpim && item.name === channelRef);
    if (!ch) return slackError(c, "channel_not_found");

    const codeChannel = isCodeChannel(ch);
    if (codeChannel && threadTs) {
      return slackError(c, "thread_ts_not_allowed");
    }
    if (!codeChannel && !threadTs) {
      return slackError(c, "thread_ts_required");
    }

    const userRef = typeof body.user === "string" ? body.user : getAuthUserId(authUser);
    const user = ss().users.findOneBy("user_id", userRef) ?? ss().users.findOneBy("name", userRef);
    if (!user || user.deleted) return slackError(c, "user_not_found");
    if (!isSlackChannelMember(ch, user, user.user_id)) return slackError(c, "not_in_channel");

    const key = agentSessionKey(ch.channel_id, codeChannel ? undefined : threadTs);
    const existing = ss().agentSessions.findOneBy("session_key", key);
    if (!existing) return slackError(c, "session_not_found");
    reconcileAgentSessionTimeouts(store, existing);

    const eventTs = generateTs();
    const streamingMessageTs = await stopStreamsForSession(
      store,
      webhooks,
      ch.channel_id,
      codeChannel ? undefined : threadTs,
    );
    const eventPayload: Record<string, unknown> = {
      type: "agent_session_stopped",
      channel: ch.channel_id,
      ...(codeChannel ? {} : { thread_ts: threadTs }),
      user: user.user_id,
      streaming_message_ts: streamingMessageTs,
      event_ts: eventTs,
    };

    await dispatchSlackEvent(store, webhooks, resolveSlackEventTeamId(c, store, ch.team_id), eventPayload);

    return slackOk(c, { event: eventPayload });
  });

  // Simulation helper: advance the Slack emulator clock to test timeouts without waiting.
  app.post("/_slack/simulate/advance-time", async (c) => {
    const authUser = c.get("authUser");
    if (!authUser) return slackError(c, "not_authed");

    const body = await parseSlackBody(c);
    const hasSeconds = body.seconds !== undefined;
    const hasMs = body.ms !== undefined;
    if (!hasSeconds && !hasMs) return slackError(c, "invalid_arguments");

    const seconds = hasSeconds ? Number(body.seconds) : 0;
    const ms = hasMs ? Number(body.ms) : 0;
    if (!Number.isFinite(seconds) || !Number.isFinite(ms) || seconds < 0 || ms < 0) {
      return slackError(c, "invalid_arguments");
    }

    const deltaMs = Math.round(seconds * 1000 + ms);
    const offsetMs = advanceSlackClockMs(store, deltaMs);
    reconcileAllAgentSessionTimeouts(store);
    await reconcileExpiredStreams(store, webhooks);

    return slackOk(c, {
      now_ms: slackNowMs(store),
      offset_ms: offsetMs,
    });
  });

  // agents.conversations.setCommands
  app.post("/api/agents.conversations.setCommands", async (c) => {
    const auth = await requireBotAuth(c);
    if ("error" in auth) return auth.error;

    const scopeError = requireSlackScopes(c, store, [["code_channels:manage", "channels:manage"]]);
    if (scopeError) return scopeError;

    const body = await parseSlackBody(c);
    const channelId = typeof body.channel_id === "string" ? body.channel_id : "";
    if (!channelId) return slackError(c, "channel_not_found");

    const ch = ss().channels.findOneBy("channel_id", channelId);
    if (!ch) return slackError(c, "channel_not_found");
    if (!isCodeChannel(ch)) return slackError(c, "not_agent_channel");
    if (!isChannelAgentBot(ch, auth.authSlackUser, auth.authUserId)) {
      return slackError(c, "not_authorized");
    }

    if (auth.callingApp) {
      const requestUrl =
        auth.callingApp.features?.code_channels?.slash_command_url ?? auth.callingApp.interactivity_url;
      if (!requestUrl) {
        return slackError(c, "no_actions_url");
      }
    }

    const rawCommands = parseJsonArrayField(body.commands);
    if (!rawCommands) return slackError(c, "invalid_commands");

    const seenNames = new Set<string>();
    const normalized: SlackCodeChannelCommand[] = [];
    for (const entry of rawCommands) {
      if (!isPlainObject(entry)) return slackError(c, "invalid_commands");
      if (typeof entry.name !== "string" || typeof entry.description !== "string") {
        return slackError(c, "invalid_commands");
      }
      const name = entry.name.trim();
      const description = entry.description.trim();
      if (!name || name.startsWith("/") || name.length > 31 || !/^[a-z0-9][a-z0-9_-]*$/i.test(name)) {
        return slackError(c, "invalid_commands");
      }
      if (!description || description.length > 255) {
        return slackError(c, "invalid_commands");
      }
      const lowerName = name.toLowerCase();
      if (BUILTIN_SLASH_COMMANDS.has(lowerName)) {
        return slackError(c, "colliding_with_builtin");
      }
      if (seenNames.has(lowerName)) {
        return slackError(c, "duplicate_command");
      }
      seenNames.add(lowerName);

      let argumentHint: string | undefined;
      if (entry.argument_hint !== undefined) {
        if (typeof entry.argument_hint !== "string" || entry.argument_hint.length > 255) {
          return slackError(c, "invalid_commands");
        }
        argumentHint = entry.argument_hint;
      }
      const shouldEscape = parseOptionalSlackBoolean(entry.should_escape);
      if (entry.should_escape !== undefined && shouldEscape === undefined) {
        return slackError(c, "invalid_commands");
      }

      normalized.push({
        name: lowerName,
        description,
        ...(argumentHint !== undefined ? { argument_hint: argumentHint } : {}),
        ...(shouldEscape !== undefined ? { should_escape: shouldEscape } : {}),
        ...(auth.callingApp?.app_id ? { app_id: auth.callingApp.app_id } : {}),
        bot_user_id: auth.authUserId,
      });
    }

    const existingByAgent = { ...(ch.code_channel_meta?.commands_by_agent ?? {}) };
    const otherAgentCommandCount = Object.entries(existingByAgent)
      .filter(([agentId]) => agentId !== auth.authUserId)
      .reduce((sum, [, cmds]) => sum + cmds.length, 0);
    if (otherAgentCommandCount + normalized.length > MAX_CHANNEL_COMMANDS) {
      return slackError(c, "too_many_commands");
    }

    if (normalized.length === 0) {
      delete existingByAgent[auth.authUserId];
    } else {
      existingByAgent[auth.authUserId] = normalized;
    }

    ss().channels.update(ch.id, {
      code_channel_meta: {
        ...ch.code_channel_meta!,
        commands_by_agent: existingByAgent,
      },
    });

    return slackOk(c, {
      channel_id: ch.channel_id,
      command_count: normalized.length,
    });
  });

  // Simulation helper: invoke a code channel slash command and deliver a signed form POST to slash_command_url.
  app.post("/_slack/simulate/slash-command", async (c) => {
    const authUser = c.get("authUser");
    if (!authUser) return slackError(c, "not_authed");

    const body = await parseSlackBody(c);
    const channelRef =
      typeof body.channel === "string" ? body.channel : typeof body.channel_id === "string" ? body.channel_id : "";
    const rawCommand = typeof body.command === "string" ? body.command.trim() : "";
    const text = typeof body.text === "string" ? body.text : "";
    const requestedAppId = typeof body.app_id === "string" && body.app_id.trim() ? body.app_id.trim() : undefined;

    if (!channelRef) return slackError(c, "channel_not_found");
    if (!rawCommand) return slackError(c, "invalid_arguments");

    const ch =
      ss().channels.findOneBy("channel_id", channelRef) ??
      ss()
        .channels.all()
        .find((item) => !item.is_im && !item.is_mpim && item.name === channelRef);
    if (!ch) return slackError(c, "channel_not_found");
    if (!isCodeChannel(ch)) return slackError(c, "not_agent_channel");
    if (ch.is_archived) return slackError(c, "is_archived");

    const userRef = typeof body.user === "string" ? body.user : getAuthUserId(authUser);
    const user = ss().users.findOneBy("user_id", userRef) ?? ss().users.findOneBy("name", userRef);
    if (!user || user.deleted) return slackError(c, "user_not_found");
    if (!isSlackChannelMember(ch, user, user.user_id)) return slackError(c, "not_in_channel");

    const commandName = rawCommand.replace(/^\//, "").toLowerCase();
    const allCommands = Object.values(ch.code_channel_meta?.commands_by_agent ?? {}).flat();
    let matches = allCommands.filter((cmd) => cmd.name === commandName);
    if (requestedAppId) {
      matches = matches.filter((cmd) => cmd.app_id === requestedAppId);
    }
    if (matches.length === 0) return slackError(c, "command_not_found");
    if (matches.length > 1) return slackError(c, "ambiguous_command");

    const matched = matches[0]!;
    const targetApp = matched.app_id
      ? ss().oauthApps.findOneBy("app_id", matched.app_id)
      : ss()
          .oauthApps.all()
          .find((a) => a.bot_user_id === matched.bot_user_id);
    const targetUrl = targetApp?.features?.code_channels?.slash_command_url ?? targetApp?.interactivity_url;
    if (!targetApp?.app_id || !targetUrl) return slackError(c, "no_actions_url");

    const installation = ss()
      .installations.findBy("app_id", targetApp.app_id)
      .find((inst) => inst.team_id === ch.team_id);
    const botId = installation?.bot_id ?? targetApp.bot_id ?? "B000000001";
    const botUserId = installation?.bot_user_id ?? matched.bot_user_id;

    const trigger = createSlackViewTrigger(store, {
      team_id: ch.team_id,
      user_id: user.user_id,
      app_id: targetApp.app_id,
    });
    const responseRecord = ss().responseUrls.insert({
      response_id: randomUUID(),
      app_id: targetApp.app_id,
      bot_id: botId,
      bot_user_id: botUserId,
      channel_id: ch.channel_id,
      message_ts: generateTs(),
      user_id: user.user_id,
      is_ephemeral: true,
      expires_at: slackNowMs(store) + 30 * 60 * 1000,
      uses: 0,
    });

    const team = ss().teams.findOneBy("team_id", ch.team_id);
    const responseUrl = slackResponseUrl(store, baseUrl, responseRecord.response_id);
    const payloadObj: Record<string, string> = {
      token: store.getData<string>("slack.verification_token") ?? "emulate-verification-token",
      team_id: ch.team_id,
      team_domain: team?.domain ?? "emulate",
      channel_id: ch.channel_id,
      channel_name: ch.name,
      user_id: user.user_id,
      user_name: user.name,
      command: `/${matched.name}`,
      text,
      api_app_id: targetApp.app_id,
      response_url: responseUrl,
      trigger_id: trigger.trigger_id,
    };

    const formBody = new URLSearchParams(payloadObj).toString();
    const delivery = ss().interactionDeliveries.insert({
      app_id: targetApp.app_id,
      type: "slash_command",
      payload: payloadObj,
      status_code: null,
      success: false,
    });

    try {
      const response = await fetch(targetUrl, {
        method: "POST",
        body: formBody,
        headers: slackRequestHeaders(
          store,
          formBody,
          "application/x-www-form-urlencoded",
          targetApp.event_subscriptions?.signing_secret,
        ),
        signal: AbortSignal.timeout(3000),
      });
      const responseBody = await response.text();
      const ok = response.status >= 200 && response.status < 300;
      ss().interactionDeliveries.update(delivery.id, {
        status_code: response.status,
        success: ok,
      });
      if (!ok) {
        return c.json({ ok: false, error: "slash_command_delivery_failed", delivery_id: delivery.id });
      }
      return slackOk(c, {
        delivery_id: delivery.id,
        payload: payloadObj,
        response_body: responseBody,
      });
    } catch {
      return c.json({ ok: false, error: "slash_command_delivery_failed", delivery_id: delivery.id });
    }
  });

  // agents.conversations.getCanvas
  app.post("/api/agents.conversations.getCanvas", async (c) => {
    const auth = await requireBotAuth(c);
    if ("error" in auth) return auth.error;

    const scopeError = requireSlackScopes(c, store, [["code_channels:manage", "channels:manage"]]);
    if (scopeError) return scopeError;

    const body = await parseSlackBody(c);
    const channelId = typeof body.channel === "string" ? body.channel : "";
    const canvasId = typeof body.canvas_id === "string" ? body.canvas_id : "";
    const contentFormat = body.content_format === undefined ? "markdown" : body.content_format;
    const includeResolved = parseOptionalSlackBoolean(body.include_resolved) ?? false;

    if (!channelId) return slackError(c, "channel_not_found");
    if (contentFormat !== "markdown") return slackError(c, "invalid_arguments");
    if (body.include_resolved !== undefined && parseOptionalSlackBoolean(body.include_resolved) === undefined) {
      return slackError(c, "invalid_arguments");
    }

    const ch = ss().channels.findOneBy("channel_id", channelId);
    if (!ch) return slackError(c, "channel_not_found");
    if (!isCodeChannel(ch)) return slackError(c, "not_agent_channel");
    if (!isAssignedAgentBot(ch, auth.authUserId) || !isSlackChannelMember(ch, auth.authSlackUser, auth.authUserId)) {
      return slackError(c, "not_authorized");
    }

    if (!canvasId) return slackError(c, "canvas_not_found");
    const canvas = ss().canvases.findOneBy("canvas_id", canvasId);
    const attachedAsView = ss()
      .codeChannelViews.findBy("channel_id", ch.channel_id)
      .some((v) => v.type === "canvas" && v.canvas_id === canvasId);
    if (!canvas || (canvas.channel_id !== ch.channel_id && !attachedAsView)) {
      return slackError(c, "canvas_not_found");
    }

    const filtered = includeResolved ? canvas.comments : canvas.comments.filter((comment) => !comment.is_resolved);
    const hasMoreComments = filtered.length > MAX_CANVAS_COMMENTS;
    const recentComments = hasMoreComments ? filtered.slice(-MAX_CANVAS_COMMENTS) : filtered;

    return slackOk(c, {
      canvas_id: canvas.canvas_id,
      title: canvas.title,
      content: canvas.content,
      comments: recentComments.map((comment) => {
        const hasMoreReplies = comment.replies.length > MAX_CANVAS_REPLIES;
        const replies = hasMoreReplies ? comment.replies.slice(-MAX_CANVAS_REPLIES) : comment.replies;
        return {
          id: comment.id,
          ts: comment.ts,
          user_id: comment.user_id,
          text: comment.text,
          quoted_text: comment.quoted_text,
          is_resolved: comment.is_resolved,
          replies,
          has_more_replies: hasMoreReplies,
        };
      }),
      has_more_comments: hasMoreComments,
    });
  });

  // agents.conversations.setCanvasContent
  app.post("/api/agents.conversations.setCanvasContent", async (c) => {
    const auth = await requireBotAuth(c);
    if ("error" in auth) return auth.error;

    const scopeError = requireSlackScopes(c, store, [["code_channels:manage", "channels:manage"]]);
    if (scopeError) return scopeError;

    const body = await parseSlackBody(c);
    const channelId = typeof body.channel === "string" ? body.channel : "";
    const canvasId = typeof body.canvas_id === "string" ? body.canvas_id : "";
    const content = typeof body.content === "string" ? body.content : undefined;

    if (!channelId) return slackError(c, "channel_not_found");
    if (content === undefined) return slackError(c, "invalid_arguments");

    const ch = ss().channels.findOneBy("channel_id", channelId);
    if (!ch) return slackError(c, "channel_not_found");
    if (!isCodeChannel(ch)) return slackError(c, "not_agent_channel");
    if (!isAssignedAgentBot(ch, auth.authUserId) || !isSlackChannelMember(ch, auth.authSlackUser, auth.authUserId)) {
      return slackError(c, "not_authorized");
    }

    if (!canvasId) return slackError(c, "canvas_not_found");
    const canvas = ss().canvases.findOneBy("canvas_id", canvasId);
    const attachedAsView = ss()
      .codeChannelViews.findBy("channel_id", ch.channel_id)
      .some((v) => v.type === "canvas" && v.canvas_id === canvasId);
    if (!canvas || (canvas.channel_id !== ch.channel_id && !attachedAsView)) {
      return slackError(c, "canvas_not_found");
    }

    if (Buffer.byteLength(content, "utf8") > MAX_CANVAS_CONTENT_BYTES) {
      return slackError(c, "content_too_large");
    }

    if (canvas.content === content) {
      return slackOk(c, {
        canvas_id: canvas.canvas_id,
        sections_changed_count: 0,
      });
    }

    const sectionsChangedCount = countChangedMarkdownSections(canvas.content, content);
    ss().canvases.update(canvas.id, { content });

    return slackOk(c, {
      canvas_id: canvas.canvas_id,
      sections_changed_count: sectionsChangedCount,
    });
  });
}

function splitMarkdownSections(markdown: string): string[] {
  return markdown
    .split(/\n{2,}/)
    .map((section) => section.trim())
    .filter(Boolean);
}

function countChangedMarkdownSections(previous: string, next: string): number {
  const prevSections = splitMarkdownSections(previous);
  const nextSections = splitMarkdownSections(next);
  const maxLen = Math.max(prevSections.length, nextSections.length);
  let changed = 0;
  for (let i = 0; i < maxLen; i++) {
    if (prevSections[i] !== nextSections[i]) changed++;
  }
  return Math.max(changed, 1);
}

function isPlainObject(value: unknown): value is SlackJsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseJsonObjectField(value: unknown): SlackJsonObject | undefined {
  if (isPlainObject(value)) return value;
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value) as unknown;
      return isPlainObject(parsed) ? parsed : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function parseJsonArrayField(value: unknown): unknown[] | undefined {
  if (Array.isArray(value)) return value;
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value) as unknown;
      return Array.isArray(parsed) ? parsed : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function parseOptionalSlackBoolean(value: unknown): boolean | undefined {
  if (value === undefined) return undefined;
  if (value === true || value === "true" || value === 1 || value === "1") return true;
  if (value === false || value === "false" || value === 0 || value === "0") return false;
  return undefined;
}

function defaultViewNameFromKey(viewKey: string): string {
  const segment = viewKey.split("/").filter(Boolean).pop() ?? viewKey;
  return segment.replace(/\.(html|htm)$/i, "") || segment;
}

function parseGithubPullRequestUrl(
  raw: string,
): { canonicalUrl: string } | { error: "invalid_pr_url" | "unsupported_pr_host" } {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { error: "invalid_pr_url" };
  }
  if (url.protocol !== "https:") {
    return { error: "invalid_pr_url" };
  }
  if (url.hostname.toLowerCase() !== "github.com") {
    return { error: "unsupported_pr_host" };
  }
  const match = /^\/([^/]+)\/([^/]+)\/pull\/(\d+)(?:\/.*)?$/.exec(url.pathname);
  if (!match) {
    return { error: "invalid_pr_url" };
  }
  return { canonicalUrl: `https://github.com/${match[1]}/${match[2]}/pull/${match[3]}` };
}

function validateCspDomains(csp: SlackJsonObject): boolean {
  for (const value of Object.values(csp)) {
    if (!Array.isArray(value)) return false;
    for (const entry of value) {
      if (typeof entry !== "string") return false;
      let url: URL;
      try {
        url = new URL(entry);
      } catch {
        return false;
      }
      if (url.protocol !== "https:" || !url.hostname) return false;
      const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
      if (
        host === "localhost" ||
        host.endsWith(".localhost") ||
        host.endsWith(".local") ||
        host.endsWith(".internal")
      ) {
        return false;
      }
      if (isIP(host) !== 0) {
        return false;
      }
    }
  }
  return true;
}
