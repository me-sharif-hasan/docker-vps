import React, { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { api, setToken } from '../api/client'
import Card from '../components/Card'
import GoogleButton from '../components/GoogleButton'
import PasswordForm from '../components/PasswordForm'
import { Button, Info, Notice, inputClass } from '../components/ui'

export default function SignIn ({ onSignedIn }) {
  const [code, setCode] = useState('')
  const [challenge, setChallenge] = useState('')
  const [totp, setTotp] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState(null)
  const [googleClientId, setGoogleClientId] = useState(null)
  const [method, setMethod] = useState('account')

  useEffect(() => { api.publicStatus().then(setStatus).catch(() => {}) }, [])
  useEffect(() => { api.signInOptions().then((o) => setGoogleClientId(o.googleClientId)).catch(() => {}) }, [])

  const finish = (data) => { setToken(data.token); onSignedIn() }

  const proceed = (data) => {
    if (data.needsTotp) setChallenge(data.challenge)
    else finish(data)
  }

  const attempt = async (signIn) => {
    setBusy(true); setError('')
    try { proceed(await signIn()) } catch (err) { setError(err.message) } finally { setBusy(false) }
  }

  const submit = async (e) => {
    e.preventDefault()
    setBusy(true); setError('')
    try {
      if (challenge) finish(await api.signInTotp(challenge, totp))
      else proceed(await api.signIn(code))
    } catch (err) {
      setError(err.message)
      if (challenge && /start again/i.test(err.message)) { setChallenge(''); setTotp('') }
    } finally { setBusy(false) }
  }

  return (
    <div className="min-h-full flex items-center justify-center p-4">
      <Card className="w-full max-w-md">
        <h1 className="text-2xl font-bold text-navy-700">ServerKit Labs</h1>
        {status?.maintenance && <Notice kind="warn">The service is in maintenance. New servers cannot be started right now.</Notice>}
        {(status?.announcements || []).map((a, i) => <Notice key={i} kind="info"><b>{a.title}.</b> {a.body}</Notice>)}

        {!challenge && method === 'account' ? (
          <div className="mt-4">
            {googleClientId && (
              <>
                <GoogleButton clientId={googleClientId} onToken={(t) => attempt(() => api.signInGoogle(t))} />
                <p className="text-center text-gray-600 text-xs my-4">or</p>
              </>
            )}
            <PasswordForm busy={busy} onSubmit={(email, password) => attempt(() => api.signInPassword(email, password))} />
            {error && <p className="text-red-600 text-sm mt-2" role="alert">{error}</p>}
            <button type="button" className="underline text-sm text-gray-700 mt-4" onClick={() => { setMethod('code'); setError('') }}>Use a pairing code</button>
          </div>
        ) : !challenge ? (
          <>
            <p className="text-gray-700 mt-2 mb-5">
              Open the ServerKit app, go to your server and choose <b>Open web panel</b>. Type the code it shows here. <Info>Codes work once and expire after 5 minutes.</Info>
            </p>
            <form onSubmit={submit}>
              <input value={code} onChange={(e) => setCode(e.target.value)} placeholder="XXXX-XXXX" autoFocus autoComplete="off" spellCheck={false}
                aria-label="Sign-in code" className={`${inputClass} text-center text-xl tracking-widest uppercase py-3`} />
              {error && <p className="text-red-600 text-sm mt-2" role="alert">{error}</p>}
              <Button disabled={busy || code.trim().length < 8} className="mt-4 w-full py-3">{busy ? 'Checking…' : 'Sign in'}</Button>
            </form>
            <button type="button" className="underline text-sm text-gray-700 mt-4" onClick={() => { setMethod('account'); setError('') }}>Sign in with Google or email</button>
          </>
        ) : (
          <>
            <p className="text-gray-700 mt-2 mb-5">Enter the 6-digit code from your authenticator app.</p>
            <form onSubmit={submit}>
              <input value={totp} onChange={(e) => setTotp(e.target.value)} placeholder="123456" autoFocus autoComplete="one-time-code" inputMode="numeric"
                aria-label="Authenticator code" className={`${inputClass} text-center text-xl tracking-widest py-3`} />
              {error && <p className="text-red-600 text-sm mt-2" role="alert">{error}</p>}
              <Button disabled={busy || totp.trim().length < 6} className="mt-4 w-full py-3">{busy ? 'Checking…' : 'Confirm'}</Button>
            </form>
          </>
        )}
        <p className="text-gray-600 text-xs mt-6"><Link className="underline" to="/report">Report abuse</Link></p>
      </Card>
    </div>
  )
}
