import { createHmac } from "node:crypto";
import { ValidationError } from "@chat-adapter/shared";
import type { ChatInstance } from "chat";
import {
  Card,
  CardText,
  ConsoleLogger,
  paragraph,
  root,
  strong,
  text,
} from "chat";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createZoomAdapter,
  type ZoomAdapter,
  type ZoomAppMentionPayload,
} from "./index.js";
import type { ZoomMessageWithReply } from "./types.js";

const TEST_SECRET = "test-webhook-secret";
const TEST_CREDENTIALS = {
  accountId: "test-account-id",
  clientId: "test-client-id",
  clientSecret: "test-client-secret",
  robotJid: "test-robot-jid",
  webhookSecretToken: TEST_SECRET,
};

function makeSignature(body: string, timestamp: string): string {
  const message = `v0:${timestamp}:${body}`;
  const hash = createHmac("sha256", TEST_SECRET).update(message).digest("hex");
  return `v0=${hash}`;
}

function makeZoomRequest(
  body: string,
  overrides?: {
    signature?: string;
    timestamp?: string;
  }
): Request {
  const timestamp =
    overrides?.timestamp ?? String(Math.floor(Date.now() / 1000));
  const signature = overrides?.signature ?? makeSignature(body, timestamp);
  return new Request("https://example.com/webhook", {
    body,
    headers: {
      "content-type": "application/json",
      "x-zm-request-timestamp": timestamp,
      "x-zm-signature": signature,
    },
    method: "POST",
  });
}

describe("ZoomAdapter — Webhook Verification (WBHK-01, WBHK-02, WBHK-03)", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("WBHK-01: endpoint.url_validation returns { plainToken, encryptedToken } with HTTP 200", async () => {
    const adapter = createZoomAdapter(TEST_CREDENTIALS);
    const plainToken = "abc123";
    const body = JSON.stringify({
      event: "endpoint.url_validation",
      payload: { plainToken },
    });
    const request = new Request("https://example.com/webhook", {
      body,
      headers: { "content-type": "application/json" },
      method: "POST",
    });

    const response = await adapter.handleWebhook(request);

    expect(response.status).toBe(200);
    const json = await response.json();
    const expectedEncryptedToken = createHmac("sha256", TEST_SECRET)
      .update(plainToken)
      .digest("hex");
    expect(json).toEqual({
      encryptedToken: expectedEncryptedToken,
      plainToken,
    });
  });

  it("WBHK-02: signature mismatch diagnostics never include message bytes", async () => {
    const logger = new ConsoleLogger("debug");
    const debug = vi.spyOn(logger, "debug").mockImplementation(() => undefined);
    const adapter = createZoomAdapter({ ...TEST_CREDENTIALS, logger });
    const body = JSON.stringify({
      event: "ignored",
      message: "private-message-canary",
    });
    const response = await adapter.handleWebhook(
      makeZoomRequest(body, { signature: "v0=short" })
    );
    expect(response.status).toBe(401);
    expect(debug).toHaveBeenCalledWith(
      "Signature comparison failed (possible ZOOM-506645 Unicode normalization issue)",
      { bodyBytes: Buffer.byteLength(body, "utf8") }
    );
    const diagnostics = JSON.stringify(debug.mock.calls);
    expect(diagnostics).not.toContain("private-message-canary");
    expect(diagnostics).not.toContain(
      Buffer.from("private-message-canary").toString("hex")
    );
  });

  it("WBHK-02: tampered x-zm-signature returns HTTP 401", async () => {
    const adapter = createZoomAdapter(TEST_CREDENTIALS);
    const body = JSON.stringify({ event: "bot_notification", payload: {} });
    const request = makeZoomRequest(body, { signature: "v0=deadbeef" });

    const response = await adapter.handleWebhook(request);

    expect(response.status).toBe(401);
  });

  it("WBHK-02: missing x-zm-signature returns HTTP 401", async () => {
    const adapter = createZoomAdapter(TEST_CREDENTIALS);
    const body = JSON.stringify({ event: "bot_notification", payload: {} });
    const timestamp = String(Math.floor(Date.now() / 1000));
    const request = new Request("https://example.com/webhook", {
      body,
      headers: {
        "content-type": "application/json",
        "x-zm-request-timestamp": timestamp,
      },
      method: "POST",
    });

    const response = await adapter.handleWebhook(request);

    expect(response.status).toBe(401);
  });

  it("WBHK-02: stale timestamp (>5 minutes) returns HTTP 401", async () => {
    const adapter = createZoomAdapter(TEST_CREDENTIALS);
    const body = JSON.stringify({ event: "bot_notification", payload: {} });
    const staleTimestamp = String(Math.floor(Date.now() / 1000) - 360);
    const request = makeZoomRequest(body, { timestamp: staleTimestamp });

    const response = await adapter.handleWebhook(request);

    expect(response.status).toBe(401);
  });

  it.each([
    ["past 4 minutes", -240, 200],
    ["past exactly 5 minutes", -300, 200],
    ["past 6 minutes", -360, 401],
    ["future 4 minutes", 240, 200],
    ["future exactly 5 minutes", 300, 200],
    ["future 6 minutes", 360, 401],
    ["future 10 minutes", 600, 401],
  ])(
    "WBHK-02: a valid signature from %s has the expected status",
    async (_description, deltaSeconds, expectedStatus) => {
      const fixedNow = Date.parse("2026-11-09T12:00:00.000Z");
      vi.useFakeTimers();
      vi.setSystemTime(fixedNow);

      const adapter = createZoomAdapter(TEST_CREDENTIALS);
      const body = JSON.stringify({ event: "bot_notification", payload: {} });
      const timestamp = String(fixedNow / 1000 + deltaSeconds);
      const response = await adapter.handleWebhook(
        makeZoomRequest(body, { timestamp })
      );

      expect(response.status).toBe(expectedStatus);
    }
  );

  it.each([
    "not-a-number",
    "1.5",
    "NaN",
    "Infinity",
    "1e20",
    `${Math.floor(Date.now() / 1000)}e0`,
  ])("WBHK-02: malformed timestamp %s returns HTTP 401", async (timestamp) => {
    const adapter = createZoomAdapter(TEST_CREDENTIALS);
    const body = JSON.stringify({ event: "bot_notification", payload: {} });
    const response = await adapter.handleWebhook(
      makeZoomRequest(body, { timestamp })
    );

    expect(response.status).toBe(401);
  });

  it("WBHK-02: missing timestamp returns HTTP 401", async () => {
    const adapter = createZoomAdapter(TEST_CREDENTIALS);
    const body = JSON.stringify({ event: "bot_notification", payload: {} });
    const request = new Request("https://example.com/webhook", {
      body,
      headers: { "x-zm-signature": makeSignature(body, "") },
      method: "POST",
    });

    expect((await adapter.handleWebhook(request)).status).toBe(401);
  });

  it("WBHK-02: an out-of-window timestamp logs its absolute skew", async () => {
    const logger = new ConsoleLogger("debug");
    const debug = vi.spyOn(logger, "debug").mockImplementation(() => undefined);
    const adapter = createZoomAdapter({ ...TEST_CREDENTIALS, logger });
    const body = JSON.stringify({ event: "bot_notification", payload: {} });
    const timestamp = String(Math.floor(Date.now() / 1000) + 600);

    const response = await adapter.handleWebhook(
      makeZoomRequest(body, { timestamp })
    );

    expect(response.status).toBe(401);
    expect(debug).toHaveBeenCalledWith(
      "Zoom webhook timestamp outside allowed window",
      expect.objectContaining({ skewMs: expect.any(Number) })
    );
  });

  it("WBHK-03: valid signature with correct raw body passes verification", async () => {
    const adapter = createZoomAdapter(TEST_CREDENTIALS);
    const body = JSON.stringify({ event: "bot_notification", payload: {} });
    const request = makeZoomRequest(body);

    const response = await adapter.handleWebhook(request);

    // Verification passed — status should NOT be 401.
    // processEvent is a stub in Phase 1, so 200 ("ok") or any non-401 is acceptable.
    expect(response.status).not.toBe(401);
  });
});

describe("ZoomAdapter — S2S OAuth Token (AUTH-01, AUTH-02, AUTH-04)", () => {
  function mockTokenFetch(token = "access-token-1", expiresIn = 3600) {
    return vi.fn().mockResolvedValue({
      json: () =>
        Promise.resolve({
          access_token: token,
          expires_in: expiresIn,
          token_type: "bearer",
        }),
      ok: true,
    });
  }

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("AUTH-01: getAccessToken calls https://zoom.us/oauth/token?grant_type=client_credentials", async () => {
    const fetchMock = mockTokenFetch();
    vi.stubGlobal("fetch", fetchMock);
    const adapter = createZoomAdapter(TEST_CREDENTIALS);
    await adapter.getAccessToken();
    expect(fetchMock).toHaveBeenCalledWith(
      "https://zoom.us/oauth/token?grant_type=client_credentials",
      expect.objectContaining({ method: "POST" })
    );
  });

  it("AUTH-02: token is reused within 1-hour TTL", async () => {
    const fetchMock = mockTokenFetch();
    vi.stubGlobal("fetch", fetchMock);
    const adapter = createZoomAdapter(TEST_CREDENTIALS);
    await adapter.getAccessToken();
    await adapter.getAccessToken();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("AUTH-02: new token is fetched after TTL expires", async () => {
    vi.useFakeTimers();
    const fetchMock = mockTokenFetch();
    vi.stubGlobal("fetch", fetchMock);
    const adapter = createZoomAdapter(TEST_CREDENTIALS);
    await adapter.getAccessToken();
    vi.advanceTimersByTime(3700 * 1000); // past 1-hour TTL
    await adapter.getAccessToken();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("AUTH-04: token fetch uses grant_type=client_credentials (not account_credentials)", async () => {
    const fetchMock = mockTokenFetch();
    vi.stubGlobal("fetch", fetchMock);
    const adapter = createZoomAdapter(TEST_CREDENTIALS);
    await adapter.getAccessToken();
    const url = fetchMock.mock.calls[0][0] as string;
    expect(url).toContain("grant_type=client_credentials");
    expect(url).not.toContain("account_credentials");
  });
});

describe("ZoomAdapter — Factory Validation (AUTH-03)", () => {
  const BASE = {
    accountId: "acct",
    clientId: "id",
    clientSecret: "secret",
    robotJid: "jid",
    webhookSecretToken: "token",
  };

  it("throws ValidationError when clientId is missing", () => {
    expect(() => createZoomAdapter({ ...BASE, clientId: undefined })).toThrow(
      ValidationError
    );
  });

  it("throws ValidationError when clientSecret is missing", () => {
    expect(() =>
      createZoomAdapter({ ...BASE, clientSecret: undefined })
    ).toThrow(ValidationError);
  });

  it("throws ValidationError when robotJid is missing", () => {
    expect(() => createZoomAdapter({ ...BASE, robotJid: undefined })).toThrow(
      ValidationError
    );
  });

  it("throws ValidationError when accountId is missing", () => {
    expect(() => createZoomAdapter({ ...BASE, accountId: undefined })).toThrow(
      ValidationError
    );
  });

  it("throws ValidationError when webhookSecretToken is missing", () => {
    expect(() =>
      createZoomAdapter({ ...BASE, webhookSecretToken: undefined })
    ).toThrow(ValidationError);
  });
});

describe("ZoomAdapter — Thread ID (THRD-01)", () => {
  const adapter = createZoomAdapter(TEST_CREDENTIALS);

  it("THRD-01: encodeThreadId produces zoom:{channelId}:{messageId}", () => {
    expect(
      adapter.encodeThreadId({ channelId: "chan123", messageId: "999" })
    ).toBe("zoom:chan123:999");
    expect(
      adapter.encodeThreadId({
        channelId: "chan@conference.xmpp.zoom.us",
        messageId: "abc-uuid",
      })
    ).toBe("zoom:chan@conference.xmpp.zoom.us:abc-uuid");
  });

  it("THRD-01: decodeThreadId round-trips without loss", () => {
    expect(adapter.decodeThreadId("zoom:chan123:999")).toEqual({
      channelId: "chan123",
      messageId: "999",
    });
    expect(
      adapter.decodeThreadId("zoom:chan@conference.xmpp.zoom.us:abc-uuid")
    ).toEqual({
      channelId: "chan@conference.xmpp.zoom.us",
      messageId: "abc-uuid",
    });
  });

  it("THRD-01: decodeThreadId throws ValidationError on wrong prefix", () => {
    expect(() => adapter.decodeThreadId("slack:C123:ts")).toThrow(
      ValidationError
    );
  });

  it("THRD-01: decodeThreadId returns channel-level ID when no messageId present", () => {
    expect(adapter.decodeThreadId("zoom:only-one-part")).toEqual({
      channelId: "only-one-part",
      messageId: "",
    });
  });

  it("THRD-01: decodeThreadId throws ValidationError on empty channel component", () => {
    expect(() => adapter.decodeThreadId("zoom::msgid")).toThrow(
      ValidationError
    );
  });
});

function makeMockChat(): ChatInstance {
  return {
    processMessage: vi.fn().mockResolvedValue(undefined),
  } as unknown as ChatInstance;
}

describe("ZoomAdapter — bot_notification (WBHK-04)", () => {
  afterEach(() => vi.restoreAllMocks());

  it("WBHK-04: channel message produces correct threadId, text, author", async () => {
    const adapter = createZoomAdapter(TEST_CREDENTIALS);
    const chat = makeMockChat();
    await adapter.initialize(chat);

    const eventTs = 1_712_600_000_000;
    const toJid = "abc123@conference.xmpp.zoom.us";
    const body = JSON.stringify({
      event: "bot_notification",
      event_ts: eventTs,
      payload: {
        accountId: "acct",
        cmd: "hello world",
        robotJid: "bot@xmpp.zoom.us",
        timestamp: eventTs,
        toJid,
        userId: "user-id-1",
        userJid: "user@xmpp.zoom.us",
        userName: "Alice",
      },
    });
    const request = makeZoomRequest(body);
    await adapter.handleWebhook(request);

    expect(chat.processMessage).toHaveBeenCalledOnce();
    const [, threadId, message] = (
      chat.processMessage as ReturnType<typeof vi.fn>
    ).mock.calls[0];
    expect(threadId).toBe(`zoom:${toJid}:${eventTs}`);
    expect(message.text).toBe("hello world");
    expect(message.author.userId).toBe("user-id-1");
    expect(message.author.userName).toBe("Alice");
  });

  it("WBHK-04: DM (toJid ends in @xmpp.zoom.us) uses userJid as channelId", async () => {
    const adapter = createZoomAdapter(TEST_CREDENTIALS);
    const chat = makeMockChat();
    await adapter.initialize(chat);

    const eventTs = 1_712_600_001_000;
    const userJid = "user@xmpp.zoom.us";
    const body = JSON.stringify({
      event: "bot_notification",
      event_ts: eventTs,
      payload: {
        accountId: "acct",
        cmd: "dm message",
        robotJid: "bot@xmpp.zoom.us",
        timestamp: eventTs,
        toJid: userJid, // user JID, not conference JID -> DM
        userId: "user-id-2",
        userJid,
        userName: "Bob",
      },
    });
    const request = makeZoomRequest(body);
    await adapter.handleWebhook(request);

    expect(chat.processMessage).toHaveBeenCalledOnce();
    const [, threadId] = (chat.processMessage as ReturnType<typeof vi.fn>).mock
      .calls[0];
    expect(threadId).toBe(`zoom:${userJid}:${eventTs}`);
  });
});

describe("ZoomAdapter — team_chat.app_mention (WBHK-05)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const CONFERENCE_SUFFIX = "@conference.xmpp.zoom.us";

  function makeMentionBody({
    channelId,
    messageId,
    replyMainId,
  }: {
    channelId: string;
    messageId: string;
    replyMainId?: string;
  }): string {
    return JSON.stringify({
      event: "team_chat.app_mention",
      event_ts: 1_712_600_002_000,
      payload: {
        account_id: "acct",
        by_external_user: false,
        object: {
          channel_id: channelId,
          channel_name: "general",
          date_time: "2024-04-08T12:00:00Z",
          message: replyMainId ? "@bot threaded reply" : "@bot please help",
          message_id: messageId,
          ...(replyMainId ? { reply_main_message_id: replyMainId } : {}),
          timestamp: 1_712_577_600_000,
          type: "to_channel",
        },
        operator: "carol@example.com",
        operator_id: "user-id-3",
        operator_member_id: "member-id-3",
      },
    });
  }

  function mockPostFetch(): ReturnType<typeof vi.fn> {
    return vi.fn().mockResolvedValue({
      json: () => Promise.resolve({ message_id: "bot-reply-uuid" }),
      ok: true,
      status: 200,
      text: () =>
        Promise.resolve(JSON.stringify({ message_id: "bot-reply-uuid" })),
    });
  }

  it("WBHK-05: top-level mention uses the channel JID and the mention message ID", async () => {
    const adapter = createZoomAdapter(TEST_CREDENTIALS);
    const chat = makeMockChat();
    await adapter.initialize(chat);

    const messageId = "5DD614F4-DD19-ABCD-EF12-000000000001";
    const channelId = "channel-id-123";
    const channelJid = `${channelId}${CONFERENCE_SUFFIX}`;
    const request = makeZoomRequest(makeMentionBody({ channelId, messageId }));
    await adapter.handleWebhook(request);

    expect(chat.processMessage).toHaveBeenCalledOnce();
    const [, threadId, message] = (
      chat.processMessage as ReturnType<typeof vi.fn>
    ).mock.calls[0];
    expect(threadId).toBe(`zoom:${channelJid}:${messageId}`);
    expect(message.text).toBe("@bot please help");
    expect(message.author.userId).toBe("user-id-3");
  });

  it("keeps literal text, nested marks and files on a signed mention", async () => {
    const adapter = createZoomAdapter(TEST_CREDENTIALS);
    const chat = makeMockChat();
    await adapter.initialize(chat);
    const payload: ZoomAppMentionPayload = JSON.parse(
      makeMentionBody({ channelId: "test", messageId: "mention" })
    );
    const { object } = payload.payload;
    object.message = "@bot review *this*";
    object.rich_text = [
      { end_position: 11, format_type: "Bold", start_position: 5 },
      {
        end_position: 11,
        format_attr: "https://example.com",
        format_type: "AddLink",
        start_position: 5,
      },
    ];
    object.files = [
      {
        file_id: "file-1",
        file_message_type: "image",
        file_name: "test.png",
        file_size: 42,
        OS_file_type: "PNG",
      },
    ];
    const fetchMock = vi.fn().mockRejectedValue(new Error("unexpected fetch"));
    vi.stubGlobal("fetch", fetchMock);
    const response = await adapter.handleWebhook(
      makeZoomRequest(JSON.stringify(payload))
    );
    expect(response.status).toBe(200);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(chat.processMessage).toHaveBeenCalledOnce();
    const [, , message] = vi.mocked(chat.processMessage).mock.calls[0];
    expect(message).toMatchObject({
      attachments: [
        {
          fetchMetadata: { fileId: "file-1" },
          mimeType: "image/png",
          name: "test.png",
          size: 42,
          type: "image",
        },
      ],
      formatted: root([
        paragraph([
          text("@bot "),
          {
            children: [strong([text("review")])],
            type: "link",
            url: "https://example.com",
          },
          text(" *this*"),
        ]),
      ]),
      raw: payload,
      text: object.message,
    });
  });

  it("WBHK-05-b: threaded mention keys the thread on reply_main_message_id and replies with reply_to", async () => {
    const adapter = createZoomAdapter(TEST_CREDENTIALS);
    const chat = makeMockChat();
    await adapter.initialize(chat);

    const messageId = "reply-uuid-1111";
    const parentId = "parent-uuid-0000";
    const channelId = "channel-id-456";
    const channelJid = `${channelId}${CONFERENCE_SUFFIX}`;
    const request = makeZoomRequest(
      makeMentionBody({ channelId, messageId, replyMainId: parentId })
    );
    await adapter.handleWebhook(request);

    expect(chat.processMessage).toHaveBeenCalledOnce();
    const [, threadId, message] = (
      chat.processMessage as ReturnType<typeof vi.fn>
    ).mock.calls[0];
    expect(threadId).toBe(`zoom:${channelJid}:${parentId}`);
    expect(message.id).toBe(messageId);
    expect(message.raw.payload.object.reply_main_message_id).toBe(parentId);

    const fetchMock = mockPostFetch();
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(adapter, "getAccessToken").mockResolvedValue("test-token");

    await adapter.postMessage(threadId, "Bot thread answer");
    const callBody = JSON.parse(
      (fetchMock.mock.calls[0][1] as { body: string }).body
    ) as Record<string, unknown>;
    expect(callBody.reply_to).toBe(parentId);
    expect(callBody.to_jid).toBe(channelJid);
    expect(callBody).not.toHaveProperty("reply_main_message_id");
  });

  it("WBHK-05-c: top-level mention does not auto-thread the bot's reply", async () => {
    const adapter = createZoomAdapter(TEST_CREDENTIALS);
    const chat = makeMockChat();
    await adapter.initialize(chat);

    const messageId = "mention-uuid-2222";
    const channelId = "channel-id-789";
    const channelJid = `${channelId}${CONFERENCE_SUFFIX}`;
    const request = makeZoomRequest(makeMentionBody({ channelId, messageId }));
    await adapter.handleWebhook(request);

    const [, threadId] = (chat.processMessage as ReturnType<typeof vi.fn>).mock
      .calls[0];
    const fetchMock = mockPostFetch();
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(adapter, "getAccessToken").mockResolvedValue("test-token");

    await adapter.postMessage(threadId, "Bot channel answer");
    const callBody = JSON.parse(
      (fetchMock.mock.calls[0][1] as { body: string }).body
    ) as Record<string, unknown>;
    expect(callBody).not.toHaveProperty("reply_to");
    expect(callBody.to_jid).toBe(channelJid);
  });
});

const POST_MESSAGE_ERROR_PATTERN = /postMessage.*403|403.*postMessage/;
const EDIT_MESSAGE_ERROR_PATTERN = /editMessage.*404|404.*editMessage/;
const DELETE_MESSAGE_ERROR_PATTERN = /deleteMessage.*403|403.*deleteMessage/;

describe("ZoomAdapter — postMessage (MSG-01, MSG-02)", () => {
  function mockFetch(status: number, body: unknown): ReturnType<typeof vi.fn> {
    return vi.fn().mockResolvedValue({
      json: () => Promise.resolve(body),
      ok: status >= 200 && status < 300,
      status,
      text: () => Promise.resolve(JSON.stringify(body)),
    });
  }

  afterEach(() => vi.restoreAllMocks());

  it("MSG-01-a: postMessage to channel JID calls POST to chatbot IM API with Bearer token and to_jid", async () => {
    const fetchMock = mockFetch(200, { message_id: "msg-uuid-123" });
    vi.stubGlobal("fetch", fetchMock);
    const adapter = createZoomAdapter(TEST_CREDENTIALS);
    vi.spyOn(adapter, "getAccessToken").mockResolvedValue("test-token");

    const threadId = "zoom:chan@conference.xmpp.zoom.us:msg-001";
    await adapter.postMessage(threadId, "Hello channel");

    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.zoom.us/v2/im/chat/messages",
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: "Bearer test-token",
        }),
        method: "POST",
      })
    );
    const callBody = JSON.parse(
      (fetchMock.mock.calls[0][1] as { body: string }).body
    ) as Record<string, unknown>;
    expect(callBody).toMatchObject({
      account_id: TEST_CREDENTIALS.accountId,
      robot_jid: TEST_CREDENTIALS.robotJid,
      to_jid: "chan@conference.xmpp.zoom.us",
    });
    expect(callBody).toHaveProperty("content.head.text");
  });

  it("MSG-01-b: postMessage to DM JID calls POST with correct body and no reply field", async () => {
    const fetchMock = mockFetch(200, { message_id: "msg-uuid-123" });
    vi.stubGlobal("fetch", fetchMock);
    const adapter = createZoomAdapter(TEST_CREDENTIALS);
    vi.spyOn(adapter, "getAccessToken").mockResolvedValue("test-token");

    const threadId = "zoom:user@xmpp.zoom.us:msg-002";
    await adapter.postMessage(threadId, "Hello DM");

    const callBody = JSON.parse(
      (fetchMock.mock.calls[0][1] as { body: string }).body
    ) as Record<string, unknown>;
    expect(callBody).toMatchObject({
      account_id: TEST_CREDENTIALS.accountId,
      robot_jid: TEST_CREDENTIALS.robotJid,
      to_jid: "user@xmpp.zoom.us",
    });
    expect(callBody).not.toHaveProperty("reply_main_message_id");
    expect(callBody).not.toHaveProperty("reply_to");
  });

  it("MSG-01-c: postMessage returns RawMessage with id, threadId, and raw", async () => {
    const fetchMock = mockFetch(200, { message_id: "msg-uuid-123" });
    vi.stubGlobal("fetch", fetchMock);
    const adapter = createZoomAdapter(TEST_CREDENTIALS);
    vi.spyOn(adapter, "getAccessToken").mockResolvedValue("test-token");

    const threadId = "zoom:chan@conference.xmpp.zoom.us:msg-003";
    const result = await adapter.postMessage(threadId, "Hello");

    expect(result.id).toBe("msg-uuid-123");
    expect(result.threadId).toBe(threadId);
    expect(result.raw).toEqual({ message_id: "msg-uuid-123" });
  });

  it("MSG-02-a: postMessage with replyTo includes reply_to in body", async () => {
    const fetchMock = mockFetch(200, { message_id: "msg-uuid-456" });
    vi.stubGlobal("fetch", fetchMock);
    const adapter = createZoomAdapter(TEST_CREDENTIALS);
    vi.spyOn(adapter, "getAccessToken").mockResolvedValue("test-token");

    const threadId = "zoom:chan@conference.xmpp.zoom.us:msg-004";
    // Combine a valid postable string shape with metadata for replyTo
    const replyMsg: ZoomMessageWithReply = {
      metadata: { replyTo: "parent-id" },
      raw: "Reply text",
    };
    await adapter.postMessage(
      threadId,
      replyMsg as unknown as import("./index.js").AdapterPostableMessage
    );

    const callBody = JSON.parse(
      (fetchMock.mock.calls[0][1] as { body: string }).body
    ) as Record<string, unknown>;
    expect(callBody.reply_to).toBe("parent-id");
    expect(callBody).not.toHaveProperty("reply_main_message_id");
  });

  it("MSG-01-d: postMessage normalizes a bare channel ID to a JID", async () => {
    const fetchMock = mockFetch(200, { message_id: "msg-uuid-bare" });
    vi.stubGlobal("fetch", fetchMock);
    const adapter = createZoomAdapter(TEST_CREDENTIALS);
    vi.spyOn(adapter, "getAccessToken").mockResolvedValue("test-token");

    const threadId = "zoom:bare-channel-id:msg-006";
    await adapter.postMessage(threadId, "Hello bare channel");

    const callBody = JSON.parse(
      (fetchMock.mock.calls[0][1] as { body: string }).body
    ) as Record<string, unknown>;
    expect(callBody.to_jid).toBe("bare-channel-id@conference.xmpp.zoom.us");
    expect(adapter.isDM(threadId)).toBe(false);
    expect(adapter.channelIdFromThreadId(threadId)).toBe(
      "zoom:bare-channel-id@conference.xmpp.zoom.us"
    );
  });

  it("MSG-02-b: postMessage with replyTo to a DM logs debug warning about THRD-03", async () => {
    const fetchMock = mockFetch(200, { message_id: "msg-uuid-789" });
    vi.stubGlobal("fetch", fetchMock);
    const mockLogger = {
      child: vi.fn().mockReturnThis(),
      debug: vi.fn(),
      error: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
    };
    const adapter = createZoomAdapter({
      ...TEST_CREDENTIALS,
      logger: mockLogger,
    });
    vi.spyOn(adapter, "getAccessToken").mockResolvedValue("test-token");

    const threadId = "zoom:user@xmpp.zoom.us:msg-005";
    // Combine a valid postable string shape with metadata for replyTo
    const replyMsg: ZoomMessageWithReply = {
      metadata: { replyTo: "parent-id" },
      raw: "DM reply",
    };
    await adapter.postMessage(
      threadId,
      replyMsg as unknown as import("./index.js").AdapterPostableMessage
    );

    const debugCalls = mockLogger.debug.mock.calls as [string, ...unknown[]][];
    const hasThrd03Warning = debugCalls.some(
      ([msg]) => typeof msg === "string" && msg.includes("THRD-03")
    );
    expect(hasThrd03Warning).toBe(true);
  });

  it("MSG-04-a: sends is_markdown_support by default and keeps strikethrough text", async () => {
    const fetchMock = mockFetch(200, { message_id: "msg-uuid-md" });
    vi.stubGlobal("fetch", fetchMock);
    const adapter = createZoomAdapter(TEST_CREDENTIALS);
    vi.spyOn(adapter, "getAccessToken").mockResolvedValue("test-token");

    await adapter.postMessage(
      "zoom:chan@conference.xmpp.zoom.us:msg-md",
      "This is ~struck~ text"
    );

    const callBody = JSON.parse(
      (fetchMock.mock.calls[0][1] as { body: string }).body
    ) as {
      content: { head: { text: string } };
      is_markdown_support?: boolean;
    };
    expect(callBody.is_markdown_support).toBe(true);
    expect(callBody.content.head).toEqual({ text: "This is ~struck~ text" });
  });

  it("MSG-04-b: keeps a markdown link's label and makes the URL clickable", async () => {
    const fetchMock = mockFetch(200, { message_id: "msg-uuid-link" });
    vi.stubGlobal("fetch", fetchMock);
    const adapter = createZoomAdapter(TEST_CREDENTIALS);
    vi.spyOn(adapter, "getAccessToken").mockResolvedValue("test-token");

    await adapter.postMessage("zoom:chan@conference.xmpp.zoom.us:msg-link", {
      markdown: "See [the docs](https://example.com) for more",
    } as unknown as import("./index.js").AdapterPostableMessage);

    const callBody = JSON.parse(
      (fetchMock.mock.calls[0][1] as { body: string }).body
    ) as { content: { head: { text: string } } };
    expect(callBody.content.head.text).toBe(
      "See the docs <https://example.com> for more"
    );
  });

  it("MSG-04-d: an { ast } message keeps bold instead of degrading to italic", async () => {
    const fetchMock = mockFetch(200, { message_id: "msg-uuid-ast" });
    vi.stubGlobal("fetch", fetchMock);
    const adapter = createZoomAdapter(TEST_CREDENTIALS);
    vi.spyOn(adapter, "getAccessToken").mockResolvedValue("test-token");

    await adapter.postMessage("zoom:chan@conference.xmpp.zoom.us:msg-ast", {
      ast: root([
        paragraph([strong([text("AST Demo")]), text(" - built with mdast")]),
      ]),
    } as unknown as import("./index.js").AdapterPostableMessage);

    const callBody = JSON.parse(
      (fetchMock.mock.calls[0][1] as { body: string }).body
    ) as { content: { head: { text: string } } };
    // `*AST Demo*` is Zoom bold; `_AST Demo_` would be the round-trip bug.
    expect(callBody.content.head.text).toBe("*AST Demo* - built with mdast");
  });

  it("MSG-04-c: markdownSupport false falls back to structured segments", async () => {
    const fetchMock = mockFetch(200, { message_id: "msg-uuid-plain" });
    vi.stubGlobal("fetch", fetchMock);
    const adapter = createZoomAdapter({
      ...TEST_CREDENTIALS,
      markdownSupport: false,
    });
    vi.spyOn(adapter, "getAccessToken").mockResolvedValue("test-token");

    await adapter.postMessage(
      "zoom:chan@conference.xmpp.zoom.us:msg-plain",
      "**entire line bold**"
    );

    const callBody = JSON.parse(
      (fetchMock.mock.calls[0][1] as { body: string }).body
    ) as {
      content: { head: { text: string } };
      is_markdown_support?: boolean;
    };
    expect(callBody.is_markdown_support).toBeUndefined();
    expect(callBody.content.head).toEqual({ text: "entire line bold" });
  });

  it("zoomFetch-error: non-2xx response throws Error with operation name and status code", async () => {
    const fetchMock = mockFetch(403, { error: "Forbidden" });
    vi.stubGlobal("fetch", fetchMock);
    const adapter = createZoomAdapter(TEST_CREDENTIALS);
    vi.spyOn(adapter, "getAccessToken").mockResolvedValue("test-token");

    const threadId = "zoom:chan@conference.xmpp.zoom.us:msg-006";
    await expect(adapter.postMessage(threadId, "Hello")).rejects.toThrow(
      POST_MESSAGE_ERROR_PATTERN
    );
  });
});

describe("ZoomAdapter — editMessage (MSG-03)", () => {
  function mockFetch(status: number, body: unknown): ReturnType<typeof vi.fn> {
    return vi.fn().mockResolvedValue({
      json: () => Promise.resolve(body),
      ok: status >= 200 && status < 300,
      status,
      text: () => Promise.resolve(JSON.stringify(body)),
    });
  }

  afterEach(() => vi.restoreAllMocks());

  it("MSG-03-a: editMessage calls PUT to chatbot IM API with Bearer token and content head", async () => {
    const fetchMock = mockFetch(204, {});
    vi.stubGlobal("fetch", fetchMock);
    const adapter = createZoomAdapter(TEST_CREDENTIALS);
    vi.spyOn(adapter, "getAccessToken").mockResolvedValue("test-token");

    await adapter.editMessage(
      "zoom:chan@conference.xmpp.zoom.us:msg-to-edit",
      "msg-to-edit",
      "Updated text" as unknown as import("./index.js").AdapterPostableMessage
    );

    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.zoom.us/v2/im/chat/messages/msg-to-edit",
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: "Bearer test-token",
        }),
        method: "PUT",
      })
    );
    const callBody = JSON.parse(
      (fetchMock.mock.calls[0][1] as { body: string }).body
    ) as Record<string, unknown>;
    expect(callBody).toMatchObject({
      account_id: TEST_CREDENTIALS.accountId,
      robot_jid: TEST_CREDENTIALS.robotJid,
    });
    expect(callBody).toHaveProperty("content.head.text");
    expect(callBody).toHaveProperty("is_markdown_support", true);
  });

  it("MSG-03-b: editMessage returns RawMessage with id and threadId (204 No Content)", async () => {
    const fetchMock = mockFetch(204, {});
    vi.stubGlobal("fetch", fetchMock);
    const adapter = createZoomAdapter(TEST_CREDENTIALS);
    vi.spyOn(adapter, "getAccessToken").mockResolvedValue("test-token");

    const threadId = "zoom:chan@conference.xmpp.zoom.us:msg-to-edit";
    const result = await adapter.editMessage(
      threadId,
      "msg-to-edit",
      "Updated text" as unknown as import("./index.js").AdapterPostableMessage
    );

    expect(result.id).toBe("msg-to-edit");
    expect(result.threadId).toBe(threadId);
    expect(result.raw).toEqual({});
  });

  it("MSG-03-error: editMessage throws Error with operation name and status on non-2xx response", async () => {
    const fetchMock = mockFetch(404, { error: "Not Found" });
    vi.stubGlobal("fetch", fetchMock);
    const adapter = createZoomAdapter(TEST_CREDENTIALS);
    vi.spyOn(adapter, "getAccessToken").mockResolvedValue("test-token");

    await expect(
      adapter.editMessage(
        "zoom:chan@conference.xmpp.zoom.us:msg-to-edit",
        "msg-to-edit",
        "Updated text" as unknown as import("./index.js").AdapterPostableMessage
      )
    ).rejects.toThrow(EDIT_MESSAGE_ERROR_PATTERN);
  });
});

describe("ZoomAdapter — deleteMessage (MSG-04)", () => {
  function mockFetch(status: number, body: unknown): ReturnType<typeof vi.fn> {
    return vi.fn().mockResolvedValue({
      json: () => Promise.resolve(body),
      ok: status >= 200 && status < 300,
      status,
      text: () => Promise.resolve(JSON.stringify(body)),
    });
  }

  afterEach(() => vi.restoreAllMocks());

  it("MSG-04-a: deleteMessage calls DELETE to correct URL with Bearer token", async () => {
    const fetchMock = mockFetch(204, {});
    vi.stubGlobal("fetch", fetchMock);
    const adapter = createZoomAdapter(TEST_CREDENTIALS);
    vi.spyOn(adapter, "getAccessToken").mockResolvedValue("test-token");

    await adapter.deleteMessage(
      "zoom:chan@conference.xmpp.zoom.us:msg-to-delete",
      "msg-to-delete"
    );

    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining(
        "https://api.zoom.us/v2/im/chat/messages/msg-to-delete"
      ),
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: "Bearer test-token",
        }),
        method: "DELETE",
      })
    );
  });

  it("MSG-04-b: deleteMessage returns void", async () => {
    vi.stubGlobal("fetch", mockFetch(204, {}));
    vi.spyOn(
      createZoomAdapter(TEST_CREDENTIALS),
      "getAccessToken"
    ).mockResolvedValue("test-token");
    const adapter = createZoomAdapter(TEST_CREDENTIALS);
    vi.spyOn(adapter, "getAccessToken").mockResolvedValue("test-token");
    const result = await adapter.deleteMessage(
      "zoom:chan@conference.xmpp.zoom.us:msg-to-delete",
      "msg-to-delete"
    );
    expect(result).toBeUndefined();
  });

  it("MSG-04-error: deleteMessage throws Error with operation name and status on non-2xx response", async () => {
    const fetchMock = mockFetch(403, { error: "Forbidden" });
    vi.stubGlobal("fetch", fetchMock);
    const adapter = createZoomAdapter(TEST_CREDENTIALS);
    vi.spyOn(adapter, "getAccessToken").mockResolvedValue("test-token");

    await expect(
      adapter.deleteMessage(
        "zoom:chan@conference.xmpp.zoom.us:msg-to-delete",
        "msg-to-delete"
      )
    ).rejects.toThrow(DELETE_MESSAGE_ERROR_PATTERN);
  });
});

describe("ZoomAdapter — Unhandled events and uninitialized adapter safety (THRD-02, THRD-03)", () => {
  afterEach(() => vi.restoreAllMocks());

  it("THRD-03: unknown event is logged at debug and does not throw", async () => {
    const adapter = createZoomAdapter({ ...TEST_CREDENTIALS });
    const debugSpy = vi.spyOn(
      (
        adapter as unknown as {
          config: { logger: { debug: (msg: string, ctx: unknown) => void } };
        }
      ).config.logger,
      "debug"
    );
    const chat = makeMockChat();
    await adapter.initialize(chat);

    const body = JSON.stringify({
      event: "team_chat.some_unknown_event",
      event_ts: 1_712_600_003_000,
      payload: {},
    });
    const request = makeZoomRequest(body);
    const response = await adapter.handleWebhook(request);

    expect(response.status).toBe(200);
    expect(debugSpy).toHaveBeenCalledWith("Unhandled Zoom event", {
      event: "team_chat.some_unknown_event",
    });
    expect(chat.processMessage).not.toHaveBeenCalled();
  });

  it("THRD-02: uninitialized adapter safety — handleWebhook returns 200 without calling processMessage", async () => {
    const adapter = createZoomAdapter(TEST_CREDENTIALS);
    // Do NOT call initialize — chat is null
    const body = JSON.stringify({
      event: "bot_notification",
      event_ts: 1_712_600_004_000,
      payload: {
        accountId: "acct",
        cmd: "hello",
        robotJid: "bot@xmpp.zoom.us",
        timestamp: 1_712_600_004_000,
        toJid: "chan@conference.xmpp.zoom.us",
        userId: "uid",
        userJid: "u@xmpp.zoom.us",
        userName: "Dave",
      },
    });
    const request = makeZoomRequest(body);
    const response = await adapter.handleWebhook(request);
    expect(response.status).toBe(200); // no crash
  });
});

describe("ZoomAdapter — head/body content (issue #46)", () => {
  const threadId = "zoom:chan@conference.xmpp.zoom.us:msg-head";

  const mockFetch = (status: number, body: unknown) =>
    vi.fn().mockResolvedValue(
      new Response(JSON.stringify(body), {
        headers: { "content-type": "application/json" },
        status,
      })
    );

  const post = async (message: Parameters<ZoomAdapter["postMessage"]>[1]) => {
    const fetchMock = mockFetch(200, { message_id: "m" });
    vi.stubGlobal("fetch", fetchMock);
    const adapter = createZoomAdapter(TEST_CREDENTIALS);
    vi.spyOn(adapter, "getAccessToken").mockResolvedValue("test-token");
    await adapter.postMessage(threadId, message);
    return JSON.parse((fetchMock.mock.calls[0][1] as { body: string }).body)
      .content as Record<string, unknown>;
  };

  it("sends a plain thread.post string as the head with no body", async () => {
    expect(await post("Deploy finished")).toEqual({
      head: { text: "Deploy finished" },
    });
  });

  it("splits a Card: title/subtitle -> head, children -> body", async () => {
    const content = await post(
      Card({
        children: [CardText("All 12 services are healthy.")],
        subtitle: "production",
        title: "Deploy finished",
      })
    );
    expect(content).toEqual({
      body: [{ text: "All 12 services are healthy.", type: "message" }],
      head: { sub_head: { text: "production" }, text: "Deploy finished" },
    });
  });

  it("sends a title-only Card as a head with no body", async () => {
    expect(await post(Card({ children: [], title: "Just a title" }))).toEqual({
      head: { text: "Just a title" },
    });
  });

  it("omits the head for a card with no title (Zoom 400s on empty head.text)", async () => {
    expect(await post(Card({ children: [CardText("body only")] }))).toEqual({
      body: [{ text: "body only", type: "message" }],
    });
  });

  it("keeps a subtitle-only card's subtitle as the first body line", async () => {
    expect(
      await post(Card({ children: [CardText("body")], subtitle: "just sub" }))
    ).toEqual({
      body: [{ text: "just sub\n\nbody", type: "message" }],
    });
  });
});
