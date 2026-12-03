'use strict'

const persistedStore = require('./persisted-lab-store')
const { sessions } = require('./session-store')

// Who owns a uuid, and whether a caller may read or end it.
//
// The shipped app calls GET/DELETE /labs/:uuid with only a bearer token and
// the uuid, so ownership can only be enforced when settings.requireDeviceHeader
// is on AND the app sends x-device-id. Until then these routes keep their old
// behaviour (anyone with a valid token and the uuid) - see the F7 note in
// the design document.

function ownerDeviceId (uuid) {
  const persisted = persistedStore.findByUuid(uuid)
  if (persisted) return persisted.deviceId || null
  const session = sessions.get(uuid)
  return session ? (session.deviceId || null) : null
}

function callerMayAccess (uuid, headerDeviceId, settings) {
  if (!settings.requireDeviceHeader) return true
  const owner = ownerDeviceId(uuid)
  if (!owner) return true // no recorded owner: nothing to compare against
  return typeof headerDeviceId === 'string' && headerDeviceId === owner
}

module.exports = { ownerDeviceId, callerMayAccess }
