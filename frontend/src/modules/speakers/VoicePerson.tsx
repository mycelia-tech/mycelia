import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { Link2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { callResource } from "@/lib/api";
import { normalizeObjectId } from "@/lib/diarization";
import {
  loadVoiceProfiles,
  voiceIdentityKeys,
  type VoiceProfile,
} from "@/lib/voiceIdentity";
import { withVoiceProfile } from "@/lib/voiceProfileNavigation";

type Person = { _id: unknown; name: string; aliases?: string[] };
const projection = { name: 1, aliases: 1 };
const livePerson = { isPerson: true, deleted: { $ne: true }, mergedInto: null };

export function PersonVoices({ personId }: { personId: string }) {
  const profiles = useQuery({
    queryKey: voiceIdentityKeys.profiles,
    queryFn: loadVoiceProfiles,
  });
  const linked = profiles.data?.filter((p) =>
    normalizeObjectId(p.personId) === personId &&
    !p.archivedAt && p.lifecycleStatus !== "archived" && p.status !== "archived"
  );
  if (!linked?.length) return null;
  return (
    <section className="flex flex-wrap items-center gap-3 rounded-lg border bg-card p-3 text-sm">
      <h2 className="font-semibold">Voice</h2>
      {linked.map((p) => (
        <Link
          className="text-primary hover:underline"
          key={String(p._id)}
          to={withVoiceProfile("/speakers", normalizeObjectId(p._id))}
        >
          {p.name} · Conversations & clips
        </Link>
      ))}
    </section>
  );
}

export function VoicePerson({ profile }: { profile: VoiceProfile }) {
  const client = useQueryClient();
  const profileId = normalizeObjectId(profile._id)!;
  const personId = normalizeObjectId(profile.personId);
  const [editing, setEditing] = useState(false);
  const [search, setSearch] = useState(profile.name);
  const [term, setTerm] = useState("");
  useEffect(() => {
    const timer = setTimeout(() => setTerm(search.trim()), 300);
    return () => clearTimeout(timer);
  }, [search]);
  const person = useQuery({
    queryKey: ["voice-person", personId],
    enabled: !!personId,
    queryFn: () =>
      callResource("mongo", {
        action: "findOne",
        collection: "objects",
        query: { ...livePerson, _id: { $oid: personId } },
        options: { projection },
      }) as Promise<Person | null>,
  });
  const results = useQuery({
    queryKey: ["voice-person-search", term],
    enabled: editing && term.length >= 2 && search.trim() === term,
    queryFn: ({ signal }) => {
      const match = {
        $regex: term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
        $options: "i",
      };
      return callResource("mongo", {
        action: "find",
        collection: "objects",
        query: {
          ...livePerson,
          $or: [{ name: match }, { aliases: match }],
        },
        options: { projection, limit: 12, sort: { name: 1 }, maxTimeMS: 5000 },
      }, { signal }) as Promise<Person[]>;
    },
    retry: false,
  });
  const link = useMutation({
    mutationFn: (id: string | null) =>
      callResource("speaker-segments", {
        action: "link-person",
        profileId,
        personId: id,
        previousPersonId: personId,
      }),
    onSuccess: () => setEditing(false),
    onSettled: () =>
      client.invalidateQueries({ queryKey: voiceIdentityKeys.profiles }),
  });
  return (
    <div className="text-sm">
      <div className="flex flex-wrap items-center gap-2">
        {personId && (person.data
          ? (
            <Link
              className="font-medium text-primary hover:underline"
              to={"/objects/" + personId}
            >
              {person.data.name} · Person
            </Link>
          )
          : (
            <span>
              {person.isLoading ? "Loading person…" : "Person unavailable"}
            </span>
          ))}
        <button
          type="button"
          aria-expanded={editing}
          className="inline-flex items-center gap-1 text-muted-foreground hover:text-primary"
          onClick={() => {
            setEditing(!editing);
            link.reset();
          }}
          disabled={link.isPending}
        >
          <Link2 className="size-3.5" />
          {editing ? "Close" : personId ? "Edit link" : "Link to a person"}
        </button>
      </div>
      {editing && (
        <div className="mt-2 space-y-2 rounded-lg border p-3">
          <p>
            Choose a person to connect this voice to their notes, relationships
            and Telegram.
          </p>
          <Input
            aria-label="Find person"
            placeholder="Name or alias"
            value={search}
            maxLength={100}
            onChange={(e) => setSearch(e.target.value)}
          />
          {search.trim().length < 2
            ? "Enter at least two characters"
            : results.isError
            ? (
              <Button
                variant="outline"
                onClick={() => void results.refetch()}
              >
                Retry search
              </Button>
            )
            : term !== search.trim() || results.isLoading
            ? "Searching…"
            : !results.data?.length
            ? "No people found"
            : results.data.map((row) => {
              const id = normalizeObjectId(row._id)!;
              return (
                <div
                  className="flex items-center justify-between gap-2"
                  key={id}
                >
                  <Link
                    className="min-w-0 break-words hover:underline"
                    to={"/objects/" + id}
                  >
                    {row.name}{" "}
                    <span className="text-xs text-muted-foreground">
                      {row.aliases?.slice(0, 2).join(", ")} · {id.slice(-6)}
                    </span>
                  </Link>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={id === personId || link.isPending}
                    onClick={() => link.mutate(id)}
                  >
                    {id === personId
                      ? "Linked"
                      : personId
                      ? "Replace link"
                      : "Link"}
                  </Button>
                </div>
              );
            })}
          {personId && (
            <Button
              variant="ghost"
              size="sm"
              disabled={link.isPending}
              onClick={() => link.mutate(null)}
            >
              Unlink person
            </Button>
          )}
          {link.isError && <p role="alert">{link.error.message}</p>}
        </div>
      )}
    </div>
  );
}
