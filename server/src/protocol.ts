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
  | { t: 'changed' };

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
  callPolicy: CallPolicy;
  record: DnsRecord;
  /** Set when the DNS record has disappeared: the domain is released at this time. */
  releaseAt: number | null;
  devices: Device[];
  contacts: Contact[];
  blocks: string[];
  history: HistoryEntry[];
};
