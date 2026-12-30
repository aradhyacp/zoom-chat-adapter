import type { Attachment } from "chat";
import type { ListItem, Paragraph, PhrasingContent, Root } from "mdast";
import type { UnderlineNode, ZoomFileInfo, ZoomRichTextSpan } from "./types.js";

// Each layer clips its children to its range. A crossing inner mark resumes
// outside its parent. Links never nest.
const marks = [
  ["AddLink", "link"],
  ["Bold", "strong"],
  ["Italic", "emphasis"],
  ["Strikethrough", "delete"],
  ["Underline", "underline"],
] as const;

// Consume each kind from left to right. A span may cross inline or line
// boundaries, so pop it only once its end has passed. Ties keep input order.
function spanReader(text: string, ranges: ZoomRichTextSpan[]) {
  const byKind = new Map<ZoomRichTextSpan["format_type"], ZoomRichTextSpan[]>();
  const sorted = ranges
    .filter((span) => validSpan(text, span))
    .sort((a, b) => a.start_position - b.start_position)
    .reverse();
  for (const span of sorted) {
    const stack = byKind.get(span.format_type) ?? [];
    stack.push(span);
    byKind.set(span.format_type, stack);
  }
  return (
    kind: ZoomRichTextSpan["format_type"],
    start: number,
    end: number
  ) => {
    const stack = byKind.get(kind);
    let span = stack?.at(-1);
    while (span && span.end_position <= start) {
      stack?.pop();
      span = stack?.at(-1);
    }
    return span && span.start_position < end ? span : undefined;
  };
}

function inline(
  text: string,
  read: ReturnType<typeof spanReader>,
  start: number,
  end: number,
  depth = 0
): PhrasingContent[] {
  const mark = marks[depth];
  if (!mark) {
    return [{ type: "text", value: text.slice(start, end) }];
  }
  const next = (a: number, b: number) => inline(text, read, a, b, depth + 1);
  const nodes: PhrasingContent[] = [];
  const [kind, type] = mark;
  let cursor = start;
  while (cursor < end) {
    const span = read(kind, cursor, end);
    if (!span) {
      nodes.push(...next(cursor, end));
      break;
    }
    const from = Math.max(cursor, span.start_position);
    if (cursor < from) {
      nodes.push(...next(cursor, from));
    }
    cursor = Math.min(end, span.end_position);
    const children = next(from, cursor);
    if (type === "link") {
      nodes.push({ children, type, url: span.format_attr ?? "" });
    } else if (type === "underline") {
      // The adapter already supports this local extension in ZoomFormatConverter.
      const node: UnderlineNode = { children, type };
      nodes.push(node as unknown as PhrasingContent);
    } else {
      nodes.push({ children, type });
    }
  }
  return nodes;
}

const prefixes = {
  BulletedList: /^\s*[-+*•]\s+/,
  NumberedList: /^\s*\d+[.)]\s+/,
  Quote: /^>\s+/,
};

const HTTP_URL = /^https?:\/\/[^\s<>]+$/i;

// JS slice offsets are UTF-16. Never cut a surrogate pair in half.
function isBoundary(text: string, i: number): boolean {
  return (
    Number.isInteger(i) &&
    i >= 0 &&
    i <= text.length &&
    (text.codePointAt(i - 1) ?? 0) <= 0xff_ff
  );
}

function validSpan(text: string, span: ZoomRichTextSpan): boolean {
  if (
    !(
      span &&
      isBoundary(text, span.start_position) &&
      isBoundary(text, span.end_position) &&
      span.start_position < span.end_position
    )
  ) {
    return false;
  }
  if (span.format_type !== "AddLink") {
    return true;
  }
  const url = span.format_attr;
  return typeof url === "string" && HTTP_URL.test(url) && URL.canParse(url);
}

export function mentionAst(
  text: string,
  ranges?: ZoomRichTextSpan[]
): Root | undefined {
  if (!(Array.isArray(ranges) && ranges.length)) {
    return;
  }

  const read = spanReader(text, ranges);
  const root: Root = { children: [], type: "root" };
  let offset = 0;
  for (const line of text.split("\n")) {
    const end = offset + line.length - (line.endsWith("\r") ? 1 : 0);
    const block = (["Quote", "NumberedList", "BulletedList"] as const).find(
      (kind) => read(kind, offset, end)
    );
    const prefix = block ? line.match(prefixes[block])?.[0] : undefined;
    const paragraph: Paragraph = {
      children: inline(text, read, offset + (prefix?.length ?? 0), end),
      type: "paragraph",
    };
    offset += line.length + 1;
    if (!block) {
      root.children.push(paragraph);
    } else if (block === "Quote") {
      root.children.push({ children: [paragraph], type: "blockquote" });
    } else {
      const ordered = block === "NumberedList";
      const previous = root.children.at(-1);
      const item: ListItem = { children: [paragraph], type: "listItem" };
      if (previous?.type === "list" && previous.ordered === ordered) {
        previous.children.push(item);
      } else {
        root.children.push({ children: [item], ordered, type: "list" });
      }
    }
  }
  return root;
}

const mimeTypes = new Map([
  ["png", "image/png"],
  ["jpg", "image/jpeg"],
  ["jpeg", "image/jpeg"],
  ["gif", "image/gif"],
  ["webp", "image/webp"],
  ["mp3", "audio/mpeg"],
  ["m4a", "audio/mp4"],
  ["wav", "audio/wav"],
  ["pdf", "application/pdf"],
  ["txt", "text/plain"],
]);

const fileKinds = new Map<string, Attachment["type"]>([
  ["image", "image"],
  ["screen shot", "image"],
  ["audio", "audio"],
  ["audio v2", "audio"],
]);

const MIME_TYPE = /^[a-z\d.+-]+\/[a-z\d.+-]+$/i;

export function mentionFiles(files?: ZoomFileInfo[]): Attachment[] {
  if (!Array.isArray(files)) {
    return [];
  }
  return files
    .filter((f) => typeof f?.file_id === "string" && f.file_id.trim())
    .map((file) => {
      const kind = file.file_message_type;
      const ext =
        typeof file.OS_file_type === "string"
          ? file.OS_file_type.toLowerCase()
          : "";
      return {
        fetchMetadata: { fileId: file.file_id },
        mimeType: MIME_TYPE.test(ext) ? ext : mimeTypes.get(ext),
        name: typeof file.file_name === "string" ? file.file_name : undefined,
        size:
          Number.isSafeInteger(file.file_size) && file.file_size >= 0
            ? file.file_size
            : undefined,
        type: fileKinds.get(kind) ?? "file",
      };
    });
}
