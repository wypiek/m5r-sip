# M5R

Voice and video calls, messages and group chats between domain names. Instead of a phone number you use a
domain or subdomain you own: prove it with one DNS record, and people can reach
you at `alice.com`.

- **`server/`**: Node + SQLite. Accounts, DNS checks, messages, push notifications, and the signalling that sets up calls.
- **`web/`**: React client.
- **coturn**: relays media when two people's networks can't connect directly.

M5R speaks its own small protocol ([`server/src/protocol.ts`](server/src/protocol.ts)) over
WebSocket, with WebRTC for media. It is not the SIP protocol, so SIP phones and other SIP
providers can't connect to it.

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

**Messages.** They are stored on the server so that every device can load them, and **are not end-to-end
encrypted**: whoever runs the server could read them. Notifications are encrypted on their way through Google's, Mozilla's,
Apple's or Microsoft's push service. People who join a group see only what is written after that. Deleting a
message removes its text and files for everyone.

**Links.** `https://<your server>/@alice.com` opens M5R ready to reach `alice.com`, with a banner made for that domain
when the link is posted somewhere.

**Limits.** One call at a time per domain, and calls are between two people. The relay needs port 3478, so calls
fail on the rare networks that allow nothing but ports 80 and 443. International
domains show in their `xn--` form, so look-alike letters can't pass for someone else's name.

## Develop

Needs Node 22.18 or newer.

```sh
npm install
npm run dev:server   # port 29828
npm run dev:web      # http://localhost:5173

npm run typecheck
npm test             # server, against a fake DNS server
npm run build && npm run e2e   # real browsers calling and writing to each other (npx playwright install chromium)
```
