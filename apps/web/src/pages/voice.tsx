import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  ExternalLink,
  Hand,
  MessageSquare,
  Mic,
  MicOff,
  PanelRightClose,
  PanelRightOpen,
  Phone,
  PhoneOff,
  Play,
  Plus,
  Radio,
  Send,
  Sparkles,
  Trash2,
  Users,
  X,
} from "lucide-react";
import { toast } from "sonner";

import { AddAgentDialog } from "@/features/voice/AddAgentDialog";
import {
  buildThreadContextPrompt,
  computeCaptionHighlight,
  createDefaultAgents,
  FALLBACK_PROVIDERS,
  formatT3DeltaUpdate,
  paletteById,
  providerLabel,
  roomModeLabel,
  shortModelName,
  stateLabel,
  type LiveCaptionState,
  type MicMode,
  type RoomMode,
  type VoiceAgentSlot,
  type VoiceRoomSnapshot,
  type VoiceState,
  type VoiceTranscriptItem,
} from "@/features/voice/model";
import {
  clampPanelWidth,
  DEFAULT_PANEL_WIDTH,
  getPanelWidthBounds,
  loadSavedPanelWidth,
  nextPanelWidthForKey,
  savePanelWidth,
} from "@/features/voice/panel-resize";
import { VoiceAuraCanvas } from "@/features/voice/VoiceAuraCanvas";
import { MAX_AGENT_HOPS, VoiceRoomEngine } from "@/features/voice/voice-engine";
import { api } from "@/lib/api";
import { cn } from "@/lib/utils";
import type { VoiceT3Message } from "@/types/api";

function makeId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

const INITIAL_ROOM_SNAPSHOT: VoiceRoomSnapshot = {
  agents: {},
  speakingAgentId: null,
  roomMode: "round-table",
  agentHopCount: 0,
  maxAgentHops: MAX_AGENT_HOPS,
  hopsExhausted: false,
};

function agentStatusBadge(state: VoiceState): string | null {
  switch (state) {
    case "connecting":
      return "joining";
    case "listening":
      return "listening";
    case "thinking":
      return "thinking";
    case "speaking":
      return "speaking";
    case "error":
      return "error";
    default:
      return null;
  }
}

export function VoicePage() {
  const [agents, setAgents] = useState<VoiceAgentSlot[]>(() => createDefaultAgents());
  const [focusedAgentId, setFocusedAgentId] = useState<string>("agent-grok-eve");
  const [roomSnapshot, setRoomSnapshot] = useState<VoiceRoomSnapshot>(INITIAL_ROOM_SNAPSHOT);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [muted, setMuted] = useState(false);
  const [micMode, setMicMode] = useState<MicMode>("open");
  const [roomMode, setRoomMode] = useState<RoomMode>("round-table");
  const [pttActive, setPttActive] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(() =>
    typeof window !== "undefined" ? window.innerWidth >= 768 : true,
  );
  const [preferredPanelWidth, setPreferredPanelWidth] = useState<number>(() => loadSavedPanelWidth());
  const [containerWidth, setContainerWidth] = useState<number>(() =>
    typeof window !== "undefined" ? window.innerWidth : 1280,
  );
  const [isResizing, setIsResizing] = useState(false);
  const [drawerTab, setDrawerTab] = useState<"voice" | "t3">("voice");
  const [addDialogOpen, setAddDialogOpen] = useState(false);
  const [selectedEnvId, setSelectedEnvId] = useState<string>("");
  const [selectedThreadId, setSelectedThreadId] = useState<string>("");
  const [transcript, setTranscript] = useState<VoiceTranscriptItem[]>([]);
  const [liveCaption, setLiveCaption] = useState<LiveCaptionState | null>(null);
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

  // Derived room states (computed directly during render, no redundant effects)
  const joinedAgents = useMemo(
    () =>
      agents.filter((a) => {
        const st = roomSnapshot.agents[a.id]?.state ?? "idle";
        return st !== "idle" && st !== "error";
      }),
    [agents, roomSnapshot.agents],
  );
  const isAnyConnected = joinedAgents.length > 0;

  const speakingAgent = useMemo(
    () => (roomSnapshot.speakingAgentId ? agents.find((a) => a.id === roomSnapshot.speakingAgentId) ?? null : null),
    [agents, roomSnapshot.speakingAgentId],
  );

  const focusedAgent = useMemo(
    () =>
      speakingAgent ??
      agents.find((a) => a.id === focusedAgentId) ??
      joinedAgents[0] ??
      agents[0],
    [speakingAgent, agents, focusedAgentId, joinedAgents],
  );

  const overallVoiceState: VoiceState = useMemo(() => {
    const states = agents.map((a) => roomSnapshot.agents[a.id]?.state ?? "idle");
    if (states.includes("speaking")) return "speaking";
    if (states.includes("thinking")) return "thinking";
    if (states.includes("connecting")) return "connecting";
    if (states.includes("listening")) return "listening";
    if (states.includes("error")) return "error";
    return "idle";
  }, [agents, roomSnapshot.agents]);

  const primaryPalette = useMemo(() => paletteById(focusedAgent?.paletteId), [focusedAgent]);

  const secondaryPalettes = useMemo(
    () =>
      joinedAgents
        .filter((a) => a.id !== focusedAgent?.id)
        .map((a) => paletteById(a.paletteId)),
    [joinedAgents, focusedAgent?.id],
  );

  const isSomeoneBusy = overallVoiceState === "speaking" || overallVoiceState === "thinking";

  const threadDetailQuery = useQuery({
    queryKey: ["voice-t3-thread-detail", effectiveThreadId, effectiveEnvId],
    queryFn: () =>
      api.getVoiceT3Thread(effectiveThreadId, {
        environmentId: effectiveEnvId || undefined,
        limit: 30,
      }),
    enabled: t3Configured && effectiveThreadId.length > 0,
    refetchInterval: isAnyConnected ? 4_000 : 12_000,
  });

  const t3Messages: VoiceT3Message[] = threadDetailQuery.data?.messages ?? [];
  const providers = configQuery.data?.providers ?? FALLBACK_PROVIDERS;
  const codexVoices = codexVoicesQuery.data?.voices ?? [];
  const gatewayApps = configQuery.data?.apps ?? [];

  const stageContainerRef = useRef<HTMLDivElement | null>(null);
  const activeCaptionSpanRef = useRef<HTMLSpanElement | null>(null);
  const dragStateRef = useRef<{
    pointerId: number;
    startX: number;
    startWidth: number;
    latestWidth: number;
  } | null>(null);
  const bodyDragStyleRef = useRef<{ userSelect: string; cursor: string } | null>(null);

  const panelBounds = getPanelWidthBounds(containerWidth);
  const effectivePanelWidth = clampPanelWidth(preferredPanelWidth, containerWidth);

  const restoreBodyDragStyle = useCallback(() => {
    if (!bodyDragStyleRef.current || typeof document === "undefined") return;
    document.body.style.userSelect = bodyDragStyleRef.current.userSelect;
    document.body.style.cursor = bodyDragStyleRef.current.cursor;
    bodyDragStyleRef.current = null;
  }, []);

  useEffect(() => {
    const el = stageContainerRef.current;
    const measure = () => {
      const next = el ? el.getBoundingClientRect().width : window.innerWidth;
      if (next > 0) {
        setContainerWidth(Math.round(next));
      }
    };
    measure();
    window.addEventListener("resize", measure);
    if (typeof ResizeObserver !== "undefined" && el) {
      const observer = new ResizeObserver(measure);
      observer.observe(el);
      return () => {
        observer.disconnect();
        window.removeEventListener("resize", measure);
        restoreBodyDragStyle();
      };
    }
    return () => {
      window.removeEventListener("resize", measure);
      restoreBodyDragStyle();
    };
  }, [restoreBodyDragStyle]);

  const handleResizePointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    e.preventDefault();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Ignore synthetic events without an active pointer.
    }
    const measured = stageContainerRef.current?.getBoundingClientRect().width ?? containerWidth;
    const startWidth = clampPanelWidth(preferredPanelWidth, measured);
    dragStateRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startWidth,
      latestWidth: startWidth,
    };
    if (typeof document !== "undefined" && !bodyDragStyleRef.current) {
      bodyDragStyleRef.current = {
        userSelect: document.body.style.userSelect,
        cursor: document.body.style.cursor,
      };
      document.body.style.userSelect = "none";
      document.body.style.cursor = "col-resize";
    }
    setIsResizing(true);
  };

  const handleResizePointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragStateRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    const measured = stageContainerRef.current?.getBoundingClientRect().width ?? containerWidth;
    const deltaX = drag.startX - e.clientX;
    const nextWidth = clampPanelWidth(drag.startWidth + deltaX, measured);
    drag.latestWidth = nextWidth;
    setPreferredPanelWidth(nextWidth);
  };

  const finishResizeDrag = (e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragStateRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    dragStateRef.current = null;
    if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
      try {
        e.currentTarget.releasePointerCapture(e.pointerId);
      } catch {
        // Ignore release errors when pointer capture already ended.
      }
    }
    restoreBodyDragStyle();
    setIsResizing(false);
    savePanelWidth(drag.latestWidth);
  };

  const handleResizeKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const measured = stageContainerRef.current?.getBoundingClientRect().width ?? containerWidth;
    const nextWidth = nextPanelWidthForKey(e.key, effectivePanelWidth, measured, e.shiftKey);
    if (nextWidth === null) return;
    e.preventDefault();
    setPreferredPanelWidth(nextWidth);
    savePanelWidth(nextWidth);
  };

  const handleResizeDoubleClick = () => {
    const measured = stageContainerRef.current?.getBoundingClientRect().width ?? containerWidth;
    const nextWidth = clampPanelWidth(DEFAULT_PANEL_WIDTH, measured);
    setPreferredPanelWidth(nextWidth);
    savePanelWidth(nextWidth);
  };

  const engineRef = useRef<VoiceRoomEngine | null>(null);
  const seenT3MessageIdsRef = useRef<Set<string>>(new Set());
  const lastThreadKeyRef = useRef<string>("");
  const latestContextRef = useRef({
    focusedAgent,
    agents,
    activeThreadSummary,
    t3Messages,
    transcript,
    effectiveThreadId,
    effectiveEnvId,
    t3Configured,
    roomMode,
    micMode,
    muted,
  });
  latestContextRef.current = {
    focusedAgent,
    agents,
    activeThreadSummary,
    t3Messages,
    transcript,
    effectiveThreadId,
    effectiveEnvId,
    t3Configured,
    roomMode,
    micMode,
    muted,
  };

  const refetchThreadDetailRef = useRef(threadDetailQuery.refetch);
  refetchThreadDetailRef.current = threadDetailQuery.refetch;

  const postToT3Thread = useCallback(
    async (
      text: string,
      agentName?: string,
      opts?: { threadId?: string; environmentId?: string },
    ): Promise<{ ok: boolean; detail?: string }> => {
      const { effectiveThreadId: linkedTid, effectiveEnvId: linkedEid, t3Configured: hasT3 } = latestContextRef.current;
      const tid = opts?.threadId?.trim() || linkedTid;
      const eid = opts?.environmentId?.trim() || linkedEid;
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
        setErrorBanner(detail);
        return { ok: false, detail };
      } finally {
        setSendingToT3(false);
      }
    },
    [],
  );

  const postToT3ThreadRef = useRef(postToT3Thread);
  postToT3ThreadRef.current = postToT3Thread;

  // Manage VoiceRoomEngine external lifecycle (mount-only so React re-renders never disconnect)
  useEffect(() => {
    const engine = new VoiceRoomEngine({
      onSnapshotChange: (snap) => setRoomSnapshot(snap),
      onError: (_agentId, agentName, msg) => {
        setErrorBanner(`${agentName}: ${msg}`);
      },
      onUserTranscript: (text) => {
        setLiveCaption({ speaker: "You", text, isSpeaking: false });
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
      onAssistantTranscript: (agentId, text, isFinal) => {
        const speaker = latestContextRef.current.agents.find((a) => a.id === agentId);
        setLiveCaption((prev) => {
          const sameSpeakingTurn = prev?.agentId === agentId && prev.isSpeaking === true;
          return {
            speaker: speaker?.name ?? "Agent",
            agentId,
            text,
            isSpeaking: !isFinal ? true : sameSpeakingTurn,
            isInterrupted: false,
            spokenRatio: sameSpeakingTurn ? prev.spokenRatio : isFinal ? 1 : 0,
            spokenCharIndex: sameSpeakingTurn ? prev.spokenCharIndex : isFinal ? text.length : 0,
            spokenMs: sameSpeakingTurn ? prev.spokenMs : undefined,
            totalAudioMs: sameSpeakingTurn ? prev.totalAudioMs : undefined,
          };
        });
        if (!isFinal) return;
        setTranscript((prev) => [
          ...prev,
          {
            id: makeId("assistant"),
            role: "assistant",
            text,
            createdAt: new Date().toISOString(),
            agentId: speaker?.id ?? agentId,
            agentName: speaker?.name ?? "Voice Agent",
            provider: speaker?.provider,
            paletteId: speaker?.paletteId,
          },
        ]);
      },
      onPlaybackProgress: (progress) => {
        setLiveCaption((prev) => {
          if (!prev || prev.agentId !== progress.agentId) return prev;
          return {
            ...prev,
            isSpeaking: progress.isSpeaking,
            spokenRatio: progress.spokenRatio,
            spokenCharIndex: progress.spokenCharIndex,
            spokenMs: progress.spokenMs,
            totalAudioMs: progress.totalAudioMs ?? prev.totalAudioMs,
          };
        });
      },
      onAssistantInterrupted: (agentId, truncatedText, spokenCharIndex, alreadyFinalized) => {
        const speaker = latestContextRef.current.agents.find((a) => a.id === agentId);
        const resolvedAgentId = speaker?.id ?? agentId;
        setLiveCaption({
          speaker: speaker?.name ?? "Agent",
          agentId,
          text: truncatedText,
          isSpeaking: false,
          isInterrupted: true,
          spokenRatio: 1,
          spokenCharIndex,
        });
        setTranscript((prev) => {
          if (alreadyFinalized) {
            for (let i = prev.length - 1; i >= 0; i--) {
              if (prev[i].role === "assistant" && prev[i].agentId === resolvedAgentId) {
                const next = [...prev];
                next[i] = { ...prev[i], text: truncatedText };
                return next;
              }
            }
          }
          return [
            ...prev,
            {
              id: makeId("assistant"),
              role: "assistant",
              text: truncatedText,
              createdAt: new Date().toISOString(),
              agentId: resolvedAgentId,
              agentName: speaker?.name ?? "Voice Agent",
              provider: speaker?.provider,
              paletteId: speaker?.paletteId,
            },
          ];
        });
      },
      onToolSendToThread: async (agentId, text, opts) => {
        const speaker = latestContextRef.current.agents.find((a) => a.id === agentId);
        return postToT3ThreadRef.current(text, speaker?.name, opts);
      },
      onToolCreateThread: async (agentId, opts) => {
        const speaker = latestContextRef.current.agents.find((a) => a.id === agentId);
        const { t3Configured: hasT3, effectiveEnvId } = latestContextRef.current;
        if (!hasT3) return { ok: false, detail: "T3 Code API is not configured" };
        try {
          const created = await api.createVoiceT3Thread({
            projectId: opts.projectId,
            title: opts.title,
            prompt: opts.prompt,
            environmentId: opts.environmentId || effectiveEnvId || undefined,
            agentName: speaker?.name,
          });
          setTranscript((prev) => [
            ...prev,
            {
              id: makeId("t3-created"),
              role: "system",
              text: `Created T3 thread "${created.thread.title}" (${created.thread.id})`,
              createdAt: new Date().toISOString(),
              sentToT3: true,
            },
          ]);
          toast.success(`Created T3 thread: ${created.thread.title}`);
          return { ok: true, thread: created.thread, detail: `Created T3 thread "${created.thread.title}"` };
        } catch (err) {
          const detail = err instanceof Error ? err.message : "Failed to create T3 thread";
          setErrorBanner(detail);
          return { ok: false, detail };
        }
      },
      getDefaultEnvironmentId: () => latestContextRef.current.effectiveEnvId || undefined,
      onAnalysersReady: (input, output) => {
        setAnalysers({ input, output });
      },
    });
    engineRef.current = engine;
    return () => {
      engine.disconnectAll();
      engineRef.current = null;
    };
  }, []);

  // Inject new T3 thread turns into all joined voice agents when polling detects updates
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

    if (isAnyConnected) {
      const updatePrompt = formatT3DeltaUpdate(fresh);
      if (updatePrompt) {
        engineRef.current?.injectContextUpdate(updatePrompt, latestContextRef.current.focusedAgent?.id);
      }
    }
  }, [t3Messages, threadDetailQuery.data, loadedThreadId, effectiveEnvId, effectiveThreadId, isAnyConnected]);

  // Spacebar shortcut for push-to-talk when connected in PTT mode
  useEffect(() => {
    if (micMode !== "ptt" || !isAnyConnected) return;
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
  }, [micMode, isAnyConnected]);

  const joinAgent = useCallback(async (agent: VoiceAgentSlot) => {
    setErrorBanner(null);
    setFocusedAgentId(agent.id);
    const {
      agents: allAgents,
      activeThreadSummary: thread,
      t3Messages: msgs,
      transcript: history,
      roomMode: currentRoomMode,
      micMode: currentMicMode,
      muted: currentMuted,
    } = latestContextRef.current;

    const instructions = buildThreadContextPrompt({
      activeAgent: agent,
      allAgents,
      roomMode: currentRoomMode,
      thread,
      t3Messages: msgs,
      voiceTranscript: history,
    });

    setTranscript((prev) => [
      ...prev,
      {
        id: makeId("join"),
        role: "system",
        text: `${agent.name} joined the voice room (${providerLabel(agent.provider)}, ${agent.voice})`,
        createdAt: new Date().toISOString(),
      },
    ]);

    await engineRef.current?.joinAgent({
      agent,
      instructions,
      micMode: currentMicMode,
      muted: currentMuted,
      roomMode: currentRoomMode,
    });
  }, []);

  const handleLeaveAgent = (agent: VoiceAgentSlot) => {
    engineRef.current?.leaveAgent(agent.id);
    setTranscript((prev) => [
      ...prev,
      {
        id: makeId("leave"),
        role: "system",
        text: `${agent.name} left the voice room`,
        createdAt: new Date().toISOString(),
      },
    ]);
  };

  const handleToggleConnect = async () => {
    if (isAnyConnected) {
      engineRef.current?.disconnectAll();
      return;
    }
    const target = focusedAgent ?? agents[0];
    if (target) {
      await joinAgent(target);
    }
  };

  const handleJoinAll = async () => {
    const idleAgents = agents.filter((a) => {
      const st = roomSnapshot.agents[a.id]?.state ?? "idle";
      return st === "idle" || st === "error";
    });
    await Promise.all(idleAgents.map((a) => joinAgent(a)));
  };

  const handleAgentPillClick = async (agent: VoiceAgentSlot) => {
    const st = roomSnapshot.agents[agent.id]?.state ?? "idle";
    const isJoined = st !== "idle" && st !== "error";
    if (!isJoined) {
      await joinAgent(agent);
      return;
    }
    setFocusedAgentId(agent.id);
    if (st === "listening" || st === "thinking") {
      engineRef.current?.triggerAgent(agent.id);
    }
  };

  const handleRemoveAgent = (id: string) => {
    if (agents.length <= 1) return;
    engineRef.current?.leaveAgent(id);
    const nextList = agents.filter((a) => a.id !== id);
    setAgents(nextList);
    latestContextRef.current.agents = nextList;
    if (focusedAgentId === id) {
      setFocusedAgentId(nextList[0].id);
    }
  };

  const handleAddAgent = (agent: VoiceAgentSlot) => {
    const nextList = [...agents, agent];
    setAgents(nextList);
    setFocusedAgentId(agent.id);
    latestContextRef.current.agents = nextList;
    if (isAnyConnected) {
      joinAgent(agent).catch(() => undefined);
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

  const handleToggleRoomMode = () => {
    const next: RoomMode = roomMode === "round-table" ? "direct" : "round-table";
    setRoomMode(next);
    engineRef.current?.setRoomMode(next);
  };

  const handleQuickSendSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const text = quickSendText.trim();
    if (!text) return;
    const res = await postToT3Thread(text, focusedAgent?.name);
    if (res.ok) setQuickSendText("");
  };

  const openInT3Url =
    threadDetailQuery.data?.thread?.webUrl ??
    activeThreadSummary?.webUrl ??
    configQuery.data?.t3.webUrl;

  const hasIdleAgents = agents.some((a) => {
    const st = roomSnapshot.agents[a.id]?.state ?? "idle";
    return st === "idle" || st === "error";
  });

  const captionHighlight = useMemo(
    () =>
      liveCaption
        ? computeCaptionHighlight(liveCaption.text, {
            spokenRatio: liveCaption.spokenRatio,
            spokenCharIndex: liveCaption.spokenCharIndex,
            isSpeaking: liveCaption.isSpeaking,
          })
        : null,
    [liveCaption],
  );

  // Keep the actively spoken caption phrase smoothly scrolled into view inside the caption container
  useEffect(() => {
    const el = activeCaptionSpanRef.current;
    if (!el || !liveCaption?.isSpeaking) return;
    el.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [captionHighlight?.active, captionHighlight?.spokenCharIndex, liveCaption?.isSpeaking]);

  const renderT3Selectors = (compact: boolean) =>
    t3Configured ? (
      <div className={cn("flex items-center gap-2", compact ? "flex-wrap" : "flex-col items-stretch gap-2")}>
        <select
          aria-label="T3 machine or environment"
          value={effectiveEnvId}
          onChange={(e) => {
            setSelectedEnvId(e.target.value);
            setSelectedThreadId("");
          }}
          className={cn(
            "h-8 rounded-lg border border-white/10 bg-white/5 px-2 text-xs text-zinc-200 outline-none focus:border-white/30",
            compact ? "h-7 max-w-40" : "w-full",
          )}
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
          className={cn(
            "h-8 rounded-lg border border-white/10 bg-white/5 px-2 text-xs text-zinc-200 outline-none focus:border-white/30",
            compact ? "h-7 max-w-56" : "w-full",
          )}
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
            className={cn(
              "inline-flex items-center justify-center gap-1.5 rounded-lg border border-white/12 bg-white/8 px-2.5 text-xs font-medium text-zinc-100 transition hover:bg-white/15",
              compact ? "h-7" : "h-8 w-full",
            )}
          >
            Open in T3
            <ExternalLink className="size-3" aria-hidden />
          </a>
        ) : null}
      </div>
    ) : null;

  return (
    <div
      ref={stageContainerRef}
      data-slot="voice-stage"
      className="relative flex h-full min-h-0 w-full flex-1 overflow-hidden bg-[#090a0f] text-zinc-100"
    >
      {/* Main full-viewport ambient stage */}
      <div data-slot="voice-main-stage" className="relative flex min-h-0 min-w-0 flex-1 flex-col">
        {/* Audio-reactive canvas background */}
        <div className="absolute inset-0">
          <VoiceAuraCanvas
            state={overallVoiceState}
            palette={primaryPalette}
            secondaryPalettes={secondaryPalettes}
            inputAnalyser={analysers.input}
            outputAnalyser={analysers.output}
            muted={muted}
          />
        </div>

        {/* Top floating glass HUD */}
        <header className="relative z-10 flex shrink-0 flex-wrap items-center justify-between gap-2 px-3 pt-2.5 pb-1 sm:p-4">
          <div className="flex min-w-0 max-w-full items-center gap-2 overflow-hidden rounded-2xl border border-white/10 bg-zinc-950/65 px-3 py-2 backdrop-blur-xl">
            <div className="flex shrink-0 items-center gap-2 pr-1">
              <span
                className="size-2 rounded-full"
                style={{
                  backgroundColor: primaryPalette.primary,
                  boxShadow: `0 0 10px ${primaryPalette.glow}`,
                }}
              />
              <span className="text-xs font-semibold tracking-wide text-zinc-200 uppercase">Voice Room</span>
              {joinedAgents.length > 0 ? (
                <span className="rounded-full bg-white/10 px-1.5 py-0.5 text-[10px] font-medium text-zinc-200">
                  {joinedAgents.length} live
                </span>
              ) : null}
            </div>

            {t3Configured ? (
              <div className="hidden items-center gap-2 md:flex">
                <span aria-hidden className="h-4 w-px bg-white/12" />
                {renderT3Selectors(true)}
              </div>
            ) : (
              <div className="hidden min-w-0 items-center gap-2 sm:flex">
                <span aria-hidden className="h-4 w-px shrink-0 bg-white/12" />
                <span
                  className="truncate text-xs text-zinc-400"
                  title={configQuery.data?.t3.note ?? "Set AIS_T3_API_URL to link T3 threads"}
                >
                  Standalone mode
                </span>
              </div>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-2">
            {!configQuery.isLoading && configQuery.data && !configQuery.data.gatewayConfigured ? (
              <div className="hidden rounded-xl border border-amber-500/30 bg-amber-950/50 px-3 py-1.5 text-xs text-amber-200 backdrop-blur-xl sm:block">
                Gateway proxy not configured
              </div>
            ) : null}
            <button
              type="button"
              onClick={() => setDrawerOpen((v) => !v)}
              aria-label={drawerOpen ? "Hide activity panel" : "Show activity panel"}
              className="inline-flex h-9 items-center gap-1.5 rounded-xl border border-white/10 bg-zinc-950/65 px-3 text-xs font-medium text-zinc-200 backdrop-blur-xl transition hover:bg-white/10"
            >
              {drawerOpen ? <PanelRightClose className="size-4" aria-hidden /> : <PanelRightOpen className="size-4" aria-hidden />}
              <span>Activity</span>
            </button>
          </div>
        </header>

        {/* Centre overlay: active status badge, dismissible top error banner, & live caption */}
        <div className="pointer-events-none relative z-10 flex min-h-0 flex-1 flex-col items-center justify-between overflow-hidden px-3 py-2 sm:px-4 sm:py-5">
          <div className="flex w-full max-w-lg shrink-0 flex-col items-center gap-2">
            <div className="inline-flex max-w-full items-center gap-2 rounded-full border border-white/12 bg-zinc-950/65 px-3.5 py-1 text-xs backdrop-blur-xl">
              <span
                className={cn(
                  "size-2 shrink-0 rounded-full",
                  overallVoiceState === "error"
                    ? "bg-red-400"
                    : overallVoiceState === "speaking" || overallVoiceState === "listening"
                      ? "animate-pulse"
                      : "",
                )}
                style={
                  overallVoiceState !== "error"
                    ? { backgroundColor: primaryPalette.primary, boxShadow: `0 0 8px ${primaryPalette.glow}` }
                    : undefined
                }
              />
              <span className="font-medium text-zinc-100">{stateLabel(overallVoiceState)}</span>
              {focusedAgent ? (
                <>
                  <span aria-hidden className="text-white/25">/</span>
                  <span className="truncate text-zinc-300">{focusedAgent.name}</span>
                  <span className="hidden text-zinc-400 sm:inline">
                    ({shortModelName(focusedAgent.model)} &middot; {focusedAgent.voice})
                  </span>
                </>
              ) : null}
            </div>

            {/* Dismissible error toast strictly at top under status pill — never overlaps bottom controls */}
            {errorBanner ? (
              <div
                role="alert"
                className="pointer-events-auto flex max-h-24 w-full max-w-md items-start justify-between gap-2 overflow-y-auto rounded-xl border border-red-500/35 bg-zinc-950/90 px-3 py-2 text-xs text-red-200 shadow-lg backdrop-blur-xl"
              >
                <span className="min-w-0 flex-1 leading-relaxed break-words">{errorBanner}</span>
                <button
                  type="button"
                  onClick={() => setErrorBanner(null)}
                  aria-label="Dismiss error"
                  className="shrink-0 rounded-md p-0.5 text-red-300/80 transition hover:bg-red-500/20 hover:text-red-100"
                >
                  <X className="size-3.5" aria-hidden />
                </button>
              </div>
            ) : null}
          </div>

          {/* Live caption strip + room turn prompt */}
          <div className="flex w-full max-w-5xl shrink-0 flex-col items-center gap-1.5 sm:gap-2">
            {roomSnapshot.hopsExhausted && roomMode === "round-table" && joinedAgents.length >= 2 ? (
              <button
                type="button"
                onClick={() => engineRef.current?.continueDiscussion()}
                className="pointer-events-auto inline-flex items-center gap-1.5 rounded-full border border-white/20 bg-white/12 px-3.5 py-1.5 text-xs font-medium text-white backdrop-blur-xl transition hover:bg-white/20"
              >
                <Play className="size-3" aria-hidden />
                Let them continue
              </button>
            ) : null}

            {liveCaption && captionHighlight ? (
              <div
                data-slot="voice-live-caption"
                className="pointer-events-auto w-full max-h-24 overflow-y-auto rounded-2xl border border-white/12 bg-zinc-950/75 px-4 py-2.5 text-left text-sm leading-relaxed break-words text-zinc-100 shadow-lg backdrop-blur-xl sm:max-h-32 sm:px-5 sm:py-3 sm:text-[15px] md:max-h-52 lg:max-h-60"
              >
                {liveCaption.speaker ? (
                  <span className="mr-2 inline-flex items-center gap-1.5 font-semibold text-zinc-200">
                    {liveCaption.isSpeaking ? (
                      <span
                        aria-hidden
                        className="size-1.5 animate-pulse rounded-full"
                        style={{ backgroundColor: primaryPalette.primary }}
                      />
                    ) : null}
                    {liveCaption.speaker}:
                  </span>
                ) : null}
                {captionHighlight.spoken ? (
                  <span data-slot="voice-caption-spoken" className="text-zinc-200">
                    {captionHighlight.spoken}
                  </span>
                ) : null}
                {captionHighlight.active ? (
                  <span
                    ref={activeCaptionSpanRef}
                    data-slot="voice-caption-active"
                    className="rounded-md px-1 py-0.5 font-semibold text-white transition-colors"
                    style={{
                      backgroundColor: `rgba(${primaryPalette.rgb[0]}, ${primaryPalette.rgb[1]}, ${primaryPalette.rgb[2]}, 0.34)`,
                      boxShadow: `0 0 12px ${primaryPalette.glow}`,
                    }}
                  >
                    {captionHighlight.active}
                  </span>
                ) : null}
                {captionHighlight.upcoming ? (
                  <span data-slot="voice-caption-upcoming" className="text-zinc-400/75">
                    {captionHighlight.upcoming}
                  </span>
                ) : null}
              </div>
            ) : (
              <p className="text-center text-xs text-zinc-400">
                {isAnyConnected
                  ? roomMode === "direct"
                    ? "All joined agents are listening. Tap any agent pill or say its name to speak."
                    : micMode === "ptt"
                      ? "Hold Space or Push to Talk to address the room"
                      : joinedAgents.length > 1
                        ? "Round-table active: speak naturally and agents will discuss together"
                        : "Speak naturally, or tap another agent pill below to join the room"
                  : "Tap any agent pill or press Connect to start the voice room"}
              </p>
            )}
          </div>
        </div>

        {/* Bottom floating multi-agent roster + control dock with safe mobile padding */}
        <footer className="relative z-10 flex w-full max-w-full shrink-0 flex-col items-center gap-2 px-3 pt-1 pb-[max(1rem,env(safe-area-inset-bottom))] sm:gap-3 sm:px-4">
          {/* Multi-agent roster pills */}
          <div
            role="list"
            aria-label="Session voice agents"
            className="flex max-w-full flex-wrap items-center justify-center gap-1.5 sm:gap-2"
          >
            {agents.map((agent) => {
              const pal = paletteById(agent.paletteId);
              const snap = roomSnapshot.agents[agent.id];
              const st: VoiceState = snap?.state ?? "idle";
              const isJoined = st !== "idle" && st !== "error";
              const isSpeaking = st === "speaking";
              const isError = st === "error";
              const badge = agentStatusBadge(st);

              return (
                <div
                  key={agent.id}
                  role="listitem"
                  className={cn(
                    "group inline-flex items-center gap-1 rounded-full border py-1 pl-2.5 pr-1.5 text-xs backdrop-blur-xl transition sm:pl-3 sm:pr-2",
                    isSpeaking
                      ? "border-white/50 bg-white/18 text-white shadow-lg"
                      : isJoined
                        ? "border-white/28 bg-white/10 text-zinc-100"
                        : isError
                          ? "border-red-500/40 bg-red-950/40 text-red-200 hover:border-red-400/60"
                          : "border-white/10 bg-zinc-950/65 text-zinc-300 hover:border-white/25 hover:bg-white/8",
                  )}
                  style={
                    isSpeaking
                      ? { boxShadow: `0 0 24px ${pal.glow}` }
                      : isJoined
                        ? { boxShadow: `0 0 12px ${pal.glow}` }
                        : undefined
                  }
                >
                  <button
                    type="button"
                    onClick={() => handleAgentPillClick(agent)}
                    title={
                      isJoined
                        ? `Trigger ${agent.name} to speak (${badge ?? "joined"})`
                        : `Join ${agent.name} to the voice room`
                    }
                    className="flex items-center gap-1.5 text-left outline-none sm:gap-2"
                  >
                    <span
                      aria-hidden
                      className={cn(
                        "size-2.5 shrink-0 rounded-full",
                        isSpeaking || st === "connecting" ? "animate-pulse" : "",
                      )}
                      style={{
                        background: isError
                          ? "#f87171"
                          : `linear-gradient(135deg, ${pal.primary}, ${pal.secondary})`,
                        opacity: isJoined || isError ? 1 : 0.45,
                      }}
                    />
                    <span className="font-medium">{agent.name}</span>
                    {badge ? (
                      <span
                        className={cn(
                          "rounded-full px-1.5 py-0.5 text-[10px] font-medium capitalize",
                          isSpeaking
                            ? "bg-white/20 text-white"
                            : isError
                              ? "bg-red-500/25 text-red-200"
                              : "bg-white/10 text-zinc-300",
                        )}
                      >
                        {badge}
                      </span>
                    ) : (
                      <span className="hidden text-[11px] text-zinc-400 md:inline">
                        {shortModelName(agent.model)} &middot; {agent.voice}
                      </span>
                    )}
                  </button>

                  {isJoined ? (
                    <button
                      type="button"
                      onClick={() => handleLeaveAgent(agent)}
                      aria-label={`Disconnect ${agent.name}`}
                      title={`Leave room (${agent.name})`}
                      className="ml-0.5 rounded-full p-0.5 text-zinc-300 transition hover:bg-red-500/25 hover:text-red-200"
                    >
                      <X className="size-3" aria-hidden />
                    </button>
                  ) : agents.length > 1 ? (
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

            {agents.length > 1 && hasIdleAgents ? (
              <button
                type="button"
                onClick={handleJoinAll}
                className="inline-flex items-center gap-1 rounded-full border border-white/18 bg-white/8 px-2.5 py-1 text-xs font-medium text-zinc-200 backdrop-blur-xl transition hover:border-white/35 hover:bg-white/15 hover:text-white"
              >
                <Users className="size-3" aria-hidden />
                Join all
              </button>
            ) : null}

            <button
              type="button"
              onClick={() => setAddDialogOpen(true)}
              className="inline-flex items-center gap-1 rounded-full border border-dashed border-white/20 bg-zinc-950/60 px-2.5 py-1 text-xs text-zinc-300 backdrop-blur-xl transition hover:border-white/40 hover:bg-white/10 hover:text-white"
            >
              <Plus className="size-3.5" aria-hidden />
              Add agent
            </button>
          </div>

          {/* Primary floating glass control dock */}
          <div
            data-slot="voice-control-dock"
            className="flex max-w-full flex-wrap items-center justify-center gap-1.5 rounded-2xl border border-white/12 bg-zinc-950/75 p-1.5 shadow-2xl backdrop-blur-2xl sm:gap-2 sm:p-2"
          >
            <button
              type="button"
              onClick={handleToggleConnect}
              className={cn(
                "inline-flex h-9 items-center gap-1.5 rounded-xl px-3 text-xs font-medium transition sm:h-10 sm:gap-2 sm:px-4 sm:text-sm",
                isAnyConnected
                  ? "bg-red-500/90 text-white hover:bg-red-500"
                  : "bg-white text-zinc-950 hover:bg-zinc-200",
              )}
            >
              {isAnyConnected ? (
                <>
                  <PhoneOff className="size-4" aria-hidden />
                  {joinedAgents.length > 1 ? "Leave all" : "Disconnect"}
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
                "inline-flex h-9 items-center gap-1.5 rounded-xl border px-2.5 text-xs font-medium transition sm:h-10 sm:px-3",
                muted
                  ? "border-red-500/40 bg-red-500/20 text-red-200"
                  : "border-white/12 bg-white/6 text-zinc-100 hover:bg-white/12",
              )}
            >
              {muted ? <MicOff className="size-4" aria-hidden /> : <Mic className="size-4" aria-hidden />}
              <span className="hidden sm:inline">{muted ? "Muted" : "Mic on"}</span>
            </button>

            <button
              type="button"
              onClick={handleToggleRoomMode}
              title={
                roomMode === "round-table"
                  ? "Round-table: agents reply to you and each other (up to 2 hops)"
                  : "Direct: all agents listen silently; tap a pill or say a name to trigger"
              }
              className={cn(
                "inline-flex h-9 items-center gap-1.5 rounded-xl border px-2.5 text-xs font-medium transition sm:h-10 sm:px-3",
                roomMode === "round-table"
                  ? "border-sky-400/35 bg-sky-500/15 text-sky-100 hover:bg-sky-500/25"
                  : "border-white/12 bg-white/6 text-zinc-100 hover:bg-white/12",
              )}
            >
              <Users className="size-3.5" aria-hidden />
              {roomModeLabel(roomMode)}
            </button>

            <button
              type="button"
              onClick={handleToggleMicMode}
              className="inline-flex h-9 items-center gap-1.5 rounded-xl border border-white/12 bg-white/6 px-2.5 text-xs font-medium text-zinc-100 transition hover:bg-white/12 sm:h-10 sm:px-3"
            >
              <Radio className="size-4" aria-hidden />
              {micMode === "open" ? "Open mic" : "Push to talk"}
            </button>

            {isSomeoneBusy ? (
              <button
                type="button"
                onClick={() => engineRef.current?.interruptAll()}
                className="inline-flex h-9 items-center gap-1.5 rounded-xl border border-amber-400/35 bg-amber-500/15 px-2.5 text-xs font-medium text-amber-100 transition hover:bg-amber-500/25 sm:h-10 sm:px-3"
              >
                <Hand className="size-3.5" aria-hidden />
                Interrupt
              </button>
            ) : null}

            {micMode === "ptt" && isAnyConnected ? (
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
                  "inline-flex h-9 items-center gap-1.5 rounded-xl border px-3 text-xs font-semibold transition select-none sm:h-10 sm:px-3.5",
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

      {/* Full-screen mobile side panel (< md) / Docked right activity panel (>= md) */}
      {drawerOpen ? (
        <aside
          data-slot="voice-activity-panel"
          style={{ "--voice-panel-width": `${effectivePanelWidth}px` } as CSSProperties}
          className="fixed inset-0 z-50 flex h-dvh w-full flex-col bg-[#090a0f] md:relative md:inset-auto md:z-20 md:h-full md:w-[var(--voice-panel-width)] md:shrink-0 md:border-l md:border-white/10 md:bg-zinc-950/90 md:backdrop-blur-2xl"
        >
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize thread panel"
            aria-valuemin={panelBounds.min}
            aria-valuemax={panelBounds.max}
            aria-valuenow={effectivePanelWidth}
            tabIndex={0}
            title="Drag to resize panel (double-click to reset)"
            data-slot="voice-panel-resize-handle"
            onPointerDown={handleResizePointerDown}
            onPointerMove={handleResizePointerMove}
            onPointerUp={finishResizeDrag}
            onPointerCancel={finishResizeDrag}
            onLostPointerCapture={finishResizeDrag}
            onKeyDown={handleResizeKeyDown}
            onDoubleClick={handleResizeDoubleClick}
            className="group absolute inset-y-0 -left-1.5 z-30 hidden w-3 cursor-col-resize touch-none items-center justify-center outline-none md:flex"
          >
            <span
              aria-hidden
              className={cn(
                "h-full w-0.5 transition-colors",
                isResizing
                  ? "bg-sky-400/80 shadow-[0_0_8px_rgba(56,189,248,0.6)]"
                  : "bg-transparent group-hover:bg-white/30 group-focus-visible:bg-sky-400/80",
              )}
            />
          </div>
          <div className="flex items-center justify-between gap-2 border-b border-white/10 px-4 py-3 md:px-3 md:py-2.5">
            <div className="inline-flex rounded-lg border border-white/10 bg-white/5 p-0.5 text-xs">
              <button
                type="button"
                onClick={() => setDrawerTab("voice")}
                className={cn(
                  "rounded-md px-2.5 py-1.5 font-medium transition md:py-1",
                  drawerTab === "voice" ? "bg-white/15 text-white" : "text-zinc-400 hover:text-zinc-200",
                )}
              >
                Voice chat ({transcript.length})
              </button>
              <button
                type="button"
                onClick={() => setDrawerTab("t3")}
                className={cn(
                  "rounded-md px-2.5 py-1.5 font-medium transition md:py-1",
                  drawerTab === "t3" ? "bg-white/15 text-white" : "text-zinc-400 hover:text-zinc-200",
                )}
              >
                T3 thread ({t3Messages.length})
              </button>
            </div>
            <button
              type="button"
              onClick={() => setDrawerOpen(false)}
              aria-label="Close activity panel"
              className="inline-flex items-center gap-1 rounded-lg border border-white/10 bg-white/5 px-2.5 py-1.5 text-xs font-medium text-zinc-200 transition hover:bg-white/12 hover:text-white md:border-0 md:bg-transparent md:p-1.5 md:text-zinc-400"
            >
              <X className="size-4 md:hidden" aria-hidden />
              <span className="md:hidden">Close</span>
              <PanelRightClose className="hidden size-4 md:block" aria-hidden />
            </button>
          </div>

          {/* Mobile-accessible T3 thread selectors inside the full-screen drawer */}
          {t3Configured ? (
            <div className="border-b border-white/10 px-4 py-3 md:hidden">
              <p className="mb-2 text-[11px] font-medium tracking-wide text-zinc-400 uppercase">Linked T3 thread</p>
              {renderT3Selectors(false)}
            </div>
          ) : null}

          <div className="flex-1 space-y-2.5 overflow-y-auto p-4 md:p-3">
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
                              ? "Room"
                              : item.agentName ?? "Voice Agent"}
                        </span>
                        {t3Configured && effectiveThreadId && item.role !== "system" && !item.sentToT3 ? (
                          <button
                            type="button"
                            disabled={sendingToT3}
                            onClick={() => postToT3Thread(item.text, item.agentName ?? focusedAgent?.name)}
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

          {/* Quick send to T3 thread composer with safe bottom padding on mobile */}
          <form
            onSubmit={handleQuickSendSubmit}
            className="border-t border-white/10 p-3 pb-[calc(0.75rem+env(safe-area-inset-bottom))]"
          >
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
                className="h-10 min-w-0 flex-1 rounded-xl border border-white/12 bg-white/6 px-3 text-xs text-zinc-100 placeholder:text-zinc-500 outline-none focus:border-white/30 disabled:opacity-50 md:h-9"
              />
              <button
                type="submit"
                disabled={!t3Configured || !effectiveThreadId || !quickSendText.trim() || sendingToT3}
                aria-label="Send to T3 thread"
                className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-white text-zinc-950 transition hover:bg-zinc-200 disabled:opacity-40 md:h-9 md:w-9"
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
