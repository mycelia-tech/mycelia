import { useIsMutating, useMutation, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { Pause, Play, RefreshCw } from "lucide-react";
import type { TelegramAPI, TelegramStatus } from "@myceliasdk/telegramArchive.ts";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { selectedTelegramArchive, useTelegramKey, useTelegramStatus } from "@/hooks/useTelegramArchive";
import { formatTime } from "@/lib/formatTime";
import { telegram } from "@/lib/telegramArchive";

type Command = TelegramAPI["control"][0]["command"];
type ProviderChange = Omit<TelegramAPI["provider"][0], "source">;

function SyncRow({ status, compact, isDefault }: {
  status: TelegramStatus;
  compact: boolean;
  isDefault: boolean;
}) {
  const key = useTelegramKey();
  const client = useQueryClient();
  const { source, paused, phase, lastError, lastSuccess, lastCheck } = status;
  const enabled = status.enabled !== false;
  const full = status.mode === "full";
  const label = source === "mac" ? "Mac" : "Bastion";
  const busy = useIsMutating({ mutationKey: key }) > 0;
  const control = useMutation({
    mutationKey: key,
    mutationFn: async (change: Command | ProviderChange) =>
      typeof change === "string"
        ? await telegram("control", { source, command: change })
        : await telegram("provider", { source, ...change }),
    onSuccess: async (updated, change) => {
      const queryKey = [...key, "status"];
      await client.cancelQueries({ queryKey });
      if ("sources" in updated) {
        // Changing one connection can also change the default for the other one.
        client.setQueryData(queryKey, updated);
        client.removeQueries({ queryKey: key, type: "inactive" });
        if (typeof change !== "string" && change.enabled === false) {
          client.removeQueries({ queryKey: ["memory-search", key[1]] });
        }
        await client.invalidateQueries({ queryKey: key, refetchType: "none" });
      } else {
        client.setQueryData<TelegramAPI["status"][1]>(
          queryKey,
          (prev) => prev && { sources: prev.sources.map((item) => item.source === source ? updated : item) },
        );
      }
      await client.invalidateQueries({ queryKey });
    },
  });
  const total = status.totalChats ?? status.chats;
  return (
    <section
      aria-label={`Telegram Archive · ${label}`}
      className="flex min-w-0 flex-wrap items-center justify-between gap-3 rounded-lg border bg-card p-3 text-sm"
    >
      <div className="min-w-0 flex-1 basis-64 space-y-1.5">
        <div className="flex flex-wrap items-center gap-2">
          {enabled
            ? (
              <Link
                className="font-semibold hover:underline"
                to={compact ? "/settings/telegram-archive" : "/messaging?source=" + source}
              >
                {compact && "Telegram Archive · "}
                {label}
              </Link>
            )
            : <span className="font-semibold">{label}</span>}
          {status.local && <Badge variant="outline">Local</Badge>}
          {isDefault && <Badge>Default</Badge>}
          <Badge variant={enabled && lastError ? "destructive" : "secondary"}>
            {!enabled
              ? "Disabled"
              : paused && full
              ? "Paused"
              : phase.charAt(0).toUpperCase() + phase.slice(1)}
          </Badge>
          {!compact && enabled && (
            <span className="text-muted-foreground">
              MCP {status.mcp ? "connected" : lastCheck ? "unavailable" : "not checked"}
            </span>
          )}
          {!compact && (
            <label className="ml-auto flex items-center gap-2">
              Enabled
              <Switch
                aria-label={`Enable ${label} archive`}
                className="data-[state=unchecked]:bg-muted-foreground/30"
                checked={enabled}
                disabled={busy}
                onCheckedChange={(value) => control.mutate({ enabled: value })}
              />
            </label>
          )}
        </div>
        {!compact && (
          <div className="flex flex-wrap items-center gap-2 py-1">
            <label className="flex min-w-0 flex-wrap items-center gap-2">
              Import
              <select
                aria-label={`Import mode for ${label}`}
                className="h-9 max-w-full rounded-md border bg-card px-2"
                value={status.mode}
                disabled={busy}
                onChange={(event) => control.mutate({ mode: event.target.value as TelegramStatus["mode"] })}
              >
                <option value="full">Full history · automatic</option>
                <option value="on-demand">On demand</option>
              </select>
            </label>
            {enabled && !isDefault && (
              <Button
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() => control.mutate({ makeDefault: true })}
              >
                Make default
              </Button>
            )}
          </div>
        )}
        {enabled && (
          <>
            <p className="tabular-nums">
              {full
                ? `${status.completeChats.toLocaleString()} of ${total.toLocaleString()} chats complete`
                : `${status.chats.toLocaleString()} chats`}
              {" · "}
              {status.messages == null
                ? "Message count unavailable"
                : `${full ? "≈" : ""}${status.messages.toLocaleString()} messages`}
            </p>
            {full && total > 0 && (
              <progress
                aria-label={`${label} history coverage`}
                className="block h-1.5 w-full max-w-md overflow-hidden rounded-full accent-primary"
                value={status.completeChats}
                max={total}
              />
            )}
            {!compact && (
              <p className="text-xs text-muted-foreground">
                {full && (
                  <>
                    {status.verifiedChats.toLocaleString()} verified
                    {" · "}
                    <span className={status.mismatches ? "text-destructive" : ""}>
                      {status.mismatches.toLocaleString()}{" "}
                      {status.mismatches === 1 ? "mismatch" : "mismatches"}
                    </span>
                    {" · "}
                  </>
                )}
                {status.aiChats.toLocaleString()} enabled for AI
              </p>
            )}
            <p className="text-xs text-muted-foreground">
              Last success {lastSuccess ? formatTime(lastSuccess) : "—"}
              {!compact && <>{" · "}Last check {lastCheck ? formatTime(lastCheck) : "—"}</>}
            </p>
          </>
        )}
        {enabled && lastError && <p className="break-words text-xs text-destructive">{lastError}</p>}
        {control.isError && (
          <p role="alert" className="text-sm text-destructive">
            Archive request failed. Check the connection and retry.
          </p>
        )}
        {control.isSuccess && !lastError && status.mcp && control.variables === "test" && (
          <p role="status" className="text-xs">Connection test succeeded.</p>
        )}
        {control.isSuccess && !lastError && control.variables === "sync" && (
          <p role="status" className="text-xs">{full ? "Sync requested." : "Catalog refresh requested."}</p>
        )}
      </div>
      {enabled && (
        <div className="flex flex-wrap gap-2">
          {!compact && (
            <Button
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() => control.mutate("test")}
            >
              Test connection
            </Button>
          )}
          {full && (
            <Button
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() => control.mutate(paused ? "resume" : "pause")}
            >
              {paused
                ? (
                  <>
                    <Play /> Resume
                  </>
                )
                : (
                  <>
                    <Pause /> Pause
                  </>
                )}
            </Button>
          )}
          <Button
            size="sm"
            variant={full ? "default" : "outline"}
            disabled={busy || (full && paused)}
            onClick={() => control.mutate("sync")}
          >
            <RefreshCw className={control.isPending && control.variables === "sync" ? "animate-spin" : ""} />
            {full ? "Run now" : "Refresh catalog"}
          </Button>
        </div>
      )}
    </section>
  );
}

export function TelegramSyncStatus({ compact = false }: { compact?: boolean }) {
  const status = useTelegramStatus(true);
  const primary = selectedTelegramArchive(status.data?.sources);
  const sources = status.data?.sources.filter((s) =>
    s.configured && (!compact || (s.enabled !== false && s.mode === "full"))
  );
  if (compact && !sources?.length) return null;
  return (
    <div className="space-y-2">
      {status.isPending && <p role="status">Checking archive status…</p>}
      {status.isError && (
        <p role="alert" className="text-sm text-destructive">
          {status.data ? "Archive status is stale." : "Cannot load archive status."}{" "}
          <button type="button" className="underline" onClick={() => void status.refetch()}>Retry</button>
        </p>
      )}
      {sources?.map((s) => (
        <SyncRow key={s.source} status={s} compact={compact} isDefault={s.source === primary?.source} />
      ))}
    </div>
  );
}
