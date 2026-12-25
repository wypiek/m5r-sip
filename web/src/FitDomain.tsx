import { useLayoutEffect, useRef, type CSSProperties } from 'react';
import { nativeApp } from './native.ts';

const NARROW = 62;
const WIDE = 125;

/**
 * Size text so it fills one line. Archivo has a width axis, so a short domain
 * gets wide letters, a long one gets condensed letters, and only past that
 * does the type get smaller.
 */
function fit(el: HTMLElement, probe: HTMLElement, text: string, min: number, max: number) {
  const room = el.clientWidth;
  if (!room) return;
  probe.textContent = text;
  const measure = (wdth: number) => {
    probe.style.fontSize = `${max}px`;
    probe.style.fontStretch = `${wdth}%`;
    return probe.offsetWidth;
  };
  let wdth = WIDE;
  let size = max;
  if (measure(WIDE) > room) {
    const narrow = measure(NARROW);
    if (narrow >= room) {
      wdth = NARROW;
      size = Math.max(min, (max * room) / narrow);
    } else {
      let [lo, hi] = [NARROW, WIDE];
      for (let i = 0; i < 7; i++) {
        const mid = (lo + hi) / 2;
        if (measure(mid) > room) hi = mid;
        else lo = mid;
      }
      wdth = lo;
    }
  }
  el.style.fontSize = `${size}px`;
  el.style.fontStretch = `${wdth}%`;
}

function useFit<T extends HTMLElement>(text: string, min: number, max: number) {
  const ref = useRef<T>(null);
  const probe = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const run = () => {
      if (ref.current && probe.current) fit(ref.current, probe.current, text, min, max);
    };
    run();
    void document.fonts.ready.then(run);
    const observer = new ResizeObserver(run);
    observer.observe(ref.current!);
    return () => observer.disconnect();
  }, [text, min, max]);
  return { ref, probe: <span ref={probe} className="fit-probe" aria-hidden="true" /> };
}

/** The line keeps the height of the largest size, so nothing jumps as the text changes. */
const box = (max: number) => ({ '--fit-max': `${max}px` }) as CSSProperties;

export function FitDomain({ text, max, as: Tag = 'h1' }: { text: string; max: number; as?: 'h1' | 'h2' | 'p' }) {
  const { ref, probe } = useFit<HTMLHeadingElement>(text, 22, max);
  return (
    <div className="fit" style={box(max)}>
      <Tag ref={ref} className="fit-text">{text}</Tag>
      {probe}
    </div>
  );
}

export function DomainField({ value, onChange, max, label, autoFocus, placeholder = 'alice.com' }: {
  value: string;
  onChange(value: string): void;
  max: number;
  label: string;
  autoFocus?: boolean;
  placeholder?: string;
}) {
  const { ref, probe } = useFit<HTMLInputElement>(value || placeholder, 22, max);
  return (
    <div className="fit" style={box(max)}>
      <input
        ref={ref}
        className="fit-text"
        aria-label={label}
        value={value}
        onChange={(e) => onChange(e.target.value.replace(/\s/g, ''))}
        placeholder={placeholder}
        autoFocus={autoFocus && nativeApp !== 'android'} // The keyboard would cover half the screen.
        inputMode="url"
        enterKeyHint="go"
        autoCapitalize="none"
        autoCorrect="off"
        autoComplete="off"
        spellCheck={false}
      />
      {probe}
    </div>
  );
}
