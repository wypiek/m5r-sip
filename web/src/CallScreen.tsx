import { Mic, MicOff, Phone as PhoneIcon, PhoneOff, Video, VideoOff } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { FitDomain } from './FitDomain.tsx';
import { duration } from './Home.tsx';
import type { OverReason, Phone, PhoneState } from './phone.ts';
import { useDisplaySize } from './ui.tsx';

const OVER: Record<OverReason, string> = {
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

function Media({ stream, muted, className }: { stream: MediaStream; muted?: boolean; className: string }) {
  const ref = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    ref.current!.srcObject = stream;
  }, [stream]);
  return <video ref={ref} className={className} autoPlay playsInline muted={muted} />;
}

function Clock({ since }: { since: number }) {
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
  const { phase } = call;

  useEffect(() => {
    if (phase === 'over') return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && phase !== 'live') phone.hangup();
      if (e.key.toLowerCase() === 'm' && phase === 'live' && !e.ctrlKey && !e.metaKey) phone.toggleMute();
    };
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  }, [phase, phone]);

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
      {call.phase === 'live' && <Media stream={call.remote} className="remote" />}
      {camera && <Media stream={camera} muted className="self-view" />}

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
    </div>
  );
}
