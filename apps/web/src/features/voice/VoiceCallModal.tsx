import { useCallback, useEffect, useRef, useState } from "react";
import { Check, Loader2, Pencil, Play, Plus, Square, Trash2, UserPlus, Users, Volume2, X } from "lucide-react";

import { ProviderIcon } from "@/components/provider-icon";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { api } from "@/lib/api";
import { cn } from "@/lib/utils";
import type { VoiceAppSummary, VoiceProviderId, VoiceProviderSpec } from "@/types/api";
import { startClaudeWebRtcPreview } from "./claude-webrtc-preview";
import { startCodexWebRtcPreview } from "./codex-webrtc-preview";
import {
  applyRosterToggle,
  beginPendingJoin,
  buildVoiceAgentTeamSummaries,
  buildVoiceRoomRosterItems,
  clearPendingJoin,
  collectAgentTeamNames,
  finishPendingJoin,
  parseCommaSeparatedList,
} from "./room-roster";
import {
  AGENT_TOOLBOX_OPTIONS,
  AURA_PALETTES,
  connectStatusIncludesEta,
  filterVoicesForProvider,
  formatConnectingElapsed,
  formatConnectingEta,
  normalizeVoiceForProvider,
  paletteById,
  pickNextPalette,
  providerLabel,
  providerSupportsVoicePreview,
  shortModelName,
  voiceHintForProvider,
  type AgentConnectionSnapshot,
  type VoiceAgentSlot,
} from "./model";

export interface VoiceCallModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Saved agents available to select for the call. */
  agents: readonly VoiceAgentSlot[];
  /** IDs of agents already connected in the active call. */
  inCallAgentIds: readonly string[];
  /** Optional live connection snapshots keyed by agent ID (used to surface connecting progress and elapsed time). */
  agentSnapshots?: Readonly<Record<string, AgentConnectionSnapshot>>;
  providers: readonly VoiceProviderSpec[];
  codexVoices: readonly string[];
  apps?: readonly VoiceAppSummary[];
  /** Called when the user saves a newly created agent inside the modal. */
  onSaveNewAgent: (agent: VoiceAgentSlot) => Promise<VoiceAgentSlot> | VoiceAgentSlot;
  /** Optional handler to update an existing saved agent. */
  onUpdateAgent?: (agent: VoiceAgentSlot) => Promise<VoiceAgentSlot> | VoiceAgentSlot;
  /** Optional handler to permanently delete a saved agent. */
  onDeleteAgent?: (agentId: string) => Promise<void> | void;
  /** Called when the user ticks an unjoined agent to join and connect immediately. */
  onJoinAgent: (agent: VoiceAgentSlot) => Promise<void> | void;
  /** Called when the user unticks a joined agent to disconnect and remove immediately. */
  onLeaveAgent: (agentId: string) => Promise<void> | void;
  /** Optional toggle for controlled agent interjections (enabled by default). */
  interjectionsEnabled?: boolean;
  onToggleInterjections?: (enabled: boolean) => void;
}

function VoiceCallModalBody({
  onOpenChange,
  agents,
  inCallAgentIds,
  agentSnapshots,
  providers,
  codexVoices,
  onSaveNewAgent,
  onUpdateAgent,
  onDeleteAgent,
  onJoinAgent,
  onLeaveAgent,
  interjectionsEnabled = true,
  onToggleInterjections,
}: Omit<VoiceCallModalProps, "open">) {
  const inCallSet = new Set(inCallAgentIds);

  const pendingJoinTokensRef = useRef<Map<string, number>>(new Map());
  const nextJoinTokenRef = useRef(0);
  const [pendingJoinIds, setPendingJoinIds] = useState<string[]>([]);
  const syncPendingJoinIds = useCallback(() => {
    setPendingJoinIds(Array.from(pendingJoinTokensRef.current.keys()));
  }, []);
  const [showNewAgentForm, setShowNewAgentForm] = useState(false);
  const [editingAgentId, setEditingAgentId] = useState<string | null>(null);
  const editingInCall = Boolean(editingAgentId && inCallSet.has(editingAgentId));
  const [savingAgent, setSavingAgent] = useState(false);
  const [deletingAgentId, setDeletingAgentId] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);

  const initialProvider = providers[0]?.id ?? "grok";
  const [provider, setProvider] = useState<VoiceProviderId>(initialProvider);
  const spec = providers.find((p) => p.id === provider) ?? providers[0];
  const validCodexVoices = filterVoicesForProvider("codex", codexVoices, providers);
  const voicesForProvider =
    provider === "codex"
      ? Array.from(new Set([...(spec?.voices ?? []), ...validCodexVoices]))
      : spec?.voices ?? [];
  const modelsForProvider = spec?.models ?? [];

  const [model, setModel] = useState<string>(spec?.defaultModel ?? "");
  const [voice, setVoice] = useState<string>(voicesForProvider[0] ?? spec?.defaultVoice ?? "");
  const [name, setName] = useState<string>("");
  const [customPrompt, setCustomPrompt] = useState<string>("");
  const [team, setTeam] = useState<string>("");
  const [tagsInput, setTagsInput] = useState<string>("");
  const [toolboxes, setToolboxes] = useState<string[]>([]);
  const [textModel, setTextModel] = useState<string>("");
  const [textProviderInstanceId, setTextProviderInstanceId] = useState<string>("");
  const [paletteId, setPaletteId] = useState<string>(() => pickNextPalette(agents, initialProvider));

  // Voice preview playback state (real backend audio only; never browser speechSynthesis)
  const [previewKey, setPreviewKey] = useState<string | null>(null);
  const [previewStatus, setPreviewStatus] = useState<"idle" | "loading" | "playing">("idle");
  const [previewError, setPreviewError] = useState<string | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const objectUrlRef = useRef<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const stopWebRtcPreviewRef = useRef<(() => void) | null>(null);
  const previewSeqRef = useRef(0);

  const stopPreview = useCallback(() => {
    previewSeqRef.current += 1;
    if (stopWebRtcPreviewRef.current) {
      const stopActive = stopWebRtcPreviewRef.current;
      stopWebRtcPreviewRef.current = null;
      stopActive();
    }
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }
    if (audioRef.current) {
      audioRef.current.onended = null;
      audioRef.current.onerror = null;
      audioRef.current.pause();
      audioRef.current.src = "";
      audioRef.current = null;
    }
    if (objectUrlRef.current) {
      URL.revokeObjectURL(objectUrlRef.current);
      objectUrlRef.current = null;
    }
    setPreviewKey(null);
    setPreviewStatus("idle");
  }, []);

  // Clean up any active preview audio or in-flight request when the modal closes.
  useEffect(() => () => stopPreview(), [stopPreview]);

  const effectiveModel = modelsForProvider.includes(model)
    ? model
    : spec?.defaultModel ?? modelsForProvider[0] ?? "";
  const effectiveVoice = voicesForProvider.includes(voice)
    ? voice
    : normalizeVoiceForProvider(provider, voice, providers);
  const supportsPreview = providerSupportsVoicePreview(provider);

  const handleTogglePreview = useCallback(
    async (targetProvider: VoiceProviderId, targetVoice: string) => {
      if (!providerSupportsVoicePreview(targetProvider)) return;
      const key = `${targetProvider}:${targetVoice}`;
      if (previewKey === key && (previewStatus === "loading" || previewStatus === "playing")) {
        stopPreview();
        setPreviewError(null);
        return;
      }

      stopPreview();
      setPreviewError(null);
      setPreviewKey(key);
      setPreviewStatus("loading");
      const seq = previewSeqRef.current;
      const targetSpec = providers.find((p) => p.id === targetProvider);

      if (targetProvider === "claude" || targetSpec?.transport === "ws-webrtc") {
        const handle = startClaudeWebRtcPreview({
          voice: targetVoice,
          model: targetProvider === provider ? effectiveModel : targetSpec?.defaultModel,
          createSession: api.createVoiceSession,
          onPlaying: () => {
            if (previewSeqRef.current !== seq) return;
            setPreviewStatus("playing");
          },
        });
        stopWebRtcPreviewRef.current = handle.stop;
        try {
          await handle.done;
          if (previewSeqRef.current !== seq) return;
          stopPreview();
        } catch (err) {
          if (previewSeqRef.current !== seq) return;
          stopPreview();
          const detail =
            err instanceof Error && err.message.trim().length > 0
              ? err.message.trim()
              : `Voice preview failed for ${targetVoice}.`;
          setPreviewError(detail);
        }
        return;
      }

      if (targetProvider === "codex" || targetSpec?.transport === "webrtc") {
        const handle = startCodexWebRtcPreview({
          voice: targetVoice,
          model: targetProvider === provider ? effectiveModel : targetSpec?.defaultModel,
          exchangeOffer: api.exchangeVoiceCodexOffer,
          onPlaying: () => {
            if (previewSeqRef.current !== seq) return;
            setPreviewStatus("playing");
          },
        });
        stopWebRtcPreviewRef.current = handle.stop;
        try {
          await handle.done;
          if (previewSeqRef.current !== seq) return;
          stopPreview();
        } catch (err) {
          if (previewSeqRef.current !== seq) return;
          stopPreview();
          const detail =
            err instanceof Error && err.message.trim().length > 0
              ? err.message.trim()
              : `Voice preview failed for ${targetVoice}.`;
          setPreviewError(detail);
        }
        return;
      }

      const controller = new AbortController();
      abortRef.current = controller;

      try {
        const blob = await api.getVoicePreview(
          {
            provider: targetProvider,
            voice: targetVoice,
          },
          controller.signal,
        );
        if (previewSeqRef.current !== seq) return;
        const objectUrl = URL.createObjectURL(blob);
        objectUrlRef.current = objectUrl;
        const audio = new Audio(objectUrl);
        audioRef.current = audio;
        audio.onended = () => {
          if (previewSeqRef.current !== seq) return;
          stopPreview();
        };
        audio.onerror = () => {
          if (previewSeqRef.current !== seq) return;
          stopPreview();
          setPreviewError(`Could not play audio preview for ${targetVoice}.`);
        };
        setPreviewStatus("playing");
        await audio.play();
      } catch (err) {
        if (previewSeqRef.current !== seq) return;
        if (err instanceof DOMException && err.name === "AbortError") return;
        stopPreview();
        const detail =
          err instanceof Error && err.message.trim().length > 0
            ? err.message.trim()
            : `Voice preview failed for ${targetVoice}.`;
        setPreviewError(detail);
      }
    },
    [effectiveModel, previewKey, previewStatus, provider, providers, stopPreview],
  );

  const pendingJoinSet = new Set(pendingJoinIds);
  const rosterItems = buildVoiceRoomRosterItems(agents, inCallAgentIds, pendingJoinSet);
  const teamSummaries = buildVoiceAgentTeamSummaries(agents, inCallAgentIds, pendingJoinSet);
  const existingTeamNames = collectAgentTeamNames(agents);

  const hasConnectingAgent = agents.some((a) => {
    const state = agentSnapshots?.[a.id]?.state;
    return state === "connecting" || state === "reconnecting";
  });
  const [connectClockMs, setConnectClockMs] = useState<number>(() => Date.now());
  useEffect(() => {
    if (!hasConnectingAgent) return;
    const id = window.setInterval(() => {
      setConnectClockMs(Date.now());
    }, 1_000);
    return () => window.clearInterval(id);
  }, [hasConnectingAgent]);

  const handleToggleAgent = (agent: VoiceAgentSlot) => {
    if (deletingAgentId === agent.id) return;
    applyRosterToggle({
      agent,
      inRoomAgentIds: inCallAgentIds,
      pendingJoinIds: pendingJoinSet,
      onJoinAgent: async (target) => {
        const token = beginPendingJoin(
          pendingJoinTokensRef.current,
          target.id,
          () => ++nextJoinTokenRef.current,
        );
        syncPendingJoinIds();
        try {
          await onJoinAgent(target);
        } finally {
          if (finishPendingJoin(pendingJoinTokensRef.current, target.id, token)) {
            syncPendingJoinIds();
          }
        }
      },
      onLeaveAgent: async (agentId) => {
        if (clearPendingJoin(pendingJoinTokensRef.current, agentId)) {
          syncPendingJoinIds();
        }
        await onLeaveAgent(agentId);
      },
      onError: (err) => {
        const detail =
          err instanceof Error && err.message.trim().length > 0
            ? err.message.trim()
            : `Failed to update ${agent.name} in voice room.`;
        setSaveError(detail);
      },
    });
  };

  const handleAddTeam = (teamAgents: readonly VoiceAgentSlot[]) => {
    for (const agent of teamAgents) {
      handleToggleAgent(agent);
    }
  };

  const handleToggleToolbox = (toolboxId: string) => {
    setToolboxes((prev) =>
      prev.includes(toolboxId) ? prev.filter((item) => item !== toolboxId) : [...prev, toolboxId],
    );
  };

  const handleProviderChange = (next: VoiceProviderId) => {
    if (editingInCall) return;
    stopPreview();
    setPreviewError(null);
    setProvider(next);
    const nextSpec = providers.find((p) => p.id === next);
    if (nextSpec) {
      setModel(nextSpec.defaultModel);
      const nextVoices =
        next === "codex"
          ? Array.from(new Set([...nextSpec.voices, ...validCodexVoices]))
          : nextSpec.voices;
      setVoice(nextVoices[0] ?? nextSpec.defaultVoice);
    }
    setPaletteId(pickNextPalette(agents, next));
  };

  const resetForm = (targetProvider: VoiceProviderId = initialProvider) => {
    setEditingAgentId(null);
    setProvider(targetProvider);
    const nextSpec = providers.find((p) => p.id === targetProvider) ?? providers[0];
    if (nextSpec) {
      setModel(nextSpec.defaultModel);
      const nextVoices =
        targetProvider === "codex"
          ? Array.from(new Set([...nextSpec.voices, ...validCodexVoices]))
          : nextSpec.voices;
      setVoice(nextVoices[0] ?? nextSpec.defaultVoice);
    }
    setName("");
    setCustomPrompt("");
    setTeam("");
    setTagsInput("");
    setToolboxes([]);
    setTextModel("");
    setTextProviderInstanceId("");
    setPaletteId(pickNextPalette(agents, targetProvider));
    setSaveError(null);
  };

  const handleStartEdit = (agent: VoiceAgentSlot) => {
    stopPreview();
    setPreviewError(null);
    setSaveError(null);
    setEditingAgentId(agent.id);
    setProvider(agent.provider);
    setModel(agent.model);
    setVoice(normalizeVoiceForProvider(agent.provider, agent.voice, providers));
    setName(agent.name);
    setCustomPrompt(agent.customPrompt ?? "");
    setTeam(agent.team ?? "");
    setTagsInput((agent.tags ?? []).join(", "));
    setToolboxes(agent.toolboxes ?? []);
    setTextModel(agent.textModel ?? "");
    setTextProviderInstanceId(agent.textProviderInstanceId ?? "");
    setPaletteId(agent.paletteId);
    setShowNewAgentForm(true);
  };

  const handleDeleteSavedAgent = async (agent: VoiceAgentSlot) => {
    if (!onDeleteAgent || deletingAgentId) return;
    setSaveError(null);
    setDeletingAgentId(agent.id);
    try {
      await onDeleteAgent(agent.id);
      if (editingAgentId === agent.id) {
        resetForm();
        setShowNewAgentForm(false);
      }
    } catch (err) {
      const detail =
        err instanceof Error && err.message.trim().length > 0
          ? err.message.trim()
          : `Failed to delete ${agent.name}.`;
      setSaveError(detail);
    } finally {
      setDeletingAgentId(null);
    }
  };

  const handleSaveAgentForm = async (e: React.FormEvent) => {
    e.preventDefault();
    if (savingAgent) return;
    setSaveError(null);
    setSavingAgent(true);
    const existingEditing = editingAgentId ? agents.find((a) => a.id === editingAgentId) : undefined;
    const lockedProvider = editingInCall && existingEditing ? existingEditing.provider : provider;
    const displayName =
      name.trim() ||
      `${lockedProvider === "grok" ? "Grok" : lockedProvider === "gemini" ? "Gemini" : lockedProvider === "claude" ? "Claude" : lockedProvider === "personaplex" ? "PersonaPlex" : "Codex"} ${effectiveVoice}`;
    const trimmedTeam = team.trim();
    const parsedTags = parseCommaSeparatedList(tagsInput);
    const trimmedTextModel = textModel.trim();
    const trimmedTextProvider = textProviderInstanceId.trim();
    const payload: VoiceAgentSlot = {
      ...(existingEditing ?? {}),
      id:
        editingAgentId ??
        `agent-${lockedProvider}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
      name: displayName,
      provider: lockedProvider,
      model: effectiveModel,
      voice: effectiveVoice,
      app: undefined,
      paletteId,
      customPrompt: customPrompt.trim(),
      team: trimmedTeam || undefined,
      tags: parsedTags,
      toolboxes: [...toolboxes],
      textModel: trimmedTextModel || undefined,
      textProviderInstanceId: trimmedTextProvider || undefined,
    };
    try {
      const saved =
        editingAgentId && onUpdateAgent
          ? await onUpdateAgent(payload)
          : await onSaveNewAgent(payload);
      resetForm(lockedProvider);
      setPaletteId(pickNextPalette([...agents, saved], lockedProvider));
      stopPreview();
      setPreviewError(null);
      setShowNewAgentForm(false);
    } catch (err) {
      const detail =
        err instanceof Error && err.message.trim().length > 0
          ? err.message.trim()
          : "Failed to save voice agent.";
      setSaveError(detail);
    } finally {
      setSavingAgent(false);
    }
  };

  return (
    <DialogContent
      data-slot="voice-call-modal"
      className="flex max-h-[85dvh] flex-col border-white/15 bg-zinc-950/96 text-zinc-100 backdrop-blur-2xl sm:max-w-lg"
    >
      <DialogHeader className="shrink-0">
        <DialogTitle className="text-zinc-50">Voice room</DialogTitle>
        <DialogDescription className="text-zinc-400">
          Tick agents to join and connect right away. Untick to disconnect.
        </DialogDescription>
      </DialogHeader>

      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto pr-1">
        {/* Saved agents multi-select list */}
        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-semibold tracking-wide text-zinc-300 uppercase">
              Saved agents ({agents.length})
            </span>
            <button
              type="button"
              data-slot="voice-call-new-agent-toggle"
              aria-expanded={showNewAgentForm}
              onClick={() => {
                if (showNewAgentForm) {
                  stopPreview();
                  setPreviewError(null);
                  resetForm();
                  setShowNewAgentForm(false);
                } else {
                  resetForm();
                  setShowNewAgentForm(true);
                }
              }}
              className="inline-flex items-center gap-1.5 rounded-lg border border-white/15 bg-white/8 px-2.5 py-1 text-xs font-medium text-zinc-100 transition hover:border-white/30 hover:bg-white/15"
            >
              {showNewAgentForm ? (
                <>
                  <X className="size-3.5" aria-hidden />
                  Close form
                </>
              ) : (
                <>
                  <UserPlus className="size-3.5" aria-hidden />
                  New Agent
                </>
              )}
            </button>
          </div>

          {teamSummaries.length > 0 ? (
            <div
              data-slot="voice-call-team-actions"
              className="flex flex-wrap items-center gap-1.5"
            >
              {teamSummaries.map((summary) => {
                const { team: teamName, agents: teamMembers, unjoinedAgents, allInRoom } = summary;
                return (
                <button
                  key={teamName}
                  type="button"
                  data-slot="voice-call-add-team"
                  data-team={teamName}
                  disabled={allInRoom}
                  onClick={() => handleAddTeam(unjoinedAgents)}
                  className={cn(
                    "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium transition",
                    allInRoom
                      ? "cursor-default border-emerald-400/35 bg-emerald-500/12 text-emerald-200/80"
                      : "border-sky-400/35 bg-sky-500/12 text-sky-100 hover:border-sky-300/60 hover:bg-sky-500/20",
                  )}
                >
                  <Users className="size-3" aria-hidden />
                  <span>
                    {allInRoom
                      ? `${teamName} (${teamMembers.length} in room)`
                      : `Add team: ${teamName} (${unjoinedAgents.length})`}
                  </span>
                </button>
                );
              })}
            </div>
          ) : null}

          <div
            role="list"
            aria-label="Saved voice agents"
            data-slot="voice-call-agent-list"
            className="space-y-1.5"
          >
            {rosterItems.map(({ agent, isInRoom, isPendingJoin, isChecked }) => {
              const pal = paletteById(agent.paletteId);
              const isDeleting = deletingAgentId === agent.id;
              const snap = agentSnapshots?.[agent.id];
              const isConnectingState = snap?.state === "connecting" || snap?.state === "reconnecting";
              const isConnectingRow = isConnectingState || isPendingJoin;
              const elapsedText =
                isConnectingState && snap?.connectStartedAt !== undefined
                  ? formatConnectingElapsed(Math.max(0, (Math.max(connectClockMs, snap.connectStartedAt) - snap.connectStartedAt) / 1000))
                  : null;
              const etaText =
                isConnectingState && !connectStatusIncludesEta(snap?.connectStatus)
                  ? formatConnectingEta(snap?.connectEtaSeconds)
                  : null;
              const connectDetailLine = isConnectingState
                ? [snap?.connectStatus, etaText].filter(Boolean).join(" · ")
                : "";
              const connectBadgeLabel =
                snap?.state === "reconnecting"
                  ? elapsedText
                    ? `Reconnecting · ${elapsedText}`
                    : "Reconnecting"
                  : elapsedText
                    ? `Connecting · ${elapsedText}`
                    : "Connecting";

              return (
                <div
                  key={agent.id}
                  role="listitem"
                  data-slot="voice-call-agent-row"
                  data-agent-id={agent.id}
                  data-in-call={isInRoom ? "true" : "false"}
                  className={cn(
                    "flex items-center justify-between gap-2 rounded-xl border px-3 py-2.5 transition",
                    isConnectingRow
                      ? "border-sky-400/35 bg-sky-500/10 text-white"
                      : isInRoom
                        ? "border-emerald-400/40 bg-emerald-500/12 text-zinc-100 hover:border-emerald-300/60"
                        : "border-white/10 bg-white/[0.03] text-zinc-200 hover:border-white/25 hover:bg-white/[0.06]",
                  )}
                >
                  <label
                    className={cn(
                      "flex min-w-0 flex-1 items-center gap-3",
                      isPendingJoin || isDeleting ? "cursor-not-allowed opacity-75" : "cursor-pointer",
                    )}
                  >
                    <input
                      type="checkbox"
                      checked={isChecked}
                      disabled={isPendingJoin || isDeleting}
                      aria-busy={isPendingJoin}
                      onChange={() => handleToggleAgent(agent)}
                      aria-label={`${agent.name} in voice room`}
                      className="peer sr-only"
                    />
                    <span
                      aria-hidden
                      className={cn(
                        "flex size-5 shrink-0 items-center justify-center rounded-md border transition peer-focus-visible:ring-2 peer-focus-visible:ring-white/80 peer-focus-visible:ring-offset-2 peer-focus-visible:ring-offset-zinc-950",
                        isInRoom
                          ? "border-emerald-400 bg-emerald-500 text-zinc-950"
                          : isPendingJoin
                            ? "border-white/60 bg-white/20 text-white"
                            : "border-white/25 bg-zinc-900 text-transparent",
                      )}
                    >
                      {isPendingJoin ? (
                        <Loader2 className="size-3.5 animate-spin" />
                      ) : (
                        <Check className="size-3.5 stroke-[2.5]" />
                      )}
                    </span>

                    <span
                      className="flex size-8 shrink-0 items-center justify-center rounded-full border border-white/15 bg-zinc-900"
                      style={{ boxShadow: `0 0 12px ${pal.glow}` }}
                    >
                      <ProviderIcon provider={agent.provider} bare size={16} />
                    </span>

                    <span className="min-w-0 flex-1">
                      <span className="flex items-center gap-2">
                        <span className="truncate text-sm font-semibold text-zinc-50">
                          {agent.name}
                        </span>
                        <span
                          aria-hidden
                          className="size-2 shrink-0 rounded-full"
                          style={{ backgroundColor: pal.primary }}
                        />
                        {agent.team ? (
                          <span
                            data-slot="voice-call-agent-team-badge"
                            className="shrink-0 rounded-full border border-sky-400/30 bg-sky-500/12 px-1.5 py-0.5 text-[10px] font-medium text-sky-200"
                          >
                            {agent.team}
                          </span>
                        ) : null}
                      </span>
                      <span className="block truncate text-xs text-zinc-400">
                        {providerLabel(agent.provider)} &middot; {shortModelName(agent.model)} &middot;{" "}
                        {normalizeVoiceForProvider(agent.provider, agent.voice, providers)}
                        {agent.customPrompt?.trim() ? " · Custom prompt" : ""}
                      </span>
                      {connectDetailLine ? (
                        <span
                          data-slot="voice-call-agent-connect-status"
                          className="mt-0.5 block min-w-0 break-words text-[11px] leading-snug text-sky-200/90"
                        >
                          {connectDetailLine}
                        </span>
                      ) : null}
                    </span>
                  </label>

                  <div className="flex shrink-0 items-center gap-1.5">
                    {onUpdateAgent ? (
                      <button
                        type="button"
                        data-slot="voice-call-edit-agent"
                        data-agent-id={agent.id}
                        onClick={() => handleStartEdit(agent)}
                        aria-label={`Edit ${agent.name}`}
                        title={`Edit ${agent.name}`}
                        className="inline-flex items-center justify-center rounded-lg p-1 text-zinc-400 transition hover:bg-white/12 hover:text-white"
                      >
                        <Pencil className="size-3.5" aria-hidden />
                      </button>
                    ) : null}
                    {isConnectingRow ? (
                      <span
                        data-slot="voice-call-agent-connecting-badge"
                        className={cn(
                          "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium whitespace-nowrap",
                          snap?.state === "reconnecting"
                            ? "bg-amber-500/20 text-amber-200"
                            : "bg-sky-500/20 text-sky-100",
                        )}
                      >
                        <Loader2 className="size-3 shrink-0 animate-spin" aria-hidden />
                        <span>{connectBadgeLabel}</span>
                      </span>
                    ) : isInRoom ? (
                      <span className="rounded-full bg-emerald-500/20 px-2 py-0.5 text-[11px] font-medium text-emerald-200">
                        In room
                      </span>
                    ) : onDeleteAgent ? (
                      <button
                        type="button"
                        data-slot="voice-call-delete-agent"
                        disabled={deletingAgentId === agent.id}
                        onClick={() => void handleDeleteSavedAgent(agent)}
                        aria-label={`Delete ${agent.name}`}
                        className="inline-flex items-center justify-center rounded-lg p-1 text-zinc-400 transition hover:bg-red-500/20 hover:text-red-200 disabled:opacity-40"
                      >
                        {deletingAgentId === agent.id ? (
                          <Loader2 className="size-3.5 animate-spin" aria-hidden />
                        ) : (
                          <Trash2 className="size-3.5" aria-hidden />
                        )}
                      </button>
                    ) : null}
                  </div>
                </div>
              );
            })}
          </div>
          {saveError && !showNewAgentForm ? (
            <p
              role="alert"
              data-slot="voice-agent-save-error"
              className="rounded-md border border-red-400/35 bg-red-500/12 px-2.5 py-1.5 text-xs text-red-200"
            >
              {saveError}
            </p>
          ) : null}
        </div>

        {/* Inline New / Edit Agent form */}
        {showNewAgentForm ? (
          <form
            onSubmit={(e) => void handleSaveAgentForm(e)}
            data-slot="voice-call-new-agent-form"
            className="space-y-3 rounded-xl border border-white/15 bg-zinc-900/75 p-3.5"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-semibold tracking-wide text-zinc-200 uppercase">
                {editingAgentId ? "Edit Agent" : "New Agent"}
              </h3>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="call-new-provider" className="text-xs text-zinc-300">
                Provider
              </Label>
              <select
                id="call-new-provider"
                value={provider}
                disabled={editingInCall}
                onChange={(e) => handleProviderChange(e.target.value as VoiceProviderId)}
                className="h-9 w-full rounded-md border border-white/15 bg-zinc-950 px-3 text-sm text-zinc-100 outline-none focus:border-white/35 disabled:cursor-not-allowed disabled:opacity-60"
              >
                {providers.map((p) => (
                  <option key={p.id} value={p.id}>
                    {providerLabel(p.id)} (
                    {p.transport === "webrtc"
                      ? "WebRTC"
                      : p.transport === "ws-webrtc"
                        ? "WebSocket + WebRTC"
                        : p.transport === "personaplex-ws"
                          ? "Local WebSocket"
                          : "WebSocket"}
                    )
                  </option>
                ))}
              </select>
              {editingInCall ? (
                <p className="text-[11px] text-zinc-400">
                  Untick this agent to disconnect it before changing its provider.
                </p>
              ) : null}
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="call-new-model" className="text-xs text-zinc-300">
                Model
              </Label>
              <select
                id="call-new-model"
                value={effectiveModel}
                onChange={(e) => setModel(e.target.value)}
                className="h-9 w-full rounded-md border border-white/15 bg-zinc-950 px-3 text-sm text-zinc-100 outline-none focus:border-white/35"
              >
                {modelsForProvider.map((m) => (
                  <option key={m} value={m}>
                    {shortModelName(m)}
                  </option>
                ))}
              </select>
            </div>

            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <Label className="text-xs text-zinc-300">
                  Voice <span className="font-normal text-zinc-400">({effectiveVoice})</span>
                </Label>
                {supportsPreview ? (() => {
                  const selectedPreviewKey = `${provider}:${effectiveVoice}`;
                  const isSelectedLoading = previewKey === selectedPreviewKey && previewStatus === "loading";
                  const isSelectedPlaying = previewKey === selectedPreviewKey && previewStatus === "playing";
                  return (
                    <button
                      type="button"
                      data-slot="voice-preview-selected-btn"
                      onClick={() => void handleTogglePreview(provider, effectiveVoice)}
                      className={cn(
                        "inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-xs font-medium transition",
                        isSelectedPlaying
                          ? "border-emerald-400/50 bg-emerald-500/20 text-emerald-100 hover:bg-emerald-500/30"
                          : isSelectedLoading
                            ? "border-sky-400/40 bg-sky-500/15 text-sky-100"
                            : "border-white/15 bg-white/8 text-zinc-200 hover:border-white/30 hover:bg-white/15",
                      )}
                    >
                      {isSelectedLoading ? (
                        <>
                          <Loader2 className="size-3 animate-spin" aria-hidden />
                          Generating...
                        </>
                      ) : isSelectedPlaying ? (
                        <>
                          <Square className="size-2.5 fill-current" aria-hidden />
                          Stop preview
                        </>
                      ) : (
                        <>
                          <Volume2 className="size-3" aria-hidden />
                          Preview {effectiveVoice}
                        </>
                      )}
                    </button>
                  );
                })() : null}
              </div>

              <div
                role="radiogroup"
                aria-label="Voice"
                data-slot="voice-picker-grid"
                className="grid grid-cols-2 gap-1.5"
              >
                {voicesForProvider.map((v) => {
                  const isPicked = v === effectiveVoice;
                  const itemKey = `${provider}:${v}`;
                  const isLoading = previewKey === itemKey && previewStatus === "loading";
                  const isPlaying = previewKey === itemKey && previewStatus === "playing";
                  const hint = voiceHintForProvider(provider, v);
                  return (
                    <div
                      key={v}
                      data-slot="voice-picker-option"
                      data-voice={v}
                      data-selected={isPicked ? "true" : "false"}
                      className={cn(
                        "flex items-center justify-between gap-1.5 rounded-lg border px-2.5 py-1.5 transition",
                        isPlaying
                          ? "border-emerald-400/55 bg-emerald-500/15 text-white"
                          : isPicked
                            ? "border-white/50 bg-white/12 text-white"
                            : "border-white/12 bg-zinc-950/80 text-zinc-300 hover:border-white/25 hover:bg-white/[0.06]",
                      )}
                    >
                      <button
                        type="button"
                        role="radio"
                        aria-checked={isPicked}
                        onClick={() => setVoice(v)}
                        className="flex min-w-0 flex-1 items-center gap-2 text-left text-xs font-medium"
                      >
                        <span
                          aria-hidden
                          className={cn(
                            "flex size-3.5 shrink-0 items-center justify-center rounded-full border",
                            isPicked
                              ? "border-white bg-white text-zinc-950"
                              : "border-white/30 bg-transparent text-transparent",
                          )}
                        >
                          <Check className="size-2.5 stroke-[3]" />
                        </span>
                        <span className="min-w-0 flex-1 truncate">
                          <span>{v}</span>
                          {hint && (
                            <span className="ml-1.5 text-[10px] font-normal text-zinc-400">
                              {hint}
                            </span>
                          )}
                        </span>
                      </button>

                      {supportsPreview ? (
                        <button
                          type="button"
                          data-slot="voice-preview-btn"
                          data-voice={v}
                          aria-label={
                            isLoading
                              ? `Cancel ${v} preview`
                              : isPlaying
                                ? `Stop ${v} preview`
                                : `Play ${v} preview`
                          }
                          title={isPlaying ? `Stop ${v}` : `Preview ${v}`}
                          onClick={() => void handleTogglePreview(provider, v)}
                          className={cn(
                            "inline-flex size-6 shrink-0 items-center justify-center rounded-md border transition",
                            isPlaying
                              ? "border-emerald-400/60 bg-emerald-500/25 text-emerald-100 hover:bg-emerald-500/35"
                              : isLoading
                                ? "border-sky-400/45 bg-sky-500/20 text-sky-100"
                                : "border-white/15 bg-white/5 text-zinc-300 hover:border-white/35 hover:bg-white/15 hover:text-white",
                          )}
                        >
                          {isLoading ? (
                            <Loader2 className="size-3 animate-spin" aria-hidden />
                          ) : isPlaying ? (
                            <Square className="size-2.5 fill-current" aria-hidden />
                          ) : (
                            <Play className="size-3 fill-current" aria-hidden />
                          )}
                        </button>
                      ) : null}
                    </div>
                  );
                })}
              </div>

              {supportsPreview && previewError ? (
                <p
                  role="alert"
                  data-slot="voice-preview-error"
                  className="rounded-md border border-red-400/35 bg-red-500/12 px-2.5 py-1.5 text-xs text-red-200"
                >
                  {previewError}
                </p>
              ) : null}
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="call-new-name" className="text-xs text-zinc-300">
                Display name
              </Label>
              <Input
                id="call-new-name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={`${provider === "grok" ? "Grok" : provider === "gemini" ? "Gemini" : provider === "claude" ? "Claude" : provider === "personaplex" ? "PersonaPlex" : "Codex"} ${effectiveVoice}`}
                className="border-white/15 bg-zinc-950 text-zinc-100 placeholder:text-zinc-500"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="call-agent-custom-prompt" className="text-xs text-zinc-300">
                Custom prompt <span className="font-normal text-zinc-500">(optional)</span>
              </Label>
              <textarea
                id="call-agent-custom-prompt"
                data-slot="voice-call-custom-prompt"
                rows={3}
                value={customPrompt}
                onChange={(e) => setCustomPrompt(e.target.value)}
                placeholder="Role, persona, domain focus, or rules for this agent..."
                className="w-full resize-y rounded-md border border-white/15 bg-zinc-950 px-3 py-2 text-sm text-zinc-100 placeholder:text-zinc-500 outline-none focus:border-white/35"
              />
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="call-agent-team" className="text-xs text-zinc-300">
                  Team <span className="font-normal text-zinc-500">(optional)</span>
                </Label>
                <Input
                  id="call-agent-team"
                  data-slot="voice-call-agent-team"
                  list="call-agent-team-suggestions"
                  value={team}
                  onChange={(e) => setTeam(e.target.value)}
                  placeholder="e.g. game-designers"
                  className="border-white/15 bg-zinc-950 text-zinc-100 placeholder:text-zinc-500"
                />
                {existingTeamNames.length > 0 ? (
                  <datalist id="call-agent-team-suggestions">
                    {existingTeamNames.map((t) => (
                      <option key={t} value={t} />
                    ))}
                  </datalist>
                ) : null}
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="call-agent-tags" className="text-xs text-zinc-300">
                  Tags <span className="font-normal text-zinc-500">(comma-separated)</span>
                </Label>
                <Input
                  id="call-agent-tags"
                  data-slot="voice-call-agent-tags"
                  value={tagsInput}
                  onChange={(e) => setTagsInput(e.target.value)}
                  placeholder="e.g. design, combat, review"
                  className="border-white/15 bg-zinc-950 text-zinc-100 placeholder:text-zinc-500"
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <Label className="text-xs text-zinc-300">
                Allowed Toolboxes <span className="font-normal text-zinc-500">(optional)</span>
              </Label>
              <div
                role="group"
                aria-label="Allowed Toolboxes"
                data-slot="voice-call-toolboxes"
                className="flex flex-wrap gap-1.5"
              >
                {AGENT_TOOLBOX_OPTIONS.map((tb) => {
                  const isChecked = toolboxes.includes(tb.id);
                  return (
                    <label
                      key={tb.id}
                      data-slot="voice-call-toolbox-chip"
                      data-toolbox={tb.id}
                      data-checked={isChecked ? "true" : "false"}
                      className={cn(
                        "inline-flex cursor-pointer items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs transition",
                        isChecked
                          ? "border-sky-400/60 bg-sky-500/20 text-sky-100"
                          : "border-white/12 bg-white/5 text-zinc-300 hover:border-white/30",
                      )}
                    >
                      <input
                        type="checkbox"
                        checked={isChecked}
                        onChange={() => handleToggleToolbox(tb.id)}
                        className="sr-only"
                      />
                      <span
                        aria-hidden
                        className={cn(
                          "flex size-3.5 items-center justify-center rounded border",
                          isChecked
                            ? "border-sky-300 bg-sky-400 text-zinc-950"
                            : "border-white/30 bg-transparent text-transparent",
                        )}
                      >
                        <Check className="size-2.5 stroke-[3]" />
                      </span>
                      <span>{tb.label}</span>
                    </label>
                  );
                })}
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="call-agent-text-model" className="text-xs text-zinc-300">
                  T3 Text Model <span className="font-normal text-zinc-500">(optional)</span>
                </Label>
                <Input
                  id="call-agent-text-model"
                  data-slot="voice-call-text-model"
                  value={textModel}
                  onChange={(e) => setTextModel(e.target.value)}
                  placeholder="e.g. claude-sonnet-5-5"
                  className="border-white/15 bg-zinc-950 text-zinc-100 placeholder:text-zinc-500"
                />
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="call-agent-text-provider" className="text-xs text-zinc-300">
                  T3 Provider Instance <span className="font-normal text-zinc-500">(optional)</span>
                </Label>
                <Input
                  id="call-agent-text-provider"
                  data-slot="voice-call-text-provider"
                  value={textProviderInstanceId}
                  onChange={(e) => setTextProviderInstanceId(e.target.value)}
                  placeholder="e.g. claude-pool"
                  className="border-white/15 bg-zinc-950 text-zinc-100 placeholder:text-zinc-500"
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <Label className="text-xs text-zinc-300">Aura tint</Label>
              <div className="flex flex-wrap gap-1.5">
                {AURA_PALETTES.map((pal) => {
                  const isPicked = pal.id === paletteId;
                  return (
                    <button
                      key={pal.id}
                      type="button"
                      onClick={() => setPaletteId(pal.id)}
                      className={cn(
                        "flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs transition",
                        isPicked
                          ? "border-white/60 bg-white/15 text-white"
                          : "border-white/12 bg-white/5 text-zinc-300 hover:border-white/30",
                      )}
                    >
                      <span
                        aria-hidden
                        className="size-2.5 rounded-full"
                        style={{
                          background: `linear-gradient(135deg, ${pal.primary}, ${pal.secondary})`,
                        }}
                      />
                      {pal.label}
                    </button>
                  );
                })}
              </div>
            </div>

            {saveError ? (
              <p
                role="alert"
                data-slot="voice-agent-save-error"
                className="rounded-md border border-red-400/35 bg-red-500/12 px-2.5 py-1.5 text-xs text-red-200"
              >
                {saveError}
              </p>
            ) : null}

            <div className="flex justify-end gap-2 pt-1">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={savingAgent}
                onClick={() => {
                  stopPreview();
                  setPreviewError(null);
                  resetForm();
                  setShowNewAgentForm(false);
                }}
                className="text-zinc-300 hover:bg-white/10 hover:text-white"
              >
                Cancel
              </Button>
              <Button
                type="submit"
                size="sm"
                disabled={savingAgent}
                data-slot="voice-call-save-agent"
                className="bg-white text-zinc-950 hover:bg-zinc-200 disabled:opacity-50"
              >
                {savingAgent ? (
                  <Loader2 className="mr-1 size-3.5 animate-spin" aria-hidden />
                ) : editingAgentId ? (
                  <Check className="mr-1 size-3.5" aria-hidden />
                ) : (
                  <Plus className="mr-1 size-3.5" aria-hidden />
                )}
                {editingAgentId ? "Save changes" : "Save agent"}
              </Button>
            </div>
          </form>
        ) : null}
      </div>

      <DialogFooter className="shrink-0 items-center justify-between gap-2 border-t border-white/10 pt-3 sm:justify-between">
        <div className="flex flex-wrap items-center gap-3">
          <span className="text-xs text-zinc-400">
            {inCallSet.size === 0
              ? "Tick any agent to join the voice room"
              : inCallSet.size === 1
                ? "1 agent in the room"
                : `${inCallSet.size} agents in the room`}
          </span>
          {onToggleInterjections ? (
            <button
              type="button"
              data-slot="voice-interjections-toggle"
              aria-pressed={interjectionsEnabled}
              onClick={() => onToggleInterjections(!interjectionsEnabled)}
              className={cn(
                "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition",
                interjectionsEnabled
                  ? "border-sky-400/40 bg-sky-500/15 text-sky-200 hover:bg-sky-500/25"
                  : "border-white/15 bg-white/5 text-zinc-400 hover:bg-white/10 hover:text-zinc-200",
              )}
            >
              <span>Interjections: {interjectionsEnabled ? "On" : "Off"}</span>
            </button>
          ) : null}
        </div>
        <Button
          type="button"
          variant="ghost"
          onClick={() => onOpenChange(false)}
          className="text-zinc-200 hover:bg-white/10 hover:text-white"
        >
          Done
        </Button>
      </DialogFooter>
    </DialogContent>
  );
}

export function VoiceCallModal(props: VoiceCallModalProps) {
  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      {props.open ? (
        <VoiceCallModalBody
          onOpenChange={props.onOpenChange}
          agents={props.agents}
          inCallAgentIds={props.inCallAgentIds}
          agentSnapshots={props.agentSnapshots}
          providers={props.providers}
          codexVoices={props.codexVoices}
          onSaveNewAgent={props.onSaveNewAgent}
          onUpdateAgent={props.onUpdateAgent}
          onDeleteAgent={props.onDeleteAgent}
          onJoinAgent={props.onJoinAgent}
          onLeaveAgent={props.onLeaveAgent}
          interjectionsEnabled={props.interjectionsEnabled}
          onToggleInterjections={props.onToggleInterjections}
        />
      ) : null}
    </Dialog>
  );
}
