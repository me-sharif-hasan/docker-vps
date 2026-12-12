#!/bin/bash
# The machine customers point their root domain at. It only relays: port 443
# goes to the master untouched (with the visitor's address), port 80 redirects.
#   sudo ./frontdoor-apply.sh <master ip>
# Undo with: sudo ./frontdoor-apply.sh --revert
set -e
[ "$(id -u)" = 0 ] || { echo "run with sudo"; exit 1; }
if [ "${1:-}" = "--revert" ]; then
  rm -f /etc/nginx/sk-frontdoor.conf /etc/nginx/sites-enabled/sk-frontdoor-redirect
  sed -i '\|include /etc/nginx/sk-frontdoor.conf;|d' /etc/nginx/nginx.conf
  nginx -t && systemctl reload nginx
  echo "Front door removed."; exit 0
fi
MASTER=${1:?usage: frontdoor-apply.sh <master ip>}
for p in 80 443; do
  if ss -tlnp | awk '$4 ~ /:'"$p"'$/' | grep -v nginx | grep -q .; then echo "port $p is used by something else"; exit 1; fi
done
command -v nginx >/dev/null || apt-get install -y nginx libnginx-mod-stream >/dev/null
ls /etc/nginx/modules-enabled/ | grep -qi stream || apt-get install -y libnginx-mod-stream >/dev/null

cat > /etc/nginx/sk-frontdoor.conf <<CONF
stream {
    server {
        listen 443;
        proxy_pass $MASTER:8444;
        proxy_protocol on;
        proxy_connect_timeout 10s;
    }
}
CONF
grep -q "sk-frontdoor.conf" /etc/nginx/nginx.conf || sed -i '/include \/etc\/nginx\/modules-enabled/a include /etc/nginx/sk-frontdoor.conf;' /etc/nginx/nginx.conf
rm -f /etc/nginx/sites-enabled/default
cat > /etc/nginx/sites-enabled/sk-frontdoor-redirect <<'VHOST'
server {
    listen 80 default_server;
    server_name _;
    return 301 https://$host$request_uri;
}
VHOST
nginx -t
systemctl enable nginx >/dev/null 2>&1
systemctl restart nginx
echo "Front door relaying to $MASTER. Open TCP 80 and 443 in the cloud firewall and on the master allow 8444 from this machine."
