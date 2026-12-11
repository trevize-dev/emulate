import { afterEach, describe, expect, it, vi } from "vitest";
import { getSlackStore, seedFromConfig } from "../index.js";
import { authHeaders, captureFetchRequests, createSlackTestApp, slackTestBaseUrl } from "./helpers.js";

function botHeaders(token: string) {
  return { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
}

function setupStreamingWorkspace() {
  const ctx = createSlackTestApp();
  const botToken = "xoxb-stream-1";
  const otherBotToken = "xoxb-stream-2";
  const userToken = "xoxp-stream-user";

  seedFromConfig(ctx.store, slackTestBaseUrl, {
    users: [{ name: "alice" }],
    channels: [{ name: "engineering" }],
    oauth_apps: [
      {
        app_id: "A_STREAM_1",
        client_id: "c-stream-1",
        client_secret: "s-stream-1",
        name: "Stream Bot 1",
        redirect_uris: ["http://localhost:3000/cb"],
        scopes: ["chat:write", "code_channels:manage", "channels:read", "channels:history"],
        bot_id: "B_STREAM_1",
        bot_user_id: "U_STREAM_BOT_1",
        bot_name: "stream-bot-1",
        features: { code_channels: { enabled: true } },
        event_subscriptions: {
          request_url: "https://stream-bot.example/events",
          bot_events: ["agent_session_stopped", "message.session"],
          signing_secret: "stream-secret",
        },
      },
      {
        app_id: "A_STREAM_2",
        client_id: "c-stream-2",
        client_secret: "s-stream-2",
        name: "Stream Bot 2",
        redirect_uris: ["http://localhost:3000/cb"],
        scopes: ["chat:write", "code_channels:manage"],
        bot_id: "B_STREAM_2",
        bot_user_id: "U_STREAM_BOT_2",
        bot_name: "stream-bot-2",
        features: { code_channels: { enabled: true } },
      },
    ],
    tokens: [
      {
        token: botToken,
        type: "bot",
        user_id: "U_STREAM_BOT_1",
        bot_id: "B_STREAM_1",
        bot_user_id: "U_STREAM_BOT_1",
        app_id: "A_STREAM_1",
        scopes: ["chat:write", "code_channels:manage", "channels:read", "channels:history"],
      },
      {
        token: otherBotToken,
        type: "bot",
        user_id: "U_STREAM_BOT_2",
        bot_id: "B_STREAM_2",
        bot_user_id: "U_STREAM_BOT_2",
        app_id: "A_STREAM_2",
        scopes: ["chat:write", "code_channels:manage"],
      },
      {
        token: userToken,
        type: "user",
        user: "alice",
        scopes: ["chat:write"],
      },
    ],
  });

  const ss = getSlackStore(ctx.store);
  const eng = ss.channels.findOneBy("name", "engineering")!;
  ss.channels.update(eng.id, {
    members: [...eng.members, "U_STREAM_BOT_1", "U_STREAM_BOT_2"],
    num_members: eng.members.length + 2,
  });
  const alice = ss.users.findOneBy("name", "alice")!;

  return { ...ctx, ss, botToken, otherBotToken, userToken, eng, alice };
}

describe("Slack chat streaming (chat.startStream, chat.appendStream, chat.stopStream)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("streams markdown_text in a channel thread, enforces recipient args and thread_ts, and reads back in replies", async () => {
    const { app, botToken, otherBotToken, userToken, eng, alice, ss } = setupStreamingWorkspace();

    // User token rejected
    const userRes = await app.request("/api/chat.startStream", {
      method: "POST",
      headers: botHeaders(userToken),
      body: JSON.stringify({ channel: eng.channel_id, thread_ts: "1700000000.000001" }),
    });
    expect(await userRes.json()).toEqual({ ok: false, error: "not_allowed_token_type" });

    // Omitting thread_ts (or passing "0") in a regular channel returns invalid_thread_ts
    const noThread = await app.request("/api/chat.startStream", {
      method: "POST",
      headers: botHeaders(botToken),
      body: JSON.stringify({ channel: eng.channel_id }),
    });
    expect(await noThread.json()).toEqual({ ok: false, error: "invalid_thread_ts" });

    const zeroThread = await app.request("/api/chat.startStream", {
      method: "POST",
      headers: botHeaders(botToken),
      body: JSON.stringify({ channel: eng.channel_id, thread_ts: "0" }),
    });
    expect(await zeroThread.json()).toEqual({ ok: false, error: "invalid_thread_ts" });

    // Missing recipient_user_id / recipient_team_id in regular channel thread
    const root = (await (
      await app.request("/_slack/simulate/message", {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({ channel: eng.channel_id, user: alice.user_id, text: "Tell me a story" }),
      })
    ).json()) as { ts: string };

    const noRecipientUser = await app.request("/api/chat.startStream", {
      method: "POST",
      headers: botHeaders(botToken),
      body: JSON.stringify({ channel: eng.channel_id, thread_ts: root.ts }),
    });
    expect(await noRecipientUser.json()).toEqual({ ok: false, error: "missing_recipient_user_id" });

    const noRecipientTeam = await app.request("/api/chat.startStream", {
      method: "POST",
      headers: botHeaders(botToken),
      body: JSON.stringify({ channel: eng.channel_id, thread_ts: root.ts, recipient_user_id: alice.user_id }),
    });
    expect(await noRecipientTeam.json()).toEqual({ ok: false, error: "missing_recipient_team_id" });

    // Start markdown_text stream
    const started = (await (
      await app.request("/api/chat.startStream", {
        method: "POST",
        headers: botHeaders(botToken),
        body: JSON.stringify({
          channel: eng.channel_id,
          thread_ts: root.ts,
          recipient_user_id: alice.user_id,
          recipient_team_id: "T000000001",
          markdown_text: "Once upon ",
        }),
      })
    ).json()) as { ok: boolean; channel: string; ts: string };
    expect(started.ok).toBe(true);
    expect(started.ts).toBeDefined();

    // Agent session was created with processing status
    const session = ss.agentSessions.findOneBy("session_key", `${eng.channel_id}:${root.ts}`)!;
    expect(session.status).toBe("processing");

    // Another app cannot append
    const notOwner = await app.request("/api/chat.appendStream", {
      method: "POST",
      headers: botHeaders(otherBotToken),
      body: JSON.stringify({ channel: eng.channel_id, ts: started.ts, markdown_text: "hijack" }),
    });
    expect(await notOwner.json()).toEqual({ ok: false, error: "message_not_owned_by_app" });

    // Switching mode to chunks fails with streaming_mode_mismatch
    const mismatch = await app.request("/api/chat.appendStream", {
      method: "POST",
      headers: botHeaders(botToken),
      body: JSON.stringify({
        channel: eng.channel_id,
        ts: started.ts,
        chunks: [{ type: "markdown_text", text: "nope" }],
      }),
    });
    expect(await mismatch.json()).toEqual({ ok: false, error: "streaming_mode_mismatch" });

    // Passing both markdown_text and chunks fails
    const bothArgs = await app.request("/api/chat.appendStream", {
      method: "POST",
      headers: botHeaders(botToken),
      body: JSON.stringify({
        channel: eng.channel_id,
        ts: started.ts,
        markdown_text: "a",
        chunks: [{ type: "markdown_text", text: "b" }],
      }),
    });
    expect(await bothArgs.json()).toEqual({ ok: false, error: "cannot_provide_both_markdown_text_and_chunks" });

    // Passing neither fails
    const neither = await app.request("/api/chat.appendStream", {
      method: "POST",
      headers: botHeaders(botToken),
      body: JSON.stringify({ channel: eng.channel_id, ts: started.ts }),
    });
    expect(await neither.json()).toEqual({ ok: false, error: "markdown_text_or_chunks_required" });

    // Valid append
    const appended = await app.request("/api/chat.appendStream", {
      method: "POST",
      headers: botHeaders(botToken),
      body: JSON.stringify({ channel: eng.channel_id, ts: started.ts, markdown_text: "a time" }),
    });
    expect(await appended.json()).toEqual({ ok: true, channel: eng.channel_id, ts: started.ts });

    // Exceeding 12,000 characters total fails with msg_too_long
    const tooLong = await app.request("/api/chat.appendStream", {
      method: "POST",
      headers: botHeaders(botToken),
      body: JSON.stringify({ channel: eng.channel_id, ts: started.ts, markdown_text: "x".repeat(12_000) }),
    });
    expect(await tooLong.json()).toEqual({ ok: false, error: "msg_too_long" });

    // Stop stream with final text, blocks, and session_status: "suspended"
    const stopped = (await (
      await app.request("/api/chat.stopStream", {
        method: "POST",
        headers: botHeaders(botToken),
        body: JSON.stringify({
          channel: eng.channel_id,
          ts: started.ts,
          markdown_text: " in Slack.",
          blocks: [{ type: "context", elements: [{ type: "plain_text", text: "Done" }] }],
          session_status: "suspended",
        }),
      })
    ).json()) as { ok: boolean; message: { text: string; blocks: unknown[]; thread_ts: string } };
    expect(stopped.ok).toBe(true);
    expect(stopped.message.text).toBe("Once upon a time in Slack.");
    expect(stopped.message.thread_ts).toBe(root.ts);
    expect(stopped.message.blocks).toHaveLength(1);

    // Session status updated to suspended
    expect(ss.agentSessions.findOneBy("session_key", `${eng.channel_id}:${root.ts}`)?.status).toBe("suspended");

    // Further append or stop fails with message_not_in_streaming_state
    const afterAppend = await app.request("/api/chat.appendStream", {
      method: "POST",
      headers: botHeaders(botToken),
      body: JSON.stringify({ channel: eng.channel_id, ts: started.ts, markdown_text: "late" }),
    });
    expect(await afterAppend.json()).toEqual({ ok: false, error: "message_not_in_streaming_state" });

    const afterStop = await app.request("/api/chat.stopStream", {
      method: "POST",
      headers: botHeaders(botToken),
      body: JSON.stringify({ channel: eng.channel_id, ts: started.ts }),
    });
    expect(await afterStop.json()).toEqual({ ok: false, error: "message_not_in_streaming_state" });

    // Streamed message reads back via conversations.replies
    const replies = (await (
      await app.request("/api/conversations.replies", {
        method: "POST",
        headers: botHeaders(botToken),
        body: JSON.stringify({ channel: eng.channel_id, ts: root.ts }),
      })
    ).json()) as { messages: Array<{ ts: string; text: string }> };
    expect(replies.messages.some((m) => m.ts === started.ts && m.text === "Once upon a time in Slack.")).toBe(true);
  });

  it("streams chunks (markdown_text, task_update, plan_update, blocks) top-level in a code channel and reads back in history", async () => {
    const { app, botToken } = setupStreamingWorkspace();

    const codeCh = (await (
      await app.request("/api/agents.conversations.create", {
        method: "POST",
        headers: botHeaders(botToken),
        body: JSON.stringify({ name: "Streaming code channel" }),
      })
    ).json()) as { channel_id: string };

    // Top-level stream in code channel (no thread_ts, no recipient_user_id)
    const started = (await (
      await app.request("/api/chat.startStream", {
        method: "POST",
        headers: botHeaders(botToken),
        body: JSON.stringify({
          channel: codeCh.channel_id,
          task_display_mode: "plan",
          chunks: [
            { type: "plan_update", title: "Fix flaky test" },
            { type: "task_update", id: "t1", title: "Reproduce", status: "in_progress", details: "Running vitest" },
          ],
        }),
      })
    ).json()) as { ok: boolean; ts: string };
    expect(started.ok).toBe(true);

    // Append task completion, markdown, and blocks chunk
    const appended = await app.request("/api/chat.appendStream", {
      method: "POST",
      headers: botHeaders(botToken),
      body: JSON.stringify({
        channel: codeCh.channel_id,
        ts: started.ts,
        chunks: [
          {
            type: "task_update",
            id: "t1",
            title: "Reproduce",
            status: "complete",
            output: "1 failing test found",
            sources: [{ type: "url", text: "CI run", url: "https://example.com/run/1" }],
          },
          { type: "markdown_text", text: "Root cause identified." },
          { type: "blocks", blocks: [{ type: "section", text: { type: "plain_text", text: "Summary block" } }] },
        ],
      }),
    });
    expect(((await appended.json()) as { ok: boolean }).ok).toBe(true);

    const stopped = (await (
      await app.request("/api/chat.stopStream", {
        method: "POST",
        headers: botHeaders(botToken),
        body: JSON.stringify({ channel: codeCh.channel_id, ts: started.ts }),
      })
    ).json()) as {
      ok: boolean;
      message: {
        text: string;
        blocks: Array<{ type: string; title?: string; tasks?: Array<{ task_id: string; status: string }> }>;
      };
    };
    expect(stopped.ok).toBe(true);
    expect(stopped.message.text).toBe("Root cause identified.");
    expect(stopped.message.blocks[0]).toMatchObject({
      type: "plan",
      title: "Fix flaky test",
      tasks: [expect.objectContaining({ task_id: "t1", status: "complete" })],
    });

    // Reads back in conversations.history as a top-level message
    const history = (await (
      await app.request("/api/conversations.history", {
        method: "POST",
        headers: botHeaders(botToken),
        body: JSON.stringify({ channel: codeCh.channel_id }),
      })
    ).json()) as { messages: Array<{ ts: string; text: string }> };
    expect(history.messages[0]).toMatchObject({ ts: started.ts, text: "Root cause identified." });
  });

  it("auto-finalizes streams after 10 minutes with pending/in_progress tasks set to error, and handles stopped_by_user", async () => {
    const captured = captureFetchRequests();
    const { app, botToken, alice, ss } = setupStreamingWorkspace();

    const codeCh = (await (
      await app.request("/api/agents.conversations.create", {
        method: "POST",
        headers: botHeaders(botToken),
        body: JSON.stringify({ name: "Timeout and stop" }),
      })
    ).json()) as { channel_id: string };
    const chRecord = ss.channels.findOneBy("channel_id", codeCh.channel_id)!;
    ss.channels.update(chRecord.id, {
      members: [...chRecord.members, alice.user_id],
      num_members: chRecord.members.length + 1,
    });

    // Stream 1: timed out after 10 minutes
    const s1 = (await (
      await app.request("/api/chat.startStream", {
        method: "POST",
        headers: botHeaders(botToken),
        body: JSON.stringify({
          channel: codeCh.channel_id,
          task_display_mode: "plan",
          chunks: [
            { type: "task_update", id: "slow", title: "Long build", status: "in_progress" },
            { type: "markdown_text", text: "Working on it..." },
          ],
        }),
      })
    ).json()) as { ts: string };

    // Advance 10 minutes
    await app.request("/_slack/simulate/advance-time", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ seconds: 10 * 60 }),
    });

    // Append after timeout returns message_not_in_streaming_state
    const lateAppend = await app.request("/api/chat.appendStream", {
      method: "POST",
      headers: botHeaders(botToken),
      body: JSON.stringify({
        channel: codeCh.channel_id,
        ts: s1.ts,
        chunks: [{ type: "markdown_text", text: "too late" }],
      }),
    });
    expect(await lateAppend.json()).toEqual({ ok: false, error: "message_not_in_streaming_state" });

    // Timed out message is finalized in history with in_progress task transitioned to error
    const history = (await (
      await app.request("/api/conversations.history", {
        method: "POST",
        headers: botHeaders(botToken),
        body: JSON.stringify({ channel: codeCh.channel_id }),
      })
    ).json()) as {
      messages: Array<{
        ts: string;
        text: string;
        blocks?: Array<{ tasks?: Array<{ task_id: string; status: string }> }>;
      }>;
    };
    const timedOutMsg = history.messages.find((m) => m.ts === s1.ts)!;
    expect(timedOutMsg.text).toBe("Working on it...");
    expect(timedOutMsg.blocks?.[0]?.tasks?.[0]).toMatchObject({ task_id: "slow", status: "error" });

    // Stream 2: stopped by user via /_slack/simulate/session-stop
    captured.requests.length = 0;
    const s2 = (await (
      await app.request("/api/chat.startStream", {
        method: "POST",
        headers: botHeaders(botToken),
        body: JSON.stringify({ channel: codeCh.channel_id, markdown_text: "Partial answer" }),
      })
    ).json()) as { ts: string };

    const stopRes = await app.request("/_slack/simulate/session-stop", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ channel: codeCh.channel_id, user: alice.user_id }),
    });
    expect(((await stopRes.json()) as { ok: boolean }).ok).toBe(true);

    // Event includes the stopped streaming message ts
    const stopEvents = (captured.jsonBodies() as Array<{ event: { type: string; streaming_message_ts?: string[] } }>)
      .map((b) => b.event)
      .filter((e) => e.type === "agent_session_stopped");
    expect(stopEvents).toHaveLength(1);
    expect(stopEvents[0]!.streaming_message_ts).toEqual([s2.ts]);

    // Subsequent chat.appendStream returns stopped_by_user
    const afterUserStop = await app.request("/api/chat.appendStream", {
      method: "POST",
      headers: botHeaders(botToken),
      body: JSON.stringify({ channel: codeCh.channel_id, ts: s2.ts, markdown_text: "more" }),
    });
    expect(await afterUserStop.json()).toEqual({ ok: false, error: "stopped_by_user" });
  });
});
