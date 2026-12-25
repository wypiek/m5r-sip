import type { AdminInfo, CallPolicy, Chat, Claim, ClaimCheck, FileInfo, Info, Invite, Me, Message, Person, SendMessage } from '../../server/src/protocol.ts';

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      method,
      headers: body === undefined ? {} : { 'content-type': body instanceof File ? 'application/octet-stream' : 'application/json' },
      body: body === undefined ? undefined : body instanceof File ? body : JSON.stringify(body),
    });
  } catch {
    throw new ApiError(0, "Can't reach M5R. Check your connection.");
  }
  const data = res.headers.get('content-type')?.includes('json') ? await res.json() : null;
  if (res.ok) return data as T;
  if (res.status === 429 && !data?.error?.startsWith('You are')) throw new ApiError(429, 'Too many tries. Wait a few minutes.');
  throw new ApiError(res.status, data?.error ?? 'M5R had a problem. Try again in a moment.');
}

const seg = encodeURIComponent;

export const api = {
  info: () => request<Info>('GET', '/api/info'),
  me: () => request<Me>('GET', '/api/me'),
  claim: (domain: string, invite?: string) => request<Claim>('POST', '/api/claims', { domain, invite }),
  checkClaim: (c: Pick<Claim, 'id' | 'secret'>) => request<ClaimCheck>('POST', `/api/claims/${seg(c.id)}/check`, { secret: c.secret }),
  link: (code: string) => request<{ domain: string }>('POST', '/api/link', { code }),
  createLinkCode: () => request<{ code: string; expiresAt: number }>('POST', '/api/link-codes'),
  people: (domains: string[]) => request<Person[]>('GET', `/api/people?domains=${domains.map(seg).join(',')}`),
  setName: (name: string) => request<void>('PUT', '/api/me/name', { name }),
  setPhoto: (photo: File) => request<void>('PUT', '/api/me/photo', photo),
  deletePhoto: () => request<void>('DELETE', '/api/me/photo'),
  setCallPolicy: (callPolicy: CallPolicy) => request<void>('PATCH', '/api/me', { callPolicy }),
  deleteAccount: () => request<void>('DELETE', '/api/me'),
  signOutDevice: (id: string) => request<void>('DELETE', `/api/devices/${seg(id)}`),
  putContact: (domain: string, name: string) => request<void>('PUT', `/api/contacts/${seg(domain)}`, { name }),
  deleteContact: (domain: string) => request<void>('DELETE', `/api/contacts/${seg(domain)}`),
  block: (domain: string) => request<void>('PUT', `/api/blocks/${seg(domain)}`),
  unblock: (domain: string) => request<void>('DELETE', `/api/blocks/${seg(domain)}`),
  clearHistory: () => request<void>('DELETE', '/api/history'),

  chats: () => request<Chat[]>('GET', '/api/chats'),
  messages: (id: string, before?: number) =>
    request<{ messages: Message[]; more: boolean }>('GET', `/api/chats/${seg(id)}/messages${before ? `?before=${before}` : ''}`),
  send: (msg: SendMessage) => request<Message>('POST', '/api/messages', msg),
  deleteMessage: (id: number) => request<void>('DELETE', `/api/messages/${id}`),
  /** `seconds` makes it a voice message. */
  upload: (file: File, seconds?: number) =>
    request<FileInfo>('POST', `/api/files?${new URLSearchParams({ name: file.name, type: file.type, ...(seconds ? { seconds: String(seconds) } : {}) })}`, file),
  /** Fails, with the reason, if this person does not take messages from us. */
  mayWrite: (domain: string) => request<void>('GET', `/api/writable/${seg(domain)}`),
  markRead: (id: string, upTo: number) => request<void>('PUT', `/api/chats/${seg(id)}/read`, { upTo }),
  mute: (id: string, muted: boolean) => request<void>('PUT', `/api/chats/${seg(id)}/muted`, { muted }),
  createGroup: (name: string, members: string[]) => request<{ id: string }>('POST', '/api/chats', { name, members }),
  renameGroup: (id: string, name: string) => request<void>('PATCH', `/api/chats/${seg(id)}`, { name }),
  leaveChat: (id: string) => request<void>('DELETE', `/api/chats/${seg(id)}`),
  addMember: (id: string, domain: string) => request<void>('PUT', `/api/chats/${seg(id)}/members/${seg(domain)}`),
  removeMember: (id: string, domain: string) => request<void>('DELETE', `/api/chats/${seg(id)}/members/${seg(domain)}`),

  pushOn: (sub: PushSubscriptionJSON) => request<void>('PUT', '/api/push', sub),
  pushOff: () => request<void>('DELETE', '/api/push'),

  admin: () => request<AdminInfo>('GET', '/api/admin'),
  setInviteOnly: (inviteOnly: boolean) => request<void>('PATCH', '/api/admin', { inviteOnly }),
  setSupportOpen: (supportOpen: boolean) => request<void>('PATCH', '/api/admin', { supportOpen }),
  addStaff: (domain: string) => request<void>('PUT', `/api/admin/staff/${seg(domain)}`),
  removeStaff: (domain: string) => request<void>('DELETE', `/api/admin/staff/${seg(domain)}`),
  createInvite: (note: string) => request<Invite>('POST', '/api/admin/invites', { note }),
  deleteInvite: (code: string) => request<void>('DELETE', `/api/admin/invites/${seg(code)}`),
  ban: (domain: string) => request<void>('PUT', `/api/admin/bans/${seg(domain)}`),
  unban: (domain: string) => request<void>('DELETE', `/api/admin/bans/${seg(domain)}`),
};
