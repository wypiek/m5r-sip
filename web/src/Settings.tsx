import { useState } from 'react';
import type { CallPolicy, Me } from '../../server/src/protocol.ts';
import { api } from './api.ts';
import { canPush, forgetPush, needsInstall, turnOffPush, turnOnPush } from './notifications.ts';
import { nativeApp, tellNative } from './native.ts';
import { Profile } from './Profile.tsx';
import { CopyRow, Panel, shareUrl, type Act } from './ui.tsx';

export function Settings({ me, act, onClose, onCall }: { me: Me; act: Act; onClose(): void; onCall(domain: string): void }) {
  const [code, setCode] = useState<string | null>(null);
  const onlyDevice = me.devices.length === 1;

  const policy = (value: CallPolicy, label: string) => (
    <label className="choice">
      <input type="radio" name="policy" checked={me.callPolicy === value} onChange={() => act(api.setCallPolicy(value))} />
      {label}
    </label>
  );
  const newCode = () => act(api.createLinkCode().then((r) => setCode(r.code)));
  const signOut = () => {
    if (onlyDevice && !confirm(`This is your only device. To sign in again you will need to add a new DNS record, and your contacts, chats and history will be erased. Sign out?`)) return;
    void act(forgetPush().catch(() => {}).then(() => api.signOutDevice('current')));
  };
  const remove = () => {
    if (confirm(`Take ${me.domain} off M5R? Its contacts, chats and call history will be erased.`)) void act(api.deleteAccount());
  };

  return (
    <Panel title="Settings" onClose={onClose}>
      <Profile me={me} act={act} />

      <section>
        <h3>Your link</h3>
        <p className="note">Anyone who opens this can call or message you. It shows your domain when you post it.</p>
        <dl className="record"><CopyRow label="Link" value={shareUrl(me.domain)} /></dl>
      </section>

      <section>
        <h3>Who can reach you</h3>
        {policy('anyone', 'Anyone on M5R')}
        {policy('contacts', 'Only my contacts')}
        <p className="note">This covers calls, messages and being added to groups. Calls from other people are listed as missed.</p>
      </section>

      <section>
        <h3>Notifications</h3>
        {nativeApp ? (
          <>
            <p className="note">This app rings and shows new messages even when its window is closed.</p>
            <button className="button small" onClick={() => tellNative({ t: 'app-settings' })}>App settings</button>
          </>
        ) : me.push ? (
          <>
            <p className="note">This device rings and shows new messages even when M5R is closed.</p>
            <button className="button small" onClick={() => act(turnOffPush())}>Turn off on this device</button>
          </>
        ) : canPush ? (
          <>
            <p className="note">Get calls and messages on this device even when M5R is closed.</p>
            <button className="button small" onClick={() => act(turnOnPush())}>Turn on notifications</button>
          </>
        ) : (
          <p className="note">
            {needsInstall
              ? 'On an iPhone or iPad, first add M5R to your home screen from the Share menu. Then open it from there and come back to this setting.'
              : 'This browser can’t show notifications while M5R is closed.'}
          </p>
        )}
        {!nativeApp && (
          <p className="note">
            There is also <a href="https://github.com/wypiek/m5r-sip/releases/latest" target="_blank" rel="noopener noreferrer">an M5R app</a> for Windows, macOS, Linux and Android.
          </p>
        )}
      </section>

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

      {me.support && (
        <section>
          <h3>Help</h3>
          <p className="note">Call {me.support} to talk to someone or to leave a voice message.</p>
          <button className="button small" onClick={() => onCall(me.support!)}>Call support</button>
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
    </Panel>
  );
}
