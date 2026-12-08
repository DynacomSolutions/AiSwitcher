import { useEffect, useRef } from "react";
import { MessageSquare, Send, Terminal } from "lucide-react";

import { ProviderIcon } from "@/components/provider-icon";
import type { VoiceProviderId } from "@/types/api";
import {
  AUTO_SCROLL_THRESHOLD_PX,
  defaultPaletteForProvider,
  isNearFeedBottom,
  paletteById,
  shortModelName,
  type VoiceTranscriptItem,
} from "./model";

export { AUTO_SCROLL_THRESHOLD_PX, isNearFeedBottom };

export interface VoiceChatFeedProps {
  items: readonly VoiceTranscriptItem[];
  canSendToT3: boolean;
  sendingToT3: boolean;
  fallbackAgentName?: string;
  onSendToT3: (text: string, agentName?: string) => void;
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
  return null;
}

export function VoiceChatFeed({
  items,
  canSendToT3,
  sendingToT3,
  fallbackAgentName,
  onSendToT3,
}: VoiceChatFeedProps) {
  const feedRef = useRef<HTMLDivElement | null>(null);
  const stickToBottomRef = useRef(true);
  const lastItem = items.length > 0 ? items[items.length - 1] : null;
  const lastItemId = lastItem?.id ?? "";
  const lastItemText = lastItem?.text ?? "";

  // Track whether the user manually scrolled up (>80 px from bottom) on the scrollable parent container.
  useEffect(() => {
    const parent = feedRef.current?.parentElement;
    if (!parent) return;
    const onScroll = () => {
      stickToBottomRef.current = isNearFeedBottom(
        {
          scrollHeight: parent.scrollHeight,
          scrollTop: parent.scrollTop,
          clientHeight: parent.clientHeight,
        },
        AUTO_SCROLL_THRESHOLD_PX,
      );
    };
    parent.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      parent.removeEventListener("scroll", onScroll);
    };
  }, [items.length === 0]);

  // Smoothly auto-scroll to the bottom on new messages or live streaming text deltas unless scrolled up.
  useEffect(() => {
    if (!stickToBottomRef.current) return;
    const parent = feedRef.current?.parentElement;
    if (!parent) return;
    if (typeof parent.scrollTo === "function") {
      parent.scrollTo({ top: parent.scrollHeight, behavior: "smooth" });
    } else {
      parent.scrollTop = parent.scrollHeight;
    }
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

        // 2. User messages ("You"): right-aligned plain text, no bubble background, no border
        if (item.role === "user") {
          return (
            <div key={item.id} data-chat-role="user" className="group flex flex-col items-end py-0.5">
              <div className="max-w-[88%] text-right text-xs leading-snug text-zinc-100">
                <div className="mb-0.5 flex items-center justify-end gap-1.5">
                  <span className="text-[11px] font-medium text-zinc-400">You</span>
                  {time ? <span className="text-[10px] text-zinc-500">{time}</span> : null}
                </div>
                <p className="whitespace-pre-wrap break-words text-zinc-100">{item.text}</p>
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
              <p className="whitespace-pre-wrap break-words text-zinc-100/95">{item.text}</p>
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
    </div>
  );
}
