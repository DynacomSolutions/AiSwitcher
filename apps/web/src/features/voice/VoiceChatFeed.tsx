import { MessageSquare, Send, Terminal } from "lucide-react";

import { ProviderIcon } from "@/components/provider-icon";
import type { VoiceProviderId } from "@/types/api";
import { defaultPaletteForProvider, paletteById, shortModelName, type VoiceTranscriptItem } from "./model";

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
  if (items.length === 0) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 text-center text-xs text-zinc-500">
        <MessageSquare className="size-6 opacity-40" aria-hidden />
        <p>Live multi-agent voice turns appear here.</p>
      </div>
    );
  }

  return (
    <div data-slot="voice-chat-feed" className="flex flex-col gap-3">
      {items.map((item) => {
        const time = formatMessageTime(item.createdAt);

        // 1. Room / system events: compact centred muted pill, never a message bubble
        if (item.role === "system") {
          return (
            <div key={item.id} data-chat-role="system" className="flex justify-center py-0.5">
              <span className="inline-flex max-w-[92%] items-center gap-1.5 rounded-full border border-white/8 bg-white/[0.03] px-3 py-1 text-center text-[11px] leading-snug text-zinc-400">
                <span>{item.text}</span>
                {time ? <span className="shrink-0 text-[10px] text-zinc-500">{time}</span> : null}
              </span>
            </div>
          );
        }

        // 2. User messages ("You"): right-aligned chat bubble with distinct accent tint + timestamp
        if (item.role === "user") {
          return (
            <div key={item.id} data-chat-role="user" className="flex flex-col items-end">
              <div className="max-w-[85%] rounded-2xl rounded-br-md border border-sky-400/30 bg-sky-500/18 px-3 py-2 text-xs leading-relaxed text-zinc-50 shadow-sm">
                <div className="mb-1 flex items-center justify-end gap-2">
                  <span className="font-semibold text-sky-200">You</span>
                  {time ? <span className="text-[10px] text-sky-200/70">{time}</span> : null}
                </div>
                <p className="whitespace-pre-wrap break-words">{item.text}</p>
                {canSendToT3 && !item.sentToT3 ? (
                  <div className="mt-1.5 flex justify-end">
                    <button
                      type="button"
                      disabled={sendingToT3}
                      onClick={() => onSendToT3(item.text, fallbackAgentName)}
                      className="inline-flex items-center gap-1 rounded-md border border-sky-300/25 bg-sky-400/10 px-1.5 py-0.5 text-[10px] text-sky-100 transition hover:bg-sky-400/20"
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

        // 3. T3 sync updates injected into the voice feed
        if (item.role === "t3") {
          return (
            <div key={item.id} data-chat-role="t3" className="flex flex-col items-start">
              <div className="max-w-[88%] rounded-2xl rounded-bl-md border border-indigo-400/30 bg-indigo-950/45 px-3 py-2 text-xs leading-relaxed text-indigo-100">
                <div className="mb-1 flex items-center gap-1.5">
                  <span className="inline-flex size-5 shrink-0 items-center justify-center rounded-full border border-indigo-400/35 bg-indigo-500/20 text-indigo-200">
                    <Terminal className="size-3" aria-hidden />
                  </span>
                  <span className="font-semibold text-indigo-100">{item.agentName ?? "T3 Thread"}</span>
                  <span className="rounded-full bg-indigo-400/15 px-1.5 py-0.5 text-[10px] font-medium text-indigo-200">
                    T3
                  </span>
                  {time ? <span className="ml-auto text-[10px] text-indigo-300/70">{time}</span> : null}
                </div>
                <p className="whitespace-pre-wrap break-words">{item.text}</p>
              </div>
            </div>
          );
        }

        // 4. Agent messages: left-aligned provider-tinted bubble with logo badge, name, and provider/model chip
        const palette = paletteById(
          item.paletteId ?? (item.provider ? defaultPaletteForProvider(item.provider) : undefined),
        );
        const [r, g, b] = palette.rgb;
        const providerBadge = shortProviderLabel(item.provider);
        const modelChip = item.model ? shortModelName(item.model) : null;

        return (
          <div key={item.id} data-chat-role="assistant" data-provider={item.provider ?? "unknown"} className="flex flex-col items-start">
            <div
              className="max-w-[88%] rounded-2xl rounded-bl-md border px-3 py-2 text-xs leading-relaxed text-zinc-100"
              style={{
                borderColor: `rgba(${r}, ${g}, ${b}, 0.34)`,
                backgroundColor: `rgba(${r}, ${g}, ${b}, 0.09)`,
              }}
            >
              <div className="mb-1.5 flex flex-wrap items-center gap-1.5">
                <span
                  className="inline-flex size-5 shrink-0 items-center justify-center rounded-full border"
                  style={{
                    borderColor: `rgba(${r}, ${g}, ${b}, 0.45)`,
                    backgroundColor: `rgba(${r}, ${g}, ${b}, 0.16)`,
                  }}
                >
                  <ProviderIcon provider={item.provider ?? "openai"} size={11} />
                </span>
                <span className="font-semibold text-zinc-100">{item.agentName ?? "Voice Agent"}</span>
                {providerBadge || modelChip ? (
                  <span
                    className="rounded-full border px-1.5 py-0.5 text-[10px] font-medium text-zinc-200"
                    style={{
                      borderColor: `rgba(${r}, ${g}, ${b}, 0.28)`,
                      backgroundColor: `rgba(${r}, ${g}, ${b}, 0.12)`,
                    }}
                  >
                    {providerBadge && modelChip
                      ? `${providerBadge} · ${modelChip}`
                      : modelChip ?? providerBadge}
                  </span>
                ) : null}
                {time ? <span className="ml-auto text-[10px] text-zinc-400">{time}</span> : null}
              </div>
              <p className="whitespace-pre-wrap break-words text-zinc-100/95">{item.text}</p>
              {canSendToT3 && !item.sentToT3 ? (
                <div className="mt-1.5 flex justify-end">
                  <button
                    type="button"
                    disabled={sendingToT3}
                    onClick={() => onSendToT3(item.text, item.agentName ?? fallbackAgentName)}
                    className="inline-flex items-center gap-1 rounded-md border border-white/12 bg-white/6 px-1.5 py-0.5 text-[10px] text-zinc-200 transition hover:bg-white/15 hover:text-white"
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
