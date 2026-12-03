import React, { useState } from 'react'
import { Button, inputClass } from './ui'

export default function PasswordForm ({ busy, onSubmit }) {
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')

  return (
    <form onSubmit={(e) => { e.preventDefault(); onSubmit(email, password) }} className="flex flex-col gap-3">
      <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="Email"
        aria-label="Email" autoComplete="username" className={`${inputClass} py-3`} />
      <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder="Password"
        aria-label="Password" autoComplete="current-password" className={`${inputClass} py-3`} />
      <Button disabled={busy || !email.includes('@') || password.length < 8} className="w-full py-3">{busy ? 'Checking…' : 'Sign in'}</Button>
      <p className="text-gray-600 text-xs">Forgot it? Set a new password in the ServerKit app.</p>
    </form>
  )
}
