# ServerKit Labs — Backend

Fastify backend behind the ServerKit app. It provisions Linux "labs" (real
systemd-based containers reachable over SSH) and, on top of that, a
**platform layer**: user accounts, a web **user panel**, a web **admin
panel**, backups, billing records, support tickets and abuse handling.

Two kinds of server exist:

- **Ephemeral lab** — free/pro tier, auto-destroyed after a session timeout
  (default 30 min free, 120 min pro; see `settings.js`).
- **Persisted ("saved") server** — kept across restarts, snapshotted to
  Cloudflare R2, tied to a verified Google Play purchase. Behind the
  `persistedLabsEnabled` switch (default **off**).

> Every new platform feature ships **off / draft by default**, so deploying
> this code changes nothing for users on the currently shipped app until an
> admin flips the matching switch. See [Settings & switches](#settings--switches).

---

## Architecture

```
ServerKit app ──► Fastify API (:3000) ──► Podman (rootless, user `labrunner`)
                      │                        └─ lab containers (Debian + systemd + sshd,
                      │                           SSH on a random port 32000–33000)
                      ├─ /dashboard/  → admin-panel/dist  (React + Vite + Tailwind)
                      ├─ /panel/      → user-panel/dist   (React + Vite + Tailwind)
                      └─ Cloudflare R2 (server backups / snapshots)
```

Layout:

| Path | What it is |
|------|------------|
| `server.js` | Boots Fastify, static panels, rate limit, registers routes, starts sweeps |
| `container-manager.js` | Provision / destroy / reconcile lab containers |
| `routes/` | HTTP routes (labs, auth, entitlement, admin, panel, platform) |
| `lib/` | Stores, podman client, disk quota, snapshots, auth, TOTP, crypto |
| `lib/platform/` | Platform records: accounts, plans, billing, forwards, domains, tickets, audit, sweeps… |
| `admin-panel/` | Operator web UI (served at `/dashboard/`) |
| `user-panel/` | Customer web UI (served at `/panel/`) |
| `docker/` | Lab image (`Dockerfile`, `entrypoint.sh`) |
| `test/` | `node:test` suites |

---

## Requirements

- Node.js 18+
- **Podman** (not Docker) with a dedicated `labrunner` user — labs run full
  systemd as PID 1, which needs Podman's per-container cgroup delegation
  (see the comment at the top of `lib/podman-client.js`)
- lxcfs (so `free`/`nproc` inside a lab show the lab's limits)
- An XFS-formatted loop image mounted at `/mnt/lab-storage` for the per-lab
  disk quota (`lib/disk-quota.js`)
- `ssh-keygen` on the host
- Optional: Cloudflare R2 bucket (persisted labs/backups), Google Play
  service account (purchase verification)

## Setup

```bash
npm install
cp .env.example .env          # then edit; see Environment
docker build -t serverkit-lab ./docker   # image tag is `serverkit-lab` (built with the runner's podman in production)
(cd admin-panel && npm install && npm run build)
(cd user-panel  && npm install && npm run build)
npm start                      # or: npm run dev
```

`server.js` refuses to boot if `admin-panel/dist` is missing — build the
panels first.

## Extra hosts (multi-host)

More machines can run labs; the master stays in charge and reaches them over
SSH. Their public SSH ports and (depending on the proxy mode) outgoing traffic
go through the IP Proxy over WireGuard. Off until **Spread new servers across
hosts** is switched on in the admin panel.

Adding a new VPS (Debian 12 or Ubuntu 24.04, same CPU type as the master):

1. Admin panel → Hosts → **Show first-boot script**. Run it as root on the new
   machine, or paste it into the provider's "user data" box. It creates the
   `skadmin` login (full sudo) with the master's public key.
2. **Add host** with its address (leave user and key empty), fetch and confirm
   the fingerprint, press **Setup Hosting**. Setup installs everything,
   including an XFS loop disk for disk limits, and copies the lab image.
3. Register it on the IP Proxy (automatic if enabled, otherwise run the shown
   commands there) and open its TCP port block in the proxy's cloud firewall.
4. Press **Start sending new servers**.

Limits: each host has a **Maximum servers** value; the master has **Master
capacity** (empty = unlimited saved servers, at most 10 free labs). A new
server goes to the machine with the fewest servers that still has room. Each
host owns 1000 public ports, which allows about 30 extra hosts.

## Tests

```bash
npm test      # node --import ./test/setup.mjs --test
```

`test/setup.mjs` points `LABS_STORE_DIR` / `LABS_DATA_DIR` at temp dirs so
tests never touch the real data files. Last run: 266 passing, 0 failing.
These are unit/route tests; the panels, real containers, R2, Play and email
are **not** covered end to end (see [Known limits](#known-limits)).

---

## Environment

| Variable | Purpose |
|----------|---------|
| `HOST_IP` | Public IP users SSH into |
| `PORT`, `BIND_HOST` | API listen address (default `3000`, `0.0.0.0`) |
| `JWT_SECRET` | Signs lab JWTs (min 32 chars). Panel tokens use a key *derived* from it, so a panel token can never pass the `/labs/*` guard |
| `ADMIN_KEY` | Legacy shared admin key (acts as `owner`). Platform admin routes **fail closed** if unset |
| `DISABLE_ADMIN_KEY=1` | Turn the shared key off once named admins exist |
| `R2_ACCOUNT_ID`, `R2_ACCESS_KEY`, `R2_SECRET_KEY`, `R2_BUCKET` | Cloudflare R2 for snapshots/backups |
| `GOOGLE_WEB_CLIENT_ID` | OAuth web client id(s), comma separated, accepted for Google sign-in. Unset = Google sign-in off. The panel origin must be an authorized JavaScript origin for that client |
| `LABS_TMP_DIR` | Scratch space for backup and restore (default `data/tmp`); needs room for a whole server snapshot |
| `LABS_DATA_KEY` | 32-byte key (64 hex / base64) that encrypts SSH private keys at rest. **Unset = plaintext (old behaviour). If you lose it, sealed values are unrecoverable — keep a copy off the server** |
| `LABS_DATA_DIR` | Platform data dir (default `data/`, git-ignored, survives deploys) |
| `LABS_STORE_DIR` | Legacy single-file stores dir (default repo root) |
| `MAIL_WEBHOOK_URL`, `MAIL_WEBHOOK_TOKEN` | HTTPS mail API for email (SMTP stays blocked on servers) |
| `ALERT_WEBHOOK_URL` | Operator push alerts (ntfy/Telegram bridge etc.) |
| `INTERNAL_SECRET` | Guards the internal Caddy "ask" endpoint |

Email and alerts do nothing until their webhooks are configured.

---

## API overview

### Labs (app-facing, Bearer JWT from `/api/auth/integrity-token`)

| Method | Path | Notes |
|--------|------|-------|
| POST | `/labs/provision` | Create a lab. Body `{ "uuid": "<uuid v4>" }`; add `"temporary": true` for a subscriber who wants a throwaway VM instead of the saved server. `409` uuid in use, `503` at capacity / maintenance / sales paused |
| GET | `/labs/:uuid` | SSH details for a session |
| DELETE | `/labs/:uuid` | End a session |
| GET | `/labs/stats` | Capacity |
| POST | `/labs/entitlement/verify-purchase` | Verify a Play purchase token (real Play Developer API) |
| POST | `/labs/panel/pairing-code` | App asks for a one-time code to sign in to the web panel |
| GET | `/labs/app-server?deviceId=` | Subscription state and the device's saved server |
| POST | `/labs/app-server/name` | Rename the saved server (`deviceId`, `uuid`, `name`). One DNS label, unique; a name is generated on first read. `409` taken, `400` invalid |
| POST | `/labs/panel/account`, `/google`, `/password` | Web account for a saved server: read, link Google, set password. Needs the device id and that server's uuid |
| GET | `/health`, `/api/labs/config` | Public |

UUIDs are client-provided v4. Ownership is only enforced on GET/DELETE when
`requireDeviceHeader` is on **and** the app sends `x-device-id`; until then
the old behaviour stays (valid token + uuid).

### User panel — `/api/panel/*` (session token, per-route rate limits)

- **Sign-in:** Google, or email and password (set from the app after linking
  Google; setting it again is the reset), or a pairing code from the app. Each
  gives a session token, or a TOTP challenge first if the account has 2FA.
  `signin`, `signin/options`, `signin/google`, `signin/password`,
  `signin/totp`, `me`, `signout`.
- **Servers:** detail, power (start/stop), backups (list / create / restore /
  download), port forwards, UDP request, IP allow-rules, custom domains
  (add / check / remove).
- **Account:** SSH public keys, notifications, activity, support tickets,
  help, active sessions (revoke one / all others), email link + confirm,
  2FA start/confirm/disable, scheduled account deletion (+ cancel), data
  export.

### Admin — `/api/admin/*`

- **Legacy** (`routes/admin-routes.js`): stats, settings, debug whitelist,
  session limits, pro/subscriber devices, persisted-lab config, verified
  entitlements, snapshot failures, bans, activity, suspicious, firewall
  status, persisted labs (resume / delete).
- **Platform** (`routes/admin-platform-routes.js`), role-gated
  (`viewer` < `support` < `owner`): named admin login / bootstrap / 2FA /
  admin management, users (+ cancel deletion, revoke sessions), fleet,
  plans, billing ledger and manual grants, capacity, backups, abuse reports,
  UDP requests, blocked domains, ops (settings, announcements, test alert),
  tamper-evident audit log (+ verify), tickets.

### On-demand VM API — `/api/v1/*` (OAuth 2.0 client credentials)
Server-to-server API for on-premise clients who pay by the second with credits. Interactive docs (Swagger UI) at `/api/v1/docs`, the OpenAPI document at `/api/v1/openapi.json` (written in `lib/api/openapi.js`; a test fails if routes and document drift apart).

- **Clients and keys** are made in the admin panel under *API clients*: any number of clients, each with its own credit balance and any number of revocable key pairs. A revoked key stops working at once, even for tokens not yet expired.
- **Pricing** (admin panel, *API clients*): a reference VPS price (default 5/month for 2 vCPU, 4 GB, 70 GB) is split by percentage between CPU, RAM and disk, scaled to the VM's size, plus a margin. Every change is a numbered version; a VM stores a snapshot of the price it was started under (`vm.pricing`, `vm.runs`) and keeps it until it stops. Min/max RAM, CPU and disk and the VM cap are set there too.
- **Metering** (`lib/api/vms.js`): every 15 s, whole seconds of running time are charged in micro-credits, split at UTC midnight into per-day, per-VM usage (`lib/api/usage.js`). The saved server's own state decides whether the meter runs, so an admin stop or a crash is never billed past its end.
- **No credits:** running VMs are stopped (data saved), the client cannot create or start VMs (`402 insufficient_credits`), and the existing reclaim sweep deletes the VMs after `reclaimGraceDays` unless credits come back first.
- Each API VM is an ordinary saved server owned by an internal device id `api-<vmId>`; it shows in *Fleet* with its API client as owner.

### Public platform

`GET /api/public/status`, `POST /api/public/abuse-report`,
`GET /internal/caddy/ask` (certificate-issue check for the future Caddy
layer).

---

## What the platform layer does

- **Accounts** (`lib/platform/accounts.js`) — created from a device, grown by
  proof of purchase. A verified Play purchase token is the unique key for a
  paid account, so a reinstall / phone swap joins the existing account rather
  than creating a second. Email is optional and linkable later.
- **Persisted servers** — snapshot/restore through R2, boot-time auto-resume,
  reclaim sweep for lapsed entitlements, versioned backups (every upload is a
  new object, newest N kept, never prunes the newest), per-uuid lifetime
  bandwidth that survives container restores.
- **Admins** — named admins with roles and optional TOTP; the shared
  `ADMIN_KEY` keeps working until `DISABLE_ADMIN_KEY=1`.
- **Audit log** — append-only and hash-chained; `GET /api/admin/audit/verify`
  detects edited or deleted lines. Tamper-*evident*, not tamper-proof: ship
  the latest hash off the server for real immutability.
- **Sweeps** (`lib/platform/sweeps.js`, every 15 min) — notifications (backup
  failed, deletion warning, suspension, plan expiring; once per event),
  grant expiry, scheduled account deletion, health alerts (once per *new*
  problem), optional backup verification.
- **Data safety** (`lib/json-store.js`) — writes go temp file → fsync → keep
  previous as `.bak` → rename. A corrupt file is never silently treated as
  empty, so a crash can no longer wipe records.
- **Disk limit** — enforced with XFS project quota (Podman's own
  `--storage-opt size=` needs a capability the rootless runner lacks).
- **Panel isolation** — panel responses are built field by field
  (`lib/panel-servers.js`), so SSH private keys, container ids and quota
  project ids cannot leak; user-facing text says "server", never the runtime.

---

## Settings & switches

Stored in `settings.json` (git-ignored), editable from the admin panel. All
default to "no change from today":

| Setting | Default | Effect |
|---------|---------|--------|
| `persistedLabsEnabled` | off | Kill switch for saved servers (and the App Server offer in the app). Needs R2 configured |
| `requireDeviceHeader` | off | Enforce ownership on `GET/DELETE /labs/:uuid` |
| `maintenanceMode` | off | Blocks **new** servers only |
| `salesPaused` | off | Blocks **new paid** servers only |
| `maxServers` | unlimited | Global cap |
| `applyPlanLimits` | off | Apply plan numbers to new servers; otherwise built-in limits in `lib/constants.js` |
| `portForwardingEnforced` | off | Only turn on once a host forwarding layer exists |
| `forwardPortStart/End` | 40000–44999 | External forward port pool |
| `udpRequestsOpen` | off | Users cannot even request UDP until on |
| `domainRoutingEnabled` | off | Only once the HTTPS proxy exists |
| `accountDeletionSweepEnabled` | off | **Destructive** — deletes servers + account when due |
| `accountDeletionDelayDays` | 7 | Grace before deletion |
| `backupIntervalHours` / `backupRetention` | 24 / 3 | Backup cadence and versions kept |
| `backupVerifyEnabled` / `IntervalDays` | off / 7 | Periodic restore check |
| `reclaimGraceDays` | 30 | How long a lapsed user's snapshot is held |
| `freeSessionMinutes` / `proSessionMinutes` | 30 / 120 | Ephemeral lifetime |

---

## Container details

- Debian Bookworm slim, full systemd, sshd; user `labuser` (sudo, no
  password); SSH key auth only
- Limits (`lib/constants.js`): 200 MB RAM (+100 MB swap), 50% of one CPU,
  512 PIDs, 2 GB disk, max 10 concurrent labs
- SSH port: random 32000–33000
- Host-side egress DROP rules scoped to lab traffic by the runner's uid (`firewall-egress.js`); a lab's own root cannot touch them

## Deploy

Pushing to `main` runs `.github/workflows/deploy.yml`, which SSHes to the
server and runs `deploy.sh`: `git checkout -f origin/main`, install deps,
**build both panels**, restart, verify `/health`, and **auto-roll back** to
the previous commit if it does not come up. Untracked data (`data/`,
`*.json` stores) survives because deploy only does `git checkout -f`.

---

## Known limits

These exist as **records only** — nothing enforces or serves them yet:

- **Port forwards** and **IP allow-rules** are `draft`; no host layer opens a
  port or blocks an address.
- **Custom domains** are records + verification; no Caddy/HTTPS routing yet.
- **UDP** is request-only.
- **Refunds/chargebacks** are only noticed via periodic re-verification;
  there is no Play real-time-notification listener.
- **Key sync** (`lib/platform/key-sync.js`, writes owner SSH keys into a
  server's `authorized_keys`) is not verified against a real container in
  the tests.
- **Email / alerts** need webhooks configured and were never tested against
  a real endpoint.
- The **user and admin panel front ends** have no automated tests.
- The audit log is tamper-evident, not tamper-proof.
- Ephemeral sessions are in memory; a restart loses their state (orphaned
  containers: `podman rm -f` those named `lab-*`). Persisted servers are
  recovered from disk and auto-resume at boot.
