import { useState } from 'react'
import Card from './card/Card'
import { CopyButton } from './Device'
import usePolling from '../hooks/usePolling'
import { api } from '../api/client'

const button = 'rounded-xl bg-brand-500 px-4 py-2.5 text-sm font-bold text-white hover:bg-brand-600 disabled:opacity-60'

// One click to set up the debug bypass for whoever is looking at this page.
export default function MyIp({ onChanged }) {
  const { data, error, refresh } = usePolling(api.getMyIp, 15000)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState('')

  const enable = async () => {
    setBusy(true)
    setFailure('')
    try {
      if (!data.whitelisted) await api.addDebugWhitelistIp(data.ip)
      if (!data.bypassOn) await api.setSkipDebugPackages(true)
      await refresh()
      onChanged?.()
    } catch (err) {
      setFailure(err.message)
    } finally {
      setBusy(false)
    }
  }

  const ready = data && data.whitelisted && data.bypassOn

  return (
    <Card extra="p-5">
      <h4 className="mb-1 text-lg font-bold text-navy-700 dark:text-white">Debug bypass for my IP</h4>
      <p className="mb-4 text-sm text-gray-500 dark:text-gray-400">
        The address this server sees for the browser you are using now. A phone on mobile data, or on another
        network, has a different one. Only .debug builds of the app can use the bypass.
      </p>
      {(error || failure) && <p className="mb-3 text-sm font-medium text-red-500">{failure || error}</p>}
      {data && (
        <div className="flex flex-wrap items-center gap-3">
          <span className="inline-flex items-center gap-2 font-mono text-sm text-navy-700 dark:text-white">
            {data.ip} <CopyButton text={data.ip} />
          </span>
          {!data.hidden && !ready && (
            <button type="button" className={button} disabled={busy} onClick={enable}>Enable bypass for this IP</button>
          )}
          {!data.hidden && ready && <span className="text-sm font-bold text-green-600">Bypass is on for this IP</span>}
        </div>
      )}
      {data?.hidden && (
        <div className="mt-3 rounded-xl bg-amber-50 p-3 text-sm text-amber-800 dark:bg-amber-500/10 dark:text-amber-300">
          Your real address is <b>{data.realIp}</b>, but this server sees a Cloudflare address ({data.ip}) that other
          visitors share. Adding it is blocked here, and the whitelist cannot match your address until nginx restores
          it: add Cloudflare&apos;s <code>set_real_ip_from</code> ranges with <code>real_ip_header CF-Connecting-IP</code>.
        </div>
      )}
    </Card>
  )
}
