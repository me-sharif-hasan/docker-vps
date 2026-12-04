'use strict'

const { RUNNER_USER, IMAGE_NAME, LAB_STORAGE_MOUNT } = require('../constants')
const { shQuote } = require('./exec')

// Bash for "Setup Hosting". Every function returns a string we author; the only
// values interpolated are ones validated elsewhere (user names, IPs, ports) and
// each goes through shQuote or a numeric cast anyway.
//
// All steps are idempotent: running Setup Hosting twice changes nothing the
// second time. They NEVER touch the master's own firewall or routes.

const ABUSE_PORTS = '25 465 587 6667 6697 445 139 23' // mirrors firewall-egress.js
const PREAMBLE = `set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
step() { echo "== $1"; }
`

// Step A: operating system, runner user, lab storage, sudoers.
function systemScript ({ sshUser, quota }) {
  return `${PREAMBLE}
step preflight
[ "$(id -u)" = 0 ] || { echo "must run as root"; exit 1; }
. /etc/os-release
case "$ID" in debian|ubuntu) ;; *) echo "unsupported system: $ID (Debian or Ubuntu needed)"; exit 1;; esac
command -v systemctl >/dev/null || { echo "systemd is required"; exit 1; }

step packages
apt-get update -y
apt-get install -y podman uidmap slirp4netns wireguard-tools iptables ufw lxcfs xfsprogs curl ca-certificates python3
# passt (the pasta network backend) is not packaged on older Ubuntu releases; podman falls back to slirp4netns.
apt-get install -y passt || echo "passt not available here: using slirp4netns"
command -v iptables-legacy >/dev/null || { echo "iptables-legacy is missing"; exit 1; }

step runner-user
id ${RUNNER_USER} >/dev/null 2>&1 || useradd -m -s /bin/bash ${RUNNER_USER}
grep -q '^${RUNNER_USER}:' /etc/subuid || usermod --add-subuids 100000-165535 ${RUNNER_USER}
grep -q '^${RUNNER_USER}:' /etc/subgid || usermod --add-subgids 100000-165535 ${RUNNER_USER}
loginctl enable-linger ${RUNNER_USER}
systemctl enable --now lxcfs

step sudoers
SUDOERS=/etc/sudoers.d/serverkit-labs
TMP=$(mktemp)
cat > "$TMP" <<'RULES'
# Written by ServerKit Labs "Setup Hosting". Only what the master needs.
${sshUser} ALL=(${RUNNER_USER}) NOPASSWD: ALL
${sshUser} ALL=(root) NOPASSWD: /usr/sbin/xfs_quota, /usr/sbin/ufw, /usr/sbin/iptables-legacy, /usr/sbin/ip6tables-legacy, /usr/bin/wg, /usr/sbin/wg
RULES
visudo -cf "$TMP"
install -m 0440 -o root -g root "$TMP" "$SUDOERS"
rm -f "$TMP"

step storage
${quota ? `command -v xfs_quota >/dev/null
OPTS=$(findmnt -no FSTYPE,OPTIONS ${LAB_STORAGE_MOUNT} 2>/dev/null || true)
case "$OPTS" in *xfs*prjquota*|*xfs*pquota*) ;; *)
  echo "${LAB_STORAGE_MOUNT} is not an XFS filesystem mounted with project quotas (prjquota)."
  echo "Prepare that disk first, or add this host with disk quotas switched off."
  exit 1;; esac
install -d -o ${RUNNER_USER} -g ${RUNNER_USER} ${LAB_STORAGE_MOUNT}/containers
CONF=/home/${RUNNER_USER}/.config/containers/storage.conf
if [ ! -f "$CONF" ]; then
  install -d -o ${RUNNER_USER} -g ${RUNNER_USER} "$(dirname "$CONF")"
  printf '[storage]\\ndriver = "overlay"\\ngraphroot = "${LAB_STORAGE_MOUNT}/containers/storage"\\n' > "$CONF"
  chown ${RUNNER_USER}:${RUNNER_USER} "$CONF"
fi` : 'echo "disk quotas switched off for this host: disk limits will NOT be enforced"'}
echo "== done"
`
}

// Step B1: make (or reuse) this host's WireGuard key and print the public half.
function wgKeyScript () {
  return `${PREAMBLE}
step wg-key
umask 077
mkdir -p /etc/wireguard
[ -s /etc/wireguard/lab.key ] || wg genkey > /etc/wireguard/lab.key
echo "WGPUB=$(wg pubkey < /etc/wireguard/lab.key)"
`
}

// Step B2: write the tunnel config, route the runner's traffic through it, firewall.
function networkScript ({ tunnelIp, oracle, sshPort, mode = 'all' }) {
  if (!['all', 'free', 'open'].includes(mode)) throw new Error('Unknown proxy mode')
  const iface = 'lab'
  return `${PREAMBLE}
step wg-config
UID_R=$(id -u ${RUNNER_USER})
umask 077
mkdir -p /etc/wireguard
echo ${shQuote(mode === 'all' ? 'all' : mode === 'free' ? 'free' : 'open')} > /etc/wireguard/lab.mode
cat > /etc/wireguard/${iface}.conf <<CONF
[Interface]
Address = ${tunnelIp}/32
PrivateKey = $(cat /etc/wireguard/lab.key)
Table = off
MTU = 1380
# Two rules, both into table 100 (default route = the tunnel):
#  1. "from the tunnel address": replies to connections that came in through the
#     proxy go back out the same way, and a lab started with its outgoing
#     address bound to the tunnel always uses it. Needed in every proxy mode.
#  2. "uidrange of the runner": ALL lab traffic leaves through the proxy. Only
#     present in the "proxy for everyone" mode. The host's own SSH, updates
#     and the tunnel itself are never affected.
PostUp = ip rule add from ${tunnelIp}/32 lookup 100 priority 99 || true; if [ "\\$(cat /etc/wireguard/lab.mode 2>/dev/null)" = all ]; then ip rule add uidrange $UID_R-$UID_R lookup 100 priority 100 || true; fi; ip route replace default dev %i table 100; iptables-legacy -t mangle -A OUTPUT -o %i -p tcp --tcp-flags SYN,RST SYN -j TCPMSS --clamp-mss-to-pmtu
PostDown = ip rule del from ${tunnelIp}/32 lookup 100 priority 99 || true; ip rule del uidrange $UID_R-$UID_R lookup 100 priority 100 || true; ip route flush table 100 || true; iptables-legacy -t mangle -D OUTPUT -o %i -p tcp --tcp-flags SYN,RST SYN -j TCPMSS --clamp-mss-to-pmtu || true

[Peer]
PublicKey = ${oracle.wgPublicKey}
Endpoint = ${oracle.wgEndpoint}
AllowedIPs = 0.0.0.0/0
PersistentKeepalive = 25
CONF
chmod 600 /etc/wireguard/${iface}.conf
if systemctl is-active --quiet wg-quick@${iface}; then systemctl restart wg-quick@${iface}; else systemctl enable --now wg-quick@${iface}; fi

step runner-ipv6
# pasta relays over IPv6 when it can; lab traffic is routed over IPv4 only.
ip6tables-legacy -C OUTPUT -m owner --uid-owner ${RUNNER_USER} -j REJECT 2>/dev/null || ip6tables-legacy -A OUTPUT -m owner --uid-owner ${RUNNER_USER} -j REJECT

step firewall
ufw allow ${Number(sshPort)}/tcp comment 'serverkit-labs ssh' >/dev/null
ufw default deny incoming >/dev/null
ufw default allow outgoing >/dev/null
ufw status | grep -q '^Status: active' || ufw --force enable
echo "== done"
`
}

// Switch the proxy mode on a host that is already set up, without touching the
// tunnel itself. Idempotent. "all" adds the runner-uid rule, the others remove it.
// Running labs keep their TCP connections only until the route changes: the
// exit address of everything they do next is the new one.
function egressScript ({ tunnelIp, mode }) {
  if (!['all', 'free', 'open'].includes(mode)) throw new Error('Unknown proxy mode')
  const tun = shQuote(tunnelIp)
  return `${PREAMBLE}
step egress-mode
UID_R=$(id -u ${RUNNER_USER})
ip rule | grep -q "from ${tunnelIp} lookup 100" || ip rule add from ${tun}/32 lookup 100 priority 99
${mode === 'all'
    ? 'ip rule | grep -q "uidrange $UID_R-$UID_R lookup 100" || ip rule add uidrange $UID_R-$UID_R lookup 100 priority 100'
    : 'while ip rule | grep -q "uidrange $UID_R-$UID_R lookup 100"; do ip rule del uidrange $UID_R-$UID_R lookup 100 priority 100 || break; done'}
# Persist across a tunnel restart (the tunnel's PostUp reads this file).
umask 077
echo ${shQuote(mode)} > /etc/wireguard/lab.mode
echo "== done"
`
}

// What the admin (or the optional automatic step) runs ON ORACLE. Additive and
// idempotent: it never deletes or edits an existing rule. Not run unless
// oracle.autoConfigure is on, because IP Proxy is the only way in for every lab.
function oracleScript ({ host, oracle }) {
  const iface = shQuote(oracle.wgInterface)
  const pub = shQuote(host.wgPublicKey)
  const tun = shQuote(host.tunnelIp)
  const net = `${oracle.tunnelPrefix}0/24`
  return `${PREAMBLE}
# ServerKit Labs: add host "${host.name.replace(/[^\w .-]/g, '')}" (${host.tunnelIp}, ports ${host.portStart}-${host.portEnd})
WAN=$(ip route get 1.1.1.1 | awk '{for(i=1;i<=NF;i++) if($i=="dev") print $(i+1); exit}')
sysctl -w net.ipv4.ip_forward=1 >/dev/null
grep -q '^net.ipv4.ip_forward *= *1' /etc/sysctl.conf /etc/sysctl.d/*.conf 2>/dev/null || echo 'net.ipv4.ip_forward=1' > /etc/sysctl.d/99-serverkit-forward.conf

step wg-peer
wg set ${iface} peer ${pub} allowed-ips ${tun}/32
CONF=/etc/wireguard/${oracle.wgInterface}.conf
if [ -f "$CONF" ] && ! grep -qF ${pub} "$CONF"; then
  printf '\\n[Peer]\\n# serverkit-labs ${host.hostId}\\nPublicKey = %s\\nAllowedIPs = %s/32\\n' ${pub} ${tun} >> "$CONF"
fi

step forward-ports
iptables -t nat -C PREROUTING -p tcp --dport ${host.portStart}:${host.portEnd} -j DNAT --to-destination ${host.tunnelIp} 2>/dev/null || \\
  iptables -t nat -A PREROUTING -p tcp --dport ${host.portStart}:${host.portEnd} -j DNAT --to-destination ${host.tunnelIp}
iptables -C FORWARD -d ${host.tunnelIp} -p tcp --dport ${host.portStart}:${host.portEnd} -j ACCEPT 2>/dev/null || \\
  iptables -I FORWARD -d ${host.tunnelIp} -p tcp --dport ${host.portStart}:${host.portEnd} -j ACCEPT
iptables -C FORWARD -s ${tun} -j ACCEPT 2>/dev/null || iptables -I FORWARD -s ${tun} -j ACCEPT

step masquerade
iptables -t nat -C POSTROUTING -s ${net} -o "$WAN" -j MASQUERADE 2>/dev/null || iptables -t nat -A POSTROUTING -s ${net} -o "$WAN" -j MASQUERADE
# Abuse ports cannot be used through IP Proxy either.
for p in ${ABUSE_PORTS}; do
  iptables -C FORWARD -s ${net} -p tcp --dport $p -j DROP 2>/dev/null || iptables -I FORWARD -s ${net} -p tcp --dport $p -j DROP
done
command -v netfilter-persistent >/dev/null && netfilter-persistent save || true
echo "== done"
echo "Remember: open TCP ${host.portStart}-${host.portEnd} in the cloud security list for this machine."
`
}

// Health: one script, key=value lines, parsed by health.js. Read-only.
function healthScript ({ isMaster, quota, wgInterface = 'lab' }) {
  return `set -u
R=${RUNNER_USER}
echo "now=$(date +%s)"
echo "cpus=$(nproc)"
echo "mem_total_mb=$(awk '/MemTotal/ {print int($2/1024)}' /proc/meminfo)"
echo "mem_avail_mb=$(awk '/MemAvailable/ {print int($2/1024)}' /proc/meminfo)"
echo "disk_free_pct=$(df -P ${quota ? LAB_STORAGE_MOUNT : '/'} 2>/dev/null | awk 'NR==2 {gsub("%","",$5); print 100-$5}')"
echo "podman=$(sudo -n -i -u $R podman info --format '{{.Version.Version}}' 2>/dev/null || echo FAIL)"
echo "image=$(sudo -n -i -u $R podman image exists ${IMAGE_NAME} >/dev/null 2>&1 && echo ok || echo missing)"
echo "containers=$(sudo -n -i -u $R podman ps -a --filter name=^lab- -q 2>/dev/null | wc -l)"
echo "lxcfs=$(systemctl is-active lxcfs 2>/dev/null || echo inactive)"
echo "quota=$(findmnt -no FSTYPE,OPTIONS ${LAB_STORAGE_MOUNT} 2>/dev/null | grep -Eq 'xfs.*(prjquota|pquota)' && echo ok || echo missing)"
echo "ufw=$(sudo -n ufw status 2>/dev/null | head -1 | awk '{print $2}')"
echo "egress_rules=$( (sudo -n iptables-legacy -S OUTPUT 2>/dev/null; sudo -n ip6tables-legacy -S OUTPUT 2>/dev/null) | grep -c -- "--uid-owner $R" )"
${isMaster ? '' : `echo "wg_handshake_age=$(sudo -n wg show ${wgInterface} latest-handshakes 2>/dev/null | awk -v n=$(date +%s) '$2>0 {print n-$2; exit}')"
echo "wg_up=$(ip link show ${wgInterface} >/dev/null 2>&1 && echo ok || echo down)"
echo "route_src=$(ip rule 2>/dev/null | grep -c '^[0-9]*:[[:space:]]*from [0-9.]* lookup 100')"
echo "route_uid=$(ip rule 2>/dev/null | grep -c 'uidrange .* lookup 100')"
echo "egress_ip=$(timeout 8 sudo -n -u $R curl -4 -s https://api.ipify.org 2>/dev/null || echo unknown)"`}
`
}

// Prepares a brand-new machine to be the IP Proxy (the public hub). ADDITIVE:
// it never overwrites an existing WireGuard config or key, never flushes a
// firewall rule, and never enables a firewall that was off. Prints the public
// key (PROXY_PUB=) and the public port (PROXY_PORT=) it ended up with.
function proxyBootstrapScript ({ wgInterface, tunnelPrefix, wgPort }) {
  const iface = shQuote(wgInterface)
  const port = Number(wgPort)
  return `${PREAMBLE}
export DEBIAN_FRONTEND=noninteractive
step packages
apt-get update -y
apt-get install -y wireguard iptables curl
command -v iptables >/dev/null || { echo "iptables is missing"; exit 1; }

step forwarding
sysctl -w net.ipv4.ip_forward=1 >/dev/null
echo 'net.ipv4.ip_forward=1' > /etc/sysctl.d/99-serverkit-forward.conf

step wg-key
umask 077
mkdir -p /etc/wireguard
[ -s /etc/wireguard/${wgInterface}.key ] || wg genkey > /etc/wireguard/${wgInterface}.key

step wg-config
if [ -e /etc/wireguard/${wgInterface}.conf ]; then
  echo "A WireGuard config named ${wgInterface} already exists here: left untouched (its listen port is kept)."
else
  cat > /etc/wireguard/${wgInterface}.conf <<CONF
[Interface]
Address = ${tunnelPrefix}1/24
ListenPort = ${port}
PrivateKey = $(cat /etc/wireguard/${wgInterface}.key)
CONF
  chmod 600 /etc/wireguard/${wgInterface}.conf
fi
systemctl enable --now wg-quick@${wgInterface}
systemctl is-active --quiet wg-quick@${wgInterface} || systemctl restart wg-quick@${wgInterface}

step host-firewall
LISTEN=$(wg show ${iface} listen-port)
iptables -C INPUT -p udp --dport "$LISTEN" -j ACCEPT 2>/dev/null || iptables -I INPUT -p udp --dport "$LISTEN" -j ACCEPT
iptables -C INPUT -i ${iface} -j ACCEPT 2>/dev/null || iptables -I INPUT -i ${iface} -j ACCEPT
command -v netfilter-persistent >/dev/null && netfilter-persistent save || true

echo "PROXY_PUB=$(wg pubkey < /etc/wireguard/${wgInterface}.key)"
echo "PROXY_PORT=$LISTEN"
echo "== done"
echo "Remember: open UDP $LISTEN in the cloud security list for this machine."
`
}

module.exports = { systemScript, wgKeyScript, networkScript, egressScript, oracleScript, proxyBootstrapScript, healthScript, ABUSE_PORTS, MODES: ['all', 'free', 'open'] }
