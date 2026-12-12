# Own domains: going live

Order matters. Each step is safe on its own.

1. **Deploy the backend.** A push to `main` does it (GitHub Actions). Nothing
   changes for visitors: own-domain routing is off.
2. **Pick the address customers use.** With a front door (for example the Oracle
   machine, with a reserved public IP) run on it
   `sudo ./frontdoor-apply.sh <master ip>`. Without one, use the master IP.
   Set it in the admin panel, Domains, "Customer A record address".
3. **DNS:** add `*.cname.serverkithost.link` as an A record to the same address,
   DNS only (not proxied).
4. **Master:** `sudo ./master-inspect.sh`, then
   `sudo ./master-apply.sh <app dir> [front door ip]`. It restores nginx by
   itself if an existing site answers differently. Restart the app.
5. **Admin panel:** Operations, set "Own domains per server" to 2, check the
   App Server plan allows 20 addresses, then switch on "Domain routing is live".
6. **Test** with a domain you own: root, a subdomain, both HTTPS modes, and that
   the old sites still load.

Undo: switch "Domain routing is live" off (instant), and if needed
`sudo ./master-revert.sh`.

Later, to change the customer address: set the new one in the admin panel with a
grace period, move `*.cname` to it, and keep the old machine relaying until the
grace date.
