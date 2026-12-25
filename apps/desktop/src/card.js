const $ = (selector) => document.querySelector(selector);
const buttons = [...document.querySelectorAll('button')];
let call = { phase: 'idle' };

function clock() {
  const s = Math.max(0, Math.floor((Date.now() - call.since) / 1000));
  const two = (n) => String(n).padStart(2, '0');
  const [h, m] = [Math.floor(s / 3600), Math.floor(s / 60) % 60];
  return h ? `${h}:${two(m)}:${two(s % 60)}` : `${m}:${two(s % 60)}`;
}

function status() {
  if (call.phase === 'incoming') return call.video ? 'Incoming video call' : 'Incoming call';
  if (call.phase === 'outgoing') return 'Calling';
  return call.since ? clock() : 'Connecting';
}

/** Like the big domains in the app: wide letters if there is room, narrow ones if not. */
function fit(el) {
  for (let width = 125; width >= 62; width -= 3) {
    el.style.fontStretch = `${width}%`;
    if (el.scrollWidth <= el.clientWidth) return;
  }
}

function draw() {
  if (call.phase === 'idle') return;
  document.body.className = call.phase;
  $('h1').textContent = call.name || call.peer;
  $('p').textContent = status();
  for (const b of buttons) b.hidden = !b.dataset.in.split(' ').includes(call.phase);
  $('[data-do=mute]').textContent = call.muted ? 'Unmute' : 'Mute';
  $('.hangup').textContent = { incoming: 'Decline', outgoing: 'Cancel', live: 'Hang up' }[call.phase];
  fit($('h1'));
}

for (const b of buttons) b.addEventListener('click', () => window.card.send(b.dataset.do));
window.card.onCall((next) => {
  call = next;
  draw();
});
setInterval(() => call.phase === 'live' && ($('p').textContent = status()), 500);
void document.fonts.ready.then(draw);
window.card.send('ready');
