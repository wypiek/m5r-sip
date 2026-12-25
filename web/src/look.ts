import { useSyncExternalStore } from 'react';
import { nativeApp } from './native.ts';

/**
 * M5R looks the same in the apps and in a browser. `desk`: the telephone with
 * the address book next to it, for computers. `pocket`: one at a time, for phones.
 */
export type Look = 'desk' | 'pocket';

export function look(): Look {
  if (nativeApp) return nativeApp === 'android' ? 'pocket' : 'desk';
  // Not by height of the window, which shrinks when a tablet's keyboard opens.
  const phone = matchMedia('(pointer: coarse)').matches && Math.min(screen.width, screen.height) < 600;
  return phone || innerWidth < 800 ? 'pocket' : 'desk';
}

const root = document.documentElement;
const apply = () => {
  root.classList.toggle('on-desk', look() === 'desk');
  root.classList.toggle('in-pocket', look() === 'pocket');
};
apply();
root.classList.toggle('native', !!nativeApp);

export const useLook = () => useSyncExternalStore((changed) => {
  const onResize = () => {
    apply();
    changed();
  };
  addEventListener('resize', onResize);
  return () => removeEventListener('resize', onResize);
}, look);
