#!/bin/bash
# Read only. Run on the master before master-apply.sh and check nothing here
# surprises you.
[ "$(id -u)" = 0 ] || { echo "run with sudo"; exit 1; }
echo "--- stream config"; cat /etc/nginx/stream.conf
echo "--- vhost names"; grep -RhE '^\s*(listen|server_name)\s' /etc/nginx/sites-enabled/
echo "--- listening"; ss -tlnp | awk '{print $4, $6}'
echo "--- caddy"; command -v caddy && caddy version || echo "not installed"
