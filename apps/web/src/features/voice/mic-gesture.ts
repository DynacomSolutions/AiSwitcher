import type { MicMode } from "./model";

/** Vertical drag-up distance (in CSS pixels) required to swap between PTT and Open Mic. */
export const MIC_SWAP_DRAG_THRESHOLD_PX = 52;

/** Max vertical movement (in CSS pixels) still treated as a tap-to-mute in Open Mic mode. */
export const MIC_TAP_CANCEL_DRAG_PX = 24;

export interface MicGestureSession {
  pointerId: number;
  startY: number;
  modeAtStart: MicMode;
  dragUpPx: number;
  maxDragUpPx: number;
  swapped: boolean;
}

export type MicGestureMoveAction = "none" | "swap-to-open" | "swap-to-ptt";
export type MicGestureEndAction = "none" | "ptt-end" | "toggle-mute";

export function startMicGesture(pointerId: number, clientY: number, mode: MicMode): MicGestureSession {
  return {
    pointerId,
    startY: clientY,
    modeAtStart: mode,
    dragUpPx: 0,
    maxDragUpPx: 0,
    swapped: false,
  };
}

export function moveMicGesture(
  session: MicGestureSession,
  clientY: number,
  thresholdPx: number = MIC_SWAP_DRAG_THRESHOLD_PX,
): { session: MicGestureSession; action: MicGestureMoveAction } {
  const dragUpPx = Math.max(0, Math.round(session.startY - clientY));
  const maxDragUpPx = Math.max(session.maxDragUpPx, dragUpPx);
  if (session.swapped) {
    return {
      session: { ...session, dragUpPx, maxDragUpPx },
      action: "none",
    };
  }
  if (dragUpPx >= thresholdPx) {
    const action: MicGestureMoveAction = session.modeAtStart === "ptt" ? "swap-to-open" : "swap-to-ptt";
    return {
      session: { ...session, dragUpPx, maxDragUpPx, swapped: true },
      action,
    };
  }
  return {
    session: { ...session, dragUpPx, maxDragUpPx },
    action: "none",
  };
}

export function endMicGesture(
  session: MicGestureSession,
  cancelled: boolean,
  tapCancelPx: number = MIC_TAP_CANCEL_DRAG_PX,
): MicGestureEndAction {
  if (session.swapped) {
    return "none";
  }
  if (session.modeAtStart === "ptt") {
    return "ptt-end";
  }
  if (!cancelled && session.maxDragUpPx < tapCancelPx) {
    return "toggle-mute";
  }
  return "none";
}
