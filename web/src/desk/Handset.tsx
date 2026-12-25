const HOLES = Array.from({ length: 10 }, (_, i) => ((i * 30 + 60) * Math.PI) / 180);

/**
 * The telephone from the icon, and the centre of the desktop app: the dial
 * turns as you type, the handset rattles when it rings and lifts when you talk.
 */
export function Handset({ turn = 0 }: { turn?: number }) {
  return (
    <svg className="handset" viewBox="0 0 64 56" aria-hidden="true">
      <g className="receiver">
        <path d="M14 25C16 11 48 11 50 25" fill="none" stroke="currentColor" strokeWidth="8" />
        <rect x="7" y="21" width="16" height="12" rx="4" fill="currentColor" />
        <rect x="41" y="21" width="16" height="12" rx="4" fill="currentColor" />
      </g>
      <g className="dial" style={{ rotate: `${turn * 30}deg` }}>
        <circle cx="32" cy="41" r="12" fill="currentColor" />
        {HOLES.map((a) => <circle key={a} cx={32 + Math.cos(a) * 8.4} cy={41 + Math.sin(a) * 8.4} r="1.5" fill="var(--body)" />)}
        <circle cx="32" cy="41" r="4" fill="var(--body)" />
      </g>
    </svg>
  );
}
