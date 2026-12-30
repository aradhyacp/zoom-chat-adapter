import { createHmac, timingSafeEqual } from "node:crypto";
import { AuthenticationError, ValidationError } from "@chat-adapter/shared";
import {
  type Adapter,
  type AdapterPostableMessage,
  type ChatInstance,
  ConsoleLogger,
  type EmojiValue,
  type FetchOptions,
  type FetchResult,
  type FormattedContent,
  Message,
  NotImplementedError,
  type RawMessage,
  type Root,
  type ThreadInfo,
  type WebhookOptions,
} from "chat";
import { ZoomFormatConverter } from "./markdown.js";
import { mentionAst, mentionFiles } from "./mention.js";
import type {
  ZoomAdapterConfig,
  ZoomAdapterInternalConfig,
  ZoomAppMentionPayload,
  ZoomBotNotificationPayload,
  ZoomCrcPayload,
  ZoomMessageWithReply,
  ZoomThreadId,
  ZoomWebhookPayload,
} from "./types.js";

export type {
  ZoomAdapterConfig,
  ZoomAppMentionPayload,
  ZoomBotNotificationPayload,
  ZoomCrcPayload,
  ZoomFileInfo,
  ZoomMessageWithReply,
  ZoomRichTextSpan,
  ZoomThreadId,
  ZoomWebhookPayload,
} from "./types.js";

const CONFERENCE_JID_SUFFIX = "@conference.xmpp.zoom.us";
const WEBHOOK_TIMESTAMP_WINDOW_MS = 5 * 60 * 1000;
const WEBHOOK_TIMESTAMP_PATTERN = /^\d+$/;

/**
 * `team_chat.app_mention` sends a bare channel ID (e.g. "8AmQ0WOo..."), while
 * the chatbot send API expects a JID ("8AmQ0WOo...@conference.xmpp.zoom.us").
 * `bot_notification` already sends a JID, so only append the suffix when the
 * value has no domain part. User JIDs (`...@xmpp.zoom.us`) are left untouched.
 */
function toChannelJid(channelId: string): string {
  return channelId.includes("@")
    ? channelId
    : `${channelId}${CONFERENCE_JID_SUFFIX}`;
}

export class ZoomAdapter implements Adapter {
  readonly name = "zoom";
  readonly lockScope = "thread" as const;
  readonly userName: string;

  private readonly config: ZoomAdapterInternalConfig;
  private readonly formatConverter = new ZoomFormatConverter();
  private cachedToken: { value: string; expiresAt: number } | null = null;
  private chat: ChatInstance | null = null;
  /** Maps threadId → userJid of the user who sent the triggering message.
   * Populated during webhook handling so postMessage/editMessage/deleteMessage
   * can include user_jid in Zoom API requests (required per Zoom chatbot API). */
  private readonly threadUserJid = new Map<string, string>();
  /** Maps threadId -> reply_main_message_id for threaded mention replies. */
  private readonly threadReplyMainId = new Map<string, string>();

  constructor(config: ZoomAdapterInternalConfig) {
    this.config = config;
    this.userName = config.userName;
  }

  /** Fetches and caches a chatbot token via S2S OAuth client_credentials grant.
   * Uses raw fetch — @zoom/rivet's ChatbotClient does not expose a public token-fetch API
   * (its ClientCredentialsAuth is internal-only). @zoom/rivet is used in Phase 3 for
   * message sending via endpoints.sendChatbotMessage().
   * Reuses the cached token within the 1-hour TTL (with 60-second early-expiry buffer).
   * On failure, throws AuthenticationError — caller should let the SDK return 500.
   */
  async getAccessToken(): Promise<string> {
    if (this.cachedToken && Date.now() < this.cachedToken.expiresAt - 60_000) {
      return this.cachedToken.value;
    }

    const credentials = Buffer.from(
      `${this.config.clientId}:${this.config.clientSecret}`
    ).toString("base64");

    const response = await fetch(
      "https://zoom.us/oauth/token?grant_type=client_credentials",
      {
        headers: {
          Authorization: `Basic ${credentials}`,
        },
        method: "POST",
      }
    );

    if (!response.ok) {
      throw new AuthenticationError(
        "zoom",
        `Token fetch failed with HTTP ${response.status}`
      );
    }

    const data = (await response.json()) as {
      access_token: string;
      expires_in: number;
    };

    this.cachedToken = {
      expiresAt: Date.now() + data.expires_in * 1000,
      value: data.access_token,
    };

    return this.cachedToken.value;
  }

  async handleWebhook(
    request: Request,
    options?: WebhookOptions
  ): Promise<Response> {
    // WBHK-03: Capture raw body FIRST — Web Request body can only be consumed once.
    // The raw string is passed unchanged to HMAC verification.
    const body = await request.text();

    let parsed: ZoomWebhookPayload;
    try {
      parsed = JSON.parse(body) as ZoomWebhookPayload;
    } catch {
      return new Response("Invalid JSON", { status: 400 });
    }

    // WBHK-01: Handle CRC URL validation challenge BEFORE signature check.
    // CRC requests do NOT include x-zm-signature — checking signature first
    // would return 401 and prevent Zoom Marketplace from validating the endpoint.
    if (parsed.event === "endpoint.url_validation") {
      const { plainToken } = (parsed as ZoomCrcPayload).payload;
      const encryptedToken = createHmac(
        "sha256",
        this.config.webhookSecretToken
      )
        .update(plainToken)
        .digest("hex");
      return Response.json({ encryptedToken, plainToken });
    }

    // WBHK-02: Verify signature for all other events
    if (!this.verifySignature(body, request)) {
      return new Response("Invalid signature", { status: 401 });
    }

    // Process event asynchronously if waitUntil is available (edge runtime pattern)
    const handlePromise = this.processEvent(parsed, options);
    if (options?.waitUntil) {
      options.waitUntil(handlePromise);
    } else {
      await handlePromise;
    }
    return new Response("ok", { status: 200 });
  }

  private verifySignature(body: string, request: Request): boolean {
    const timestamp = request.headers.get("x-zm-request-timestamp");
    const signature = request.headers.get("x-zm-signature");

    if (!(timestamp && signature)) {
      return false;
    }

    // Reject malformed timestamps and requests outside Zoom's symmetric window.
    if (!WEBHOOK_TIMESTAMP_PATTERN.test(timestamp)) {
      return false;
    }

    const timestampSeconds = Number(timestamp);
    if (!Number.isSafeInteger(timestampSeconds)) {
      return false;
    }

    const skewMs = Math.abs(Date.now() - timestampSeconds * 1000);
    if (skewMs > WEBHOOK_TIMESTAMP_WINDOW_MS) {
      this.config.logger.debug(
        "Zoom webhook timestamp outside allowed window",
        {
          skewMs,
        }
      );
      return false;
    }

    const message = `v0:${timestamp}:${body}`;
    const expected =
      "v0=" +
      createHmac("sha256", this.config.webhookSecretToken)
        .update(message)
        .digest("hex");

    try {
      return timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
    } catch {
      // Buffer length mismatch throws — treat as invalid signature.
      // ZOOM-506645: Unicode normalization bug — emoji/non-ASCII payloads may fail
      // HMAC verification due to normalization differences between Zoom signing and receipt.
      // Record only metadata: hex encoding would still disclose message contents.
      this.config.logger.debug(
        "Signature comparison failed (possible ZOOM-506645 Unicode normalization issue)",
        { bodyBytes: Buffer.byteLength(body, "utf8") }
      );
      return false;
    }
  }

  private async processEvent(
    payload: ZoomWebhookPayload,
    options?: WebhookOptions
  ): Promise<void> {
    const { chat } = this;
    if (!chat) {
      this.config.logger.warn(
        "ZoomAdapter: chat not initialized, ignoring event"
      );
      return;
    }
    if (payload.event === "bot_notification") {
      await this.handleBotNotification(
        payload as ZoomBotNotificationPayload,
        chat,
        options
      );
    } else if (payload.event === "team_chat.app_mention") {
      await this.handleAppMention(
        payload as ZoomAppMentionPayload,
        chat,
        options
      );
    } else {
      this.config.logger.debug("Unhandled Zoom event", {
        event: payload.event,
      });
    }
  }

  private async handleBotNotification(
    payload: ZoomBotNotificationPayload,
    chat: ChatInstance,
    options?: WebhookOptions
  ): Promise<void> {
    const { cmd, toJid, userId, userJid, userName } = payload.payload;
    const eventTs = payload.event_ts;

    // DM detection: channel JIDs end in @conference.xmpp.zoom.us; user JIDs end in @xmpp.zoom.us
    const isDM = !toJid.endsWith("@conference.xmpp.zoom.us");

    // ZOOM PLATFORM LIMITATION: The chat_message.replied webhook event is NOT fired
    // for 1:1 DM thread replies. Subscribing to a DM thread (THRD-02) will capture
    // the initial message, but thread replies in DMs will not trigger any webhook.
    // This is a confirmed Zoom platform limitation, not a configuration issue.
    // See: https://devforum.zoom.us/t/clarification-on-zoom-chatbot-webhook-events-for-thread-replies-in-1-1-chats/134812
    const channelId = isDM ? userJid : toJid;
    const threadId = this.encodeThreadId({
      channelId,
      messageId: String(eventTs),
    });

    const text = cmd;
    const formatted = this.formatConverter.toAst(text);

    const message = new Message({
      attachments: [],
      author: {
        fullName: userName,
        isBot: false,
        isMe: false,
        userId,
        userName,
      },
      formatted,
      id: String(eventTs),
      // Zoom has no separate mention event — bot_notification fires for all
      // bot interactions (DMs and slash commands). Mark as mention so
      // onNewMention handlers fire consistently with other adapters.
      isMention: true,
      metadata: {
        dateSent: new Date(eventTs),
        edited: false,
      },
      raw: payload,
      text,
      threadId,
    });

    // Store userJid so postMessage/editMessage/deleteMessage can include it
    this.threadUserJid.set(threadId, userJid);

    await chat.processMessage(this, threadId, message, options);
  }

  private async handleAppMention(
    payload: ZoomAppMentionPayload,
    chat: ChatInstance,
    options?: WebhookOptions
  ): Promise<void> {
    const { operator_id: operatorId, operator } = payload.payload;
    const {
      message_id: messageId,
      channel_id: rawChannelId,
      files,
      rich_text: richText,
      message,
      timestamp,
      reply_main_message_id: replyMainId,
    } = payload.payload.object;

    // app_mention channel_id is bare; normalize it so thread IDs, isDM, and
    // the outbound to_jid all use the same channel JID.
    const channelId = toChannelJid(rawChannelId);
    const rootMessageId = replyMainId || messageId;
    const threadId = this.encodeThreadId({
      channelId,
      messageId: rootMessageId,
    });

    if (replyMainId) {
      this.threadReplyMainId.set(threadId, replyMainId);
    }

    const text = message;
    const formatted =
      mentionAst(text, richText) ?? this.formatConverter.toAst(text);

    const msg = new Message({
      attachments: mentionFiles(files),
      author: {
        fullName: operator,
        isBot: false,
        isMe: false,
        userId: operatorId,
        userName: operator,
      },
      formatted,
      id: messageId,
      // team_chat.app_mention is an explicit @mention — always treat as mention
      isMention: true,
      metadata: {
        dateSent: new Date(timestamp),
        edited: false,
      },
      raw: payload,
      text,
      threadId,
    });

    // Store operatorId as userJid for outgoing message context
    this.threadUserJid.set(threadId, operatorId);

    await chat.processMessage(this, threadId, msg, options);
  }

  // biome-ignore lint/suspicious/useAwait: Adapter interface requires Promise<void>; keep async signature
  async initialize(chat: ChatInstance): Promise<void> {
    this.chat = chat;
    this.config.logger.debug("ZoomAdapter initialized");
  }

  private async zoomFetch(
    url: string,
    options: RequestInit,
    operation: string
  ): Promise<Response> {
    const token = await this.getAccessToken();
    const response = await fetch(url, {
      ...options,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        ...options.headers,
      },
    });
    if (!response.ok) {
      const body = await response.text();
      this.config.logger.debug(`${operation} API error`, {
        body,
        status: response.status,
      });
      throw new Error(
        `ZoomAdapter: ${operation} failed with HTTP ${response.status}`
      );
    }
    return response;
  }

  async postMessage(
    threadId: string,
    message: AdapterPostableMessage
  ): Promise<RawMessage<unknown>> {
    const { channelId } = this.decodeThreadId(threadId);
    // Normalize defensively: thread IDs created before the app_mention JID fix
    // (or passed in by callers) may still carry a bare channel ID.
    const toJid = toChannelJid(channelId);
    const isDM = !toJid.endsWith(CONFERENCE_JID_SUFFIX);
    // Render to markdown string first (handles all message variants),
    // then re-parse to AST for styled content body conversion.
    const markdown = this.formatConverter.renderPostable(message);

    // Zoom API rejects empty messages — skip silently
    if (!markdown || markdown.trim() === "") {
      return { id: String(Date.now()), raw: {}, threadId };
    }

    const content = this.formatConverter.toZoomContent(message, {
      markdown: this.config.markdownSupport,
    });

    // MSG-02: threading — the webhook field is `reply_main_message_id`, but
    // the send API calls it `reply_to`. ZoomMessageWithReply is the
    // Zoom-specific extension type for explicit threaded replies.
    const zoomMsg = message as ZoomMessageWithReply;
    const replyTo =
      zoomMsg.metadata?.replyTo ?? this.threadReplyMainId.get(threadId);
    if (replyTo && isDM) {
      this.config.logger.debug(
        "Posting threaded reply to DM thread — Zoom does not fire chat_message.replied webhook for 1:1 DM thread replies (THRD-03)"
      );
    }

    const userJid = this.threadUserJid.get(threadId);
    const body: Record<string, unknown> = {
      account_id: this.config.accountId,
      robot_jid: this.config.robotJid,
      to_jid: toJid,
      ...(userJid ? { user_jid: userJid } : {}),
      content,
      ...(this.config.markdownSupport ? { is_markdown_support: true } : {}),
      ...(replyTo ? { reply_to: replyTo } : {}),
    };

    const response = await this.zoomFetch(
      "https://api.zoom.us/v2/im/chat/messages",
      { body: JSON.stringify(body), method: "POST" },
      "postMessage"
    );
    const data = (await response.json()) as {
      message_id?: string;
      id?: string;
    };
    return {
      id: data.message_id ?? data.id ?? String(Date.now()),
      raw: data,
      threadId,
    };
  }

  async editMessage(
    threadId: string,
    messageId: string,
    message: AdapterPostableMessage
  ): Promise<RawMessage<unknown>> {
    const content = this.formatConverter.toZoomContent(message, {
      markdown: this.config.markdownSupport,
    });
    const editUserJid = this.threadUserJid.get(threadId);
    await this.zoomFetch(
      `https://api.zoom.us/v2/im/chat/messages/${messageId}`,
      {
        body: JSON.stringify({
          account_id: this.config.accountId,
          robot_jid: this.config.robotJid,
          ...(editUserJid ? { user_jid: editUserJid } : {}),
          content,
          ...(this.config.markdownSupport ? { is_markdown_support: true } : {}),
        }),
        method: "PUT",
      },
      "editMessage"
    );
    // Zoom returns 204 No Content on success — no body to parse
    return { id: messageId, raw: {}, threadId };
  }

  async deleteMessage(threadId: string, messageId: string): Promise<void> {
    const deleteUserJid = this.threadUserJid.get(threadId);
    const params = new URLSearchParams({
      account_id: this.config.accountId,
      robot_jid: this.config.robotJid,
      ...(deleteUserJid ? { user_jid: deleteUserJid } : {}),
    });
    await this.zoomFetch(
      `https://api.zoom.us/v2/im/chat/messages/${messageId}?${params.toString()}`,
      { method: "DELETE" },
      "deleteMessage"
    );
  }

  // biome-ignore lint/suspicious/useAwait: throwing inside async yields a rejected Promise, which callers await
  async fetchMessages(
    _threadId: string,
    _options?: FetchOptions
  ): Promise<FetchResult<unknown>> {
    throw new NotImplementedError(
      "ZoomAdapter: fetchMessages not yet implemented",
      "fetchMessages"
    );
  }

  // biome-ignore lint/suspicious/useAwait: throwing inside async yields a rejected Promise, which callers await
  async fetchThread(_threadId: string): Promise<ThreadInfo> {
    throw new NotImplementedError(
      "ZoomAdapter: fetchThread not yet implemented",
      "fetchThread"
    );
  }

  // biome-ignore lint/suspicious/useAwait: throwing inside async yields a rejected Promise, which callers await
  async addReaction(
    _threadId: string,
    _messageId: string,
    _emoji: EmojiValue | string
  ): Promise<void> {
    throw new NotImplementedError(
      "ZoomAdapter: addReaction not yet implemented",
      "addReaction"
    );
  }

  // biome-ignore lint/suspicious/useAwait: throwing inside async yields a rejected Promise, which callers await
  async removeReaction(
    _threadId: string,
    _messageId: string,
    _emoji: EmojiValue | string
  ): Promise<void> {
    throw new NotImplementedError(
      "ZoomAdapter: removeReaction not yet implemented",
      "removeReaction"
    );
  }

  async startTyping(_threadId: string, _status?: string): Promise<void> {
    // Zoom Team Chat has no typing indicator API — silently no-op
  }

  channelIdFromThreadId(threadId: string): string {
    const { channelId } = this.decodeThreadId(threadId);
    return `zoom:${toChannelJid(channelId)}`;
  }

  isDM(threadId: string): boolean {
    const { channelId } = this.decodeThreadId(threadId);
    return !toChannelJid(channelId).endsWith(CONFERENCE_JID_SUFFIX);
  }

  encodeThreadId(platformData: ZoomThreadId): string {
    return `zoom:${platformData.channelId}:${platformData.messageId}`;
  }

  decodeThreadId(threadId: string): ZoomThreadId {
    if (!threadId.startsWith("zoom:")) {
      throw new ValidationError("zoom", `Invalid Zoom thread ID: ${threadId}`);
    }
    const withoutPrefix = threadId.slice(5); // remove "zoom:"
    const colonIndex = withoutPrefix.indexOf(":");
    // Channel-level ID (no messageId) — used when posting a new message to a channel
    if (colonIndex === -1) {
      return { channelId: withoutPrefix, messageId: "" };
    }
    const channelId = withoutPrefix.slice(0, colonIndex);
    const messageId = withoutPrefix.slice(colonIndex + 1);
    if (!channelId) {
      throw new ValidationError(
        "zoom",
        `Invalid Zoom thread ID format (empty channelId): ${threadId}`
      );
    }
    return { channelId, messageId };
  }

  parseMessage(_raw: unknown): import("chat").Message<unknown> {
    throw new NotImplementedError(
      "ZoomAdapter: parseMessage not yet implemented",
      "parseMessage"
    );
  }

  renderFormatted(content: FormattedContent): string {
    return this.formatConverter.fromAst(content as Root);
  }
}

export function createZoomAdapter(config?: ZoomAdapterConfig): ZoomAdapter {
  const logger = config?.logger ?? new ConsoleLogger("info").child("zoom");
  const clientId = config?.clientId ?? process.env.ZOOM_CLIENT_ID;
  if (!clientId) {
    throw new ValidationError(
      "zoom",
      "clientId is required. Set ZOOM_CLIENT_ID or provide it in config."
    );
  }
  const clientSecret = config?.clientSecret ?? process.env.ZOOM_CLIENT_SECRET;
  if (!clientSecret) {
    throw new ValidationError(
      "zoom",
      "clientSecret is required. Set ZOOM_CLIENT_SECRET or provide it in config."
    );
  }
  const robotJid = config?.robotJid ?? process.env.ZOOM_ROBOT_JID;
  if (!robotJid) {
    throw new ValidationError(
      "zoom",
      "robotJid is required. Set ZOOM_ROBOT_JID or provide it in config."
    );
  }
  const accountId = config?.accountId ?? process.env.ZOOM_ACCOUNT_ID;
  if (!accountId) {
    throw new ValidationError(
      "zoom",
      "accountId is required. Set ZOOM_ACCOUNT_ID or provide it in config."
    );
  }
  const webhookSecretToken =
    config?.webhookSecretToken ?? process.env.ZOOM_WEBHOOK_SECRET_TOKEN;
  if (!webhookSecretToken) {
    throw new ValidationError(
      "zoom",
      "webhookSecretToken is required. Set ZOOM_WEBHOOK_SECRET_TOKEN or provide it in config."
    );
  }
  const userName =
    config?.userName ?? process.env.ZOOM_BOT_USERNAME ?? "zoom-bot";
  return new ZoomAdapter({
    accountId,
    clientId,
    clientSecret,
    logger,
    markdownSupport: resolveMarkdownSupport(config?.markdownSupport),
    robotJid,
    userName,
    webhookSecretToken,
  });
}

/** Env var wins only when config is undefined; unset means enabled. */
function resolveMarkdownSupport(explicit: boolean | undefined): boolean {
  if (explicit !== undefined) {
    return explicit;
  }
  const env = process.env.ZOOM_MARKDOWN_SUPPORT;
  if (env === undefined || env === "") {
    return true;
  }
  return env !== "false" && env !== "0";
}
