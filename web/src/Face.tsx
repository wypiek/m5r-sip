import { useSyncExternalStore } from 'react';
import { people } from './people.ts';

export const photoUrl = (id: string) => `/api/photos/${id}`;

/** The picture someone chose, if they did. */
export function usePhoto(domain: string) {
  useSyncExternalStore(people.subscribe, people.snapshot);
  const photo = people.get(domain)?.photo;
  return photo ? photoUrl(photo) : null;
}

/** Someone's picture, or their initial. The name is always next to it, so this says nothing to a screen reader. */
export function Face({ domain, name }: { domain: string; name?: string }) {
  const url = usePhoto(domain);
  return <span className="face" aria-hidden="true">{url ? <img src={url} alt="" draggable={false} /> : [...(name || domain)][0]?.toUpperCase()}</span>;
}
