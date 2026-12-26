import type { Db } from "mongodb";
import type {
  TelegramAPI,
  TelegramSource,
  TelegramStatus,
} from "@myceliasdk/telegramArchive.ts";
import { archiveConfig, ArchiveError, type ArchiveSettings } from "./client.ts";
import { tables } from "./db.ts";
import { clearProviderAccess } from "./projection.ts";

type Mode = TelegramStatus["mode"];
interface Selection {
  _id: "selection";
  preferred?: TelegramSource;
  settings?: Partial<Record<TelegramSource, { enabled: boolean; mode: Mode }>>;
}
const selection = (db: Db) => db.collection<Selection>("providers");
export const names = ["mac", "bastion"] as const;
export type Provider =
  & Pick<TelegramStatus, "source" | "configured" | "mode">
  & {
    enabled: boolean;
    isDefault: boolean;
    local: boolean;
  };

// The host identity belongs to this installation, never to the browser or
// a copied database. Remember the user's choices separately for each host.
export function resolveProviders(
  cfg: ArchiveSettings,
  saved?: Selection | null,
): Provider[] {
  const local = cfg.local ?? (cfg.mac || !cfg.bastion ? "mac" : "bastion");
  const options: Provider[] = names.map((source) => {
    const s = saved?.settings?.[source];
    return {
      source,
      configured: !!cfg[source],
      local: source === local,
      enabled: !!cfg[source] && (s?.enabled ?? source === local),
      mode: s?.mode ?? (source === local ? "full" : "on-demand"),
      isDefault: false,
    };
  });
  const allowed = options.filter((o) => o.enabled);
  const preferred = allowed.find((o) => o.source === saved?.preferred) ??
    allowed.find((o) => o.local) ?? allowed[0];
  if (preferred) preferred.isDefault = true;
  return options;
}

export async function providers(db: Db, cfg = archiveConfig()) {
  return resolveProviders(
    cfg,
    await selection(db).findOne({ _id: "selection" }),
  );
}

export function selected(list: Provider[], source?: TelegramSource) {
  const p = list.find((x) => source ? x.source === source : x.isDefault);
  if (!p?.enabled) {
    throw new ArchiveError(403, "Telegram provider is disconnected");
  }
  return p;
}

export async function changeProvider(
  root: Db,
  db: Db,
  input: TelegramAPI["provider"][0],
  cfg = archiveConfig(),
) {
  const source = input.source;
  if (!cfg[source] && input.enabled !== false) {
    throw new ArchiveError(400, "Reader is not configured");
  }
  const session = root.client.startSession();
  try {
    return await session.withTransaction(async () => {
      const stored = await selection(db).findOne({ _id: "selection" }, {
        session,
      });
      const current = resolveProviders(cfg, stored).find((p) =>
        p.source === source
      )!;
      const enabled = input.enabled ?? current.enabled;
      const mode = input.mode ?? current.mode;
      if (input.makeDefault && !enabled) {
        throw new ArchiveError(400, "Connect this reader first");
      }
      const updated: Selection = {
        _id: "selection",
        settings: { ...stored?.settings, [source]: { enabled, mode } },
        preferred: input.makeDefault ? source : stored?.preferred,
      };
      updated.preferred = resolveProviders(cfg, updated).find((x) =>
        x.isDefault
      )?.source;
      await selection(db).replaceOne({ _id: "selection" }, updated, {
        upsert: true,
        session,
      });
      const { state, chats } = tables(db);
      if (!enabled) await clearProviderAccess(root, db, source, session);
      else if (!current.enabled) {
        await chats.updateMany(
          { source },
          { $unset: { providerDisabled: "" } },
          { session },
        );
      }
      if (current.enabled !== enabled || current.mode !== mode) {
        // Stop a previous full run at the next request boundary. Its history
        // cursor is retained so selecting full history again is resumable.
        await state.updateOne({ _id: source }, {
          $set: {
            paused: false,
            phase: enabled ? "idle" : "disconnected",
            catalogRequested: enabled && !current.enabled,
          },
          $unset: {
            retry: "",
            lastError: "",
            ...(enabled && !current.enabled ? { lastCatalog: "" } : {}),
          },
        }, { upsert: true, session });
      }
      return enabled &&
        (!current.enabled || current.mode !== mode && mode === "full");
    });
  } finally {
    await session.endSession();
  }
}

export async function nextProvider(db: Db, cfg = archiveConfig()) {
  const list = (await providers(db, cfg)).filter((p) => p.enabled);
  const now = new Date().toISOString();
  const { state, chats } = tables(db);
  const ready = [];
  for (const item of list) {
    const s = await state.findOne({ _id: item.source });
    if (
      s?.paused || (s?.retry && s.retry > now) ||
      (s?.runningUntil && s.runningUntil > now)
    ) continue;
    if (
      item.mode !== "full" && !s?.catalogRequested && !s?.scan &&
      !(await chats.findOne({
        source: item.source,
        ai: true,
        aiPending: true,
        revoked: { $ne: true },
      }))
    ) continue;
    ready.push({ item, attempt: s?.attemptAt ?? "" });
  }
  // Rotate full readers after each batch so neither can starve the other.
  return ready.sort((a, b) =>
    a.attempt.localeCompare(b.attempt) ||
    Number(b.item.isDefault) - Number(a.item.isDefault)
  )[0]?.item;
}
