import { contextMenu, nativeApp, type MenuItem } from '../native.ts';

/** Shows a menu at the mouse. Resolves to the id of the chosen item, or ''. */
export function openMenu(items: MenuItem[], x: number, y: number) {
  if (nativeApp) return contextMenu(items);
  return new Promise<string>((resolve) => {
    const before = document.activeElement as HTMLElement | null;
    const menu = document.createElement('div');
    menu.className = 'menu';
    // Not 'auto': on a Mac and on Linux menus open when the button goes down, and
    // some browsers then take letting go for a click elsewhere, and close it again.
    menu.popover = 'manual';
    menu.setAttribute('role', 'menu');
    const close = (chosen = '') => {
      stop.abort();
      menu.remove();
      before?.focus();
      resolve(chosen);
    };
    const stop = new AbortController();
    const { signal } = stop;
    addEventListener('pointerdown', (e) => !menu.contains(e.target as Node) && close(), { capture: true, signal });
    addEventListener('blur', (e) => e.target === window && close(), { signal });
    addEventListener('resize', () => close(), { signal });
    for (const { id, label } of items) {
      if (!label) {
        menu.append(document.createElement('hr'));
        continue;
      }
      const button = document.createElement('button');
      button.setAttribute('role', 'menuitem');
      button.textContent = label;
      button.onclick = () => close(id);
      menu.append(button);
    }
    menu.onkeydown = (e) => {
      e.stopPropagation(); // Escape must not reach the telephone as well.
      if (e.key === 'Escape' || e.key === 'Tab') {
        e.preventDefault();
        return close();
      }
      const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
      if (!step) return;
      e.preventDefault();
      const all = [...menu.querySelectorAll('button')];
      all.at((all.indexOf(document.activeElement as HTMLButtonElement) + step) % all.length)!.focus();
    };
    menu.oncontextmenu = (e) => e.preventDefault();
    document.body.append(menu);
    menu.showPopover();
    menu.style.left = `${Math.min(x, innerWidth - menu.offsetWidth - 8)}px`;
    menu.style.top = `${Math.min(y, innerHeight - menu.offsetHeight - 8)}px`;
    menu.querySelector('button')!.focus();
  });
}
