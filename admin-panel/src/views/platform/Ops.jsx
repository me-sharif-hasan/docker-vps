import { useState } from 'react'
import { api } from '../../api/client'
import UserPicker from '../../components/UserPicker'
import usePolling from '../../hooks/usePolling'
import { Btn, Panel, Rows, Err, Ok, inputCls, useDo, when } from '../../components/kit'

const SWITCHES = [
  ['maintenanceMode', 'Maintenance mode', 'Blocks NEW servers and labs. Running ones are untouched.'],
  ['salesPaused', 'Pause sales', 'Blocks new paid servers only.'],
  ['applyPlanLimits', 'Apply plan limits', 'New or recreated servers get the plan limits instead of the built-in ones.'],
  ['portForwardingEnforced', 'Port forwarding is enforced', 'Refused by the server until HOST_LAYER_PORTS=1 is set, i.e. until the host really enforces ports and IP rules.'],
  ['domainRoutingEnabled', 'Domain routing is live', 'Refused by the server until HOST_LAYER_DOMAINS=1 is set (Caddy routing exists).'],
  ['udpRequestsOpen', 'Accept UDP requests', 'Lets users ask for UDP. Each still needs approval.'],
  ['accountDeletionSweepEnabled', 'Run account deletions', 'DESTRUCTIVE: deletes servers and backups of accounts past their waiting period.'],
  ['backupVerifyEnabled', 'Verify backups weekly', 'Downloads and reads each backup. Costs storage egress.'],
  ['webSignupEnabled', 'Allow web sign-up', 'Anyone with a Google account can register. Registering gives no server.'],
  ['requireDeviceHeader', 'Require device header on /labs/:id', 'Leave off until the app sends it, or lab status calls will fail.']
]
const NUMBERS = [['maxServers', 'Max saved servers (empty = no cap)'], ['ramOversell', 'RAM oversell (1 = never promise more than a machine has)'], ['backupIntervalHours', 'Backup interval (h)'], ['backupRetention', 'Backups kept'], ['accountDeletionDelayDays', 'Deletion wait (days)'], ['maxDomainsPerServer', 'Own domains per server'], ['forwardPortStart', 'Forward port range start'], ['forwardPortEnd', 'Forward port range end']]
const TEXT = [['sitesDomain', 'Sites domain (CNAME target)'], ['panelDomain', 'Panel domain'], ['publicIp', 'Public IP']]

const EMPTY = { title: '', body: '', level: 'info', audience: 'all', days: '', user: '' }

export default function Ops() {
  const { data, error, refresh } = usePolling(api.ops, 20000)
  const act = useDo(refresh)
  const [ann, setAnn] = useState(EMPTY)
  const [msg, setMsg] = useState('')
  const [edit, setEdit] = useState({})
  if (!data) return <Panel title="Operations">{error ? <Err>{error}</Err> : 'Loading...'}</Panel>
  const save = (body) => act.run(async () => { await api.setOps(body); setMsg('Saved') })
  const val = (k) => edit[k] ?? data.config[k] ?? data.switches[k] ?? ''
  return (
    <div className="space-y-5">
      <Err>{error || act.error}</Err><Ok>{msg}</Ok>
      <Panel title="Health" actions={<Btn kind="ghost" onClick={() => act.run(async () => { const r = await api.testAlert(); setMsg(r.sent ? 'Test alert sent' : `Not sent: ${r.reason || 'no alert webhook configured'}`) })}>Send test alert</Btn>}
        note={`Alerts webhook ${data.alertsConfigured ? 'configured' : 'NOT configured'} · mail webhook ${data.mailConfigured ? 'configured' : 'NOT configured'}`}>
        <Rows head={['Severity', 'Problem', 'Detail']} empty="No problems detected." rows={(data.health.problems || []).map((p) => [<b key="s" className={p.level === 'critical' ? 'text-red-500' : 'text-amber-600'}>{p.level}</b>, p.code, p.message])} />
      </Panel>
      <Panel title="Switches" hint="Each applies immediately and is audited.">
        {SWITCHES.map(([k, label, help]) => (
          <label key={k} className="mb-3 flex items-start gap-3 text-sm text-navy-700 dark:text-white">
            <input type="checkbox" className="mt-1" checked={!!data.switches[k]} onChange={(e) => save({ [k]: e.target.checked })} />
            <span><b>{label}</b><span className="block text-gray-500 dark:text-gray-400">{help}</span></span>
          </label>
        ))}
      </Panel>
      <Panel title="Settings" actions={<Btn disabled={!Object.keys(edit).length} onClick={() => save(Object.fromEntries(Object.entries(edit).map(([k, v]) => [k, NUMBERS.some((n) => n[0] === k) ? (v === '' ? null : Number(v)) : v]))).then(() => setEdit({}))}>Save changes</Btn>}>
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          {[...NUMBERS, ...TEXT].map(([k, label]) => (
            <label key={k} className="text-sm text-gray-600 dark:text-gray-300"><span className="mb-1 block">{label}</span>
              <input className={inputCls} value={val(k) ?? ''} onChange={(e) => setEdit({ ...edit, [k]: e.target.value })} /></label>
          ))}
        </div>
      </Panel>
      <Panel title="Notices to users" hint="Shown in the app's Labs tab and the user panel until each user hides it. Notices for everyone also show on the sign-in page. There is no push message: users see it when they next open the app.">
        <div className="mb-3 grid grid-cols-1 gap-2 md:grid-cols-6">
          <input className={`${inputCls} md:col-span-2`} placeholder="title" maxLength={120} value={ann.title} onChange={(e) => setAnn({ ...ann, title: e.target.value })} />
          <input className={`${inputCls} md:col-span-4`} placeholder="message" maxLength={1000} value={ann.body} onChange={(e) => setAnn({ ...ann, body: e.target.value })} />
          <select aria-label="Level" className={inputCls} value={ann.level} onChange={(e) => setAnn({ ...ann, level: e.target.value })}><option>info</option><option>warning</option><option>maintenance</option><option>urgent</option></select>
          <select aria-label="Who sees it" className={`${inputCls} md:col-span-2`} value={ann.audience} onChange={(e) => setAnn({ ...ann, audience: e.target.value })}>
            <option value="all">Everyone</option><option value="subscribers">Users with a saved server</option><option value="domains">Users with their own domain</option><option value="one">One user</option>
          </select>
          <input className={`${inputCls} md:col-span-2`} type="number" min="1" max="365" placeholder="show for days (empty = until removed)" value={ann.days} onChange={(e) => setAnn({ ...ann, days: e.target.value })} />
          {ann.audience === 'one' && <UserPicker className="md:col-span-4" value={ann.user} onChange={(user) => setAnn((v) => ({ ...v, user }))} />}
          <Btn onClick={() => act.run(async () => { await api.announce({ ...ann, days: ann.days || null }); setAnn(EMPTY) })}>Publish</Btn>
        </div>
        <Rows head={['Title', 'Message', 'Level', 'Who', 'By', 'When', 'Until', '']} empty="No notices." rows={(data.announcements || []).map((a) => [a.title, a.body, a.level, a.audience === 'one' ? a.user : a.audience || 'all', a.createdBy, when(a.createdAt), a.expiresAt ? when(a.expiresAt) : 'removed', <Btn key="r" kind="danger" onClick={() => act.run(() => api.removeAnnouncement(a.id))}>Remove</Btn>])} />
      </Panel>
    </div>
  )
}
