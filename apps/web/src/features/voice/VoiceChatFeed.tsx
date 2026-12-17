import { useEffect, useRef, useState } from "react";
import { ArrowDown, ChevronRight, MessageSquare, Send, Terminal } from "lucide-react";

import { ProviderIcon } from "@/components/provider-icon";
import type { VoiceProviderId } from "@/types/api";
import { A2UISurfaceView, type A2UIActionPayload } from "./A2UISurface";
import { splitTextWithLinks } from "./a2ui";
import {
  AUTO_SCROLL_THRESHOLD_PX,
  CHAT_FEED_PIN_THRESHOLD_PX,
  createFeedAutoScrollController,
  defaultPaletteForProvider,
  isFeedScrollable,
  isInterruptedTranscriptItem,
  isNearFeedBottom,
  paletteById,
  shortModelName,
  type VoiceTranscriptItem,
} from "./model";

export {
  AUTO_SCROLL_THRESHOLD_PX,
  CHAT_FEED_PIN_THRESHOLD_PX,
  createFeedAutoScrollController,
  isInterruptedTranscriptItem,
  isNearFeedBottom,
};

export interface VoiceChatFeedProps {
  items: readonly VoiceTranscriptItem[];
  canSendToT3: boolean;
  sendingToT3: boolean;
  fallbackAgentName?: string;
  onSendToT3: (text: string, agentName?: string) => void;
  onA2UIAction?: (agentId: string | undefined, action: A2UIActionPayload) => void;
}

function formatMessageTime(iso: string): string {
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return "";
  return dt.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function shortProviderLabel(provider?: VoiceProviderId): string | null {
  if (provider === "grok") return "Grok";
  if (provider === "gemini") return "Gemini";
  if (provider === "codex") return "Codex";
  if (provider === "claude") return "Claude";
  if (provider === "personaplex") return "PersonaPlex";
  return null;
}

function LinkedMessageText({ text }: { text: string }) {
  const segments = splitTextWithLinks(text);
  return (
    <>
      {segments.map((segment, idx) =>
        segment.type === "link" ? (
          <a
            key={`link-${idx}`}
            href={segment.href}
            target="_blank"
            rel="noopener noreferrer"
            className="break-all text-sky-300 underline decoration-sky-400/60 underline-offset-2 transition hover:text-sky-200"
          >
            {segment.value}
          </a>
        ) : (
          <span key={`text-${idx}`}>{segment.value}</span>
        ),
      )}
    </>
  );
}

export function VoiceChatFeed({
  items,
  canSendToT3,
  sendingToT3,
  fallbackAgentName,
  onSendToT3,
  onA2UIAction,
}: VoiceChatFeedProps) {
  const feedRef = useRef<HTMLDivElement | null>(null);
  const scrollControllerRef = useRef(createFeedAutoScrollController(CHAT_FEED_PIN_THRESHOLD_PX));
  const [isPinnedToBottom, setIsPinnedToBottom] = useState(true);
  const [expandedInterrupted, setExpandedInterrupted] = useState<Record<string, boolean>>({});
  const isEmpty = items.length === 0;
  const lastItem = items.length > 0 ? items[items.length - 1] : null;
  const lastItemId = lastItem?.id ?? "";
  const lastItemText = lastItem?.text ?? "";

  const toggleInterrupted = (id: string) => {
    setExpandedInterrupted((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const handleJumpToLatest = () => {
    const controller = scrollControllerRef.current;
    controller.startJumpToLatest();
    setIsPinnedToBottom(true);
    const parent = feedRef.current?.parentElement;
    if (!parent) return;
    if (typeof parent.scrollTo === "function") {
      parent.scrollTo({ top: parent.scrollHeight, behavior: "smooth" });
    } else {
      parent.scrollTop = parent.scrollHeight;
    }
    controller.noteProgrammaticScroll(parent.scrollTop);
  };

  // Track user scroll position and upward scroll intent on the scrollable parent container.
  useEffect(() => {
    const controller = scrollControllerRef.current;
    if (isEmpty) {
      controller.reset();
      setIsPinnedToBottom(true);
      return;
    }
    const parent = feedRef.current?.parentElement;
    if (!parent) return;
    controller.noteProgrammaticScroll(parent.scrollTop);

    const syncPinnedState = (nextPinned: boolean) => {
      setIsPinnedToBottom((prev) => (prev === nextPinned ? prev : nextPinned));
    };

    const onScroll = () => {
      const nextPinned = controller.onScroll({
        scrollHeight: parent.scrollHeight,
        scrollTop: parent.scrollTop,
        clientHeight: parent.clientHeight,
      });
      syncPinnedState(nextPinned);
    };
    const onWheel = (event: WheelEvent) => {
      const nextPinned = controller.onWheel(event.deltaY, isFeedScrollable(parent));
      syncPinnedState(nextPinned);
    };
    const onTouchStart = (event: TouchEvent) => {
      const touch = event.touches[0];
      if (touch) controller.onTouchStart(touch.clientY);
    };
    const onTouchMove = (event: TouchEvent) => {
      const touch = event.touches[0];
      if (!touch) return;
      const nextPinned = controller.onTouchMove(touch.clientY, isFeedScrollable(parent));
      syncPinnedState(nextPinned);
    };
    const onTouchEnd = () => {
      controller.onTouchEnd();
    };

    parent.addEventListener("scroll", onScroll, { passive: true });
    parent.addEventListener("wheel", onWheel, { passive: true });
    parent.addEventListener("touchstart", onTouchStart, { passive: true });
    parent.addEventListener("touchmove", onTouchMove, { passive: true });
    parent.addEventListener("touchend", onTouchEnd, { passive: true });
    parent.addEventListener("touchcancel", onTouchEnd, { passive: true });
    return () => {
      parent.removeEventListener("scroll", onScroll);
      parent.removeEventListener("wheel", onWheel);
      parent.removeEventListener("touchstart", onTouchStart);
      parent.removeEventListener("touchmove", onTouchMove);
      parent.removeEventListener("touchend", onTouchEnd);
      parent.removeEventListener("touchcancel", onTouchEnd);
    };
  }, [isEmpty]);

  // Keep pinned to the bottom on new messages or live streaming deltas unless the user scrolled up.
  useEffect(() => {
    const controller = scrollControllerRef.current;
    if (!controller.shouldAutoScroll()) return;
    const parent = feedRef.current?.parentElement;
    if (!parent) return;
    parent.scrollTop = parent.scrollHeight;
    controller.noteProgrammaticScroll(parent.scrollTop);
  }, [items.length, lastItemId, lastItemText]);

  if (items.length === 0) {
    return (
      <div
        ref={feedRef}
        className="flex h-full flex-col items-center justify-center gap-2 text-center text-xs text-zinc-500"
      >
        <MessageSquare className="size-6 opacity-40" aria-hidden />
        <p>Live multi-agent voice turns appear here.</p>
      </div>
    );
  }

  return (
    <div ref={feedRef} data-slot="voice-chat-feed" className="flex flex-col gap-2">
      {items.map((item) => {
        const time = formatMessageTime(item.createdAt);

        // 1. Room / system events: flat compact centred muted text (no pill chrome or border)
        if (item.role === "system") {
          return (
            <div key={item.id} data-chat-role="system" className="flex justify-center py-0.5">
              <p className="max-w-[92%] text-center text-[11px] leading-snug text-zinc-500">
                <span>{item.text}</span>
                {time ? <span className="ml-1.5 text-[10px] text-zinc-600">{time}</span> : null}
              </p>
            </div>
          );
        }

        // 2. User messages ("You" / "Speaker 2" ...): right-aligned plain text, no bubble background, no border
        if (item.role === "user") {
          const speakerLabel = item.speakerLabel ?? "You";
          const speakerColor = item.speakerColor;
          return (
            <div
              key={item.id}
              data-chat-role="user"
              data-speaker-id={item.speakerId ?? undefined}
              className="group flex flex-col items-end py-0.5"
            >
              <div className="max-w-[88%] text-right text-xs leading-snug text-zinc-100">
                <div className="mb-0.5 flex items-center justify-end gap-1.5">
                  {speakerColor ? (
                    <span
                      aria-hidden
                      data-slot="voice-speaker-dot"
                      className="size-1.5 shrink-0 rounded-full"
                      style={{ backgroundColor: speakerColor }}
                    />
                  ) : null}
                  <span
                    data-slot="voice-speaker-label"
                    className="text-[11px] font-medium text-zinc-400"
                    style={speakerColor ? { color: speakerColor } : undefined}
                  >
                    {speakerLabel}
                  </span>
                  {time ? <span className="text-[10px] text-zinc-500">{time}</span> : null}
                </div>
                <div className="flex items-stretch justify-end gap-2">
                  <p className="whitespace-pre-wrap break-words text-zinc-100">
                    <LinkedMessageText text={item.text} />
                  </p>
                  {speakerColor ? (
                    <span
                      aria-hidden
                      data-slot="voice-speaker-accent"
                      className="w-0.5 shrink-0 rounded-full opacity-80"
                      style={{ backgroundColor: speakerColor }}
                    />
                  ) : null}
                </div>
                {canSendToT3 && !item.sentToT3 ? (
                  <div className="mt-1 flex justify-end opacity-60 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
                    <button
                      type="button"
                      disabled={sendingToT3}
                      onClick={() => onSendToT3(item.text, fallbackAgentName)}
                      className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] text-zinc-400 transition hover:bg-white/10 hover:text-zinc-100"
                    >
                      <Send className="size-2.5" aria-hidden />
                      Send to T3
                    </button>
                  </div>
                ) : null}
              </div>
            </div>
          );
        }

        // 3. T3 sync updates injected into the voice feed (flat, borderless)
        if (item.role === "t3") {
          return (
            <div key={item.id} data-chat-role="t3" className="flex flex-col items-start">
              <div className="max-w-[90%] rounded-xl bg-indigo-500/12 px-2.5 py-1.5 text-xs leading-snug text-indigo-100">
                <div className="mb-1 flex items-center gap-1.5">
                  <Terminal className="h-4 w-4 shrink-0 text-indigo-300" aria-hidden />
                  <span className="font-semibold text-indigo-100">{item.agentName ?? "T3 Thread"}</span>
                  <span className="text-[11px] text-indigo-300/70">· T3</span>
                  {time ? <span className="ml-auto pl-2 text-[10px] text-indigo-300/60">{time}</span> : null}
                </div>
                <p className="whitespace-pre-wrap break-words">{item.text}</p>
              </div>
            </div>
          );
        }

        // 4. Agent messages: flat borderless provider-tinted surface, un-outlined icon, plain muted model text
        const palette = paletteById(
          item.paletteId ?? (item.provider ? defaultPaletteForProvider(item.provider) : undefined),
        );
        const [r, g, b] = palette.rgb;
        const providerBadge = shortProviderLabel(item.provider);
        const modelLabel = item.model ? shortModelName(item.model) : null;
        const metaLabel = modelLabel ?? providerBadge;
        const interrupted = isInterruptedTranscriptItem(item);

        // 4a. Interrupted agent messages: collapsed by default under a flat compact disclosure toggle
        if (interrupted) {
          const isExpanded = Boolean(expandedInterrupted[item.id]);
          const agentDisplayName = item.agentName ?? "Voice Agent";
          return (
            <div
              key={item.id}
              data-chat-role="assistant"
              data-provider={item.provider ?? "unknown"}
              data-interrupted="true"
              className="group flex flex-col items-start"
            >
              <div
                className="max-w-[90%] rounded-xl px-2.5 py-1.5 text-xs leading-snug text-zinc-200 transition-colors"
                style={{
                  backgroundColor: `rgba(${r}, ${g}, ${b}, ${isExpanded ? 0.11 : 0.06})`,
                }}
              >
                <button
                  type="button"
                  data-slot="voice-interrupted-toggle"
                  aria-expanded={isExpanded}
                  onClick={() => toggleInterrupted(item.id)}
                  className="flex w-full items-center gap-1.5 text-left text-[11px] text-zinc-400 transition hover:text-zinc-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/30"
                >
                  <ChevronRight
                    className={`size-3 shrink-0 transition-transform duration-150 ${isExpanded ? "rotate-90 text-zinc-200" : "text-zinc-500"}`}
                    aria-hidden
                  />
                  <ProviderIcon
                    provider={item.provider ?? "openai"}
                    size={14}
                    bare
                    className="h-4 w-4 opacity-80"
                  />
                  <span className="font-medium text-zinc-300">Interrupted</span>
                  <span className="text-zinc-500">·</span>
                  <span className="truncate font-medium text-zinc-300">{agentDisplayName}</span>
                  {time ? <span className="ml-auto shrink-0 pl-2 text-[10px] text-zinc-500">{time}</span> : null}
                </button>
                {isExpanded ? (
                  <div data-slot="voice-interrupted-content" className="mt-1.5">
                    <p data-slot="voice-interrupted-body" className="whitespace-pre-wrap break-words text-zinc-100/90">
                      <LinkedMessageText text={item.text} />
                    </p>
                    {item.uiSurface ? (
                      <A2UISurfaceView
                        surface={item.uiSurface}
                        onAction={onA2UIAction ? (action) => onA2UIAction(item.agentId, action) : undefined}
                      />
                    ) : null}
                    {canSendToT3 && !item.sentToT3 ? (
                      <div className="mt-1 flex justify-end opacity-70 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
                        <button
                          type="button"
                          disabled={sendingToT3}
                          onClick={() => onSendToT3(item.text, item.agentName ?? fallbackAgentName)}
                          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] text-zinc-400 transition hover:bg-white/10 hover:text-zinc-100"
                        >
                          <Send className="size-2.5" aria-hidden />
                          Send to T3
                        </button>
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </div>
            </div>
          );
        }

        return (
          <div
            key={item.id}
            data-chat-role="assistant"
            data-provider={item.provider ?? "unknown"}
            className="group flex flex-col items-start"
          >
            <div
              className="max-w-[90%] rounded-xl px-2.5 py-1.5 text-xs leading-snug text-zinc-100"
              style={{
                backgroundColor: `rgba(${r}, ${g}, ${b}, 0.11)`,
              }}
            >
              <div className="mb-1 flex items-center gap-1.5">
                <ProviderIcon
                  provider={item.provider ?? "openai"}
                  size={18}
                  bare
                  className="h-5 w-5"
                />
                <span className="font-semibold text-zinc-100">{item.agentName ?? "Voice Agent"}</span>
                {metaLabel ? (
                  <span className="text-[11px] text-zinc-400">· {metaLabel}</span>
                ) : null}
                {time ? <span className="ml-auto pl-2 text-[10px] text-zinc-500">{time}</span> : null}
              </div>
              <p className="whitespace-pre-wrap break-words text-zinc-100/95">
                <LinkedMessageText text={item.text} />
              </p>
              {item.uiSurface ? (
                <A2UISurfaceView
                  surface={item.uiSurface}
                  onAction={onA2UIAction ? (action) => onA2UIAction(item.agentId, action) : undefined}
                />
              ) : null}
              {canSendToT3 && !item.sentToT3 ? (
                <div className="mt-1 flex justify-end opacity-60 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
                  <button
                    type="button"
                    disabled={sendingToT3}
                    onClick={() => onSendToT3(item.text, item.agentName ?? fallbackAgentName)}
                    className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] text-zinc-400 transition hover:bg-white/10 hover:text-zinc-100"
                  >
                    <Send className="size-2.5" aria-hidden />
                    Send to T3
                  </button>
                </div>
              ) : null}
            </div>
          </div>
        );
      })}
      {!isPinnedToBottom ? (
        <div className="pointer-events-none sticky bottom-2 z-10 -mt-2 h-0 overflow-visible">
          <div className="absolute inset-x-0 bottom-0 flex justify-center">
            <button
              type="button"
              data-slot="voice-chat-jump-latest"
              onClick={handleJumpToLatest}
              className="pointer-events-auto inline-flex items-center gap-1.5 rounded-full bg-zinc-900/95 px-3 py-1 text-[11px] font-medium text-zinc-100 shadow-lg ring-1 ring-white/18 backdrop-blur-xl transition hover:bg-zinc-800 hover:ring-white/35"
            >
              <ArrowDown className="size-3 shrink-0" aria-hidden />
              <span>Jump to latest</span>
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
