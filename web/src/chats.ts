import type { Chat, Message, SendMessage, ServerMessage } from '../../server/src/protocol.ts';
import { api, ApiError } from './api.ts';
import { clearNotifications } from './notifications.ts';
import { play } from './sounds.ts';

export type Pending = {
  nonce: string;
  /** Which conversation it shows up in: a chat id, or `@domain`. */
  key: string;
  body: string;
  files: File[];
  sentAt: number;
  error: string | null;
};
export type Thread = { messages: Message[]; more: boolean };
export type ChatsState = {
  /** null until loaded. */
  list: Chat[] | null;
  threads: Record<string, Thread>;
  pending: Pending[];
};

const EMPTY: ChatsState = { list: null, threads: {}, pending: [] };

/** `/chats/@alice.com` is the chat with that person, even before anything was written. */
export const pathOf = (chat: Chat) => `/chats/${chat.peer ? `@${chat.peer}` : chat.id}`;

/** Conversations, outside React. Subscribe with `useSyncExternalStore`. */
export class Chats {
  state = EMPTY;
  me = '';
  /** The chat on screen, if any. */
  active: string | null = null;
  /** Someone wrote, and it is not on screen. */
  onNews: (message: Message) => void = () => {};
  #listeners = new Set<() => void>();
  #refreshing: Promise<void> | null = null;
  #stale = false;

  subscribe = (fn: () => void) => {
    this.#listeners.add(fn);
    return () => void this.#listeners.delete(fn);
  };
  snapshot = () => this.state;

  reset(me: string) {
    this.me = me;
    this.#set(EMPTY);
  }

  find(key: string) {
    return this.state.list?.find((c) => (key.startsWith('@') ? c.peer === key.slice(1) : c.id === key));
  }

  // --- Staying up to date --------------------------------------------------------

  onEvent(msg: ServerMessage) {
    if (msg.t === 'hello') {
      // We may have missed things while disconnected.
      const { active } = this;
      this.#set({ threads: active && this.state.threads[active] ? { [active]: this.state.threads[active] } : {} });
      void this.refresh();
      if (active) void this.load(active);
    } else if (msg.t === 'chats') {
      void this.refresh();
    } else if (msg.t === 'message') {
      this.#store(msg.message);
      void this.refresh().then(() => this.#announce(msg.message));
    }
  }

  #announce(message: Message) {
    const { chatId, sender, deleted, event } = message;
    if (sender === this.me || deleted || event || this.find(chatId)?.muted) return;
    if (chatId === this.active && !document.hidden) return;
    play('message');
    this.onNews(message);
  }

  /** Reload the list. Calls made while one is under way are merged into a single repeat. */
  refresh(): Promise<void> {
    if (this.#refreshing) {
      this.#stale = true;
      return this.#refreshing;
    }
    const run = async () => {
      do {
        this.#stale = false;
        const list = await api.chats();
        this.#set({ list });
      } while (this.#stale);
    };
    this.#refreshing = run().catch(() => {}).finally(() => (this.#refreshing = null));
    return this.#refreshing;
  }

  /** Load the newest messages and join them to what is already there. */
  async load(id: string) {
    const page = await api.messages(id).catch(() => null);
    if (!page) return;
    const old = this.state.threads[id];
    const joins = old && page.messages[0] && old.messages.some((m) => m.id === page.messages[0]!.id);
    this.#setThread(id, joins ? { messages: merge(old.messages, page.messages), more: old.more } : page);
  }

  async loadOlder(id: string) {
    const thread = this.state.threads[id];
    if (!thread?.more) return;
    const page = await api.messages(id, thread.messages[0]?.id);
    const now = this.state.threads[id];
    if (now) this.#setThread(id, { messages: merge(page.messages, now.messages), more: page.more });
  }

  markRead(id: string) {
    const chat = this.find(id);
    if (!chat?.unread || !chat.last || document.hidden) return;
    this.#set({ list: this.state.list!.map((c) => (c === chat ? { ...c, unread: 0 } : c)) });
    void api.markRead(id, chat.last.id).catch(() => {});
    void clearNotifications(id);
  }

  // --- Writing ---------------------------------------------------------------------

  send(key: string, body: string, files: File[]) {
    const item: Pending = { nonce: crypto.randomUUID(), key, body, files, sentAt: Date.now(), error: null };
    this.#set({ pending: [...this.state.pending, item] });
    void this.#deliver(item);
  }

  retry(nonce: string) {
    const item = this.state.pending.find((p) => p.nonce === nonce);
    if (!item) return;
    this.#updatePending(nonce, { error: null });
    void this.#deliver(item);
  }

  discard(nonce: string) {
    this.#set({ pending: this.state.pending.filter((p) => p.nonce !== nonce) });
  }

  async #deliver({ nonce, key, body, files }: Pending) {
    const to: SendMessage['to'] = key.startsWith('@') ? { domain: key.slice(1) } : { chatId: key };
    try {
      const ids: string[] = [];
      for (const file of files) ids.push((await api.upload(file)).id);
      const message = await api.send({ to, body, files: ids, nonce });
      if (!this.find(message.chatId)) await this.refresh();
      this.#store(message, true);
      this.discard(nonce);
      void this.refresh();
    } catch (err) {
      this.#updatePending(nonce, { error: err instanceof ApiError ? err.message : 'Could not be sent.' });
    }
  }

  // --- Internals ---------------------------------------------------------------------

  #updatePending(nonce: string, patch: Partial<Pending>) {
    this.#set({ pending: this.state.pending.map((p) => (p.nonce === nonce ? { ...p, ...patch } : p)) });
  }

  #store(message: Message, create = false) {
    const thread = this.state.threads[message.chatId] ?? (create ? { messages: [], more: true } : null);
    if (thread) this.#setThread(message.chatId, { ...thread, messages: merge(thread.messages, [message]) });
  }

  #setThread(id: string, thread: Thread) {
    // Whatever has arrived is no longer waiting to be sent, even if we never got the confirmation.
    const arrived = new Set(thread.messages.filter((m) => m.sender === this.me).map((m) => m.nonce));
    this.#set({
      threads: { ...this.state.threads, [id]: thread },
      pending: this.state.pending.filter((p) => !arrived.has(p.nonce)),
    });
  }

  #set(patch: Partial<ChatsState>) {
    this.state = { ...this.state, ...patch };
    for (const fn of [...this.#listeners]) fn();
  }
}

/** Both sorted by id; the second wins where they overlap. */
function merge(a: Message[], b: Message[]) {
  const byId = new Map(a.map((m) => [m.id, m]));
  for (const m of b) byId.set(m.id, m);
  return [...byId.values()].sort((x, y) => x.id - y.id);
}
