# M5R

Voice and video calls, messages and group chats between domain names. Instead of a phone number you use a
domain or subdomain you own: prove it with one DNS record, and people can reach
you at `alice.com`.

- **`server/`**: Node + SQLite. Accounts, DNS checks, messages, push notifications, and the signalling that sets up calls.
- **`web/`**: React client, for browsers and inside the apps. A telephone next to an address book on computers (`desk/`), one at a time on phones (`pocket/`).
- **`apps/desktop`**: Electron app for Windows, macOS and Linux. **`apps/android`**: Kotlin app.
- **coturn**: relays media when two people's networks can't connect directly.

M5R speaks its own small protocol ([`server/src/protocol.ts`](server/src/protocol.ts)) over
WebSocket, with WebRTC for media. It is not the SIP protocol, so SIP phones and other SIP
providers can't connect to it.

## Apps

| | Download | First start |
| --- | --- | --- |
| Windows | [M5R-windows.exe](https://github.com/wypiek/m5r-sip/releases/latest/download/M5R-windows.exe) | "Windows protected your PC": choose **More info**, then **Run anyway**. |
| macOS | [Apple chip](https://github.com/wypiek/m5r-sip/releases/latest/download/M5R-mac-arm64.dmg), [Intel](https://github.com/wypiek/m5r-sip/releases/latest/download/M5R-mac-x64.dmg) | macOS refuses at first. Open **System Settings > Privacy & Security** and choose **Open Anyway**. |
| Ubuntu, Debian | [M5R-linux-amd64.deb](https://github.com/wypiek/m5r-sip/releases/latest/download/M5R-linux-amd64.deb) | `sudo apt install ./M5R-linux-amd64.deb` |
| Other Linux | [M5R-linux-x86_64.AppImage](https://github.com/wypiek/m5r-sip/releases/latest/download/M5R-linux-x86_64.AppImage) | `chmod +x M5R-linux-x86_64.AppImage`, then open it. |
| Android 10+ | [M5R-android.apk](https://github.com/wypiek/m5r-sip/releases/latest/download/M5R-android.apk) | Allow your browser to install apps when Android asks. |

[All files](https://github.com/wypiek/m5r-sip/releases/latest), including Linux on ARM. The warnings appear because the apps are not signed with a paid
Microsoft or Apple certificate.

The apps start with `twitter.democrat`. To use another M5R server, open **App settings**. They show the page from
the server, so updating the server updates what you see in them too.

**On a computer**, closing the window leaves M5R running next to the clock, so that you can be called. Calls then show up
on a small card that floats above your other windows. You can type a domain without clicking anywhere first, right-click
people for more, and switch pages with Ctrl+1, 2 and 3. On Windows and
with the AppImage, updates install by themselves. On macOS and with the `.deb`, M5R tells you when there is one.

**On Android**, M5R keeps a connection to your server open instead of using Google's push service. That is what the
permanent "Ready for calls" notification is about, which you can hide. When M5R asks to always run in the background,
allow it, or calls won't ring while the phone sleeps. New versions have to be installed by hand.

## Deploy

You need a Linux server with Docker Engine running, Docker Compose and Caddy.

1. **DNS**: point an `A` record for `twitter.democrat` at the server. If your DNS provider
   offers proxying (Cloudflare's orange cloud), turn it off for this name. It would block the call relay.
2. **Firewall**: open these, and forward them too if the server is behind a router.

   | Port | For |
   | --- | --- |
   | 80/tcp, 443/tcp, 443/udp | Caddy |
   | 3478/tcp, 3478/udp | Call relay |
   | 49152–49407/udp | Relayed media |

   With `firewalld` (Oracle Linux, Fedora, RHEL), services and ports go in separate commands:

   ```sh
   sudo firewall-cmd --permanent --add-service=http --add-service=https
   sudo firewall-cmd --permanent --add-port=443/udp --add-port=3478/tcp --add-port=3478/udp --add-port=49152-49407/udp
   sudo firewall-cmd --reload
   ```

   Cloud providers such as Oracle Cloud have a second firewall in their console. Open the same ports there.

3. **Start M5R**:

   ```sh
   ./setup.sh                      # creates .env with a random secret
   docker compose up -d --build
   ```

4. **Start Caddy**: copy the block from [`Caddyfile`](Caddyfile) into your own and run
   `caddy reload`. If you have no other sites, run this in the repo folder:

   ```sh
   sudo "$(command -v caddy)" start --config Caddyfile
   ```

   It fetches the HTTPS certificate by itself. It keeps running after you log out but not after a
   reboot; for that, [run Caddy as a service](https://caddyserver.com/docs/running).

The app listens on `127.0.0.1:29828`, reachable only through Caddy. To use another hostname,
change `M5R_HOST` in `.env` and the name in the `Caddyfile`.

**Update**: `git pull && docker compose up -d --build`. This ends calls in progress; the database upgrades itself.

## Run

**Admin page.** Put the domain you sign in with into `ADMIN_DOMAINS` in `.env` and run `docker compose up -d`.
A shield icon then appears at the top. There you can make the server invite-only, create invite links, see
who has an account, and ban domains. Banning `example.com` also covers everything under it.

**Support.** `support.<your server>` is answered by a secretary: a recorded voice with a menu for the keypad. It needs no
DNS record or account. Callers can be put through to staff, leave a voice message, or hang up. Admins are staff, and you
add others on the admin page. Staff are rung one after another, and callers only ever see the support domain. If nobody
picks up, the caller is put on hold for three minutes.

When staff call the support domain themselves, they get a menu to pick up callers on hold, call people back from the
support domain, turn their own support calls on or off, and open or close support. Voice messages arrive in
Chats, for one staff member who is there, or for all of them if nobody is. To use another domain or none, set `SUPPORT_DOMAIN` in `.env`.

**Backups.** M5R copies its database once a day and keeps a week of copies. They are on the same disk, so
fetch them now and then: `docker compose cp app:/data/backups ./backups`. Attachments are not in there; they are
in `/data/files`. To restore:

```sh
docker compose stop app
docker compose cp ./backups/m5r-2027-01-31.db app:/data/m5r.db
docker compose run --rm --user root --cap-add CHOWN --entrypoint sh app -c 'rm -f /data/m5r.db-wal /data/m5r.db-shm; chown node:node /data/m5r.db'
docker compose start app
```

## How it works

**Owning a domain.** Signing up creates a TXT record at `_m5r.<domain>`. The server looks for it on
three public resolvers. Seeing the record is not enough to sign in: only the browser that asked for
it holds the matching secret. The record stays in place and is checked twice a day. If all resolvers agree
it has been gone for three days, the domain is released. DNS outages don't count.

**Changing hands.** Whoever adds a fresh record controls the domain now, and may not be the previous
owner. So a new claim signs out every device and erases contacts, chats and history. The other people in a chat keep their copy and see a warning. To add your own second device, use a
sign-in code from Settings.

**Calls.** The server decides what state a call is in. Every signed-in device rings, and the first to answer
takes it. Nothing about either side's network is shared until the call is answered. After that, audio and video
are encrypted and go directly between the browsers, or through the relay, which can't read them. A call
survives losing the connection for up to 20 seconds. The browsers rely on the server to introduce them
honestly. To check, compare the safety code under Options during a call.

**Support calls.** There is no audio on the server. The caller's own device plays the recordings, records messages and
sends the keys; the server only decides what comes next. Once put through, it is a call like any other. The voice is
[Kokoro](https://huggingface.co/hexgrad/Kokoro-82M). To change what it says, edit `server/src/clips.ts` and run `scripts/voice.py`.

**Names and pictures.** People choose their own, so anyone can pick any name. That is why M5R always shows the domain
with it, unless you saved that person under a name of your own.

**Messages.** They are stored on the server so that every device can load them, and **are not end-to-end
encrypted**: whoever runs the server could read them. Notifications are encrypted on their way through Google's, Mozilla's,
Apple's or Microsoft's push service. People who join a group see only what is written after that. Deleting a
message removes its text and files for everyone.

**Links.** `https://<your server>/@alice.com` opens M5R ready to reach `alice.com`, with a banner made for that domain
when the link is posted somewhere.

**Limits.** One call at a time per domain, and calls are between two people. The relay needs port 3478, so calls
fail on the rare networks that allow nothing but ports 80 and 443. International
domains show in their `xn--` form, so look-alike letters can't pass for someone else's name.

## Release the apps

GitHub builds and tests the apps on every push. To publish a new version, change `version` in
`apps/desktop/package.json` (Android uses the same one) and merge that into `main`. The release appears by itself
once all tests have passed.

The Android app needs a signing key, once: run `apps/android/new-key.sh`, and add what it prints as a secret named
`ANDROID_KEY` under **Settings > Secrets and variables > Actions** on GitHub. Keep the file `m5r-android.p12` somewhere
safe. Without that same key, phones refuse every later update. If a release came out before you added the secret,
run the workflow again under **Actions > M5R > Run workflow**, and the Android app is added to it.

## Develop

Needs Node 22.18 or newer.

```sh
npm install
npm run dev:server   # port 29828
npm run dev:web      # http://localhost:5173

npm run typecheck
npm test             # server, against a fake DNS server
npm run build && npm run e2e   # real browsers calling and writing to each other, one as the Android app (npx playwright install chromium)

npm ci --prefix apps/desktop
npm start --prefix apps/desktop           # the desktop app
npm run e2e:desktop                       # and its test

(cd apps/android && ./gradlew assembleDebug)   # needs the Android SDK
npm run e2e:android                       # with a phone or emulator connected; wipes M5R from it
```
