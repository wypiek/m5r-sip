import { useState } from 'react';
import type { DeskStep } from '../../../server/src/protocol.ts';

const KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '*', '0', '#'];

/** What the secretary offers, and the keypad to choose it with. The number keys of a keyboard work as well. */
export function DeskMenu({ step, onPress }: { step: DeskStep; onPress(key: string): void }) {
  return (
    <div className="desk-menu">
      {step.note && <p>{step.note}</p>}
      <ul>
        {step.keys.map(({ key, label }) => (
          <li key={key}><button type="button" onClick={() => onPress(key)}><kbd>{key}</kbd>{label}</button></li>
        ))}
      </ul>
    </div>
  );
}

export function Keypad({ onPress }: { onPress(key: string): void }) {
  const [last, setLast] = useState('');
  return (
    <div className="keypad" role="group" aria-label="Keypad">
      {KEYS.map((k) => (
        <button key={k} type="button" className="key" data-last={last === k || undefined} onClick={() => { setLast(k); onPress(k); }}>{k}</button>
      ))}
    </div>
  );
}
