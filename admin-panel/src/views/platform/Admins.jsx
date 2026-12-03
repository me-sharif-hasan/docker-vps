import { useState } from 'react'
import { api } from '../../api/client'
import usePolling from '../../hooks/usePolling'
import ConfirmButton from '../../components/ConfirmButton'
import { Btn, Panel, Rows, Err, Ok, CodeLine, inputCls, useDo, when } from '../../components/kit'

export default function Admins() {
  const { data, error, refresh } = usePolling(api.admins, 30000)
  const me = usePolling(api.me, 60000)
  const act = useDo(refresh)
  const [n, setN] = useState({ username: '', password: '', role: 'support' })
  const [setup, setSetup] = useState(null)
  const [code, setCode] = useState('')
  const [msg, setMsg] = useState('')
  const named = me.data?.via === 'session'
  return (
    <div className="space-y-5">
      <Err>{error || act.error}</Err><Ok>{msg}</Ok>
      <Panel title="Admin accounts" hint="owner: everything · support: act on users and servers · viewer: read only. The last owner cannot be removed or demoted.">
        <Rows head={['Username', 'Role', '2FA', 'Status', 'Last login', '']} empty="No named admins yet."
          rows={(data || []).map((a) => [a.username,
            <select key="r" className={`${inputCls} w-28`} value={a.role} onChange={(e) => act.run(() => api.updateAdmin(a.adminId, { role: e.target.value }))}><option>owner</option><option>support</option><option>viewer</option></select>,
            a.totpEnabled ? 'on' : 'off', a.disabled ? 'disabled' : 'active', when(a.lastLoginAt),
            <span key="a" className="flex gap-1">
              <Btn kind="ghost" onClick={() => act.run(() => api.updateAdmin(a.adminId, { disabled: !a.disabled }))}>{a.disabled ? 'Enable' : 'Disable'}</Btn>
              <ConfirmButton label="Remove" onConfirm={() => act.run(() => api.removeAdmin(a.adminId))} />
            </span>])} />
      </Panel>
      <Panel title="Add admin" hint="Password: at least 12 characters.">
        <div className="grid grid-cols-1 gap-2 md:grid-cols-4">
          <input className={inputCls} placeholder="username" value={n.username} onChange={(e) => setN({ ...n, username: e.target.value })} />
          <input className={inputCls} type="password" placeholder="password" value={n.password} onChange={(e) => setN({ ...n, password: e.target.value })} autoComplete="new-password" />
          <select className={inputCls} value={n.role} onChange={(e) => setN({ ...n, role: e.target.value })}><option>owner</option><option>support</option><option>viewer</option></select>
          <Btn onClick={() => act.run(async () => { await api.createAdmin(n); setN({ username: '', password: '', role: 'support' }); setMsg('Admin created') })}>Create</Btn>
        </div>
      </Panel>
      <Panel title="Your two-factor sign-in" hint={named ? 'Protects your own account.' : 'Sign in with a named account to set this up.'}>
        {named && !setup && <Btn onClick={() => act.run(async () => setSetup(await api.twoFaStart()))}>Set up 2FA</Btn>}
        {setup && (
          <div>
            <p className="mb-2 text-sm text-gray-600 dark:text-gray-300">Add this secret to an authenticator app, then enter the code.</p>
            <CodeLine>{setup.secret}</CodeLine>
            <div className="mt-3 flex gap-2"><input className={inputCls} placeholder="6-digit code" value={code} onChange={(e) => setCode(e.target.value)} /><Btn onClick={() => act.run(async () => { await api.twoFaConfirm(code); setSetup(null); setCode(''); setMsg('2FA is on') })}>Confirm</Btn></div>
          </div>
        )}
      </Panel>
    </div>
  )
}
