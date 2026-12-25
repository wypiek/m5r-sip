// Wire format shared by the server and every client (web today, native later).
// The web client imports these as types only.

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
  | { t: 'pong' };

export type IceServer = { urls: string[]; username?: string; credential?: string };

export type ServerMessage =
  | { t: 'hello'; domain: string }
  | { t: 'ping' }
  /** Your call is ringing at the other end. */
  | { t: 'calling'; ref: string; callId: string }
  | { t: 'incoming'; callId: string; from: string; video: boolean }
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
  /** You joined or left a chat, or its name, members, or your read position changed: refetch the list. */
  | { t: 'chats' };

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
export type AdminInfo = { inviteOnly: boolean; invites: Invite[]; bans: string[]; accounts: AdminAccount[] };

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
export type Alert = PushPayload | { type: 'hello'; now: number } | { type: 'ping'; now: number };
export type AlertReply = { type: 'pong' } | { type: 'decline'; callId: string };

// --- Messages ---------------------------------------------------------------

export type FileInfo = { id: string; name: string; type: string; size: number };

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
