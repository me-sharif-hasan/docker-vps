#!/bin/bash
# Prints the new stream config. Names that nginx already serves keep going to it
# directly, so they work even while the app is down. Everything else now goes to
# the app's SNI router, which hands names it does not know back to nginx.
# Usage: nginx-map.sh <sites-enabled dir> <sites domain> <front door ip or "">
set -eu
SITES=$1; DOMAIN=$2; FRONT=$3
names=$(grep -RhE '^\s*server_name\s' "$SITES" | sed -E 's/^\s*server_name\s+//; s/;.*$//' | tr ' ' '\n' \
  | grep -E '^[A-Za-z0-9.-]+\.[A-Za-z]{2,}$' | sort -u)
cat <<HEAD
# Port 443 is read by SNI. Written by deploy/own-domains/master-apply.sh.
stream {
    map \$ssl_preread_server_name \$sk_upstream {
        hostnames;
HEAD
for n in $names; do echo "        $n 127.0.0.1:8443;"; done
cat <<MID
        *.$DOMAIN 127.0.0.1:9443;
        default 127.0.0.1:9443;
    }
    server {
        listen 443;
        listen [::]:443 ipv6only=on;
        ssl_preread on;
        proxy_pass \$sk_upstream;
        proxy_protocol on;
        proxy_connect_timeout 10s;
    }
MID
if [ -n "$FRONT" ]; then
cat <<DOOR
    # Connections relayed by the front door, carrying the visitor's address.
    server {
        listen 8444 proxy_protocol;
        set_real_ip_from $FRONT;
        ssl_preread on;
        proxy_pass \$sk_upstream;
        proxy_protocol on;
        proxy_connect_timeout 10s;
    }
DOOR
fi
echo "}"
