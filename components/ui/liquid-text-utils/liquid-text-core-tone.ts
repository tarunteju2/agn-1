import { useSyncExternalStore } from 'react';
import type { BjorkTone } from './liquid-text-core-palette';

const getSnapshot = (): BjorkTone => document.documentElement.classList.contains('dark') ? 'dark' : 'light';
const subscribe = (notify: () => void) => {
  const observer = new MutationObserver(notify);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
  return () => observer.disconnect();
};

export function useBjorkTone(tone?: BjorkTone): BjorkTone {
  const detected = useSyncExternalStore(subscribe, getSnapshot, (): BjorkTone => 'light');
  return tone ?? detected;
}
