import { useState } from "react";
import { Check, Phone, PhoneOff, Plus, UserPlus, X } from "lucide-react";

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
import { cn } from "@/lib/utils";
import type { VoiceAppSummary, VoiceProviderId, VoiceProviderSpec } from "@/types/api";
import {
  AURA_PALETTES,
  paletteById,
  pickNextPalette,
  providerLabel,
  shortModelName,
  type VoiceAgentSlot,
} from "./model";

export interface VoiceCallModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Saved agents available to select for the call. */
  agents: readonly VoiceAgentSlot[];
  /** IDs of agents already connected in the active call. */
  inCallAgentIds: readonly string[];
  providers: readonly VoiceProviderSpec[];
  codexVoices: readonly string[];
  apps: readonly VoiceAppSummary[];
  /** Called when the user saves a newly created agent inside the modal. */
  onSaveNewAgent: (agent: VoiceAgentSlot) => void;
  /** Called with ONLY the newly selected agents to connect when Start Call / Add to Call is pressed. */
  onConfirmCall: (selectedAgents: VoiceAgentSlot[]) => void;
  /** Optional quick remove for an agent already in the active call. */
  onRemoveFromCall?: (agentId: string) => void;
}

function VoiceCallModalBody({
  onOpenChange,
  agents,
  inCallAgentIds,
  providers,
  codexVoices,
  apps,
  onSaveNewAgent,
  onConfirmCall,
  onRemoveFromCall,
}: Omit<VoiceCallModalProps, "open">) {
  const inCallSet = new Set(inCallAgentIds);
  const isAddingToActiveCall = inCallSet.size > 0;

  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [showNewAgentForm, setShowNewAgentForm] = useState(false);

  const initialProvider = providers[0]?.id ?? "grok";
  const [provider, setProvider] = useState<VoiceProviderId>(initialProvider);
  const spec = providers.find((p) => p.id === provider) ?? providers[0];
  const voicesForProvider =
    provider === "codex" && codexVoices.length > 0 ? codexVoices : spec?.voices ?? [];
  const modelsForProvider = spec?.models ?? [];
  const appsForProvider = apps.filter((a) => a.provider === provider && a.state === "active");

  const [model, setModel] = useState<string>(spec?.defaultModel ?? "");
  const [voice, setVoice] = useState<string>(voicesForProvider[0] ?? spec?.defaultVoice ?? "");
  const [app, setApp] = useState<string>("");
  const [name, setName] = useState<string>("");
  const [paletteId, setPaletteId] = useState<string>(() => pickNextPalette(agents, initialProvider));

  const effectiveModel = modelsForProvider.includes(model)
    ? model
    : spec?.defaultModel ?? modelsForProvider[0] ?? "";
  const effectiveVoice = voicesForProvider.includes(voice)
    ? voice
    : spec?.defaultVoice ?? voicesForProvider[0] ?? "";
  const effectiveApp = appsForProvider.some((a) => a.name === app) ? app : "";

  // Filter out any selected IDs that are already in call or no longer exist
  const validSelectedIds = selectedIds.filter(
    (id) => !inCallSet.has(id) && agents.some((a) => a.id === id),
  );
  const selectedSet = new Set(validSelectedIds);

  const toggleSelect = (id: string) => {
    if (inCallSet.has(id)) return;
    setSelectedIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
  };

  const handleProviderChange = (next: VoiceProviderId) => {
    setProvider(next);
    const nextSpec = providers.find((p) => p.id === next);
    if (nextSpec) {
      setModel(nextSpec.defaultModel);
      const nextVoices =
        next === "codex" && codexVoices.length > 0 ? codexVoices : nextSpec.voices;
      setVoice(nextVoices[0] ?? nextSpec.defaultVoice);
    }
    setApp("");
    setPaletteId(pickNextPalette(agents, next));
  };

  const handleCreateAgent = (e: React.FormEvent) => {
    e.preventDefault();
    const displayName =
      name.trim() ||
      `${provider === "grok" ? "Grok" : provider === "gemini" ? "Gemini" : "Codex"} ${effectiveVoice}`;
    const created: VoiceAgentSlot = {
      id: `agent-${provider}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
      name: displayName,
      provider,
      model: effectiveModel,
      voice: effectiveVoice,
      ...(effectiveApp ? { app: effectiveApp } : {}),
      paletteId,
    };
    onSaveNewAgent(created);
    setSelectedIds((prev) => (prev.includes(created.id) ? prev : [...prev, created.id]));
    setName("");
    setPaletteId(pickNextPalette([...agents, created], provider));
    setShowNewAgentForm(false);
  };

  const handleConfirm = () => {
    const chosen = agents.filter((a) => selectedSet.has(a.id));
    if (chosen.length === 0) return;
    onConfirmCall(chosen);
    onOpenChange(false);
  };

  const totalAfterConfirm = inCallSet.size + validSelectedIds.length;
  const confirmLabel = isAddingToActiveCall
    ? validSelectedIds.length > 0
      ? `Add to Call (${validSelectedIds.length})`
      : "Add to Call"
    : validSelectedIds.length > 1
      ? `Start Call (${validSelectedIds.length})`
      : "Start Call";

  return (
    <DialogContent
      data-slot="voice-call-modal"
      className="flex max-h-[85dvh] flex-col border-white/15 bg-zinc-950/96 text-zinc-100 backdrop-blur-2xl sm:max-w-lg"
    >
      <DialogHeader className="shrink-0">
        <DialogTitle className="text-zinc-50">
          {isAddingToActiveCall ? "Add agents to call" : "Start a voice call"}
        </DialogTitle>
        <DialogDescription className="text-zinc-400">
          {isAddingToActiveCall
            ? "Select additional saved agents or create a new agent to join the live call."
            : "Choose one agent for a 1-on-1 call, or pick multiple agents for a group call."}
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
              onClick={() => setShowNewAgentForm((v) => !v)}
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

          <div
            role="list"
            aria-label="Saved voice agents"
            data-slot="voice-call-agent-list"
            className="space-y-1.5"
          >
            {agents.map((agent) => {
              const pal = paletteById(agent.paletteId);
              const isInCall = inCallSet.has(agent.id);
              const isSelected = isInCall || selectedSet.has(agent.id);

              return (
                <div
                  key={agent.id}
                  role="listitem"
                  data-slot="voice-call-agent-row"
                  data-agent-id={agent.id}
                  data-in-call={isInCall ? "true" : "false"}
                  className={cn(
                    "flex items-center justify-between gap-2 rounded-xl border px-3 py-2.5 transition",
                    isInCall
                      ? "border-emerald-400/35 bg-emerald-500/10 text-zinc-100"
                      : isSelected
                        ? "border-white/40 bg-white/12 text-white"
                        : "border-white/10 bg-white/[0.03] text-zinc-200 hover:border-white/25 hover:bg-white/[0.06]",
                  )}
                >
                  <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-3">
                    <input
                      type="checkbox"
                      checked={isSelected}
                      disabled={isInCall}
                      onChange={() => toggleSelect(agent.id)}
                      aria-label={`Select ${agent.name}`}
                      className="sr-only"
                    />
                    <span
                      aria-hidden
                      className={cn(
                        "flex size-5 shrink-0 items-center justify-center rounded-md border transition",
                        isInCall
                          ? "border-emerald-400/70 bg-emerald-500/30 text-emerald-100"
                          : isSelected
                            ? "border-white bg-white text-zinc-950"
                            : "border-white/25 bg-zinc-900 text-transparent",
                      )}
                    >
                      <Check className="size-3.5 stroke-[2.5]" />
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
                      </span>
                      <span className="block truncate text-xs text-zinc-400">
                        {providerLabel(agent.provider)} &middot; {shortModelName(agent.model)} &middot;{" "}
                        {agent.voice}
                      </span>
                    </span>
                  </label>

                  {isInCall ? (
                    <div className="flex shrink-0 items-center gap-1.5">
                      <span className="rounded-full bg-emerald-500/20 px-2 py-0.5 text-[11px] font-medium text-emerald-200">
                        In call
                      </span>
                      {onRemoveFromCall ? (
                        <button
                          type="button"
                          onClick={() => onRemoveFromCall(agent.id)}
                          aria-label={`Remove ${agent.name} from call`}
                          className="inline-flex items-center justify-center rounded-lg p-1 text-zinc-400 transition hover:bg-red-500/20 hover:text-red-200"
                        >
                          <PhoneOff className="size-3.5" aria-hidden />
                        </button>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        </div>

        {/* Inline New Agent creation form */}
        {showNewAgentForm ? (
          <form
            onSubmit={handleCreateAgent}
            data-slot="voice-call-new-agent-form"
            className="space-y-3 rounded-xl border border-white/15 bg-zinc-900/75 p-3.5"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-semibold tracking-wide text-zinc-200 uppercase">
                New Agent
              </h3>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="call-new-provider" className="text-xs text-zinc-300">
                Provider
              </Label>
              <select
                id="call-new-provider"
                value={provider}
                onChange={(e) => handleProviderChange(e.target.value as VoiceProviderId)}
                className="h-9 w-full rounded-md border border-white/15 bg-zinc-950 px-3 text-sm text-zinc-100 outline-none focus:border-white/35"
              >
                {providers.map((p) => (
                  <option key={p.id} value={p.id}>
                    {providerLabel(p.id)} ({p.transport === "webrtc" ? "WebRTC" : "WebSocket"})
                  </option>
                ))}
              </select>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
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

              <div className="space-y-1.5">
                <Label htmlFor="call-new-voice" className="text-xs text-zinc-300">
                  Voice
                </Label>
                <select
                  id="call-new-voice"
                  value={effectiveVoice}
                  onChange={(e) => setVoice(e.target.value)}
                  className="h-9 w-full rounded-md border border-white/15 bg-zinc-950 px-3 text-sm text-zinc-100 outline-none focus:border-white/35"
                >
                  {voicesForProvider.map((v) => (
                    <option key={v} value={v}>
                      {v}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {appsForProvider.length > 0 ? (
              <div className="space-y-1.5">
                <Label htmlFor="call-new-app" className="text-xs text-zinc-300">
                  Gateway app (optional)
                </Label>
                <select
                  id="call-new-app"
                  value={effectiveApp}
                  onChange={(e) => setApp(e.target.value)}
                  className="h-9 w-full rounded-md border border-white/15 bg-zinc-950 px-3 text-sm text-zinc-100 outline-none focus:border-white/35"
                >
                  <option value="">Auto (default pool app)</option>
                  {appsForProvider.map((a) => (
                    <option key={a.name} value={a.name}>
                      {a.name} ({a.target.kind === "pin" ? a.target.identity : "pool"})
                    </option>
                  ))}
                </select>
              </div>
            ) : null}

            <div className="space-y-1.5">
              <Label htmlFor="call-new-name" className="text-xs text-zinc-300">
                Display name
              </Label>
              <Input
                id="call-new-name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={`${provider === "grok" ? "Grok" : provider === "gemini" ? "Gemini" : "Codex"} ${effectiveVoice}`}
                className="border-white/15 bg-zinc-950 text-zinc-100 placeholder:text-zinc-500"
              />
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

            <div className="flex justify-end gap-2 pt-1">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => setShowNewAgentForm(false)}
                className="text-zinc-300 hover:bg-white/10 hover:text-white"
              >
                Cancel
              </Button>
              <Button
                type="submit"
                size="sm"
                data-slot="voice-call-save-agent"
                className="bg-white text-zinc-950 hover:bg-zinc-200"
              >
                <Plus className="mr-1 size-3.5" aria-hidden />
                Save &amp; select
              </Button>
            </div>
          </form>
        ) : null}
      </div>

      <DialogFooter className="shrink-0 items-center justify-between gap-2 border-t border-white/10 pt-3 sm:justify-between">
        <span className="text-xs text-zinc-400">
          {validSelectedIds.length === 0
            ? isAddingToActiveCall
              ? "Tick agents to add to the call"
              : "Select one or more agents"
            : totalAfterConfirm >= 2
              ? `Group call (${totalAfterConfirm} agents)`
              : "1-on-1 voice call"}
        </span>
        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant="ghost"
            onClick={() => onOpenChange(false)}
            className="text-zinc-300 hover:bg-white/10 hover:text-white"
          >
            Cancel
          </Button>
          <Button
            type="button"
            data-slot="voice-call-submit"
            disabled={validSelectedIds.length === 0}
            onClick={handleConfirm}
            className="bg-emerald-500 font-semibold text-zinc-950 hover:bg-emerald-400 disabled:opacity-40"
          >
            {isAddingToActiveCall ? (
              <Plus className="mr-1.5 size-4" aria-hidden />
            ) : (
              <Phone className="mr-1.5 size-4" aria-hidden />
            )}
            {confirmLabel}
          </Button>
        </div>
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
          providers={props.providers}
          codexVoices={props.codexVoices}
          apps={props.apps}
          onSaveNewAgent={props.onSaveNewAgent}
          onConfirmCall={props.onConfirmCall}
          onRemoveFromCall={props.onRemoveFromCall}
        />
      ) : null}
    </Dialog>
  );
}
