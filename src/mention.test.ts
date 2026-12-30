import { emphasis, paragraph, root, strong, text } from "chat";
import { describe, expect, it } from "vitest";
import { mentionAst, mentionFiles } from "./mention.js";
import type { ZoomFileInfo, ZoomRichTextSpan } from "./types.js";

function span(
  format_type: ZoomRichTextSpan["format_type"],
  start_position: number,
  end_position: number,
  format_attr?: string
): ZoomRichTextSpan {
  return { end_position, format_attr, format_type, start_position };
}

describe("app mention formatting", () => {
  it("splits crossing marks in fixed order without slicing emoji", () => {
    const spans = [
      span("Italic", 3, 5),
      span("Bold", 2, 4),
      span("Strikethrough", 4, 5),
      span("Underline", 4, 5),
      span("Italic", 0, 1),
    ];
    const ast = mentionAst("🚀abc", spans);
    expect(ast).toEqual(mentionAst("🚀abc", spans.reverse()));
    const underlined = { children: [text("c")], type: "underline" };
    expect(ast?.children[0]).toEqual({
      children: [
        text("🚀"),
        strong([text("a"), emphasis([text("b")])]),
        {
          children: [{ children: [underlined], type: "delete" }],
          type: "emphasis",
        },
      ],
      type: "paragraph",
    });
  });

  it("groups list items, respects CRLF offsets and keeps literal characters", () => {
    const ast = mentionAst("- a\r\n- b\n1. c\n> d\n*e*", [
      span("BulletedList", 0, 8),
      span("NumberedList", 9, 13),
      span("Quote", 14, 17),
      span("Paragraph", 18, 21),
      span("Bold", 7, 8),
      span("FontColor", 18, 21),
      span("FontSize", 18, 21),
      span("BackgroundColor", 18, 21),
      span("LeftIndent", 18, 21),
      span("AddLink", 18, 21),
    ]);
    expect(ast?.children).toEqual([
      {
        children: [
          { children: [paragraph([text("a")])], type: "listItem" },
          { children: [paragraph([strong([text("b")])])], type: "listItem" },
        ],
        ordered: false,
        type: "list",
      },
      {
        children: [{ children: [paragraph([text("c")])], type: "listItem" }],
        ordered: true,
        type: "list",
      },
      { children: [paragraph([text("d")])], type: "blockquote" },
      paragraph([text("*e*")]),
    ]);
  });

  it("gives the earliest link the shared text and discards invalid ranges", () => {
    const first = "https://first.example";
    const second = "https://second.example";
    const ast = mentionAst("abcdef", [
      span("AddLink", 2, 6, second),
      span("AddLink", 0, 4, first),
      span("AddLink", 0, 4, second),
      span("Bold", -1, 5),
      span("Italic", 1, 7),
      span("Strikethrough", 5, 3),
    ]);
    expect(ast).toEqual(
      root([
        paragraph([
          { children: [text("abcd")], type: "link", url: first },
          { children: [text("ef")], type: "link", url: second },
        ]),
      ])
    );
  });

  it("keeps labels literal when a link has no valid HTTP(S) destination", () => {
    const literal = "**hello**";
    for (const attr of [
      "javascript:void(0)",
      "https://",
      "",
      "https://example.invalid/a b",
    ]) {
      expect(
        mentionAst(literal, [span("AddLink", 0, literal.length, attr)])
      ).toEqual(root([paragraph([text(literal)])]));
    }
  });

  it("prioritizes quote over numbered and bulleted lists and continues marks across lines", () => {
    const ast = mentionAst("one\ntwo", [
      span("BulletedList", 0, 7),
      span("NumberedList", 0, 7),
      span("Quote", 0, 3),
      span("Bold", 0, 7),
    ]);
    expect(ast?.children).toMatchObject([
      { children: [paragraph([strong([text("one")])])], type: "blockquote" },
      {
        children: [{ children: [paragraph([strong([text("two")])])] }],
        ordered: true,
        type: "list",
      },
    ]);
  });

  it("uses the existing parser for missing or empty rich text", () => {
    expect(mentionAst("**plain**")).toBeUndefined();
    expect(mentionAst("**plain**", [])).toBeUndefined();
  });
});

describe("app mention files", () => {
  it("maps all Zoom kinds and preserves zero-byte files without downloads", () => {
    const kinds: ZoomFileInfo["file_message_type"][] = [
      "audio",
      "audio v2",
      "file",
      "code snippet",
      "image",
      "screen shot",
    ];
    const files = kinds.map((kind) => ({
      file_id: kind,
      file_message_type: kind,
      file_name: "test",
      file_size: 0,
      OS_file_type: "unknown",
    }));
    const result = mentionFiles(files);
    expect(result.map((a) => a.type)).toEqual([
      "audio",
      "audio",
      "file",
      "file",
      "image",
      "image",
    ]);
    expect(result.map((a) => a.fetchMetadata?.fileId)).toEqual(kinds);
    expect(result.every((a) => a.size === 0 && !a.fetchData)).toBe(true);
  });
});
