import { linkTo } from './router.ts';

export function Logo() {
  return (
    <a className="logo" {...linkTo('/')}>
      <img src="/icon.svg" alt="" width="32" height="32" />
      M5R
    </a>
  );
}
