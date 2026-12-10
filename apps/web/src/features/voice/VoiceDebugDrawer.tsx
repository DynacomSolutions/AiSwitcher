import { useEffect, useMemo, useState } from "react";
import { Bug, ClipboardCopy, Pause, Play, Trash2, X } from "lucide-react";
import { toast } from "sonner";

import { cn } from "@/lib/utils";
import type { VoiceRoomEngine } from "./voice-engine";
import {
  floorChip,
  formatDebugSeconds as formatSeconds,
  type VoiceDebugDirection,
  type VoiceDebugEvent,
  type VoiceDebugSnapshot,
} from "./voice-debug";

const MAX_RENDERED_EVENTS = 200;
const REFRESH_INTERVAL_MS = 1_000;

type DirectionFilter = "all" | VoiceDebugDirection;

const DIRECTION_FILTERS: ReadonlyArray<{ id: DirectionFilter; label: string }> = [
  { id: "all", label: "All" },
  { id: "in", label: "In" },
  { id: "out", label: "Out" },
  { id: "engine", label: "Engine" },
];

const COUNTER_LABELS: ReadonlyArray<{ key: keyof VoiceDebugSnapshot["counters"]; label: string }> = [
  { key: "bargeIns", label: "Barge-ins" },
  { key: "cancels", label: "Cancels" },
  { key: "bufferClears", label: "Buffer clears" },
  { key: "createsSent", label: "Creates sent" },
  { key: "createsRejected", label: "Creates rejected" },
  { key: "turnsCompleted", label: "Turns done" },
  { key: "watchdogs", label: "Watchdogs" },
  { key: "droppedChunks", label: "Dropped chunks" },
  { key: "userTurns", label: "User turns" },
  { key: "userFinals", label: "User finals" },
  { key: "forcedReleases", label: "Forced releases" },
];

function formatClock(time: number): string {
  const d = new Date(time);
  const pad = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

export interface VoiceDebugDrawerProps {
  engine: VoiceRoomEngine | null;
  /** Called by the header close button. Omit to hide the button (mobile tab keeps its own close). */
  onClose?: () => void;
  className?: string;
}

/**
 * Live voice debug view: floor status, per-agent state, counters and the redacted event log.
 * It only reads `engine.getDebugSnapshot()`, so it holds no secrets, tokens or audio.
 */
export function VoiceDebugDrawer({ engine, onClose, className }: VoiceDebugDrawerProps) {
  const [snapshot, setSnapshot] = useState<VoiceDebugSnapshot | null>(() => engine?.getDebugSnapshot() ?? null);
  const [paused, setPaused] = useState(false);

  // Sync with the engine (an external system): throttled change events plus a 1 s tick so the
  // "thinking for N s" ages keep moving while nothing else happens. Pausing detaches the sync.
  useEffect(() => {
    if (!engine || paused) return;
    const refresh = () => setSnapshot(engine.getDebugSnapshot());
    refresh();
    const unsubscribe = engine.subscribeDebug(refresh);
    const tick = window.setInterval(refresh, REFRESH_INTERVAL_MS);
    return () => {
      unsubscribe();
      window.clearInterval(tick);
    };
  }, [engine, paused]);

  const agentNames = useMemo(() => {
    const map = new Map<string, string>();
    for (const a of snapshot?.agents ?? []) map.set(a.agentId, a.name);
    return map;
  }, [snapshot]);

  const handleCopy = async () => {
    if (!engine) return;
    const payload = JSON.stringify(engine.getDebugSnapshot(), null, 2);
    try {
      await navigator.clipboard.writeText(payload);
      toast.success("Debug JSON copied");
    } catch {
      toast.error("Could not copy debug JSON");
    }
  };

  const handleClear = () => {
    engine?.clearDebug();
    setSnapshot(engine?.getDebugSnapshot() ?? null);
  };

  const chip = snapshot ? floorChip(snapshot) : null;

  return (
    <section
      data-slot="voice-debug-drawer"
      aria-label="Live voice debug"
      className={cn("flex min-h-0 min-w-0 max-w-full flex-1 flex-col overflow-hidden text-zinc-200", className)}
    >
      <header className="flex min-w-0 flex-wrap items-center gap-1.5 border-b border-white/10 px-3 py-2">
        <Bug className="size-4 shrink-0 text-zinc-400" aria-hidden />
        <h2 className="min-w-0 flex-1 text-xs font-semibold tracking-wide text-zinc-100 uppercase">Voice debug</h2>
        {chip ? (
          <span
            data-slot="voice-debug-floor-chip"
            data-tone={chip.tone}
            className={cn(
              "max-w-full truncate rounded-full border px-2 py-0.5 text-[11px] font-medium",
              chip.tone === "stuck" && "border-red-400/60 bg-red-500/20 text-red-100",
              chip.tone === "held" && "border-emerald-400/40 bg-emerald-500/15 text-emerald-100",
              chip.tone === "free" && "border-white/15 bg-white/6 text-zinc-300",
            )}
          >
            {chip.label}
          </span>
        ) : null}
        {onClose ? (
          <button
            type="button"
            onClick={onClose}
            aria-label="Close voice debug"
            className="inline-flex size-7 shrink-0 items-center justify-center rounded-lg border border-white/10 bg-white/5 text-zinc-300 transition hover:bg-white/12 hover:text-white"
          >
            <X className="size-3.5" aria-hidden />
          </button>
        ) : null}
      </header>

      {!engine || !snapshot ? (
        <p className="p-3 text-xs text-zinc-400">Debug data appears once an agent joins the room.</p>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto overflow-x-hidden p-3">
          <DebugOverview snapshot={snapshot} agentNames={agentNames} />

          <DebugAgentList snapshot={snapshot} />

          <div className="min-w-0">
            <h3 className="mb-1 text-[11px] font-semibold tracking-wide text-zinc-400 uppercase">Counters</h3>
            <ul className="grid grid-cols-2 gap-1 text-[11px]">
              {COUNTER_LABELS.map(({ key, label }) => (
                <li key={key} className="flex min-w-0 items-center justify-between gap-2 rounded-md bg-white/4 px-2 py-0.5">
                  <span className="min-w-0 truncate text-zinc-400">{label}</span>
                  <span className="font-mono text-zinc-100">{snapshot.counters[key]}</span>
                </li>
              ))}
            </ul>
          </div>

          <DebugEventLog
            snapshot={snapshot}
            agentNames={agentNames}
            paused={paused}
            onTogglePause={() => setPaused((p) => !p)}
            onClear={handleClear}
            onCopy={() => void handleCopy()}
          />
        </div>
      )}
    </section>
  );
}

interface DebugEventLogProps {
  snapshot: VoiceDebugSnapshot;
  agentNames: ReadonlyMap<string, string>;
  paused: boolean;
  onTogglePause: () => void;
  onClear: () => void;
  onCopy: () => void;
}

function DebugEventLog({ snapshot, agentNames, paused, onTogglePause, onClear, onCopy }: DebugEventLogProps) {
  const [direction, setDirection] = useState<DirectionFilter>("all");
  const [query, setQuery] = useState("");

  const visibleEvents = useMemo<VoiceDebugEvent[]>(() => {
    const needle = query.trim().toLowerCase();
    const out: VoiceDebugEvent[] = [];
    for (let i = snapshot.events.length - 1; i >= 0 && out.length < MAX_RENDERED_EVENTS; i--) {
      const ev = snapshot.events[i]!;
      if (direction !== "all" && ev.direction !== direction) continue;
      if (needle) {
        const hay = `${ev.kind} ${ev.detail} ${ev.agent ?? ""} ${ev.provider ?? ""}`.toLowerCase();
        if (!hay.includes(needle)) continue;
      }
      out.push(ev);
    }
    return out;
  }, [snapshot, direction, query]);

  return (
    <div className="flex min-h-0 min-w-0 flex-col">
      <div className="mb-1.5 flex min-w-0 flex-wrap items-center gap-1.5">
        <h3 className="mr-auto text-[11px] font-semibold tracking-wide text-zinc-400 uppercase">
          Events ({visibleEvents.length}/{snapshot.events.length})
        </h3>
        <button
          type="button"
          onClick={onTogglePause}
          aria-pressed={paused}
          className="inline-flex h-7 items-center gap-1 rounded-lg border border-white/12 bg-white/6 px-2 text-[11px] text-zinc-200 transition hover:bg-white/12"
        >
          {paused ? <Play className="size-3" aria-hidden /> : <Pause className="size-3" aria-hidden />}
          {paused ? "Resume" : "Pause"}
        </button>
        <button
          type="button"
          onClick={onClear}
          className="inline-flex h-7 items-center gap-1 rounded-lg border border-white/12 bg-white/6 px-2 text-[11px] text-zinc-200 transition hover:bg-white/12"
        >
          <Trash2 className="size-3" aria-hidden />
          Clear
        </button>
        <button
          type="button"
          onClick={onCopy}
          className="inline-flex h-7 items-center gap-1 rounded-lg border border-white/12 bg-white/6 px-2 text-[11px] text-zinc-200 transition hover:bg-white/12"
        >
          <ClipboardCopy className="size-3" aria-hidden />
          Copy debug JSON
        </button>
      </div>
      <div className="mb-1.5 flex min-w-0 flex-wrap items-center gap-1.5">
        <div role="group" aria-label="Filter by direction" className="inline-flex rounded-lg border border-white/10 bg-white/5 p-0.5">
          {DIRECTION_FILTERS.map((f) => (
            <button
              key={f.id}
              type="button"
              onClick={() => setDirection(f.id)}
              aria-pressed={direction === f.id}
              className={cn(
                "rounded-md px-2 py-0.5 text-[11px] font-medium transition",
                direction === f.id ? "bg-white/15 text-white" : "text-zinc-400 hover:text-zinc-200",
              )}
            >
              {f.label}
            </button>
          ))}
        </div>
        <input
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Filter events"
          aria-label="Filter debug events"
          className="h-7 min-w-0 flex-1 rounded-lg border border-white/12 bg-white/6 px-2 text-[11px] text-zinc-100 placeholder:text-zinc-500 outline-none focus:border-white/30"
        />
      </div>
      <ol data-slot="voice-debug-events" className="min-w-0 space-y-0.5 font-mono text-[10px] leading-snug">
        {visibleEvents.map((ev) => (
          <li
            key={ev.seq}
            className={cn(
              "min-w-0 rounded px-1.5 py-0.5 break-words",
              ev.direction === "in" && "bg-sky-500/8 text-sky-100",
              ev.direction === "out" && "bg-violet-500/8 text-violet-100",
              ev.direction === "engine" && "bg-white/4 text-zinc-200",
            )}
          >
            <span className="text-zinc-500">{formatClock(ev.time)}</span>{" "}
            <span className="font-semibold">
              {ev.direction === "in" ? "<-" : ev.direction === "out" ? "->" : "::"}
            </span>{" "}
            {ev.agent ? <span className="text-zinc-400">{agentNames.get(ev.agent) ?? ev.agent} </span> : null}
            <span className="font-semibold">{ev.kind}</span>
            {ev.detail ? <span className="text-zinc-300"> {ev.detail}</span> : null}
          </li>
        ))}
        {visibleEvents.length === 0 ? <li className="text-zinc-500">No events match.</li> : null}
      </ol>
    </div>
  );
}

function DebugOverview({
  snapshot,
  agentNames,
}: {
  snapshot: VoiceDebugSnapshot;
  agentNames: ReadonlyMap<string, string>;
}) {
  const nameOf = (id: string | null) => (id ? (agentNames.get(id) ?? id) : "-");
  return (
    <dl className="grid grid-cols-2 gap-x-3 gap-y-1 text-[11px]">
      <DebugField label="User speaking" value={snapshot.userSpeaking ? "yes" : "no"} warn={snapshot.userSpeaking} />
      <DebugField label="PTT" value={snapshot.pttPressed ? "pressed" : "idle"} />
      <DebugField label="Ear" value={nameOf(snapshot.earId)} />
      <DebugField label="Room / mic" value={`${snapshot.roomMode} / ${snapshot.micMode}`} />
      <DebugField
        label="Queue"
        value={snapshot.speakerQueue.length ? snapshot.speakerQueue.map((id) => nameOf(id)).join(", ") : "-"}
      />
      <DebugField
        label="Last speaker"
        value={nameOf(snapshot.lastSpeakerId)}
      />
      <DebugField
        label="Open question"
        value={nameOf(snapshot.openQuestionOwnerId)}
      />
      <DebugField label="Lease left" value={formatSeconds(snapshot.floor.leaseRemainingMs)} />
      <DebugField
        label="User turn"
        value={
          snapshot.activeUserTurn.id
            ? `${snapshot.activeUserTurn.hasFinal ? "final" : "interim"} ${snapshot.activeUserTurn.textLength}c${
                snapshot.activeUserTurn.awaitingFinalForDispatch ? " (awaiting final)" : ""
              }`
            : "-"
        }
      />
    </dl>
  );
}

function DebugAgentList({ snapshot }: { snapshot: VoiceDebugSnapshot }) {
  return (
    <div className="min-w-0">
      <h3 className="mb-1 text-[11px] font-semibold tracking-wide text-zinc-400 uppercase">Agents</h3>
      <ul className="space-y-1">
        {snapshot.agents.length === 0 ? <li className="text-[11px] text-zinc-500">No agents in the room.</li> : null}
        {snapshot.agents.map((agent) => (
          <li
            key={agent.agentId}
            data-slot="voice-debug-agent-row"
            className="min-w-0 rounded-lg border border-white/10 bg-white/4 px-2 py-1 text-[11px]"
          >
            <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
              <span className="min-w-0 truncate font-medium text-zinc-100">{agent.name}</span>
              <span className="text-zinc-500">{agent.provider}</span>
              <span
                className={cn(
                  "rounded px-1 font-mono",
                  agent.state === "thinking" && "bg-amber-500/20 text-amber-100",
                  agent.state === "speaking" && "bg-emerald-500/20 text-emerald-100",
                  agent.state === "error" && "bg-red-500/25 text-red-100",
                )}
              >
                {agent.state}
                {agent.thinkingForMs !== null ? ` ${formatSeconds(agent.thinkingForMs)}` : ""}
              </span>
              {agent.isEar ? <span className="text-sky-300">ear</span> : null}
            </div>
            <div className="mt-0.5 flex flex-wrap gap-x-2 text-[10px] text-zinc-400">
              <span>active response: {agent.hasActiveResponse ? "yes" : "no"}</span>
              <span>suppressed: {agent.suppressed ? "yes" : "no"}</span>
              <span>tools: {agent.pendingToolCalls}</span>
              <span>sources: {agent.activeSources}</span>
              {agent.discardUntilBoundary ? <span className="text-amber-300">discarding</span> : null}
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

function DebugField({ label, value, warn = false }: { label: string; value: string; warn?: boolean }) {
  return (
    <div className="min-w-0">
      <dt className="text-zinc-500">{label}</dt>
      <dd className={cn("truncate font-medium", warn ? "text-amber-200" : "text-zinc-100")} title={value}>
        {value}
      </dd>
    </div>
  );
}
