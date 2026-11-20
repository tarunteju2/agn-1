import { useEffect, useState } from 'react';
import type { RefObject } from 'react';

export const defaultMaxDpr = 2;

export function sizeCanvas(canvas: HTMLCanvasElement, width: number, height: number, maxDpr = defaultMaxDpr): number {
  const dpr = Math.min(window.devicePixelRatio || 1, maxDpr);
  canvas.width = Math.max(1, Math.round(width * dpr));
  canvas.height = Math.max(1, Math.round(height * dpr));
  // CSS controls rendered dimensions. Avoid CSSOM width/height assignment here:
  // it serializes an inline `style` attribute, which violates the console CSP.
  return dpr;
}

export function useElementSize(ref: RefObject<HTMLElement | null>): { width: number; height: number } {
  const [size, setSize] = useState({ width: 0, height: 0 });
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const update = () => setSize({ width: element.clientWidth, height: element.clientHeight });
    update();
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref]);
  return size;
}
