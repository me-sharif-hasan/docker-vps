#!/bin/bash
# Puts nginx back as it was before own domains and stops Caddy.
set -e
[ "$(id -u)" = 0 ] || { echo "run with sudo"; exit 1; }
D=/home/ubuntu/serverkit-own-domains
[ -f $D/stream.conf.before ] && cp $D/stream.conf.before /etc/nginx/stream.conf
rm -f /etc/nginx/sites-enabled/serverkit-redirect
[ -f $D/default.disabled ] && ln -sfn "$(cat $D/default.disabled)" /etc/nginx/sites-enabled/default
systemctl disable --now caddy >/dev/null 2>&1 || true
nginx -t && systemctl reload nginx
echo "Reverted. Caddy is installed but stopped."
