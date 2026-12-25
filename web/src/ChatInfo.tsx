import { useState, type FormEvent } from 'react';
import type { Chat, Me } from '../../server/src/protocol.ts';
import { api } from './api.ts';
import { Face } from './Face.tsx';
import type { Chats } from './chats.ts';
import type { Names } from './ChatsView.tsx';
import { go } from './router.ts';
import { Panel, type Act } from './ui.tsx';

export function ChatInfo({ me, chat, nameOf, act, chats, onClose }: { me: Me; chat: Chat; nameOf: Names; act: Act; chats: Chats; onClose(): void }) {
  const [name, setName] = useState(chat.name);
  const [domain, setDomain] = useState('');
  const group = chat.kind === 'group';
  const admin = group && !!chat.members.find((m) => m.domain === me.domain)?.admin;

  const change = async (work: Promise<unknown>) => {
    const ok = await act(work);
    await chats.refresh();
    return ok;
  };
  const leave = async () => {
    const question = group
      ? `Leave “${chat.name}”? You won't see its messages any more.`
      : `Delete this chat? The messages disappear for you, but ${chat.peer} keeps their copy.`;
    if (!confirm(question)) return;
    if (await change(api.leaveChat(chat.id))) go('/chats', { replace: true });
  };

  return (
    <Panel title={group ? 'Group' : 'Chat'} onClose={onClose}>
      {admin && (
        <section>
          <h3>Name</h3>
          <form className="inline" onSubmit={(e) => { e.preventDefault(); void change(api.renameGroup(chat.id, name)); }}>
            <input value={name} onChange={(e) => setName(e.target.value)} aria-label="Group name" maxLength={80} />
            <button className="button small" disabled={!name.trim() || name === chat.name}>Rename</button>
          </form>
        </section>
      )}
      {group && (
        <section>
          <h3>People</h3>
          <ul className="plain">
            {chat.members.map((m) => (
              <li key={m.domain}>
                <Face domain={m.domain} name={nameOf(m.domain)} />
                <span>{m.domain === me.domain ? 'You' : nameOf(m.domain) || m.domain}<small>{[m.domain === me.domain || nameOf(m.domain) ? m.domain : '', m.admin ? 'Admin' : ''].filter(Boolean).join(', ')}</small></span>
                {admin && m.domain !== me.domain && <button className="text-button" onClick={() => change(api.removeMember(chat.id, m.domain))}>Remove</button>}
              </li>
            ))}
          </ul>
          {admin && (
            <form className="inline" onSubmit={async (e) => { e.preventDefault(); if (await change(api.addMember(chat.id, domain))) setDomain(''); }}>
              <input value={domain} onChange={(e) => setDomain(e.target.value.trim())} placeholder="alice.com" aria-label="Domain to add" inputMode="url" autoCapitalize="none" spellCheck={false} />
              <button className="button small" disabled={!domain}>Add</button>
            </form>
          )}
          {admin && <p className="note">People you add only see messages from then on.</p>}
        </section>
      )}
      <section>
        <label className="choice">
          <input type="checkbox" checked={chat.muted} onChange={(e) => change(api.mute(chat.id, e.target.checked))} />
          Mute notifications from this chat
        </label>
      </section>
      <section className="row-links">
        <button className="text-button danger" onClick={leave}>{group ? 'Leave group' : 'Delete chat'}</button>
      </section>
    </Panel>
  );
}

export function NewGroup({ me, chats, onClose }: { me: Me; chats: Chats; onClose(): void }) {
  const [name, setName] = useState('');
  const [domain, setDomain] = useState('');
  /** Typed in by hand, on top of the contacts. */
  const [others, setOthers] = useState<string[]>([]);
  const [chosen, setChosen] = useState<string[]>([]);
  const [error, setError] = useState('');
  const people = [...others.map((d) => ({ domain: d, name: '' })), ...me.contacts.filter((c) => !others.includes(c.domain))];

  const toggle = (d: string) => setChosen(chosen.includes(d) ? chosen.filter((x) => x !== d) : [...chosen, d]);
  const add = (e: FormEvent) => {
    e.preventDefault();
    const d = domain.toLowerCase();
    if (!d) return;
    if (!people.some((p) => p.domain === d)) setOthers([d, ...others]);
    if (!chosen.includes(d)) setChosen([...chosen, d]);
    setDomain('');
  };
  const create = async () => {
    try {
      const { id } = await api.createGroup(name, chosen);
      await chats.refresh();
      onClose();
      go(`/chats/${id}`);
    } catch (err) {
      setError((err as Error).message);
    }
  };

  return (
    <Panel title="New group" onClose={onClose}>
      <section>
        <label className="field">Name<input value={name} onChange={(e) => setName(e.target.value)} maxLength={80} /></label>
      </section>
      <section>
        <h3>People</h3>
        <form className="inline" onSubmit={add}>
          <input value={domain} onChange={(e) => setDomain(e.target.value.trim())} placeholder="alice.com" aria-label="Domain to add" inputMode="url" autoCapitalize="none" spellCheck={false} />
          <button className="button small" disabled={!domain}>Add</button>
        </form>
        {people.map((p) => (
          <label key={p.domain} className="choice">
            <input type="checkbox" checked={chosen.includes(p.domain)} onChange={() => toggle(p.domain)} />
            <span>{p.name || p.domain}{p.name && <small>{p.domain}</small>}</span>
          </label>
        ))}
      </section>
      <section>
        {error && <p className="problem" role="alert">{error}</p>}
        <button className="button main" disabled={!name.trim() || !chosen.length} onClick={create}>Create group</button>
      </section>
    </Panel>
  );
}
