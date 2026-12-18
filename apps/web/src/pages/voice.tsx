import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Archive,
  ArrowUp,
  Bug,
  ExternalLink,
  Hand,
  MessageSquare,
  Mic,
  MicOff,
  PanelRightClose,
  PanelRightOpen,
  PhoneOff,
  Plus,
  Send,
  Terminal,
  Users,
  X,
} from "lucide-react";
import { toast } from "sonner";

import { ProviderIcon } from "@/components/provider-icon";
import { VoiceCallModal } from "@/features/voice/VoiceCallModal";
import { VoiceDebugDrawer } from "@/features/voice/VoiceDebugDrawer";
import { shouldHandleDebugShortcut } from "@/features/voice/voice-debug";
import { validateA2UISurface } from "@/features/voice/a2ui";
import type { A2UIActionPayload } from "@/features/voice/A2UISurface";
import { isToolAccessSurfaceId } from "@/features/voice/tool-access";
import {
  agentDtoToSlot,
  agentSlotToUpsertBody,
  hasVoiceAgentsCache,
  initializeVoiceAgents,
  readVoiceAgentsCache,
  writeVoiceAgentsCache,
} from "@/features/voice/agents-storage";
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
  connectStatusIncludesEta,
  createDefaultAgents,
  FALLBACK_PROVIDERS,
  formatConnectingElapsed,
  formatConnectingEta,
  isAgentActiveInRoom,
  paletteById,
  providerLabel,
  resolveSelectedThreadId,
  shortModelName,
  stateLabel,
  upsertUserTranscriptItem,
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
  beginPendingJoin,
  clearAllPendingJoins,
  clearPendingJoin,
  computeNextRoomJoinPlan,
  finishPendingJoin,
} from "@/features/voice/room-roster";
import { createSpacebarPttController } from "@/features/voice/spacebar-ptt";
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
import { VoiceArchivesPanel, voiceArchivesQueryKey } from "@/features/voice/VoiceArchives";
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

const VOICE_ROOM_ID = "default";

export function VoicePage() {
  const queryClient = useQueryClient();
  const [archivesOpen, setArchivesOpen] = useState(false);
  const [viewingArchiveId, setViewingArchiveId] = useState<string | null>(null);
  const [archiving, setArchiving] = useState(false);
  const archivesQuery = useQuery({
    queryKey: voiceArchivesQueryKey(VOICE_ROOM_ID),
    queryFn: () => api.listVoiceRoomArchives(VOICE_ROOM_ID),
    staleTime: 15_000,
  });
  const archiveCount = archivesQuery.data?.archives.length ?? 0;
  const [agents, setAgents] = useState<VoiceAgentSlot[]>(() => {
    if (hasVoiceAgentsCache()) return readVoiceAgentsCache();
    return createDefaultAgents();
  });
  const [focusedAgentId, setFocusedAgentId] = useState<string>("agent-grok-eve");
  const [roomSnapshot, setRoomSnapshot] = useState<VoiceRoomSnapshot>(INITIAL_ROOM_SNAPSHOT);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [muted, setMuted] = useState(false);
  const [mutedSpeechAlert, setMutedSpeechAlert] = useState(false);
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
    debugOpen,
  } = panelPrefs;
  const [mobileDrawerOpen, setMobileDrawerOpen] = useState(false);
  const [debugEngine, setDebugEngine] = useState<VoiceRoomEngine | null>(null);
  const [containerWidth, setContainerWidth] = useState<number>(() =>
    typeof window !== "undefined" ? window.innerWidth : 1280,
  );
  const [resizingPanel, setResizingPanel] = useState<DesktopPanelId | null>(null);
  const [callModalOpen, setCallModalOpen] = useState(false);
  const [transcript, setTranscript] = useState<VoiceTranscriptItem[]>([]);
  const pendingA2UITurnIdsRef = useRef<Map<string, string>>(new Map());
  const [liveCaption, setLiveCaption] = useState<LiveCaptionState | null>(null);
  const [voiceChatText, setVoiceChatText] = useState<string>("");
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

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await api.getVoiceAgents();
        if (cancelled) return;
        const remote = res.agents.map(agentDtoToSlot);
        const init = await initializeVoiceAgents({
          remoteAgents: remote,
          remoteSeeded: res.seeded === true,
          defaultAgents: createDefaultAgents(),
          createAgent: async (body) => (await api.createVoiceAgent(body)).agent,
        });
        if (cancelled) return;
        setAgents(init.agents);
        latestContextRef.current.agents = init.agents;
        if (init.migratedCount > 0) {
          toast.success(
            `Migrated ${init.migratedCount} saved voice ${init.migratedCount === 1 ? "agent" : "agents"} to the database`,
          );
        }
        if (init.failedIds.length > 0) {
          setErrorBanner(
            `Could not save ${init.failedIds.length} voice ${init.failedIds.length === 1 ? "agent" : "agents"} to the database. Reload to retry.`,
          );
        }
      } catch (err) {
        if (cancelled) return;
        const detail =
          err instanceof Error && err.message.trim().length > 0
            ? err.message.trim()
            : "Failed to load saved voice agents from the server.";
        setErrorBanner(detail);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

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
  const effectiveThreadId = resolveSelectedThreadId(selectedThreadId, threads);
  const activeThreadSummary = useMemo(
    () => (effectiveThreadId ? threads.find((t) => t.id === effectiveThreadId) ?? null : null),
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
  const effectiveRoomMode: RoomMode = joinedAgents.length >= 2 ? "round-table" : "direct";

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
    if (states.includes("reconnecting")) return "reconnecting";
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

  const connectingAgents = useMemo(
    () =>
      joinedAgents.filter((a) => {
        const state = roomSnapshot.agents[a.id]?.state;
        return state === "connecting" || state === "reconnecting";
      }),
    [joinedAgents, roomSnapshot.agents],
  );
  const hasConnectingAgent = connectingAgents.length > 0;
  const [connectClockMs, setConnectClockMs] = useState<number>(() => Date.now());

  useEffect(() => {
    if (!hasConnectingAgent) return;
    const id = window.setInterval(() => {
      setConnectClockMs(Date.now());
    }, 1_000);
    return () => window.clearInterval(id);
  }, [hasConnectingAgent]);

  const auraAgents: VoiceAuraAgent[] = useMemo(
    () =>
      joinedAgents.map((a) => ({
        id: a.id,
        name: a.name,
        provider: a.provider,
        palette: paletteById(a.paletteId),
        state: roomSnapshot.agents[a.id]?.state ?? "idle",
        isFocused: a.id === focusedAgent?.id,
        connectStatus:
          roomSnapshot.agents[a.id]?.state === "connecting" ||
          roomSnapshot.agents[a.id]?.state === "reconnecting"
            ? roomSnapshot.agents[a.id]?.connectStatus
            : undefined,
        connectElapsedText:
          (roomSnapshot.agents[a.id]?.state === "connecting" ||
            roomSnapshot.agents[a.id]?.state === "reconnecting") &&
          roomSnapshot.agents[a.id]?.connectStartedAt !== undefined
            ? formatConnectingElapsed(
                Math.max(
                  0,
                  (Math.max(connectClockMs, roomSnapshot.agents[a.id]!.connectStartedAt!) -
                    roomSnapshot.agents[a.id]!.connectStartedAt!) /
                    1000,
                ),
              )
            : undefined,
        connectEtaText:
          (roomSnapshot.agents[a.id]?.state === "connecting" ||
            roomSnapshot.agents[a.id]?.state === "reconnecting") &&
          !connectStatusIncludesEta(roomSnapshot.agents[a.id]?.connectStatus)
            ? formatConnectingEta(roomSnapshot.agents[a.id]?.connectEtaSeconds)
            : null,
      })),
    [joinedAgents, roomSnapshot.agents, focusedAgent?.id, connectClockMs],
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
  const latestContextRef = useRef({
    focusedAgent,
    agents,
    joinedAgents,
    activeThreadSummary,
    t3Messages,
    transcript,
    effectiveThreadId,
    effectiveEnvId: activeThreadEnvId,
    t3Configured,
    roomMode: effectiveRoomMode,
    micMode,
    muted,
  });
  latestContextRef.current = {
    focusedAgent,
    agents,
    joinedAgents,
    activeThreadSummary,
    t3Messages,
    transcript,
    effectiveThreadId,
    effectiveEnvId: activeThreadEnvId,
    t3Configured,
    roomMode: effectiveRoomMode,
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
        await api.sendVoiceT3Message(tid, {
          text: clean,
          environmentId: eid || undefined,
          agentName,
        });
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
      onUserTranscript: (text, meta) => {
        const isFinal = meta?.isFinal ?? true;
        const turnId = meta?.turnId ?? makeId("user");
        const speaker = meta?.speaker;
        setLiveCaption({
          speaker: speaker?.speakerLabel ?? "You",
          speakerId: speaker?.speakerId,
          speakerColor: speaker?.speakerColor,
          text,
          isSpeaking: !isFinal,
        });
        setTranscript((prev) =>
          upsertUserTranscriptItem(prev, turnId, text, {
            speakerId: speaker?.speakerId,
            speakerLabel: speaker?.speakerLabel,
            speakerColor: speaker?.speakerColor,
          }),
        );
      },
      onMutedSpeechDetected: (active) => {
        setMutedSpeechAlert(active);
      },
      onA2UISurface: (agentId, surface) => {
        const speaker = latestContextRef.current.agents.find((a) => a.id === agentId);
        const resolvedAgentId = speaker?.id ?? agentId;
        const isApprovalCard = isToolAccessSurfaceId(surface.surfaceId);
        const existingInFlightId = isApprovalCard
          ? undefined
          : pendingA2UITurnIdsRef.current.get(resolvedAgentId);
        const fallbackId = makeId("assistant-ui");
        setTranscript((prev) => {
          const existingSurfaceIdx = prev.findIndex(
            (item) => item.uiSurface?.surfaceId === surface.surfaceId,
          );
          if (existingSurfaceIdx !== -1) {
            const next = [...prev];
            next[existingSurfaceIdx] = { ...prev[existingSurfaceIdx], uiSurface: surface };
            return next;
          }
          if (existingInFlightId) {
            const idx = prev.findIndex((item) => item.id === existingInFlightId && item.agentId === resolvedAgentId);
            if (idx !== -1 && !prev[idx].uiSurface) {
              const next = [...prev];
              next[idx] = { ...prev[idx], uiSurface: surface };
              return next;
            }
          }
          if (!isApprovalCard) {
            pendingA2UITurnIdsRef.current.set(resolvedAgentId, fallbackId);
          }
          return [
            ...prev,
            {
              id: fallbackId,
              role: "assistant",
              text: surface.title ? `Shared ${surface.title}` : "Shared interactive card",
              createdAt: new Date().toISOString(),
              agentId: resolvedAgentId,
              agentName: speaker?.name ?? "Voice Agent",
              provider: speaker?.provider,
              model: speaker?.model,
              paletteId: speaker?.paletteId,
              uiSurface: surface,
            },
          ];
        });
      },
      onPersistAgentToolboxes: async (agentId, nextToolboxes) => {
        const current = latestContextRef.current.agents.find((a) => a.id === agentId);
        if (!current) {
          throw new Error("Agent not found.");
        }
        const { agent: savedDto } = await api.updateVoiceAgent(
          agentId,
          agentSlotToUpsertBody({ ...current, toolboxes: nextToolboxes }),
        );
        const saved = agentDtoToSlot(savedDto);
        setAgents((prev) => {
          const nextList = prev.map((a) => (a.id === saved.id ? saved : a));
          latestContextRef.current.agents = nextList;
          writeVoiceAgentsCache(nextList);
          return nextList;
        });
      },
      onAssistantTranscript: (agentId, text, isFinal) => {
        const speaker = latestContextRef.current.agents.find((a) => a.id === agentId);
        const resolvedAgentId = speaker?.id ?? agentId;
        setLiveCaption((prev) => {
          const sameSpeakingTurn = prev?.agentId === agentId && prev.isSpeaking === true;
          return {
            speaker: speaker?.name ?? "Agent",
            agentId,
            provider: speaker?.provider,
            paletteId: speaker?.paletteId,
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
        const pendingSurfaceId = pendingA2UITurnIdsRef.current.get(resolvedAgentId);
        pendingA2UITurnIdsRef.current.delete(resolvedAgentId);
        setTranscript((prev) => {
          if (pendingSurfaceId) {
            const idx = prev.findIndex((item) => item.id === pendingSurfaceId && item.agentId === resolvedAgentId);
            if (idx !== -1) {
              const next = [...prev];
              next[idx] = { ...prev[idx], text };
              return next;
            }
          }
          return [
            ...prev,
            {
              id: makeId("assistant"),
              role: "assistant",
              text,
              createdAt: new Date().toISOString(),
              agentId: resolvedAgentId,
              agentName: speaker?.name ?? "Voice Agent",
              provider: speaker?.provider,
              model: speaker?.model,
              paletteId: speaker?.paletteId,
            },
          ];
        });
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
        pendingA2UITurnIdsRef.current.delete(resolvedAgentId);
        setLiveCaption({
          speaker: speaker?.name ?? "Agent",
          agentId,
          provider: speaker?.provider,
          paletteId: speaker?.paletteId,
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
                next[i] = { ...prev[i], text: truncatedText, interrupted: true };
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
              model: speaker?.model,
              paletteId: speaker?.paletteId,
              interrupted: true,
            },
          ];
        });
      },
      onToolStatus: (agentId, text) => {
        const speaker = latestContextRef.current.agents.find((a) => a.id === agentId);
        setTranscript((prev) => [
          ...prev,
          {
            id: makeId("tool-status"),
            role: "system",
            text,
            createdAt: new Date().toISOString(),
            agentId,
            agentName: speaker?.name,
            provider: speaker?.provider,
            paletteId: speaker?.paletteId,
          },
        ]);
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
            ...(opts.projectId ? { projectId: opts.projectId } : {}),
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
    setDebugEngine(engine);
    void (async () => {
      const checkpoint = await engine.syncCheckpointFromServer();
      if (!checkpoint || !Array.isArray(checkpoint.turns) || checkpoint.turns.length === 0) return;
      const hydratedItems: VoiceTranscriptItem[] = checkpoint.turns.map((turn) => {
        const matchedAgent = latestContextRef.current.agents.find((a) => a.id === turn.speakerId);
        const validated = turn.uiSurface ? validateA2UISurface(turn.uiSurface) : null;
        return {
          id: turn.turnId || `room-turn-${turn.turnSeq}`,
          role: turn.speakerType === "user" ? "user" : turn.speakerType === "system" ? "system" : "assistant",
          text: turn.text,
          createdAt: turn.createdAt,
          ...(turn.speakerType === "agent"
            ? {
                agentId: turn.speakerId,
                agentName: turn.speakerName,
                provider: matchedAgent?.provider,
                model: matchedAgent?.model,
                paletteId: matchedAgent?.paletteId,
              }
            : {
                speakerId: turn.speakerId,
                speakerLabel: turn.speakerName,
              }),
          ...(turn.interrupted ? { interrupted: true } : {}),
          ...(validated?.ok ? { uiSurface: validated.surface } : {}),
        };
      });
      setTranscript((prev) => (prev.length === 0 ? hydratedItems : prev));
    })();
    return () => {
      engine.disconnectAll();
      engineRef.current = null;
      setDebugEngine(null);
    };
  }, []);

  // Debug drawer: `?debug=1` opens it once on load. Shift+D toggles it (ignored while typing).
  const toggleDebug = useCallback(() => {
    const isMobile = typeof window !== "undefined" && window.matchMedia("(max-width: 767px)").matches;
    if (isMobile) {
      // Phones share one full-screen drawer, so the debug view is a tab of that drawer.
      const showing = mobileDrawerOpen && panelPrefsRef.current.drawerTab === "debug";
      updatePanelPrefs(showing ? { drawerTab: "voice", debugOpen: false } : { drawerTab: "debug", debugOpen: true });
      setMobileDrawerOpen(!showing);
      return;
    }
    updatePanelPrefs({ debugOpen: !panelPrefsRef.current.debugOpen });
  }, [mobileDrawerOpen, updatePanelPrefs]);

  useEffect(() => {
    if (new URLSearchParams(window.location.search).get("debug") === "1") {
      const isMobile = window.matchMedia("(max-width: 767px)").matches;
      if (isMobile) {
        updatePanelPrefs({ debugOpen: true, drawerTab: "debug" });
        setMobileDrawerOpen(true);
      } else {
        updatePanelPrefs({ debugOpen: true });
      }
    }
  }, [updatePanelPrefs]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!shouldHandleDebugShortcut(event)) return;
      event.preventDefault();
      toggleDebug();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [toggleDebug]);

  // Spacebar push-to-talk shortcut (works in PTT mode or temporarily unmutes in Open Mic mode;
  // releases cleanly on keyup or window blur; strictly ignored in editable inputs or open modals).
  useEffect(() => {
    if (!isAnyConnected) return;
    const controller = createSpacebarPttController({
      isConnected: () => latestContextRef.current.joinedAgents.length > 0,
      isModalOpen: () => callModalOpen,
      getMicMode: () => latestContextRef.current.micMode,
      isMuted: () => latestContextRef.current.muted,
      getActiveElement: () => (typeof document !== "undefined" ? document.activeElement : null),
      onActivatePtt: () => {
        setPttActive(true);
        engineRef.current?.setPttPressed(true);
      },
      onReleasePtt: () => {
        setPttActive(false);
        engineRef.current?.setPttPressed(false);
      },
      onTempUnmuteStart: () => {
        setMuted(false);
        setMutedSpeechAlert(false);
        setPttActive(true);
        latestContextRef.current.muted = false;
        engineRef.current?.setMuted(false);
      },
      onTempUnmuteEnd: () => {
        setPttActive(false);
        setMuted(true);
        latestContextRef.current.muted = true;
        engineRef.current?.setMuted(true);
      },
    });
    const onKeyDown = (e: KeyboardEvent) => {
      controller.handleKeyDown(e);
    };
    const onKeyUp = (e: KeyboardEvent) => {
      controller.handleKeyUp(e);
    };
    const onBlur = () => {
      controller.handleBlur();
    };
    const onVisibilityChange = () => {
      if (typeof document !== "undefined" && document.hidden) {
        controller.handleBlur();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onBlur);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      controller.handleBlur();
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onBlur);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [isAnyConnected, callModalOpen]);

  const joinAgent = useCallback(
    async (
      agent: VoiceAgentSlot,
      opts?: { roomModeOverride?: RoomMode; callAgentsOverride?: readonly VoiceAgentSlot[]; mutedOverride?: boolean },
    ) => {
      setErrorBanner(null);
      setFocusedAgentId(agent.id);
      const {
        joinedAgents: currentJoined,
        activeThreadSummary: thread,
        t3Messages: msgs,
        transcript: history,
        effectiveThreadId: linkedThreadId,
        roomMode: currentRoomMode,
        micMode: currentMicMode,
        muted: currentMuted,
      } = latestContextRef.current;

      const callAgents = opts?.callAgentsOverride ?? (currentJoined.some((a) => a.id === agent.id) ? currentJoined : [...currentJoined, agent]);
      const resolvedRoomMode: RoomMode =
        opts?.roomModeOverride ?? (callAgents.length >= 2 ? "round-table" : currentRoomMode);
      const resolvedMuted = opts?.mutedOverride ?? currentMuted;

      const hasCanonicalTurns = (engineRef.current?.getCanonicalTranscript().length ?? 0) > 0;
      // Omit canonicalTurns here because VoiceRoomEngine.joinAgent / reconnect / refresh appends the live checkpoint block.
      const instructions = buildThreadContextPrompt({
        activeAgent: agent,
        allAgents: callAgents,
        roomMode: resolvedRoomMode,
        thread: linkedThreadId ? thread : null,
        t3Messages: linkedThreadId ? msgs : [],
        voiceTranscript: hasCanonicalTurns ? [] : history,
      });

      setTranscript((prev) => [
        ...prev,
        {
          id: makeId("join"),
          role: "system",
          text: `${agent.name} joined the voice call (${providerLabel(agent.provider)}, ${agent.voice})`,
          createdAt: new Date().toISOString(),
        },
      ]);

      await engineRef.current?.joinAgent({
        agent,
        instructions,
        micMode: currentMicMode,
        muted: resolvedMuted,
        roomMode: resolvedRoomMode,
      });
    },
    [],
  );

  const joiningAgentIdsRef = useRef<Map<string, number>>(new Map());
  const nextJoinAttemptTokenRef = useRef(0);

  const handleLeaveAgentById = useCallback((agentId: string) => {
    const liveSnap = engineRef.current?.getSnapshot();
    const wasActive = liveSnap
      ? isAgentActiveInRoom(liveSnap.agents[agentId]?.state)
      : latestContextRef.current.joinedAgents.some((a) => a.id === agentId);
    const wasPending = clearPendingJoin(joiningAgentIdsRef.current, agentId);
    const target = latestContextRef.current.agents.find((a) => a.id === agentId);
    engineRef.current?.leaveAgent(agentId);

    const postLeaveSnap = engineRef.current?.getSnapshot();
    const remainingIds = new Set<string>(joiningAgentIdsRef.current.keys());
    if (postLeaveSnap) {
      for (const [id, entry] of Object.entries(postLeaveSnap.agents)) {
        if (id !== agentId && isAgentActiveInRoom(entry.state)) {
          remainingIds.add(id);
        }
      }
    } else {
      for (const a of latestContextRef.current.joinedAgents) {
        if (a.id !== agentId) remainingIds.add(a.id);
      }
    }
    engineRef.current?.setRoomMode(remainingIds.size >= 2 ? "round-table" : "direct");

    if ((wasActive || wasPending) && target) {
      setTranscript((prev) => [
        ...prev,
        {
          id: makeId("leave"),
          role: "system",
          text: `${target.name} left the voice call`,
          createdAt: new Date().toISOString(),
        },
      ]);
    }
  }, []);

  // Archive the live chat, then tear down every live agent session so no context carries over.
  const handleArchiveNewChat = async () => {
    if (archiving) return;
    setArchiving(true);
    clearAllPendingJoins(joiningAgentIdsRef.current);
    setMutedSpeechAlert(false);
    engineRef.current?.disconnectAll();
    engineRef.current?.setRoomMode("direct");
    try {
      const res = await api.archiveVoiceRoom(VOICE_ROOM_ID);
      setTranscript([]);
      setLiveCaption(null);
      setArchivesOpen(false);
      setViewingArchiveId(null);
      void queryClient.invalidateQueries({ queryKey: voiceArchivesQueryKey(VOICE_ROOM_ID) });
      toast.success(
        res.archive
          ? `Archived "${res.archive.title}". Join agents again for a fresh context.`
          : "Started a new chat. Join agents again for a fresh context.",
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not archive this chat");
    } finally {
      setArchiving(false);
    }
  };

  const closeArchives = () => {
    setArchivesOpen(false);
    setViewingArchiveId(null);
  };

  const renderChatToolbar = () => (
    <div className="flex flex-wrap items-center gap-1">
      <button
        type="button"
        onClick={() => void handleArchiveNewChat()}
        disabled={archiving || (transcript.length === 0 && !isAnyConnected)}
        aria-label="Archive this chat and start a new chat"
        className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] text-zinc-300 transition hover:bg-white/10 hover:text-zinc-100 disabled:opacity-40"
      >
        <Plus className="size-3" aria-hidden />
        New chat
      </button>
      <button
        type="button"
        onClick={() => (archivesOpen ? closeArchives() : setArchivesOpen(true))}
        aria-pressed={archivesOpen}
        aria-label="Show archived chats"
        className={cn(
          "inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] transition hover:bg-white/10 hover:text-zinc-100",
          archivesOpen ? "bg-white/12 text-zinc-100" : "text-zinc-300",
        )}
      >
        <Archive className="size-3" aria-hidden />
        Archives
        <span className="rounded-full bg-white/10 px-1.5 text-[10px] text-zinc-300">{archiveCount}</span>
      </button>
    </div>
  );

  const renderArchivesPanel = () => (
    <VoiceArchivesPanel
      roomId={VOICE_ROOM_ID}
      viewingId={viewingArchiveId}
      onView={setViewingArchiveId}
      onBack={closeArchives}
    />
  );

  const handleEndCall = () => {
    clearAllPendingJoins(joiningAgentIdsRef.current);
    setMutedSpeechAlert(false);
    engineRef.current?.disconnectAll();
    engineRef.current?.setRoomMode("direct");
  };

  const handleSaveNewAgent = async (agent: VoiceAgentSlot): Promise<VoiceAgentSlot> => {
    try {
      const { agent: savedDto } = await api.createVoiceAgent(agentSlotToUpsertBody(agent));
      const saved = agentDtoToSlot(savedDto);
      setAgents((prev) => {
        const idx = prev.findIndex((a) => a.id === saved.id);
        const nextList = idx >= 0 ? prev.map((a) => (a.id === saved.id ? saved : a)) : [...prev, saved];
        latestContextRef.current.agents = nextList;
        writeVoiceAgentsCache(nextList);
        return nextList;
      });
      toast.success(`Saved voice agent "${saved.name}"`);
      return saved;
    } catch (err) {
      const detail =
        err instanceof Error && err.message.trim().length > 0
          ? err.message.trim()
          : `Failed to save voice agent "${agent.name}".`;
      toast.error(detail);
      throw err instanceof Error ? err : new Error(detail);
    }
  };

  const handleUpdateAgent = async (agent: VoiceAgentSlot): Promise<VoiceAgentSlot> => {
    try {
      const { agent: savedDto } = await api.updateVoiceAgent(agent.id, agentSlotToUpsertBody(agent));
      const saved = agentDtoToSlot(savedDto);
      setAgents((prev) => {
        const idx = prev.findIndex((a) => a.id === saved.id);
        const nextList = idx >= 0 ? prev.map((a) => (a.id === saved.id ? saved : a)) : [...prev, saved];
        latestContextRef.current.agents = nextList;
        writeVoiceAgentsCache(nextList);
        return nextList;
      });
      const {
        joinedAgents: currentJoined,
        activeThreadSummary: thread,
        t3Messages: msgs,
        transcript: history,
        effectiveThreadId: linkedThreadId,
        roomMode: currentRoomMode,
      } = latestContextRef.current;
      if (currentJoined.some((a) => a.id === saved.id)) {
        const updatedJoined = currentJoined.map((a) => (a.id === saved.id ? saved : a));
        const hasCanonicalTurns = (engineRef.current?.getCanonicalTranscript().length ?? 0) > 0;
        // Omit canonicalTurns here because updateAgentSlot -> pushSessionInstructionRefresh appends the live checkpoint block.
        const refreshedInstructions = buildThreadContextPrompt({
          activeAgent: saved,
          allAgents: updatedJoined,
          roomMode: currentRoomMode,
          thread: linkedThreadId ? thread : null,
          t3Messages: linkedThreadId ? msgs : [],
          voiceTranscript: hasCanonicalTurns ? [] : history,
        });
        engineRef.current?.updateAgentSlot(saved, refreshedInstructions);
      }
      toast.success(`Updated voice agent "${saved.name}"`);
      return saved;
    } catch (err) {
      const detail =
        err instanceof Error && err.message.trim().length > 0
          ? err.message.trim()
          : `Failed to update voice agent "${agent.name}".`;
      toast.error(detail);
      throw err instanceof Error ? err : new Error(detail);
    }
  };

  const handleDeleteAgent = async (agentId: string): Promise<void> => {
    try {
      await api.deleteVoiceAgent(agentId);
      setAgents((prev) => {
        const nextList = prev.filter((a) => a.id !== agentId);
        latestContextRef.current.agents = nextList;
        writeVoiceAgentsCache(nextList);
        return nextList;
      });
      toast.success("Deleted voice agent");
    } catch (err) {
      const detail =
        err instanceof Error && err.message.trim().length > 0
          ? err.message.trim()
          : "Failed to delete voice agent.";
      toast.error(detail);
      throw err instanceof Error ? err : new Error(detail);
    }
  };

  const handleJoinAgentFromRoster = useCallback(
    async (agent: VoiceAgentSlot) => {
      const liveSnap = engineRef.current?.getSnapshot();
      const currentJoined = liveSnap
        ? latestContextRef.current.agents.filter((a) => isAgentActiveInRoom(liveSnap.agents[a.id]?.state))
        : latestContextRef.current.joinedAgents;
      if (currentJoined.some((a) => a.id === agent.id) || joiningAgentIdsRef.current.has(agent.id)) {
        return;
      }
      const plan = computeNextRoomJoinPlan({
        agent,
        joinedAgents: currentJoined,
        allAgents: latestContextRef.current.agents,
        pendingJoinIds: joiningAgentIdsRef.current,
      });
      const attemptToken = beginPendingJoin(
        joiningAgentIdsRef.current,
        agent.id,
        () => ++nextJoinAttemptTokenRef.current,
      );
      try {
        if (plan.isStartingNewCall) {
          setMuted(false);
          setMutedSpeechAlert(false);
          latestContextRef.current.muted = false;
          engineRef.current?.setMuted(false);
        }

        engineRef.current?.setRoomMode(plan.nextMode);
        await joinAgent(agent, {
          roomModeOverride: plan.nextMode,
          callAgentsOverride: plan.nextCallAgents,
          mutedOverride: plan.isStartingNewCall ? false : undefined,
        });
      } finally {
        finishPendingJoin(joiningAgentIdsRef.current, agent.id, attemptToken);
      }
    },
    [joinAgent],
  );

  const handleToggleMute = () => {
    const next = !muted;
    setMuted(next);
    latestContextRef.current.muted = next;
    if (!next) setMutedSpeechAlert(false);
    engineRef.current?.setMuted(next);
  };

  const applyMicModeSwap = useCallback(
    (next: MicMode) => {
      updatePanelPrefs({ micMode: next });
      setPttActive(false);
      setMutedSpeechAlert(false);
      engineRef.current?.setMicMode(next);
      if (next === "open") {
        setMuted(false);
        latestContextRef.current.muted = false;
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

  const handleVoiceChatSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const text = voiceChatText.trim();
    if (!text) return;
    setTranscript((prev) => [
      ...prev,
      {
        id: makeId("user"),
        role: "user",
        text,
        createdAt: new Date().toISOString(),
      },
    ]);
    engineRef.current?.sendUserTextMessage(text, focusedAgent?.id);
    setVoiceChatText("");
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

  const captionAgent = useMemo(
    () => (liveCaption?.agentId ? agents.find((a) => a.id === liveCaption.agentId) ?? null : null),
    [agents, liveCaption?.agentId],
  );
  const captionProvider = liveCaption?.provider ?? captionAgent?.provider;
  const captionPalette = useMemo(
    () => paletteById(liveCaption?.paletteId ?? captionAgent?.paletteId ?? focusedAgent?.paletteId),
    [liveCaption?.paletteId, captionAgent?.paletteId, focusedAgent?.paletteId],
  );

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
            <>
              <option value="" className="bg-zinc-900">
                No T3 thread linked
              </option>
              {threads.map((th) => {
                const showEnvPrefix = effectiveEnvId === "all" && th.environmentName;
                const label = showEnvPrefix ? `[${th.environmentName}] ${th.title}` : th.title;
                return (
                  <option key={`${th.environmentId ?? ""}:${th.id}`} value={th.id} className="bg-zinc-900">
                    {label}
                  </option>
                );
              })}
            </>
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
            onRemoveAgent={handleLeaveAgentById}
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

            {/* Live connecting / cold-start progress sub-label (wraps cleanly, never overflows) */}
            {connectingAgents.length > 0 ? (
              <div
                data-slot="voice-connecting-status"
                role="status"
                aria-live="polite"
                className="flex w-full max-w-md min-w-0 flex-col gap-1 rounded-xl border border-white/12 bg-zinc-950/78 px-3 py-2 text-xs text-zinc-200 shadow-lg backdrop-blur-xl"
              >
                {connectingAgents.map((agent) => {
                  const snap = roomSnapshot.agents[agent.id];
                  const elapsedText =
                    snap?.connectStartedAt !== undefined
                      ? formatConnectingElapsed(
                          Math.max(0, (Math.max(connectClockMs, snap.connectStartedAt) - snap.connectStartedAt) / 1000),
                        )
                      : null;
                  const etaText = !connectStatusIncludesEta(snap?.connectStatus)
                    ? formatConnectingEta(snap?.connectEtaSeconds)
                    : null;
                  const statusMessage =
                    [snap?.connectStatus, etaText].filter(Boolean).join(" · ") ||
                    (snap?.state === "reconnecting" ? "Reconnecting…" : "Establishing connection…");
                  return (
                    <div
                      key={agent.id}
                      className="flex min-w-0 items-baseline justify-between gap-2"
                    >
                      <span className="min-w-0 flex-1 leading-snug break-words text-zinc-200">
                        {connectingAgents.length > 1 ? (
                          <span className="font-medium text-zinc-100">{agent.name}: </span>
                        ) : null}
                        {statusMessage}
                      </span>
                      {elapsedText ? (
                        <span
                          data-slot="voice-connecting-elapsed"
                          className="shrink-0 font-mono text-[11px] tabular-nums text-zinc-400"
                        >
                          {elapsedText}
                        </span>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            ) : null}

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
                className="pointer-events-auto w-full max-h-44 overflow-y-auto border-0 bg-transparent px-1 py-1 text-left text-[15px] leading-relaxed font-medium break-words text-white shadow-none [text-shadow:0_1px_10px_rgba(0,0,0,0.92),0_1px_2px_rgba(0,0,0,0.95)] sm:max-h-48 sm:px-2 sm:py-1.5 sm:text-base md:max-h-56 md:text-[17px] lg:max-h-64"
              >
                {liveCaption.speaker ? (
                  <div
                    data-slot="voice-caption-speaker"
                    data-speaker-id={liveCaption.speakerId ?? undefined}
                    className="mb-1 inline-flex items-center gap-2 text-xs font-semibold text-white/95"
                  >
                    {captionProvider ? (
                      <span
                        data-slot="voice-caption-provider-icon"
                        className="flex size-5 shrink-0 items-center justify-center rounded-full bg-zinc-950/70"
                        style={{ boxShadow: `0 0 10px ${captionPalette.glow}` }}
                      >
                        <ProviderIcon provider={captionProvider} bare size={13} />
                      </span>
                    ) : (
                      <Mic
                        className="size-3.5 shrink-0 text-emerald-300"
                        style={liveCaption.speakerColor ? { color: liveCaption.speakerColor } : undefined}
                        aria-hidden
                      />
                    )}
                    <span
                      className="tracking-tight text-white"
                      style={!captionProvider && liveCaption.speakerColor ? { color: liveCaption.speakerColor } : undefined}
                    >
                      {liveCaption.speaker}
                    </span>
                    {liveCaption.isSpeaking ? (
                      <span
                        aria-hidden
                        className="size-2 shrink-0 animate-pulse rounded-full"
                        style={{
                          backgroundColor: captionPalette.primary,
                          boxShadow: `0 0 8px ${captionPalette.glow}`,
                        }}
                      />
                    ) : null}
                  </div>
                ) : null}
                <p className="leading-relaxed text-white">
                  {captionHighlight.spoken ? (
                    <span data-slot="voice-caption-spoken" className="text-white transition-colors">
                      {captionHighlight.spoken}
                    </span>
                  ) : null}
                  {captionHighlight.active ? (
                    <span
                      ref={activeCaptionSpanRef}
                      data-slot="voice-caption-active"
                      className="text-white transition-colors"
                    >
                      {captionHighlight.active}
                    </span>
                  ) : null}
                  {captionHighlight.upcoming ? (
                    <span data-slot="voice-caption-upcoming" className="text-zinc-400 transition-colors">
                      {captionHighlight.upcoming}
                    </span>
                  ) : null}
                </p>
              </div>
            ) : (
              <p className="text-center text-xs text-zinc-300/80">
                {isAnyConnected
                  ? micMode === "ptt"
                    ? "Hold Space or Push to Talk to speak. Click an orb or open the room roster to manage agents."
                    : joinedAgents.length > 1
                      ? "Group room active. Speak naturally or click any orb to manage."
                      : "Room active. Speak naturally or open Agents to add or remove agents."
                  : "Press Add to tick agents and connect them to the voice room"}
              </p>
            )}
          </div>
        </div>

        {/* Bottom floating control dock with static bottom-centre Mic control */}
        <footer className="relative z-10 flex w-full max-w-full shrink-0 flex-col items-center gap-2 px-3 pt-1 pb-[max(1rem,env(safe-area-inset-bottom))] sm:gap-3 sm:px-4">
          {/* Primary floating glass control dock with static bottom-centre Mic control */}
          <div
            data-slot="voice-control-dock"
            className="@container grid w-full max-w-2xl grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-1 rounded-2xl border border-white/12 bg-zinc-950/80 p-1.5 shadow-2xl backdrop-blur-2xl @[540px]:gap-3 @[540px]:px-3 @[540px]:py-2"
          >
            {/* Left group: End Call while active */}
            <div className="flex min-w-0 items-center justify-self-start">
              {isAnyConnected ? (
                <button
                  type="button"
                  data-slot="voice-end-call-button"
                  aria-label="End Call"
                  onClick={handleEndCall}
                  className="inline-flex h-9 items-center gap-1 rounded-xl bg-red-500 px-2.5 text-[11px] font-semibold whitespace-nowrap text-white shadow-lg transition hover:bg-red-400 @[540px]:h-10 @[540px]:gap-2 @[540px]:px-4 @[540px]:text-sm"
                >
                  <PhoneOff className="size-3.5 shrink-0 @[540px]:size-4" aria-hidden />
                  <span className="@[540px]:hidden">End</span>
                  <span className="hidden @[540px]:inline">End Call</span>
                </button>
              ) : null}
            </div>

            {/* Static dead-centre single circular Mic control (hold + drag up to swap PTT <-> Open Mic) */}
            <div
              data-slot="voice-mic-control"
              className="relative flex items-center justify-center justify-self-center"
            >
              {roomSnapshot.raisedHand && !micHolding ? (
                <div
                  data-slot="voice-raised-hand-pill"
                  role="status"
                  aria-live="polite"
                  className="absolute bottom-full left-1/2 z-30 mb-2.5 flex -translate-x-1/2 items-center gap-2 rounded-full border border-sky-400/45 bg-zinc-950/92 px-3 py-1 text-xs text-sky-100 shadow-xl backdrop-blur-xl"
                >
                  <Hand className="size-3.5 shrink-0 text-sky-300" aria-hidden />
                  <span className="max-w-[220px] truncate">
                    {roomSnapshot.raisedHand.agentName}: {roomSnapshot.raisedHand.reason}
                  </span>
                  <button
                    type="button"
                    onClick={() => engineRef.current?.acceptRaisedHand()}
                    className="rounded-full bg-sky-500/25 px-2 py-0.5 text-[11px] font-medium text-sky-100 transition hover:bg-sky-500/40"
                  >
                    Let speak
                  </button>
                  <button
                    type="button"
                    onClick={() => engineRef.current?.dismissRaisedHand(true)}
                    className="rounded-full px-1.5 py-0.5 text-[11px] text-zinc-400 transition hover:bg-white/10 hover:text-zinc-100"
                  >
                    Dismiss
                  </button>
                </div>
              ) : null}

              {mutedSpeechAlert && muted && micMode === "open" && isAnyConnected && !micHolding ? (
                <button
                  type="button"
                  data-slot="voice-muted-speech-pill"
                  role="status"
                  aria-live="polite"
                  onClick={() => {
                    setMuted(false);
                    setMutedSpeechAlert(false);
                    latestContextRef.current.muted = false;
                    engineRef.current?.setMuted(false);
                  }}
                  className="absolute bottom-full left-1/2 z-30 mb-2.5 inline-flex -translate-x-1/2 items-center gap-1.5 rounded-full border border-amber-400/50 bg-zinc-950/92 px-3 py-1 text-xs font-medium whitespace-nowrap text-amber-100 shadow-xl backdrop-blur-xl transition hover:border-amber-300/80 hover:bg-amber-500/25"
                >
                  <MicOff className="size-3.5 shrink-0 text-amber-300" aria-hidden />
                  <span>Mic is muted — tap to unmute</span>
                </button>
              ) : null}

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

            {/* Right group: single Add/Remove room roster trigger + optional Interrupt */}
            <div className="flex min-w-0 items-center gap-1 justify-self-end @[620px]:gap-1.5">
              <button
                type="button"
                data-slot="voice-room-add-button"
                aria-label="Add or remove agents in room"
                title="Add or remove agents in room"
                onClick={() => setCallModalOpen(true)}
                className={cn(
                  "inline-flex h-9 items-center justify-center gap-1 rounded-xl text-[11px] font-semibold whitespace-nowrap transition @[540px]:h-10",
                  isAnyConnected
                    ? "w-9 border border-white/18 bg-white/10 text-zinc-100 hover:border-white/35 hover:bg-white/18 hover:text-white @[540px]:w-auto @[540px]:gap-1.5 @[540px]:px-3 @[540px]:text-xs @[620px]:px-3.5"
                    : "bg-emerald-500 px-3 text-zinc-950 shadow-lg hover:bg-emerald-400 @[540px]:gap-1.5 @[540px]:px-4 @[540px]:text-sm",
                )}
              >
                {isAnyConnected ? (
                  <>
                    <Users className="size-4 shrink-0" aria-hidden />
                    <span className="hidden @[540px]:inline">Agents</span>
                  </>
                ) : (
                  <>
                    <Plus className="size-4 shrink-0" aria-hidden />
                    <span>Add</span>
                  </>
                )}
              </button>

              {isSomeoneBusy ? (
                <button
                  type="button"
                  onClick={() => engineRef.current?.interruptAll()}
                  aria-label="Interrupt speaking agents"
                  className="inline-flex h-9 w-9 items-center justify-center gap-1.5 rounded-xl border border-amber-400/35 bg-amber-500/15 text-xs font-medium whitespace-nowrap text-amber-100 transition hover:bg-amber-500/25 @[540px]:h-10 @[540px]:w-10 @[680px]:w-auto @[680px]:px-3"
                >
                  <Hand className="size-3.5 shrink-0" aria-hidden />
                  <span className="hidden @[680px]:inline">Interrupt</span>
                </button>
              ) : null}

              <button
                type="button"
                data-slot="voice-debug-toggle"
                onClick={toggleDebug}
                aria-label="Toggle live voice debug"
                aria-pressed={debugOpen}
                title="Live voice debug (Shift+D)"
                className={cn(
                  "inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border text-xs transition @[540px]:h-10 @[540px]:w-10",
                  debugOpen
                    ? "border-sky-400/50 bg-sky-500/20 text-sky-100"
                    : "border-white/12 bg-white/6 text-zinc-300 hover:border-white/30 hover:bg-white/12 hover:text-white",
                )}
              >
                <Bug className="size-4 shrink-0" aria-hidden />
              </button>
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

          <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 border-b border-white/10 px-3 py-2.5">
            <div className="flex items-center gap-2 text-xs font-medium text-zinc-100">
              <MessageSquare className="size-3.5 text-zinc-400" aria-hidden />
              <span>Voice chat</span>
              <span className="rounded-full bg-white/10 px-1.5 py-0.5 text-[10px] text-zinc-300">
                {transcript.length}
              </span>
            </div>
            <div className="flex items-center gap-1">
              {transcript.length > 0 ? (
                <button
                  type="button"
                  onClick={() => {
                    setTranscript([]);
                    void engineRef.current?.clearRoomHistory();
                  }}
                  aria-label="Clear room history"
                  className="rounded-lg px-2 py-1 text-[11px] text-zinc-400 transition hover:bg-white/10 hover:text-zinc-100"
                >
                  Clear
                </button>
              ) : null}
              <button
                type="button"
                onClick={() => updatePanelPrefs({ voicePanelOpen: false })}
                aria-label="Close voice chat panel"
                className="inline-flex items-center rounded-lg p-1.5 text-zinc-400 transition hover:bg-white/12 hover:text-white"
              >
                <PanelRightClose className="size-4" aria-hidden />
              </button>
            </div>
          </div>

          <div className="border-b border-white/10 px-2.5 py-1.5">{renderChatToolbar()}</div>

          <div className={cn("flex-1 p-3", archivesOpen ? "flex min-h-0 flex-col overflow-hidden" : "overflow-y-auto")}>
            {archivesOpen ? renderArchivesPanel() : (
            <VoiceChatFeed
              items={transcript}
              canSendToT3={Boolean(t3Configured && effectiveThreadId)}
              sendingToT3={sendingToT3}
              fallbackAgentName={focusedAgent?.name}
              onSendToT3={(text, agentName) => postToT3Thread(text, agentName)}
              onA2UIAction={(agentId, action: A2UIActionPayload) => {
                engineRef.current?.sendUserActionToAgent(agentId, action);
              }}
            />
            )}
          </div>

          <form onSubmit={handleVoiceChatSubmit} hidden={archivesOpen} className="border-t border-white/10 p-3">
            <div className="flex items-center gap-2">
              <input
                type="text"
                value={voiceChatText}
                onChange={(e) => setVoiceChatText(e.target.value)}
                placeholder={
                  isAnyConnected ? "Message voice agents..." : "Type a message into voice chat..."
                }
                aria-label="Message voice room"
                className="h-9 min-w-0 flex-1 rounded-xl border border-white/12 bg-white/6 px-3 text-xs text-zinc-100 placeholder:text-zinc-500 outline-none focus:border-white/30"
              />
              <button
                type="submit"
                disabled={!voiceChatText.trim()}
                aria-label="Send message to voice room"
                className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-white text-zinc-950 transition hover:bg-zinc-200 disabled:opacity-40"
              >
                <Send className="size-3.5" aria-hidden />
              </button>
            </div>
          </form>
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

      {/* Desktop live debug drawer (>= md). Phones use the "Debug" tab of the full-screen drawer below. */}
      {debugOpen ? (
        <aside
          data-slot="voice-debug-panel"
          className="fixed top-0 right-0 bottom-0 z-40 hidden w-[min(420px,100vw)] flex-col border-l border-white/10 bg-zinc-950/95 shadow-2xl backdrop-blur-2xl md:flex"
        >
          <VoiceDebugDrawer engine={debugEngine} onClose={() => updatePanelPrefs({ debugOpen: false })} />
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
              <button
                type="button"
                onClick={() => updatePanelPrefs({ drawerTab: "debug", debugOpen: true })}
                className={cn(
                  "rounded-md px-2.5 py-1.5 font-medium transition",
                  drawerTab === "debug" ? "bg-white/15 text-white" : "text-zinc-400 hover:text-zinc-200",
                )}
              >
                Debug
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
          {t3Configured && drawerTab !== "debug" ? (
            <div className="border-b border-white/10 px-4 py-3">
              <p className="mb-2 text-[11px] font-medium tracking-wide text-zinc-400 uppercase">Linked T3 thread</p>
              {renderT3Selectors(false)}
            </div>
          ) : null}

          {drawerTab === "debug" ? (
            <VoiceDebugDrawer engine={debugEngine} className="pb-[env(safe-area-inset-bottom)]" />
          ) : null}

          {drawerTab === "voice" ? (
            <div className="border-b border-white/10 px-3 py-1.5">{renderChatToolbar()}</div>
          ) : null}

          <div
            className={cn(
              "flex-1 p-4",
              drawerTab === "debug" && "hidden",
              drawerTab === "voice" && archivesOpen
                ? "flex min-h-0 flex-col overflow-hidden"
                : "space-y-2.5 overflow-y-auto",
            )}
          >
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
            {drawerTab === "voice" && archivesOpen ? (
              renderArchivesPanel()
            ) : drawerTab === "voice" ? (
              <VoiceChatFeed
                items={transcript}
                canSendToT3={Boolean(t3Configured && effectiveThreadId)}
                sendingToT3={sendingToT3}
                fallbackAgentName={focusedAgent?.name}
                onSendToT3={(text, agentName) => postToT3Thread(text, agentName)}
                onA2UIAction={(agentId, action: A2UIActionPayload) => {
                  engineRef.current?.sendUserActionToAgent(agentId, action);
                }}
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

          {/* Voice room composer (voice tab) or T3 thread composer (t3 tab) with safe bottom padding on mobile */}
          {drawerTab === "debug" || (drawerTab === "voice" && archivesOpen) ? null : drawerTab === "voice" ? (
            <form
              onSubmit={handleVoiceChatSubmit}
              className="border-t border-white/10 p-3 pb-[calc(0.75rem+env(safe-area-inset-bottom))]"
            >
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  value={voiceChatText}
                  onChange={(e) => setVoiceChatText(e.target.value)}
                  placeholder={
                    isAnyConnected ? "Message voice agents..." : "Type a message into voice chat..."
                  }
                  aria-label="Message voice room"
                  className="h-10 min-w-0 flex-1 rounded-xl border border-white/12 bg-white/6 px-3 text-xs text-zinc-100 placeholder:text-zinc-500 outline-none focus:border-white/30"
                />
                <button
                  type="submit"
                  disabled={!voiceChatText.trim()}
                  aria-label="Send message to voice room"
                  className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-white text-zinc-950 transition hover:bg-zinc-200 disabled:opacity-40"
                >
                  <Send className="size-3.5" aria-hidden />
                </button>
              </div>
            </form>
          ) : (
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
          )}
        </aside>
      ) : null}

      <VoiceCallModal
        open={callModalOpen}
        onOpenChange={setCallModalOpen}
        agents={agents}
        inCallAgentIds={joinedAgents.map((a) => a.id)}
        agentSnapshots={roomSnapshot.agents}
        providers={providers}
        codexVoices={codexVoices}
        apps={gatewayApps}
        onSaveNewAgent={handleSaveNewAgent}
        onUpdateAgent={handleUpdateAgent}
        onDeleteAgent={handleDeleteAgent}
        onJoinAgent={handleJoinAgentFromRoster}
        onLeaveAgent={handleLeaveAgentById}
        interjectionsEnabled={roomSnapshot.interjectionsEnabled ?? true}
        onToggleInterjections={(enabled) => engineRef.current?.setInterjectionsEnabled(enabled)}
      />
    </div>
  );
}
