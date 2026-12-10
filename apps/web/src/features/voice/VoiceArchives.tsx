import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Archive, ArrowLeft, Pencil, Trash2 } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import { api } from "@/lib/api";
import type { VoiceRoomArchiveDto, VoiceRoomArchiveMetaDto } from "@/types/api";
import { VoiceChatFeed } from "./VoiceChatFeed";
import type { VoiceTranscriptItem } from "./model";

export const voiceArchivesQueryKey = (roomId: string) => ["voice-room-archives", roomId] as const;

/** Map archived room turns to read-only transcript rows. They never reach a live agent. */
export function archiveTurnsToTranscript(archive: VoiceRoomArchiveDto): VoiceTranscriptItem[] {
  return archive.turns.map((turn) => ({
    id: `${archive.id}-${turn.turnSeq}`,
    role: turn.speakerType === "user" ? "user" : turn.speakerType === "system" ? "system" : "assistant",
    text: turn.text,
    createdAt: turn.createdAt,
    agentId: turn.speakerType === "agent" ? turn.speakerId : undefined,
    agentName: turn.speakerType === "agent" ? turn.speakerName : undefined,
    interrupted: turn.interrupted,
  }));
}

function formatWhen(iso: string): string {
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return "";
  return dt.toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

function ArchiveRow({
  archive,
  roomId,
  onOpen,
}: {
  archive: VoiceRoomArchiveMetaDto;
  roomId: string;
  onOpen: (id: string) => void;
}) {
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(archive.title);

  const rename = useMutation({
    mutationFn: (title: string) => api.renameVoiceRoomArchive(roomId, archive.id, title),
    onSuccess: () => {
      setEditing(false);
      void queryClient.invalidateQueries({ queryKey: voiceArchivesQueryKey(roomId) });
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : "Could not rename archive"),
  });
  const remove = useMutation({
    mutationFn: () => api.deleteVoiceRoomArchive(roomId, archive.id),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: voiceArchivesQueryKey(roomId) }),
    onError: (err) => toast.error(err instanceof Error ? err.message : "Could not delete archive"),
  });

  const save = () => {
    const title = draft.trim();
    if (title && title !== archive.title) rename.mutate(title);
    else setEditing(false);
  };

  return (
    <li className="rounded-xl border border-white/10 bg-white/4 p-2.5">
      {editing ? (
        <div className="flex items-center gap-1.5">
          <input
            autoFocus
            value={draft}
            maxLength={160}
            aria-label="Archive title"
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                save();
              } else if (e.key === "Escape") {
                e.preventDefault();
                setDraft(archive.title);
                setEditing(false);
              }
            }}
            className="h-8 min-w-0 flex-1 rounded-lg border border-white/15 bg-white/6 px-2 text-xs text-zinc-100 outline-none focus:border-white/30"
          />
          <button
            type="button"
            onClick={save}
            disabled={rename.isPending || !draft.trim()}
            className="rounded-lg bg-white px-2 py-1 text-[11px] font-medium text-zinc-950 disabled:opacity-40"
          >
            Save
          </button>
          <button
            type="button"
            onClick={() => {
              setDraft(archive.title);
              setEditing(false);
            }}
            className="rounded-lg px-2 py-1 text-[11px] text-zinc-400 hover:bg-white/10 hover:text-zinc-100"
          >
            Cancel
          </button>
        </div>
      ) : (
        <button type="button" onClick={() => onOpen(archive.id)} className="block w-full min-w-0 text-left">
          <span className="block truncate text-xs font-medium text-zinc-100">{archive.title}</span>
          <span className="block truncate text-[11px] text-zinc-500">
            {formatWhen(archive.createdAt)} · {archive.turnCount} {archive.turnCount === 1 ? "turn" : "turns"}
          </span>
        </button>
      )}
      {!editing ? (
        <div className="mt-1.5 flex items-center gap-1">
          <button
            type="button"
            onClick={() => {
              setDraft(archive.title);
              setEditing(true);
            }}
            aria-label={`Rename archive ${archive.title}`}
            className="inline-flex items-center gap-1 rounded-lg px-1.5 py-1 text-[11px] text-zinc-400 hover:bg-white/10 hover:text-zinc-100"
          >
            <Pencil className="size-3" aria-hidden /> Rename
          </button>
          <button
            type="button"
            onClick={() => {
              if (window.confirm(`Delete archived chat "${archive.title}"?`)) remove.mutate();
            }}
            disabled={remove.isPending}
            aria-label={`Delete archive ${archive.title}`}
            className="inline-flex items-center gap-1 rounded-lg px-1.5 py-1 text-[11px] text-zinc-400 hover:bg-red-500/15 hover:text-red-200 disabled:opacity-40"
          >
            <Trash2 className="size-3" aria-hidden /> Delete
          </button>
        </div>
      ) : null}
    </li>
  );
}

function ArchiveViewer({ roomId, archiveId, onBack }: { roomId: string; archiveId: string; onBack: () => void }) {
  const query = useQuery({
    queryKey: [...voiceArchivesQueryKey(roomId), archiveId],
    queryFn: () => api.getVoiceRoomArchive(roomId, archiveId),
  });
  const archive = query.data?.archive;
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2">
      <div className="rounded-xl border border-amber-400/25 bg-amber-500/10 p-2 text-[11px] text-amber-100">
        <p className="font-medium">Archived chat · out of agent context</p>
        {archive ? <p className="mt-0.5 truncate text-amber-200/80">{archive.title}</p> : null}
      </div>
      <button
        type="button"
        onClick={onBack}
        className="inline-flex w-fit items-center gap-1 rounded-lg bg-white/10 px-2 py-1 text-[11px] text-zinc-100 hover:bg-white/15"
      >
        <ArrowLeft className="size-3" aria-hidden /> Back to live chat
      </button>
      {query.isLoading ? <p className="text-xs text-zinc-500">Loading archive…</p> : null}
      {query.isError ? <p className="text-xs text-red-300">Could not load this archive.</p> : null}
      {archive ? (
        <div className="min-h-0 flex-1 overflow-y-auto">
          <VoiceChatFeed
            items={archiveTurnsToTranscript(archive)}
            canSendToT3={false}
            sendingToT3={false}
            onSendToT3={() => undefined}
          />
        </div>
      ) : null}
    </div>
  );
}

export function VoiceArchivesPanel({
  roomId,
  viewingId,
  onView,
  onBack,
}: {
  roomId: string;
  viewingId: string | null;
  onView: (id: string | null) => void;
  onBack: () => void;
}) {
  const query = useQuery({
    queryKey: voiceArchivesQueryKey(roomId),
    queryFn: () => api.listVoiceRoomArchives(roomId),
  });
  if (viewingId) {
    return <ArchiveViewer roomId={roomId} archiveId={viewingId} onBack={() => onView(null)} />;
  }
  const archives = query.data?.archives ?? [];
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2">
      <button
        type="button"
        onClick={onBack}
        className="inline-flex w-fit items-center gap-1 rounded-lg bg-white/10 px-2 py-1 text-[11px] text-zinc-100 hover:bg-white/15"
      >
        <ArrowLeft className="size-3" aria-hidden /> Back to live chat
      </button>
      {query.isLoading ? <p className="text-xs text-zinc-500">Loading archives…</p> : null}
      {query.isError ? <p className="text-xs text-red-300">Could not load archives.</p> : null}
      {!query.isLoading && !query.isError && archives.length === 0 ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-2 text-center text-xs text-zinc-500">
          <Archive className="size-6 opacity-40" aria-hidden />
          <p>No archived chats yet.</p>
        </div>
      ) : (
        <ul className="min-h-0 flex-1 space-y-2 overflow-y-auto">
          {archives.map((a) => (
            <ArchiveRow key={a.id} archive={a} roomId={roomId} onOpen={onView} />
          ))}
        </ul>
      )}
    </div>
  );
}
