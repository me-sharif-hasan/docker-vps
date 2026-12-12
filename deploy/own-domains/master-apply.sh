#!/bin/bash
# Turns on own-domain routing on the master. Safe to run again.
#   sudo ./master-apply.sh <app dir> [front door ip]
# Puts nginx back by itself if anything fails. Undo later with master-revert.sh.
set -u
[ "$(id -u)" = 0 ] || { echo "run with sudo"; exit 1; }
HERE=$(cd "$(dirname "$0")" && pwd)
APP=${1:?usage: master-apply.sh <app dir> [front door ip]}
FRONT=${2:-}
D=/home/ubuntu/serverkit-own-domains
DOMAIN=serverkithost.link
mkdir -p $D
[ -f "$APP/.env" ] || { echo "no .env in $APP"; exit 1; }
grep -q "9443" /etc/nginx/stream.conf || { echo "stream.conf is not the SNI setup this expects; run master-inspect.sh"; exit 1; }

# keep the very first copy: a second run must not overwrite it with our own config
[ -f $D/stream.conf.before ] || cp /etc/nginx/stream.conf $D/stream.conf.before

rollback() { echo "!! rolling back: $1"; bash "$HERE/master-revert.sh"; exit 1; }

if ! command -v caddy >/dev/null; then
  apt-get install -y debian-keyring debian-archive-keyring apt-transport-https curl gnupg >/dev/null || exit 1
  curl -1sLf https://dl.cloudsmith.io/public/caddy/stable/gpg.key | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt > /etc/apt/sources.list.d/caddy-stable.list
  apt-get update >/dev/null && apt-get install -y caddy >/dev/null || { echo "could not install caddy"; exit 1; }
  systemctl stop caddy
fi

# the secret is generated here and never printed
[ -z "$(tail -c1 "$APP/.env")" ] || echo >> "$APP/.env"
grep -q '^INTERNAL_SECRET=' "$APP/.env" || echo "INTERNAL_SECRET=$(openssl rand -hex 24)" >> "$APP/.env"
grep -q '^HOST_LAYER_DOMAINS=' "$APP/.env" || echo "HOST_LAYER_DOMAINS=1" >> "$APP/.env"
grep -q '^SNI_FALLBACK=on' "$APP/.env" || { echo "SNI_FALLBACK=on is missing from .env; unknown names would be dropped"; exit 1; }
SECRET=$(grep '^INTERNAL_SECRET=' "$APP/.env" | cut -d= -f2-)
PORT=$(grep '^PORT=' "$APP/.env" | cut -d= -f2- || true); PORT=${PORT:-3000}

sed -e "s|__SECRET__|$SECRET|" -e "s|__APP_PORT__|$PORT|" "$HERE/Caddyfile.template" > /etc/caddy/Caddyfile
chown root:caddy /etc/caddy/Caddyfile; chmod 640 /etc/caddy/Caddyfile
caddy validate --config /etc/caddy/Caddyfile >/dev/null 2>&1 || { echo "Caddyfile is not valid:"; caddy validate --config /etc/caddy/Caddyfile; exit 1; }
systemctl enable caddy >/dev/null 2>&1
systemctl restart caddy || { echo "caddy did not start"; journalctl -u caddy -n 20 --no-pager; exit 1; }

check() { curl -s -o /dev/null -w "%{http_code}" --max-time 8 --resolve "$1:443:127.0.0.1" "https://$1/" || true; }
NAMES=$(grep -RhE '^\s*server_name\s' /etc/nginx/sites-enabled/ | sed -E 's/^\s*server_name\s+//; s/;.*$//' | tr ' ' '\n' | grep -E '^[A-Za-z0-9.-]+\.[A-Za-z]{2,}$' | sort -u)
declare -A BEFORE
for h in $NAMES; do BEFORE[$h]=$(check "$h"); done

bash "$HERE/nginx-map.sh" /etc/nginx/sites-enabled "$DOMAIN" "$FRONT" > /etc/nginx/stream.conf || rollback "could not write stream.conf"

# plain http for any other name goes to https. nginx's stock welcome site holds
# that place on a fresh install: switch it off, and let the revert put it back.
STOCK=/etc/nginx/sites-enabled/default
if [ -L $STOCK ] && grep -qE '^\s*root\s+/var/www/html;' $STOCK && grep -qE '^\s*server_name\s+_;' $STOCK; then
  readlink -f $STOCK > $D/default.disabled
  rm $STOCK
fi
if ! grep -RqE --exclude=serverkit-redirect 'listen\s+80\s+default_server' /etc/nginx/sites-enabled/; then
  cat > /etc/nginx/sites-enabled/serverkit-redirect <<'VHOST'
server {
    listen 80 default_server;
    listen [::]:80 default_server;
    server_name _;
    return 301 https://$host$request_uri;
}
VHOST
else
  echo "note: port 80 already has a default server; left as it is"
fi

nginx -t 2>&1 || rollback "nginx -t failed"
systemctl reload nginx || rollback "reload failed"
sleep 2
for h in $NAMES; do
  now=$(check "$h"); echo "$h  before ${BEFORE[$h]}  now $now"
  [ "$now" = "${BEFORE[$h]}" ] || rollback "$h answers differently"
done
echo "APPLIED. Now restart the app so it reads .env, then turn on Domain routing in the admin panel:"
echo "  cd $APP && set -a && . ./.env && set +a && pm2 restart serverkit-labs --update-env"
