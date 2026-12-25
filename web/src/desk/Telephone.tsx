import { Maximize2, MessageSquareQuote, MessageSquare, Mic, MicOff, Minimize2, Phone as PhoneIcon, PhoneOff, RotateCw, Send, SlidersHorizontal, Trash2, SwitchCamera, Video, VideoOff, Volume2 } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { Me } from '../../../server/src/protocol.ts';
import { CallOptions, Clock, Media, OVER } from '../CallParts.tsx';
import type { Names } from '../ChatsView.tsx';
import { DomainField, FitDomain } from '../FitDomain.tsx';
import { useLook } from '../look.ts';
import { usePhoto } from '../Face.tsx';
import { nativeApp, onNative, tellNative } from '../native.ts';
import { CAN_LEAVE_MESSAGE, type Phone, type PhoneState } from '../phone.ts';
import { go } from '../router.ts';
import { useBack } from '../ui.tsx';
import { Handset } from './Handset.tsx';
import { DeskMenu, Keypad } from './Keypad.tsx';

const typing = (el: EventTarget | null) => el instanceof HTMLElement && el.matches('input, textarea, select');

function Key({ icon, children, look = '', ...rest }: { icon: ReactNode; children: ReactNode; look?: string } & React.ComponentProps<'button'>) {
  return <button type="button" {...rest} className={`key ${look}`}>{icon}<span>{children}</span></button>;
}

const android = nativeApp === 'android';
const touch = matchMedia('(pointer: coarse)').matches;

/** Their picture where the telephone would be, if they have one. */
function Portrait({ domain }: { domain: string }) {
  const photo = usePhoto(domain);
  return photo ? <img className="portrait" src={photo} alt="" draggable={false} /> : <Handset />;
}

/**
 * On a computer, the left half of the window. Calls happen in here, so the book
 * beside it stays usable. On a phone it is the first page, and calls fill the
 * screen until they are tucked away into a strip at the top.
 */
export function Telephone({ me, state, phone, nameOf, query, onType, away = false, onAdd, corner }: {
  me: Me;
  state: PhoneState;
  phone: Phone;
  nameOf: Names;
  query: string;
  onType(domain: string): void;
  /** Another page is open. A call shows up all the same. */
  away?: boolean;
  onAdd?(domain: string): void;
  corner?: ReactNode;
}) {
  const pocket = useLook() === 'pocket';
  const { call, camera, muted, online, tape } = state;
  const { phase } = call;
  const body = useRef<HTMLElement>(null);
  const [turn, setTurn] = useState(0);
  const [options, setOptions] = useState(false);
  const [noCamera, setNoCamera] = useState(false);
  /** Someone's picture gets the whole window, until it is put back on the phone. */
  const [small, setSmall] = useState(false);
  const showVideo = call.phase === 'live' && call.remoteVideo;
  const wide = showVideo && !small && !options;
  const [tucked, setTucked] = useState(false);
  useBack(() => setTucked(true), pocket && phase === 'live' && !tucked && !options);
  /** Android decides between earpiece, headset and loudspeaker, and says which it picked. */
  const [loud, setLoud] = useState(false);
  useEffect(() => onNative((msg) => msg.t === 'speaker' && setLoud(msg.on)), []);

  useEffect(() => {
    if (phase === 'live') return;
    setOptions(false);
    setTucked(false);
    setSmall(false);
    setNoCamera(false);
  }, [phase]);

  useEffect(() => {
    const field = () => body.current?.querySelector('input');
    const ready = () => {
      field()?.focus();
      field()?.select();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey || e.defaultPrevented) return;
      if (phase === 'idle') {
        // No need to click anywhere first: just start typing a domain.
        if (/^[a-z0-9]$/i.test(e.key) && !typing(e.target)) ready();
        return;
      }
      if (typing(e.target)) return;
      if (phase === 'desk') phone.press(e.key);
      if (e.key === 'Escape' && phase !== 'live' && !phone.state.tape) phone.hangup();
      if (e.key.toLowerCase() === 'm' && phase === 'live') phone.toggleMute();
    };
    addEventListener('keydown', onKey);
    const stop = onNative((msg) => msg.t === 'dial' && ready());
    return () => {
      removeEventListener('keydown', onKey);
      stop();
    };
  }, [phase, phone]);

  const line = (
    <p className="line">
      <span className={online ? 'light on' : 'light'} />
      {online ? <span><b>{me.domain}</b> can be called</span> : <span>Reconnecting</span>}
    </p>
  );

  if (call.phase === 'idle') {
    if (away) return null;
    const name = nameOf(query);
    const q = query.toLowerCase();
    const known = me.contacts.some((c) => c.domain === q);
    const matches = pocket && q && !known ? me.contacts.filter((c) => c.domain.includes(q) || c.name.toLowerCase().includes(q)).slice(0, 3) : [];
    return (
      <section ref={body} className="telephone" data-phase="idle" aria-label="Telephone">
        {corner}
        <Handset turn={turn} />
        <form onSubmit={(e) => { e.preventDefault(); if (query) void phone.dial(query, false); }}>
          {matches.length > 0
            ? <ul className="matches">{matches.map((c) => <li key={c.domain}><button type="button" onClick={() => onType(c.domain)}>{c.name || c.domain}</button></li>)}</ul>
            : <p className="who">{onAdd && !known && /\.[^.]+$/.test(q) ? <button type="button" className="text-button" onClick={() => onAdd(q)}>Add to book</button> : name || ' '}</p>}
          <DomainField label="Domain to call" value={query} max={44} autoFocus onChange={(v) => { setTurn(turn + v.length - query.length); onType(v); }} />
          <div className="keys">
            <Key type="submit" look="green full" icon={<PhoneIcon />} disabled={!query}>Call</Key>
            <Key icon={<Video />} disabled={!query} onClick={() => phone.dial(query, true)}>Video call</Key>
            <Key icon={<MessageSquare />} disabled={!query} onClick={() => go(`/chats/@${query.toLowerCase()}`)}>Message</Key>
          </div>
        </form>
        {line}
      </section>
    );
  }

  const recording = call.phase === 'voicemail' || (call.phase === 'desk' && call.step.then === 'record');
  const recorder = !recording ? null : !tape ? 'Leave a voice message' : tape.stage === 'recording' ? <>Recording <Clock since={tape.since} /></>
    : tape.stage === 'sending' ? 'Sending your message' : `Not sent. ${tape.problem}`;
  let status: ReactNode;
  if (call.phase === 'outgoing') status = call.callId ? 'Ringing' : 'Calling';
  else if (recorder) status = recorder;
  else if (call.phase === 'desk') status = call.step.title;
  else if (call.phase === 'voicemail') status = '';
  else if (call.phase === 'incoming') status = call.via ? 'Support call' : call.video ? 'Incoming video call' : 'Incoming call';
  else if (call.phase === 'answering') status = 'Connecting';
  else if (call.phase === 'over') status = call.note ?? OVER[call.reason];
  else if (!call.since) status = 'Connecting';
  else if (!call.connected) status = 'Connection lost. Getting it back';
  else status = <Clock since={call.since} />;
  // To support staff the secretary shows other people, one at a time.
  const who = (call.phase === 'desk' && call.step.about) || call.peer;
  const name = nameOf(who);
  const look = call.phase === 'live' || call.phase === 'desk' || call.phase === 'voicemail' ? `live${showVideo ? ' video' : ''}${wide ? ' wide' : ''}` : call.phase === 'over' ? 'over' : 'ringing';
  const write = () => {
    setTucked(pocket);
    go(`/chats/@${call.peer}`);
  };

  return (
    <section ref={body} className={`telephone ${look}${tucked ? ' tucked' : ''}`} data-phase={phase} aria-label={`Call with ${name || call.peer}`}>
      {tucked && <button className="strip" onClick={() => setTucked(false)}><PhoneIcon size={18} /><b>{name || call.peer}</b>{status}</button>}
      <div className="window">
        {call.phase === 'desk' && !recording ? <DeskMenu step={call.step} onPress={(k) => phone.press(k)} /> : !showVideo && <Portrait domain={who} />}
        {/* Also plays the sound, so it stays mounted when there is no picture. */}
        {call.phase === 'live' && <Media stream={call.remote} className="remote" speaker={state.devices.speaker} />}
        {camera && <Media stream={camera} muted className={state.selfie ? 'self-view mirrored' : 'self-view'} />}
      </div>
      <div className="caller">
        <p className="who">{name || ' '}</p>
        <FitDomain text={who} max={wide ? 28 : 44} />
        <p className="call-status" role="status">{status}</p>
        {noCamera && <p className="call-status">Your camera is blocked, missing or in use.</p>}
      </div>
      <div className="keys">
        {call.phase === 'incoming' && (
          <>
            <Key look="green full" icon={call.video ? <Video /> : <PhoneIcon />} onClick={() => phone.answer(call.video)} autoFocus>Answer</Key>
            {call.video && <Key icon={<PhoneIcon />} onClick={() => phone.answer(false)}>Voice only</Key>}
          </>
        )}
        {call.phase === 'live' && (
          <>
            <Key icon={muted ? <MicOff /> : <Mic />} aria-pressed={muted} onClick={() => phone.toggleMute()}>{muted ? 'Unmute' : 'Mute'}</Key>
            <Key icon={camera ? <Video /> : <VideoOff />} aria-pressed={!!camera} onClick={async () => setNoCamera(!(await phone.toggleCamera()))}>{camera ? 'Stop camera' : 'Start camera'}</Key>
            {(android || touch) && camera && <Key icon={<SwitchCamera />} onClick={() => phone.flipCamera()}>Flip</Key>}
            {android && <Key icon={<Volume2 />} aria-pressed={loud} onClick={() => tellNative({ t: 'speaker', on: !loud })}>Speaker</Key>}
            <Key icon={<SlidersHorizontal />} onClick={() => setOptions(!options)} aria-expanded={options}>Options</Key>
            {showVideo && !pocket
              ? <Key icon={wide ? <Minimize2 /> : <Maximize2 />} onClick={() => { setOptions(false); setSmall(wide); }}>{wide ? 'Make smaller' : 'Fill window'}</Key>
              : <Key icon={<MessageSquare />} onClick={write}>Message</Key>}
          </>
        )}
        {call.phase === 'desk' && !recording && <Keypad onPress={(k) => phone.press(k)} />}
        {recording && tape && (tape.stage === 'failed'
          ? <Key look="green full" icon={<RotateCw />} onClick={() => phone.sendTape()}>Try again</Key>
          : <Key look="green full" icon={<Send />} disabled={tape.stage === 'sending'} onClick={() => phone.sendTape()}>Send</Key>)}
        {call.phase === 'over' && CAN_LEAVE_MESSAGE.includes(call.reason) && (
          <Key look="full" icon={<MessageSquareQuote />} onClick={() => phone.leaveMessage(call.peer)}>Leave a voice message</Key>
        )}
        {recording ? <Key look="red full" icon={<Trash2 />} onClick={() => phone.discardTape()}>{tape ? "Don't send" : 'Cancel'}</Key> : call.phase === 'over'
          ? <Key look="full" icon={<PhoneOff />} onClick={() => phone.hangup()} autoFocus>Close</Key>
          : <Key look={call.phase === 'incoming' && call.video ? 'red' : 'red full'} icon={<PhoneOff />} onClick={() => phone.hangup()}>{call.phase === 'incoming' ? 'Decline' : call.phase === 'live' || call.phase === 'desk' ? 'Hang up' : 'Cancel'}</Key>}
      </div>
      {line}
      {options && createPortal(<CallOptions state={state} phone={phone} onClose={() => setOptions(false)} />, pocket ? document.body : document.getElementById('sheet')!)}
    </section>
  );
}
