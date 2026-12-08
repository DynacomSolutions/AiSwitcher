import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  ArrowUp,
  ExternalLink,
  Hand,
  MessageSquare,
  Mic,
  MicOff,
  PanelRightClose,
  PanelRightOpen,
  Phone,
  PhoneOff,
  Plus,
  Send,
  Terminal,
  Trash2,
  Users,
  X,
} from "lucide-react";
import { toast } from "sonner";

import { AddAgentDialog } from "@/features/voice/AddAgentDialog";
import {
  endMicGesture,
  MIC_SWAP_DRAG_THRESHOLD_PX,
  moveMicGesture,
  startMicGesture,
  type MicGestureSession,
} from "@/features/voice/mic-gesture";
import {
  buildThreadContextPrompt,
  computeCaptionHighlight,
  createDefaultAgents,
  FALLBACK_PROVIDERS,
  formatT3DeltaUpdate,
  isAgentActiveInRoom,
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
  loadVoicePanelPreferences,
  sanitizeVoicePanelPreferences,
  saveVoicePanelPreferences,
  type VoicePanelPreferences,
} from "@/features/voice/panel-prefs";
import {
  clampWidthToBounds,
  DEFAULT_PANEL_WIDTH,
  nextPanelWidthForKeyInBounds,
  resolveDesktopPanelWidths,
  type DesktopPanelId,
  type PanelWidthBounds,
} from "@/features/voice/panel-resize";
import { VoiceAuraCanvas, type VoiceAuraAgent } from "@/features/voice/VoiceAuraCanvas";
import { VoiceChatFeed } from "@/features/voice/VoiceChatFeed";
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
  const [roomMode, setRoomMode] = useState<RoomMode>("round-table");
  const [pttActive, setPttActive] = useState(false);
  const [micHolding, setMicHolding] = useState(false);
  const [micDragUpPx, setMicDragUpPx] = useState(0);
  const micGestureRef = useRef<MicGestureSession | null>(null);
  const lastMicPointerHandledAtRef = useRef<number>(0);
  const [panelPrefs, setPanelPrefs] = useState<VoicePanelPreferences>(() => loadVoicePanelPreferences());
  const panelPrefsRef = useRef<VoicePanelPreferences>(panelPrefs);
  panelPrefsRef.current = panelPrefs;
  const updatePanelPrefs = useCallback(
    (updater: Partial<VoicePanelPreferences> | ((prev: VoicePanelPreferences) => VoicePanelPreferences)) => {
      const prev = panelPrefsRef.current;
      const next = sanitizeVoicePanelPreferences(
        typeof updater === "function" ? updater(prev) : { ...prev, ...updater },
      );
      panelPrefsRef.current = next;
      saveVoicePanelPreferences(next);
      setPanelPrefs(next);
    },
    [],
  );
  const {
    voicePanelOpen,
    t3PanelOpen,
    voicePanelWidth: preferredVoiceWidth,
    t3PanelWidth: preferredT3Width,
    drawerTab,
    selectedEnvId,
    selectedThreadId,
    micMode,
  } = panelPrefs;
  const [mobileDrawerOpen, setMobileDrawerOpen] = useState(false);
  const [containerWidth, setContainerWidth] = useState<number>(() =>
    typeof window !== "undefined" ? window.innerWidth : 1280,
  );
  const [resizingPanel, setResizingPanel] = useState<DesktopPanelId | null>(null);
  const [addDialogOpen, setAddDialogOpen] = useState(false);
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
  const hasMultipleEnvs = environments.length > 1;
  const effectiveEnvId =
    selectedEnvId === "all" && hasMultipleEnvs
      ? "all"
      : selectedEnvId && (environments.length === 0 || environments.some((env) => env.id === selectedEnvId))
        ? selectedEnvId
        : hasMultipleEnvs
          ? "all"
          : environments[0]?.id || "";

  const threadsQuery = useQuery({
    queryKey: ["voice-t3-threads", effectiveEnvId],
    queryFn: () =>
      api.getVoiceT3Threads({
        environmentId: effectiveEnvId && effectiveEnvId !== "all" ? effectiveEnvId : undefined,
        limit: 40,
      }),
    enabled: t3Configured,
    refetchInterval: 15_000,
  });

  const threads = threadsQuery.data?.threads ?? [];
  const effectiveThreadId =
    selectedThreadId && (threads.length === 0 || threads.some((th) => th.id === selectedThreadId))
      ? selectedThreadId
      : threads[0]?.id || "";
  const activeThreadSummary = useMemo(
    () => threads.find((t) => t.id === effectiveThreadId) ?? null,
    [threads, effectiveThreadId],
  );
  const activeThreadEnvId =
    activeThreadSummary?.environmentId || (effectiveEnvId && effectiveEnvId !== "all" ? effectiveEnvId : "");
  const activeThreadEnvName =
    activeThreadSummary?.environmentName ??
    environments.find((env) => env.id === activeThreadEnvId)?.name ??
    "";
  const t3EnvironmentErrors = useMemo(() => {
    const byId = new Map<string, { environmentId: string; environmentName: string; error: string }>();
    for (const err of envsQuery.data?.environmentErrors ?? []) {
      byId.set(err.environmentId, err);
    }
    for (const err of threadsQuery.data?.environmentErrors ?? []) {
      byId.set(err.environmentId, err);
    }
    return Array.from(byId.values());
  }, [envsQuery.data?.environmentErrors, threadsQuery.data?.environmentErrors]);

  // Derived room states (computed directly during render, no redundant effects)
  const joinedAgents = useMemo(
    () => agents.filter((a) => isAgentActiveInRoom(roomSnapshot.agents[a.id]?.state)),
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

  const auraAgents: VoiceAuraAgent[] = useMemo(
    () =>
      joinedAgents.map((a) => ({
        id: a.id,
        name: a.name,
        palette: paletteById(a.paletteId),
        state: roomSnapshot.agents[a.id]?.state ?? "idle",
        isFocused: a.id === focusedAgent?.id,
      })),
    [joinedAgents, roomSnapshot.agents, focusedAgent?.id],
  );

  const isSomeoneBusy = overallVoiceState === "speaking" || overallVoiceState === "thinking";

  const threadDetailQuery = useQuery({
    queryKey: ["voice-t3-thread-detail", effectiveThreadId, activeThreadEnvId],
    queryFn: () =>
      api.getVoiceT3Thread(effectiveThreadId, {
        environmentId: activeThreadEnvId || undefined,
        limit: 30,
      }),
    enabled: t3Configured && effectiveThreadId.length > 0,
    refetchInterval: isAnyConnected ? 4_000 : 12_000,
  });

  const t3TopError =
    envsQuery.data?.error ??
    threadsQuery.data?.error ??
    (threadDetailQuery.error instanceof Error ? threadDetailQuery.error.message : undefined);

  const t3Messages: VoiceT3Message[] = threadDetailQuery.data?.messages ?? [];
  const providers = configQuery.data?.providers ?? FALLBACK_PROVIDERS;
  const codexVoices = codexVoicesQuery.data?.voices ?? [];
  const gatewayApps = configQuery.data?.apps ?? [];

  const stageContainerRef = useRef<HTMLDivElement | null>(null);
  const activeCaptionSpanRef = useRef<HTMLSpanElement | null>(null);
  const dragStateRef = useRef<{
    panel: DesktopPanelId;
    pointerId: number;
    startX: number;
    startWidth: number;
    latestWidth: number;
    bounds: PanelWidthBounds;
  } | null>(null);
  const bodyDragStyleRef = useRef<{ userSelect: string; cursor: string } | null>(null);

  const panelLayout = resolveDesktopPanelWidths({
    containerWidth,
    voiceOpen: voicePanelOpen,
    t3Open: t3PanelOpen,
    preferredVoiceWidth,
    preferredT3Width,
  });

  const setPreferredWidthForPanel = useCallback(
    (panel: DesktopPanelId, width: number) => {
      updatePanelPrefs(panel === "voice" ? { voicePanelWidth: width } : { t3PanelWidth: width });
    },
    [updatePanelPrefs],
  );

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

  const handleResizePointerDown = (panel: DesktopPanelId, e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    e.preventDefault();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Ignore synthetic events without an active pointer.
    }
    const measured = stageContainerRef.current?.getBoundingClientRect().width ?? containerWidth;
    const liveLayout = resolveDesktopPanelWidths({
      containerWidth: measured,
      voiceOpen: voicePanelOpen,
      t3Open: t3PanelOpen,
      preferredVoiceWidth,
      preferredT3Width,
    });
    const startWidth = panel === "voice" ? liveLayout.voiceWidth : liveLayout.t3Width;
    const bounds = panel === "voice" ? liveLayout.voiceBounds : liveLayout.t3Bounds;
    dragStateRef.current = {
      panel,
      pointerId: e.pointerId,
      startX: e.clientX,
      startWidth,
      latestWidth: startWidth,
      bounds,
    };
    if (typeof document !== "undefined" && !bodyDragStyleRef.current) {
      bodyDragStyleRef.current = {
        userSelect: document.body.style.userSelect,
        cursor: document.body.style.cursor,
      };
      document.body.style.userSelect = "none";
      document.body.style.cursor = "col-resize";
    }
    setResizingPanel(panel);
  };

  const handleResizePointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragStateRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    const deltaX = drag.startX - e.clientX;
    const nextWidth = clampWidthToBounds(drag.startWidth + deltaX, drag.bounds);
    if (nextWidth === drag.latestWidth) return;
    drag.latestWidth = nextWidth;
    setPreferredWidthForPanel(drag.panel, nextWidth);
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
    setResizingPanel(null);
    setPreferredWidthForPanel(drag.panel, drag.latestWidth);
  };

  const handleResizeKeyDown = (panel: DesktopPanelId, e: ReactKeyboardEvent<HTMLDivElement>) => {
    const measured = stageContainerRef.current?.getBoundingClientRect().width ?? containerWidth;
    const liveLayout = resolveDesktopPanelWidths({
      containerWidth: measured,
      voiceOpen: voicePanelOpen,
      t3Open: t3PanelOpen,
      preferredVoiceWidth,
      preferredT3Width,
    });
    const currentWidth = panel === "voice" ? liveLayout.voiceWidth : liveLayout.t3Width;
    const bounds = panel === "voice" ? liveLayout.voiceBounds : liveLayout.t3Bounds;
    const nextWidth = nextPanelWidthForKeyInBounds(e.key, currentWidth, bounds, e.shiftKey);
    if (nextWidth === null) return;
    e.preventDefault();
    setPreferredWidthForPanel(panel, nextWidth);
  };

  const handleResizeDoubleClick = (panel: DesktopPanelId) => {
    const measured = stageContainerRef.current?.getBoundingClientRect().width ?? containerWidth;
    const liveLayout = resolveDesktopPanelWidths({
      containerWidth: measured,
      voiceOpen: voicePanelOpen,
      t3Open: t3PanelOpen,
      preferredVoiceWidth,
      preferredT3Width,
    });
    const bounds = panel === "voice" ? liveLayout.voiceBounds : liveLayout.t3Bounds;
    const nextWidth = clampWidthToBounds(DEFAULT_PANEL_WIDTH, bounds);
    setPreferredWidthForPanel(panel, nextWidth);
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
    effectiveEnvId: activeThreadEnvId,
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
    effectiveEnvId: activeThreadEnvId,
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
            model: speaker?.model,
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
    engine.setMicMode(panelPrefsRef.current.micMode);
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
    const threadKey = `${activeThreadEnvId}:${effectiveThreadId}`;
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
  }, [t3Messages, threadDetailQuery.data, loadedThreadId, activeThreadEnvId, effectiveThreadId, isAnyConnected]);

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

  const applyMicModeSwap = useCallback(
    (next: MicMode) => {
      updatePanelPrefs({ micMode: next });
      setPttActive(false);
      engineRef.current?.setMicMode(next);
      if (next === "open") {
        setMuted(false);
        engineRef.current?.setMuted(false);
      }
    },
    [updatePanelPrefs],
  );

  const handleMicPointerDown = (e: ReactPointerEvent<HTMLButtonElement>) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    e.preventDefault();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Ignore synthetic events without an active pointer.
    }
    micGestureRef.current = startMicGesture(e.pointerId, e.clientY, micMode);
    setMicHolding(true);
    setMicDragUpPx(0);
    if (micMode === "ptt") {
      setPttActive(true);
      engineRef.current?.setPttPressed(true);
    }
  };

  const handleMicPointerMove = (e: ReactPointerEvent<HTMLButtonElement>) => {
    const gesture = micGestureRef.current;
    if (!gesture || gesture.pointerId !== e.pointerId) return;
    const { session: nextGesture, action } = moveMicGesture(gesture, e.clientY);
    micGestureRef.current = nextGesture;
    if (action === "swap-to-open") {
      setMicHolding(false);
      setMicDragUpPx(0);
      applyMicModeSwap("open");
      return;
    }
    if (action === "swap-to-ptt") {
      setMicHolding(false);
      setMicDragUpPx(0);
      applyMicModeSwap("ptt");
      return;
    }
    if (!nextGesture.swapped) {
      setMicDragUpPx(nextGesture.dragUpPx);
    }
  };

  const finishMicPointer = (e: ReactPointerEvent<HTMLButtonElement>, cancelled: boolean) => {
    const gesture = micGestureRef.current;
    if (!gesture || gesture.pointerId !== e.pointerId) return;
    micGestureRef.current = null;
    lastMicPointerHandledAtRef.current = Date.now();
    if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
      try {
        e.currentTarget.releasePointerCapture(e.pointerId);
      } catch {
        // Ignore release errors when capture already ended.
      }
    }
    setMicHolding(false);
    setMicDragUpPx(0);
    const action = endMicGesture(gesture, cancelled);
    if (action === "ptt-end") {
      setPttActive(false);
      engineRef.current?.setPttPressed(false);
    } else if (action === "toggle-mute") {
      handleToggleMute();
    }
  };

  const handleMicClick = () => {
    // Ignore the synthetic click fired immediately after a pointer release we already handled.
    if (Date.now() - lastMicPointerHandledAtRef.current < 300) return;
    if (micMode === "open") {
      handleToggleMute();
    }
  };

  const handleMicKeyDown = (e: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (e.key === "ArrowUp") {
      e.preventDefault();
      applyMicModeSwap(micMode === "ptt" ? "open" : "ptt");
      return;
    }
    if (micMode === "ptt" && (e.key === " " || e.key === "Enter")) {
      e.preventDefault();
      if (!e.repeat) {
        setPttActive(true);
        engineRef.current?.setPttPressed(true);
      }
    }
  };

  const handleMicKeyUp = (e: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (micMode === "ptt" && (e.key === " " || e.key === "Enter")) {
      e.preventDefault();
      setPttActive(false);
      engineRef.current?.setPttPressed(false);
    }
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
          aria-label="T3 cluster environment"
          value={effectiveEnvId}
          onChange={(e) => {
            updatePanelPrefs({ selectedEnvId: e.target.value, selectedThreadId: "" });
          }}
          className={cn(
            "h-8 rounded-lg border border-white/10 bg-white/5 px-2 text-xs text-zinc-200 outline-none focus:border-white/30",
            compact ? "h-7 max-w-44" : "w-full",
          )}
        >
          {environments.length === 0 ? (
            <option value="" className="bg-zinc-900">
              {envsQuery.isLoading ? "Loading environments..." : "No T3 environments"}
            </option>
          ) : (
            <>
              {hasMultipleEnvs ? (
                <option value="all" className="bg-zinc-900">
                  All environments ({environments.length})
                </option>
              ) : null}
              {environments.map((env) => (
                <option key={env.id} value={env.id} className="bg-zinc-900">
                  {env.status === "unreachable" ? `${env.name} (unreachable)` : env.name}
                </option>
              ))}
            </>
          )}
        </select>

        <select
          aria-label="T3 thread"
          value={effectiveThreadId}
          onChange={(e) => updatePanelPrefs({ selectedThreadId: e.target.value })}
          className={cn(
            "h-8 rounded-lg border border-white/10 bg-white/5 px-2 text-xs text-zinc-200 outline-none focus:border-white/30",
            compact ? "h-7 max-w-60" : "w-full",
          )}
        >
          {threads.length === 0 ? (
            <option value="" className="bg-zinc-900">
              {threadsQuery.isLoading ? "Loading threads..." : "No threads found"}
            </option>
          ) : (
            threads.map((th) => {
              const showEnvPrefix = effectiveEnvId === "all" && th.environmentName;
              const label = showEnvPrefix ? `[${th.environmentName}] ${th.title}` : th.title;
              return (
                <option key={`${th.environmentId ?? ""}:${th.id}`} value={th.id} className="bg-zinc-900">
                  {label}
                </option>
              );
            })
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
            agents={auraAgents}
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
            {/* Desktop independent panel toggles */}
            <div className="hidden items-center gap-1.5 md:flex">
              <button
                type="button"
                data-slot="voice-chat-toggle"
                onClick={() => updatePanelPrefs((prev) => ({ ...prev, voicePanelOpen: !prev.voicePanelOpen }))}
                aria-pressed={voicePanelOpen}
                aria-label={voicePanelOpen ? "Hide voice chat panel" : "Show voice chat panel"}
                className={cn(
                  "inline-flex h-9 items-center gap-1.5 rounded-xl border px-3 text-xs font-medium backdrop-blur-xl transition",
                  voicePanelOpen
                    ? "border-white/25 bg-white/14 text-white hover:bg-white/20"
                    : "border-white/10 bg-zinc-950/65 text-zinc-300 hover:bg-white/10 hover:text-white",
                )}
              >
                <MessageSquare className="size-3.5" aria-hidden />
                <span>Voice chat</span>
                {transcript.length > 0 ? (
                  <span className="rounded-full bg-white/12 px-1.5 py-0.5 text-[10px] leading-none text-zinc-200">
                    {transcript.length}
                  </span>
                ) : null}
              </button>
              <button
                type="button"
                data-slot="t3-thread-toggle"
                onClick={() => updatePanelPrefs((prev) => ({ ...prev, t3PanelOpen: !prev.t3PanelOpen }))}
                aria-pressed={t3PanelOpen}
                aria-label={t3PanelOpen ? "Hide T3 thread panel" : "Show T3 thread panel"}
                className={cn(
                  "inline-flex h-9 items-center gap-1.5 rounded-xl border px-3 text-xs font-medium backdrop-blur-xl transition",
                  t3PanelOpen
                    ? "border-white/25 bg-white/14 text-white hover:bg-white/20"
                    : "border-white/10 bg-zinc-950/65 text-zinc-300 hover:bg-white/10 hover:text-white",
                )}
              >
                <Terminal className="size-3.5" aria-hidden />
                <span>T3 thread</span>
                {t3Messages.length > 0 ? (
                  <span className="rounded-full bg-white/12 px-1.5 py-0.5 text-[10px] leading-none text-zinc-200">
                    {t3Messages.length}
                  </span>
                ) : null}
              </button>
            </div>

            {/* Mobile single Activity drawer toggle */}
            <button
              type="button"
              onClick={() => setMobileDrawerOpen((v) => !v)}
              aria-label={mobileDrawerOpen ? "Hide activity panel" : "Show activity panel"}
              className="inline-flex h-9 items-center gap-1.5 rounded-xl border border-white/10 bg-zinc-950/65 px-3 text-xs font-medium text-zinc-200 backdrop-blur-xl transition hover:bg-white/10 md:hidden"
            >
              {mobileDrawerOpen ? <PanelRightClose className="size-4" aria-hidden /> : <PanelRightOpen className="size-4" aria-hidden />}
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

          {/* Live caption strip */}
          <div className="flex w-full max-w-5xl shrink-0 flex-col items-center gap-1.5 sm:gap-2">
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

          {/* Primary floating glass control dock with static bottom-centre Mic control */}
          <div
            data-slot="voice-control-dock"
            className="grid w-full max-w-2xl grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-1 rounded-2xl border border-white/12 bg-zinc-950/80 p-1.5 shadow-2xl backdrop-blur-2xl sm:gap-3 sm:px-3 sm:py-2"
          >
            {/* Left group: Connect / Leave */}
            <div className="flex min-w-0 items-center justify-self-start">
              <button
                type="button"
                onClick={handleToggleConnect}
                className={cn(
                  "inline-flex h-9 items-center gap-1 rounded-xl px-2 text-[11px] font-medium whitespace-nowrap transition sm:h-10 sm:gap-2 sm:px-3.5 sm:text-sm",
                  isAnyConnected
                    ? "bg-red-500/90 text-white hover:bg-red-500"
                    : "bg-white text-zinc-950 hover:bg-zinc-200",
                )}
              >
                {isAnyConnected ? (
                  <>
                    <PhoneOff className="size-3.5 sm:size-4" aria-hidden />
                    <span className="sm:hidden">Leave</span>
                    <span className="hidden sm:inline">{joinedAgents.length > 1 ? "Leave all" : "Disconnect"}</span>
                  </>
                ) : (
                  <>
                    <Phone className="size-3.5 sm:size-4" aria-hidden />
                    <span>Connect</span>
                  </>
                )}
              </button>
            </div>

            {/* Static dead-centre single circular Mic control (hold + drag up to swap PTT <-> Open Mic) */}
            <div
              data-slot="voice-mic-control"
              className="relative flex items-center justify-center justify-self-center"
            >
              {micHolding ? (
                <div
                  data-slot="voice-mic-swap-pill"
                  aria-live="polite"
                  className={cn(
                    "pointer-events-none absolute bottom-full left-1/2 z-30 mb-2.5 inline-flex -translate-x-1/2 items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium whitespace-nowrap shadow-xl backdrop-blur-xl transition-all duration-150",
                    micDragUpPx >= Math.round(MIC_SWAP_DRAG_THRESHOLD_PX * 0.7)
                      ? "scale-105 border-emerald-400/70 bg-emerald-500/25 text-emerald-100 shadow-[0_0_18px_rgba(16,185,129,0.4)]"
                      : "border-white/20 bg-zinc-950/90 text-zinc-100",
                  )}
                  style={{
                    transform: `translateY(${-Math.min(12, Math.round(micDragUpPx * 0.22))}px)`,
                  }}
                >
                  <ArrowUp className="size-3.5 shrink-0" aria-hidden />
                  <span>{micMode === "ptt" ? "Open Mic" : "Push to Talk"}</span>
                </div>
              ) : null}

              <button
                type="button"
                data-slot="voice-mic-button"
                data-mic-mode={micMode}
                data-mic-state={
                  micMode === "ptt"
                    ? pttActive
                      ? "ptt-talking"
                      : "ptt-idle"
                    : muted
                      ? "open-muted"
                      : "open-live"
                }
                aria-pressed={micMode === "open" ? !muted : pttActive}
                aria-label={
                  micMode === "ptt"
                    ? pttActive
                      ? "Push to talk active. Release to send, or drag up for Open Mic"
                      : "Push to talk. Hold to talk, drag up or press ArrowUp for Open Mic"
                    : muted
                      ? "Open mic muted. Tap to unmute, hold and drag up or press ArrowUp for Push to Talk"
                      : "Open mic live. Tap to mute, hold and drag up or press ArrowUp for Push to Talk"
                }
                title={
                  micMode === "ptt"
                    ? "Hold to talk. Drag up to switch to Open Mic."
                    : muted
                      ? "Muted. Tap to unmute, or hold and drag up for Push to Talk."
                      : "Open Mic live. Tap to mute, or hold and drag up for Push to Talk."
                }
                onClick={handleMicClick}
                onKeyDown={handleMicKeyDown}
                onKeyUp={handleMicKeyUp}
                onPointerDown={handleMicPointerDown}
                onPointerMove={handleMicPointerMove}
                onPointerUp={(e) => finishMicPointer(e, false)}
                onPointerCancel={(e) => finishMicPointer(e, true)}
                onLostPointerCapture={(e) => finishMicPointer(e, true)}
                className={cn(
                  "relative inline-flex size-12 shrink-0 touch-none items-center justify-center rounded-full border transition select-none outline-none focus-visible:ring-2 focus-visible:ring-white/60 sm:size-14",
                  micMode === "ptt"
                    ? pttActive
                      ? "scale-105 border-emerald-300/80 bg-emerald-500 text-zinc-950 shadow-[0_0_24px_rgba(16,185,129,0.6)]"
                      : "border-white/20 bg-white/14 text-white hover:border-white/35 hover:bg-white/20"
                    : muted
                      ? "border-red-400/45 bg-red-500/20 text-red-200 hover:bg-red-500/30"
                      : "border-emerald-400/50 bg-emerald-500/20 text-emerald-100 ring-2 ring-emerald-400/30 shadow-[0_0_18px_rgba(16,185,129,0.3)] hover:bg-emerald-500/30",
                )}
              >
                {micMode === "open" && muted ? (
                  <MicOff className="size-5 shrink-0 sm:size-6" aria-hidden />
                ) : (
                  <Mic className="size-5 shrink-0 sm:size-6" aria-hidden />
                )}
                {micMode === "open" && !muted ? (
                  <span
                    aria-hidden
                    className="absolute top-1.5 right-1.5 size-2 animate-pulse rounded-full bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.9)]"
                  />
                ) : null}
              </button>
            </div>

            {/* Right group: Room mode + optional Interrupt */}
            <div className="flex min-w-0 items-center gap-1.5 justify-self-end">
              <button
                type="button"
                onClick={handleToggleRoomMode}
                title={
                  roomMode === "round-table"
                    ? "Round-table: agents collaborate in one concise round per turn"
                    : "Direct: all agents listen silently; tap a pill or say a name to trigger"
                }
                className={cn(
                  "inline-flex h-9 items-center gap-1 rounded-xl border px-2 text-[11px] font-medium whitespace-nowrap transition sm:h-10 sm:gap-1.5 sm:px-3 sm:text-xs",
                  roomMode === "round-table"
                    ? "border-sky-400/35 bg-sky-500/15 text-sky-100 hover:bg-sky-500/25"
                    : "border-white/12 bg-white/6 text-zinc-100 hover:bg-white/12",
                )}
              >
                <Users className="size-3.5 shrink-0" aria-hidden />
                <span className="sm:hidden">{roomMode === "round-table" ? "Group" : "Direct"}</span>
                <span className="hidden sm:inline">{roomModeLabel(roomMode)}</span>
              </button>

              {isSomeoneBusy ? (
                <button
                  type="button"
                  onClick={() => engineRef.current?.interruptAll()}
                  aria-label="Interrupt speaking agents"
                  className="hidden h-9 items-center gap-1.5 rounded-xl border border-amber-400/35 bg-amber-500/15 px-2.5 text-xs font-medium whitespace-nowrap text-amber-100 transition hover:bg-amber-500/25 sm:inline-flex sm:h-10 sm:px-3"
                >
                  <Hand className="size-3.5 shrink-0" aria-hidden />
                  Interrupt
                </button>
              ) : null}
            </div>
          </div>
        </footer>
      </div>

      {/* Independent desktop Voice chat panel (>= md) */}
      {voicePanelOpen ? (
        <aside
          data-slot="voice-chat-panel"
          style={{ "--voice-panel-width": `${panelLayout.voiceWidth}px` } as CSSProperties}
          className="relative z-20 hidden h-full shrink-0 flex-col border-l border-white/10 bg-zinc-950/90 backdrop-blur-2xl md:flex md:w-[var(--voice-panel-width)]"
        >
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize voice chat panel"
            aria-valuemin={panelLayout.voiceBounds.min}
            aria-valuemax={panelLayout.voiceBounds.max}
            aria-valuenow={panelLayout.voiceWidth}
            tabIndex={0}
            title="Drag to resize voice chat panel (double-click to reset)"
            data-slot="voice-chat-resize-handle"
            onPointerDown={(e) => handleResizePointerDown("voice", e)}
            onPointerMove={handleResizePointerMove}
            onPointerUp={finishResizeDrag}
            onPointerCancel={finishResizeDrag}
            onLostPointerCapture={finishResizeDrag}
            onKeyDown={(e) => handleResizeKeyDown("voice", e)}
            onDoubleClick={() => handleResizeDoubleClick("voice")}
            className="group absolute inset-y-0 -left-1.5 z-30 flex w-3 cursor-col-resize touch-none items-center justify-center outline-none"
          >
            <span
              aria-hidden
              className={cn(
                "h-full w-0.5 transition-colors",
                resizingPanel === "voice"
                  ? "bg-sky-400/80 shadow-[0_0_8px_rgba(56,189,248,0.6)]"
                  : "bg-transparent group-hover:bg-white/30 group-focus-visible:bg-sky-400/80",
              )}
            />
          </div>

          <div className="flex items-center justify-between gap-2 border-b border-white/10 px-3 py-2.5">
            <div className="flex items-center gap-2 text-xs font-medium text-zinc-100">
              <MessageSquare className="size-3.5 text-zinc-400" aria-hidden />
              <span>Voice chat</span>
              <span className="rounded-full bg-white/10 px-1.5 py-0.5 text-[10px] text-zinc-300">
                {transcript.length}
              </span>
            </div>
            <button
              type="button"
              onClick={() => updatePanelPrefs({ voicePanelOpen: false })}
              aria-label="Close voice chat panel"
              className="inline-flex items-center rounded-lg p-1.5 text-zinc-400 transition hover:bg-white/12 hover:text-white"
            >
              <PanelRightClose className="size-4" aria-hidden />
            </button>
          </div>

          <div className="flex-1 overflow-y-auto p-3">
            <VoiceChatFeed
              items={transcript}
              canSendToT3={Boolean(t3Configured && effectiveThreadId)}
              sendingToT3={sendingToT3}
              fallbackAgentName={focusedAgent?.name}
              onSendToT3={(text, agentName) => postToT3Thread(text, agentName)}
            />
          </div>

          {!t3PanelOpen ? (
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
          ) : null}
        </aside>
      ) : null}

      {/* Independent desktop T3 thread panel (>= md) */}
      {t3PanelOpen ? (
        <aside
          data-slot="voice-t3-panel"
          style={{ "--t3-panel-width": `${panelLayout.t3Width}px` } as CSSProperties}
          className="relative z-20 hidden h-full shrink-0 flex-col border-l border-white/10 bg-zinc-950/90 backdrop-blur-2xl md:flex md:w-[var(--t3-panel-width)]"
        >
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize T3 thread panel"
            aria-valuemin={panelLayout.t3Bounds.min}
            aria-valuemax={panelLayout.t3Bounds.max}
            aria-valuenow={panelLayout.t3Width}
            tabIndex={0}
            title="Drag to resize T3 thread panel (double-click to reset)"
            data-slot="voice-t3-resize-handle"
            onPointerDown={(e) => handleResizePointerDown("t3", e)}
            onPointerMove={handleResizePointerMove}
            onPointerUp={finishResizeDrag}
            onPointerCancel={finishResizeDrag}
            onLostPointerCapture={finishResizeDrag}
            onKeyDown={(e) => handleResizeKeyDown("t3", e)}
            onDoubleClick={() => handleResizeDoubleClick("t3")}
            className="group absolute inset-y-0 -left-1.5 z-30 flex w-3 cursor-col-resize touch-none items-center justify-center outline-none"
          >
            <span
              aria-hidden
              className={cn(
                "h-full w-0.5 transition-colors",
                resizingPanel === "t3"
                  ? "bg-sky-400/80 shadow-[0_0_8px_rgba(56,189,248,0.6)]"
                  : "bg-transparent group-hover:bg-white/30 group-focus-visible:bg-sky-400/80",
              )}
            />
          </div>

          <div className="flex items-center justify-between gap-2 border-b border-white/10 px-3 py-2.5">
            <div className="flex min-w-0 items-center gap-2 text-xs font-medium text-zinc-100">
              <Terminal className="size-3.5 shrink-0 text-zinc-400" aria-hidden />
              <span>T3 thread</span>
              {activeThreadEnvName ? (
                <span className="truncate rounded-full border border-white/12 bg-white/6 px-1.5 py-0.5 text-[10px] text-zinc-300">
                  {activeThreadEnvName}
                </span>
              ) : null}
              <span className="rounded-full bg-white/10 px-1.5 py-0.5 text-[10px] text-zinc-300">
                {t3Messages.length}
              </span>
            </div>
            <button
              type="button"
              onClick={() => updatePanelPrefs({ t3PanelOpen: false })}
              aria-label="Close T3 thread panel"
              className="inline-flex items-center rounded-lg p-1.5 text-zinc-400 transition hover:bg-white/12 hover:text-white"
            >
              <PanelRightClose className="size-4" aria-hidden />
            </button>
          </div>

          <div className="flex-1 space-y-2.5 overflow-y-auto p-3">
            {t3EnvironmentErrors.length > 0 ? (
              <div
                role="status"
                className="rounded-xl border border-amber-500/30 bg-amber-950/40 p-2.5 text-[11px] leading-relaxed text-amber-200"
              >
                <p className="font-medium">
                  Unreachable T3 {t3EnvironmentErrors.length === 1 ? "environment" : "environments"}:
                </p>
                <p className="mt-0.5 text-amber-200/85">
                  {t3EnvironmentErrors.map((e) => `${e.environmentName} (${e.error})`).join(", ")}
                </p>
              </div>
            ) : null}
            {t3TopError ? (
              <div
                role="alert"
                className="rounded-xl border border-red-500/35 bg-red-950/40 p-2.5 text-xs leading-relaxed text-red-200"
              >
                {t3TopError}
              </div>
            ) : null}
            {!t3Configured ? (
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

      {/* Full-screen mobile overlay drawer (< md) */}
      {mobileDrawerOpen ? (
        <aside
          data-slot="voice-activity-panel"
          className="fixed inset-0 z-50 flex h-dvh w-full flex-col bg-[#090a0f] md:hidden"
        >
          <div className="flex items-center justify-between gap-2 border-b border-white/10 px-4 py-3">
            <div className="inline-flex rounded-lg border border-white/10 bg-white/5 p-0.5 text-xs">
              <button
                type="button"
                onClick={() => updatePanelPrefs({ drawerTab: "voice" })}
                className={cn(
                  "rounded-md px-2.5 py-1.5 font-medium transition",
                  drawerTab === "voice" ? "bg-white/15 text-white" : "text-zinc-400 hover:text-zinc-200",
                )}
              >
                Voice chat ({transcript.length})
              </button>
              <button
                type="button"
                onClick={() => updatePanelPrefs({ drawerTab: "t3" })}
                className={cn(
                  "rounded-md px-2.5 py-1.5 font-medium transition",
                  drawerTab === "t3" ? "bg-white/15 text-white" : "text-zinc-400 hover:text-zinc-200",
                )}
              >
                T3 thread ({t3Messages.length})
              </button>
            </div>
            <button
              type="button"
              onClick={() => setMobileDrawerOpen(false)}
              aria-label="Close activity panel"
              className="inline-flex items-center gap-1 rounded-lg border border-white/10 bg-white/5 px-2.5 py-1.5 text-xs font-medium text-zinc-200 transition hover:bg-white/12 hover:text-white"
            >
              <X className="size-4" aria-hidden />
              <span>Close</span>
            </button>
          </div>

          {/* Mobile-accessible T3 thread selectors inside the full-screen drawer */}
          {t3Configured ? (
            <div className="border-b border-white/10 px-4 py-3">
              <p className="mb-2 text-[11px] font-medium tracking-wide text-zinc-400 uppercase">Linked T3 thread</p>
              {renderT3Selectors(false)}
            </div>
          ) : null}

          <div className="flex-1 space-y-2.5 overflow-y-auto p-4">
            {drawerTab === "t3" && t3EnvironmentErrors.length > 0 ? (
              <div
                role="status"
                className="rounded-xl border border-amber-500/30 bg-amber-950/40 p-2.5 text-[11px] leading-relaxed text-amber-200"
              >
                <p className="font-medium">
                  Unreachable T3 {t3EnvironmentErrors.length === 1 ? "environment" : "environments"}:
                </p>
                <p className="mt-0.5 text-amber-200/85">
                  {t3EnvironmentErrors.map((e) => `${e.environmentName} (${e.error})`).join(", ")}
                </p>
              </div>
            ) : null}
            {drawerTab === "t3" && t3TopError ? (
              <div
                role="alert"
                className="rounded-xl border border-red-500/35 bg-red-950/40 p-2.5 text-xs leading-relaxed text-red-200"
              >
                {t3TopError}
              </div>
            ) : null}
            {drawerTab === "voice" ? (
              <VoiceChatFeed
                items={transcript}
                canSendToT3={Boolean(t3Configured && effectiveThreadId)}
                sendingToT3={sendingToT3}
                fallbackAgentName={focusedAgent?.name}
                onSendToT3={(text, agentName) => postToT3Thread(text, agentName)}
              />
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
                className="h-10 min-w-0 flex-1 rounded-xl border border-white/12 bg-white/6 px-3 text-xs text-zinc-100 placeholder:text-zinc-500 outline-none focus:border-white/30 disabled:opacity-50"
              />
              <button
                type="submit"
                disabled={!t3Configured || !effectiveThreadId || !quickSendText.trim() || sendingToT3}
                aria-label="Send to T3 thread"
                className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-white text-zinc-950 transition hover:bg-zinc-200 disabled:opacity-40"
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
