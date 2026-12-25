import type { CallPolicy, Claim, ClaimCheck, Me } from '../../server/src/protocol.ts';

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
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError(0, "Can't reach M5R. Check your connection.");
  }
  const data = res.headers.get('content-type')?.includes('json') ? await res.json() : null;
  if (res.ok) return data as T;
  if (res.status === 429) throw new ApiError(429, 'Too many tries. Wait a few minutes.');
  throw new ApiError(res.status, data?.error ?? 'M5R had a problem. Try again in a moment.');
}

const seg = encodeURIComponent;

export const api = {
  me: () => request<Me>('GET', '/api/me'),
  claim: (domain: string) => request<Claim>('POST', '/api/claims', { domain }),
  checkClaim: (c: Pick<Claim, 'id' | 'secret'>) => request<ClaimCheck>('POST', `/api/claims/${seg(c.id)}/check`, { secret: c.secret }),
  link: (code: string) => request<{ domain: string }>('POST', '/api/link', { code }),
  createLinkCode: () => request<{ code: string; expiresAt: number }>('POST', '/api/link-codes'),
  setCallPolicy: (callPolicy: CallPolicy) => request<void>('PATCH', '/api/me', { callPolicy }),
  deleteAccount: () => request<void>('DELETE', '/api/me'),
  signOutDevice: (id: string) => request<void>('DELETE', `/api/devices/${seg(id)}`),
  putContact: (domain: string, name: string) => request<void>('PUT', `/api/contacts/${seg(domain)}`, { name }),
  deleteContact: (domain: string) => request<void>('DELETE', `/api/contacts/${seg(domain)}`),
  block: (domain: string) => request<void>('PUT', `/api/blocks/${seg(domain)}`),
  unblock: (domain: string) => request<void>('DELETE', `/api/blocks/${seg(domain)}`),
  clearHistory: () => request<void>('DELETE', '/api/history'),
};
