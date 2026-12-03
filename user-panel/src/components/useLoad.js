import { useCallback, useEffect, useState } from 'react'

// Loads once, optionally polls, and exposes a manual reload.
export default function useLoad(fn, { pollMs = 0 } = {}) {
  const [data, setData] = useState(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)

  const reload = useCallback(async () => {
    try {
      setData(await fn())
      setError('')
    } catch (e) {
      setError(e.message)
    } finally {
      setLoading(false)
    }
  }, [fn])

  useEffect(() => {
    reload()
    if (!pollMs) return undefined
    const id = setInterval(reload, pollMs)
    return () => clearInterval(id)
  }, [reload, pollMs])

  return { data, error, loading, reload }
}
