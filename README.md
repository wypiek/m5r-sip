# M5R

Voice and video calls between domain names. Instead of a phone number you use a
domain or subdomain you own: prove it with one DNS record, and people can call
`alice.com`.

- **`server/`**: Node + SQLite. Accounts, DNS checks, and the signalling that sets up calls.
- **`web/`**: React client.
- **coturn**: relays media when two people's networks can't connect directly.

M5R speaks its own small protocol ([`server/src/protocol.ts`](server/src/protocol.ts)) over
WebSocket, with WebRTC for media. It is not the SIP protocol, so SIP phones and other SIP
providers can't connect to it.

## Deploy

You need a Linux server with Docker Engine running, Docker Compose and Caddy.

1. **DNS**: point an `A` record for `m5r.twitter.democrat` at the server. If your DNS provider
   offers proxying (Cloudflare's orange cloud), turn it off for this name. It would block the call relay.
2. **Firewall**: open these, and forward them too if the server is behind a router.

   | Port | For |
   | --- | --- |
   | 80/tcp, 443/tcp, 443/udp | Caddy |
   | 3478/tcp, 3478/udp | Call relay |
   | 49152–49407/udp | Relayed media |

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

**Update**: `git pull && docker compose up -d --build`. This ends calls in progress.
**Back up**: `docker compose stop app`, copy the `m5r_data` volume, `docker compose start app`.

## How it works

**Owning a domain.** Signing up creates a TXT record at `_m5r.<domain>`. The server looks for it on
three public resolvers. Seeing the record is not enough to sign in: only the browser that asked for
it holds the matching secret. The record stays in place and is checked twice a day. If all resolvers agree
it has been gone for three days, the domain is released. DNS outages don't count.

**Changing hands.** Whoever adds a fresh record controls the domain now, and may not be the previous
owner. So a new claim signs out every device and erases contacts and history. To add your own second device, use a
sign-in code from Settings.

**Calls.** The server decides what state a call is in. Every signed-in device rings, and the first to answer
takes it. Nothing about either side's network is shared until the call is answered. After that, audio and video
are encrypted and go directly between the browsers, or through the relay, which can't read them. A call
survives losing the connection for up to 20 seconds. The browsers do rely on the server to introduce them
honestly, so whoever runs the server has to be trusted.

**Limits.** One call at a time per domain. A device only rings while M5R is open in a tab. International
domains show in their `xn--` form, so look-alike letters can't pass for someone else's name.

## Develop

Needs Node 22.18 or newer.

```sh
npm install
npm run dev:server   # port 29828
npm run dev:web      # http://localhost:5173

npm run typecheck
npm test             # server, against a fake DNS server
npm run build && npm run e2e   # two real browsers calling each other (npx playwright install chromium)
```
