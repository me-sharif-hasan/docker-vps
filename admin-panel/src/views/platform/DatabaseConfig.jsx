import { useState } from 'react'
import { api } from '../../api/client'
import { Btn, Panel, Err, Ok, inputCls, useDo } from '../../components/kit'

const GROUPS = [
  ['Free', [['databaseWarnMb', 'Warn at MB'], ['databaseReadOnlyMb', 'Read-only at MB'], ['databaseBlockMb', 'Block at MB'], ['databaseConnections', 'Connections'], ['maxDatabases', 'Most databases'], ['maxDatabasesPerIp', 'Per network']]],
  ['Builder', [['databaseBuilderMb', 'Size MB'], ['databaseBuilderConnections', 'Connections'], ['maxBuilderDatabases', 'Most databases'], ['databaseGraceDays', 'Days read-only after lapse']]],
  ['Unused free databases', [['databaseIdleWarnDays', 'Warn after days'], ['databaseIdleBlockDays', 'Block after days'], ['databaseIdleDeleteDays', 'Delete after days'], ['databaseDumpMaxMb', 'Largest emailed backup MB']]]
]

export default function DatabaseConfig({ config, mailConfigured, version, onSaved }) {
  const [edit, setEdit] = useState({})
  const [saved, setSaved] = useState(false)
  const act = useDo(onSaved)
  const value = (key) => edit[key] ?? config[key]
  const set = (key, v) => { setSaved(false); setEdit({ ...edit, [key]: v }) }

  return (
    <Panel title="Configuration" hint="Builder is the serverkit_pro_plus subscription. Changes apply within a minute."
      note={[version && `PostgreSQL ${version}`, !mailConfigured && 'Email is not set up: warnings and backups are not sent.'].filter(Boolean).join(' · ') || undefined}>
      <Err>{act.error}</Err><Ok>{saved ? 'Saved' : ''}</Ok>
      <label className="mb-3 flex items-center gap-2 text-sm text-navy-700 dark:text-white">
        <input type="checkbox" checked={value('databasesEnabled')} onChange={(e) => set('databasesEnabled', e.target.checked)} />
        Let people create databases
      </label>
      <label className="mb-4 block text-sm text-gray-500">
        Address users connect to
        <input className={inputCls} placeholder="db.example.com" value={value('databaseHost')} onChange={(e) => set('databaseHost', e.target.value)} />
      </label>
      {GROUPS.map(([title, fields]) => (
        <div key={title} className="mb-4">
          <p className="mb-2 text-xs font-bold uppercase text-gray-500">{title}</p>
          <div className="grid grid-cols-2 gap-3 md:grid-cols-6">
            {fields.map(([key, label]) => (
              <label key={key} className="text-xs text-gray-500">{label}
                <input type="number" min="1" className={inputCls} value={value(key)} onChange={(e) => set(key, e.target.value === '' ? '' : Number(e.target.value))} />
              </label>
            ))}
          </div>
        </div>
      ))}
      <Btn disabled={act.busy || !Object.keys(edit).length} onClick={() => act.run(async () => { await api.saveDatabaseConfig(edit); setEdit({}); setSaved(true) })}>Save</Btn>
    </Panel>
  )
}
