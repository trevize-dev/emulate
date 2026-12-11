import { describe, expect, it } from "vitest";
import { getSlackStore, seedFromConfig } from "../index.js";
import { createSlackTestApp, slackTestBaseUrl } from "./helpers.js";

function botHeaders(token: string) {
  return { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
}

describe("Slack code channel canvas methods and inspector rendering", () => {
  it("reads canvas content and comments with agents.conversations.getCanvas and updates while preserving comments via setCanvasContent", async () => {
    const ctx = createSlackTestApp();
    const botToken = "xoxb-canvas-bot";

    seedFromConfig(ctx.store, slackTestBaseUrl, {
      oauth_apps: [
        {
          app_id: "A_CANVAS",
          client_id: "c-canvas",
          client_secret: "s-canvas",
          name: "Canvas Bot",
          redirect_uris: ["http://localhost:3000/cb"],
          scopes: ["code_channels:manage", "chat:write"],
          bot_id: "B_CANVAS",
          bot_user_id: "U_CANVAS_BOT",
          bot_name: "canvas-bot",
          features: { code_channels: { enabled: true } },
        },
      ],
      tokens: [
        {
          token: botToken,
          type: "bot",
          user_id: "U_CANVAS_BOT",
          bot_id: "B_CANVAS",
          bot_user_id: "U_CANVAS_BOT",
          app_id: "A_CANVAS",
          scopes: ["code_channels:manage", "chat:write"],
        },
      ],
      canvases: [
        {
          canvas_id: "F_PLAN_1",
          title: "Migration plan",
          content: "# Migration plan\n\n1. Inventory cron jobs\n\n2. Migrate billing",
          comments: [
            {
              id: "An1",
              ts: "1717180000.000100",
              user_id: "U000000001",
              text: "Do billing last",
              quoted_text: "2. Migrate billing",
              is_resolved: false,
              replies: [{ ts: "1717180100.000200", user_id: "U000000001", text: "+1" }],
            },
            {
              id: "An2",
              ts: "1717180200.000100",
              user_id: "U000000001",
              text: "Typo fixed",
              quoted_text: "1. Inventory cron jobs",
              is_resolved: true,
              replies: [],
            },
          ],
        },
      ],
    });

    const created = (await (
      await ctx.app.request("/api/agents.conversations.create", {
        method: "POST",
        headers: botHeaders(botToken),
        body: JSON.stringify({ name: "Canvas session" }),
      })
    ).json()) as { channel_id: string };

    // Before attaching canvas -> canvas_not_found
    const unattached = await ctx.app.request("/api/agents.conversations.getCanvas", {
      method: "POST",
      headers: botHeaders(botToken),
      body: JSON.stringify({ channel: created.channel_id, canvas_id: "F_PLAN_1" }),
    });
    expect(await unattached.json()).toEqual({ ok: false, error: "canvas_not_found" });

    // Attach canvas via setView
    await ctx.app.request("/api/agents.conversations.setView", {
      method: "POST",
      headers: botHeaders(botToken),
      body: JSON.stringify({
        channel_id: created.channel_id,
        type: "canvas",
        canvas_id: "F_PLAN_1",
        access_level: "comment",
      }),
    });

    // getCanvas defaults to include_resolved: false
    const openOnly = (await (
      await ctx.app.request("/api/agents.conversations.getCanvas", {
        method: "POST",
        headers: botHeaders(botToken),
        body: JSON.stringify({ channel: created.channel_id, canvas_id: "F_PLAN_1" }),
      })
    ).json()) as {
      ok: boolean;
      title: string;
      content: string;
      comments: Array<{ id: string }>;
      has_more_comments: boolean;
    };
    expect(openOnly.ok).toBe(true);
    expect(openOnly.title).toBe("Migration plan");
    expect(openOnly.comments.map((c) => c.id)).toEqual(["An1"]);
    expect(openOnly.has_more_comments).toBe(false);

    // include_resolved: true returns both
    const allComments = (await (
      await ctx.app.request("/api/agents.conversations.getCanvas", {
        method: "POST",
        headers: botHeaders(botToken),
        body: JSON.stringify({ channel: created.channel_id, canvas_id: "F_PLAN_1", include_resolved: true }),
      })
    ).json()) as { comments: Array<{ id: string }> };
    expect(allComments.comments.map((c) => c.id)).toEqual(["An1", "An2"]);

    // Byte-for-byte identical content -> sections_changed_count: 0
    const noop = await ctx.app.request("/api/agents.conversations.setCanvasContent", {
      method: "POST",
      headers: botHeaders(botToken),
      body: JSON.stringify({
        channel: created.channel_id,
        canvas_id: "F_PLAN_1",
        content: "# Migration plan\n\n1. Inventory cron jobs\n\n2. Migrate billing",
      }),
    });
    expect(await noop.json()).toEqual({ ok: true, canvas_id: "F_PLAN_1", sections_changed_count: 0 });

    // Update one section -> sections_changed_count: 1 and comments preserved
    const updated = await ctx.app.request("/api/agents.conversations.setCanvasContent", {
      method: "POST",
      headers: botHeaders(botToken),
      body: JSON.stringify({
        channel: created.channel_id,
        canvas_id: "F_PLAN_1",
        content: "# Migration plan\n\n1. Inventory cron jobs\n\n2. Migrate billing jobs last",
      }),
    });
    expect(await updated.json()).toEqual({ ok: true, canvas_id: "F_PLAN_1", sections_changed_count: 1 });

    const afterGet = (await (
      await ctx.app.request("/api/agents.conversations.getCanvas", {
        method: "POST",
        headers: botHeaders(botToken),
        body: JSON.stringify({ channel: created.channel_id, canvas_id: "F_PLAN_1" }),
      })
    ).json()) as { content: string; comments: Array<{ id: string }> };
    expect(afterGet.content).toContain("Migrate billing jobs last");
    expect(afterGet.comments.map((c) => c.id)).toEqual(["An1"]);

    // > 1 MB content -> content_too_large
    const tooBig = await ctx.app.request("/api/agents.conversations.setCanvasContent", {
      method: "POST",
      headers: botHeaders(botToken),
      body: JSON.stringify({
        channel: created.channel_id,
        canvas_id: "F_PLAN_1",
        content: "x".repeat(1_000_001),
      }),
    });
    expect(await tooBig.json()).toEqual({ ok: false, error: "content_too_large" });
  });

  it("renders code channels, escaped HTML/diff views, agent sessions, and streams in the Agents inspector tab", async () => {
    const ctx = createSlackTestApp();
    const botToken = "xoxb-inspect-bot";
    seedFromConfig(ctx.store, slackTestBaseUrl, {
      oauth_apps: [
        {
          app_id: "A_INSP",
          client_id: "c-insp",
          client_secret: "s-insp",
          name: "Inspector Bot",
          redirect_uris: ["http://localhost:3000/cb"],
          scopes: ["code_channels:manage", "chat:write"],
          bot_id: "B_INSP",
          bot_user_id: "U_INSP_BOT",
          bot_name: "insp-bot",
          features: {
            code_channels: { enabled: true, slash_command_url: "https://insp.example/cmd" },
          },
        },
      ],
      tokens: [
        {
          token: botToken,
          type: "bot",
          user_id: "U_INSP_BOT",
          bot_id: "B_INSP",
          bot_user_id: "U_INSP_BOT",
          app_id: "A_INSP",
          scopes: ["code_channels:manage", "chat:write"],
        },
      ],
    });

    const created = (await (
      await ctx.app.request("/api/agents.conversations.create", {
        method: "POST",
        headers: botHeaders(botToken),
        body: JSON.stringify({ name: "Inspect me" }),
      })
    ).json()) as { channel_id: string };

    await ctx.app.request("/api/agents.conversations.setProperties", {
      method: "POST",
      headers: botHeaders(botToken),
      body: JSON.stringify({
        channel_id: created.channel_id,
        code_channel: {
          pr_status: "open",
          context_bar_items: [{ key: "repo", label: "org/app", icon: "folder" }],
        },
      }),
    });
    await ctx.app.request("/api/agents.conversations.setCommands", {
      method: "POST",
      headers: botHeaders(botToken),
      body: JSON.stringify({
        channel_id: created.channel_id,
        commands: [{ name: "run-tests", description: "Run suite" }],
      }),
    });
    await ctx.app.request("/api/agents.conversations.setView", {
      method: "POST",
      headers: botHeaders(botToken),
      body: JSON.stringify({
        channel_id: created.channel_id,
        type: "diff",
        content: "diff --git a/x.ts b/x.ts\n+const ok = true;\n",
      }),
    });
    await ctx.app.request("/api/agents.conversations.setView", {
      method: "POST",
      headers: botHeaders(botToken),
      body: JSON.stringify({
        channel_id: created.channel_id,
        type: "html",
        view_key: "xss.html",
        content: "<script>alert('xss')</script>",
      }),
    });
    await ctx.app.request("/api/chat.startStream", {
      method: "POST",
      headers: botHeaders(botToken),
      body: JSON.stringify({
        channel: created.channel_id,
        chunks: [
          { type: "task_update", id: "t1", title: "Compile", status: "in_progress" },
          { type: "markdown_text", text: "Streaming output" },
        ],
      }),
    });

    const html = await (await ctx.app.request("/?tab=agents")).text();
    expect(html).toContain(created.channel_id);
    expect(html).toContain("org/app");
    expect(html).toContain("/run-tests");
    expect(html).toContain("Streaming output");
    expect(html).toContain("Compile [in_progress]");
    expect(html).toContain("diff --git a/x.ts b/x.ts");
    // HTML view source must be escaped, never rendered raw
    expect(html).not.toContain("<script>alert('xss')</script>");
    expect(html).toContain("&lt;script&gt;alert('xss')&lt;/script&gt;");
    expect(getSlackStore(ctx.store).streams.all()).toHaveLength(1);
  });
});
