import { ArrowLeft, Check, Copy, X } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { look, useLook } from './look.ts';
import { nativeApp, tellNative } from './native.ts';

/** Run a change, reload, and report a problem. Resolves to whether it worked. */
export type Act = (work: Promise<unknown>) => Promise<boolean>;

export function CopyRow({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);
  const copy = () => navigator.clipboard.writeText(value).then(() => setCopied(true), () => {});
  return (
    <div className="copy-row">
      <dt>{label}</dt>
      <dd>{value}</dd>
      <button className="icon-button" onClick={copy} aria-label={copied ? 'Copied' : `Copy ${label.toLowerCase()}`}>
        {copied ? <Check size={18} /> : <Copy size={18} />}
      </button>
    </div>
  );
}

const layers: { current: () => void }[] = [];
/** Close whatever lies on top. False if nothing does. */
export function closeTopLayer() {
  layers.at(-1)?.current();
  return layers.length > 0;
}
/** While `on`, a phone's back button does this. */
export function useBack(close: () => void, on = true) {
  const latest = useRef(close);
  latest.current = close;
  useEffect(() => {
    if (!on) return;
    layers.push(latest);
    // How Chrome on Android offers its back gesture. Elsewhere, back changes the page as usual.
    const watcher = !nativeApp && look() === 'pocket' && 'CloseWatcher' in window ? new CloseWatcher() : null;
    if (watcher) watcher.onclose = () => latest.current();
    return () => {
      watcher?.destroy();
      layers.splice(layers.indexOf(latest), 1);
    };
  }, [on]);
}

/** Settings and details: a page of its own, inside the book. */
export function Panel({ title, onClose, children }: { title: string; onClose(): void; children: ReactNode }) {
  const pocket = useLook() === 'pocket';
  const leaf = useRef<HTMLElement>(null);
  useEffect(() => leaf.current!.focus(), []);
  useBack(onClose);
  return (
    <section ref={leaf} className="panel" tabIndex={-1} aria-labelledby="panel-title" onKeyDown={(e) => e.key === 'Escape' && onClose()}>
      <header>
        {pocket && <button className="icon-button" onClick={onClose} aria-label="Back"><ArrowLeft size={24} /></button>}
        <h2 id="panel-title">{title}</h2>
        {!pocket && <button className="icon-button" onClick={onClose} aria-label="Close"><X size={20} /></button>}
      </header>
      {children}
    </section>
  );
}

export const shareUrl = (domain: string) => `${location.origin}/@${domain}`;

/** Offer the system's share sheet on phones, copy elsewhere. */
export function ShareButton({ domain }: { domain: string }) {
  const [copied, setCopied] = useState(false);
  const share = async () => {
    const url = shareUrl(domain);
    if (nativeApp === 'android') return tellNative({ t: 'share', url });
    if (navigator.share && matchMedia('(pointer: coarse)').matches) return navigator.share({ url }).catch(() => {});
    await navigator.clipboard.writeText(url).then(() => setCopied(true), () => {});
    setTimeout(() => setCopied(false), 1500);
  };
  return <button className="text-button" onClick={share}>{copied ? 'Link copied' : 'Share my link'}</button>;
}

export function when(ms: number) {
  const date = new Date(ms);
  const now = new Date();
  if (date.toDateString() === now.toDateString()) return date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const recent = now.getTime() - ms < 6 * 86_400_000;
  return date.toLocaleDateString([], recent ? { weekday: 'short' } : { day: 'numeric', month: 'short' });
}

export function duration(seconds: number) {
  const [h, m, s] = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, Math.floor(seconds) % 60];
  const two = (n: number) => String(n).padStart(2, '0');
  return h ? `${h}:${two(m)}:${two(s)}` : `${m}:${two(s)}`;
}
