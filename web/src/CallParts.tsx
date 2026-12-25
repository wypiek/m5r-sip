import { useEffect, useRef, useState } from 'react';
import { nativeApp } from './native.ts';
import type { DeviceKind, OverReason, Phone, PhoneState } from './phone.ts';
import { duration, Panel } from './ui.tsx';

export const OVER: Record<OverReason, string> = {
  ended: 'Call ended',
  cancelled: 'Call ended',
  declined: 'Declined',
  'no-answer': 'No answer',
  busy: 'On another call',
  unavailable: 'Unavailable right now',
  'not-found': 'Not on M5R yet',
  'answered-elsewhere': 'Handled on another device',
  'already-in-call': 'You are already in a call on another device',
  'rate-limited': 'Too many calls in a row. Wait a minute.',
  invalid: "That can't be called. Enter someone else's domain, like alice.com.",
  lost: 'Connection lost',
  offline: "You're offline. M5R will reconnect by itself.",
  'mic-blocked': `M5R needs your microphone. Allow it in ${nativeApp ? 'the system settings' : 'your browser’s settings for this site'}.`,
  'mic-missing': 'No microphone found. Plug one in and try again.',
  'no-media': 'Your microphone could not be started. Another app may be using it.',
  failed: 'The call could not connect',
  sent: 'Message sent',
};

export function Media({ stream, muted, className, speaker }: { stream: MediaStream; muted?: boolean; className: string; speaker?: string }) {
  const ref = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    // Not in every browser. If the speaker is gone, sound stays on the default one.
    if (!muted) void ref.current!.setSinkId?.(speaker ?? '').catch(() => {});
  }, [speaker, muted]);
  useEffect(() => {
    ref.current!.srcObject = stream;
  }, [stream]);
  return <video ref={ref} className={className} autoPlay playsInline muted={muted} />;
}

const KINDS: { kind: DeviceKind; input: MediaDeviceKind; label: string }[] = [
  { kind: 'mic', input: 'audioinput', label: 'Microphone' },
  { kind: 'speaker', input: 'audiooutput', label: 'Speaker' },
  { kind: 'camera', input: 'videoinput', label: 'Camera' },
];

export function CallOptions({ state, phone, onClose }: { state: PhoneState; phone: Phone; onClose(): void }) {
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [code, setCode] = useState<string | null>(null);
  useEffect(() => {
    const read = () => void navigator.mediaDevices.enumerateDevices().then(setDevices, () => {});
    read();
    navigator.mediaDevices.addEventListener('devicechange', read);
    void phone.safetyCode().then(setCode, () => {});
    return () => navigator.mediaDevices.removeEventListener('devicechange', read);
  }, [phone]);
  const canChooseSpeaker = nativeApp !== 'android' && 'setSinkId' in HTMLMediaElement.prototype;

  return (
    <Panel title="Call options" onClose={onClose}>
      <section>
        {KINDS.filter((k) => k.kind !== 'speaker' || canChooseSpeaker).map(({ kind, input, label }) => {
          // Browsers list the default device a second time under this id, and hide the rest until allowed.
          const found = devices.filter((d) => d.kind === input && d.deviceId && d.deviceId !== 'default');
          return found.length > 0 && (
            <label key={kind} className="field">
              {label}
              <select value={state.devices[kind] ?? ''} onChange={(e) => phone.chooseDevice(kind, e.target.value)}>
                <option value="">System default</option>
                {found.map((d, i) => <option key={d.deviceId} value={d.deviceId}>{d.label || `${label} ${i + 1}`}</option>)}
              </select>
            </label>
          );
        })}
      </section>
      <section>
        <h3>Safety code</h3>
        <p className="code small">{code ?? 'Not ready yet'}</p>
        <p className="note">Read this out to each other. The same numbers on both sides mean that nobody is sitting between you and listening in.</p>
      </section>
    </Panel>
  );
}

export function Clock({ since }: { since: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, []);
  return <time>{duration(Math.max(0, now - since) / 1000)}</time>;
}
