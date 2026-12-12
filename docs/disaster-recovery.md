# Disaster recovery

## What to keep on your own disk

Admin panel → **Disaster recovery** → **Download selected** makes a dated
folder with:

| File | Holds |
|------|-------|
| `serverkit-platform-*.skdr` | Accounts, purchases, server records, settings, `.env`, Play service account. Encrypted |
| `serverkit-server-*.skdr` | One server's whole disk and its record. Encrypted |
| `serverkit-source-*.tar.gz` | This code |

Keep the passphrase apart from the disk. It cannot be recovered. Also keep a
note of who controls your domain's DNS: that is what points the app at the new
machine.

A running server is copied while it runs, so a database that was writing at
that moment recovers as it would after a power cut. Stop the server first for a
clean copy.

Back up weekly, and after every new subscriber.

## Rebuilding on a new machine

Ubuntu 24.04 or newer, same CPU type (x86_64), a user with passwordless sudo.

1. Install Node 22+, git, openssh-client and pm2.
2. Unpack the source file into `~/docker-vps`, then `npm install`, and
   `npm install && npm run build` in both `admin-panel/` and `user-panel/`.
3. `node ops/new-machine-setup.js 30 | sudo bash` (GB kept for server disks).
4. Write a `.env` with just `ADMIN_KEY=<long random>`, `PORT=9091` and
   `HOST_IP=<new IP>`. Start with `pm2 start server.js --name serverkit-labs`.
   The lab image is built on the first start.
5. Open `http://<new IP>:9091/dashboard/`, sign in with the admin key.
   Reach it over an SSH tunnel: plain HTTP would expose the passphrase.
6. Disaster recovery → restore the **platform** file. The service restarts.
7. Sign in again and restore the **server** files.
8. Point DNS at the new IP. Then set up HTTPS in front (nginx, certificates,
   the SNI router): see `deploy/own-domains/`.
9. Open the firewall for SSH, 443 and the server SSH ports.

Until a server's file is restored its owner is told it is being restored, and
it is never deleted or replaced. If a file is lost, use **Stop waiting**.

## What does not come back by itself

- DNS records, TLS certificates, nginx and firewall rules.
- Customers who pointed an `A` record at the old IP must change it.
- Cloud backups, if the Cloudflare account is gone with the rest.
