import { useEffect, useRef, useState } from 'react';
import type { Me } from '../../server/src/protocol.ts';
import { api } from './api.ts';
import { Face } from './Face.tsx';
import type { Act } from './ui.tsx';

const SIZE = 320;

/** The middle of a picture, small enough for everyone to load. */
async function shrink(file: File) {
  const picture = await createImageBitmap(file).catch(() => {
    throw new Error('That file is not a picture this browser can open.');
  });
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = SIZE;
  const paint = canvas.getContext('2d')!;
  paint.fillStyle = '#fff'; // Behind pictures that are partly see-through.
  paint.fillRect(0, 0, SIZE, SIZE);
  paint.imageSmoothingQuality = 'high';
  const side = Math.min(picture.width, picture.height);
  paint.drawImage(picture, (picture.width - side) / 2, (picture.height - side) / 2, side, side, 0, 0, SIZE, SIZE);
  picture.close();
  const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, 'image/jpeg', 0.88));
  return new File([blob!], 'photo.jpg', { type: 'image/jpeg' });
}

export function Profile({ me, act }: { me: Me; act: Act }) {
  const [name, setName] = useState(me.name);
  const picker = useRef<HTMLInputElement>(null);
  useEffect(() => setName(me.name), [me.name]);
  const choose = (file?: File) => file && act(shrink(file).then(api.setPhoto));
  return (
    <section className="profile">
      <h3>Your profile</h3>
      <div className="profile-photo">
        <Face domain={me.domain} name={me.name} />
        <div className="row-links">
          <button className="button small" onClick={() => picker.current!.click()}>{me.photo ? 'Change picture' : 'Choose picture'}</button>
          {me.photo && <button className="text-button" onClick={() => act(api.deletePhoto())}>Remove picture</button>}
        </div>
        <input ref={picker} type="file" accept="image/*" hidden aria-label="Profile picture" onChange={(e) => { void choose(e.target.files?.[0]); e.target.value = ''; }} />
      </div>
      <form className="inline" onSubmit={(e) => { e.preventDefault(); void act(api.setName(name)); }}>
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Display name" aria-label="Display name" maxLength={50} autoComplete="name" />
        <button className="button small" disabled={name.trim() === me.name}>Save</button>
      </form>
      <p className="note">People you call or write to see these next to {me.domain}. Someone who saved you under another name keeps seeing that one.</p>
    </section>
  );
}
