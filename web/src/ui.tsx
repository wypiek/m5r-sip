import { ArrowLeft, Check, Copy, X } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { nativeApp, tellNative } from './native.ts';

/** Run a change, reload, and report a problem. Resolves to whether it worked. */
export type Act = (work: Promise<unknown>) => Promise<boolean>;

/** The size of the one big domain on the screen. */
export function useDisplaySize() {
  const read = () => nativeApp === 'desktop' ? 72 : Math.round(Math.min(148, Math.max(56, innerWidth * 0.13), innerHeight * 0.24));
  const [size, setSize] = useState(read);
  useEffect(() => {
    const update = () => setSize(read());
    addEventListener('resize', update);
    return () => removeEventListener('resize', update);
  }, []);
  return size;
}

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

type PanelProps = { title: string; onClose(): void; children: ReactNode };

/** A panel from the side, over the page. In the apps it is a page of the book instead. */
export const Panel = nativeApp ? Leaf : SidePanel;

const layers: { current: () => void }[] = [];
/** Close whatever lies on top. False if nothing does. */
export function closeTopLayer() {
  layers.at(-1)?.current();
  return layers.length > 0;
}
/** While `on`, Android's back button does this. */
export function useBack(close: () => void, on = true) {
  const latest = useRef(close);
  latest.current = close;
  useEffect(() => {
    if (!on) return;
    layers.push(latest);
    return () => void layers.splice(layers.indexOf(latest), 1);
  }, [on]);
}

function Leaf({ title, onClose, children }: PanelProps) {
  const leaf = useRef<HTMLElement>(null);
  useEffect(() => leaf.current!.focus(), []);
  useBack(onClose);
  return (
    <section ref={leaf} className="panel" tabIndex={-1} aria-labelledby="panel-title" onKeyDown={(e) => e.key === 'Escape' && onClose()}>
      <header>
        {nativeApp === 'android' && <button className="icon-button" onClick={onClose} aria-label="Back"><ArrowLeft size={24} /></button>}
        <h2 id="panel-title">{title}</h2>
        {nativeApp !== 'android' && <button className="icon-button" onClick={onClose} aria-label="Close"><X size={20} /></button>}
      </header>
      {children}
    </section>
  );
}

function SidePanel({ title, onClose, children }: PanelProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    // Strict mode runs this twice in development.
    if (!dialog.current!.open) dialog.current!.showModal();
  }, []);
  return (
    <dialog ref={dialog} className="panel" onClose={onClose} aria-labelledby="panel-title">
      <header>
        <h2 id="panel-title">{title}</h2>
        <button className="icon-button" onClick={() => dialog.current!.close()} aria-label="Close"><X size={22} /></button>
      </header>
      {children}
    </dialog>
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
