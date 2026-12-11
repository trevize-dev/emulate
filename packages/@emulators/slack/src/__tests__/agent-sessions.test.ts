import { afterEach, describe, expect, it, vi } from "vitest";
import { getSlackStore, seedFromConfig } from "../index.js";
import { authHeaders, captureFetchRequests, createSlackTestApp, slackTestBaseUrl } from "./helpers.js";

function botHeaders(token: string) {
  return { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
}

function setupSessionsWorkspace(options?: {
  strictScopes?: boolean;
  botScopes?: string[];
  botEvents?: string[];
  agentTasksDisabled?: boolean;
}) {
  const ctx = createSlackTestApp();
  const botToken = "xoxb-session-bot-1";
  const secondBotToken = "xoxb-session-bot-2";
  const userToken = "xoxp-session-user";

  seedFromConfig(ctx.store, slackTestBaseUrl, {
    strict_scopes: options?.strictScopes ?? false,
    users: [{ name: "alice" }],
    channels: [{ name: "general-work" }],
    oauth_apps: [
      {
        app_id: "A_SESS_1",
        client_id: "client-sess-1",
        client_secret: "secret-sess-1",
        name: "Session Agent 1",
        redirect_uris: ["http://localhost:3000/cb"],
        scopes: options?.botScopes ?? ["chat:write", "chat:write.customize", "code_channels:manage", "channels:read"],
        bot_id: "B_SESS_1",
        bot_user_id: "U_SESS_BOT_1",
        bot_name: "session-agent-1",
        features: { code_channels: { enabled: true } },
        ...(options?.botEvents
          ? {
              event_subscriptions: {
                request_url: "https://session-agent.example/events",
                bot_events: options.botEvents,
                signing_secret: "session-secret",
              },
            }
          : {}),
      },
      {
        app_id: "A_SESS_2",
        client_id: "client-sess-2",
        client_secret: "secret-sess-2",
        name: "Session Agent 2",
        redirect_uris: ["http://localhost:3000/cb"],
        scopes: ["chat:write", "code_channels:manage"],
        bot_id: "B_SESS_2",
        bot_user_id: "U_SESS_BOT_2",
        bot_name: "session-agent-2",
        features: { code_channels: { enabled: true } },
      },
    ],
    tokens: [
      {
        token: botToken,
        type: "bot",
        user_id: "U_SESS_BOT_1",
        bot_id: "B_SESS_1",
        bot_user_id: "U_SESS_BOT_1",
        app_id: "A_SESS_1",
        scopes: options?.botScopes ?? ["chat:write", "chat:write.customize", "code_channels:manage", "channels:read"],
      },
      {
        token: secondBotToken,
        type: "bot",
        user_id: "U_SESS_BOT_2",
        bot_id: "B_SESS_2",
        bot_user_id: "U_SESS_BOT_2",
        app_id: "A_SESS_2",
        scopes: ["chat:write", "code_channels:manage"],
      },
      {
        token: userToken,
        type: "user",
        user: "alice",
        scopes: ["chat:write"],
      },
    ],
    code_channels: {
      agent_tasks_disabled: options?.agentTasksDisabled,
    },
  });

  const ss = getSlackStore(ctx.store);
  const work = ss.channels.findOneBy("name", "general-work")!;
  ss.channels.update(work.id, {
    members: [...work.members, "U_SESS_BOT_1", "U_SESS_BOT_2"],
    num_members: work.members.length + 2,
  });
  const alice = ss.users.findOneBy("name", "alice")!;

  return { ...ctx, ss, botToken, secondBotToken, userToken, work, alice };
}

describe("Slack agent sessions (agents.sessions.* and agent_session_stopped)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("manages thread sessions, status precedence, identity overrides, and missing stop subscription warning", async () => {
    const { app, botToken, secondBotToken, userToken, work, alice, ss } = setupSessionsWorkspace({
      strictScopes: true,
      botScopes: ["chat:write", "code_channels:manage", "channels:read"],
    });

    // Missing thread_ts on regular channel -> thread_ts_required
    const noThread = await app.request("/api/agents.sessions.setStatus", {
      method: "POST",
      headers: botHeaders(botToken),
      body: JSON.stringify({ channel_id: work.channel_id, status: "processing" }),
    });
    expect(await noThread.json()).toEqual({ ok: false, error: "thread_ts_required" });

    // User token -> not_allowed_token_type
    const asUser = await app.request("/api/agents.sessions.setStatus", {
      method: "POST",
      headers: botHeaders(userToken),
      body: JSON.stringify({ channel_id: work.channel_id, thread_ts: "1700000000.000100", status: "processing" }),
    });
    expect(await asUser.json()).toEqual({ ok: false, error: "not_allowed_token_type" });

    // Invalid status -> invalid_status
    const badStatus = await app.request("/api/agents.sessions.setStatus", {
      method: "POST",
      headers: botHeaders(botToken),
      body: JSON.stringify({ channel_id: work.channel_id, thread_ts: "1700000000.000100", status: "running" }),
    });
    expect(await badStatus.json()).toEqual({ ok: false, error: "invalid_status" });

    // Create thread session: warns when agent_session_stopped is not subscribed
    const created = (await (
      await app.request("/api/agents.sessions.setStatus", {
        method: "POST",
        headers: botHeaders(botToken),
        body: JSON.stringify({
          channel_id: work.channel_id,
          thread_ts: "1700000000.000100",
          status: "processing",
          title: "Research billing",
          initiator_user_id: alice.user_id,
        }),
      })
    ).json()) as { ok: boolean; status: string; agent_status: string; title: string; warning?: string };
    expect(created).toMatchObject({
      ok: true,
      status: "processing",
      agent_status: "processing",
      title: "Research billing",
      warning: "missing_agent_session_stopped_event_subscription",
    });

    // Multi-agent precedence: suspended > processing > active > closed
    const bot2Suspended = (await (
      await app.request("/api/agents.sessions.setStatus", {
        method: "POST",
        headers: botHeaders(secondBotToken),
        body: JSON.stringify({
          channel_id: work.channel_id,
          thread_ts: "1700000000.000100",
          status: "suspended",
          title: "Ignored on existing session",
        }),
      })
    ).json()) as { ok: boolean; status: string; agent_status: string; title: string };
    expect(bot2Suspended.status).toBe("suspended");
    expect(bot2Suspended.agent_status).toBe("suspended");
    expect(bot2Suspended.title).toBe("Research billing");

    // Customization requires chat:write.customize under strict_scopes
    const noCustomize = await app.request("/api/agents.sessions.setStatus", {
      method: "POST",
      headers: botHeaders(botToken),
      body: JSON.stringify({
        channel_id: work.channel_id,
        thread_ts: "1700000000.000100",
        status: "active",
        username: "Custom Bot",
      }),
    });
    expect(await noCustomize.json()).toMatchObject({
      ok: false,
      error: "missing_scope",
      needed: "chat:write.customize",
    });

    // Rename thread session
    const renamed = await app.request("/api/agents.sessions.rename", {
      method: "POST",
      headers: botHeaders(botToken),
      body: JSON.stringify({
        channel_id: work.channel_id,
        thread_ts: "1700000000.000100",
        title: "Updated billing research",
      }),
    });
    expect(await renamed.json()).toEqual({ ok: true, title: "Updated billing research" });
    expect(ss.agentSessions.findOneBy("session_key", `${work.channel_id}:1700000000.000100`)?.title).toBe(
      "Updated billing research",
    );
  });

  it("handles code channel sessions, rejects thread_ts, renames channel, and falls back from processing after 1 hour", async () => {
    const { app, botToken, ss } = setupSessionsWorkspace({
      botEvents: ["agent_session_stopped"],
    });

    const created = (await (
      await app.request("/api/agents.conversations.create", {
        method: "POST",
        headers: botHeaders(botToken),
        body: JSON.stringify({ name: "Fix checkout" }),
      })
    ).json()) as { channel_id: string };

    // Passing thread_ts on a code channel -> thread_ts_not_allowed
    const badThread = await app.request("/api/agents.sessions.setStatus", {
      method: "POST",
      headers: botHeaders(botToken),
      body: JSON.stringify({
        channel_id: created.channel_id,
        thread_ts: "1700000000.000100",
        status: "processing",
      }),
    });
    expect(await badThread.json()).toEqual({ ok: false, error: "thread_ts_not_allowed" });

    // Set processing without thread_ts: no missing subscription warning because subscribed
    const processing = (await (
      await app.request("/api/agents.sessions.setStatus", {
        method: "POST",
        headers: botHeaders(botToken),
        body: JSON.stringify({
          channel_id: created.channel_id,
          status: "processing",
          icon_emoji: ":robot_face:",
          username: "Coder",
        }),
      })
    ).json()) as { ok: boolean; status: string; warning?: string };
    expect(processing.ok).toBe(true);
    expect(processing.status).toBe("processing");
    expect(processing.warning).toBeUndefined();

    // Advance 30 minutes: still processing
    await app.request("/_slack/simulate/advance-time", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ seconds: 30 * 60 }),
    });
    const midInfo = (await (
      await app.request("/api/conversations.info", {
        method: "POST",
        headers: botHeaders(botToken),
        body: JSON.stringify({ channel: created.channel_id }),
      })
    ).json()) as { channel: { properties: { agent_session: { status: string } } } };
    expect(midInfo.channel.properties.agent_session.status).toBe("processing");

    // Advance another 31 minutes (total 61 minutes): falls back to active
    await app.request("/_slack/simulate/advance-time", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ seconds: 31 * 60 }),
    });
    const afterInfo = (await (
      await app.request("/api/conversations.info", {
        method: "POST",
        headers: botHeaders(botToken),
        body: JSON.stringify({ channel: created.channel_id }),
      })
    ).json()) as { channel: { properties: { agent_session: { status: string } } } };
    expect(afterInfo.channel.properties.agent_session.status).toBe("active");

    // Rename code channel updates both session title and channel name
    const renamed = await app.request("/api/agents.sessions.rename", {
      method: "POST",
      headers: botHeaders(botToken),
      body: JSON.stringify({ channel_id: created.channel_id, title: "Fix checkout race condition" }),
    });
    expect(await renamed.json()).toEqual({ ok: true, title: "Fix checkout race condition" });
    expect(ss.channels.findOneBy("channel_id", created.channel_id)?.name).toBe("fix-checkout-race-condition");
  });

  it("emits agent_session_stopped for code channels (without thread_ts) and thread sessions (with thread_ts)", async () => {
    const captured = captureFetchRequests();
    const { app, botToken, work, alice } = setupSessionsWorkspace({
      botEvents: ["agent_session_stopped"],
    });

    // Thread session stop
    const threadTs = "1700000100.000001";
    await app.request("/api/agents.sessions.setStatus", {
      method: "POST",
      headers: botHeaders(botToken),
      body: JSON.stringify({ channel_id: work.channel_id, thread_ts: threadTs, status: "processing" }),
    });
    const stopThreadRes = await app.request("/_slack/simulate/session-stop", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ channel: work.channel_id, thread_ts: threadTs, user: alice.user_id }),
    });
    expect(((await stopThreadRes.json()) as { ok: boolean }).ok).toBe(true);

    // Code channel stop
    const origin = (await (
      await app.request("/_slack/simulate/message", {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({ channel: work.channel_id, user: alice.user_id, text: "start" }),
      })
    ).json()) as { ts: string };
    const codeCh = (await (
      await app.request("/api/agents.conversations.create", {
        method: "POST",
        headers: botHeaders(botToken),
        body: JSON.stringify({ name: "Stop me", origin_channel_id: work.channel_id, origin_message_ts: origin.ts }),
      })
    ).json()) as { channel_id: string };
    await app.request("/api/agents.sessions.setStatus", {
      method: "POST",
      headers: botHeaders(botToken),
      body: JSON.stringify({ channel_id: codeCh.channel_id, status: "processing" }),
    });
    const stopCodeRes = await app.request("/_slack/simulate/session-stop", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ channel: codeCh.channel_id, user: alice.user_id }),
    });
    expect(((await stopCodeRes.json()) as { ok: boolean }).ok).toBe(true);

    const events = (
      captured.jsonBodies() as Array<{
        event: {
          type: string;
          channel: string;
          thread_ts?: string;
          user: string;
          streaming_message_ts: string[];
          event_ts: string;
        };
      }>
    ).map((body) => body.event);
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({
      type: "agent_session_stopped",
      channel: work.channel_id,
      thread_ts: threadTs,
      user: alice.user_id,
      streaming_message_ts: [],
    });
    expect(events[1]).toMatchObject({
      type: "agent_session_stopped",
      channel: codeCh.channel_id,
      user: alice.user_id,
      streaming_message_ts: [],
    });
    expect(events[1]!.thread_ts).toBeUndefined();
  });
});
