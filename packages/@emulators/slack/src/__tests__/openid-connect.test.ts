import { createHash, createPublicKey, createVerify, type JsonWebKey } from "node:crypto";
import { describe, expect, it } from "vitest";
import { getSlackStore, seedFromConfig } from "../index.js";
import { createSlackTestApp, slackTestBaseUrl } from "./helpers.js";

describe("Sign in with Slack (OpenID Connect)", () => {
  it("supports discovery, JWKS, authorize flow with PKCE and nonce, RS256 id_token verification, and userInfo", async () => {
    const ctx = createSlackTestApp();
    seedFromConfig(ctx.store, slackTestBaseUrl, {
      strict_scopes: true,
      users: [{ name: "alice", real_name: "Alice Smith", email: "alice@example.com" }],
      oauth_apps: [
        {
          app_id: "A_SIWS",
          client_id: "siws-client-id",
          client_secret: "siws-client-secret",
          name: "Trevize Sign In",
          redirect_uris: ["http://localhost:3000/auth/slack/callback"],
        },
      ],
    });
    const ss = getSlackStore(ctx.store);
    const alice = ss.users.findOneBy("name", "alice")!;

    // 1. OpenID configuration discovery
    const configRes = await ctx.app.request("/.well-known/openid-configuration");
    expect(configRes.status).toBe(200);
    const config = (await configRes.json()) as Record<string, unknown>;
    expect(config.issuer).toBe(slackTestBaseUrl);
    expect(config.authorization_endpoint).toBe(`${slackTestBaseUrl}/openid/connect/authorize`);
    expect(config.token_endpoint).toBe(`${slackTestBaseUrl}/api/openid.connect.token`);
    expect(config.userinfo_endpoint).toBe(`${slackTestBaseUrl}/api/openid.connect.userInfo`);
    expect(config.jwks_uri).toBe(`${slackTestBaseUrl}/openid/connect/keys`);

    // 2. Authorize page renders user picker
    const verifier = "pkce-test-verifier-1234567890";
    const challenge = createHash("sha256").update(verifier, "ascii").digest("base64url");
    const authPageRes = await ctx.app.request(
      `/openid/connect/authorize?response_type=code&scope=openid%20email%20profile&client_id=siws-client-id&redirect_uri=${encodeURIComponent("http://localhost:3000/auth/slack/callback")}&state=xyz&nonce=nonce-42&code_challenge=${challenge}&code_challenge_method=S256`,
    );
    expect(authPageRes.status).toBe(200);
    const authHtml = await authPageRes.text();
    expect(authHtml).toContain("Sign in with Slack");
    expect(authHtml).toContain("alice");

    // 3. Submit authorize callback
    const cbRes = await ctx.app.request("/openid/connect/authorize/callback", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        user_id: alice.user_id,
        redirect_uri: "http://localhost:3000/auth/slack/callback",
        scope: "openid email profile",
        state: "xyz",
        nonce: "nonce-42",
        client_id: "siws-client-id",
        code_challenge: challenge,
        code_challenge_method: "S256",
      }).toString(),
    });
    expect(cbRes.status).toBe(302);
    const loc = new URL(cbRes.headers.get("Location")!);
    expect(loc.searchParams.get("state")).toBe("xyz");
    const code = loc.searchParams.get("code")!;
    expect(code).toBeTruthy();

    // 4. Wrong PKCE verifier fails with invalid_grant
    const wrongPkce = await ctx.app.request("/api/openid.connect.token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: "siws-client-id",
        client_secret: "siws-client-secret",
        code,
        redirect_uri: "http://localhost:3000/auth/slack/callback",
        code_verifier: "wrong-verifier",
      }).toString(),
    });
    expect(await wrongPkce.json()).toEqual({ ok: false, error: "invalid_grant" });

    // 5. Exchange code with HTTP Basic auth and valid PKCE verifier
    const basic = Buffer.from("siws-client-id:siws-client-secret").toString("base64");
    const tokenRes = await ctx.app.request("/api/openid.connect.token", {
      method: "POST",
      headers: {
        Authorization: `Basic ${basic}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        code,
        redirect_uri: "http://localhost:3000/auth/slack/callback",
        code_verifier: verifier,
      }).toString(),
    });
    const tokenBody = (await tokenRes.json()) as {
      ok: boolean;
      access_token: string;
      token_type: string;
      id_token: string;
    };
    expect(tokenBody.ok).toBe(true);
    expect(tokenBody.token_type).toBe("Bearer");
    expect(tokenBody.access_token).toMatch(/^xoxp-/);

    // 6. Verify RS256 id_token signature against JWKS endpoint
    const jwks = (await (await ctx.app.request("/openid/connect/keys")).json()) as {
      keys: Array<Record<string, unknown>>;
    };
    const [headerB64, payloadB64, sigB64] = tokenBody.id_token.split(".");
    const publicKey = createPublicKey({ key: jwks.keys[0] as unknown as JsonWebKey, format: "jwk" });
    const verified = createVerify("RSA-SHA256")
      .update(`${headerB64}.${payloadB64}`)
      .end()
      .verify(publicKey, Buffer.from(sigB64!, "base64url"));
    expect(verified).toBe(true);

    const claims = JSON.parse(Buffer.from(payloadB64!, "base64url").toString("utf8")) as Record<string, unknown>;
    expect(claims).toMatchObject({
      iss: slackTestBaseUrl,
      sub: alice.user_id,
      aud: "siws-client-id",
      nonce: "nonce-42",
      "https://slack.com/user_id": alice.user_id,
      "https://slack.com/team_id": "T000000001",
      email: "alice@example.com",
      email_verified: true,
      name: "Alice Smith",
      given_name: "Alice",
      family_name: "Smith",
    });

    // 7. Call openid.connect.userInfo with the issued user token
    const infoRes = await ctx.app.request("/api/openid.connect.userInfo", {
      method: "POST",
      headers: { Authorization: `Bearer ${tokenBody.access_token}` },
    });
    const info = (await infoRes.json()) as Record<string, unknown>;
    expect(info).toMatchObject({
      ok: true,
      sub: alice.user_id,
      "https://slack.com/user_id": alice.user_id,
      "https://slack.com/team_id": "T000000001",
      email: "alice@example.com",
      email_verified: true,
      name: "Alice Smith",
      given_name: "Alice",
      family_name: "Smith",
      "https://slack.com/team_name": "Emulate",
      "https://slack.com/team_domain": "emulate",
    });
  });

  it("rejects oauth v2 codes on openid.connect.token and bot tokens on openid.connect.userInfo", async () => {
    const ctx = createSlackTestApp();
    seedFromConfig(ctx.store, slackTestBaseUrl, {
      strict_scopes: true,
      oauth_apps: [
        {
          app_id: "A_MISMATCH",
          client_id: "m-client",
          client_secret: "m-secret",
          name: "Mismatch App",
          redirect_uris: ["http://localhost:3000/cb"],
        },
      ],
      tokens: [
        {
          token: "xoxb-not-user",
          type: "bot",
          user_id: "U000000001",
          scopes: ["openid"],
        },
        {
          token: "xoxp-no-openid",
          type: "user",
          user_id: "U000000001",
          scopes: ["chat:write"],
        },
      ],
    });

    // Code from /oauth/v2/authorize/callback rejected on openid.connect.token
    const cb = await ctx.app.request("/oauth/v2/authorize/callback", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        user_id: "U000000001",
        redirect_uri: "http://localhost:3000/cb",
        scope: "chat:write",
        client_id: "m-client",
      }).toString(),
    });
    const code = new URL(cb.headers.get("Location")!).searchParams.get("code")!;

    const mismatch = await ctx.app.request("/api/openid.connect.token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: "m-client",
        client_secret: "m-secret",
        code,
        redirect_uri: "http://localhost:3000/cb",
      }).toString(),
    });
    expect(await mismatch.json()).toEqual({ ok: false, error: "oauth_authorization_url_mismatch" });

    // Bot token rejected on openid.connect.userInfo
    const botRes = await ctx.app.request("/api/openid.connect.userInfo", {
      method: "POST",
      headers: { Authorization: "Bearer xoxb-not-user" },
    });
    expect(await botRes.json()).toEqual({ ok: false, error: "not_allowed_token_type" });

    // User token without openid scope rejected under strict_scopes
    const noScope = await ctx.app.request("/api/openid.connect.userInfo", {
      method: "POST",
      headers: { Authorization: "Bearer xoxp-no-openid" },
    });
    expect(await noScope.json()).toMatchObject({ ok: false, error: "missing_scope", needed: "openid" });
  });
});
