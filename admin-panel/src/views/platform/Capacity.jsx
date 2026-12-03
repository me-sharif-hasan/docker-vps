import { api } from '../../api/client'
import usePolling from '../../hooks/usePolling'
import { Panel, Rows, Err } from '../../components/kit'

export default function Capacity() {
  const { data: d, error } = usePolling(api.capacity, 15000)
  if (!d) return <Panel title="Capacity">{error ? <Err>{error}</Err> : 'Loading...'}</Panel>
  const warn = d.memoryOversell > 1.5
  return (
    <div className="space-y-5">
      <Panel title="Capacity" note={d.note}>
        <Err>{error}</Err>
        <Rows head={['Measure', 'Value']} rows={[
          ['Host memory', `${d.hostMemoryMb} MB`],
          ['Memory allocated to running servers and labs', `${d.allocatedMemoryMb} MB`],
          ['Memory oversell ratio', <b key="o" className={warn ? 'text-red-500' : ''}>{d.memoryOversell}x{warn ? ' - high' : ''}</b>],
          ['Disk total / free', d.disk ? `${d.disk.totalGb} GB / ${d.disk.freeGb} GB` : 'unknown'],
          ['Disk allocated (limits)', `${d.allocatedDiskGb} GB${d.diskOversell != null ? ` (${d.diskOversell}x)` : ''}`],
          ['Saved servers (running / stopped / suspended)', `${d.savedServers} (${d.runningSaved} / ${d.stoppedSaved} / ${d.suspended})`],
          ['Free labs running', d.runningLabs],
          ['Max servers cap', d.maxServers ?? 'none'],
          ['Sales paused', String(!!d.salesPaused)],
          ['Maintenance mode', String(!!d.maintenanceMode)]
        ]} />
      </Panel>
    </div>
  )
}
