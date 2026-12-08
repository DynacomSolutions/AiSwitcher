import type { MicMode } from "./model";

interface ElementLike {
  tagName?: string;
  isContentEditable?: boolean;
  getAttribute?: (name: string) => string | null;
  closest?: (selector: string) => unknown;
}

function isEditableElementLike(node: unknown): boolean {
  if (!node || typeof node !== "object") return false;
  const el = node as ElementLike;
  const tag = typeof el.tagName === "string" ? el.tagName.toUpperCase() : "";
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
    return true;
  }
  if (el.isContentEditable === true) {
    return true;
  }
  const contentEditableAttr = el.getAttribute?.("contenteditable");
  if (contentEditableAttr !== null && contentEditableAttr !== undefined && contentEditableAttr.toLowerCase() !== "false") {
    return true;
  }
  const roleAttr = el.getAttribute?.("role")?.toLowerCase();
  if (roleAttr === "textbox" || roleAttr === "searchbox" || roleAttr === "combobox") {
    return true;
  }
  if (typeof el.closest === "function") {
    if (
      el.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"], [role="textbox"]')
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Returns true when a keyboard event originates from or targets an editable field
 * (<input>, <textarea>, <select>, [contenteditable], or modal text input).
 */
export function isEditableKeyboardTarget(
  target: unknown,
  activeElement?: unknown,
): boolean {
  if (isEditableElementLike(target)) return true;
  if (activeElement && isEditableElementLike(activeElement)) return true;
  return false;
}

export interface SpacebarPttEventLike {
  code?: string;
  key?: string;
  repeat?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  target: unknown;
  preventDefault(): void;
}

export interface SpacebarPttControllerOptions {
  isConnected: () => boolean;
  isModalOpen?: () => boolean;
  getMicMode: () => MicMode;
  isMuted: () => boolean;
  getActiveElement?: () => unknown;
  onActivatePtt: () => void;
  onReleasePtt: () => void;
  onTempUnmuteStart?: () => void;
  onTempUnmuteEnd?: () => void;
}

export interface SpacebarPttController {
  handleKeyDown: (e: SpacebarPttEventLike) => boolean;
  handleKeyUp: (e: SpacebarPttEventLike) => boolean;
  handleBlur: () => boolean;
  isHolding: () => boolean;
}

function isSpaceEvent(e: SpacebarPttEventLike): boolean {
  return e.code === "Space" || e.key === " ";
}

/**
 * Creates a Spacebar push-to-talk controller that:
 * - Activates PTT while holding Space in PTT mode, or temporarily unmutes in muted Open Mic mode.
 * - Releases cleanly on keyup or window blur.
 * - Strictly ignores key events when focus is in an input, textarea, select, contenteditable, or modal.
 */
export function createSpacebarPttController(opts: SpacebarPttControllerOptions): SpacebarPttController {
  let holdingMode: "none" | "ptt" | "open-unmute" = "none";

  const release = (): boolean => {
    if (holdingMode === "none") return false;
    const prev = holdingMode;
    holdingMode = "none";
    if (prev === "ptt") {
      opts.onReleasePtt();
    } else if (prev === "open-unmute") {
      opts.onTempUnmuteEnd?.();
    }
    return true;
  };

  return {
    handleKeyDown(e: SpacebarPttEventLike): boolean {
      if (!isSpaceEvent(e)) return false;
      if (e.ctrlKey || e.metaKey || e.altKey) return false;
      if (!opts.isConnected()) return false;
      if (opts.isModalOpen?.()) return false;
      const activeEl = opts.getActiveElement ? opts.getActiveElement() : undefined;
      if (isEditableKeyboardTarget(e.target, activeEl)) return false;

      const mode = opts.getMicMode();
      if (mode === "ptt") {
        e.preventDefault();
        if (e.repeat || holdingMode !== "none") return true;
        holdingMode = "ptt";
        opts.onActivatePtt();
        return true;
      }

      // In Open Mic mode when muted, holding Space acts as temporary push-to-talk unmute.
      if (mode === "open" && opts.isMuted()) {
        e.preventDefault();
        if (e.repeat || holdingMode !== "none") return true;
        holdingMode = "open-unmute";
        opts.onTempUnmuteStart?.();
        return true;
      }

      return false;
    },

    handleKeyUp(e: SpacebarPttEventLike): boolean {
      if (!isSpaceEvent(e)) return false;
      if (holdingMode === "none") return false;
      e.preventDefault();
      return release();
    },

    handleBlur(): boolean {
      return release();
    },

    isHolding(): boolean {
      return holdingMode !== "none";
    },
  };
}
