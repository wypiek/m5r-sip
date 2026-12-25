const el = (id) => document.getElementById(id);
const button = document.querySelector('button');

window.setup.load().then(({ server, startAtLogin }) => {
  el('server').value = server.replace('https://', '');
  el('login').checked = startAtLogin;
  if (location.hash !== '#unreachable') return;
  document.querySelector('h1').textContent = `Can't reach ${new URL(server).host}`;
  el('unreachable').hidden = false;
});

document.querySelector('form').addEventListener('submit', async (e) => {
  e.preventDefault();
  button.disabled = true;
  const problem = await window.setup.save({ server: el('server').value, startAtLogin: el('login').checked });
  button.disabled = false;
  el('problem').hidden = !problem;
  el('problem').textContent = problem ?? '';
});
