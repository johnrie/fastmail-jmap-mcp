import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

export function ok(data: unknown): CallToolResult {
  return {
    content: [{ type: "text", text: typeof data === "string" ? data : JSON.stringify(data, null, 2) }],
  };
}

/** Wrap a tool handler so thrown errors become MCP tool errors the model can read and recover from. */
export function handler<A>(fn: (args: A) => Promise<unknown>): (args: A) => Promise<CallToolResult> {
  return async (args: A) => {
    try {
      return ok(await fn(args));
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return { content: [{ type: "text", text: `Error: ${msg}` }], isError: true };
    }
  };
}

/** JMAP UTCDate: RFC 3339 in UTC, no fractional seconds. */
export function toUTCDate(input: string): string {
  const d = new Date(input);
  if (Number.isNaN(d.getTime())) throw new Error(`Invalid date: "${input}"`);
  return d.toISOString().replace(/\.\d{3}Z$/, "Z");
}

export interface EmailAddress {
  name?: string | null;
  email: string;
}

export function fmtAddrs(list?: EmailAddress[] | null): string | undefined {
  if (!list?.length) return undefined;
  return list.map((a) => (a.name ? `${a.name} <${a.email}>` : a.email)).join(", ");
}

/** Parse "Name <a@b.c>" or "a@b.c". */
export function parseAddr(s: string): EmailAddress {
  const m = s.match(/^\s*(?:"?([^"<]*?)"?\s*)?<([^>]+)>\s*$/);
  const addr = m ? { name: m[1]?.trim() || null, email: m[2].trim() } : { name: null, email: s.trim() };
  if (!/^[^\s@]+@[^\s@]+$/.test(addr.email)) throw new Error(`Invalid email address: "${s}"`);
  return addr;
}

export function htmlToText(html: string): string {
  return html
    .replace(/<(style|script|head)[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|tr|li|h[1-6]|blockquote)>/gi, "\n")
    .replace(/<li[^>]*>/gi, "• ")
    .replace(/<a\s[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, (_, href, text) =>
      text.trim() && !href.startsWith("mailto:") && text.trim() !== href ? `${text} (${href})` : text,
    )
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function truncate(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max)}\n… [truncated ${s.length - max} chars]` : s;
}
