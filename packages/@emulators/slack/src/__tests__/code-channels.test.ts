import { afterEach, describe, expect, it, vi } from "vitest";
import { getSlackStore, seedFromConfig } from "../index.js";
import { authHeaders, captureFetchRequests, createSlackTestApp, slackTestBaseUrl } from "./helpers.js";

function botHeaders(token: string) {
  return { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
}

function setupCodeChannelWorkspace(options?: {
  strictScopes?: boolean;
  codeChannelsEnabled?: boolean;
  botScopes?: string[];
  botEvents?: string[];
  codeChannelsConfig?: {
    disabled_users?: string[];
    github_connected?: boolean;
    file_editing_disabled?: boolean;
    archive_restricted?: boolean;
    pull_request_views_enabled?: boolean;
  };
  extraUsers?: Array<{ name: string; team_id?: string }>;
  extraChannels?: Array<{ name: string; is_private?: boolean; is_ext_shared?: boolean; is_file_channel?: boolean }>;
  canvases?: Array<{ canvas_id?: string; title: string; content?: string }>;
  lists?: Array<{ list_id?: string; title: string; creator?: string }>;
}) {
  const ctx = createSlackTestApp();
  const botToken = "xoxb-agent-1";
  const secondBotToken = "xoxb-agent-2";
  const userToken = "xoxp-human-1";

  seedFromConfig(ctx.store, slackTestBaseUrl, {
    strict_scopes: options?.strictScopes ?? false,
    users: [{ name: "alice", email: "alice@emulate.dev" }, ...(options?.extraUsers ?? [])],
    channels: [
      { name: "eng", is_private: false },
      { name: "secret-eng", is_private: true },
      ...(options?.extraChannels ?? []),
    ],
    oauth_apps: [
      {
        app_id: "A_AGENT_1",
        client_id: "client-agent-1",
        client_secret: "secret-agent-1",
        name: "Agent One",
        redirect_uris: ["http://localhost:3000/callback"],
        scopes: options?.botScopes ?? [
          "code_channels:manage",
          "chat:write",
          "channels:read",
          "channels:history",
          "groups:read",
          "groups:history",
          "files:read",
          "files:write",
        ],
        bot_id: "B_AGENT_1",
        bot_user_id: "U_BOT_1",
        bot_name: "agent-one",
        features: {
          code_channels: {
            enabled: options?.codeChannelsEnabled ?? true,
          },
        },
        ...(options?.botEvents
          ? {
              event_subscriptions: {
                request_url: "https://agent.example/slack/events",
                bot_events: options.botEvents,
                signing_secret: "agent-signing-secret",
              },
            }
          : {}),
      },
      {
        app_id: "A_AGENT_2",
        client_id: "client-agent-2",
        client_secret: "secret-agent-2",
        name: "Agent Two",
        redirect_uris: ["http://localhost:3000/callback"],
        scopes: ["code_channels:manage", "chat:write", "channels:read", "groups:read"],
        bot_id: "B_AGENT_2",
        bot_user_id: "U_BOT_2",
        bot_name: "agent-two",
        features: {
          code_channels: {
            enabled: true,
          },
        },
      },
    ],
    tokens: [
      {
        token: botToken,
        type: "bot",
        user_id: "U_BOT_1",
        bot_id: "B_AGENT_1",
        bot_user_id: "U_BOT_1",
        app_id: "A_AGENT_1",
        client_id: "client-agent-1",
        scopes: options?.botScopes ?? [
          "code_channels:manage",
          "chat:write",
          "channels:read",
          "channels:history",
          "groups:read",
          "groups:history",
          "files:read",
          "files:write",
        ],
      },
      {
        token: secondBotToken,
        type: "bot",
        user_id: "U_BOT_2",
        bot_id: "B_AGENT_2",
        bot_user_id: "U_BOT_2",
        app_id: "A_AGENT_2",
        client_id: "client-agent-2",
        scopes: ["code_channels:manage", "chat:write", "channels:read", "groups:read"],
      },
      {
        token: userToken,
        type: "user",
        user: "alice",
        scopes: ["chat:write", "channels:read", "channels:join", "groups:read", "groups:write", "channels:manage"],
      },
    ],
    code_channels: options?.codeChannelsConfig,
    canvases: options?.canvases,
    lists: options?.lists,
  });

  const ss = getSlackStore(ctx.store);
  const eng = ss.channels.findOneBy("name", "eng")!;
  const secretEng = ss.channels.findOneBy("name", "secret-eng")!;
  // Add bot 1 to both eng and secret-eng
  ss.channels.update(eng.id, { members: [...eng.members, "U_BOT_1"], num_members: eng.members.length + 1 });
  ss.channels.update(secretEng.id, {
    members: [...secretEng.members, "U_BOT_1"],
    num_members: secretEng.members.length + 1,
  });

  const alice = ss.users.findOneBy("name", "alice")!;
  return { ...ctx, ss, botToken, secondBotToken, userToken, eng, secretEng, alice };
}

describe("Slack code channels (agents.conversations.*)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe("agents.conversations.create", () => {
    it("creates a code channel from an origin message, sets properties, invites author, and allows origin members to join", async () => {
      const { app, botToken, userToken, eng, secretEng, alice, ss } = setupCodeChannelWorkspace({
        extraUsers: [{ name: "bob" }],
      });
      const bob = ss.users.findOneBy("name", "bob")!;
      const bobToken = "xoxp-bob";
      ss.tokens.insert({
        token: bobToken,
        token_type: "user",
        team_id: "T000000001",
        user_id: bob.user_id,
        scopes: ["groups:write", "channels:join", "groups:read"],
      });

      // Post origin message in private channel as alice
      const originRes = await app.request("/_slack/simulate/message", {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({
          channel: secretEng.channel_id,
          user: alice.user_id,
          text: "<@U_BOT_1> please fix the flaky billing test",
        }),
      });
      const origin = (await originRes.json()) as { ok: boolean; ts: string };
      expect(origin.ok).toBe(true);

      // Create code channel omitting name and is_private (inherits privacy and derives name)
      const createRes = await app.request("/api/agents.conversations.create", {
        method: "POST",
        headers: botHeaders(botToken),
        body: JSON.stringify({
          session_id: "ses_123",
          origin_channel_id: secretEng.channel_id,
          origin_message_ts: origin.ts,
        }),
      });
      const created = (await createRes.json()) as { ok: boolean; channel_id: string };
      expect(created.ok).toBe(true);
      expect(created.channel_id).toMatch(/^C/);

      // Check conversations.info
      const infoRes = await app.request("/api/conversations.info", {
        method: "POST",
        headers: botHeaders(botToken),
        body: JSON.stringify({ channel: created.channel_id }),
      });
      const info = (await infoRes.json()) as {
        ok: boolean;
        channel: {
          id: string;
          is_private: boolean;
          properties: {
            record_channel: { record_id: string; record_type: string };
            agent_session: {
              status: string;
              encoded_agent_bot_user_ids: string[];
              title: string;
              origin_link: { channel_id: string; ts: string };
            };
            code_channel: Record<string, unknown>;
          };
        };
      };
      expect(info.ok).toBe(true);
      expect(info.channel.is_private).toBe(true);
      expect(info.channel.properties.record_channel.record_type).toBe("agent_channel");
      expect(info.channel.properties.agent_session.status).toBe("active");
      expect(info.channel.properties.agent_session.encoded_agent_bot_user_ids).toEqual(["U_BOT_1"]);
      expect(info.channel.properties.agent_session.origin_link).toEqual({
        channel_id: secretEng.channel_id,
        ts: origin.ts,
      });
      expect(info.channel.properties.code_channel).toEqual({});

      // Bot and author are members
      const codeCh = ss.channels.findOneBy("channel_id", created.channel_id)!;
      expect(codeCh.members).toContain("U_BOT_1");
      expect(codeCh.members).toContain(alice.user_id);

      // Origin message has a code_channel_card attachment unfurled
      const originMsg = ss.messages.findBy("channel_id", secretEng.channel_id).find((m) => m.ts === origin.ts)!;
      expect(originMsg.attachments).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: "code_channel_card", channel_id: created.channel_id }),
        ]),
      );

      // Origin channel member (bob) can join the private code channel
      const joinRes = await app.request("/api/conversations.join", {
        method: "POST",
        headers: botHeaders(bobToken),
        body: JSON.stringify({ channel: created.channel_id }),
      });
      expect(((await joinRes.json()) as { ok: boolean }).ok).toBe(true);

      // Idempotent session_id returns the exact same channel
      const retryRes = await app.request("/api/agents.conversations.create", {
        method: "POST",
        headers: botHeaders(botToken),
        body: JSON.stringify({
          session_id: "ses_123",
          origin_channel_id: secretEng.channel_id,
          origin_message_ts: origin.ts,
        }),
      });
      expect(await retryRes.json()).toEqual({ ok: true, channel_id: created.channel_id });

      // Explicit is_private: false overrides private origin
      const overrideRes = await app.request("/api/agents.conversations.create", {
        method: "POST",
        headers: botHeaders(botToken),
        body: JSON.stringify({
          name: "Public override",
          origin_channel_id: secretEng.channel_id,
          origin_message_ts: origin.ts,
          is_private: false,
        }),
      });
      const override = (await overrideRes.json()) as { ok: boolean; channel_id: string };
      expect(override.ok).toBe(true);
      expect(ss.channels.findOneBy("channel_id", override.channel_id)!.is_private).toBe(false);

      // User tokens are rejected
      const userRes = await app.request("/api/agents.conversations.create", {
        method: "POST",
        headers: botHeaders(userToken),
        body: JSON.stringify({ name: "Not allowed" }),
      });
      expect(await userRes.json()).toEqual({ ok: false, error: "not_allowed_token_type" });

      // Public channel without origin requires name
      const noNameRes = await app.request("/api/agents.conversations.create", {
        method: "POST",
        headers: botHeaders(botToken),
        body: JSON.stringify({}),
      });
      expect(await noNameRes.json()).toEqual({ ok: false, error: "name_or_origin_required" });

      // Partial origin returns invalid_origin_link
      const partialRes = await app.request("/api/agents.conversations.create", {
        method: "POST",
        headers: botHeaders(botToken),
        body: JSON.stringify({ name: "Partial", origin_channel_id: eng.channel_id }),
      });
      expect(await partialRes.json()).toEqual({ ok: false, error: "invalid_origin_link" });
    });

    it("enforces scopes under strict_scopes and accepts channels:manage as equivalent to code_channels:manage", async () => {
      const noScope = setupCodeChannelWorkspace({ strictScopes: true, botScopes: ["chat:write"] });
      const denied = await noScope.app.request("/api/agents.conversations.create", {
        method: "POST",
        headers: botHeaders(noScope.botToken),
        body: JSON.stringify({ name: "Need scope" }),
      });
      expect(await denied.json()).toMatchObject({
        ok: false,
        error: "missing_scope",
        needed: "code_channels:manage|channels:manage",
      });

      const implied = setupCodeChannelWorkspace({ strictScopes: true, botScopes: ["channels:manage"] });
      const allowed = await implied.app.request("/api/agents.conversations.create", {
        method: "POST",
        headers: botHeaders(implied.botToken),
        body: JSON.stringify({ name: "Implied scope" }),
      });
      expect(((await allowed.json()) as { ok: boolean }).ok).toBe(true);
    });

    it("enforces feature_disabled, user_not_enabled, externally shared, file channel, and team errors", async () => {
      // feature_disabled
      const disabledApp = setupCodeChannelWorkspace({ codeChannelsEnabled: false });
      const disabledRes = await disabledApp.app.request("/api/agents.conversations.create", {
        method: "POST",
        headers: botHeaders(disabledApp.botToken),
        body: JSON.stringify({ name: "Blocked" }),
      });
      expect(await disabledRes.json()).toEqual({ ok: false, error: "feature_disabled" });

      // user_not_enabled, externally shared, file channel, team_not_found, app_not_installed_on_team
      const gated = setupCodeChannelWorkspace({
        codeChannelsConfig: { disabled_users: ["alice"] },
        extraChannels: [
          { name: "partner-shared", is_ext_shared: true },
          { name: "canvas-comments", is_file_channel: true },
        ],
      });
      const sharedCh = gated.ss.channels.findOneBy("name", "partner-shared")!;
      const fileCh = gated.ss.channels.findOneBy("name", "canvas-comments")!;
      gated.ss.channels.update(sharedCh.id, { members: [...sharedCh.members, "U_BOT_1"] });
      gated.ss.channels.update(fileCh.id, { members: [...fileCh.members, "U_BOT_1"] });

      // user_not_enabled
      const aliceMsg = (await (
        await gated.app.request("/_slack/simulate/message", {
          method: "POST",
          headers: authHeaders(),
          body: JSON.stringify({ channel: gated.eng.channel_id, user: "alice", text: "hi" }),
        })
      ).json()) as { ts: string };
      const userBlocked = await gated.app.request("/api/agents.conversations.create", {
        method: "POST",
        headers: botHeaders(gated.botToken),
        body: JSON.stringify({ origin_channel_id: gated.eng.channel_id, origin_message_ts: aliceMsg.ts }),
      });
      expect(await userBlocked.json()).toEqual({ ok: false, error: "user_not_enabled" });

      // origin_channel_externally_shared
      const extMsg = (await (
        await gated.app.request("/_slack/simulate/message", {
          method: "POST",
          headers: authHeaders(),
          body: JSON.stringify({ channel: sharedCh.channel_id, user: "U000000001", text: "hi" }),
        })
      ).json()) as { ts: string };
      const extBlocked = await gated.app.request("/api/agents.conversations.create", {
        method: "POST",
        headers: botHeaders(gated.botToken),
        body: JSON.stringify({ origin_channel_id: sharedCh.channel_id, origin_message_ts: extMsg.ts }),
      });
      expect(await extBlocked.json()).toEqual({ ok: false, error: "origin_channel_externally_shared" });

      // origin_channel_is_file_channel
      const fileMsg = (await (
        await gated.app.request("/_slack/simulate/message", {
          method: "POST",
          headers: authHeaders(),
          body: JSON.stringify({ channel: fileCh.channel_id, user: "U000000001", text: "comment" }),
        })
      ).json()) as { ts: string };
      const fileBlocked = await gated.app.request("/api/agents.conversations.create", {
        method: "POST",
        headers: botHeaders(gated.botToken),
        body: JSON.stringify({ origin_channel_id: fileCh.channel_id, origin_message_ts: fileMsg.ts }),
      });
      expect(await fileBlocked.json()).toEqual({ ok: false, error: "origin_channel_is_file_channel" });

      // team_not_found
      const badTeam = await gated.app.request("/api/agents.conversations.create", {
        method: "POST",
        headers: botHeaders(gated.botToken),
        body: JSON.stringify({ name: "Wrong team", team_id: "T_MISSING" }),
      });
      expect(await badTeam.json()).toEqual({ ok: false, error: "team_not_found" });

      // app_not_installed_on_team
      gated.ss.teams.insert({ team_id: "T_OTHER", name: "Other", domain: "other" });
      const orgToken = "xoxb-org-agent";
      gated.ss.tokens.insert({
        token: orgToken,
        token_type: "bot",
        team_id: "",
        user_id: "U_BOT_1",
        bot_id: "B_AGENT_1",
        bot_user_id: "U_BOT_1",
        app_id: "A_AGENT_1",
        scopes: ["code_channels:manage"],
      });
      const notInstalled = await gated.app.request("/api/agents.conversations.create", {
        method: "POST",
        headers: botHeaders(orgToken),
        body: JSON.stringify({ name: "Uninstalled team", team_id: "T_OTHER" }),
      });
      expect(await notInstalled.json()).toEqual({ ok: false, error: "app_not_installed_on_team" });
    });
  });

  describe("agents.conversations.setProperties", () => {
    it("sets context_bar_items, pr_status, summary_message, and validates limits and warnings", async () => {
      const { app, botToken, secondBotToken, eng } = setupCodeChannelWorkspace();
      const created = (await (
        await app.request("/api/agents.conversations.create", {
          method: "POST",
          headers: botHeaders(botToken),
          body: JSON.stringify({ name: "Props test" }),
        })
      ).json()) as { channel_id: string };

      // Empty properties -> no_properties_provided
      const emptyRes = await app.request("/api/agents.conversations.setProperties", {
        method: "POST",
        headers: botHeaders(botToken),
        body: JSON.stringify({ channel_id: created.channel_id }),
      });
      expect(await emptyRes.json()).toEqual({ ok: false, error: "no_properties_provided" });

      // Non-agent channel -> not_agent_channel
      const nonAgent = await app.request("/api/agents.conversations.setProperties", {
        method: "POST",
        headers: botHeaders(botToken),
        body: JSON.stringify({ channel_id: eng.channel_id, code_channel: { pr_status: "open" } }),
      });
      expect(await nonAgent.json()).toEqual({ ok: false, error: "not_agent_channel" });

      // Wrong bot -> not_authorized
      const wrongBot = await app.request("/api/agents.conversations.setProperties", {
        method: "POST",
        headers: botHeaders(secondBotToken),
        body: JSON.stringify({ channel_id: created.channel_id, code_channel: { pr_status: "open" } }),
      });
      expect(await wrongBot.json()).toEqual({ ok: false, error: "not_authorized" });

      // Invalid pr_status saves nothing
      const badPr = await app.request("/api/agents.conversations.setProperties", {
        method: "POST",
        headers: botHeaders(botToken),
        body: JSON.stringify({
          channel_id: created.channel_id,
          code_channel: {
            pr_status: "Open",
            context_bar_items: [{ key: "repo", label: "org/repo" }],
          },
        }),
      });
      expect(await badPr.json()).toEqual({ ok: false, error: "invalid_pr_status" });

      // Forbidden legacy fields -> invalid_arguments
      const legacy = await app.request("/api/agents.conversations.setProperties", {
        method: "POST",
        headers: botHeaders(botToken),
        body: JSON.stringify({
          channel_id: created.channel_id,
          code_channel: { pr_url: "https://github.com/org/repo/pull/1" },
        }),
      });
      expect(await legacy.json()).toEqual({ ok: false, error: "invalid_arguments" });

      // 6 items + action with url -> keeps first 5 and emits both warnings
      const items = [
        { key: "k1", label: "Repo", icon: "folder", url: "https://github.com/org/repo", item_type: "action" },
        { key: "k2", label: "Branch", icon: "branch" },
        { key: "k3", label: "Three" },
        { key: "k4", label: "Four" },
        { key: "k5", label: "Five" },
        { key: "k6", label: "Six" },
      ];
      const setRes = await app.request("/api/agents.conversations.setProperties", {
        method: "POST",
        headers: botHeaders(botToken),
        body: JSON.stringify({
          channel_id: created.channel_id,
          code_channel: {
            pr_status: "draft",
            context_bar_items: items,
          },
        }),
      });
      const setJson = (await setRes.json()) as {
        ok: boolean;
        channel_id: string;
        warning?: string;
        response_metadata?: { warnings: string[] };
      };
      expect(setJson.ok).toBe(true);
      expect(setJson.response_metadata?.warnings).toEqual(
        expect.arrayContaining(["too_many_context_bar_items", "action_with_url_overridden_to_info"]),
      );

      // Verify stored properties via conversations.info
      const info = (await (
        await app.request("/api/conversations.info", {
          method: "POST",
          headers: botHeaders(botToken),
          body: JSON.stringify({ channel: created.channel_id }),
        })
      ).json()) as {
        channel: {
          properties: {
            code_channel: {
              pr_status?: string;
              context_bar_items: Array<{ key: string; item_type?: string; bot_user_id: string }>;
            };
          };
        };
      };
      expect(info.channel.properties.code_channel.pr_status).toBe("draft");
      expect(info.channel.properties.code_channel.context_bar_items).toHaveLength(5);
      expect(info.channel.properties.code_channel.context_bar_items[0]).toMatchObject({
        key: "k1",
        item_type: "info",
        bot_user_id: "U_BOT_1",
      });

      // Empty string clears pr_status
      const clearRes = await app.request("/api/agents.conversations.setProperties", {
        method: "POST",
        headers: botHeaders(botToken),
        body: JSON.stringify({
          channel_id: created.channel_id,
          code_channel: { pr_status: "" },
        }),
      });
      expect(((await clearRes.json()) as { ok: boolean }).ok).toBe(true);
      const infoAfter = (await (
        await app.request("/api/conversations.info", {
          method: "POST",
          headers: botHeaders(botToken),
          body: JSON.stringify({ channel: created.channel_id }),
        })
      ).json()) as { channel: { properties: { code_channel: { pr_status?: string } } } };
      expect(infoAfter.channel.properties.code_channel.pr_status).toBeUndefined();
    });
  });

  describe("agents.conversations.setView, listViews, and removeView", () => {
    it("supports diff (Code tab and keyed), html (content and file_id), block_kit, canvas, list, and pull_request views", async () => {
      const { app, botToken, secondBotToken, ss } = setupCodeChannelWorkspace({
        codeChannelsConfig: { github_connected: false },
        canvases: [{ canvas_id: "F_CANVAS_1", title: "Migration Plan", content: "# Plan" }],
        lists: [{ list_id: "F_LIST_1", title: "Tasks", creator: "U_BOT_1" }],
      });

      const created = (await (
        await app.request("/api/agents.conversations.create", {
          method: "POST",
          headers: botHeaders(botToken),
          body: JSON.stringify({ name: "Views test" }),
        })
      ).json()) as { channel_id: string };
      const ch = ss.channels.findOneBy("channel_id", created.channel_id)!;
      // Add second bot as a channel member to test view ownership
      ss.channels.update(ch.id, { members: [...ch.members, "U_BOT_2"], num_members: ch.members.length + 1 });

      // 1. Code tab diff (no view_key -> view_id "code", increments content_version)
      const diff1 = (await (
        await app.request("/api/agents.conversations.setView", {
          method: "POST",
          headers: botHeaders(botToken),
          body: JSON.stringify({
            channel_id: created.channel_id,
            type: "diff",
            content: "diff --git a/a.ts b/a.ts\n+console.log(1)\n",
            base_branch: "main",
            head_branch: "feat/x",
          }),
        })
      ).json()) as { ok: boolean; view_id: string; content_version: number; file_id: string };
      expect(diff1.ok).toBe(true);
      expect(diff1.view_id).toBe("code");
      expect(diff1.content_version).toBe(1);

      // Second bot CAN update the Code tab diff (no owner)
      const diff2 = (await (
        await app.request("/api/agents.conversations.setView", {
          method: "POST",
          headers: botHeaders(secondBotToken),
          body: JSON.stringify({
            channel_id: created.channel_id,
            type: "diff",
            content: "diff --git a/a.ts b/a.ts\n+console.log(2)\n",
          }),
        })
      ).json()) as { ok: boolean; view_id: string; content_version: number };
      expect(diff2.ok).toBe(true);
      expect(diff2.view_id).toBe("code");
      expect(diff2.content_version).toBe(2);

      // 2. HTML view with content + CSP
      const html1 = (await (
        await app.request("/api/agents.conversations.setView", {
          method: "POST",
          headers: botHeaders(botToken),
          body: JSON.stringify({
            channel_id: created.channel_id,
            view_key: "reports/coverage.html",
            content: "<!doctype html><html><body>OK</body></html>",
            csp: { resource_domains: ["https://cdn.jsdelivr.net"] },
          }),
        })
      ).json()) as { ok: boolean; view_id: string; content_version: number; type: string };
      expect(html1.ok).toBe(true);
      expect(html1.type).toBe("html");
      expect(html1.content_version).toBe(1);

      // Second bot gets not_view_owner on HTML view
      const notOwner = await app.request("/api/agents.conversations.setView", {
        method: "POST",
        headers: botHeaders(secondBotToken),
        body: JSON.stringify({
          channel_id: created.channel_id,
          view_key: "reports/coverage.html",
          content: "<html>hijack</html>",
        }),
      });
      expect(await notOwner.json()).toEqual({ ok: false, error: "not_view_owner" });

      // Passing both content and file_id -> content_file_id_conflict
      const conflict = await app.request("/api/agents.conversations.setView", {
        method: "POST",
        headers: botHeaders(botToken),
        body: JSON.stringify({
          channel_id: created.channel_id,
          view_key: "reports/both.html",
          content: "<html></html>",
          file_id: "F123",
        }),
      });
      expect(await conflict.json()).toEqual({ ok: false, error: "content_file_id_conflict" });

      // HTML view from uploaded file_id
      ss.files.insert({
        file_id: "F_HTML_1",
        team_id: "T000000001",
        user: "U_BOT_1",
        name: "preview.html",
        title: "Preview",
        mimetype: "text/html",
        filetype: "html",
        pretty_type: "HTML",
        mode: "hosted",
        size: 20,
        created: 1700000000,
        timestamp: 1700000000,
        url_private: "",
        url_private_download: "",
        permalink: "",
        is_external: false,
        external_type: "",
        is_public: false,
        public_url_shared: false,
        display_as_bot: true,
        editable: false,
        deleted: false,
        channels: [],
        groups: [],
        ims: [],
        shares: {},
        content_base64: Buffer.from("<html>file</html>").toString("base64"),
      });
      const fileView = (await (
        await app.request("/api/agents.conversations.setView", {
          method: "POST",
          headers: botHeaders(botToken),
          body: JSON.stringify({
            channel_id: created.channel_id,
            view_key: "preview",
            file_id: "F_HTML_1",
          }),
        })
      ).json()) as { ok: boolean; file_id: string };
      expect(fileView.ok).toBe(true);
      expect(fileView.file_id).toBe("F_HTML_1");

      // Switching source kind on existing view -> view_source_conflict
      const sourceConflict = await app.request("/api/agents.conversations.setView", {
        method: "POST",
        headers: botHeaders(botToken),
        body: JSON.stringify({
          channel_id: created.channel_id,
          view_key: "preview",
          content: "<html>inline</html>",
        }),
      });
      expect(await sourceConflict.json()).toEqual({ ok: false, error: "view_source_conflict" });

      // 3. Block Kit, Canvas, List views
      const bkRes = await app.request("/api/agents.conversations.setView", {
        method: "POST",
        headers: botHeaders(botToken),
        body: JSON.stringify({
          channel_id: created.channel_id,
          type: "block_kit",
          view_key: "summary-blocks",
          blocks: [{ type: "section", text: { type: "plain_text", text: "Summary" } }],
        }),
      });
      expect(((await bkRes.json()) as { ok: boolean }).ok).toBe(true);

      const canvasRes = await app.request("/api/agents.conversations.setView", {
        method: "POST",
        headers: botHeaders(botToken),
        body: JSON.stringify({
          channel_id: created.channel_id,
          type: "canvas",
          canvas_id: "F_CANVAS_1",
          access_level: "comment",
        }),
      });
      expect(await canvasRes.json()).toMatchObject({ ok: true, canvas_id: "F_CANVAS_1", type: "canvas" });

      const listRes = await app.request("/api/agents.conversations.setView", {
        method: "POST",
        headers: botHeaders(botToken),
        body: JSON.stringify({
          channel_id: created.channel_id,
          type: "list",
          list_id: "F_LIST_1",
        }),
      });
      expect(await listRes.json()).toMatchObject({ ok: true, list_id: "F_LIST_1", type: "list" });

      // 4. Pull request view: github.com canonicalization + github_not_connected warning + unsupported_pr_host
      const badHost = await app.request("/api/agents.conversations.setView", {
        method: "POST",
        headers: botHeaders(botToken),
        body: JSON.stringify({
          channel_id: created.channel_id,
          type: "pull_request",
          view_key: "gitlab#1",
          pr_url: "https://gitlab.com/org/repo/-/merge_requests/1",
        }),
      });
      expect(await badHost.json()).toEqual({ ok: false, error: "unsupported_pr_host" });

      const pr1 = (await (
        await app.request("/api/agents.conversations.setView", {
          method: "POST",
          headers: botHeaders(botToken),
          body: JSON.stringify({
            channel_id: created.channel_id,
            type: "pull_request",
            view_key: "org/repo#42",
            name: "PR 42",
            pr_url: "https://GITHUB.COM/org/repo/pull/42/files",
          }),
        })
      ).json()) as {
        ok: boolean;
        view_id: string;
        file_id: string;
        pr_url: string;
        content_version: number;
        warning?: string;
      };
      expect(pr1.ok).toBe(true);
      expect(pr1.file_id).toBe("");
      expect(pr1.pr_url).toBe("https://github.com/org/repo/pull/42");
      expect(pr1.content_version).toBe(1);
      expect(pr1.warning).toBe("github_not_connected");

      // Repeating identical PR view does not bump content_version
      const prRepeat = (await (
        await app.request("/api/agents.conversations.setView", {
          method: "POST",
          headers: botHeaders(botToken),
          body: JSON.stringify({
            channel_id: created.channel_id,
            type: "pull_request",
            view_key: "org/repo#42",
            name: "PR 42",
            pr_url: "https://github.com/org/repo/pull/42",
          }),
        })
      ).json()) as { content_version: number };
      expect(prRepeat.content_version).toBe(1);

      // listViews includes all views (including list); conversations.info excludes list from agent_session_views
      const listed = (await (
        await app.request("/api/agents.conversations.listViews", {
          method: "POST",
          headers: botHeaders(botToken),
          body: JSON.stringify({ channel_id: created.channel_id }),
        })
      ).json()) as { ok: boolean; views: unknown[]; session_views: Array<{ type: string; view_id: string }> };
      expect(listed.ok).toBe(true);
      expect(listed.views).toHaveLength(2);
      expect(listed.session_views.map((v) => v.type)).toEqual([
        "diff",
        "html",
        "html",
        "block_kit",
        "canvas",
        "list",
        "pull_request",
      ]);

      const info = (await (
        await app.request("/api/conversations.info", {
          method: "POST",
          headers: botHeaders(botToken),
          body: JSON.stringify({ channel: created.channel_id }),
        })
      ).json()) as { channel: { properties: { code_channel: { agent_session_views: Array<{ type: string }> } } } };
      expect(info.channel.properties.code_channel.agent_session_views.some((v) => v.type === "list")).toBe(false);

      // removeView removes Code tab by view_id "code"
      const rmCode = await app.request("/api/agents.conversations.removeView", {
        method: "POST",
        headers: botHeaders(secondBotToken),
        body: JSON.stringify({ channel_id: created.channel_id, view_id: "code" }),
      });
      expect(await rmCode.json()).toEqual({ ok: true, channel_id: created.channel_id, view_id: "code" });

      // removeView by view_key returns not_view_owner for another bot
      const rmNotOwner = await app.request("/api/agents.conversations.removeView", {
        method: "POST",
        headers: botHeaders(secondBotToken),
        body: JSON.stringify({ channel_id: created.channel_id, view_key: "reports/coverage.html" }),
      });
      expect(await rmNotOwner.json()).toEqual({ ok: false, error: "not_view_owner" });
    });

    it("enforces 1 MB size cap, view count limits, tab limit, invalid_view_type, and file_editing_disabled", async () => {
      const { app, botToken, store } = setupCodeChannelWorkspace();
      const created = (await (
        await app.request("/api/agents.conversations.create", {
          method: "POST",
          headers: botHeaders(botToken),
          body: JSON.stringify({ name: "Limits test" }),
        })
      ).json()) as { channel_id: string };

      // 1,000,000 byte cap
      const tooBig = await app.request("/api/agents.conversations.setView", {
        method: "POST",
        headers: botHeaders(botToken),
        body: JSON.stringify({
          channel_id: created.channel_id,
          type: "diff",
          content: "a".repeat(1_000_001),
        }),
      });
      expect(await tooBig.json()).toEqual({ ok: false, error: "content_too_large" });

      // Invalid view type
      const badType = await app.request("/api/agents.conversations.setView", {
        method: "POST",
        headers: botHeaders(botToken),
        body: JSON.stringify({ channel_id: created.channel_id, type: "unknown", view_key: "x" }),
      });
      expect(await badType.json()).toEqual({ ok: false, error: "invalid_view_type" });

      // 10 pull_request views allowed, 11th returns too_many_pull_request_views
      for (let i = 1; i <= 10; i++) {
        const res = await app.request("/api/agents.conversations.setView", {
          method: "POST",
          headers: botHeaders(botToken),
          body: JSON.stringify({
            channel_id: created.channel_id,
            type: "pull_request",
            view_key: `org/repo#${i}`,
            pr_url: `https://github.com/org/repo/pull/${i}`,
          }),
        });
        expect(((await res.json()) as { ok: boolean }).ok).toBe(true);
      }
      const pr11 = await app.request("/api/agents.conversations.setView", {
        method: "POST",
        headers: botHeaders(botToken),
        body: JSON.stringify({
          channel_id: created.channel_id,
          type: "pull_request",
          view_key: "org/repo#11",
          pr_url: "https://github.com/org/repo/pull/11",
        }),
      });
      expect(await pr11.json()).toEqual({ ok: false, error: "too_many_pull_request_views" });

      // 10 non-PR views allowed, 11th returns too_many_views
      for (let i = 1; i <= 10; i++) {
        const res = await app.request("/api/agents.conversations.setView", {
          method: "POST",
          headers: botHeaders(botToken),
          body: JSON.stringify({
            channel_id: created.channel_id,
            type: "html",
            view_key: `view-${i}.html`,
            content: `<html>${i}</html>`,
          }),
        });
        expect(((await res.json()) as { ok: boolean }).ok).toBe(true);
      }
      const other11 = await app.request("/api/agents.conversations.setView", {
        method: "POST",
        headers: botHeaders(botToken),
        body: JSON.stringify({
          channel_id: created.channel_id,
          type: "html",
          view_key: "view-11.html",
          content: "<html>11</html>",
        }),
      });
      expect(await other11.json()).toEqual({ ok: false, error: "too_many_views" });

      // 15-tab limit check on a fresh channel with pre-existing manual tabs
      const tabCh = (await (
        await app.request("/api/agents.conversations.create", {
          method: "POST",
          headers: botHeaders(botToken),
          body: JSON.stringify({ name: "Tab limit" }),
        })
      ).json()) as { channel_id: string };
      store.setData("slack.channel_extra_tabs", { [tabCh.channel_id]: 15 });
      const tabFull = await app.request("/api/agents.conversations.setView", {
        method: "POST",
        headers: botHeaders(botToken),
        body: JSON.stringify({
          channel_id: tabCh.channel_id,
          type: "html",
          view_key: "full.html",
          content: "<html>full</html>",
        }),
      });
      expect(await tabFull.json()).toEqual({ ok: false, error: "view_creation_failed" });

      // file_editing_disabled blocks html/diff/block_kit but allows canvas
      const disabledEdit = setupCodeChannelWorkspace({
        codeChannelsConfig: { file_editing_disabled: true },
        canvases: [{ canvas_id: "F_C1", title: "Plan", content: "# Plan" }],
      });
      const editCh = (await (
        await disabledEdit.app.request("/api/agents.conversations.create", {
          method: "POST",
          headers: botHeaders(disabledEdit.botToken),
          body: JSON.stringify({ name: "No file edits" }),
        })
      ).json()) as { channel_id: string };
      const blockedDiff = await disabledEdit.app.request("/api/agents.conversations.setView", {
        method: "POST",
        headers: botHeaders(disabledEdit.botToken),
        body: JSON.stringify({ channel_id: editCh.channel_id, type: "diff", content: "+a" }),
      });
      expect(await blockedDiff.json()).toEqual({ ok: false, error: "file_editing_disabled" });
      const allowedCanvas = await disabledEdit.app.request("/api/agents.conversations.setView", {
        method: "POST",
        headers: botHeaders(disabledEdit.botToken),
        body: JSON.stringify({ channel_id: editCh.channel_id, type: "canvas", canvas_id: "F_C1" }),
      });
      expect(((await allowedCanvas.json()) as { ok: boolean }).ok).toBe(true);
    });
  });

  describe("agents.conversations.archive", () => {
    it("archives a code channel, shares summary as thread reply on origin message, and enforces error codes", async () => {
      const { app, botToken, secondBotToken, eng, alice } = setupCodeChannelWorkspace();

      const origin = (await (
        await app.request("/_slack/simulate/message", {
          method: "POST",
          headers: authHeaders(),
          body: JSON.stringify({ channel: eng.channel_id, user: alice.user_id, text: "<@U_BOT_1> fix bug" }),
        })
      ).json()) as { ts: string };

      const created = (await (
        await app.request("/api/agents.conversations.create", {
          method: "POST",
          headers: botHeaders(botToken),
          body: JSON.stringify({
            name: "Fix bug",
            origin_channel_id: eng.channel_id,
            origin_message_ts: origin.ts,
          }),
        })
      ).json()) as { channel_id: string };

      // Post summary message inside code channel
      const summary = (await (
        await app.request("/api/chat.postMessage", {
          method: "POST",
          headers: botHeaders(botToken),
          body: JSON.stringify({ channel: created.channel_id, text: "Fixed the bug in PR #42." }),
        })
      ).json()) as { ts: string };

      // Unauthorized bot -> not_authorized
      const wrongBot = await app.request("/api/agents.conversations.archive", {
        method: "POST",
        headers: botHeaders(secondBotToken),
        body: JSON.stringify({ channel_id: created.channel_id }),
      });
      expect(await wrongBot.json()).toEqual({ ok: false, error: "not_authorized" });

      // Unknown summary_message_ts -> summary_message_not_found
      const badSummary = await app.request("/api/agents.conversations.archive", {
        method: "POST",
        headers: botHeaders(botToken),
        body: JSON.stringify({ channel_id: created.channel_id, summary_message_ts: "9999999999.000001" }),
      });
      expect(await badSummary.json()).toEqual({ ok: false, error: "summary_message_not_found" });

      // Archive with valid summary
      const archived = await app.request("/api/agents.conversations.archive", {
        method: "POST",
        headers: botHeaders(botToken),
        body: JSON.stringify({ channel_id: created.channel_id, summary_message_ts: summary.ts }),
      });
      expect(await archived.json()).toEqual({ ok: true });

      // Repeating archive returns already_archived
      const again = await app.request("/api/agents.conversations.archive", {
        method: "POST",
        headers: botHeaders(botToken),
        body: JSON.stringify({ channel_id: created.channel_id }),
      });
      expect(await again.json()).toEqual({ ok: false, error: "already_archived" });

      // Summary appears as a thread reply on the origin message
      const replies = (await (
        await app.request("/api/conversations.replies", {
          method: "POST",
          headers: botHeaders(botToken),
          body: JSON.stringify({ channel: eng.channel_id, ts: origin.ts }),
        })
      ).json()) as { ok: boolean; messages: Array<{ text: string; thread_ts?: string }> };
      expect(replies.ok).toBe(true);
      expect(replies.messages).toHaveLength(2);
      expect(replies.messages[1]!.text).toBe("Fixed the bug in PR #42.");
      expect(replies.messages[1]!.thread_ts).toBe(origin.ts);

      // Summary recorded on code_channel.summary_message
      const info = (await (
        await app.request("/api/conversations.info", {
          method: "POST",
          headers: botHeaders(botToken),
          body: JSON.stringify({ channel: created.channel_id }),
        })
      ).json()) as {
        channel: { is_archived: boolean; properties: { code_channel: { summary_message: { message_ts: string } } } };
      };
      expect(info.channel.is_archived).toBe(true);
      expect(info.channel.properties.code_channel.summary_message).toEqual({ message_ts: summary.ts });

      // Code channel without origin_link + summary_message_ts -> no_origin_link
      const noOriginCh = (await (
        await app.request("/api/agents.conversations.create", {
          method: "POST",
          headers: botHeaders(botToken),
          body: JSON.stringify({ name: "Standalone" }),
        })
      ).json()) as { channel_id: string };
      const standaloneMsg = (await (
        await app.request("/api/chat.postMessage", {
          method: "POST",
          headers: botHeaders(botToken),
          body: JSON.stringify({ channel: noOriginCh.channel_id, text: "Done" }),
        })
      ).json()) as { ts: string };
      const noOriginArchive = await app.request("/api/agents.conversations.archive", {
        method: "POST",
        headers: botHeaders(botToken),
        body: JSON.stringify({ channel_id: noOriginCh.channel_id, summary_message_ts: standaloneMsg.ts }),
      });
      expect(await noOriginArchive.json()).toEqual({ ok: false, error: "no_origin_link" });

      // archive_restricted -> restricted_action
      const restricted = setupCodeChannelWorkspace({ codeChannelsConfig: { archive_restricted: true } });
      const resCh = (await (
        await restricted.app.request("/api/agents.conversations.create", {
          method: "POST",
          headers: botHeaders(restricted.botToken),
          body: JSON.stringify({ name: "Restricted" }),
        })
      ).json()) as { channel_id: string };
      const blocked = await restricted.app.request("/api/agents.conversations.archive", {
        method: "POST",
        headers: botHeaders(restricted.botToken),
        body: JSON.stringify({ channel_id: resCh.channel_id }),
      });
      expect(await blocked.json()).toEqual({ ok: false, error: "restricted_action" });
    });
  });

  describe("message.session and app_mention events in code channels", () => {
    it("delivers message.session only for code channels and deduplicates when subscribed with message.channels", async () => {
      const captured = captureFetchRequests();
      const { app, botToken, eng, alice } = setupCodeChannelWorkspace({
        botEvents: ["message.session", "app_mention"],
      });

      const origin = (await (
        await app.request("/_slack/simulate/message", {
          method: "POST",
          headers: authHeaders(),
          body: JSON.stringify({ channel: eng.channel_id, user: alice.user_id, text: "hello normal channel" }),
        })
      ).json()) as { ts: string };

      // Regular channel message must NOT be delivered to message.session-only subscriber
      expect(captured.jsonBodies()).toHaveLength(0);

      // Create code channel from origin
      const created = (await (
        await app.request("/api/agents.conversations.create", {
          method: "POST",
          headers: botHeaders(botToken),
          body: JSON.stringify({
            name: "Events test",
            origin_channel_id: eng.channel_id,
            origin_message_ts: origin.ts,
          }),
        })
      ).json()) as { channel_id: string };

      // Post message mentioning the bot inside the code channel
      await app.request("/_slack/simulate/message", {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({
          channel: created.channel_id,
          user: alice.user_id,
          text: "<@U_BOT_1> add tests for retry path",
        }),
      });

      const deliveries = captured.jsonBodies() as Array<{
        event: { type: string; channel: string; channel_type?: string };
      }>;
      expect(deliveries.map((d) => d.event.type)).toEqual(["message", "app_mention"]);
      expect(deliveries[0]!.event.channel).toBe(created.channel_id);
      expect(deliveries[0]!.event.channel_type).toBe("channel");
      expect(deliveries[1]!.event.channel).toBe(created.channel_id);

      // Subscribing to BOTH message.session and message.channels must still deliver each message once
      const dedupCaptured = captureFetchRequests();
      const both = setupCodeChannelWorkspace({
        botEvents: ["message.session", "message.channels"],
      });
      const bothOrigin = (await (
        await both.app.request("/_slack/simulate/message", {
          method: "POST",
          headers: authHeaders(),
          body: JSON.stringify({ channel: both.eng.channel_id, user: both.alice.user_id, text: "start" }),
        })
      ).json()) as { ts: string };
      const bothCh = (await (
        await both.app.request("/api/agents.conversations.create", {
          method: "POST",
          headers: botHeaders(both.botToken),
          body: JSON.stringify({
            name: "Dedup test",
            origin_channel_id: both.eng.channel_id,
            origin_message_ts: bothOrigin.ts,
          }),
        })
      ).json()) as { channel_id: string };
      dedupCaptured.requests.length = 0;

      await both.app.request("/_slack/simulate/message", {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({ channel: bothCh.channel_id, user: both.alice.user_id, text: "single delivery please" }),
      });
      expect(dedupCaptured.jsonBodies()).toHaveLength(1);
    });
  });
});
