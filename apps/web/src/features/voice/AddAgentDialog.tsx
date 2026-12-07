import { useEffect, useRef, useState } from "react";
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
import type { VoiceAppSummary, VoiceProviderId, VoiceProviderSpec } from "@/types/api";
import {
  AURA_PALETTES,
  pickNextPalette,
  providerLabel,
  shortModelName,
  type VoiceAgentSlot,
} from "./model";

export interface AddAgentDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  providers: readonly VoiceProviderSpec[];
  codexVoices: readonly string[];
  apps: readonly VoiceAppSummary[];
  existingAgents: readonly VoiceAgentSlot[];
  onAdd: (agent: VoiceAgentSlot) => void;
}

export function AddAgentDialog({
  open,
  onOpenChange,
  providers,
  codexVoices,
  apps,
  existingAgents,
  onAdd,
}: AddAgentDialogProps) {
  const initialProvider = providers[0]?.id ?? "grok";
  const [provider, setProvider] = useState<VoiceProviderId>(initialProvider);
  const spec = providers.find((p) => p.id === provider) ?? providers[0];
  const voicesForProvider = provider === "codex" && codexVoices.length > 0 ? codexVoices : spec?.voices ?? [];
  const modelsForProvider = spec?.models ?? [];
  const appsForProvider = apps.filter((a) => a.provider === provider && a.state === "active");

  const [model, setModel] = useState<string>(spec?.defaultModel ?? "");
  const [voice, setVoice] = useState<string>(spec?.defaultVoice ?? "");
  const [app, setApp] = useState<string>("");
  const [name, setName] = useState<string>("");
  const [paletteId, setPaletteId] = useState<string>(() => pickNextPalette(existingAgents, initialProvider));
  const prevOpenRef = useRef(false);

  useEffect(() => {
    const wasOpen = prevOpenRef.current;
    prevOpenRef.current = open;
    if (open && !wasOpen) {
      const nextProvider = providers[0]?.id ?? "grok";
      const nextSpec = providers.find((p) => p.id === nextProvider) ?? providers[0];
      const nextVoices =
        nextProvider === "codex" && codexVoices.length > 0 ? codexVoices : nextSpec?.voices ?? [];
      setProvider(nextProvider);
      setModel(nextSpec?.defaultModel ?? "");
      setVoice(nextVoices[0] ?? nextSpec?.defaultVoice ?? "");
      setApp("");
      setName("");
      setPaletteId(pickNextPalette(existingAgents, nextProvider));
    }
  }, [open, providers, codexVoices, existingAgents]);

  const effectiveModel = modelsForProvider.includes(model) ? model : spec?.defaultModel ?? modelsForProvider[0] ?? "";
  const effectiveVoice = voicesForProvider.includes(voice) ? voice : spec?.defaultVoice ?? voicesForProvider[0] ?? "";
  const effectiveApp = appsForProvider.some((a) => a.name === app) ? app : "";

  const handleProviderChange = (next: VoiceProviderId) => {
    setProvider(next);
    const nextSpec = providers.find((p) => p.id === next);
    if (nextSpec) {
      setModel(nextSpec.defaultModel);
      const nextVoices = next === "codex" && codexVoices.length > 0 ? codexVoices : nextSpec.voices;
      setVoice(nextVoices[0] ?? nextSpec.defaultVoice);
    }
    setApp("");
    setPaletteId(pickNextPalette(existingAgents, next));
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const displayName =
      name.trim() ||
      `${provider === "grok" ? "Grok" : provider === "gemini" ? "Gemini" : "Codex"} ${effectiveVoice}`;
    onAdd({
      id: `agent-${provider}-${Date.now().toString(36)}`,
      name: displayName,
      provider,
      model: effectiveModel,
      voice: effectiveVoice,
      ...(effectiveApp ? { app: effectiveApp } : {}),
      paletteId,
    });
    setName("");
    onOpenChange(false);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="border-white/12 bg-zinc-950/95 text-zinc-100 backdrop-blur-xl sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="text-zinc-50">Add voice agent</DialogTitle>
          <DialogDescription className="text-zinc-400">
            Add another model to this voice room. Multiple agents can join simultaneously and collaborate in real time.
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="voice-provider" className="text-zinc-300">Provider</Label>
            <select
              id="voice-provider"
              value={provider}
              onChange={(e) => handleProviderChange(e.target.value as VoiceProviderId)}
              className="h-9 w-full rounded-md border border-white/15 bg-zinc-900 px-3 text-sm text-zinc-100 outline-none focus:border-white/35"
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
              <Label htmlFor="voice-model" className="text-zinc-300">Model</Label>
              <select
                id="voice-model"
                value={effectiveModel}
                onChange={(e) => setModel(e.target.value)}
                className="h-9 w-full rounded-md border border-white/15 bg-zinc-900 px-3 text-sm text-zinc-100 outline-none focus:border-white/35"
              >
                {modelsForProvider.map((m) => (
                  <option key={m} value={m}>
                    {shortModelName(m)}
                  </option>
                ))}
              </select>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="voice-name-select" className="text-zinc-300">Voice</Label>
              <select
                id="voice-name-select"
                value={effectiveVoice}
                onChange={(e) => setVoice(e.target.value)}
                className="h-9 w-full rounded-md border border-white/15 bg-zinc-900 px-3 text-sm text-zinc-100 outline-none focus:border-white/35"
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
              <Label htmlFor="voice-app" className="text-zinc-300">Gateway app (optional)</Label>
              <select
                id="voice-app"
                value={effectiveApp}
                onChange={(e) => setApp(e.target.value)}
                className="h-9 w-full rounded-md border border-white/15 bg-zinc-900 px-3 text-sm text-zinc-100 outline-none focus:border-white/35"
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
            <Label htmlFor="voice-label" className="text-zinc-300">Display name</Label>
            <Input
              id="voice-label"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={`${provider === "grok" ? "Grok" : provider === "gemini" ? "Gemini" : "Codex"} ${effectiveVoice}`}
              className="border-white/15 bg-zinc-900 text-zinc-100 placeholder:text-zinc-500"
            />
          </div>

          <div className="space-y-2">
            <Label className="text-zinc-300">Aura tint</Label>
            <div className="flex flex-wrap gap-2">
              {AURA_PALETTES.map((pal) => {
                const selected = pal.id === paletteId;
                return (
                  <button
                    key={pal.id}
                    type="button"
                    onClick={() => setPaletteId(pal.id)}
                    className={`flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs transition ${
                      selected
                        ? "border-white/60 bg-white/15 text-white"
                        : "border-white/12 bg-white/5 text-zinc-300 hover:border-white/30"
                    }`}
                  >
                    <span
                      aria-hidden
                      className="size-2.5 rounded-full"
                      style={{ background: `linear-gradient(135deg, ${pal.primary}, ${pal.secondary})` }}
                    />
                    {pal.label}
                  </button>
                );
              })}
            </div>
          </div>

          <DialogFooter className="pt-2">
            <Button
              type="button"
              variant="ghost"
              onClick={() => onOpenChange(false)}
              className="text-zinc-300 hover:bg-white/10 hover:text-white"
            >
              Cancel
            </Button>
            <Button type="submit" className="bg-white text-zinc-950 hover:bg-zinc-200">
              Add to session
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
