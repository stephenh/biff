type ScrollSource = "navigation" | "placement";
export interface SmoothScroll {
  to(top: number, smooth: boolean, source?: ScrollSource): void;
  follow(center: number, smooth: boolean): void;
  cancel(): ScrollSource | undefined;
  destroy(): void;
}
const scrollers = new WeakMap<HTMLElement, SmoothScroll>();

/**
 * Follow a moving keyboard target without restarting an easing curve on every keypress.
 *
 * A critically damped spring preserves velocity across keypresses, so each new target
 * changes acceleration rather than abruptly changing the speed of the text.
 */
export function createSmoothScroll(element: HTMLElement): SmoothScroll {
  // Comment placement and line navigation must retarget the same spring, not compete.
  const existing = scrollers.get(element);
  if (existing) return existing;
  let frame: number | undefined;
  let target = 0;
  let position = 0;
  // The scrollTop after this spring's last write. The browser can round our writes to whole
  // pixels, so `step` compares scrollTop to this value, not `position`, to detect other scrolls.
  let written = 0;
  let velocity = 0;
  let previousTime = 0;
  let source: ScrollSource = "placement";
  element.addEventListener("wheel", cancel, { passive: true });
  element.addEventListener("pointerdown", cancel, { passive: true });
  element.addEventListener("keydown", onKeyDown);

  /** Retarget an existing animation without resetting its clock or fractional position. */
  function to(top: number, smooth: boolean, nextSource: ScrollSource = "placement") {
    target = Math.max(0, Math.min(top, element.scrollHeight - element.clientHeight));
    if (!smooth) {
      cancel();
      element.scrollTo({ top: target, behavior: "instant" });
    } else {
      source = nextSource;
      // A running animation picks up the new target on its next frame.
      if (frame !== undefined) return;
      position = element.scrollTop;
      written = element.scrollTop;
      // Within half a pixel there is nothing visible to animate.
      if (Math.abs(target - position) < 0.5) return;
      velocity = 0;
      previousTime = performance.now();
      frame = requestAnimationFrame(step);
    }
  }

  /** Let j/k move within the middle 20% of the viewport without dragging the text along. */
  function follow(center: number, smooth: boolean) {
    if (!smooth) {
      to(center, false);
      return;
    }
    // 10% each side of center makes the middle 20% band.
    const margin = element.clientHeight * 0.1;
    // Use the destination during motion, not today's lagging scroll position. Otherwise
    // key repeat can pull an in-flight destination backward as the viewport catches up.
    const resting = frame === undefined ? element.scrollTop : target;
    // Clamp the resting scrollTop to within `margin` of the centering scrollTop. I.e.
    // in an 800px viewport the margin is 80px. With a centering scrollTop of 1000,
    // a rest at 950 stays put, and a rest at 900 scrolls to 920.
    to(Math.max(center - margin, Math.min(center + margin, resting)), true, "navigation");
  }

  /** Keep subpixel progress locally because scrollTop can round to whole pixels. */
  function step(time: number) {
    // Seconds since the last frame. A stalled frame (a long task or a hidden tab)
    // counts as at most 64ms, about four 60Hz frames, so the text never jumps.
    const elapsed = Math.min(64, time - previousTime) / 1000;
    previousTime = time;

    // Pierre scrolls too, to keep the rows on screen still when it measures rows taller than it
    // estimated. Wheel, pointer and key input cancel this spring. So when scrollTop has moved since
    // our last write, treat the move as a layout correction, and shift the animation by it. I.e.
    // when wrapped rows above add 800 px and Pierre scrolls from 6000 to 6800, the position and
    // the target both move 800 px down, and the text keeps moving toward the same row.
    const corrected = element.scrollTop - written;
    position += corrected;
    target += corrected;

    // Solve the spring analytically so 60Hz and 144Hz displays follow the same curve.
    // A 120ms time constant takes about 570ms to cover 95% of a stationary step.
    // With ω = 1 / 0.12s, x0 = displacement and v0 = velocity, a critically damped
    // spring moves as x(t) = (x0 + (v0 + ω·x0)·t)·e^(-ωt) and
    // v(t) = (v0 - ω·(v0 + ω·x0)·t)·e^(-ωt). `rate` is v0 + ω·x0.
    // For the 95% figure: (1 + ωt)·e^(-ωt) = 0.05 at ωt ≈ 4.74, and 4.74 × 120ms ≈ 570ms.
    const frequency = 1 / 0.12;
    const displacement = position - target;
    const rate = velocity + frequency * displacement;
    const decay = Math.exp(-frequency * elapsed);
    position = target + (displacement + rate * elapsed) * decay;
    velocity = (velocity - frequency * rate * elapsed) * decay;
    // Positions are pixels and velocity is pixels per second. Within a quarter pixel
    // and slower than 2px/s, any further motion is invisible, so snap to the target.
    const settled = Math.abs(target - position) < 0.25 && Math.abs(velocity) < 2;
    element.scrollTo({ top: settled ? target : position, behavior: "instant" });
    written = element.scrollTop;
    frame = settled ? undefined : requestAnimationFrame(step);
  }

  /** Stop at the current position and report whose animation was interrupted. */
  function cancel(): ScrollSource | undefined {
    if (frame === undefined) return;
    cancelAnimationFrame(frame);
    frame = undefined;
    velocity = 0;
    return source;
  }

  /** Native keyboard scrolling must not compete with a pending j/k animation. */
  function onKeyDown(event: KeyboardEvent) {
    if (["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(event.key)) {
      // Biff handles Space on window during bubbling. Wait until that handler has
      // prevented native scrolling before deciding whether to stop our spring.
      queueMicrotask(() => {
        if (!event.defaultPrevented) cancel();
      });
    }
  }

  /** Release listeners and animation frames when the viewer unmounts. */
  function destroy() {
    cancel();
    scrollers.delete(element);
    element.removeEventListener("wheel", cancel);
    element.removeEventListener("pointerdown", cancel);
    element.removeEventListener("keydown", onKeyDown);
  }

  const scroller = { to, follow, cancel, destroy };
  scrollers.set(element, scroller);
  return scroller;
}
