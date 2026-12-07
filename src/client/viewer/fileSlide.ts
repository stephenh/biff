export interface FileSlide {
  play(): void;
  cancel(): void;
}

/**
 * Introduce the incoming file without cloning source rows or shadow trees.
 *
 * Native virtualization recycles rows while scrolling. A second DOM picture
 * would add layout work and duplicate that transient window during every switch.
 */
export function prepareFileSlide(viewport: HTMLElement, direction: 1 | -1): FileSlide | undefined {
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  let incoming: Animation | undefined;
  let started = false;

  /** Start only after the new diff has rendered and restored its initial scroll. */
  function play() {
    if (started) return;
    started = true;
    const timing = { duration: 180, easing: "cubic-bezier(0.22, 1, 0.36, 1)" };
    incoming = viewport.animate(
      [
        { transform: `translateX(${direction * 24}px)`, opacity: 0 },
        { transform: "translateX(0)", opacity: 1 },
      ],
      timing,
    );
    incoming.finished.then(cancel, cancel);
  }

  /** Repeated navigation and unmounts release the incoming animation. */
  function cancel() {
    incoming?.cancel();
  }

  return { play, cancel };
}
