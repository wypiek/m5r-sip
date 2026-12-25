// Wire format shared by the server and every client (web today, native later).
// The web client imports these as types only.
import type { Clip } from './clips.ts';

/** Why a call stopped, from the point of view of whoever receives it. */
export type EndReason =
  | 'ended' // hung up after being answered
  | 'cancelled' // the caller gave up while it was ringing
  | 'declined'
  | 'no-answer'
  | 'busy'
  | 'unavailable' // offline, or not taking calls from this domain
  | 'not-found' // nobody has claimed that domain
  | 'answered-elsewhere' // another of your own devices took or declined it
  | 'already-in-call'
  | 'rate-limited'
  | 'invalid'
  | 'lost'; // a side dropped off and did not come back

export type ClientMessage =
  | { t: 'call'; ref: string; to: string; video: boolean }
  | { t: 'accept'; callId: string }
  | { t: 'hangup'; callId: string }
  | { t: 'signal'; callId: string; data: unknown }
  /** Re-attach to a call after the socket dropped. */
  | { t: 'resume'; callId: string }
  /** Whether someone is looking at this device right now. */
  | { t: 'visible'; visible: boolean }
  /** Pressed on the keypad while talking to the secretary. */
  | { t: 'key'; callId: string; key: string }
  /** What was recorded for the secretary is uploaded. */
  | { t: 'recorded'; callId: string; file: string }
  | { t: 'pong' };

export type IceServer = { urls: string[]; username?: string; credential?: string };

export type ServerMessage =
  | { t: 'hello'; domain: string }
  | { t: 'ping' }
  /** Your call is ringing at the other end. */
  | { t: 'calling'; ref: string; callId: string }
  /** `via` is the support domain, when the secretary puts someone through. */
  | { t: 'incoming'; callId: string; from: string; video: boolean; via: string | null }
  /** The secretary answered your call, or goes on to something else. */
  | { t: 'desk'; callId: string; ref: string; peer: string; step: DeskStep }
  /**
   * The call is connected and media can be negotiated. Sent again after a
   * `resume`, in which case an existing peer connection should be kept.
   */
  | { t: 'accepted'; callId: string; ref: string | null; peer: string; role: 'caller' | 'callee'; ice: IceServer[] }
  /** The other side came back after its socket dropped. */
  | { t: 'peer-resumed'; callId: string }
  | { t: 'signal'; callId: string; data: unknown }
  | { t: 'ended'; callId: string | null; ref: string | null; reason: EndReason }
  /** Contacts, blocks, devices or history changed: refetch. */
  | { t: 'changed' }
  /** A new message, or a changed version of one you already have. */
  | { t: 'message'; message: Message }
  /** Someone you know changed their name or picture. */
  | { t: 'person'; person: Person }
  /** You joined or left a chat, or its name, members, or your read position changed: refetch the list. */
  | { t: 'chats' };

/**
 * One moment in a call with the secretary. There is no media on the server: the
 * caller's own device plays the recordings, records messages and sends the keys.
 */
export type DeskStep = {
  /** The same again means that only the texts changed. */
  id: number;
  title: string;
  /** The domain this is about, for staff. */
  about: string | null;
  note: string;
  say: Clip[];
  keys: { key: string; label: string }[];
  /** After speaking: wait for a key, play music, record a message, or hang up. */
  then: 'wait' | 'hold' | 'record' | 'end';
};

/** How people present themselves. Anyone can pick any name, so never show it without the domain. */
export type Person = { domain: string; name: string; /** Load it from `/api/photos/…`. */ photo: string | null };

export type CallPolicy = 'anyone' | 'contacts';

export type DnsRecord = { type: 'TXT'; name: string; value: string };

export type Claim = { id: string; secret: string; domain: string; record: DnsRecord; expiresAt: number; taken: boolean };
export type ClaimCheck = { status: 'verified'; domain: string } | { status: 'pending' | 'dns-error' };

export type Device = { id: string; label: string; createdAt: number; lastSeen: number; current: boolean };
export type Contact = { domain: string; name: string };
export type HistoryEntry = {
  id: number;
  peer: string;
  direction: 'in' | 'out';
  outcome: 'answered' | 'missed' | 'declined' | 'cancelled' | 'no-answer' | 'busy' | 'unavailable';
  video: boolean;
  startedAt: number;
  /** Seconds spent talking, 0 if it was never answered. */
  duration: number;
};

export type Me = {
  domain: string;
  name: string;
  photo: string | null;
  /** The domain that the secretary answers, if this server has one. */
  support: string | null;
  /** May use the admin page. */
  admin: boolean;
  /** This device gets push notifications. */
  push: boolean;
  callPolicy: CallPolicy;
  record: DnsRecord;
  /** Set when the DNS record has disappeared: the domain is released at this time. */
  releaseAt: number | null;
  devices: Device[];
  contacts: Contact[];
  blocks: string[];
  history: HistoryEntry[];
};

/** What anyone may know before signing in. */
export type Info = { inviteOnly: boolean; pushKey: string; maxFileBytes: number };

export type Invite = { code: string; note: string; createdAt: number; usedBy: string | null };
export type AdminAccount = { domain: string; createdAt: number; devices: number; lastSeen: number | null };
/** People who answer calls to the support domain. Admins always do. */
export type Staff = { domain: string; admin: boolean; /** Not switched off by themselves. */ on: boolean };
export type AdminInfo = { support: { domain: string; open: boolean; staff: Staff[] } | null; inviteOnly: boolean; invites: Invite[]; bans: string[]; accounts: AdminAccount[] };

/** What arrives in the service worker. */
export type PushPayload =
  /** `name` is what the person being called saved for the caller, or ''. */
  | { type: 'call'; callId: string; from: string; name: string; video: boolean }
  | { type: 'call-over'; callId: string; from: string; name: string; missed: boolean }
  | { type: 'message'; chatId: string; title: string; body: string };

/**
 * What the Android app hears on `/ws/alerts`, which it keeps open while M5R
 * itself is closed. `now` is the server's clock: the app passes the latest one
 * as `?since=` when it reconnects, to hear what it missed.
 */
export type Alert = (PushPayload | { type: 'hello' } | { type: 'ping' }) & { now: number };
export type AlertReply = { type: 'pong' } | { type: 'decline'; callId: string };

// --- Messages ---------------------------------------------------------------

export type FileInfo = { id: string; name: string; type: string; size: number; /** Voice messages only: how long it is. */ seconds: number | null };

export type ChatEvent =
  | 'created'
  | 'renamed' // body: the new name
  | 'added' // body: who
  | 'removed' // body: who
  | 'left'
  /** `sender` signed up from scratch. It may have a new owner. */
  | 'new-owner';

export type Message = {
  /** Increases over time, across all chats. */
  id: number;
  chatId: string;
  sender: string;
  /** null for something a person wrote. */
  event: ChatEvent | null;
  body: string;
  files: FileInfo[];
  sentAt: number;
  deleted: boolean;
  /** As given in `SendMessage`, so the sender can match it with what they are waiting for. */
  nonce: string | null;
};

export type Member = { domain: string; admin: boolean };

export type Chat = {
  id: string;
  kind: 'direct' | 'group';
  /** Groups only. */
  name: string;
  /** Direct chats only: the other person. */
  peer: string | null;
  members: Member[];
  muted: boolean;
  last: Message | null;
  unread: number;
};

export type SendMessage = {
  /** An existing chat, or a domain to write to directly. */
  to: { chatId: string } | { domain: string };
  body: string;
  files: string[];
  /** Chosen by the client. Sending the same one again does not post twice. */
  nonce: string;
};

export const MAX_MESSAGE_LENGTH = 4000;
export const MAX_FILES_PER_MESSAGE = 10;
export const MAX_GROUP_SIZE = 100;
