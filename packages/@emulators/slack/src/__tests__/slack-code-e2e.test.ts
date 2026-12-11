import { createHmac } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { WebClient } from "@slack/web-api";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getSlackStore, seedFromConfig } from "../index.js";
import { authHeaders, startSlackTestEmulator, type SlackTestEmulator } from "./helpers.js";

interface ReceivedEvent {
  signature: string;
  timestamp: string;
  rawBody: string;
  envelope: {
    type: string;
    api_app_id: string;
    event: {
      type: string;
      channel?: string;
      text?: string;
      thread_ts?: string;
    };
  };
}

describe("Slack Code end-to-end flow with @slack/web-api WebClient and signed local receiver", () => {
  const signingSecret = "e2e-slack-code-signing-secret";
  const botToken = "xoxb-e2e-coding-agent";
  const receivedEvents: ReceivedEvent[] = [];
  let receiverServer: Server;
  let receiverUrl: string;
  let emulator: SlackTestEmulator;

  beforeAll(async () => {
    receiverServer = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const rawBody = Buffer.concat(chunks).toString("utf8");
        receivedEvents.push({
          signature: String(req.headers["x-slack-signature"] ?? ""),
          timestamp: String(req.headers["x-slack-request-timestamp"] ?? ""),
          rawBody,
          envelope: JSON.parse(rawBody) as ReceivedEvent["envelope"],
        });
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ ok: true }));
      });
    });

    await new Promise<void>((resolve, reject) => {
      receiverServer.once("listening", () => resolve());
      receiverServer.once("error", reject);
      receiverServer.listen(0, "127.0.0.1");
    });
    const port = (receiverServer.address() as AddressInfo).port;
    receiverUrl = `http://127.0.0.1:${port}/slack/events`;

    emulator = await startSlackTestEmulator(
      ({ store }) => {
        seedFromConfig(store, "http://127.0.0.1", {
          signing_secret: signingSecret,
          strict_scopes: true,
          users: [{ name: "alice" }],
          channels: [{ name: "backend" }],
          oauth_apps: [
            {
              app_id: "A_E2E_AGENT",
              client_id: "e2e-client",
              client_secret: "e2e-secret",
              name: "Trevize Agent",
              redirect_uris: ["http://127.0.0.1:3000/cb"],
              scopes: ["app_mentions:read", "channels:history", "channels:read", "chat:write", "code_channels:manage"],
              bot_id: "B_E2E_AGENT",
              bot_user_id: "U_E2E_BOT",
              bot_name: "trevize-agent",
              features: {
                code_channels: {
                  enabled: true,
                  slash_command_url: receiverUrl,
                },
              },
              event_subscriptions: {
                request_url: receiverUrl,
                bot_events: ["app_mention", "message.session", "agent_session_stopped", "channel_archive"],
                signing_secret: signingSecret,
              },
            },
          ],
          tokens: [
            {
              token: botToken,
              type: "bot",
              user_id: "U_E2E_BOT",
              bot_id: "B_E2E_AGENT",
              bot_user_id: "U_E2E_BOT",
              app_id: "A_E2E_AGENT",
              scopes: ["app_mentions:read", "channels:history", "channels:read", "chat:write", "code_channels:manage"],
            },
          ],
        });

        const ss = getSlackStore(store);
        const backend = ss.channels.findOneBy("name", "backend")!;
        ss.channels.update(backend.id, {
          members: [...backend.members, "U_E2E_BOT"],
          num_members: backend.members.length + 1,
        });
      },
      {
        resolver: async () => [{ address: "127.0.0.1", family: 4 }],
      },
    );
  });

  afterAll(async () => {
    await emulator?.close();
    await new Promise<void>((resolve, reject) => {
      receiverServer?.close((err) => (err ? reject(err) : resolve()));
    });
  });

  it("runs mention -> create code channel -> setStatus -> stream with task_update -> diff view -> summary -> archive with signed events", async () => {
    const client = new WebClient(botToken, { slackApiUrl: `${emulator.url}/api/` });
    const ss = getSlackStore(emulator.store);
    const backend = ss.channels.findOneBy("name", "backend")!;
    const alice = ss.users.findOneBy("name", "alice")!;

    // 1. User mentions agent in #backend
    const mentionRes = await fetch(`${emulator.url}/_slack/simulate/message`, {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({
        channel: backend.channel_id,
        user: alice.user_id,
        text: "<@U_E2E_BOT> fix the flaky checkout test",
      }),
    });
    const mention = (await mentionRes.json()) as { ok: boolean; ts: string };
    expect(mention.ok).toBe(true);

    // 2. Agent creates a code channel from the mention
    const created = (await client.apiCall("agents.conversations.create", {
      name: "Fix flaky checkout test",
      session_id: `${backend.channel_id}-${mention.ts}`,
      origin_channel_id: backend.channel_id,
      origin_message_ts: mention.ts,
    })) as { ok: boolean; channel_id: string };
    expect(created.ok).toBe(true);
    const codeChannelId = created.channel_id;

    // Verify conversations.info marks it as an agent_channel
    const info = (await client.conversations.info({ channel: codeChannelId })) as {
      ok: boolean;
      channel: { properties: { record_channel: { record_type: string } } };
    };
    expect(info.channel.properties.record_channel.record_type).toBe("agent_channel");

    // 3. Set session status to processing
    const statusRes = (await client.apiCall("agents.sessions.setStatus", {
      channel_id: codeChannelId,
      status: "processing",
    })) as { ok: boolean; status: string; warning?: string };
    expect(statusRes.ok).toBe(true);
    expect(statusRes.status).toBe("processing");
    expect(statusRes.warning).toBeUndefined();

    // 4. Stream a message with a task_update chunk
    const startedStream = (await client.apiCall("chat.startStream", {
      channel: codeChannelId,
      task_display_mode: "plan",
      chunks: JSON.stringify([
        { type: "plan_update", title: "Fix checkout test" },
        { type: "task_update", id: "fix-1", title: "Replace sleep with event wait", status: "in_progress" },
      ]),
    })) as { ok: boolean; ts: string };
    expect(startedStream.ok).toBe(true);

    await client.apiCall("chat.appendStream", {
      channel: codeChannelId,
      ts: startedStream.ts,
      chunks: JSON.stringify([
        { type: "task_update", id: "fix-1", title: "Replace sleep with event wait", status: "complete" },
        { type: "markdown_text", text: "Replaced the fixed sleep with an order-confirmed listener." },
      ]),
    });
    const stoppedStream = (await client.apiCall("chat.stopStream", {
      channel: codeChannelId,
      ts: startedStream.ts,
    })) as { ok: boolean; message: { text: string } };
    expect(stoppedStream.ok).toBe(true);
    expect(stoppedStream.message.text).toBe("Replaced the fixed sleep with an order-confirmed listener.");

    // 5. Set a Code tab diff view
    const diffView = (await client.apiCall("agents.conversations.setView", {
      channel_id: codeChannelId,
      type: "diff",
      content: "diff --git a/checkout.test.ts b/checkout.test.ts\n-await sleep(500)\n+await waitForOrderConfirmed()\n",
      base_branch: "main",
      head_branch: "agent/fix-checkout",
    })) as { ok: boolean; view_id: string; content_version: number };
    expect(diffView.ok).toBe(true);
    expect(diffView.view_id).toBe("code");
    expect(diffView.content_version).toBe(1);

    // User sends a follow-up message in the code channel (triggers message.session)
    const followUp = await fetch(`${emulator.url}/_slack/simulate/message`, {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({
        channel: codeChannelId,
        user: alice.user_id,
        text: "Looks great, please wrap up.",
      }),
    });
    expect(((await followUp.json()) as { ok: boolean }).ok).toBe(true);

    // 6. Post a final summary and archive
    const summaryPost = await client.chat.postMessage({
      channel: codeChannelId,
      text: "Summary: fixed checkout race condition and verified all tests pass.",
    });
    expect(summaryPost.ok).toBe(true);

    const archived = (await client.apiCall("agents.conversations.archive", {
      channel_id: codeChannelId,
      summary_message_ts: summaryPost.ts!,
    })) as { ok: boolean };
    expect(archived.ok).toBe(true);

    // 7. Assert the summary appears as a thread reply on the origin message
    const replies = await client.conversations.replies({
      channel: backend.channel_id,
      ts: mention.ts,
    });
    expect(replies.ok).toBe(true);
    expect(replies.messages).toHaveLength(2);
    expect(replies.messages?.[1]?.text).toBe("Summary: fixed checkout race condition and verified all tests pass.");
    expect(replies.messages?.[1]?.thread_ts).toBe(mention.ts);

    // 8. Assert the streamed message reads back via conversations.history
    const history = await client.conversations.history({ channel: codeChannelId });
    expect(history.ok).toBe(true);
    expect(history.messages?.some((m) => m.ts === startedStream.ts)).toBe(true);

    // 9. Assert every expected signed event reached the local receiver with valid HMAC-SHA256 signatures
    expect(receivedEvents.length).toBeGreaterThanOrEqual(4);
    for (const received of receivedEvents) {
      const expected = `v0=${createHmac("sha256", signingSecret)
        .update(`v0:${received.timestamp}:${received.rawBody}`)
        .digest("hex")}`;
      expect(received.signature).toBe(expected);
      expect(received.envelope.api_app_id).toBe("A_E2E_AGENT");
    }

    const eventTypes = receivedEvents.map((e) => e.envelope.event.type);
    expect(eventTypes).toContain("app_mention");
    expect(eventTypes).toContain("message");
    expect(eventTypes).toContain("channel_archive");
    expect(
      receivedEvents.some(
        (e) =>
          e.envelope.event.type === "message" &&
          e.envelope.event.channel === codeChannelId &&
          e.envelope.event.text === "Looks great, please wrap up.",
      ),
    ).toBe(true);
  });
});
