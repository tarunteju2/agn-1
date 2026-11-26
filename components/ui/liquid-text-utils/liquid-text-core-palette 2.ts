import type { CSSProperties } from 'react';

export type BjorkTone = 'light' | 'dark';
export const BJORK_PALETTE: Record<BjorkTone, { text: string; highlight: string; background: string }> = {
  light: { text: '#171717', highlight: '#ffffff', background: '#f5f5f4' },
  dark: { text: '#f5f5f4', highlight: '#ffffff', background: '#171717' },
};
