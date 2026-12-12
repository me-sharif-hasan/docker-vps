#!/usr/bin/env bash
# Runs on a DIFFERENT machine from the master (cron, every minute). The master
# cannot report its own death, so this does. Reads the bot settings from the
# env file given as the first argument and never prints them.
ENV_FILE="${1:?usage: watch-from-outside.sh <env file> [url]}"
URL="${2:-https://serverkithost.link/api/public/status}"
STATE="$HOME/.serverkit-watch"
read_var () { grep -m1 "^$1=" "$ENV_FILE" | cut -d= -f2- | tr -d '"\r' | tr -d "'"; }
TOKEN="$(read_var TELEGRAM_BOT_TOKEN)"; CHAT="$(read_var TELEGRAM_CHAT_ID)"

say () {
  # The address holds the token, so it goes to curl on stdin, not in the process list.
  printf 'url = "https://api.telegram.org/bot%s/sendMessage"\n' "$TOKEN" |
    curl -s -m 10 -o /dev/null -K - --data-urlencode "chat_id=$CHAT" --data-urlencode "text=$1"
}

fails=$(cat "$STATE" 2>/dev/null || echo 0)
if curl -sf -m 20 -o /dev/null "$URL"; then
  [ "$fails" -ge 3 ] && say "🟢 ServerKit Labs is reachable again."
  echo 0 > "$STATE"
else
  fails=$((fails + 1)); echo "$fails" > "$STATE"
  [ "$fails" -eq 3 ] && say "🔴 ServerKit Labs is not reachable from outside (3 minutes): $URL"
fi
