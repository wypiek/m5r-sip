import { X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { CallPolicy, Me } from '../../server/src/protocol.ts';
import { api } from './api.ts';
import { CopyRow } from './ui.tsx';

export function Settings({ me, act, onClose }: { me: Me; act(work: Promise<unknown>): Promise<boolean>; onClose(): void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [code, setCode] = useState<string | null>(null);
  const canNotify = 'Notification' in window;
  const [notify, setNotify] = useState(canNotify ? Notification.permission : 'denied');
  const onlyDevice = me.devices.length === 1;

  useEffect(() => dialog.current!.showModal(), []);

  const policy = (value: CallPolicy, label: string) => (
    <label className="choice">
      <input type="radio" name="policy" checked={me.callPolicy === value} onChange={() => act(api.setCallPolicy(value))} />
      {label}
    </label>
  );
  const newCode = () => act(api.createLinkCode().then((r) => setCode(r.code)));
  const signOut = () => {
    if (onlyDevice && !confirm(`This is your only device. To sign in again you will need to add a new DNS record, and your contacts and history will be erased. Sign out?`)) return;
    void act(api.signOutDevice('current'));
  };
  const remove = () => {
    if (confirm(`Take ${me.domain} off M5R? Its contacts and call history will be erased.`)) void act(api.deleteAccount());
  };

  return (
    <dialog ref={dialog} className="settings" onClose={onClose} aria-labelledby="settings-title">
      <header>
        <h2 id="settings-title">Settings</h2>
        <button className="icon-button" onClick={() => dialog.current!.close()} aria-label="Close"><X size={22} /></button>
      </header>

      <section>
        <h3>Who can call you</h3>
        {policy('anyone', 'Anyone on M5R')}
        {policy('contacts', 'Only my contacts')}
        <p className="note">Other people are told you are unavailable. Their calls are listed as missed.</p>
      </section>

      {canNotify && (
        <section>
          <h3>Notifications</h3>
          {notify === 'granted' && <p className="note">You will be notified when a call comes in while M5R is in another tab. M5R has to stay open.</p>}
          {notify === 'denied' && <p className="note">Notifications are blocked in your browser’s settings for this site.</p>}
          {notify === 'default' && <button className="button small" onClick={() => Notification.requestPermission().then(setNotify)}>Notify me about calls</button>}
        </section>
      )}

      <section>
        <h3>Devices</h3>
        <ul className="plain">
          {me.devices.map((d) => (
            <li key={d.id}>
              <span>{d.label}<small>{d.current ? 'This device' : `Last used ${new Date(d.lastSeen).toLocaleDateString()}`}</small></span>
              {!d.current && <button className="text-button" onClick={() => act(api.signOutDevice(d.id))}>Sign out</button>}
            </li>
          ))}
        </ul>
        {code
          ? <><p className="code">{code}</p><p className="note">Enter this on the other device within 10 minutes. It works once.</p></>
          : <button className="button small" onClick={newCode}>Add a device</button>}
      </section>

      {me.blocks.length > 0 && (
        <section>
          <h3>Blocked</h3>
          <ul className="plain">
            {me.blocks.map((d) => <li key={d}><span>{d}</span><button className="text-button" onClick={() => act(api.unblock(d))}>Unblock</button></li>)}
          </ul>
        </section>
      )}

      <section>
        <h3>DNS record</h3>
        <p className="note">Keep this in place for {me.domain}. If it is missing for three days, M5R lets go of the domain.</p>
        <dl className="record"><CopyRow label="Name" value={me.record.name} /><CopyRow label="Value" value={me.record.value} /></dl>
      </section>

      <section className="row-links">
        <button className="text-button" onClick={signOut}>Sign out</button>
        <button className="text-button danger" onClick={remove}>Take {me.domain} off M5R</button>
      </section>
    </dialog>
  );
}
