# @emulators/slack

Fully stateful Slack Web API emulation with channels, messages, threads, reactions, user profiles, presence, modern file uploads, pins, bookmarks, views, OAuth v2, and incoming webhooks. Chat writes preserve common rich message fields such as `blocks`, `attachments`, `metadata`, formatting flags, unfurl flags, and client message ids. Conversation writes update archive state, names, topics, purposes, membership, DMs, MPIMs, and read cursors. User writes update profile fields, status, custom fields, and deterministic active or away presence. File writes support the current external upload flow with local upload URLs, file share messages, reads, lists, downloads, and deletes. Pin and bookmark writes support channel message pins and link bookmarks. View writes support App Home publishing and modal stacks. OAuth installs create bot users and installation records. OAuth exchanges and explicit token seeds create scoped token records. Supported write state changes dispatch Slack `event_callback` payloads to configured webhook URLs.

Part of [emulate](https://github.com/vercel-labs/emulate) — local drop-in replacement services for CI and no-network sandboxes.

## Install

```bash
npm install @emulators/slack
```

## Endpoints

### Auth & Chat
- `POST /api/auth.test`: test authentication
- `POST /api/chat.postMessage`: post message with text or rich payload fields (supports threads via `thread_ts` and DM user IDs)
- `POST /api/chat.postEphemeral`: post ephemeral message outside channel history
- `POST /api/chat.update`: update message text and rich payload fields
- `POST /api/chat.delete`: delete message
- `GET /api/chat.getPermalink` / `POST /api/chat.getPermalink`: get message permalink
- `POST /api/chat.scheduleMessage`: schedule pending message
- `POST /api/chat.deleteScheduledMessage`: delete pending scheduled message
- `POST /api/chat.scheduledMessages.list`: list pending scheduled messages
- `POST /api/chat.meMessage`: `/me` message
- `POST /api/chat.startStream`: start a streaming message in a thread or top-level in a code channel
- `POST /api/chat.appendStream`: append `markdown_text` or `chunks` (`markdown_text`, `task_update`, `plan_update`, `blocks`) to an active stream
- `POST /api/chat.stopStream`: finalize a streaming message with optional trailing blocks, metadata, and `session_status`

`chat.postMessage`, `chat.postEphemeral`, `chat.update`, and `chat.scheduleMessage` accept `markdown_text` in place of `text`. The emulator stores the Markdown source as the message `text` and adds no blocks, since Slack doesn't document how it reads such a message back. Sending `markdown_text` with a non-empty `text` or with `blocks` returns `markdown_text_conflict`, and an empty `markdown_text` counts as no text. Slack's 12,000-character limit for `markdown_text` is enforced on streaming (`chat.startStream`, `chat.appendStream`, `chat.stopStream`), where exceeding 12,000 accumulated characters returns `msg_too_long`.

### Slack Code & Agent Sessions
- `POST /api/agents.conversations.create`: create a code channel (`properties.record_channel.record_type === "agent_channel"`), with `session_id` idempotency, `origin_link` inheritance, and app/user gating
- `POST /api/agents.conversations.setProperties`: set `code_channel.context_bar_items` (capped at 5 with `too_many_context_bar_items` warning), `code_channel.pr_status`, `code_channel.summary_message`, and `agent_resource`
- `POST /api/agents.conversations.setView`: create or update `html`, `diff` (Code tab or keyed), `block_kit`, `canvas`, `list`, and `pull_request` views (1 MB cap, 10 PR views, 10 other views, 15 channel tabs)
- `POST /api/agents.conversations.listViews`: list all attached `session_views` and legacy HTML `views`
- `POST /api/agents.conversations.removeView`: remove a view by `view_id` or `view_key`
- `POST /api/agents.conversations.setCommands`: register per-agent slash commands on a code channel (max 10 across all agents)
- `POST /api/agents.conversations.getCanvas`: read a code channel canvas as markdown with comment threads
- `POST /api/agents.conversations.setCanvasContent`: update canvas markdown while preserving anchored comments
- `POST /api/agents.conversations.archive`: archive a code channel and share an optional `summary_message_ts` back as a thread reply on the origin message
- `POST /api/agents.sessions.setStatus`: set session status (`active`, `processing`, `suspended`, `closed`) for code channels (without `thread_ts`) or thread sessions (with `thread_ts`), with a 1-hour `processing` timeout back to `active`
- `POST /api/agents.sessions.rename`: rename a session and, for code channels, rename the underlying channel

### Code Channel & Streaming Simulation Helpers
- `POST /_slack/simulate/message`: post a message in a channel as a specified user (triggers `message`, `message.session`, and `app_mention` events)
- `POST /_slack/simulate/session-stop`: simulate a user pressing the native Stop button (stops active streams, marks them `stopped_by_user`, and emits `agent_session_stopped` with `streaming_message_ts`)
- `POST /_slack/simulate/slash-command`: invoke a registered code channel slash command, delivering a signed `application/x-www-form-urlencoded` POST to `features.code_channels.slash_command_url` with a working `response_url` and `trigger_id`
- `POST /_slack/simulate/advance-time`: advance the emulator clock by `seconds` or `ms` to test the 1-hour `processing` fallback and 10-minute stream timeout without waiting (also exported programmatically as `advanceSlackClockMs`, `setSlackClockOffsetMs`, and `slackNowMs`)

### Conversations
- `POST /api/conversations.list` — list conversations (cursor pagination, `types`, `exclude_archived`)
- `POST /api/conversations.info` — get channel info
- `POST /api/conversations.create` — create channel
- `POST /api/conversations.archive` / `conversations.unarchive` — archive/restore channel
- `POST /api/conversations.rename` — rename channel
- `POST /api/conversations.setTopic` / `conversations.setPurpose` — update topic/purpose
- `POST /api/conversations.history` - channel history with rich message fields, bounded by `oldest` and `latest` (exclusive unless `inclusive` is set)
- `POST /api/conversations.replies` - thread replies with rich message fields, bounded by `oldest` and `latest` on the replies (the parent message is always returned)
- `POST /api/conversations.join` / `conversations.leave` — join/leave
- `POST /api/conversations.invite` / `conversations.kick` — manage membership
- `POST /api/conversations.open` / `conversations.close` — open/close DMs and MPIMs
- `POST /api/conversations.mark` — mark read cursor
- `POST /api/conversations.members` — list members

`conversations.history` and `conversations.replies` accept `oldest` and `latest` Slack timestamps. A message with either bound timestamp is excluded unless `inclusive` is set, a bound of `0` or an empty string means no bound, and a malformed bound returns `invalid_ts_oldest` or `invalid_ts_latest`. `conversations.replies` applies the bounds to replies and always returns the parent message.

### Users & Reactions
- `POST /api/users.list` — list users (cursor pagination)
- `POST /api/users.info` — get user info
- `POST /api/users.lookupByEmail` — lookup by email
- `POST /api/users.conversations` - list the conversations a user belongs to (cursor pagination, `types`, `exclude_archived`, optional `user`)
- `GET /api/users.profile.get` / `POST /api/users.profile.get` — get user profile fields
- `POST /api/users.profile.set` — update profile fields, status, and custom fields
- `GET /api/users.getPresence` / `POST /api/users.getPresence` — get active or away presence
- `POST /api/users.setPresence` — set the authed user to away or automatic presence
- `POST /api/reactions.add` / `reactions.remove` / `reactions.get` — manage reactions

### Search
- `POST /api/search.messages` - search message text, block text, and attachment text in conversations the caller can read, with quoted phrases and the `in:`, `from:`, `before:`, `after:`, and `on:` modifiers
- `POST /api/search.all` - the `search.messages` results with empty `files` and `posts` results, since files are not searched

Search requires a user token, and bot tokens return `not_allowed_token_type`. Terms match at word boundaries, and a trailing `*` matches any word with that prefix. Search accepts `sort` (`score` or `timestamp`), `sort_dir`, `count` (default 20, maximum 100), and `page` (maximum 100). `in:<@USER_ID>` limits results to the direct message with that user. Other Slack modifiers, such as `has:` and `is:`, are matched as plain text instead of filters, `highlight` is ignored, and private conversations, DMs, and MPIMs are searched only when the caller is a member.

### User groups
- `GET /api/usergroups.list` / `POST /api/usergroups.list` - list user groups (`include_users`, `include_count`, `include_disabled`)
- `POST /api/usergroups.create` / `usergroups.update` - create a group or change its name, `handle`, description, and default `channels`
- `POST /api/usergroups.disable` / `usergroups.enable` - disable or re-enable a group
- `GET /api/usergroups.users.list` / `POST /api/usergroups.users.list` - read a group's members
- `POST /api/usergroups.users.update` - replace a group's members

### Files
- `POST /api/files.getUploadURLExternal` — create a local external upload session
- `POST /upload/v1/:fileId` — receive raw uploaded file bytes
- `POST /api/files.completeUploadExternal` — complete uploads and optionally share file messages
- `GET /api/files.info` / `POST /api/files.info` — get file metadata
- `GET /api/files.list` / `POST /api/files.list` — list completed files
- `GET /files-pri/:fileId/:filename` — download file bytes with a bearer token that can access the file
- `POST /api/files.delete` — delete a completed file

### Pins & Bookmarks
- `POST /api/pins.add` — pin a message to a channel
- `GET /api/pins.list` / `POST /api/pins.list` — list pinned message items for a channel
- `POST /api/pins.remove` — remove a message pin from a channel
- `POST /api/bookmarks.add` — add a link bookmark to a channel
- `POST /api/bookmarks.edit` — update a link bookmark
- `POST /api/bookmarks.list` — list channel bookmarks
- `POST /api/bookmarks.remove` — remove a bookmark from a channel

### Views
- `POST /api/views.publish` — publish or update an App Home view for a user
- `POST /api/views.open` — open a modal view
- `POST /api/views.update` — update a view by `view_id` or `external_id`
- `POST /api/views.push` — push a modal view onto the current modal stack
- `POST /api/views.generateTriggerId` — local helper for tests that need a modal trigger id

Modal opens and pushes accept `trigger_id` or `interactivity_pointer` from an interaction payload or `/api/views.generateTriggerId`. Generate push values with an existing `view_id`. Triggers expire after 3 seconds by default; set `slack.view_trigger_ttl_seconds` to a positive number to allow more time in local tests.

### Team, Bots & Webhooks
- `POST /api/team.info` — workspace info
- `POST /api/bots.info` — bot info
- `POST /services/:teamId/:botId/:webhookId` — incoming webhook with text or rich payload fields

### Channel privacy conversions

`POST /api/admin.conversations.convertToPrivate` and `POST /api/admin.conversations.convertToPublic` accept `channel_id`. Use a user token belonging to a seeded admin; bot and test tokens return `not_allowed_token_type`, and non-admin users return `missing_scope`. With `slack.strict_scopes: true`, the token also needs `admin.conversations:write`. For example:

```yaml
slack:
  tokens:
    - token: local-admin-user
      type: user
      user: admin
      scopes: [admin.conversations:write, channels:read, groups:read]
```

Conversions preserve the channel ID, members, and history, update visibility in conversation and file reads, and append a `message` with subtype `channel_convert_to_private` or `channel_convert_to_public`. Event callbacks include the acting user and the new `channel_type` (`group` or `channel`). Admins need not belong to the channel. DMs, MPIMs, and repeated conversions are rejected; `#general` cannot become private.

These methods operate on the emulated workspace without Slack's Enterprise plan or organization-wide installation requirements. Enterprise roles, channel-management policies, and MPIM conversion are not simulated.

### Slack Connect fixtures

Seed a user with a different `team_id` to test messages from another workspace. `users.info` and `users.list` return that user's workspace and `is_stranger` flag. Omitted user teams default to the emulated workspace. `is_stranger` defaults to `false` and can be seeded to model a user outside the app's visible shared channels.

```yaml
slack:
  users:
    - name: partner
      team_id: T_PARTNER
      is_stranger: false
  tokens:
    - token: xoxp-partner
      type: user
      user: partner
      scopes: [chat:write]
```

Use the seeded user token to act as the external user. Invite the user and your app's bot to a channel with `conversations.invite`, then post a message mentioning the bot. The app-mention event includes the author's `user_team` and `source_team`; the outer `team_id` identifies the receiving installation workspace selected by the token, which defaults to the emulated workspace. Ordinary message callbacks retain the author user ID, which can be resolved with `users.info`.

A channel with external members returns `is_ext_shared: true` and `is_shared: true`; its event callbacks include `is_ext_shared_channel: true`. Seed `channels[].is_ext_shared: true` to model an already shared channel. Sharing remains set after the last external member leaves or is removed, including across saved state. Slack Connect invitation and approval flows, workspace disconnection, and per-workspace channel settings are not simulated.

### Event retries

Use `POST /_slack/simulate/event-retry` with an authenticated emulator token and JSON `{ "event_id": "Ev...", "reason": "http_timeout" }` to test event deduplication. Get the event ID from a received callback or the inspector's Events tab. The simulator resends the latest recorded delivery for that event to its original subscription, preserving the entire payload and event ID. If several subscribers received it, only the latest recipient is retried.

Each attempt gets an increasing `X-Slack-Retry-Num`, starting at `1`, and `X-Slack-Retry-Reason` (default `http_timeout`). Reasons also accept `http_error`, `connection_failed`, `ssl_error`, `too_many_redirects`, and `unknown_error`. When `slack.signing_secret` is configured, the retry gets a fresh request timestamp and signature. The response includes `delivery_id`, `retry_num`, `success`, and `status_code`; a failed callback is recorded and still consumes a retry number.

Retries are explicit, with no automatic scheduling or three-attempt limit. Only the latest 1,000 event deliveries are retained in memory, so retries are unavailable after their history is evicted or the emulator restarts. Unknown events return `event_not_found`, and an inactive subscription returns `subscription_inactive`.

### Interactivity

Buttons and modal submissions can invoke your app's Interactivity Request URL. Configure `interactivity_url` on a seeded `slack.oauth_apps` entry and set `slack.signing_secret` to the same secret used by your receiver:

```yaml
slack:
  signing_secret: local-signing-secret
  oauth_apps:
    - app_id: A_MY_APP
      client_id: my-client
      client_secret: my-secret
      name: My App
      redirect_uris: []
      interactivity_url: http://localhost:3000/slack/interactions
```

- `POST /_slack/simulate/block-actions` accepts `channel`, `message_ts`, and a button selector (`action_id`, exact `text`, or `url`), plus the acting `user` ID or name. It supports buttons in actions blocks and section accessories, including ephemeral messages visible to that user. The simulator requires an authenticated emulator token and the acting user must belong to the conversation.
- `POST /_slack/simulate/view-submission` accepts `view_id`, optional `user`, and `values` keyed by input block ID. Text inputs take strings; static selects and radio buttons take an option value; multi-selects and checkboxes take arrays of option values. Omitted values retain previous input or initial values. Other input elements return `unsupported_element`.

Callbacks are `application/x-www-form-urlencoded` with one `payload` JSON field, signed over the exact encoded request body. Button payloads include an app-bound, single-use `trigger_id` that can open a modal for the acting user. App ownership is preserved for messages posted with an app's bot or user token. Simulators return the payload and `delivery_id`; attempts and delivery results are saved in `slack.interaction_deliveries`.

A button payload's `response_url` accepts JSON without a bearer token, up to five times within 30 minutes. It posts an ephemeral reply by default, or a public reply with `response_type: "in_channel"`. Use `replace_original: true` or `delete_original: true` to modify the source message. Replacement retains the source message's visibility. Rich blocks and thread replies are supported.

A modal receiver must acknowledge within three seconds. An empty HTTP 200 closes the submitted view, while `response_action: "clear"` closes its stack. `errors` retains the view and returns block errors; `update` replaces its contents; `push` adds a new view subject to the three-view limit. Delivery failures and invalid acknowledgements leave the modal open. Shortcuts, slash commands, non-button actions, `view_closed`, and `block_suggestion` are not simulated.

### OAuth & Sign in with Slack (OpenID Connect)
- `GET /oauth/v2/authorize`: OAuth v2 authorization (shows user picker)
- `POST /oauth/v2/authorize/callback`: local user picker callback that creates the OAuth v2 auth code
- `POST /api/oauth.v2.access`: OAuth v2 token exchange
- `GET /.well-known/openid-configuration`: OpenID Connect discovery document
- `GET /openid/connect/keys`: JWKS publishing the RS256 public key for `id_token` verification
- `GET /openid/connect/authorize`: Sign in with Slack authorization page (`openid`, `email`, `profile` scopes, optional `nonce` and PKCE)
- `POST /openid/connect/authorize/callback`: local callback creating the OpenID Connect authorization code
- `POST /api/openid.connect.token`: exchange an OpenID authorization code or refresh token for a user token and RS256-signed `id_token`
- `POST /api/openid.connect.userInfo`: return OpenID Connect identity claims for an authenticated user token

### Inspector
- `GET /`: tabbed local inspector for conversations, messages, code channels (views with escaped diff and HTML source, context bar, PR status, sessions, and streaming messages), files, views, auth records, incoming webhooks, event subscriptions, and event deliveries

When a supported write emits an `event_callback`, the payload includes the inner `event` and outer `token`, `api_app_id`, `authorizations`, `team_id`, `event_id`, and integer Unix-seconds `event_time`. The team comes from the presented Slack token's installation; development tokens without a stored Slack record fall back to the affected channel, user, or file's team, then the seeded workspace team (or `T000000001`). Incoming webhook posts use their webhook record's team, or the target channel's team when no record matches. Each logical event has a distinct `event_id` shared by deliveries to multiple subscribers.

Each workspace installation receives an envelope attributed to its `api_app_id` and bot authorization. Event subscriptions are shared across apps; receivers can route by `api_app_id`. Without an installation, callbacks use `A000000001` and a local user authorization. The legacy `token` defaults to `emulate-verification-token`; override it with `slack.verification_token`. Use `slack.signing_secret` for signature verification.

Inner events include `event_ts`. Message events identify `channel`, `group`, `im`, or `mpim` in `channel_type`. Posts made with issued or seeded bot tokens and incoming webhook or interaction replies include `bot_id`, `app_id`, and `bot_profile` when the bot record exists, preserving bot identity in callbacks, updates, history, and replies. Removing an installed bot with `conversations.kick` or `conversations.leave` also emits `channel_left` or `group_left`, with `actor_id` and `event_ts`, for the affected app.

Slack message text is limited to 40,000 Unicode characters across chat writes, incoming webhooks, and file upload initial comments. Longer text is truncated at a Unicode code point boundary before it is stored or dispatched. Successful Web API responses include `warning: "message_truncated"` and `response_metadata` with the matching warning and explanatory message. Rich fields such as `blocks` and `attachments` are preserved unchanged.

## Auth

Slack accepts the token as an `Authorization: Bearer <token>` header, or as a `token` parameter in an `application/x-www-form-urlencoded` request body. Slack does not accept a token in the query string, and a JSON request must send it in the header. For compatibility, the emulator also accepts a `token` argument for `auth.revoke` and `apps.uninstall` in a JSON body or the query string. Seeded OAuth apps create local installation state, and the OAuth v2 flow with user picker UI returns Slack-style bot tokens. Scope checks are relaxed by default for local development. Set `strict_scopes: true` in Slack seed config to return Slack-style `missing_scope` errors when a token lacks the required method scope. Strict mode checks `chat:write`, `channels:read`, `channels:history`, `channels:join`, `channels:manage`, `channels:write`, `groups:read`, `groups:history`, `groups:write`, `im:read`, `im:history`, `im:write`, `mpim:read`, `mpim:history`, `mpim:write`, `users:read`, `users:read.email`, `users.profile:read`, `users.profile:write`, `users:write`, `files:read`, `files:write`, `pins:read`, `pins:write`, `bookmarks:read`, `bookmarks:write`, `reactions:read`, `reactions:write`, `search:read`, `team:read`, `usergroups:read`, `usergroups:write`, and `admin.conversations:write`. Slack lists no method-specific scopes for `views.publish`, `views.open`, `views.update`, or `views.push`, so the emulator requires auth but does not add strict-scope checks for those methods.

## Current Limits

Slack Connect invitation and approval flows, per-workspace channel settings, other Enterprise Grid admin APIs, Audit Logs API, SCIM, Legal Holds, Socket Mode, manifest slash commands (non-code-channel), shortcuts, and interaction types other than button actions, modal submissions, and code channel slash commands, reminders, stars, calls, standalone `canvases.*` / `lists.*` CRUD APIs, functions, workflows, legacy `files.upload`, exact rate limiting, and paid-plan behavior are not implemented.

## Assumed behaviour

Where Slack's public reference pages are silent or internally inconsistent, the emulator adopts the following explicit defaults:

- **`agents.conversations.archive` with `summary_message_ts`**: Slack's argument and error tables state that `summary_message_ts` shares the message as a thread reply on the origin message and fails with `no_origin_link` or `summary_message_not_found`, whereas the Usage info section says Slack records `code_channel.summary_message` and ignores missing timestamps. The emulator validates `origin_link`, the origin channel and message, and `summary_message_ts`, records `code_channel.summary_message`, and posts the summary message as a thread reply on the origin message.
- **`agent_session_stopped` status transition**: The `agent_session_stopped` event reference and Agent Sessions guide state that Slack does not automatically update the session status when the user clicks Stop (the app transitions the status), while the Code Channel Lifecycle page states that Slack updates it automatically. The emulator follows the event reference: it stops active streams (marking them `stopped_by_user`), populates `streaming_message_ts`, and leaves the session status for the app to update.
- **`agents.conversations.create` channel naming and card unfurling**: Because `name` accepts friendly titles with spaces and capitals (for example `"Migrate billing cron to Temporal"`), the emulator stores the original text as `agent_session.title`, derives a lowercase slug for `channel.name` (appending a numeric suffix on collision), and appends a `code_channel_card` attachment on the origin message rather than posting an extra reply message.
- **`agents.conversations.create` feature gating**: When the calling token belongs to a seeded OAuth app, `oauth_apps[].features.code_channels.enabled` must be `true` or the call returns `feature_disabled`. Unbound development tokens without an app record are allowed unless a single seeded app explicitly sets `enabled: false`.
- **`chat.startStream` in code channels**: In regular channel threads, `thread_ts`, `recipient_user_id`, and `recipient_team_id` are required. In code channels, `thread_ts` (and `"0"`), `recipient_user_id`, and `recipient_team_id` are optional for top-level streaming messages.
- **`agents.conversations.setView` GitHub connection default**: `slack.code_channels.github_connected` defaults to `true` so local tests do not receive unexpected warnings; set `github_connected: false` in seed config to emit the `github_not_connected` warning on `pull_request` views.
- **`agents.conversations.setCanvasContent` section diffing**: Markdown sections are split on blank lines (`\n\n`) to compute `sections_changed_count`, returning `0` on byte-for-byte identical content and preserving all existing comments.
- **Sign in with Slack issuer**: `/.well-known/openid-configuration` and signed RS256 `id_token` JWTs set `iss` to the emulator's `baseUrl` (for example `http://localhost:4003`) so standard OIDC relying parties pointed at the emulator validate `iss` and JWKS cleanly.
- **Simulation helpers**: `POST /_slack/simulate/message`, `POST /_slack/simulate/session-stop`, `POST /_slack/simulate/slash-command`, and `POST /_slack/simulate/advance-time` are emulator-only endpoints not present on Slack's production API.

## Seed Configuration

```yaml
slack:
  team:
    name: My Workspace
    domain: my-workspace
  users:
    - name: developer
      real_name: Developer
      email: dev@example.com
      profile:
        title: Local Developer
        status_text: Testing locally
        status_emoji: ":computer:"
      presence: active
  channels:
    - name: general
      topic: General discussion
    - name: random
      topic: Random stuff
  bots:
    - name: my-bot
  usergroups:
    - name: Design
      handle: design
      users: [developer]
      channels: [general]
  oauth_apps:
    - client_id: "12345.67890"
      client_secret: example_client_secret
      app_id: A000000001
      name: My Slack App
      redirect_uris:
        - http://localhost:3000/api/auth/callback/slack
      scopes:
        - chat:write
        - channels:read
        - channels:history
        - channels:join
        - channels:manage
        - channels:write
        - groups:read
        - groups:history
        - groups:write
        - im:read
        - im:history
        - im:write
        - mpim:read
        - mpim:history
        - mpim:write
        - users:read
        - users:read.email
        - users.profile:read
        - users.profile:write
        - users:write
        - files:read
        - files:write
        - pins:read
        - pins:write
        - bookmarks:read
        - bookmarks:write
        - reactions:read
        - reactions:write
        - team:read
        - usergroups:read
        - usergroups:write
      user_scopes:
        - users:read
        - users.profile:read
      bot_name: my-bot
  tokens:
    - token: xoxb-local-test
      user: developer
      scopes:
        - chat:write
        - channels:read
        - channels:history
        - channels:join
        - channels:manage
        - channels:write
        - groups:read
        - groups:history
        - groups:write
        - im:read
        - im:history
        - im:write
        - mpim:read
        - mpim:history
        - mpim:write
        - users:read
        - users:read.email
        - users.profile:read
        - users.profile:write
        - users:write
        - files:read
        - files:write
        - pins:read
        - pins:write
        - bookmarks:read
        - bookmarks:write
        - reactions:read
        - reactions:write
        - team:read
        - usergroups:read
        - usergroups:write
  strict_scopes: false
```

## Links

- [Full documentation](https://emulate.dev/slack)
- [GitHub](https://github.com/vercel-labs/emulate)
