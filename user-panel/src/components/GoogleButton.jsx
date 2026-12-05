import React, { useEffect, useRef, useState } from 'react'

// Google Identity Services: Google renders the button and hands back a signed
// ID token, which only our server decides whether to trust.

const SCRIPT = 'https://accounts.google.com/gsi/client'

function loadScript () {
  if (window.google?.accounts?.id) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const el = document.createElement('script')
    el.src = SCRIPT
    el.async = true
    el.onload = resolve
    el.onerror = () => { el.remove(); reject(new Error('blocked')) }
    document.head.appendChild(el)
  })
}

export default function GoogleButton ({ clientId, onToken }) {
  const host = useRef(null)
  const handler = useRef(onToken)
  const [failed, setFailed] = useState(false)
  handler.current = onToken

  useEffect(() => {
    let live = true
    loadScript().then(() => {
      if (!live || !host.current) return
      window.google.accounts.id.initialize({ client_id: clientId, callback: (r) => handler.current(r.credential) })
      window.google.accounts.id.renderButton(host.current, { theme: 'filled_black', size: 'large', text: 'signin_with', width: 320 })
    }).catch(() => live && setFailed(true))
    return () => { live = false }
  }, [clientId])

  if (failed) return <p className="text-muted text-sm">Google sign-in could not load. Use your email and password.</p>
  return <div ref={host} className="flex justify-center min-h-[44px]" />
}
