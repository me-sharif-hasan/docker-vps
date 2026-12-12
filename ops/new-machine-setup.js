'use strict'

// Prints the root script that prepares a new machine to hold servers (podman,
// the runner user, lxcfs, the disk-quota volume). Use:
//   node ops/new-machine-setup.js 30 | sudo bash      (30 = GB for server disks)

const { systemScript } = require('../lib/hosts/setup-script')

const diskGb = Number(process.argv[2])
if (!Number.isInteger(diskGb) || diskGb < 1) {
  console.error('Usage: node ops/new-machine-setup.js <disk space for servers, in GB>')
  process.exit(1)
}
process.stdout.write(systemScript({ quota: true, diskGb }))
