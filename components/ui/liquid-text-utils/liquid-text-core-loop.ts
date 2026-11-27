import { useEffect } from 'react';
import type { RefObject } from 'react';

export function useVisibleLoop(
  ref: RefObject<HTMLElement | null>,
  frame: (deltaSeconds: number) => void,
  options: { enabled: boolean },
) {
  useEffect(() => {
    const element = ref.current;
    if (!options.enabled || !element) return;

    let raf = 0;
    let previous = performance.now();
    let nearViewport = true;
    const stop = () => {
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
    };
    const tick = (now: number) => {
      raf = 0;
      if (document.visibilityState === 'hidden' || !nearViewport) return;
      frame(Math.min(0.05, Math.max(0, (now - previous) / 1000)));
      previous = now;
      raf = requestAnimationFrame(tick);
    };
    const start = () => {
      if (!raf && nearViewport && document.visibilityState !== 'hidden') {
        previous = performance.now();
        raf = requestAnimationFrame(tick);
      }
    };
    const onVisibility = () => document.visibilityState === 'hidden' ? stop() : start();
    const onSkipped = (event: Event) => {
      nearViewport = !(event as Event & { skipped?: boolean }).skipped;
      nearViewport ? start() : stop();
    };
    const observer = new IntersectionObserver(([entry]) => {
      nearViewport = entry.isIntersecting;
      nearViewport ? start() : stop();
    }, { rootMargin: '160px' });

    observer.observe(element);
    document.addEventListener('visibilitychange', onVisibility);
    element.addEventListener('contentvisibilityautostatechange', onSkipped);
    start();
    return () => {
      stop();
      observer.disconnect();
      document.removeEventListener('visibilitychange', onVisibility);
      element.removeEventListener('contentvisibilityautostatechange', onSkipped);
    };
  }, [frame, options.enabled, ref]);
}
