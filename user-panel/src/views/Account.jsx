import React, { useState } from 'react'
import { MdBadge, MdDevices, MdFolderOpen, MdMailOutline, MdSecurity } from 'react-icons/md'
import { api } from '../api/client'
import Card from '../components/Card'
import useLoad from '../components/useLoad'
import { Button, ConfirmAction, CodeBlock, Field, Notice, Row, inputClass, useAction, Loading, PageHeader } from '../components/ui'
import { fmtDate } from '../format'

function EmailCard ({ account, caps, reload }) {
  const [email, setEmail] = useState(''); const [code, setCode] = useState(''); const [sent, setSent] = useState(false)
  const start = useAction(); const confirm = useAction()
  return (
    <Card title="Email" icon={MdMailOutline} hint="Optional. Linking an email lets you recover your account later. Your server and purchases already work without it.">
      {account.email && <Row label="Linked email">{account.email}{account.emailVerified ? '' : ' (not confirmed)'}</Row>}
      {!caps.emailCodes ? <Notice kind="warn">Email confirmation is not available yet.</Notice> : (
        <>
          {!sent ? (
            <form onSubmit={(e) => { e.preventDefault(); start.run(async () => { await api.linkEmail(email); setSent(true) }) }} className="flex gap-2 items-end mt-3">
              <label className="flex-1 text-sm text-muted"><span className="block mb-1">{account.email ? 'Change email' : 'Email address'}</span><input type="email" className={inputClass} value={email} onChange={(e) => setEmail(e.target.value)} /></label>
              <Button disabled={start.busy || !email.trim()}>Send code</Button>
            </form>
          ) : (
            <form onSubmit={(e) => { e.preventDefault(); confirm.run(async () => { await api.confirmEmail(code); setSent(false); setCode(''); await reload() }) }} className="flex gap-2 items-end mt-3">
              <label className="flex-1 text-sm text-muted"><span className="block mb-1">Code from the email</span><input className={inputClass} inputMode="numeric" value={code} onChange={(e) => setCode(e.target.value)} /></label>
              <Button disabled={confirm.busy || code.trim().length < 6}>Confirm</Button>
            </form>
          )}
          {(start.error || confirm.error) && <p className="text-rose text-sm mt-2" role="alert">{start.error || confirm.error}</p>}
        </>
      )}
    </Card>
  )
}

function TotpCard ({ account, reload }) {
  const [setup, setSetup] = useState(null); const [code, setCode] = useState('')
  const act = useAction()
  return (
    <Card title="Two-factor sign-in" icon={MdSecurity} hint="Adds a 6-digit code from an authenticator app to every sign-in.">
      {account.totpEnabled ? (
        <form onSubmit={(e) => { e.preventDefault(); act.run(async () => { await api.totpDisable(code); setCode(''); await reload() }) }} className="flex gap-2 items-end">
          <label className="flex-1 text-sm text-muted"><span className="block mb-1">Enter a current code to turn it off</span><input className={inputClass} inputMode="numeric" value={code} onChange={(e) => setCode(e.target.value)} /></label>
          <Button variant="danger" disabled={act.busy || code.trim().length < 6}>Turn off</Button>
        </form>
      ) : !setup ? (
        <Button disabled={act.busy} onClick={() => act.run(async () => setSetup(await api.totpStart()))}>Set up</Button>
      ) : (
        <>
          <p className="text-muted text-sm mb-2">Add this secret to your authenticator app, then enter the code it shows.</p>
          <CodeBlock>{setup.secret}</CodeBlock>
          <p className="text-faint text-xs mt-2 break-all">Or open: {setup.uri}</p>
          <form onSubmit={(e) => { e.preventDefault(); act.run(async () => { await api.totpConfirm(code); setSetup(null); setCode(''); await reload() }) }} className="flex gap-2 items-end mt-3">
            <label className="flex-1 text-sm text-muted"><span className="block mb-1">Code</span><input className={inputClass} inputMode="numeric" value={code} onChange={(e) => setCode(e.target.value)} /></label>
            <Button disabled={act.busy || code.trim().length < 6}>Turn on</Button>
          </form>
        </>
      )}
      {act.error && <p className="text-rose text-sm mt-2" role="alert">{act.error}</p>}
    </Card>
  )
}

function SessionsCard () {
  const { data, error, reload } = useLoad(api.sessions)
  const act = useAction()
  return (
    <Card title="Where you are signed in" icon={MdDevices} actions={<Button variant="ghost" disabled={act.busy} onClick={() => act.run(async () => { await api.revokeOthers(); await reload() })}>Sign out other devices</Button>}>
      {(error || act.error) && <Notice kind="error">{error || act.error}</Notice>}
      <ul className="divide-y divide-line">
        {(data || []).map((s) => (
          <li key={s.sessionId} className="py-2 flex items-center gap-3 text-sm flex-wrap">
            <span className="text-text break-all">{s.userAgent || 'Browser'}{s.current ? ' (this one)' : ''}</span>
            <span className="text-muted text-xs">last active {fmtDate(s.lastSeenAt)}</span>
            {!s.current && <Button variant="ghost" className="ml-auto" onClick={() => act.run(async () => { await api.revokeSession(s.sessionId); await reload() })}>Sign out</Button>}
          </li>
        ))}
      </ul>
    </Card>
  )
}

function DataCard () {
  const act = useAction()
  const download = () => act.run(async () => {
    const data = await api.exportData()
    const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }))
    const a = document.createElement('a'); a.href = url; a.download = 'serverkit-labs-export.json'; a.click(); URL.revokeObjectURL(url)
  })
  return (
    <Card title="Your data" icon={MdFolderOpen} hint="Download everything we hold about your account (no passwords or keys).">
      {act.error && <Notice kind="error">{act.error}</Notice>}
      <Button variant="ghost" disabled={act.busy} onClick={download}>Download my data</Button>
    </Card>
  )
}

function DeleteCard ({ account, reload }) {
  const act = useAction()
  if (account.status === 'deletion_requested') {
    return (
      <Card title="Delete account">
        <Notice kind="warn">Deletion is scheduled. Your servers and backups will be removed after the waiting period.</Notice>
        {act.error && <Notice kind="error">{act.error}</Notice>}
        <Button disabled={act.busy} onClick={() => act.run(async () => { await api.cancelDelete(); await reload() })}>Cancel deletion</Button>
      </Card>
    )
  }
  return (
    <Card title="Delete account">
      <ConfirmAction word="DELETE" label="Delete my account"
        description="This schedules deletion of your account, servers and backups after a waiting period. You can cancel during that time. It does not cancel a Google Play subscription: do that in Play."
        onConfirm={async (w) => { await api.deleteAccount(w); await reload() }} />
    </Card>
  )
}

export default function Account ({ me }) {
  if (me.loading) return <Loading />
  if (me.error) return <Notice kind="error">{me.error}</Notice>
  const { account, capabilities } = me.data
  return (
    <div className="space-y-5">
      <PageHeader eyebrow="Profile and security" title="Account" />
      <Card title="Membership" icon={MdBadge} premium={account.hasPurchase}>
        <Row label="Member since">{fmtDate(account.createdAt)}</Row>
        <Row label="Purchase">{account.hasPurchase ? 'Linked' : 'None'}</Row>
        <Row label="Devices">{account.deviceCount}</Row>
      </Card>
      <EmailCard account={account} caps={capabilities} reload={me.reload} />
      <TotpCard account={account} reload={me.reload} />
      <SessionsCard />
      <DataCard />
      <DeleteCard account={account} reload={me.reload} />
    </div>
  )
}
