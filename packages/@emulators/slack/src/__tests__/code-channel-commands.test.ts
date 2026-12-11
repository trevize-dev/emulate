import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getSlackStore, seedFromConfig } from "../index.js";
import { authHeaders, createSlackTestApp, slackTestBaseUrl } from "./helpers.js";

function botHeaders(token: string) {
  return { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
}

function setupCommandsWorkspace(options?: { slashCommandUrl?: string }) {
  const ctx = createSlackTestApp();
  const bot1Token = "xoxb-cmd-1";
  const bot2Token = "xoxb-cmd-2";
  const signingSecret = "cmd-signing-secret";

  seedFromConfig(ctx.store, slackTestBaseUrl, {
    signing_secret: signingSecret,
    users: [{ name: "alice" }],
    oauth_apps: [
      {
        app_id: "A_CMD_1",
        client_id: "c-cmd-1",
        client_secret: "s-cmd-1",
        name: "Cmd Bot 1",
        redirect_uris: ["http://localhost:3000/cb"],
        scopes: ["code_channels:manage", "chat:write"],
        bot_id: "B_CMD_1",
        bot_user_id: "U_CMD_BOT_1",
        bot_name: "cmd-bot-1",
        features: {
          code_channels: {
            enabled: true,
            ...(options?.slashCommandUrl !== undefined ? { slash_command_url: options.slashCommandUrl } : {}),
          },
        },
      },
      {
        app_id: "A_CMD_2",
        client_id: "c-cmd-2",
        client_secret: "s-cmd-2",
        name: "Cmd Bot 2",
        redirect_uris: ["http://localhost:3000/cb"],
        scopes: ["code_channels:manage", "chat:write"],
        bot_id: "B_CMD_2",
        bot_user_id: "U_CMD_BOT_2",
        bot_name: "cmd-bot-2",
        features: {
          code_channels: {
            enabled: true,
            slash_command_url: "https://bot2.example/slack/commands",
          },
        },
      },
    ],
    tokens: [
      {
        token: bot1Token,
        type: "bot",
        user_id: "U_CMD_BOT_1",
        bot_id: "B_CMD_1",
        bot_user_id: "U_CMD_BOT_1",
        app_id: "A_CMD_1",
        scopes: ["code_channels:manage", "chat:write"],
      },
      {
        token: bot2Token,
        type: "bot",
        user_id: "U_CMD_BOT_2",
        bot_id: "B_CMD_2",
        bot_user_id: "U_CMD_BOT_2",
        app_id: "A_CMD_2",
        scopes: ["code_channels:manage", "chat:write"],
      },
    ],
  });

  const ss = getSlackStore(ctx.store);
  const alice = ss.users.findOneBy("name", "alice")!;
  return { ...ctx, ss, bot1Token, bot2Token, alice, signingSecret };
}

describe("Slack code channel slash commands (agents.conversations.setCommands)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("enforces validation rules, builtin collisions, duplicates, no_actions_url, and channel-wide 10-command limit", async () => {
    // Missing slash_command_url -> no_actions_url
    const noUrl = setupCommandsWorkspace();
    const chNoUrl = (await (
      await noUrl.app.request("/api/agents.conversations.create", {
        method: "POST",
        headers: botHeaders(noUrl.bot1Token),
        body: JSON.stringify({ name: "No command url" }),
      })
    ).json()) as { channel_id: string };
    const missingUrlRes = await noUrl.app.request("/api/agents.conversations.setCommands", {
      method: "POST",
      headers: botHeaders(noUrl.bot1Token),
      body: JSON.stringify({
        channel_id: chNoUrl.channel_id,
        commands: [{ name: "run-tests", description: "Run tests" }],
      }),
    });
    expect(await missingUrlRes.json()).toEqual({ ok: false, error: "no_actions_url" });

    // With slash_command_url configured
    const ws = setupCommandsWorkspace({ slashCommandUrl: "https://bot1.example/slack/commands" });
    const created = (await (
      await ws.app.request("/api/agents.conversations.create", {
        method: "POST",
        headers: botHeaders(ws.bot1Token),
        body: JSON.stringify({ name: "Commands test" }),
      })
    ).json()) as { channel_id: string };
    const ch = ws.ss.channels.findOneBy("channel_id", created.channel_id)!;
    ws.ss.channels.update(ch.id, { members: [...ch.members, "U_CMD_BOT_2"], num_members: ch.members.length + 1 });

    // Built-in collision
    const builtinRes = await ws.app.request("/api/agents.conversations.setCommands", {
      method: "POST",
      headers: botHeaders(ws.bot1Token),
      body: JSON.stringify({
        channel_id: created.channel_id,
        commands: [{ name: "topic", description: "Collides with builtin" }],
      }),
    });
    expect(await builtinRes.json()).toEqual({ ok: false, error: "colliding_with_builtin" });

    // Leading slash rejected as invalid_commands
    const leadingSlash = await ws.app.request("/api/agents.conversations.setCommands", {
      method: "POST",
      headers: botHeaders(ws.bot1Token),
      body: JSON.stringify({
        channel_id: created.channel_id,
        commands: [{ name: "/run-tests", description: "Invalid leading slash" }],
      }),
    });
    expect(await leadingSlash.json()).toEqual({ ok: false, error: "invalid_commands" });

    // Duplicate command in same set
    const dupRes = await ws.app.request("/api/agents.conversations.setCommands", {
      method: "POST",
      headers: botHeaders(ws.bot1Token),
      body: JSON.stringify({
        channel_id: created.channel_id,
        commands: [
          { name: "run-tests", description: "One" },
          { name: "run-tests", description: "Two" },
        ],
      }),
    });
    expect(await dupRes.json()).toEqual({ ok: false, error: "duplicate_command" });

    // Bot 1 registers 6 commands, Bot 2 registers 4 (total 10 ok), 5th from Bot 2 returns too_many_commands
    const six = Array.from({ length: 6 }, (_, i) => ({ name: `cmd-${i}`, description: `Command ${i}` }));
    const r1 = await ws.app.request("/api/agents.conversations.setCommands", {
      method: "POST",
      headers: botHeaders(ws.bot1Token),
      body: JSON.stringify({ channel_id: created.channel_id, commands: six }),
    });
    expect(await r1.json()).toEqual({ ok: true, channel_id: created.channel_id, command_count: 6 });

    const five = Array.from({ length: 5 }, (_, i) => ({ name: `other-${i}`, description: `Other ${i}` }));
    const overLimit = await ws.app.request("/api/agents.conversations.setCommands", {
      method: "POST",
      headers: botHeaders(ws.bot2Token),
      body: JSON.stringify({ channel_id: created.channel_id, commands: five }),
    });
    expect(await overLimit.json()).toEqual({ ok: false, error: "too_many_commands" });

    // Clearing bot 1 commands leaves bot 2 untouched
    const four = five.slice(0, 4);
    expect(
      (
        (await (
          await ws.app.request("/api/agents.conversations.setCommands", {
            method: "POST",
            headers: botHeaders(ws.bot2Token),
            body: JSON.stringify({ channel_id: created.channel_id, commands: four }),
          })
        ).json()) as { command_count: number }
      ).command_count,
    ).toBe(4);

    const cleared = await ws.app.request("/api/agents.conversations.setCommands", {
      method: "POST",
      headers: botHeaders(ws.bot1Token),
      body: JSON.stringify({ channel_id: created.channel_id, commands: [] }),
    });
    expect(await cleared.json()).toEqual({ ok: true, channel_id: created.channel_id, command_count: 0 });
    const updatedCh = ws.ss.channels.findOneBy("channel_id", created.channel_id)!;
    expect(updatedCh.code_channel_meta?.commands_by_agent?.["U_CMD_BOT_1"]).toBeUndefined();
    expect(updatedCh.code_channel_meta?.commands_by_agent?.["U_CMD_BOT_2"]).toHaveLength(4);
  });

  it("delivers signed form POST via /_slack/simulate/slash-command with working response_url and trigger_id", async () => {
    const ws = setupCommandsWorkspace({ slashCommandUrl: "https://bot1.example/slack/commands" });
    const created = (await (
      await ws.app.request("/api/agents.conversations.create", {
        method: "POST",
        headers: botHeaders(ws.bot1Token),
        body: JSON.stringify({ name: "Slash invoke" }),
      })
    ).json()) as { channel_id: string };
    const ch = ws.ss.channels.findOneBy("channel_id", created.channel_id)!;
    ws.ss.channels.update(ch.id, {
      members: [...ch.members, ws.alice.user_id, "U_CMD_BOT_2"],
      num_members: ch.members.length + 2,
    });

    await ws.app.request("/api/agents.conversations.setCommands", {
      method: "POST",
      headers: botHeaders(ws.bot1Token),
      body: JSON.stringify({
        channel_id: created.channel_id,
        commands: [
          { name: "create-pr", description: "Open a PR", argument_hint: "[title]" },
          { name: "summarize", description: "Summarize session" },
        ],
      }),
    });
    // Second agent also registers /summarize to test disambiguation
    await ws.app.request("/api/agents.conversations.setCommands", {
      method: "POST",
      headers: botHeaders(ws.bot2Token),
      body: JSON.stringify({
        channel_id: created.channel_id,
        commands: [{ name: "summarize", description: "Bot 2 summary" }],
      }),
    });

    let deliveredUrl = "";
    let deliveredBody = "";
    let deliveredHeaders: Record<string, string> = {};
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        deliveredUrl = String(input);
        deliveredBody = String(init?.body ?? "");
        deliveredHeaders = (init?.headers ?? {}) as Record<string, string>;
        return { ok: true, status: 200, text: async () => "Opening PR..." };
      }),
    );

    // Ambiguous command without app_id
    const ambig = await ws.app.request("/_slack/simulate/slash-command", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ channel: created.channel_id, command: "/summarize", user: ws.alice.user_id }),
    });
    expect(await ambig.json()).toEqual({ ok: false, error: "ambiguous_command" });

    // Invoke /create-pr
    const invoked = (await (
      await ws.app.request("/_slack/simulate/slash-command", {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({
          channel: created.channel_id,
          command: "/create-pr",
          text: "Fix flaky login",
          user: ws.alice.user_id,
        }),
      })
    ).json()) as { ok: boolean; payload: Record<string, string>; response_body: string };

    expect(invoked.ok).toBe(true);
    expect(invoked.response_body).toBe("Opening PR...");
    expect(deliveredUrl).toBe("https://bot1.example/slack/commands");
    expect(deliveredHeaders["Content-Type"]).toBe("application/x-www-form-urlencoded");

    // Verify Slack HMAC signature
    const ts = deliveredHeaders["X-Slack-Request-Timestamp"];
    const expectedSig = `v0=${createHmac("sha256", ws.signingSecret).update(`v0:${ts}:${deliveredBody}`).digest("hex")}`;
    expect(deliveredHeaders["X-Slack-Signature"]).toBe(expectedSig);

    const form = new URLSearchParams(deliveredBody);
    expect(form.get("command")).toBe("/create-pr");
    expect(form.get("text")).toBe("Fix flaky login");
    expect(form.get("channel_id")).toBe(created.channel_id);
    expect(form.get("user_id")).toBe(ws.alice.user_id);
    expect(form.get("api_app_id")).toBe("A_CMD_1");
    expect(form.get("trigger_id")).toBeTruthy();

    // response_url works to post an in-channel reply
    const responseUrlPath = new URL(form.get("response_url")!).pathname;
    const replyRes = await ws.app.request(responseUrlPath, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ response_type: "in_channel", text: "Created PR #99" }),
    });
    expect(await replyRes.json()).toEqual({ ok: true });
    expect(ws.ss.messages.findBy("channel_id", created.channel_id).some((m) => m.text === "Created PR #99")).toBe(true);
  });
});
