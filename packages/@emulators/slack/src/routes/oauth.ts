import { createHash, createSign, generateKeyPairSync, randomBytes } from "crypto";
import type { KeyObject } from "crypto";
import type { RouteContext } from "@emulators/core";
import {
  escapeHtml,
  renderCardPage,
  renderErrorPage,
  renderUserButton,
  callbackRegistrationError,
  matchesRedirectUri,
  constantTimeSecretEqual,
  bodyStr,
  debug,
} from "@emulators/core";
import { getSlackStore } from "../store.js";
import {
  generateSlackId,
  getSlackAuthUser,
  hasSlackScope,
  isSlackStrictScopes,
  parseSlackBody,
  requireSlackScopes,
  slackError,
  slackOk,
} from "../helpers.js";
import { isSlackBotToken, slackRequestToken } from "../tokens.js";
import type { SlackBot, SlackInstallation, SlackOAuthApp, SlackUser } from "../entities.js";
import type { SlackStore } from "../store.js";

type PendingCode = {
  flow: "oauth_v2" | "openid";
  userId: string;
  scope: string;
  userScope: string;
  redirectUri: string;
  clientId: string;
  nonce?: string;
  codeChallenge?: string;
  codeChallengeMethod?: string;
  created_at: number;
};

const OPENID_KEY_ID = "emulate-slack-oidc-1";
let cachedOidcKeys: { privateKey: KeyObject; publicJwk: Record<string, unknown> } | undefined;

function getOidcKeyPair(): { privateKey: KeyObject; publicJwk: Record<string, unknown> } {
  if (!cachedOidcKeys) {
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const jwk = publicKey.export({ format: "jwk" }) as Record<string, unknown>;
    cachedOidcKeys = {
      privateKey,
      publicJwk: { ...jwk, kid: OPENID_KEY_ID, use: "sig", alg: "RS256" },
    };
  }
  return cachedOidcKeys;
}

function signOidcIdToken(payload: Record<string, unknown>): string {
  const { privateKey } = getOidcKeyPair();
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT", kid: OPENID_KEY_ID })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signingInput = `${header}.${body}`;
  const signature = createSign("RSA-SHA256").update(signingInput).end().sign(privateKey).toString("base64url");
  return `${signingInput}.${signature}`;
}

function computeAtHash(accessToken: string): string {
  const digest = createHash("sha256").update(accessToken, "ascii").digest();
  return digest.subarray(0, digest.length / 2).toString("base64url");
}

function verifyPkceVerifier(verifier: string, challenge: string, method: string | undefined): boolean {
  if (!verifier) return false;
  if (!method || method === "plain") return verifier === challenge;
  if (method === "S256") {
    const computed = createHash("sha256").update(verifier, "ascii").digest("base64url");
    return computed === challenge;
  }
  return false;
}

const PENDING_CODE_TTL_MS = 10 * 60 * 1000;
const SERVICE_LABEL = "Slack";

function getPendingCodes(store: import("@emulators/core").Store): Map<string, PendingCode> {
  let map = store.getData<Map<string, PendingCode>>("slack.oauth.pendingCodes");
  if (!map) {
    map = new Map();
    store.setData("slack.oauth.pendingCodes", map);
  }
  return map;
}

function isPendingCodeExpired(p: PendingCode): boolean {
  return Date.now() - p.created_at > PENDING_CODE_TTL_MS;
}

export function oauthRoutes({ app, store, baseUrl, tokenMap }: RouteContext): void {
  const ss = () => getSlackStore(store);

  // OpenID Connect discovery document for Sign in with Slack
  app.get("/.well-known/openid-configuration", (c) => {
    const issuer = baseUrl.replace(/\/+$/, "");
    return c.json({
      issuer,
      authorization_endpoint: `${issuer}/openid/connect/authorize`,
      token_endpoint: `${issuer}/api/openid.connect.token`,
      userinfo_endpoint: `${issuer}/api/openid.connect.userInfo`,
      jwks_uri: `${issuer}/openid/connect/keys`,
      scopes_supported: ["openid", "profile", "email"],
      response_types_supported: ["code"],
      response_modes_supported: ["form_post"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      subject_types_supported: ["public"],
      id_token_signing_alg_values_supported: ["RS256"],
      claims_supported: ["sub", "auth_time", "iss"],
      claims_parameter_supported: false,
      request_parameter_supported: false,
      request_uri_parameter_supported: true,
      token_endpoint_auth_methods_supported: ["client_secret_post", "client_secret_basic"],
    });
  });

  // OpenID Connect JWKS endpoint
  app.get("/openid/connect/keys", (c) => {
    return c.json({ keys: [getOidcKeyPair().publicJwk] });
  });

  // Sign in with Slack OpenID Connect authorization page
  app.get("/openid/connect/authorize", (c) => {
    const client_id = c.req.query("client_id") ?? "";
    const redirect_uri = c.req.query("redirect_uri") ?? "";
    const scope = c.req.query("scope") ?? "openid";
    const state = c.req.query("state") ?? "";
    const nonce = c.req.query("nonce") ?? "";
    const code_challenge = c.req.query("code_challenge") ?? "";
    const code_challenge_method = c.req.query("code_challenge_method") ?? "";

    const appsConfigured = ss().oauthApps.all().length > 0;
    let appName = "";
    if (appsConfigured) {
      const oauthApp = ss().oauthApps.findOneBy("client_id", client_id);
      if (!oauthApp) {
        return c.html(
          renderErrorPage("Application not found", `The client_id '${client_id}' is not registered.`, SERVICE_LABEL),
          400,
        );
      }
      if (redirect_uri && !matchesRedirectUri(redirect_uri, oauthApp.redirect_uris)) {
        return c.html(
          renderErrorPage(
            "Redirect URI mismatch",
            "The redirect_uri is not registered for this application.",
            SERVICE_LABEL,
          ),
          400,
        );
      }
      appName = oauthApp.name;
    }

    const subtitleText = appName
      ? `Sign in to <strong>${escapeHtml(appName)}</strong> with your Slack profile.`
      : "Choose a Slack user to sign in.";

    const users = ss()
      .users.all()
      .filter((u) => !u.deleted && !u.is_bot);
    const userButtons = users
      .map((user) =>
        renderUserButton({
          letter: (user.name[0] ?? "?").toUpperCase(),
          login: user.name,
          name: user.real_name,
          email: user.email,
          formAction: "/openid/connect/authorize/callback",
          hiddenFields: {
            user_id: user.user_id,
            redirect_uri,
            scope,
            state,
            nonce,
            client_id,
            code_challenge,
            code_challenge_method,
          },
        }),
      )
      .join("\n");

    const body = users.length === 0 ? '<p class="empty">No users in the emulator store.</p>' : userButtons;
    return c.html(renderCardPage("Sign in with Slack", subtitleText, body, SERVICE_LABEL));
  });

  // Sign in with Slack OpenID Connect authorization callback
  app.post("/openid/connect/authorize/callback", async (c) => {
    const body = await c.req.parseBody();
    const userId = bodyStr(body.user_id);
    const redirect_uri = bodyStr(body.redirect_uri);
    const scope = bodyStr(body.scope) || "openid";
    const state = bodyStr(body.state);
    const nonce = bodyStr(body.nonce);
    const client_id = bodyStr(body.client_id);
    const codeChallenge = bodyStr(body.code_challenge);
    const codeChallengeMethod = bodyStr(body.code_challenge_method);

    const rejection = callbackRegistrationError(client_id, redirect_uri, ss().oauthApps.all());
    if (rejection) return c.html(renderErrorPage(rejection.title, rejection.message, SERVICE_LABEL), 400);

    const code = randomBytes(20).toString("hex");
    getPendingCodes(store).set(code, {
      flow: "openid",
      userId,
      scope,
      userScope: scope,
      redirectUri: redirect_uri,
      clientId: client_id,
      ...(nonce ? { nonce } : {}),
      ...(codeChallenge ? { codeChallenge } : {}),
      ...(codeChallengeMethod ? { codeChallengeMethod } : {}),
      created_at: Date.now(),
    });

    const url = new URL(redirect_uri);
    url.searchParams.set("code", code);
    if (state) url.searchParams.set("state", state);

    return c.redirect(url.toString(), 302);
  });

  // Authorization page - renders the consent UI
  app.get("/oauth/v2/authorize", (c) => {
    const client_id = c.req.query("client_id") ?? "";
    const redirect_uri = c.req.query("redirect_uri") ?? "";
    const scope = c.req.query("scope") ?? "";
    const user_scope = c.req.query("user_scope") ?? "";
    const state = c.req.query("state") ?? "";

    const appsConfigured = ss().oauthApps.all().length > 0;
    let appName = "";
    if (appsConfigured) {
      const oauthApp = ss().oauthApps.findOneBy("client_id", client_id);
      if (!oauthApp) {
        return c.html(
          renderErrorPage("Application not found", `The client_id '${client_id}' is not registered.`, SERVICE_LABEL),
          400,
        );
      }
      if (redirect_uri && !matchesRedirectUri(redirect_uri, oauthApp.redirect_uris)) {
        return c.html(
          renderErrorPage(
            "Redirect URI mismatch",
            "The redirect_uri is not registered for this application.",
            SERVICE_LABEL,
          ),
          400,
        );
      }
      appName = oauthApp.name;
    }

    const subtitleText = appName
      ? `Authorize <strong>${escapeHtml(appName)}</strong> to access your Slack workspace.`
      : "Choose a user to authorize.";

    const users = ss()
      .users.all()
      .filter((u) => !u.deleted && !u.is_bot);
    const userButtons = users
      .map((user) => {
        return renderUserButton({
          letter: (user.name[0] ?? "?").toUpperCase(),
          login: user.name,
          name: user.real_name,
          email: user.email,
          formAction: "/oauth/v2/authorize/callback",
          hiddenFields: {
            user_id: user.user_id,
            redirect_uri,
            scope,
            user_scope,
            state,
            client_id,
          },
        });
      })
      .join("\n");

    const body = users.length === 0 ? '<p class="empty">No users in the emulator store.</p>' : userButtons;

    return c.html(renderCardPage("Sign in to Slack", subtitleText, body, SERVICE_LABEL));
  });

  // Authorization callback
  app.post("/oauth/v2/authorize/callback", async (c) => {
    const body = await c.req.parseBody();
    const userId = bodyStr(body.user_id);
    const redirect_uri = bodyStr(body.redirect_uri);
    const scope = bodyStr(body.scope);
    const userScope = bodyStr(body.user_scope);
    const state = bodyStr(body.state);
    const client_id = bodyStr(body.client_id);

    const rejection = callbackRegistrationError(client_id, redirect_uri, ss().oauthApps.all());
    if (rejection) return c.html(renderErrorPage(rejection.title, rejection.message, SERVICE_LABEL), 400);

    const code = randomBytes(20).toString("hex");

    getPendingCodes(store).set(code, {
      flow: "oauth_v2",
      userId,
      scope,
      userScope,
      redirectUri: redirect_uri,
      clientId: client_id,
      created_at: Date.now(),
    });

    debug("slack.oauth", `[Slack callback] code=${code.slice(0, 8)}... user=${userId}`);

    const url = new URL(redirect_uri);
    url.searchParams.set("code", code);
    if (state) url.searchParams.set("state", state);

    return c.redirect(url.toString(), 302);
  });

  // oauth.v2.access - token exchange
  app.post("/api/oauth.v2.access", async (c) => {
    const body = await parseSlackBody(c);

    const code = typeof body.code === "string" ? body.code : "";
    const basicAuth = parseBasicAuth(c.req.header("Authorization"));
    const client_id = typeof body.client_id === "string" ? body.client_id : (basicAuth?.clientId ?? "");
    const client_secret = typeof body.client_secret === "string" ? body.client_secret : (basicAuth?.clientSecret ?? "");
    const redirect_uri = typeof body.redirect_uri === "string" ? body.redirect_uri : "";

    const appsConfigured = ss().oauthApps.all().length > 0;
    let oauthApp: SlackOAuthApp | undefined;
    if (appsConfigured) {
      oauthApp = ss().oauthApps.findOneBy("client_id", client_id);
      if (!oauthApp) {
        return c.json({ ok: false, error: "invalid_client_id" });
      }
      if (!constantTimeSecretEqual(client_secret, oauthApp.client_secret)) {
        return c.json({ ok: false, error: "invalid_client_id" });
      }
    }

    const pendingMap = getPendingCodes(store);
    const pending = pendingMap.get(code);
    if (!pending) {
      return c.json({ ok: false, error: "invalid_code" });
    }
    if (isPendingCodeExpired(pending)) {
      pendingMap.delete(code);
      return c.json({ ok: false, error: "invalid_code" });
    }

    pendingMap.delete(code);

    if (client_id && pending.clientId && client_id !== pending.clientId) {
      return c.json({ ok: false, error: "invalid_client_id" });
    }
    if (redirect_uri && pending.redirectUri && redirect_uri !== pending.redirectUri) {
      return c.json({ ok: false, error: "bad_redirect_uri" });
    }

    const user = ss().users.findOneBy("user_id", pending.userId);
    if (!user) {
      return c.json({ ok: false, error: "invalid_code" });
    }

    const accessToken = "xoxb-" + randomBytes(20).toString("base64url");
    const userAccessToken = "xoxp-" + randomBytes(20).toString("base64url");
    const team = ss().teams.all()[0];
    const teamId = team?.team_id ?? "T000000001";
    const appId = ensureOAuthAppId(ss(), oauthApp, client_id || pending.clientId);
    const requestedScopes = normalizeScopes(pending.scope, oauthApp?.scopes ?? ["chat:write", "channels:read"]);
    const userScopes = pending.userScope ? normalizeScopes(pending.userScope, []) : [];
    const bot = ensureBotForApp(ss(), oauthApp, appId, teamId);
    const installation = upsertInstallation(ss(), {
      appId,
      clientId: client_id || pending.clientId,
      teamId,
      appName: oauthApp?.name ?? "Slack App",
      installerUserId: user.user_id,
      bot,
      scopes: requestedScopes,
      userScopes,
    });

    ss().tokens.insert({
      token: accessToken,
      token_type: "bot",
      team_id: teamId,
      user_id: bot.user.user_id,
      scopes: requestedScopes,
      app_id: appId,
      client_id: client_id || pending.clientId,
      installation_id: installation.installation_id,
      bot_id: bot.bot.bot_id,
      bot_user_id: bot.user.user_id,
      authed_user_id: user.user_id,
    });

    if (tokenMap) {
      tokenMap.set(accessToken, { login: bot.user.user_id, id: bot.user.id, scopes: requestedScopes });
    }

    if (userScopes.length > 0) {
      ss().tokens.insert({
        token: userAccessToken,
        token_type: "user",
        team_id: teamId,
        user_id: user.user_id,
        scopes: userScopes,
        app_id: appId,
        client_id: client_id || pending.clientId,
        installation_id: installation.installation_id,
        bot_id: bot.bot.bot_id,
        bot_user_id: bot.user.user_id,
        authed_user_id: user.user_id,
      });
      tokenMap?.set(userAccessToken, { login: user.user_id, id: user.id, scopes: userScopes });
    }

    debug("slack.oauth", `[Slack token] issued token for ${oauthApp?.name ?? "Slack App"} as ${bot.user.name}`);

    return c.json({
      ok: true,
      access_token: accessToken,
      token_type: "bot",
      scope: requestedScopes.join(","),
      bot_user_id: bot.user.user_id,
      app_id: appId,
      team: {
        id: teamId,
        name: team?.name ?? "Emulate",
      },
      enterprise: null,
      is_enterprise_install: false,
      authed_user: {
        id: user.user_id,
        ...(userScopes.length > 0
          ? { scope: userScopes.join(","), access_token: userAccessToken, token_type: "user" }
          : {}),
      },
    });
  });

  // openid.connect.token - Sign in with Slack token exchange
  app.post("/api/openid.connect.token", async (c) => {
    const body = await parseSlackBody(c);

    const grantType = typeof body.grant_type === "string" && body.grant_type ? body.grant_type : "authorization_code";
    if (grantType !== "authorization_code" && grantType !== "refresh_token") {
      return c.json({ ok: false, error: "unsupported_grant_type" });
    }

    const code = typeof body.code === "string" ? body.code : "";
    const basicAuth = parseBasicAuth(c.req.header("Authorization"));
    const client_id = typeof body.client_id === "string" ? body.client_id : (basicAuth?.clientId ?? "");
    const client_secret = typeof body.client_secret === "string" ? body.client_secret : (basicAuth?.clientSecret ?? "");
    const redirect_uri = typeof body.redirect_uri === "string" ? body.redirect_uri : "";
    const codeVerifier = typeof body.code_verifier === "string" ? body.code_verifier : "";

    const appsConfigured = ss().oauthApps.all().length > 0;
    let oauthApp: SlackOAuthApp | undefined;
    if (appsConfigured) {
      oauthApp = ss().oauthApps.findOneBy("client_id", client_id);
      if (!oauthApp) return c.json({ ok: false, error: "invalid_client_id" });
      if (!constantTimeSecretEqual(client_secret, oauthApp.client_secret)) {
        return c.json({ ok: false, error: "bad_client_secret" });
      }
    }

    if (grantType === "refresh_token") {
      const refreshToken = typeof body.refresh_token === "string" ? body.refresh_token : "";
      if (!refreshToken) return c.json({ ok: false, error: "invalid_refresh_token" });
      const existing = ss().tokens.findOneBy("token", refreshToken);
      if (!existing || existing.token_type !== "user") {
        return c.json({ ok: false, error: "invalid_refresh_token" });
      }
      const user = ss().users.findOneBy("user_id", existing.user_id);
      if (!user) return c.json({ ok: false, error: "invalid_refresh_token" });
      const nextAccessToken = "xoxp-" + randomBytes(20).toString("base64url");
      ss().tokens.insert({
        token: nextAccessToken,
        token_type: "user",
        team_id: existing.team_id,
        user_id: user.user_id,
        scopes: existing.scopes,
        app_id: existing.app_id,
        client_id: existing.client_id,
        authed_user_id: user.user_id,
      });
      tokenMap?.set(nextAccessToken, { login: user.user_id, id: user.id, scopes: existing.scopes });
      const idToken = buildOidcIdToken(
        baseUrl,
        ss(),
        user,
        client_id || existing.client_id || "",
        existing.scopes,
        nextAccessToken,
      );
      return c.json({
        ok: true,
        access_token: nextAccessToken,
        token_type: "Bearer",
        id_token: idToken,
      });
    }

    const pendingMap = getPendingCodes(store);
    const pending = pendingMap.get(code);
    if (!pending) return c.json({ ok: false, error: "invalid_code" });
    if (isPendingCodeExpired(pending)) {
      pendingMap.delete(code);
      return c.json({ ok: false, error: "invalid_code" });
    }
    if (pending.flow !== "openid") {
      return c.json({ ok: false, error: "oauth_authorization_url_mismatch" });
    }
    if (client_id && pending.clientId && client_id !== pending.clientId) {
      return c.json({ ok: false, error: "invalid_client_id" });
    }
    if (redirect_uri && pending.redirectUri && redirect_uri !== pending.redirectUri) {
      return c.json({ ok: false, error: "bad_redirect_uri" });
    }
    if (
      pending.codeChallenge &&
      !verifyPkceVerifier(codeVerifier, pending.codeChallenge, pending.codeChallengeMethod)
    ) {
      return c.json({ ok: false, error: "invalid_grant" });
    }

    pendingMap.delete(code);

    const user = ss().users.findOneBy("user_id", pending.userId);
    if (!user) return c.json({ ok: false, error: "invalid_code" });

    const grantedScopes = normalizeScopes(pending.scope, ["openid"]);
    if (!grantedScopes.includes("openid")) grantedScopes.unshift("openid");

    const team = ss().teams.all()[0];
    const teamId = user.team_id || team?.team_id || "T000000001";
    const appId = ensureOAuthAppId(ss(), oauthApp, client_id || pending.clientId);
    const accessToken = "xoxp-" + randomBytes(20).toString("base64url");

    ss().tokens.insert({
      token: accessToken,
      token_type: "user",
      team_id: teamId,
      user_id: user.user_id,
      scopes: grantedScopes,
      app_id: appId,
      client_id: client_id || pending.clientId,
      authed_user_id: user.user_id,
    });
    tokenMap?.set(accessToken, { login: user.user_id, id: user.id, scopes: grantedScopes });

    const idToken = buildOidcIdToken(
      baseUrl,
      ss(),
      user,
      client_id || pending.clientId,
      grantedScopes,
      accessToken,
      pending.nonce,
    );

    return c.json({
      ok: true,
      access_token: accessToken,
      token_type: "Bearer",
      id_token: idToken,
    });
  });

  // openid.connect.userInfo - Sign in with Slack identity endpoint
  app.post("/api/openid.connect.userInfo", async (c) => {
    const authUser = c.get("authUser");
    if (!authUser) return slackError(c, "not_authed");

    const token = await slackRequestToken(c);
    if (isSlackBotToken(store, token)) {
      return slackError(c, "not_allowed_token_type");
    }

    const scopeError = requireSlackScopes(c, store, ["openid"]);
    if (scopeError) return scopeError;

    const user = getSlackAuthUser(store, authUser);
    if (!user || user.deleted) return slackError(c, "invalid_auth");

    const team = ss().teams.findOneBy("team_id", user.team_id) ?? ss().teams.all()[0];
    const teamId = user.team_id || team?.team_id || "T000000001";
    const strict = isSlackStrictScopes(store);
    const includeEmail = !strict || hasSlackScope(c, "email");
    const includeProfile = !strict || hasSlackScope(c, "profile");
    const { givenName, familyName } = splitUserName(user);

    return slackOk(c, {
      sub: user.user_id,
      "https://slack.com/user_id": user.user_id,
      "https://slack.com/team_id": teamId,
      ...(includeEmail
        ? {
            email: user.email,
            email_verified: true,
            date_email_verified: Math.floor(new Date(user.created_at).getTime() / 1000),
          }
        : {}),
      ...(includeProfile
        ? {
            name: user.real_name || user.name,
            picture: user.profile.image_192 || user.profile.image_48 || "",
            given_name: givenName,
            family_name: familyName,
            locale: "en-US",
            "https://slack.com/team_name": team?.name ?? "Emulate",
            "https://slack.com/team_domain": team?.domain ?? "emulate",
            "https://slack.com/user_image_24": user.profile.image_24 ?? "",
            "https://slack.com/user_image_32": user.profile.image_32 ?? "",
            "https://slack.com/user_image_48": user.profile.image_48 ?? "",
            "https://slack.com/user_image_72": user.profile.image_72 ?? "",
            "https://slack.com/user_image_192": user.profile.image_192 ?? "",
            "https://slack.com/user_image_512": user.profile.image_512 ?? "",
            "https://slack.com/team_image_34": "",
            "https://slack.com/team_image_44": "",
            "https://slack.com/team_image_68": "",
            "https://slack.com/team_image_88": "",
            "https://slack.com/team_image_102": "",
            "https://slack.com/team_image_132": "",
            "https://slack.com/team_image_230": "",
            "https://slack.com/team_image_default": true,
          }
        : {}),
    });
  });
}

function splitUserName(user: SlackUser): { givenName: string; familyName: string } {
  if (user.profile.first_name || user.profile.last_name) {
    return {
      givenName: user.profile.first_name ?? "",
      familyName: user.profile.last_name ?? "",
    };
  }
  const parts = (user.real_name || user.name).trim().split(/\s+/);
  return {
    givenName: parts[0] ?? "",
    familyName: parts.slice(1).join(" "),
  };
}

function buildOidcIdToken(
  baseUrl: string,
  ss: SlackStore,
  user: SlackUser,
  clientId: string,
  scopes: string[],
  accessToken: string,
  nonce?: string,
): string {
  const now = Math.floor(Date.now() / 1000);
  const team = ss.teams.findOneBy("team_id", user.team_id) ?? ss.teams.all()[0];
  const teamId = user.team_id || team?.team_id || "T000000001";
  const scopeSet = new Set(scopes);
  const { givenName, familyName } = splitUserName(user);

  return signOidcIdToken({
    iss: baseUrl.replace(/\/+$/, ""),
    sub: user.user_id,
    aud: clientId,
    exp: now + 3600,
    iat: now,
    auth_time: now,
    ...(nonce ? { nonce } : {}),
    at_hash: computeAtHash(accessToken),
    "https://slack.com/team_id": teamId,
    "https://slack.com/user_id": user.user_id,
    ...(scopeSet.has("email")
      ? {
          email: user.email,
          email_verified: true,
          date_email_verified: Math.floor(new Date(user.created_at).getTime() / 1000),
        }
      : {}),
    ...(scopeSet.has("profile")
      ? {
          locale: "en-US",
          name: user.real_name || user.name,
          given_name: givenName,
          family_name: familyName,
          picture: user.profile.image_192 || user.profile.image_48 || "",
          "https://slack.com/user_image_24": user.profile.image_24 ?? "",
          "https://slack.com/user_image_32": user.profile.image_32 ?? "",
          "https://slack.com/user_image_48": user.profile.image_48 ?? "",
          "https://slack.com/user_image_72": user.profile.image_72 ?? "",
          "https://slack.com/user_image_192": user.profile.image_192 ?? "",
          "https://slack.com/user_image_512": user.profile.image_512 ?? "",
          "https://slack.com/team_image_34": "",
          "https://slack.com/team_image_44": "",
          "https://slack.com/team_image_68": "",
          "https://slack.com/team_image_88": "",
          "https://slack.com/team_image_102": "",
          "https://slack.com/team_image_132": "",
          "https://slack.com/team_image_230": "",
          "https://slack.com/team_image_default": true,
        }
      : {}),
  });
}

function parseBasicAuth(value: string | undefined): { clientId: string; clientSecret: string } | undefined {
  if (!value?.startsWith("Basic ")) return undefined;
  try {
    const decoded = Buffer.from(value.slice("Basic ".length), "base64").toString("utf8");
    const separator = decoded.indexOf(":");
    if (separator < 0) return undefined;
    return {
      clientId: decoded.slice(0, separator),
      clientSecret: decoded.slice(separator + 1),
    };
  } catch {
    return undefined;
  }
}

function ensureOAuthAppId(ss: SlackStore, oauthApp: SlackOAuthApp | undefined, fallback: string): string {
  if (!oauthApp) return fallback || generateSlackId("A");
  if (oauthApp.app_id) return oauthApp.app_id;

  const appId = generateSlackId("A");
  ss.oauthApps.update(oauthApp.id, { app_id: appId });
  return appId;
}

function ensureBotForApp(
  ss: SlackStore,
  oauthApp: SlackOAuthApp | undefined,
  appId: string,
  teamId: string,
): { bot: SlackBot; user: SlackUser } {
  const botId = oauthApp?.bot_id ?? generateSlackId("B");
  const botUserId = oauthApp?.bot_user_id ?? generateSlackId("U");
  const botName = oauthApp?.bot_name ?? slugifyBotName(oauthApp?.name ?? "Slack App");

  if (oauthApp && (!oauthApp.bot_id || !oauthApp.bot_user_id || !oauthApp.bot_name)) {
    ss.oauthApps.update(oauthApp.id, {
      bot_id: botId,
      bot_user_id: botUserId,
      bot_name: botName,
    });
  }

  const existingBot = ss.bots.findOneBy("bot_id", botId);
  const bot =
    existingBot ??
    ss.bots.insert({
      bot_id: botId,
      app_id: appId,
      user_id: botUserId,
      name: botName,
      deleted: false,
      icons: { image_48: "" },
    });

  // Installing again reactivates a bot user that auth.revoke deactivated.
  if (existingBot && (existingBot.app_id !== appId || existingBot.user_id !== botUserId || existingBot.deleted)) {
    ss.bots.update(existingBot.id, { app_id: appId, user_id: botUserId, deleted: false });
  }

  const existingUser = ss.users.findOneBy("user_id", botUserId);
  const user =
    (existingUser?.deleted ? ss.users.update(existingUser.id, { deleted: false }) : existingUser) ??
    ss.users.insert({
      user_id: botUserId,
      team_id: teamId,
      name: botName,
      real_name: oauthApp?.name ?? botName,
      email: `${botName}@bots.emulate.dev`,
      is_admin: false,
      is_bot: true,
      deleted: false,
      profile: {
        display_name: botName,
        real_name: oauthApp?.name ?? botName,
        email: `${botName}@bots.emulate.dev`,
        image_48: "",
        image_192: "",
        real_name_normalized: oauthApp?.name ?? botName,
        display_name_normalized: botName,
        status_text: "",
        status_emoji: "",
        status_emoji_display_info: [],
        status_expiration: 0,
      },
      presence: "active",
      manual_presence: "auto",
      connection_count: 1,
      last_activity: Math.floor(Date.now() / 1000),
    });

  return {
    bot: ss.bots.findOneBy("bot_id", bot.bot_id) ?? bot,
    user,
  };
}

function upsertInstallation(
  ss: SlackStore,
  input: {
    appId: string;
    clientId: string;
    teamId: string;
    appName: string;
    installerUserId: string;
    bot: { bot: SlackBot; user: SlackUser };
    scopes: string[];
    userScopes: string[];
  },
): SlackInstallation {
  const existing = ss.installations.all().find((item) => item.app_id === input.appId && item.team_id === input.teamId);
  const data = {
    app_id: input.appId,
    client_id: input.clientId,
    team_id: input.teamId,
    app_name: input.appName,
    installer_user_id: input.installerUserId,
    bot_id: input.bot.bot.bot_id,
    bot_user_id: input.bot.user.user_id,
    scopes: input.scopes,
    user_scopes: input.userScopes,
  };

  if (existing) {
    return ss.installations.update(existing.id, data)!;
  }

  return ss.installations.insert({
    installation_id: generateSlackId("I"),
    ...data,
  });
}

function normalizeScopes(value: string | undefined, fallback: string[]): string[] {
  if (!value) return [...fallback];
  return value
    .split(/[,\s]+/)
    .map((scope) => scope.trim())
    .filter(Boolean);
}

function slugifyBotName(value: string): string {
  const slug = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "slack-app";
}
