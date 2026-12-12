'use strict'

const { execFile } = require('child_process')
const { promisify } = require('util')
const execFileAsync = promisify(execFile)
const hostExec = require('./hosts/exec')
const path = require('path')
const fs = require('fs')
const os = require('os')
const net = require('net')
const {
  MB, IMAGE_NAME, RUNNER_USER, CONTAINER_MEMORY_LIMIT, CONTAINER_MEMORY_SWAP,
  CONTAINER_CPU_QUOTA, CONTAINER_CPU_PERIOD, CONTAINER_PIDS_LIMIT,
  CONTAINER_IO_READ_BPS, CONTAINER_IO_WRITE_BPS, WEB_PORT_OFFSET,
  LXCFS_PROC_DIR, LXCFS_FILES, LXCFS_CPU_ONLINE,
  SSH_READY_TIMEOUT_MS, SSH_READY_POLL_INTERVAL_MS
} = require('./constants')

// Podman (not Docker) runs the lab containers. Reason: labs run full systemd
// as PID 1 (so labuser gets a real serviceable VPS, not just a bare shell),
// and systemd needs read-write control of its own cgroup subtree. Docker/runc
// only grants that via --privileged (which also hands the container every
// host device, e.g. real disks - the exact vulnerability this replaced) or
// --cgroupns=host (which shares the host's cgroup tree, letting a container
// tamper with unrelated host services' resource limits). Podman's
// --systemd=always uses crun's proper per-container cgroup delegation:
// systemd gets a writable, but genuinely isolated, cgroup view - verified
// manually that a container cannot reach any cgroup outside its own, and
// cannot mknod/mount any real device, all without Privileged or extra caps.

function podman(args, opts) {
  // Runs on the current host (see hosts/exec.js). On the master this is
  // exactly `sudo -i -u labrunner podman ...` as it always was; `-i` gives
  // the runner a real login environment (HOME, cwd, XDG_RUNTIME_DIR) - the
  // app's own home is 0750 and labrunner cannot reach it.
  return hostExec.podman(args, opts)
}

async function buildImageIfNeeded() {
  try {
    await podman(['image', 'inspect', IMAGE_NAME])
    return
  } catch {
    // A slave never builds: it receives the image from the master during
    // Setup Hosting. A missing image there means setup did not finish.
    if (!hostExec.isLocal()) throw new Error('This host does not have the lab image yet. Run Setup Hosting again.')
    const dockerfilePath = path.join(__dirname, '..', 'docker')
    // labrunner can't read this path directly - the app's home directory is
    // 0750 and labrunner isn't in its group, so traversal into it is
    // blocked regardless of the docker/ dir's own permissions. Stage a copy
    // somewhere labrunner owns before building.
    const stagedContext = '/tmp/serverkit-lab-build'
    await execFileAsync('sudo', ['rm', '-rf', stagedContext])
    await execFileAsync('sudo', ['cp', '-r', dockerfilePath, stagedContext])
    await execFileAsync('sudo', ['chown', '-R', `${RUNNER_USER}:${RUNNER_USER}`, stagedContext])
    await podman(['build', '-t', IMAGE_NAME, stagedContext])
  }
}

async function generateSshKeyPair() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lab-key-'))
  const keyPath = path.join(tmpDir, 'id_rsa')
  await execFileAsync('ssh-keygen', ['-t', 'rsa', '-b', '2048', '-f', keyPath, '-N', '', '-C', 'serverkit-lab'])
  const privateKey = fs.readFileSync(keyPath, 'utf8')
  const publicKey = fs.readFileSync(`${keyPath}.pub`, 'utf8')
  fs.rmSync(tmpDir, { recursive: true })
  return { privateKey, publicKey }
}

// Round-robin one real core per container (rather than pinning everyone to
// core 0) so concurrent sessions spread across the host's cores instead of
// contending for one. lxcfs's virtual cpuinfo lists the right core COUNT for
// the cgroup's cpu quota, but `nproc` reads sched_getaffinity, not
// /proc/cpuinfo - it still needs an actual cpuset restriction to report
// anything other than the host's full core count.
const cpusetRotation = new Map() // hostId -> counter
// A server gets as many cores as its CPU limit needs (2.0 -> two), never more
// than the machine has.
function nextCpuset(cpus) {
  const host = hostExec.currentHost()
  // A slave's core count comes from its health check; until known, do not pin.
  const cores = hostExec.isLocal(host) ? os.cpus().length : host.cpuCount
  if (!cores) return null
  const wanted = Math.min(cores, Math.max(1, Math.ceil(cpus)))
  const first = cpusetRotation.get(host.hostId) || 0
  cpusetRotation.set(host.hostId, first + wanted)
  return { cpus: Math.min(cpus, cores), set: Array.from({ length: wanted }, (_, i) => (first + i) % cores).sort((a, b) => a - b).join(',') }
}

// Older hosts have no pasta; both backends can pin the outgoing address.
function outboundNetwork(address) {
  return hostExec.currentHost().netBackend === 'slirp4netns'
    ? `slirp4netns:outbound_addr=${address}`
    : `pasta:-o,${address}`
}

// The whole disk (not a partition) holding / on this host, per host, found
// once. null = unknown: labs then simply get no disk caps.
const ioDeviceByHost = new Map()

async function ioDevice() {
  const id = hostExec.currentHost().hostId || 'local'
  if (!ioDeviceByHost.has(id)) {
    let device = null
    try {
      const script = 'd=$(findmnt -no SOURCE /); p=$(lsblk -no PKNAME "$d" 2>/dev/null | head -n1); [ -n "$p" ] && echo "/dev/$p"'
      const { stdout } = await hostExec.run(['sh', '-c', script], { timeout: 8000 })
      const match = String(stdout).trim().match(/^\/dev\/[a-z0-9]+$/)
      device = match ? match[0] : null
    } catch {
      device = null
    }
    ioDeviceByHost.set(id, device)
  }
  return ioDeviceByHost.get(id)
}

async function ioLimitArgs() {
  const device = await ioDevice()
  if (!device) return []
  return ['--device-read-bps', `${device}:${CONTAINER_IO_READ_BPS}`, '--device-write-bps', `${device}:${CONTAINER_IO_WRITE_BPS}`]
}

const IO_LIMIT_ERROR = /bps|io\.max|blkio|io controller|block device|cgroup|\/dev\/[a-z]/i

// [imageName] defaults to the stock lab image; a restored persisted lab
// passes the one-off image `podman import` built from its R2 snapshot
// instead, so the container starts from the owner's actual disk content.
// `outboundVia`: an address on THIS host (the tunnel address) the lab's outgoing
// connections must be sent from. Only set in the "proxy for free labs only"
// mode on an extra host: the host routes that address through the IP Proxy.
async function createContainer(uuid, publicKey, sshPort, imageName = IMAGE_NAME, limits = {}, { outboundVia = null } = {}) {
  if (outboundVia !== null && !/^(\d{1,3}\.){3}\d{1,3}$/.test(outboundVia)) throw new Error('Invalid outbound address')
  const wantedCpus = limits.cpus ?? CONTAINER_CPU_QUOTA / CONTAINER_CPU_PERIOD
  const cpuset = nextCpuset(wantedCpus)
  const lxcfsMounts = [
    ...LXCFS_FILES.flatMap(f => ['--mount', `type=bind,source=${LXCFS_PROC_DIR}/${f},destination=/proc/${f},ro=true`]),
    '--mount', `type=bind,source=${LXCFS_CPU_ONLINE},destination=/sys/devices/system/cpu/online,ro=true`
  ]

  const buildArgs = (ioArgs) => [
    'run', '-d',
    '--name', `lab-${uuid}`,
    '--systemd', 'always',
    '-e', `LAB_PUBLIC_KEY=${publicKey.trim()}`,
    '-e', `LAB_UUID=${uuid}`,
    '-p', `${sshPort}:22`,
    ...(sshPort + WEB_PORT_OFFSET <= 65535 ? ['-p', `127.0.0.1:${sshPort + WEB_PORT_OFFSET}:443`] : []),
    ...(outboundVia ? ['--network', outboundNetwork(outboundVia)] : []),
    '--memory', String(limits.memoryBytes ?? CONTAINER_MEMORY_LIMIT),
    '--memory-swap', String(limits.swapBytes ?? CONTAINER_MEMORY_SWAP),
    '--cpus', String(cpuset ? cpuset.cpus : wantedCpus),
    ...ioArgs,
    ...(cpuset ? ['--cpuset-cpus', cpuset.set] : []),
    ...lxcfsMounts,
    // Without this, a fork bomb inside the container exhausts the host's
    // shared PID table - memory/cpu limits don't stop it, only pids-limit
    // does. 512 covers systemd + sshd + a normal interactive session with
    // headroom, while still bounding a runaway fork loop.
    '--pids-limit', String(CONTAINER_PIDS_LIMIT),
    // NET_ADMIN/NET_RAW let labuser run ufw/iptables inside their own lab.
    // Safe to grant: podman gives each container its own private network
    // namespace (pasta backend), so this only lets them manage their own
    // virtual interface - verified the host's real nft ruleset was
    // untouched after enabling ufw inside a test container.
    '--cap-add', 'NET_ADMIN',
    '--cap-add', 'NET_RAW',
    '--tmpfs', '/run:rw,noexec,nosuid,size=65536k',
    '--tmpfs', '/run/lock:rw,noexec,nosuid,size=65536k',
    '--tmpfs', '/tmp:rw,noexec,nosuid,size=128m',
    imageName
  ]

  const ioArgs = await ioLimitArgs()
  try {
    const { stdout } = await podman(buildArgs(ioArgs))
    return stdout.trim()
  } catch (err) {
    // A host that cannot apply disk caps must still create labs: drop them
    // for this host and try once more without.
    const text = `${err.stderr || ''} ${err.message || ''}`
    if (ioArgs.length === 0 || !IO_LIMIT_ERROR.test(text)) throw err
    console.error(`Disk caps rejected on host ${hostExec.currentHost().hostId || 'local'}, creating labs without them:`, text.trim().slice(0, 200))
    ioDeviceByHost.set(hostExec.currentHost().hostId || 'local', null)
    await podman(['rm', '-f', `lab-${uuid}`]).catch(() => {})
    const { stdout } = await podman(buildArgs([]))
    return stdout.trim()
  }
}

// Polls the published port over loopback (the actual bind podman set up,
// not a podman-exec check inside the container) until sshd accepts a raw
// TCP connection, or the timeout elapses. Never throws - if sshd genuinely
// never comes up in time, the caller still returns its result rather than
// failing the whole request over a readiness check.
function waitForSshReady(port, timeoutMs = SSH_READY_TIMEOUT_MS) {
  if (!hostExec.isLocal()) return waitForRemotePort(port, timeoutMs)
  return new Promise(resolve => {
    const deadline = Date.now() + timeoutMs

    function attempt() {
      const socket = net.createConnection({ port, host: '127.0.0.1' })
      const finish = ready => {
        socket.removeAllListeners()
        socket.destroy()
        if (ready || Date.now() >= deadline) return resolve()
        setTimeout(attempt, SSH_READY_POLL_INTERVAL_MS)
      }
      socket.once('connect', () => finish(true))
      socket.once('error', () => finish(false))
      socket.setTimeout(500, () => finish(false))
    }

    attempt()
  })
}

// Same contract for a slave: ask the host itself (its published port binds to
// its own loopback; only Oracle may connect from outside).
async function waitForRemotePort(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  const host = hostExec.currentHost()
  // A slave answers over SSH, which costs a connection per probe: poll slower.
  while (Date.now() < deadline) {
    if (await hostExec.runOn(host, () => hostExec.probeLocalPort(port))) return
    await new Promise(r => setTimeout(r, 500))
  }
}

// Streams a container's merged filesystem as a tar - used to snapshot a
// persisted lab to R2 without buffering the whole tar on local disk or in
// memory first. Returns the child process so the caller can also watch
// its exit code/stderr, not just the stdout stream.
function exportContainerStream(containerId) {
  return hostExec.spawnPodman(['export', containerId])
}

// podman's own way of saying "that container is not here".
const isNoSuchContainer = (err) => /no such (container|object)|no container with name or id/i.test(`${err.stderr || ''} ${err.message || ''}`)

// On another machine a failed command usually means we could not ASK, which
// must never be read as "the container is gone": callers rebuild or delete on that.
function unreachableError(err) {
  return Object.assign(new Error('The machine this server runs on cannot be reached right now. Try again in a few minutes.'), { statusCode: 503, hostUnreachable: true, cause: err })
}

async function containerState(containerName) {
  try {
    const { stdout } = await podman(['inspect', containerName, '--format', '{{.State.Running}}'])
    return stdout.trim() === 'true' ? 'running' : 'stopped'
  } catch (err) {
    if (hostExec.isLocal() || isNoSuchContainer(err)) return 'missing'
    throw unreachableError(err)
  }
}

// `rm -f` before a record or backup is deleted. On the master a failure is
// ignored as it always was; elsewhere it stops the deletion.
async function removeContainer(containerId) {
  try {
    await podman(['rm', '-f', containerId])
  } catch (err) {
    if (!hostExec.isLocal() && !isNoSuchContainer(err)) throw unreachableError(err)
  }
}

// Imports a snapshot tar as an image. A tar carries no metadata, so these
// flags must mirror docker/Dockerfile's own CMD/STOPSIGNAL exactly, or a
// restored lab silently fails to boot.
async function importImage(tarPath, imageTag) {
  const changes = ['--change', 'CMD ["/entrypoint.sh"]', '--change', 'STOPSIGNAL SIGRTMIN+3']
  // The tar lives on the master and is streamed in over stdin, on the master too:
  // the lab runner user cannot read files under the app user's home directory.
  await hostExec.pipeFileInto(tarPath, ['-i', '-u', RUNNER_USER, 'podman', 'import', ...changes, '-', imageTag])
}

// The same without a file on the master: the tar arrives as a stream.
async function importImageStream(stream, imageTag) {
  const changes = ['--change', 'CMD ["/entrypoint.sh"]', '--change', 'STOPSIGNAL SIGRTMIN+3']
  await hostExec.pipeStreamInto(stream, ['-i', '-u', RUNNER_USER, 'podman', 'import', ...changes, '-', imageTag])
}

module.exports = {
  podman,
  buildImageIfNeeded,
  generateSshKeyPair,
  createContainer,
  ioLimitArgs,
  waitForSshReady,
  containerState,
  removeContainer,
  isNoSuchContainer,
  unreachableError,
  importImage,
  importImageStream,
  exportContainerStream
}
