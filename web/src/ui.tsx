import { Check, Copy } from 'lucide-react';
import { useEffect, useState } from 'react';

/** The size of the one big domain on the screen. */
export function useDisplaySize() {
  const read = () => Math.round(Math.min(148, Math.max(56, innerWidth * 0.13), innerHeight * 0.24));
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
