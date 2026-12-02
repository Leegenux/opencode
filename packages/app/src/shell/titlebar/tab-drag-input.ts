export function tabDragActivationDistance(pointerType: string) {
  // Leave room for small mouse movements during a double-click to rename.
  return pointerType === "pen" ? 4 : 8
}

export function mouseReleasedDuringTabDrag(event: PointerEvent) {
  return event.pointerType === "mouse" && (event.buttons & 1) === 0
}
