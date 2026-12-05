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

// The login the master uses on a new machine. Created by bootstrapScript().
const ADMIN_USER = 'skadmin'
const STORAGE_IMAGE = '/var/lib/serverkit/lab-storage.xfs'
const MIN_DISK_GB = 10
const APT = 'apt-get -o DPkg::Lock::Timeout=600'

// Run ONCE as root on a brand-new VPS (paste into a root shell, or give it to
// the provider as first-boot "user data"). Creates the login the master uses,
// installs the master's PUBLIC key and prints the machine's own SSH
// fingerprint for the admin to compare. Setup Hosting does everything else.
function bootstrapScript ({ publicKey }) {
  return `#!/bin/bash
${PREAMBLE}
[ "$(id -u)" = 0 ] || { echo "run this as root"; exit 1; }
if ! command -v sudo >/dev/null || [ ! -x /usr/sbin/sshd ]; then
  ${APT} update -y
  ${APT} install -y sudo openssh-server
fi
id ${ADMIN_USER} >/dev/null 2>&1 || useradd -m -s /bin/bash ${ADMIN_USER}
HOME_DIR=$(getent passwd ${ADMIN_USER} | cut -d: -f6)
install -d -m 700 -o ${ADMIN_USER} -g ${ADMIN_USER} "$HOME_DIR/.ssh"
KEY=${shQuote(publicKey)}
grep -qxF "$KEY" "$HOME_DIR/.ssh/authorized_keys" 2>/dev/null || echo "$KEY" >> "$HOME_DIR/.ssh/authorized_keys"
chown ${ADMIN_USER}:${ADMIN_USER} "$HOME_DIR/.ssh/authorized_keys"
chmod 600 "$HOME_DIR/.ssh/authorized_keys"
# Setup Hosting installs packages and writes system config, so this login has full sudo.
mkdir -p /etc/sudoers.d
echo '${ADMIN_USER} ALL=(ALL) NOPASSWD: ALL' > /etc/sudoers.d/serverkit-admin
chmod 440 /etc/sudoers.d/serverkit-admin
[ -f /etc/ssh/ssh_host_ed25519_key.pub ] || ssh-keygen -A
echo "Ready. This machine's SSH fingerprint (compare it in the admin panel):"
ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub
`
}

// Step A: operating system, runner user, resource delegation, lab storage.
// Works on a blank Debian / Ubuntu VPS.
function systemScript ({ quota, diskGb = null, arch = null }) {
  const size = diskGb ? Math.max(MIN_DISK_GB, Math.floor(Number(diskGb))) : 0
  return `${PREAMBLE}
step preflight
[ "$(id -u)" = 0 ] || { echo "must run as root"; exit 1; }
. /etc/os-release
case "$ID" in debian|ubuntu) ;; *) echo "unsupported system: $ID (Debian or Ubuntu needed)"; exit 1;; esac
command -v systemctl >/dev/null || { echo "systemd is required"; exit 1; }
${arch ? `[ "$(uname -m)" = ${shQuote(arch)} ] || { echo "this machine is $(uname -m) but the lab image is built for ${arch}"; exit 1; }` : ''}
[ -f /sys/fs/cgroup/cgroup.controllers ] || { echo "cgroup v2 is required (use a newer OS release)"; exit 1; }
if command -v cloud-init >/dev/null; then timeout 600 cloud-init status --wait >/dev/null 2>&1 || true; fi

step packages
${APT} update -y
# --no-install-recommends: otherwise apt may pull in a whole new kernel for WireGuard.
${APT} install -y --no-install-recommends wireguard-tools
${APT} install -y sudo podman uidmap slirp4netns dbus-user-session iproute2 iptables ufw lxcfs fuse3 xfsprogs curl ca-certificates python3
# passt (the pasta network backend) is not packaged on older releases; podman falls back to slirp4netns.
${APT} install -y passt || echo "passt not available here: using slirp4netns"
command -v iptables-legacy >/dev/null || { echo "iptables-legacy is missing"; exit 1; }
modprobe wireguard 2>/dev/null || true
ip link del skwgtest 2>/dev/null || true
ip link add skwgtest type wireguard 2>/dev/null || { echo "this machine's kernel cannot create WireGuard interfaces (container-based VPS?)"; exit 1; }
ip link del skwgtest

step runner-user
id ${RUNNER_USER} >/dev/null 2>&1 || useradd -m -s /bin/bash ${RUNNER_USER}
grep -q '^${RUNNER_USER}:' /etc/subuid || usermod --add-subuids 100000-165535 ${RUNNER_USER}
grep -q '^${RUNNER_USER}:' /etc/subgid || usermod --add-subgids 100000-165535 ${RUNNER_USER}

step resource-limits
# Without delegation a rootless runner may not set CPU or CPU-set limits.
mkdir -p /etc/systemd/system/user@.service.d
printf '[Service]\\nDelegate=cpu cpuset io memory pids\\n' > /etc/systemd/system/user@.service.d/serverkit-delegate.conf
systemctl daemon-reload
loginctl enable-linger ${RUNNER_USER}
UID_R=$(id -u ${RUNNER_USER})
systemctl start user@$UID_R.service
CG=$(systemctl show -p ControlGroup --value user@$UID_R.service)
CTRL=/sys/fs/cgroup$CG/cgroup.controllers
delegated() { for c in cpu cpuset memory pids; do grep -qw $c "$CTRL" 2>/dev/null || return 1; done; }
delegated || systemctl restart user@$UID_R.service
for i in $(seq 1 20); do delegated && break; sleep 1; done
delegated || { echo "CPU and memory limits could not be delegated to the runner: reboot this machine and run Setup Hosting again"; exit 1; }
systemctl enable --now lxcfs
# Earlier versions wrote a second sudoers file; the master's login already has sudo.
rm -f /etc/sudoers.d/serverkit-labs

step storage
${quota ? `has_quota() { findmnt -no FSTYPE,OPTIONS ${LAB_STORAGE_MOUNT} 2>/dev/null | grep -Eq '^xfs .*(prjquota|pquota)'; }
if ! has_quota; then
  if findmnt -n ${LAB_STORAGE_MOUNT} >/dev/null 2>&1; then
    echo "${LAB_STORAGE_MOUNT} is already mounted without XFS project quotas. It was left untouched: fix or unmount it first."; exit 1
  fi
  IMG=${STORAGE_IMAGE}
  mkdir -p "$(dirname "$IMG")" ${LAB_STORAGE_MOUNT}
  if [ ! -f "$IMG" ]; then
    FREE=$(df -BG --output=avail "$(dirname "$IMG")" | tail -1 | tr -dc 0-9)
    KEEP=$(( FREE / 5 )); [ "$KEEP" -lt 10 ] && KEEP=10
    SIZE=${size}; [ "$SIZE" -gt 0 ] || SIZE=$(( FREE - KEEP ))
    [ "$SIZE" -ge ${MIN_DISK_GB} ] && [ "$SIZE" -lt "$FREE" ] || { echo "not enough free disk for lab storage ($FREE GB free)"; exit 1; }
    echo "creating a $SIZE GB lab disk"
    rm -f "$IMG.part"
    fallocate -l "$SIZE"G "$IMG.part"
    mkfs.xfs -q "$IMG.part"
    mv "$IMG.part" "$IMG"
  fi
  grep -qF "$IMG ${LAB_STORAGE_MOUNT} " /etc/fstab || echo "$IMG ${LAB_STORAGE_MOUNT} xfs loop,prjquota,nofail 0 0" >> /etc/fstab
  mount ${LAB_STORAGE_MOUNT}
  has_quota || { echo "the lab disk did not mount with project quotas"; exit 1; }
fi
install -d -o ${RUNNER_USER} -g ${RUNNER_USER} ${LAB_STORAGE_MOUNT}/containers
CONF=/home/${RUNNER_USER}/.config/containers/storage.conf
if [ ! -f "$CONF" ]; then
  install -d -o ${RUNNER_USER} -g ${RUNNER_USER} /home/${RUNNER_USER}/.config /home/${RUNNER_USER}/.config/containers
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

const EGRESS_BIN = '/usr/local/sbin/serverkit-labs-egress'
const EGRESS_ENV = '/etc/serverkit-labs/egress.env'

// Everything that decides where lab traffic may go, in one idempotent script on
// the host. It runs at boot and whenever the tunnel comes up, so a reboot keeps
// the blocks, and it FAILS CLOSED: table 100 always holds a blackhole route, so
// with the tunnel down proxied traffic is dropped, never sent out directly.
const egressFile = () => `cat > ${EGRESS_BIN} <<'EGRESS'
#!/bin/bash
set -eu
. ${EGRESS_ENV}
UID_R=$(id -u ${RUNNER_USER})
ip route replace blackhole default table 100 metric 1000
if ip link show lab >/dev/null 2>&1; then ip route replace default dev lab table 100 metric 10 || true; fi
# Replies to connections that came in through the proxy, and labs bound to the tunnel address.
ip rule | grep -q "from $TUN lookup 100" || ip rule add from "$TUN/32" lookup 100 priority 99
# "Proxy for everyone": ALL lab traffic. The host's own SSH and updates are never affected.
if [ "$MODE" = all ]; then
  ip rule | grep -q "uidrange $UID_R-$UID_R lookup 100" || ip rule add uidrange "$UID_R-$UID_R" lookup 100 priority 100
else
  while ip rule | grep -q "uidrange $UID_R-$UID_R lookup 100"; do ip rule del uidrange "$UID_R-$UID_R" lookup 100 priority 100 || break; done
fi
# pasta relays over IPv6 when it can; lab traffic is routed over IPv4 only.
# "iptables -C" cannot be trusted: ip6tables-legacy 1.8.9 (Debian 12) says a rule
# exists as soon as a similar one does. Read the chain instead.
has_rule() { "$1" -S OUTPUT | grep -Eq -- "--uid-owner ($UID_R|${RUNNER_USER}) $2$"; }
has_rule ip6tables-legacy "-j REJECT.*" || ip6tables-legacy -A OUTPUT -m owner --uid-owner ${RUNNER_USER} -j REJECT
for p in ${ABUSE_PORTS}; do
  for bin in iptables-legacy ip6tables-legacy; do
    has_rule $bin ".*--dport $p -j DROP" || $bin -I OUTPUT -m owner --uid-owner ${RUNNER_USER} -p tcp --dport $p -j DROP
  done
done
EGRESS
chmod 755 ${EGRESS_BIN}
cat > /etc/systemd/system/serverkit-labs-egress.service <<'UNIT'
[Unit]
Description=ServerKit Labs outgoing traffic rules
After=network-pre.target ufw.service
Before=wg-quick@lab.service
[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=${EGRESS_BIN}
[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload`

const writeEnv = (tunnelIp, mode) => `mkdir -p /etc/serverkit-labs
printf 'TUN=%s\\nMODE=%s\\n' ${shQuote(tunnelIp)} ${shQuote(mode)} > ${EGRESS_ENV}`

// Step B2: write the tunnel config, route the runner's traffic through it, firewall.
function networkScript ({ tunnelIp, oracle, sshPort, mode = 'all' }) {
  if (!['all', 'free', 'open'].includes(mode)) throw new Error('Unknown proxy mode')
  const iface = 'lab'
  return `${PREAMBLE}
step egress-rules
${writeEnv(tunnelIp, mode)}
${egressFile()}

step wg-config
umask 077
mkdir -p /etc/wireguard
cat > /etc/wireguard/${iface}.conf <<CONF
[Interface]
Address = ${tunnelIp}/32
PrivateKey = $(cat /etc/wireguard/lab.key)
Table = off
MTU = 1380
PostUp = ${EGRESS_BIN}; iptables-legacy -t mangle -A OUTPUT -o %i -p tcp --tcp-flags SYN,RST SYN -j TCPMSS --clamp-mss-to-pmtu
PostDown = iptables-legacy -t mangle -D OUTPUT -o %i -p tcp --tcp-flags SYN,RST SYN -j TCPMSS --clamp-mss-to-pmtu || true

[Peer]
PublicKey = ${oracle.wgPublicKey}
Endpoint = ${oracle.wgEndpoint}
AllowedIPs = 0.0.0.0/0
PersistentKeepalive = 25
CONF
chmod 600 /etc/wireguard/${iface}.conf

step firewall
ufw allow ${Number(sshPort)}/tcp comment 'serverkit-labs ssh' >/dev/null
ufw default deny incoming >/dev/null
ufw default allow outgoing >/dev/null
ufw status | grep -q '^Status: active' || ufw --force enable

step tunnel
systemctl enable serverkit-labs-egress.service >/dev/null 2>&1
systemctl restart serverkit-labs-egress.service
if systemctl is-active --quiet wg-quick@${iface}; then systemctl restart wg-quick@${iface}; else systemctl enable --now wg-quick@${iface}; fi
${EGRESS_BIN}
echo "== done"
`
}

// Switch the proxy mode on a host that is already set up, without touching the
// tunnel itself. Idempotent. Running labs keep their TCP connections only until
// the route changes: the exit address of what they do next is the new one.
function egressScript ({ tunnelIp, mode }) {
  if (!['all', 'free', 'open'].includes(mode)) throw new Error('Unknown proxy mode')
  return `${PREAMBLE}
step egress-mode
[ -x ${EGRESS_BIN} ] || { echo "run Setup Hosting on this host first"; exit 1; }
${writeEnv(tunnelIp, mode)}
${EGRESS_BIN}
echo "== done"
`
}

// ── on the IP Proxy: rules that survive a reboot ─────────────────────────────
// Each host (and the hub itself) gets one file in PROXY_DIR; PROXY_BIN applies
// them all, then puts the abuse-port DROPs back ON TOP of every ACCEPT.
const PROXY_DIR = '/etc/serverkit-proxy.d'
const PROXY_BIN = '/usr/local/sbin/serverkit-proxy-rules'
const proxyRunner = ({ wgInterface, tunnelPrefix }) => `mkdir -p ${PROXY_DIR}
cat > ${PROXY_BIN} <<'RUNNER'
#!/bin/bash
set -eu
add() { local t=$1 c=$2; shift 2; iptables -t "$t" -C "$c" "$@" 2>/dev/null || iptables -t "$t" -A "$c" "$@"; }
top() { iptables -C "$@" 2>/dev/null || iptables -I "$@"; }
WAN=$(ip route get 1.1.1.1 | awk '{for(i=1;i<=NF;i++) if($i=="dev") print $(i+1); exit}')
for f in ${PROXY_DIR}/*.sh; do if [ -e "$f" ]; then . "$f"; fi; done
add nat POSTROUTING -s ${tunnelPrefix}0/24 -o "$WAN" -j MASQUERADE
# Abuse ports cannot be used through IP Proxy either.
for p in ${ABUSE_PORTS}; do
  while iptables -D FORWARD -s ${tunnelPrefix}0/24 -p tcp --dport $p -j DROP 2>/dev/null; do :; done
  iptables -I FORWARD -s ${tunnelPrefix}0/24 -p tcp --dport $p -j DROP
done
RUNNER
chmod 755 ${PROXY_BIN}
cat > /etc/systemd/system/serverkit-proxy-rules.service <<'UNIT'
[Unit]
Description=ServerKit IP Proxy forwarding rules
Wants=network-online.target
After=network-online.target wg-quick@${wgInterface}.service ufw.service netfilter-persistent.service
[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=${PROXY_BIN}
[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable serverkit-proxy-rules.service >/dev/null 2>&1`

// What the admin (or the optional automatic step) runs ON ORACLE. Additive and
// idempotent: it never deletes or edits a rule it did not write. Not run unless
// oracle.autoConfigure is on, because IP Proxy is the only way in for every lab.
function oracleScript ({ host, oracle }) {
  const iface = shQuote(oracle.wgInterface)
  const pub = shQuote(host.wgPublicKey)
  const tun = shQuote(host.tunnelIp)
  const ports = `${Number(host.portStart)}:${Number(host.portEnd)}`
  return `${PREAMBLE}
# ServerKit Labs: add host "${host.name.replace(/[^\w .-]/g, '')}" (${host.tunnelIp}, ports ${host.portStart}-${host.portEnd})
sysctl -w net.ipv4.ip_forward=1 >/dev/null
grep -q '^net.ipv4.ip_forward *= *1' /etc/sysctl.conf /etc/sysctl.d/*.conf 2>/dev/null || echo 'net.ipv4.ip_forward=1' > /etc/sysctl.d/99-serverkit-forward.conf

step wg-peer
wg set ${iface} peer ${pub} allowed-ips ${tun}/32
CONF=/etc/wireguard/${oracle.wgInterface}.conf
if [ -f "$CONF" ] && ! grep -qF ${pub} "$CONF"; then
  printf '\\n[Peer]\\n# serverkit-labs ${host.hostId}\\nPublicKey = %s\\nAllowedIPs = %s/32\\n' ${pub} ${tun} >> "$CONF"
fi

step forward-ports
${proxyRunner(oracle)}
cat > ${PROXY_DIR}/${host.hostId}.sh <<'RULES'
add nat PREROUTING -p tcp --dport ${ports} -j DNAT --to-destination ${host.tunnelIp}
# The host's firewall only admits the proxy's tunnel address on lab ports.
add nat POSTROUTING -o ${oracle.wgInterface} -d ${host.tunnelIp} -p tcp --dport ${ports} -j MASQUERADE
top FORWARD -d ${host.tunnelIp} -p tcp --dport ${ports} -j ACCEPT
top FORWARD -d ${host.tunnelIp} -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
top FORWARD -s ${host.tunnelIp} -j ACCEPT
RULES
systemctl restart serverkit-proxy-rules.service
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
echo "ipv6_block=$(sudo -n ip6tables-legacy -S OUTPUT 2>/dev/null | grep -- "--uid-owner" | grep -v dport | grep -c REJECT)"
echo "netbackend=$(v=$(podman --version 2>/dev/null | awk '{print $3}'); if command -v pasta >/dev/null && [ "$(printf '4.4\\n%s\\n' "$v" | sort -V | head -1)" = 4.4 ]; then echo pasta; else echo slirp4netns; fi)"
echo "egress_rules=$( (sudo -n iptables-legacy -S OUTPUT 2>/dev/null; sudo -n ip6tables-legacy -S OUTPUT 2>/dev/null) | grep -E -- "--uid-owner ($R|$(id -u $R 2>/dev/null)) .*-j DROP" | wc -l)"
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
${APT} update -y
${APT} install -y --no-install-recommends wireguard-tools
${APT} install -y iptables curl iproute2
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
${proxyRunner({ wgInterface, tunnelPrefix })}
cat > ${PROXY_DIR}/00-hub.sh <<RULES
top INPUT -p udp --dport $LISTEN -j ACCEPT
top INPUT -i ${wgInterface} -j ACCEPT
RULES
systemctl restart serverkit-proxy-rules.service

echo "PROXY_PUB=$(wg pubkey < /etc/wireguard/${wgInterface}.key)"
echo "PROXY_PORT=$LISTEN"
echo "== done"
echo "Remember: open UDP $LISTEN in the cloud security list for this machine."
`
}

module.exports = { ADMIN_USER, bootstrapScript, systemScript, wgKeyScript, networkScript, egressScript, oracleScript, proxyBootstrapScript, healthScript, ABUSE_PORTS, MODES: ['all', 'free', 'open'] }
