import React, { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { MdBackup, MdShowChart, MdVpnKey } from 'react-icons/md'
import { api, setToken } from '../api/client'
import GoogleButton from '../components/GoogleButton'
import Logo from '../components/Logo'
import PasswordForm from '../components/PasswordForm'
import { Button, Info, Notice } from '../components/ui'

const POINTS = [
  [MdShowChart, 'Live usage', 'CPU, memory and network as they happen.'],
  [MdBackup, 'Backups in your hands', 'Make, download and restore them.'],
  [MdVpnKey, 'Your own keys', 'Generate a key and connect from anywhere.']
]

export default function SignIn ({ onSignedIn }) {
  const [code, setCode] = useState('')
  const [challenge, setChallenge] = useState('')
  const [totp, setTotp] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState(null)
  const [googleClientId, setGoogleClientId] = useState(null)
  const [signupOpen, setSignupOpen] = useState(false)
  // A one-time link to choose a password: #/setup/<token>
  const [setup, setSetup] = useState(() => (window.location.hash.match(/^#\/setup\/([\w-]+)/) || [])[1] || '')
  const [newPassword, setNewPassword] = useState('')
  const [method, setMethod] = useState('account')

  useEffect(() => { api.publicStatus().then(setStatus).catch(() => {}) }, [])
  useEffect(() => { api.signInOptions().then((o) => { setGoogleClientId(o.googleClientId); setSignupOpen(o.signupOpen) }).catch(() => {}) }, [])

  const finish = (data) => {
    // The link is spent: keep it out of the address bar and history.
    if (window.location.hash.startsWith('#/setup/')) window.history.replaceState(null, '', `${window.location.pathname}#/`)
    setToken(data.token); onSignedIn()
  }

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
    <div className="mx-auto grid min-h-screen max-w-5xl items-center gap-10 px-4 py-10 lg:grid-cols-2">
      <div className="hidden lg:block">
        <Logo className="h-16 w-16 rounded-2xl" />
        <h1 className="mt-6 text-4xl font-bold leading-tight tracking-tight">Your server,<br /><span className="text-gold">under full control.</span></h1>
        <ul className="mt-8 space-y-5">
          {POINTS.map(([Icon, title, about]) => (
            <li key={title} className="flex gap-3">
              <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-line bg-panel text-gold"><Icon className="h-5 w-5" aria-hidden="true" /></span>
              <span><span className="block font-semibold">{title}</span><span className="block text-sm text-muted">{about}</span></span>
            </li>
          ))}
        </ul>
      </div>

      <div className="panel-premium mx-auto w-full max-w-md animate-rise p-6 sm:p-8">
        <Logo className="mb-4 h-14 w-14 rounded-2xl lg:hidden" />
        <p className="eyebrow">ServerKit Labs</p>
        <h2 className="mt-1 text-2xl font-bold">{setup && !challenge ? 'Choose your password' : signupOpen ? 'Sign in or sign up' : 'Sign in'}</h2>
        <div className="mt-4">
          {status?.maintenance && <Notice kind="warn">The service is in maintenance. New servers cannot be started right now.</Notice>}
          {(status?.announcements || []).map((a, i) => <Notice key={i}><b>{a.title}.</b> {a.body}</Notice>)}
        </div>

        {!challenge && setup ? (
          <form onSubmit={(e) => { e.preventDefault(); attempt(async () => { const r = await api.signInSetup(setup, newPassword); setSetup(''); return r }) }}>
            <p className="mb-4 text-sm text-muted">This sets the password for your account. You then sign in with your email and this password.</p>
            <input type="password" value={newPassword} onChange={(e) => setNewPassword(e.target.value)} placeholder="New password, 8 characters or more"
              aria-label="New password" autoComplete="new-password" autoFocus className="input py-3" />
            {error && <p className="mt-2 text-sm text-rose" role="alert">{error}</p>}
            <Button disabled={busy || newPassword.length < 8} className="mt-4 w-full py-3">{busy ? 'Saving…' : 'Save and sign in'}</Button>
            <button type="button" className="link mt-5 text-sm" onClick={() => { setSetup(''); setError('') }}>I already have a password</button>
          </form>
        ) : !challenge && method === 'account' ? (
          <>
            {googleClientId && (
              <>
                <GoogleButton clientId={googleClientId} onToken={(t) => attempt(() => api.signInGoogle(t))} />
                {signupOpen && <p className="mt-2 text-center text-xs text-muted">New here? Signing in with Google creates your account.</p>}
                <p className="eyebrow my-4 text-center">or</p>
              </>
            )}
            <PasswordForm busy={busy} onSubmit={(email, password) => attempt(() => api.signInPassword(email, password))} />
            {error && <p className="mt-2 text-sm text-rose" role="alert">{error}</p>}
            <button type="button" className="link mt-5 text-sm" onClick={() => { setMethod('code'); setError('') }}>Use a pairing code</button>
          </>
        ) : !challenge ? (
          <>
            <p className="mb-5 text-sm text-muted">
              In the ServerKit app, open your server on the Labs tab, tap <b className="text-text">Web account</b>, then <b className="text-text">Show sign-in code</b>. Type the code it shows here. <Info>Codes work once and expire after 5 minutes.</Info>
            </p>
            <form onSubmit={submit}>
              <input value={code} onChange={(e) => setCode(e.target.value)} placeholder="XXXX-XXXX" autoFocus autoComplete="off" spellCheck={false}
                aria-label="Sign-in code" className="input py-3 text-center font-mono text-xl uppercase tracking-widest" />
              {error && <p className="mt-2 text-sm text-rose" role="alert">{error}</p>}
              <Button disabled={busy || code.trim().length < 8} className="mt-4 w-full py-3">{busy ? 'Checking…' : 'Sign in'}</Button>
            </form>
            <button type="button" className="link mt-5 text-sm" onClick={() => { setMethod('account'); setError('') }}>Sign in with Google or email</button>
          </>
        ) : (
          <>
            <p className="mb-5 text-sm text-muted">Enter the 6-digit code from your authenticator app.</p>
            <form onSubmit={submit}>
              <input value={totp} onChange={(e) => setTotp(e.target.value)} placeholder="123456" autoFocus autoComplete="one-time-code" inputMode="numeric"
                aria-label="Authenticator code" className="input py-3 text-center font-mono text-xl tracking-widest" />
              {error && <p className="mt-2 text-sm text-rose" role="alert">{error}</p>}
              <Button disabled={busy || totp.trim().length < 6} className="mt-4 w-full py-3">{busy ? 'Checking…' : 'Confirm'}</Button>
            </form>
          </>
        )}
        <p className="mt-6 text-xs text-faint"><Link className="underline" to="/report">Report abuse</Link></p>
      </div>
    </div>
  )
}
