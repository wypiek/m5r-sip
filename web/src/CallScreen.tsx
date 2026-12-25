import { Mic, MicOff, Phone as PhoneIcon, PhoneOff, SlidersHorizontal, SwitchCamera, Video, VideoOff, Volume2 } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { FitDomain } from './FitDomain.tsx';
import { duration } from './Home.tsx';
import { nativeApp, onNative, tellNative } from './native.ts';
import type { DeviceKind, OverReason, Phone, PhoneState } from './phone.ts';
import { Panel, useDisplaySize } from './ui.tsx';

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
  'mic-blocked': 'M5R needs your microphone. Allow it in your browser’s settings for this site.',
  'mic-missing': 'No microphone found. Plug one in and try again.',
  'no-media': 'Your microphone could not be started. Another app may be using it.',
  failed: 'The call could not connect',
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

export function CallScreen({ state, phone, nameOf }: { state: PhoneState; phone: Phone; nameOf(domain: string): string }) {
  const { call, camera, muted } = state;
  const size = useDisplaySize();
  const [noCamera, setNoCamera] = useState(false);
  const [options, setOptions] = useState(false);
  const phoneLike = useMemo(() => matchMedia('(pointer: coarse)').matches, []);
  const { phase } = call;
  /** On Android the app decides between earpiece, headset and loudspeaker, and says which it picked. */
  const [loud, setLoud] = useState(false);
  useEffect(() => onNative((msg) => msg.t === 'speaker' && setLoud(msg.on)), []);

  useEffect(() => {
    if (phase === 'over') return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && phase !== 'live') phone.hangup();
      if (e.key.toLowerCase() === 'm' && phase === 'live' && !e.ctrlKey && !e.metaKey && !options) phone.toggleMute();
    };
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  }, [phase, phone, options]);

  if (call.phase === 'idle') return null;
  const showVideo = call.phase === 'live' && call.remoteVideo;
  const name = nameOf(call.peer);

  let status: React.ReactNode;
  if (call.phase === 'outgoing') status = call.callId ? 'Ringing' : 'Calling';
  else if (call.phase === 'incoming') status = call.video ? 'Incoming video call' : 'Incoming call';
  else if (call.phase === 'answering') status = 'Connecting';
  else if (call.phase === 'over') status = OVER[call.reason];
  else if (!call.since) status = 'Connecting';
  else if (!call.connected) status = 'Connection lost. Getting it back';
  else status = <Clock since={call.since} />;

  const look = showVideo ? 'live video' : call.phase === 'live' ? 'live' : call.phase === 'over' ? 'over' : 'ringing';
  return (
    <div className={`call-screen ${look}`} role="dialog" aria-modal="true" aria-label={`Call with ${name || call.peer}`}>
      {/* Also plays the sound, so it stays mounted when there is no picture. */}
      {call.phase === 'live' && <Media stream={call.remote} className="remote" speaker={state.devices.speaker} />}
      {camera && <Media stream={camera} muted className={state.selfie ? 'self-view mirrored' : 'self-view'} />}

      <div className="call-who">
        {name && <p className="call-name">{name}</p>}
        <FitDomain text={call.peer} max={showVideo ? 28 : size} />
        <p className="call-status" role="status">{status}</p>
        {noCamera && call.phase === 'live' && <p className="call-status">Your camera is blocked, missing or in use.</p>}
      </div>

      <div className="controls">
        {call.phase === 'live' && (
          <>
            <button className="control" onClick={() => phone.toggleMute()} aria-pressed={muted}>
              <span>{muted ? <MicOff /> : <Mic />}</span>{muted ? 'Unmute' : 'Mute'}
            </button>
            <button className="control" onClick={async () => setNoCamera(!(await phone.toggleCamera()))} aria-pressed={!!camera}>
              <span>{camera ? <Video /> : <VideoOff />}</span>{camera ? 'Stop camera' : 'Start camera'}
            </button>
            {camera && phoneLike && <button className="control" onClick={() => phone.flipCamera()}><span><SwitchCamera /></span>Flip</button>}
            {nativeApp === 'android' && <button className="control" onClick={() => tellNative({ t: 'speaker', on: !loud })} aria-pressed={loud}><span><Volume2 /></span>Speaker</button>}
            <button className="control" onClick={() => setOptions(true)}><span><SlidersHorizontal /></span>Options</button>
          </>
        )}
        {call.phase === 'incoming' && (
          <>
            <button className="control answer" onClick={() => phone.answer(call.video)} autoFocus>
              <span>{call.video ? <Video /> : <PhoneIcon />}</span>Answer
            </button>
            {call.video && <button className="control" onClick={() => phone.answer(false)}><span><PhoneIcon /></span>Voice only</button>}
          </>
        )}
        {call.phase === 'over'
          ? <button className="control" onClick={() => phone.hangup()} autoFocus><span><PhoneOff /></span>Close</button>
          : (
            <button className="control hangup" onClick={() => phone.hangup()}>
              <span><PhoneOff /></span>{call.phase === 'incoming' ? 'Decline' : call.phase === 'live' ? 'Hang up' : 'Cancel'}
            </button>
          )}
      </div>
      {options && call.phase === 'live' && <CallOptions state={state} phone={phone} onClose={() => setOptions(false)} />}
    </div>
  );
}
