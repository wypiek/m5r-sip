import type { Clip } from './clips.ts';
import type { Files } from './files.ts';
import type { Hub, Line, Operator } from './hub.ts';
import type { DeskStep, Staff } from './protocol.ts';
import type { Store } from './store.ts';

const MINUTE = 60_000;
/** Without a key for this long, she hangs up. */
const PATIENCE = 5 * MINUTE;

export type SecretaryOptions = {
  /** The support domain. */
  domain: string;
  adminDomains: string[];
  store: Store;
  hub: Hub;
  files: Files;
  /** Write to someone from the support domain. */
  post(to: string, body: string, files: string[]): void;
  onError(err: unknown): void;
  /** How long one staff member's phone rings before the next one's. */
  staffRingMs?: number;
  /** How long to keep someone on hold after nobody picked up. */
  holdMs?: number;
};

type Settings = { staff: string[]; /** Staff who don't want calls right now. */ off: string[]; closed: boolean };

type Session = {
  line: Line;
  staff: boolean;
  at: 'menu' | 'ringing' | 'hold' | 'record' | 'ending' | 'holding' | 'requests' | 'calling';
  /** Callers: when they asked for a person. */
  since: number;
  /** Staff who did not pick up for this caller. */
  tried: Set<string>;
  /** Staff: who they are looking at. */
  about: string | null;
  stepId: number;
  /** The menu as last sent. */
  texts: string;
  timer?: NodeJS.Timeout;
  watch?: NodeJS.Timeout;
};

const CALLER_KEYS = [{ key: '1', label: 'Call available staff member' }, { key: '2', label: 'Leave a voice message' }, { key: '3', label: 'Exit' }];
const BACK = { key: '0', label: 'Back' };

const ago = (ms: number) => {
  const minutes = Math.floor((Date.now() - ms) / MINUTE);
  if (minutes < 1) return 'less than a minute';
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} h`;
  return `${Math.floor(hours / 24)} days`;
};

/**
 * Answers the support domain. Callers can be put through to staff or leave a
 * message; staff who call get to manage all of that.
 *
 * She only decides. The hub moves the calls, and the caller's device does the
 * talking and recording.
 */
export class Secretary implements Operator {
  readonly domain: string;
  #o: SecretaryOptions;
  #sessions = new Map<string, Session>();
  #lastStep = 0;
  /** Staff → when they last got a call, so that everyone gets their share. */
  #turns = new Map<string, number>();

  constructor(o: SecretaryOptions) {
    this.#o = o;
    this.domain = o.domain;
  }

  // --- Settings ------------------------------------------------------------------

  get #settings(): Settings {
    return { staff: [], off: [], closed: false, ...JSON.parse(this.#o.store.getSetting('support') ?? '{}') };
  }
  #change(patch: Partial<Settings>) {
    this.#o.store.setSetting('support', JSON.stringify({ ...this.#settings, ...patch }));
    this.#refresh();
  }

  info(): { domain: string; open: boolean; staff: Staff[] } {
    const { staff, off, closed } = this.#settings;
    const { adminDomains } = this.#o;
    const all = [...adminDomains, ...staff.filter((d) => !adminDomains.includes(d))];
    return { domain: this.domain, open: !closed, staff: all.map((domain) => ({ domain, admin: adminDomains.includes(domain), on: !off.includes(domain) })) };
  }
  setOpen(open: boolean) {
    this.#change({ closed: !open });
  }
  addStaff(domain: string) {
    this.#change({ staff: [...new Set([...this.#settings.staff, domain])] });
  }
  removeStaff(domain: string) {
    const { staff, off } = this.#settings;
    this.#change({ staff: staff.filter((d) => d !== domain), off: off.filter((d) => d !== domain) });
  }

  /** Staff who could take a call this moment, those who had the longest rest first. */
  #available(except: string) {
    return this.info().staff
      .filter((s) => s.on && s.domain !== except && this.#o.hub.isFree(s.domain))
      .map((s) => s.domain)
      .sort((a, b) => (this.#turns.get(a) ?? 0) - (this.#turns.get(b) ?? 0));
  }

  // --- What the hub reports ----------------------------------------------------------

  answer(line: Line) {
    const staff = this.info().staff.some((s) => s.domain === line.caller.domain);
    const s: Session = { line, staff, at: 'menu', since: 0, tried: new Set(), about: null, stepId: 0, texts: '' };
    this.#sessions.set(line.id, s);
    this.#menu(s, staff ? ['staff-welcome', 'staff-options'] : ['welcome', 'options']);
  }

  key(line: Line, key: string) {
    const s = this.#sessions.get(line.id);
    if (!s) return;
    if (s.staff) this.#staffKey(s, key);
    else this.#callerKey(s, key);
  }

  unanswered(line: Line) {
    const s = this.#sessions.get(line.id);
    if (s?.at === 'ringing') this.#putThrough(s);
    if (s?.at === 'calling') this.#showRequest(s, ['not-reached']);
  }

  over(line: Line, connected: boolean) {
    const s = this.#sessions.get(line.id);
    if (!s) return;
    this.#rest(s);
    this.#sessions.delete(line.id);
    const { domain } = line.caller;
    const { store } = this.#o;
    if (s.staff) {
      if (connected && s.at === 'calling') store.deleteSupportRequest(s.about!);
    } else if (connected) store.deleteSupportRequest(domain);
    else if (s.at === 'ringing' || s.at === 'hold') store.putSupportRequest(domain, 'missed');
    // Staff may be looking at this very caller.
    if (!s.staff) for (const other of this.#sessions.values()) if (other.at === 'holding' && other.about === domain) this.#showHolding(other, ['gone']);
    this.#refresh();
  }

  async recorded(line: Line, fileId: string) {
    const s = this.#sessions.get(line.id);
    if (s?.at !== 'record') return;
    const { domain } = line.caller;
    const { files, store } = this.#o;
    const file = files.recording(domain, fileId);
    if (!file) return this.#menu(s, ['options']);
    this.#say(s, 'ending', { title: 'Message sent', say: ['sent'], then: 'end' }, 20_000, () => this.#o.hub.hangUp(line));
    store.putSupportRequest(domain, 'voice');
    try {
      // One person who is there now. If nobody is, everyone, so that it is not left lying with someone on holiday.
      const everyone = this.info().staff.map((x) => x.domain).filter((d) => d !== domain && store.getAccount(d) && !store.isBlocked(d, this.domain));
      const there = this.#available(domain).filter((d) => everyone.includes(d));
      for (const to of there.length ? there.slice(0, 1) : everyone) {
        this.#turns.set(to, Date.now());
        this.#o.post(to, `${domain} left a voice message for support. To call back, call ${this.domain} and press 2.`, [await files.copy(file, this.domain)]);
      }
    } catch (err) {
      this.#o.onError(err);
    }
    this.#refresh();
  }

  // --- People who need help --------------------------------------------------------------

  #callerKey(s: Session, key: string) {
    const { hub } = this.#o;
    if (s.at === 'record') {
      if (key === '0') this.#menu(s, ['options']);
      return;
    }
    if (s.at === 'ending') return;
    if (key === '1' && s.at === 'menu') {
      s.since = Date.now();
      s.tried.clear();
      return this.#putThrough(s);
    }
    if (key === '2') {
      const waited = s.at !== 'menu';
      this.#say(s, 'record', { title: 'Leave a voice message', say: ['record'], then: 'record' });
      if (waited) hub.stopRinging(s.line);
      return this.#refresh();
    }
    if (key === '3') hub.hangUp(s.line);
  }

  /** Ring the next staff member who is there. If nobody is left, wait a little, or say sorry. */
  #putThrough(s: Session) {
    const { hub } = this.#o;
    const waiting = s.at !== 'menu';
    const open = !this.#settings.closed;
    const keys = CALLER_KEYS.slice(1);
    for (const to of open ? this.#available(s.line.caller.domain) : []) {
      if (s.tried.has(to)) continue;
      s.tried.add(to);
      this.#turns.set(to, Date.now());
      this.#rest(s);
      s.at = 'ringing';
      if (!hub.ring(s.line, to, { callee: this.domain }, this.#o.staffRingMs ?? 20_000)) continue;
      // Who is rung makes no difference to the caller, so this is said once.
      if (!waiting) this.#say(s, 'ringing', { title: 'Calling a staff member', keys, say: ['connecting'], then: 'hold' }, 0);
      return this.#refresh();
    }
    // Also when a colleague is in the staff menu, from where they can pick this call up.
    const someone = s.tried.size > 0 || [...this.#sessions.values()].some((x) => x.staff);
    if (!open || !someone) return this.#sorry(s);
    this.#say(s, 'hold', { title: 'On hold', keys, say: ['hold'], then: 'hold' }, this.#o.holdMs ?? 3 * MINUTE, () => this.#sorry(s));
    // Someone may come back in the meantime.
    s.watch = setInterval(() => {
      if (this.#settings.closed) this.#sorry(s);
      else if (this.#available(s.line.caller.domain).some((d) => !s.tried.has(d))) this.#putThrough(s);
    }, 1000);
    this.#refresh();
  }

  #sorry(s: Session) {
    this.#o.store.putSupportRequest(s.line.caller.domain, 'missed');
    this.#menu(s, ['unavailable', 'options'], 'Nobody is available');
  }

  // --- Staff ------------------------------------------------------------------------------

  #staffKey(s: Session, key: string) {
    const { hub, store } = this.#o;
    const me = s.line.caller.domain;
    switch (s.at) {
      case 'menu': {
        const { off, closed } = this.#settings;
        if (key === '1') return this.#showHolding(s);
        if (key === '2') return this.#showRequest(s);
        if (key === '3') {
          const on = off.includes(me);
          this.#change({ off: on ? off.filter((d) => d !== me) : [...off, me] });
          return this.#menu(s, [on ? 'calls-on' : 'calls-off']);
        }
        if (key === '4') {
          this.setOpen(closed);
          return this.#menu(s, [closed ? 'open' : 'closed']);
        }
        if (key === '5') hub.hangUp(s.line);
        return;
      }
      case 'holding': {
        if (key === '0') return this.#menu(s, ['staff-options']);
        if (key === '2') return this.#showHolding(s, [], true);
        if (key !== '1') return;
        const caller = this.#waiting().find((x) => x.line.caller.domain === s.about);
        if (!caller || !hub.join(caller.line, s.line)) this.#showHolding(s, ['gone']);
        return;
      }
      case 'requests': {
        const about = s.about!;
        if (key === '0') return this.#menu(s, ['staff-options']);
        if (key === '2') return this.#showRequest(s, [], true);
        if (key === '3') {
          store.deleteSupportRequest(about);
          return this.#showRequest(s);
        }
        if (key !== '1') return;
        this.#say(s, 'calling', { title: 'Calling', about, say: ['calling'], then: 'hold', keys: [{ key: '0', label: 'Stop calling' }] }, 0);
        if (store.isBlocked(about, this.domain) || !hub.ring(s.line, about, { caller: this.domain }, 45_000)) this.#showRequest(s, ['not-reached']);
        return;
      }
      case 'calling':
        if (key !== '0') return;
        hub.stopRinging(s.line);
        this.#showRequest(s);
    }
  }

  /** Callers who asked for a person and don't have one yet, the longest wait first. */
  #waiting() {
    return [...this.#sessions.values()].filter((s) => !s.staff && (s.at === 'ringing' || s.at === 'hold')).sort((a, b) => a.since - b.since);
  }
  #requests() {
    const waiting = new Set(this.#waiting().map((s) => s.line.caller.domain));
    return this.#o.store.supportRequests().filter((r) => !waiting.has(r.domain));
  }

  #showHolding(s: Session, first: Clip[] = [], next = false) {
    const all = this.#waiting();
    const i = pick(all.map((x) => x.line.caller.domain), s.about, next);
    const caller = all[i];
    if (!caller) return this.#menu(s, [...first, 'nobody-holding']);
    s.about = caller.line.caller.domain;
    this.#say(s, 'holding', {
      title: `On hold (${i + 1} of ${all.length})`, about: s.about, note: `Waiting for ${ago(caller.since)}`,
      say: [...first, 'holding'], keys: [{ key: '1', label: 'Talk to them' }, { key: '2', label: 'Next caller' }, BACK],
    });
  }

  #showRequest(s: Session, first: Clip[] = [], next = false) {
    const all = this.#requests();
    const i = pick(all.map((r) => r.domain), s.about, next);
    const request = all[i];
    if (!request) return this.#menu(s, [...first, 'no-requests']);
    s.about = request.domain;
    const what = request.kind === 'voice' ? 'Left a voice message' : 'Could not get through';
    this.#say(s, 'requests', {
      title: `Needs help (${i + 1} of ${all.length})`, about: s.about, note: `${what} ${ago(request.at)} ago`,
      say: [...first, 'request'], keys: [{ key: '1', label: `Call them as ${this.domain}` }, { key: '2', label: 'Next person' }, { key: '3', label: 'Taken care of' }, BACK],
    });
  }

  // --- Helpers ------------------------------------------------------------------------------

  #menu(s: Session, say: Clip[], title?: string) {
    s.about = null;
    const texts = this.#menuTexts(s);
    s.texts = JSON.stringify(texts);
    this.#say(s, 'menu', { ...texts, ...(title ? { title } : {}), say });
    this.#refresh();
  }

  #menuTexts({ staff, line }: Session) {
    if (!staff) return { title: 'Choose with the keypad', keys: CALLER_KEYS };
    const { off, closed } = this.#settings;
    const on = !off.includes(line.caller.domain);
    return {
      title: 'Support desk',
      note: `Support is ${closed ? 'closed' : 'open'}. Your support calls are ${on ? 'on' : 'off'}.`,
      keys: [
        { key: '1', label: `Callers on hold (${this.#waiting().length})` },
        { key: '2', label: `Call someone back (${this.#requests().length})` },
        { key: '3', label: `Turn my support calls ${on ? 'off' : 'on'}` },
        { key: '4', label: closed ? 'Open support' : 'Close support' },
        { key: '5', label: 'Exit' },
      ],
    };
  }

  /** Keep the numbers in the staff menus right, without saying it all again. */
  #refresh() {
    for (const s of this.#sessions.values()) {
      if (!s.staff || s.at !== 'menu') continue;
      const texts = this.#menuTexts(s);
      if (s.texts === (s.texts = JSON.stringify(texts))) continue;
      this.#o.hub.say(s.line, { id: s.stepId, about: null, note: '', say: [], then: 'wait', ...texts });
    }
  }

  #rest(s: Session) {
    clearTimeout(s.timer);
    clearInterval(s.watch);
  }

  /** `limit` 0 means that something else is going to end it. */
  #say(s: Session, at: Session['at'], step: Partial<DeskStep> & Pick<DeskStep, 'title' | 'say'>, limit = PATIENCE, onLimit = () => this.#o.hub.hangUp(s.line)) {
    this.#rest(s);
    s.at = at;
    s.stepId = ++this.#lastStep;
    if (limit) s.timer = setTimeout(onLimit, limit);
    this.#o.hub.say(s.line, { id: s.stepId, about: null, note: '', keys: [], then: 'wait', ...step });
  }
}

/** Stay with the one on screen, or go on to the next. Starts over at the end. */
function pick(all: string[], current: string | null, next: boolean) {
  const i = current === null ? -1 : all.indexOf(current);
  return i < 0 ? 0 : (i + (next ? 1 : 0)) % all.length;
}
