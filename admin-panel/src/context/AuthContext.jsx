import React, { createContext, useContext, useState, useCallback } from 'react'
import { api, hasCredentials, setAdminKey, clearAdminKey, setAdminToken, clearAdminToken } from '../api/client'

const AuthContext = createContext(null)

// "Sign in with GitHub" comes back to /dashboard/#sso=<token> (or
// #sso_error=<message>). The app uses a HashRouter, so this must be read when
// the module loads, before the router is created, and the hash reset to the
// router's root so the token never stays in the address bar or history.
function takeGithubResult() {
  const m = /^#(sso|sso_error)=(.*)$/.exec(window.location.hash)
  if (!m) return { error: '' }
  history.replaceState(null, '', window.location.pathname + window.location.search + '#/')
  let value = ''
  try { value = decodeURIComponent(m[2]) } catch { /* ignore */ }
  if (m[1] === 'sso' && value) { clearAdminKey(); setAdminToken(value); return { error: '' } }
  return { error: value || 'GitHub sign-in failed' }
}

const ssoResult = takeGithubResult()

export function AuthProvider({ children }) {
  const [sso] = useState(ssoResult)
  const [authed, setAuthed] = useState(hasCredentials())
  const [error, setError] = useState(sso.error)
  const [checking, setChecking] = useState(false)

  // The admin key has no separate "login" endpoint - it's just the header
  // every /api/admin/* route checks (lib/admin-auth.js). Signing in means
  // storing the key and proving it works against a real gated endpoint.
  const signIn = useCallback(async (key) => {
    setChecking(true)
    setError('')
    clearAdminToken()
    setAdminKey(key)
    try {
      await api.getSettings()
      setAuthed(true)
      return true
    } catch (err) {
      clearAdminKey()
      setAuthed(false)
      setError(err.message || 'Sign-in failed')
      return false
    } finally {
      setChecking(false)
    }
  }, [])

  // Named sign-in: username + password (+ TOTP when enabled). Returns
  // 'ok' | 'totp' | 'fail'.
  const signInNamed = useCallback(async (username, password, totp) => {
    setChecking(true)
    setError('')
    try {
      const r = await api.login(username, password, totp)
      if (r.needsTotp) return 'totp'
      setAdminToken(r.token)
      clearAdminKey()
      setAuthed(true)
      return 'ok'
    } catch (err) {
      setError(err.message || 'Sign-in failed')
      return 'fail'
    } finally {
      setChecking(false)
    }
  }, [])

  React.useEffect(() => {
    const out = () => setAuthed(false)
    window.addEventListener('admin-signed-out', out)
    return () => window.removeEventListener('admin-signed-out', out)
  }, [])

  const signOut = useCallback(() => {
    clearAdminKey()
    clearAdminToken()
    setAuthed(false)
  }, [])

  return (
    <AuthContext.Provider value={{ authed, error, checking, signIn, signInNamed, signOut }}>
      {children}
    </AuthContext.Provider>
  )
}

export function useAuth() {
  const ctx = useContext(AuthContext)
  if (!ctx) throw new Error('useAuth must be used inside AuthProvider')
  return ctx
}
