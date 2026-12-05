import { useState } from 'react'
import { btnIcon } from './btnIcon'

// A destructive action (force-delete, revoke) needs a real "are you sure"
// step, not a toast that can be mis-clicked past. First click arms it,
// second click (within the same render) actually fires.
export default function ConfirmButton({ onConfirm, label, confirmLabel = 'Confirm?', className = '' }) {
  const Icon = btnIcon(label)
  const [armed, setArmed] = useState(false)
  const [busy, setBusy] = useState(false)

  const click = async () => {
    if (!armed) {
      setArmed(true)
      setTimeout(() => setArmed(false), 3000)
      return
    }
    setBusy(true)
    try {
      await onConfirm()
    } finally {
      setBusy(false)
      setArmed(false)
    }
  }

  return (
    <button
      onClick={click}
      disabled={busy}
      className={`btn btn-danger ${armed ? 'btn-armed' : ''} ${className}`}
    >
      {Icon && !busy && <Icon className="h-4 w-4" aria-hidden="true" />}{busy ? '...' : armed ? confirmLabel : label}
    </button>
  )
}
