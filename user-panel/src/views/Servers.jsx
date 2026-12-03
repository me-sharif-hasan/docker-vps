import React from 'react'
import { Link } from 'react-router-dom'
import Card from '../components/Card'
import { Badge } from '../components/ui'
import { fmtRemaining } from '../format'

export default function Servers ({ me }) {
  if (me.loading) return <p className="text-gray-700">Loading…</p>
  if (me.error) return <p className="text-red-600" role="alert">{me.error}</p>

  const { plan, servers } = me.data
  return (
    <div className="space-y-4">
      <Card>
        <p className="text-gray-700 text-sm">Your plan</p>
        <p className="text-navy-700 text-xl font-bold">{plan.name}</p>
        <p className="text-gray-700 text-sm mt-1">
          {plan.kind === 'server'
            ? `${plan.memoryMb} MB memory, ${plan.diskGb} GB disk, ${plan.maxPorts} forwarded ports, ${plan.backupRetention} backups kept.`
            : 'A free lab is temporary: it runs for a limited time, then it is removed.'}
        </p>
      </Card>

      {servers.length === 0 ? (
        <Card><p className="text-gray-700">No server yet. Start one from the ServerKit app, then come back here.</p></Card>
      ) : servers.map((s) => (
        <Link key={s.uuid} to={`/servers/${s.uuid}`} className="block">
          <Card className="hover:shadow-md transition-shadow">
            <div className="flex items-center gap-3 flex-wrap">
              <span className="font-bold text-navy-700">{s.kind === 'server' ? (s.name || 'App Server') : 'Free lab'}</span>
              <Badge status={s.status} />
              <span className="ml-auto text-sm text-gray-700">
                {s.timeRemainingSeconds == null ? 'No time limit' : `${fmtRemaining(s.timeRemainingSeconds)} left`}
              </span>
            </div>
            <p className="text-gray-700 text-sm mt-2 font-mono">{s.host}:{s.sshPort}</p>
          </Card>
        </Link>
      ))}
    </div>
  )
}
