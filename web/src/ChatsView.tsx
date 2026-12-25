import { ArrowLeft, BellOff, Download, Info, Paperclip, Phone as PhoneIcon, SendHorizontal, SquarePen, Trash2, Users, Video, X } from 'lucide-react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { Chat, FileInfo, Me, Message } from '../../server/src/protocol.ts';
import { api } from './api.ts';
import { ChatInfo, NewGroup } from './ChatInfo.tsx';
import { Face } from './Face.tsx';
import { pathOf, type Chats, type ChatsState, type Pending } from './chats.ts';
import type { Phone } from './phone.ts';
import { go, linkTo } from './router.ts';
import { duration, when, type Act } from './ui.tsx';
import { Voice } from './Voice.tsx';

/**
 * A name to show next to the domain, or ''. Where there is no room for the
 * domain, `full` is the one to use: people can call themselves anything.
 */
export type Names = { (domain: string): string; full(domain: string): string };
type Common = { me: Me; chats: Chats; state: ChatsState; nameOf: Names; act: Act };

export const titleOf = (chat: Chat, nameOf: Names) => (chat.kind === 'group' ? chat.name : nameOf.full(chat.peer!));

function eventText({ event, sender, body }: Message, me: string, nameOf: Names) {
  const who = (d: string) => (d === me ? 'You' : nameOf.full(d));
  const whom = (d: string) => (d === me ? 'you' : nameOf.full(d));
  switch (event) {
    case 'created': return `${who(sender)} created the group`;
    case 'renamed': return `${who(sender)} named the group “${body}”`;
    case 'added': return `${who(sender)} added ${whom(body)}`;
    case 'removed': return `${who(sender)} removed ${whom(body)}`;
    case 'left': return `${who(sender)} left`;
    case 'new-owner': return `${sender} signed up again and may have a new owner. Make sure you know who you are talking to.`;
    default: return '';
  }
}

export function summary(m: Message, chat: Chat, me: string, nameOf: Names) {
  if (m.event) return eventText(m, me, nameOf);
  const text = m.deleted ? 'Message deleted' : m.body || (m.files[0]?.seconds ? `Voice message (${duration(m.files[0].seconds)})` : m.files.length === 1 ? m.files[0]!.name : `${m.files.length} files`);
  if (m.sender === me) return `You: ${text}`;
  return chat.kind === 'group' ? `${nameOf.full(m.sender)}: ${text}` : text;
}

export function ChatsView({ path, phone, ...common }: Common & { path: string; phone: Phone }) {
  const { me, chats, state, nameOf } = common;
  const [creating, setCreating] = useState(false);
  const param = decodeURIComponent(path.split('/')[2] ?? '');
  const chat = param ? chats.find(param) : undefined;

  // Notifications link to a chat's id; give direct chats their readable address.
  useEffect(() => {
    if (chat?.peer && !param.startsWith('@')) go(pathOf(chat), { replace: true });
  }, [chat, param]);

  return (
    <main className="chats">
      <section className="chat-list" aria-label="Chats">
        <h1>Chats <button className="button small" onClick={() => setCreating(true)}><SquarePen size={18} /> New group</button></h1>
        {state.list?.length === 0 && <p className="empty">No chats yet. To write to someone, type their domain on the phone and choose Message.</p>}
        <ul>
          {state.list?.map((c) => (
            <li key={c.id}>
              <a {...linkTo(pathOf(c))} aria-current={c === chat ? 'page' : undefined}>
                {c.peer ? <Face domain={c.peer} name={nameOf(c.peer)} /> : <span className="face" aria-hidden="true"><Users size={18} /></span>}
                <span className="chat-title"><span>{titleOf(c, nameOf)}</span>{c.muted && <BellOff size={15} aria-label="Muted" />}</span>
                {c.last && <time dateTime={new Date(c.last.sentAt).toISOString()}>{when(c.last.sentAt)}</time>}
                <span className="chat-last">{c.last && summary(c.last, c, me.domain, nameOf)}</span>
                {c.unread > 0 && <span className="badge" aria-label={`${c.unread} unread`}>{c.unread > 99 ? '99+' : c.unread}</span>}
              </a>
            </li>
          ))}
        </ul>
      </section>
      {param && state.list
        ? (chat || param.startsWith('@')
          ? <Conversation key={chat?.id ?? param} param={param} chat={chat} phone={phone} {...common} />
          : <p className="chat-none">You are not in this chat.</p>)
        : <p className="chat-none">{param ? '' : 'Choose a chat.'}</p>}
      {creating && <NewGroup me={me} chats={chats} onClose={() => setCreating(false)} />}
    </main>
  );
}

export const sameDay = (a: number, b: number) => new Date(a).toDateString() === new Date(b).toDateString();
export const dayName = (ms: number) => {
  const days = Math.round((new Date().setHours(0, 0, 0, 0) - new Date(ms).setHours(0, 0, 0, 0)) / 86_400_000);
  if (days < 2) return days ? 'Yesterday' : 'Today';
  return new Date(ms).toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long', ...(days > 300 ? { year: 'numeric' } : {}) });
};

function Conversation({ param, chat, phone, me, chats, state, nameOf, act }: Common & { param: string; chat: Chat | undefined; phone: Phone }) {
  const [info, setInfo] = useState(false);
  const id = chat?.id;
  const peer = chat ? chat.peer : param.slice(1);
  const thread = id ? state.threads[id] : undefined;
  const messages = thread?.messages ?? [];
  const pending = state.pending.filter((p) => p.key === id || p.key === `@${peer}`);
  const title = chat?.kind === 'group' ? chat.name : nameOf(peer!) || peer!;
  const last = messages.at(-1)?.id;

  useEffect(() => {
    if (!id) return;
    chats.active = id;
    void chats.load(id);
    return () => {
      chats.active = null;
    };
  }, [id, chats]);

  useEffect(() => {
    if (!id) return;
    const read = () => chats.markRead(id);
    read();
    document.addEventListener('visibilitychange', read);
    return () => document.removeEventListener('visibilitychange', read);
  }, [id, chats, last, chat?.unread]);

  // Stay at the bottom unless the reader scrolled up; keep their place when older messages load above.
  const scroller = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const height = useRef(0);
  const first = messages[0]?.id;
  useLayoutEffect(() => {
    const el = scroller.current!;
    if (!stick.current) el.scrollTop += el.scrollHeight - height.current;
    height.current = el.scrollHeight;
  }, [first]);
  useEffect(() => {
    const el = scroller.current!;
    const settle = () => {
      if (stick.current) el.scrollTop = el.scrollHeight;
      height.current = el.scrollHeight;
    };
    const observer = new ResizeObserver(settle);
    observer.observe(content.current!);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  const loading = useRef(false);
  const onScroll = async () => {
    const el = scroller.current!;
    stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
    if (el.scrollTop < 300 && id && thread?.more && !loading.current) {
      loading.current = true;
      await chats.loadOlder(id).catch(() => {});
      loading.current = false;
    }
  };

  const send = (body: string, files: File[]) => {
    stick.current = true;
    chats.send(peer ? `@${peer}` : id!, body, files);
  };

  return (
    <section className="conversation" aria-label={title}>
      <header>
        <a className="icon-button back" {...linkTo('/chats')} aria-label="Back to chats"><ArrowLeft size={22} /></a>
        {peer && <Face domain={peer} name={nameOf(peer)} />}
        <div className="conversation-title">
          <h2>{title}</h2>
          <p>{chat?.kind === 'group' ? `${chat.members.length} ${chat.members.length === 1 ? 'person' : 'people'}` : title !== peer && peer}</p>
        </div>
        {peer && <button className="icon-button go" onClick={() => phone.dial(peer, false)} aria-label={`Call ${title}`}><PhoneIcon size={21} /></button>}
        {peer && peer !== me.support && <button className="icon-button go" onClick={() => phone.dial(peer, true)} aria-label={`Video call ${title}`}><Video size={23} /></button>}
        {chat && <button className="icon-button" onClick={() => setInfo(true)} aria-label="Chat details"><Info size={22} /></button>}
      </header>

      <div className="scroller" ref={scroller} onScroll={onScroll} tabIndex={0} role="log" aria-label="Messages">
        <div ref={content} className="messages">
          {!chat && !pending.length && <p className="chat-start">Write the first message to {title}.</p>}
          {messages.map((m, i) => {
            const prev = messages[i - 1];
            const newDay = !prev || !sameDay(prev.sentAt, m.sentAt);
            const mine = m.sender === me.domain;
            const follows = !newDay && prev.sender === m.sender && !prev.event && m.sentAt - prev.sentAt < 5 * 60_000;
            return (
              <div key={m.id} className="entry">
                {newDay && <p className="day">{dayName(m.sentAt)}</p>}
                {m.event ? <p className={`event ${m.event}`}>{eventText(m, me.domain, nameOf)}</p> : (
                  <div className={`message${mine ? ' mine' : ''}${follows ? ' follows' : ''}`}>
                    {!mine && !follows && chat?.kind === 'group' && <p className="sender"><Face domain={m.sender} name={nameOf(m.sender)} />{nameOf.full(m.sender)}</p>}
                    <div className="bubble-row">
                      <div className={m.deleted ? 'bubble deleted' : 'bubble'}>
                        {m.deleted ? 'Message deleted' : <>{m.files.map((f) => <Attachment key={f.id} file={f} />)}{m.body && <p><Linked text={m.body} /></p>}</>}
                      </div>
                      {mine && !m.deleted && (
                        <button className="icon-button delete" aria-label="Delete message" onClick={() => confirm('Delete this message for everyone?') && act(api.deleteMessage(m.id))}><Trash2 size={17} /></button>
                      )}
                    </div>
                    <time dateTime={new Date(m.sentAt).toISOString()}>{new Date(m.sentAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</time>
                  </div>
                )}
              </div>
            );
          })}
          {pending.map((p) => <PendingMessage key={p.nonce} item={p} chats={chats} />)}
        </div>
      </div>

      {peer === me.support ? <p className="no-composer">Nobody reads answers written here. To help someone, call {peer}.</p> : <Composer key={param} draftKey={peer ? `@${peer}` : id!} onSend={send} />}
      {info && chat && <ChatInfo me={me} chat={chat} nameOf={nameOf} act={act} chats={chats} onClose={() => setInfo(false)} />}
    </section>
  );
}

function PendingMessage({ item, chats }: { item: Pending; chats: Chats }) {
  return (
    <div className="entry">
      <div className="message mine pending">
        <div className="bubble">
          {item.files.map((f, i) => <span key={i} className="file"><Paperclip size={18} /><span>{f.name}</span></span>)}
          {item.body && <p>{item.body}</p>}
        </div>
        {item.error
          ? <p className="problem" role="alert">{item.error} <button className="text-button" onClick={() => chats.retry(item.nonce)}>Try again</button> <button className="text-button" onClick={() => chats.discard(item.nonce)}>Discard</button></p>
          : <time>Sending</time>}
      </div>
    </div>
  );
}

/** Web addresses become links. Everything else stays exactly as typed. */
function Linked({ text }: { text: string }): ReactNode {
  return text.split(/(https?:\/\/[^\s<>"]+[^\s<>".,;:!?')\]])/g).map((part, i) =>
    i % 2 ? <a key={i} href={part} target="_blank" rel="noopener noreferrer">{part}</a> : part);
}

const fileSize = (n: number) => (n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);

function Picture({ file, url }: { file: FileInfo; url: string }) {
  const dialog = useRef<HTMLDialogElement>(null);
  return (
    <>
      <button className="picture" onClick={() => dialog.current!.showModal()} aria-label={`View ${file.name}`}><img src={url} alt={file.name} loading="lazy" /></button>
      <dialog ref={dialog} className="viewer" aria-label={file.name} onClick={(e) => e.target === e.currentTarget && dialog.current!.close()}>
        <img src={url} alt={file.name} />
        <div>
          <a className="icon-button" href={url} download={file.name} aria-label="Download"><Download size={22} /></a>
          <button className="icon-button" onClick={() => dialog.current!.close()} aria-label="Close"><X size={22} /></button>
        </div>
      </dialog>
    </>
  );
}

function Attachment({ file }: { file: FileInfo }) {
  const url = `/api/files/${file.id}`;
  if (file.seconds) return <Voice url={url} seconds={file.seconds} />;
  if (/^image\/(png|jpeg|gif|webp|avif)$/.test(file.type)) {
    return <Picture file={file} url={url} />;
  }
  return (
    <a className="file" href={url} download={file.name}>
      <Download size={18} /><span>{file.name}<small>{fileSize(file.size)}</small></span>
    </a>
  );
}

const drafts = new Map<string, string>();

function Composer({ draftKey, onSend }: { draftKey: string; onSend(body: string, files: File[]): void }) {
  const [body, setBody] = useState(() => drafts.get(draftKey) ?? '');
  const [files, setFiles] = useState<File[]>([]);
  const picker = useRef<HTMLInputElement>(null);
  const touch = useMemo(() => matchMedia('(pointer: coarse)').matches, []);

  const change = (text: string) => {
    drafts.set(draftKey, text);
    setBody(text);
  };
  const add = (list: FileList | null) => setFiles((old) => [...old, ...(list ?? [])].slice(0, 10));
  const submit = () => {
    if (!body.trim() && !files.length) return;
    onSend(body.trim(), files);
    change('');
    setFiles([]);
  };

  return (
    <form className="composer" onSubmit={(e) => { e.preventDefault(); submit(); }}>
      {files.length > 0 && (
        <ul className="attached">
          {files.map((f, i) => (
            <li key={i}><span>{f.name}</span>
              <button type="button" className="icon-button" aria-label={`Remove ${f.name}`} onClick={() => setFiles(files.filter((x) => x !== f))}><X size={16} /></button>
            </li>
          ))}
        </ul>
      )}
      <input ref={picker} type="file" multiple hidden onChange={(e) => { add(e.target.files); e.target.value = ''; }} />
      <button type="button" className="icon-button" aria-label="Attach files" onClick={() => picker.current!.click()}><Paperclip size={22} /></button>
      <textarea
        value={body} rows={1} maxLength={4000} placeholder="Message" aria-label="Message" autoFocus={!touch}
        onChange={(e) => change(e.target.value)}
        onPaste={(e) => {
          if (!e.clipboardData.files.length) return;
          e.preventDefault();
          add(e.clipboardData.files);
        }}
        onKeyDown={(e) => {
          if (e.key !== 'Enter' || e.shiftKey || touch || e.nativeEvent.isComposing) return;
          e.preventDefault();
          submit();
        }}
      />
      <button className="icon-button send" aria-label="Send" disabled={!body.trim() && !files.length}><SendHorizontal size={22} /></button>
    </form>
  );
}
