import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useAuth } from '../../context/AuthContext'

const input = 'mb-4 w-full rounded-xl border border-gray-200 bg-white/0 p-3 text-sm text-navy-700 outline-none focus:border-brand-500 dark:border-white/10 dark:text-white'

export default function SignIn() {
  const [mode, setMode] = useState('named')
  const [key, setKey] = useState('')
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [totp, setTotp] = useState('')
  const [needsTotp, setNeedsTotp] = useState(false)
  const { signIn, signInNamed, error, checking } = useAuth()
  const navigate = useNavigate()
  const [githubOn, setGithubOn] = useState(false)
  useEffect(() => {
    fetch('/api/admin/auth/github/config').then((r) => r.json()).then((j) => setGithubOn(!!j?.data?.enabled)).catch(() => {})
  }, [])

  const submit = async (e) => {
    e.preventDefault()
    if (mode === 'key') {
      if (await signIn(key)) navigate('/', { replace: true })
      return
    }
    const r = await signInNamed(username, password, needsTotp ? totp : undefined)
    if (r === 'ok') navigate('/', { replace: true })
    if (r === 'totp') setNeedsTotp(true)
  }

  return (
    <div className="flex min-h-screen w-full items-center justify-center p-4">
      <div className="card w-full max-w-md p-8">
        <img src={`${import.meta.env.BASE_URL}logo.png`} alt="" className="mb-4 h-14 w-14 rounded-2xl" />
        <h3 className="mb-1 text-2xl font-bold text-navy-700 dark:text-white">ServerKit Admin</h3>
        <p className="mb-6 text-sm text-gray-600 dark:text-gray-400">
          {mode === 'named' ? 'Sign in with your admin account.' : 'Shared admin key (legacy). Everything you do is logged as "admin-key", not as a person.'}
        </p>

        <form onSubmit={submit}>
          {mode === 'named' ? (
            <>
              <input autoFocus value={username} onChange={(e) => setUsername(e.target.value)} className={input} placeholder="Username" autoComplete="username" />
              <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} className={input} placeholder="Password" autoComplete="current-password" />
              {needsTotp && <input value={totp} onChange={(e) => setTotp(e.target.value)} className={input} placeholder="6-digit code" inputMode="numeric" autoComplete="one-time-code" />}
            </>
          ) : (
            <input type="password" autoFocus value={key} onChange={(e) => setKey(e.target.value)} className={input} placeholder="ADMIN_KEY" />
          )}
          {error && <p className="mb-4 text-sm font-medium text-red-500">{error}</p>}
          <button type="submit" disabled={checking} className="w-full rounded-xl bg-brand-500 py-3 text-sm font-bold text-white transition hover:bg-brand-600 disabled:opacity-60">
            {checking ? 'Checking...' : 'Sign In'}
          </button>
        </form>
        {githubOn ? (
          <a href="/api/admin/auth/github/start" className="mt-3 block w-full rounded-xl border border-gray-200 py-3 text-center text-sm font-bold text-navy-700 transition hover:bg-gray-50 dark:border-white/10 dark:text-white dark:hover:bg-white/5">
            Sign in with GitHub
          </a>
        ) : (
          <div className="mt-3">
            <button type="button" disabled className="block w-full cursor-not-allowed rounded-xl border border-dashed border-gray-300 py-3 text-center text-sm font-bold text-gray-400 dark:border-white/10">
              Sign in with GitHub
            </button>
            <p className="mt-1 text-center text-xs text-gray-500">Not set up on this server yet. Add the GitHub OAuth settings to enable it.</p>
          </div>
        )}
        <button onClick={() => setMode(mode === 'named' ? 'key' : 'named')} className="mt-4 text-xs text-gray-500 underline">
          {mode === 'named' ? 'Use the shared admin key instead' : 'Use a named account'}
        </button>
      </div>
    </div>
  )
}
