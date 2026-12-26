import type { TelegramSource } from "@myceliasdk/telegramArchive.ts";
import { z } from "zod";

const endpoint = z.string().url().refine((raw) => {
  const u = new URL(raw);
  return !u.username && !u.password && !u.search && !u.hash &&
    (u.protocol === "https:" || u.protocol === "http:" &&
        ["127.0.0.1", "localhost", "host.docker.internal", "[::1]"].includes(
          u.hostname,
        ));
});
const settings = z.object({
  viewer: endpoint,
  publicUrl: endpoint,
  mcp: z.union([endpoint, z.literal("http://telegram-archive-mcp:8080/mcp")]),
  token: z.string().min(1),
  username: z.string().min(1),
  password: z.string().min(1),
});
export type ArchiveConfig = z.infer<typeof settings>;
export class ArchiveError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}
export interface ArchiveSettings {
  local?: TelegramSource;
  bastion?: ArchiveConfig;
  mac?: ArchiveConfig;
}
export function archiveConfig(): ArchiveSettings {
  let raw;
  try {
    raw = Deno.readTextFileSync(
      Deno.env.get("TELEGRAM_ARCHIVE_CONFIG") || ".env.telegram.local.json",
    );
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) return {};
    throw new Error("Cannot read Telegram Archive configuration");
  }
  try {
    return z.object({
      local: z.enum(["mac", "bastion"]).optional(),
      bastion: settings.optional(),
      mac: settings.optional(),
    })
      .parse(JSON.parse(raw));
  } catch {
    throw new Error("Invalid Telegram Archive configuration");
  }
}
type Tool =
  | "get_chat_stats"
  | "list_chats"
  | "get_messages"
  | "get_message_context"
  | "get_topics"
  | "search_all_chats"
  | "search_messages"
  | "list_folders";
export function parseToolResponse(body: string) {
  const json = body.startsWith("{")
    ? body
    : body.split(/\r?\n/).find((line) => line.startsWith("data:"))?.slice(5);
  const { result } = JSON.parse(json || "{}");
  if (!result?.structuredContent || result.isError) {
    throw new ArchiveError(502, "Archive MCP did not return data");
  }
  return result.structuredContent;
}

export class ArchiveClient {
  readonly publicUrl: string;
  #session?: Promise<string>;
  #config: ArchiveConfig;
  noDownload = true;
  constructor(config: ArchiveConfig) {
    this.#config = config;
    this.publicUrl = config.publicUrl;
  }
  async #login() {
    const { viewer, username, password } = this.#config;
    const response = await fetch(new URL("/api/login", viewer), {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(20000),
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username, password }),
    });
    if (!response.ok || (await response.json()).role !== "viewer") {
      throw new ArchiveError(response.status, "Archive viewer login failed");
    }
    const cookie = response.headers.getSetCookie().find((s) =>
      s.startsWith("viewer_auth=")
    )?.split(";")[0];
    if (!cookie) throw new ArchiveError(401, "Missing viewer session");
    const auth = await fetch(new URL("/api/auth/check", viewer), {
      headers: { cookie },
      redirect: "error",
      signal: AbortSignal.timeout(15000),
    });
    const grant = await auth.json();
    if (!auth.ok || !grant.authenticated || grant.role !== "viewer") {
      throw new ArchiveError(403, "Archive reader required");
    }
    this.noDownload = grant.no_download !== false;
    return cookie;
  }
  async #request(url: URL, range?: string, retry = true): Promise<Response> {
    const session = this.#session ??= this.#login();
    let cookie;
    try {
      cookie = await session;
    } catch (e) {
      if (session === this.#session) this.#session = undefined;
      throw e;
    }
    const media = url.pathname.startsWith("/media/");
    if (media && this.noDownload) {
      throw new ArchiveError(403, "Media unavailable");
    }
    const res = await fetch(url, {
      redirect: "error",
      headers: { cookie, ...(range ? { range } : {}) },
      signal: AbortSignal.timeout(media ? 600000 : 60000),
    });
    if (res.ok) return res;
    await res.body?.cancel();
    if (res.status === 401 && retry) {
      if (session === this.#session) this.#session = undefined;
      return this.#request(url, range, false);
    }
    throw new ArchiveError(res.status, "Viewer HTTP " + res.status);
  }
  async get(path: string, params: Record<string, unknown> = {}) {
    const url = new URL(path, this.#config.viewer);
    if (
      !path.startsWith("/api/") || !url.pathname.startsWith("/api/") ||
      url.origin !== new URL(this.#config.viewer).origin
    ) throw new Error("Invalid viewer path");
    for (const [k, v] of Object.entries(params)) {
      if (v != null) url.searchParams.set(k, String(v));
    }
    const response = await this.#request(url);
    return await response.json();
  }
  async media(path: string, range?: string) {
    const url = new URL(path, this.#config.viewer);
    if (
      url.origin !== new URL(this.#config.viewer).origin ||
      !url.pathname.startsWith("/media/") || !path.startsWith("/media/")
    ) throw new ArchiveError(404, "Invalid attachment");
    return await this.#request(url, range);
  }
  async tool(
    name: Tool,
    args: Record<string, unknown> = {},
    timeoutMs = 45000,
  ) {
    const response = await fetch(this.#config.mcp, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        authorization: "Bearer " + this.#config.token,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2025-11-25",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new ArchiveError(
        response.status,
        "Archive MCP HTTP " + response.status,
      );
    }
    return parseToolResponse((await response.text()).trim());
  }
}

const clients = new Map<TelegramSource, ArchiveClient>();
export function clientFor(source: TelegramSource) {
  const cached = clients.get(source);
  if (cached) return cached;
  const cfg = archiveConfig()[source];
  if (!cfg) throw new ArchiveError(503, "Telegram Archive is not configured");
  const client = new ArchiveClient(cfg);
  clients.set(source, client);
  return client;
}
