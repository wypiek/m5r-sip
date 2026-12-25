import { contextMenu, nativeApp, type MenuItem } from '../native.ts';

/** Shows a menu at the mouse. Resolves to the id of the chosen item, or ''. */
export function openMenu(items: MenuItem[], x: number, y: number) {
  if (nativeApp) return contextMenu(items);
  return new Promise<string>((resolve) => {
    const before = document.activeElement as HTMLElement | null;
    const menu = document.createElement('div');
    menu.className = 'menu';
    menu.popover = 'auto'; // Closes by itself on Escape and on clicks elsewhere.
    menu.setAttribute('role', 'menu');
    let chosen = '';
    for (const { id, label } of items) {
      if (!label) {
        menu.append(document.createElement('hr'));
        continue;
      }
      const button = document.createElement('button');
      button.setAttribute('role', 'menuitem');
      button.textContent = label;
      button.onclick = () => {
        chosen = id;
        menu.hidePopover();
      };
      menu.append(button);
    }
    menu.onkeydown = (e) => {
      const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
      if (!step) return;
      e.preventDefault();
      const all = [...menu.querySelectorAll('button')];
      all.at((all.indexOf(document.activeElement as HTMLButtonElement) + step) % all.length)!.focus();
    };
    menu.oncontextmenu = (e) => e.preventDefault();
    menu.addEventListener('toggle', (e) => {
      if ((e as ToggleEvent).newState !== 'closed') return;
      menu.remove();
      before?.focus();
      resolve(chosen);
    });
    document.body.append(menu);
    menu.showPopover();
    menu.style.left = `${Math.min(x, innerWidth - menu.offsetWidth - 8)}px`;
    menu.style.top = `${Math.min(y, innerHeight - menu.offsetHeight - 8)}px`;
    menu.querySelector('button')!.focus();
  });
}
