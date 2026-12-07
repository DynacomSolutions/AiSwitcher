import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  ExternalLink,
  MessageSquare,
  Mic,
  MicOff,
  PanelRightClose,
  PanelRightOpen,
  Phone,
  PhoneOff,
  Plus,
  Radio,
  Send,
  Sparkles,
  Trash2,
} from "lucide-react";
import { toast } from "sonner";

import { AddAgentDialog } from "@/features/voice/AddAgentDialog";
import {
  buildThreadContextPrompt,
  createDefaultAgents,
  FALLBACK_PROVIDERS,
  formatT3DeltaUpdate,
  paletteById,
  providerLabel,
  shortModelName,
  stateLabel,
  type MicMode,
  type VoiceAgentSlot,
  type VoiceState,
  type VoiceTranscriptItem,
} from "@/features/voice/model";
import { VoiceAuraCanvas } from "@/features/voice/VoiceAuraCanvas";
import { VoiceSessionEngine } from "@/features/voice/voice-engine";
import { api } from "@/lib/api";
import { cn } from "@/lib/utils";
import type { VoiceT3Message } from "@/types/api";

function makeId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

export function VoicePage() {
  const [agents, setAgents] = useState<VoiceAgentSlot[]>(() => createDefaultAgents());
  const [activeAgentId, setActiveAgentId] = useState<string>("agent-grok-eve");
  const [voiceState, setVoiceState] = useState<VoiceState>("idle");
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [muted, setMuted] = useState(false);
  const [micMode, setMicMode] = useState<MicMode>("open");
  const [pttActive, setPttActive] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(true);
  const [drawerTab, setDrawerTab] = useState<"voice" | "t3">("voice");
  const [addDialogOpen, setAddDialogOpen] = useState(false);
  const [selectedEnvId, setSelectedEnvId] = useState<string>("");
  const [selectedThreadId, setSelectedThreadId] = useState<string>("");
  const [transcript, setTranscript] = useState<VoiceTranscriptItem[]>([]);
  const [liveCaption, setLiveCaption] = useState<string>("");
  const [quickSendText, setQuickSendText] = useState<string>("");
  const [sendingToT3, setSendingToT3] = useState(false);
  const [analysers, setAnalysers] = useState<{ input: AnalyserNode | null; output: AnalyserNode | null }>({
    input: null,
    output: null,
  });

  const configQuery = useQuery({
    queryKey: ["voice-config"],
    queryFn: () => api.getVoiceConfig(),
    staleTime: 30_000,
  });

  const codexVoicesQuery = useQuery({
    queryKey: ["voice-codex-voices"],
    queryFn: () => api.getVoiceCodexVoices(),
    staleTime: 60_000,
    enabled: Boolean(configQuery.data?.gatewayConfigured),
  });

  const t3Configured = configQuery.data?.t3.configured === true;

  const envsQuery = useQuery({
    queryKey: ["voice-t3-environments"],
    queryFn: () => api.getVoiceT3Environments(),
    enabled: t3Configured,
    staleTime: 30_000,
  });

  const environments = envsQuery.data?.environments ?? [];
  const effectiveEnvId = selectedEnvId || environments[0]?.id || "";

  const threadsQuery = useQuery({
    queryKey: ["voice-t3-threads", effectiveEnvId],
    queryFn: () => api.getVoiceT3Threads({ environmentId: effectiveEnvId || undefined, limit: 40 }),
    enabled: t3Configured,
    refetchInterval: 15_000,
  });

  const threads = threadsQuery.data?.threads ?? [];
  const effectiveThreadId = selectedThreadId || threads[0]?.id || "";
  const activeThreadSummary = useMemo(
    () => threads.find((t) => t.id === effectiveThreadId) ?? null,
    [threads, effectiveThreadId],
  );

  const threadDetailQuery = useQuery({
    queryKey: ["voice-t3-thread-detail", effectiveThreadId, effectiveEnvId],
    queryFn: () =>
      api.getVoiceT3Thread(effectiveThreadId, {
        environmentId: effectiveEnvId || undefined,
        limit: 30,
      }),
    enabled: t3Configured && effectiveThreadId.length > 0,
    refetchInterval: voiceState !== "idle" ? 4_000 : 12_000,
  });

  const t3Messages: VoiceT3Message[] = threadDetailQuery.data?.messages ?? [];
  const providers = configQuery.data?.providers ?? FALLBACK_PROVIDERS;
  const codexVoices = codexVoicesQuery.data?.voices ?? [];
  const gatewayApps = configQuery.data?.apps ?? [];

  const activeAgent = useMemo(
    () => agents.find((a) => a.id === activeAgentId) ?? agents[0],
    [agents, activeAgentId],
  );
  const activePalette = useMemo(() => paletteById(activeAgent?.paletteId), [activeAgent]);
  const isConnected = voiceState !== "idle" && voiceState !== "error";

  const engineRef = useRef<VoiceSessionEngine | null>(null);
  const seenT3MessageIdsRef = useRef<Set<string>>(new Set());
  const lastThreadKeyRef = useRef<string>("");
  const latestContextRef = useRef({
    activeAgent,
    agents,
    activeThreadSummary,
    t3Messages,
    transcript,
    effectiveThreadId,
    effectiveEnvId,
    t3Configured,
  });
  latestContextRef.current = {
    activeAgent,
    agents,
    activeThreadSummary,
    t3Messages,
    transcript,
    effectiveThreadId,
    effectiveEnvId,
    t3Configured,
  };

  const refetchThreadDetailRef = useRef(threadDetailQuery.refetch);
  refetchThreadDetailRef.current = threadDetailQuery.refetch;

  const postToT3Thread = useCallback(async (text: string, agentName?: string): Promise<{ ok: boolean; detail?: string }> => {
    const { effectiveThreadId: tid, effectiveEnvId: eid, t3Configured: hasT3 } = latestContextRef.current;
    const clean = text.trim();
    if (!clean) return { ok: false, detail: "Empty message" };
    if (!hasT3 || !tid) {
      return { ok: false, detail: "No T3 Code thread is linked" };
    }
    setSendingToT3(true);
    try {
      const sent = await api.sendVoiceT3Message(tid, {
        text: clean,
        environmentId: eid || undefined,
        agentName,
      });
      if (sent.messageId) {
        seenT3MessageIdsRef.current.add(sent.messageId);
      }
      setTranscript((prev) => [
        ...prev,
        {
          id: makeId("t3-sent"),
          role: "system",
          text: `Sent to T3 thread: ${clean}`,
          createdAt: new Date().toISOString(),
          sentToT3: true,
        },
      ]);
      toast.success("Sent to T3 thread");
      refetchThreadDetailRef.current().catch(() => undefined);
      return { ok: true, detail: "Posted to T3 Code thread" };
    } catch (err) {
      const detail = err instanceof Error ? err.message : "Failed to send to T3 thread";
      toast.error(detail);
      return { ok: false, detail };
    } finally {
      setSendingToT3(false);
    }
  }, []);

  const postToT3ThreadRef = useRef(postToT3Thread);
  postToT3ThreadRef.current = postToT3Thread;

  // Manage VoiceSessionEngine external lifecycle (mount-only so React re-renders never disconnect)
  useEffect(() => {
    const engine = new VoiceSessionEngine({
      onStateChange: (next) => setVoiceState(next),
      onError: (msg) => {
        setErrorMessage(msg);
        toast.error(msg);
      },
      onUserTranscript: (text) => {
        setLiveCaption(text);
        setTranscript((prev) => [
          ...prev,
          {
            id: makeId("user"),
            role: "user",
            text,
            createdAt: new Date().toISOString(),
          },
        ]);
      },
      onAssistantTranscript: (text, isFinal) => {
        setLiveCaption(text);
        if (!isFinal) return;
        const current = latestContextRef.current.activeAgent;
        setTranscript((prev) => [
          ...prev,
          {
            id: makeId("assistant"),
            role: "assistant",
            text,
            createdAt: new Date().toISOString(),
            agentId: current?.id,
            agentName: current?.name,
            provider: current?.provider,
            paletteId: current?.paletteId,
          },
        ]);
      },
      onToolSendToThread: async (text) => {
        const current = latestContextRef.current.activeAgent;
        return postToT3ThreadRef.current(text, current?.name);
      },
      onAnalysersReady: (input, output) => {
        setAnalysers({ input, output });
      },
    });
    engineRef.current = engine;
    return () => {
      engine.disconnect();
      engineRef.current = null;
    };
  }, []);

  // Inject new T3 thread turns into the active voice session when polling detects updates
  const loadedThreadId = threadDetailQuery.data?.thread?.id ?? "";
  useEffect(() => {
    if (!effectiveThreadId || !threadDetailQuery.data || loadedThreadId !== effectiveThreadId) {
      return;
    }
    const threadKey = `${effectiveEnvId}:${effectiveThreadId}`;
    if (lastThreadKeyRef.current !== threadKey) {
      lastThreadKeyRef.current = threadKey;
      seenT3MessageIdsRef.current = new Set(t3Messages.map((m) => m.id));
      return;
    }
    const fresh: VoiceT3Message[] = [];
    for (const msg of t3Messages) {
      if (!seenT3MessageIdsRef.current.has(msg.id)) {
        seenT3MessageIdsRef.current.add(msg.id);
        fresh.push(msg);
      }
    }
    if (fresh.length === 0) return;

    setTranscript((prev) => [
      ...prev,
      ...fresh.map((m) => ({
        id: makeId("t3-in"),
        role: "t3" as const,
        text: m.text,
        createdAt: m.createdAt ?? new Date().toISOString(),
        agentName: m.author ?? `T3 ${m.role}`,
      })),
    ]);

    if (voiceState !== "idle" && voiceState !== "error") {
      const updatePrompt = formatT3DeltaUpdate(fresh);
      if (updatePrompt) {
        engineRef.current?.injectContextUpdate(updatePrompt);
      }
    }
  }, [t3Messages, threadDetailQuery.data, loadedThreadId, effectiveEnvId, effectiveThreadId, voiceState]);

  // Spacebar shortcut for push-to-talk when connected in PTT mode
  useEffect(() => {
    if (micMode !== "ptt" || !isConnected) return;
    const isEditable = (target: EventTarget | null) => {
      if (!(target instanceof HTMLElement)) return false;
      const tag = target.tagName;
      return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.code === "Space" && !e.repeat && !isEditable(e.target)) {
        e.preventDefault();
        setPttActive(true);
        engineRef.current?.setPttPressed(true);
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code === "Space" && !isEditable(e.target)) {
        e.preventDefault();
        setPttActive(false);
        engineRef.current?.setPttPressed(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
    };
  }, [micMode, isConnected]);

  const connectAgent = useCallback(
    async (agent: VoiceAgentSlot) => {
      setErrorMessage(null);
      const { agents: allAgents, activeThreadSummary: thread, t3Messages: msgs, transcript: history } = latestContextRef.current;
      const instructions = buildThreadContextPrompt({
        activeAgent: agent,
        allAgents,
        thread,
        t3Messages: msgs,
        voiceTranscript: history,
      });
      await engineRef.current?.connect({
        provider: agent.provider,
        model: agent.model,
        voice: agent.voice,
        app: agent.app,
        instructions,
        micMode,
        muted,
      });
    },
    [micMode, muted],
  );

  const handleToggleConnect = async () => {
    if (!activeAgent) return;
    if (isConnected) {
      engineRef.current?.disconnect();
      return;
    }
    await connectAgent(activeAgent);
  };

  const handleSelectAgent = async (agent: VoiceAgentSlot) => {
    if (agent.id === activeAgent?.id) return;
    setActiveAgentId(agent.id);
    if (isConnected) {
      setTranscript((prev) => [
        ...prev,
        {
          id: makeId("handoff"),
          role: "system",
          text: `Handing off conversation to ${agent.name} (${providerLabel(agent.provider)}, ${agent.voice})`,
          createdAt: new Date().toISOString(),
        },
      ]);
      await connectAgent(agent);
    }
  };

  const handleRemoveAgent = (id: string) => {
    if (agents.length <= 1) return;
    const nextList = agents.filter((a) => a.id !== id);
    setAgents(nextList);
    latestContextRef.current.agents = nextList;
    if (activeAgentId === id) {
      const fallback = nextList[0];
      setActiveAgentId(fallback.id);
      latestContextRef.current.activeAgent = fallback;
      if (isConnected) {
        connectAgent(fallback).catch(() => undefined);
      }
    }
  };

  const handleAddAgent = (agent: VoiceAgentSlot) => {
    const nextList = [...agents, agent];
    setAgents(nextList);
    setActiveAgentId(agent.id);
    latestContextRef.current.agents = nextList;
    latestContextRef.current.activeAgent = agent;
    if (isConnected) {
      connectAgent(agent).catch(() => undefined);
    }
  };

  const handleToggleMute = () => {
    const next = !muted;
    setMuted(next);
    engineRef.current?.setMuted(next);
  };

  const handleToggleMicMode = () => {
    const next: MicMode = micMode === "open" ? "ptt" : "open";
    setMicMode(next);
    setPttActive(false);
    engineRef.current?.setMicMode(next);
  };

  const handleQuickSendSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const text = quickSendText.trim();
    if (!text) return;
    const res = await postToT3Thread(text, activeAgent?.name);
    if (res.ok) setQuickSendText("");
  };

  const openInT3Url =
    threadDetailQuery.data?.thread?.webUrl ??
    activeThreadSummary?.webUrl ??
    configQuery.data?.t3.webUrl;

  return (
    <div className="relative flex h-full w-full overflow-hidden bg-[#05060b] text-zinc-100">
      {/* Main full-viewport ambient stage */}
      <div className="relative flex min-w-0 flex-1 flex-col">
        {/* Audio-reactive canvas background */}
        <div className="absolute inset-0">
          <VoiceAuraCanvas
            state={voiceState}
            palette={activePalette}
            inputAnalyser={analysers.input}
            outputAnalyser={analysers.output}
            muted={muted}
          />
        </div>

        {/* Top floating glass HUD */}
        <header className="relative z-10 flex flex-wrap items-center justify-between gap-2 p-3 sm:p-4">
          <div className="flex flex-wrap items-center gap-2 rounded-2xl border border-white/10 bg-zinc-950/60 px-3 py-2 backdrop-blur-xl">
            <div className="flex items-center gap-2 pr-1">
              <span
                className="size-2 rounded-full"
                style={{
                  backgroundColor: activePalette.primary,
                  boxShadow: `0 0 10px ${activePalette.glow}`,
                }}
              />
              <span className="text-xs font-semibold tracking-wide text-zinc-200 uppercase">Voice Agent</span>
            </div>

            {t3Configured ? (
              <>
                <span aria-hidden className="h-4 w-px bg-white/12" />
                <select
                  aria-label="T3 machine or environment"
                  value={effectiveEnvId}
                  onChange={(e) => {
                    setSelectedEnvId(e.target.value);
                    setSelectedThreadId("");
                  }}
                  className="h-7 max-w-40 rounded-lg border border-white/10 bg-white/5 px-2 text-xs text-zinc-200 outline-none focus:border-white/30"
                >
                  {environments.length === 0 ? (
                    <option value="">Local T3</option>
                  ) : (
                    environments.map((env) => (
                      <option key={env.id} value={env.id} className="bg-zinc-900">
                        {env.name}
                      </option>
                    ))
                  )}
                </select>

                <select
                  aria-label="T3 thread"
                  value={effectiveThreadId}
                  onChange={(e) => setSelectedThreadId(e.target.value)}
                  className="h-7 max-w-56 rounded-lg border border-white/10 bg-white/5 px-2 text-xs text-zinc-200 outline-none focus:border-white/30"
                >
                  {threads.length === 0 ? (
                    <option value="">No threads found</option>
                  ) : (
                    threads.map((th) => (
                      <option key={th.id} value={th.id} className="bg-zinc-900">
                        {th.title}
                      </option>
                    ))
                  )}
                </select>

                {openInT3Url ? (
                  <a
                    href={openInT3Url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex h-7 items-center gap-1.5 rounded-lg border border-white/12 bg-white/8 px-2.5 text-xs font-medium text-zinc-100 transition hover:bg-white/15"
                  >
                    Open in T3
                    <ExternalLink className="size-3" aria-hidden />
                  </a>
                ) : null}
              </>
            ) : (
              <>
                <span aria-hidden className="h-4 w-px bg-white/12" />
                <span
                  className="text-xs text-zinc-400"
                  title={configQuery.data?.t3.note ?? "Set AIS_T3_API_URL to link T3 threads"}
                >
                  Standalone mode (T3 API not configured)
                </span>
              </>
            )}
          </div>

          <div className="flex items-center gap-2">
            {!configQuery.isLoading && configQuery.data && !configQuery.data.gatewayConfigured ? (
              <div className="rounded-xl border border-amber-500/30 bg-amber-950/50 px-3 py-1.5 text-xs text-amber-200 backdrop-blur-xl">
                Gateway proxy not configured
              </div>
            ) : null}
            <button
              type="button"
              onClick={() => setDrawerOpen((v) => !v)}
              aria-label={drawerOpen ? "Hide transcript drawer" : "Show transcript drawer"}
              className="inline-flex h-9 items-center gap-1.5 rounded-xl border border-white/10 bg-zinc-950/60 px-3 text-xs font-medium text-zinc-200 backdrop-blur-xl transition hover:bg-white/10"
            >
              {drawerOpen ? <PanelRightClose className="size-4" aria-hidden /> : <PanelRightOpen className="size-4" aria-hidden />}
              <span className="hidden sm:inline">Activity</span>
            </button>
          </div>
        </header>

        {/* Centre overlay: active status badge & live caption */}
        <div className="pointer-events-none relative z-10 flex flex-1 flex-col items-center justify-between px-4 py-6">
          <div className="flex flex-col items-center gap-2">
            <div className="inline-flex items-center gap-2 rounded-full border border-white/12 bg-zinc-950/55 px-3.5 py-1 text-xs backdrop-blur-xl">
              <span
                className={cn(
                  "size-2 rounded-full",
                  voiceState === "error"
                    ? "bg-red-500"
                    : voiceState === "speaking" || voiceState === "listening"
                      ? "animate-pulse"
                      : "",
                )}
                style={
                  voiceState !== "error"
                    ? { backgroundColor: activePalette.primary, boxShadow: `0 0 8px ${activePalette.glow}` }
                    : undefined
                }
              />
              <span className="font-medium text-zinc-100">{stateLabel(voiceState)}</span>
              {activeAgent ? (
                <>
                  <span aria-hidden className="text-white/25">/</span>
                  <span className="text-zinc-300">{activeAgent.name}</span>
                  <span className="hidden text-zinc-400 sm:inline">
                    ({shortModelName(activeAgent.model)} &middot; {activeAgent.voice})
                  </span>
                </>
              ) : null}
            </div>
            {errorMessage ? (
              <p className="max-w-md rounded-xl border border-red-500/30 bg-red-950/60 px-3 py-1.5 text-center text-xs text-red-200 backdrop-blur-md">
                {errorMessage}
              </p>
            ) : null}
          </div>

          {/* Live caption strip */}
          <div className="w-full max-w-xl text-center">
            {liveCaption ? (
              <p className="inline-block rounded-2xl border border-white/10 bg-zinc-950/65 px-4 py-2 text-sm leading-relaxed text-zinc-100 backdrop-blur-xl">
                {liveCaption}
              </p>
            ) : (
              <p className="text-xs text-zinc-400">
                {isConnected
                  ? micMode === "ptt"
                    ? "Hold Space or Push to Talk to speak"
                    : "Speak naturally or switch voice agents below"
                  : "Pick a voice agent and press Connect to start talking"}
              </p>
            )}
          </div>
        </div>

        {/* Bottom floating multi-agent roster + control dock */}
        <footer className="relative z-10 flex flex-col items-center gap-3 px-4 pb-5">
          {/* Multi-agent roster pills */}
          <div
            role="list"
            aria-label="Session voice agents"
            className="flex max-w-full flex-wrap items-center justify-center gap-2"
          >
            {agents.map((agent) => {
              const pal = paletteById(agent.paletteId);
              const selected = agent.id === activeAgent?.id;
              return (
                <div
                  key={agent.id}
                  role="listitem"
                  className={cn(
                    "group inline-flex items-center gap-1.5 rounded-full border pl-3 pr-2 py-1 text-xs backdrop-blur-xl transition",
                    selected
                      ? "border-white/35 bg-white/14 text-white shadow-lg"
                      : "border-white/10 bg-zinc-950/55 text-zinc-300 hover:border-white/25 hover:bg-white/8",
                  )}
                  style={selected ? { boxShadow: `0 0 22px ${pal.glow}` } : undefined}
                >
                  <button
                    type="button"
                    onClick={() => handleSelectAgent(agent)}
                    className="flex items-center gap-2 text-left outline-none"
                  >
                    <span
                      aria-hidden
                      className="size-2.5 shrink-0 rounded-full"
                      style={{ background: `linear-gradient(135deg, ${pal.primary}, ${pal.secondary})` }}
                    />
                    <span className="font-medium">{agent.name}</span>
                    <span className="hidden text-[11px] text-zinc-400 md:inline">
                      {shortModelName(agent.model)} &middot; {agent.voice}
                    </span>
                  </button>
                  {agents.length > 1 ? (
                    <button
                      type="button"
                      onClick={() => handleRemoveAgent(agent.id)}
                      aria-label={`Remove ${agent.name}`}
                      className="ml-0.5 rounded-full p-0.5 text-zinc-500 opacity-70 transition hover:bg-white/10 hover:text-zinc-200 group-hover:opacity-100"
                    >
                      <Trash2 className="size-3" aria-hidden />
                    </button>
                  ) : null}
                </div>
              );
            })}

            <button
              type="button"
              onClick={() => setAddDialogOpen(true)}
              className="inline-flex items-center gap-1 rounded-full border border-dashed border-white/20 bg-zinc-950/50 px-3 py-1 text-xs text-zinc-300 backdrop-blur-xl transition hover:border-white/40 hover:bg-white/10 hover:text-white"
            >
              <Plus className="size-3.5" aria-hidden />
              Add agent
            </button>
          </div>

          {/* Primary floating glass control dock */}
          <div className="flex flex-wrap items-center justify-center gap-2 rounded-2xl border border-white/12 bg-zinc-950/70 p-2 shadow-2xl backdrop-blur-2xl">
            <button
              type="button"
              onClick={handleToggleConnect}
              className={cn(
                "inline-flex h-10 items-center gap-2 rounded-xl px-4 text-sm font-medium transition",
                isConnected
                  ? "bg-red-500/90 text-white hover:bg-red-500"
                  : "bg-white text-zinc-950 hover:bg-zinc-200",
              )}
            >
              {isConnected ? (
                <>
                  <PhoneOff className="size-4" aria-hidden />
                  Disconnect
                </>
              ) : (
                <>
                  <Phone className="size-4" aria-hidden />
                  Connect
                </>
              )}
            </button>

            <button
              type="button"
              onClick={handleToggleMute}
              aria-pressed={muted}
              className={cn(
                "inline-flex h-10 items-center gap-1.5 rounded-xl border px-3 text-xs font-medium transition",
                muted
                  ? "border-red-500/40 bg-red-500/20 text-red-200"
                  : "border-white/12 bg-white/6 text-zinc-100 hover:bg-white/12",
              )}
            >
              {muted ? <MicOff className="size-4" aria-hidden /> : <Mic className="size-4" aria-hidden />}
              {muted ? "Muted" : "Mic on"}
            </button>

            <button
              type="button"
              onClick={handleToggleMicMode}
              className="inline-flex h-10 items-center gap-1.5 rounded-xl border border-white/12 bg-white/6 px-3 text-xs font-medium text-zinc-100 transition hover:bg-white/12"
            >
              <Radio className="size-4" aria-hidden />
              {micMode === "open" ? "Open mic" : "Push to talk"}
            </button>

            {micMode === "ptt" && isConnected ? (
              <button
                type="button"
                onMouseDown={() => {
                  setPttActive(true);
                  engineRef.current?.setPttPressed(true);
                }}
                onMouseUp={() => {
                  setPttActive(false);
                  engineRef.current?.setPttPressed(false);
                }}
                onMouseLeave={() => {
                  if (pttActive) {
                    setPttActive(false);
                    engineRef.current?.setPttPressed(false);
                  }
                }}
                onTouchStart={(e) => {
                  e.preventDefault();
                  setPttActive(true);
                  engineRef.current?.setPttPressed(true);
                }}
                onTouchEnd={() => {
                  setPttActive(false);
                  engineRef.current?.setPttPressed(false);
                }}
                className={cn(
                  "inline-flex h-10 items-center gap-1.5 rounded-xl border px-3.5 text-xs font-semibold transition select-none",
                  pttActive
                    ? "border-emerald-400/60 bg-emerald-500/30 text-emerald-100"
                    : "border-white/15 bg-white/10 text-zinc-100 hover:bg-white/15",
                )}
              >
                <Sparkles className="size-3.5" aria-hidden />
                {pttActive ? "Talking..." : "Hold to talk"}
              </button>
            ) : null}
          </div>
        </footer>
      </div>

      {/* Collapsible compact live transcript & T3 thread activity drawer */}
      {drawerOpen ? (
        <aside className="relative z-20 flex h-full w-80 shrink-0 flex-col border-l border-white/10 bg-zinc-950/85 backdrop-blur-2xl sm:w-96">
          <div className="flex items-center justify-between border-b border-white/10 px-3 py-2.5">
            <div className="inline-flex rounded-lg border border-white/10 bg-white/5 p-0.5 text-xs">
              <button
                type="button"
                onClick={() => setDrawerTab("voice")}
                className={cn(
                  "rounded-md px-2.5 py-1 font-medium transition",
                  drawerTab === "voice" ? "bg-white/15 text-white" : "text-zinc-400 hover:text-zinc-200",
                )}
              >
                Voice chat ({transcript.length})
              </button>
              <button
                type="button"
                onClick={() => setDrawerTab("t3")}
                className={cn(
                  "rounded-md px-2.5 py-1 font-medium transition",
                  drawerTab === "t3" ? "bg-white/15 text-white" : "text-zinc-400 hover:text-zinc-200",
                )}
              >
                T3 thread ({t3Messages.length})
              </button>
            </div>
            <button
              type="button"
              onClick={() => setDrawerOpen(false)}
              aria-label="Close activity drawer"
              className="rounded-lg p-1.5 text-zinc-400 transition hover:bg-white/10 hover:text-zinc-100"
            >
              <PanelRightClose className="size-4" aria-hidden />
            </button>
          </div>

          <div className="flex-1 space-y-2.5 overflow-y-auto p-3">
            {drawerTab === "voice" ? (
              transcript.length === 0 ? (
                <div className="flex h-full flex-col items-center justify-center gap-2 text-center text-xs text-zinc-500">
                  <MessageSquare className="size-6 opacity-40" aria-hidden />
                  <p>Live multi-agent voice turns appear here.</p>
                </div>
              ) : (
                transcript.map((item) => {
                  const pal = item.paletteId ? paletteById(item.paletteId) : null;
                  return (
                    <div
                      key={item.id}
                      className={cn(
                        "rounded-xl border p-2.5 text-xs leading-relaxed",
                        item.role === "user"
                          ? "border-white/15 bg-white/8 text-zinc-100"
                          : item.role === "system"
                            ? "border-white/8 bg-white/3 text-zinc-400"
                            : item.role === "t3"
                              ? "border-sky-500/25 bg-sky-950/35 text-sky-100"
                              : "border-white/10 bg-zinc-900/75 text-zinc-200",
                      )}
                    >
                      <div className="mb-1 flex items-center justify-between gap-2">
                        <span className="inline-flex items-center gap-1.5 font-medium text-zinc-300">
                          {pal ? (
                            <span
                              aria-hidden
                              className="size-2 rounded-full"
                              style={{ backgroundColor: pal.primary }}
                            />
                          ) : null}
                          {item.role === "user"
                            ? "You"
                            : item.role === "system"
                              ? "Session"
                              : item.agentName ?? "Voice Agent"}
                        </span>
                        {t3Configured && effectiveThreadId && item.role !== "system" && !item.sentToT3 ? (
                          <button
                            type="button"
                            disabled={sendingToT3}
                            onClick={() => postToT3Thread(item.text, item.agentName ?? activeAgent?.name)}
                            className="inline-flex items-center gap-1 rounded-md border border-white/10 bg-white/5 px-1.5 py-0.5 text-[11px] text-zinc-300 transition hover:bg-white/15 hover:text-white"
                          >
                            <Send className="size-2.5" aria-hidden />
                            Send to T3
                          </button>
                        ) : null}
                      </div>
                      <p className="whitespace-pre-wrap break-words">{item.text}</p>
                    </div>
                  );
                })
              )
            ) : !t3Configured ? (
              <div className="rounded-xl border border-white/10 bg-white/4 p-3 text-xs text-zinc-400">
                <p className="font-medium text-zinc-200">T3 Code sync is not configured</p>
                <p className="mt-1 leading-relaxed">
                  {configQuery.data?.t3.note ??
                    "Set AIS_T3_API_URL in the console environment to browse machines, link threads, and sync turns."}
                </p>
              </div>
            ) : t3Messages.length === 0 ? (
              <div className="flex h-full flex-col items-center justify-center gap-2 text-center text-xs text-zinc-500">
                <MessageSquare className="size-6 opacity-40" aria-hidden />
                <p>{effectiveThreadId ? "No messages in this T3 thread yet." : "Select a T3 thread above."}</p>
              </div>
            ) : (
              t3Messages.map((msg) => (
                <div
                  key={msg.id}
                  className={cn(
                    "rounded-xl border p-2.5 text-xs leading-relaxed",
                    msg.role === "user"
                      ? "border-white/15 bg-white/8 text-zinc-100"
                      : "border-white/10 bg-zinc-900/70 text-zinc-300",
                  )}
                >
                  <div className="mb-1 flex items-center justify-between text-[11px] text-zinc-400">
                    <span className="font-medium uppercase tracking-wide">{msg.author ?? msg.role}</span>
                  </div>
                  <p className="whitespace-pre-wrap break-words">{msg.text}</p>
                </div>
              ))
            )}
          </div>

          {/* Quick send to T3 thread composer */}
          <form onSubmit={handleQuickSendSubmit} className="border-t border-white/10 p-3">
            <div className="flex items-center gap-2">
              <input
                type="text"
                value={quickSendText}
                onChange={(e) => setQuickSendText(e.target.value)}
                disabled={!t3Configured || !effectiveThreadId || sendingToT3}
                placeholder={
                  t3Configured && effectiveThreadId
                    ? "Send instruction to T3 thread..."
                    : "Link a T3 thread to send..."
                }
                className="h-9 min-w-0 flex-1 rounded-xl border border-white/12 bg-white/6 px-3 text-xs text-zinc-100 placeholder:text-zinc-500 outline-none focus:border-white/30 disabled:opacity-50"
              />
              <button
                type="submit"
                disabled={!t3Configured || !effectiveThreadId || !quickSendText.trim() || sendingToT3}
                aria-label="Send to T3 thread"
                className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-white text-zinc-950 transition hover:bg-zinc-200 disabled:opacity-40"
              >
                <Send className="size-3.5" aria-hidden />
              </button>
            </div>
          </form>
        </aside>
      ) : null}

      <AddAgentDialog
        open={addDialogOpen}
        onOpenChange={setAddDialogOpen}
        providers={providers}
        codexVoices={codexVoices}
        apps={gatewayApps}
        existingAgents={agents}
        onAdd={handleAddAgent}
      />
    </div>
  );
}
