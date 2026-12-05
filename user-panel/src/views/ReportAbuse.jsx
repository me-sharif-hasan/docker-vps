import React, { useState } from 'react'
import { MdFlag } from 'react-icons/md'
import { Link } from 'react-router-dom'
import { api } from '../api/client'
import Card from '../components/Card'
import { Button, Field, Notice, inputClass, useAction } from '../components/ui'

export default function ReportAbuse () {
  const [target, setTarget] = useState('')
  const [details, setDetails] = useState('')
  const [contact, setContact] = useState('')
  const [sent, setSent] = useState(false)
  const { busy, error, run } = useAction()

  const submit = async (e) => {
    e.preventDefault()
    const r = await run(() => api.reportAbuse({ target, details, contact }))
    if (r) setSent(true)
  }

  return (
    <div className="min-h-screen flex items-center justify-center p-4">
      <Card className="w-full max-w-lg" title="Report abuse" icon={MdFlag}>
        {sent ? <Notice>Thank you. We have received your report and will look into it.</Notice> : (
          <form onSubmit={submit}>
            <Field label="Site or address you are reporting"><input className={inputClass} value={target} onChange={(e) => setTarget(e.target.value)} maxLength={300} /></Field>
            <Field label="What is wrong?"><textarea className={inputClass} rows={5} value={details} onChange={(e) => setDetails(e.target.value)} maxLength={3000} /></Field>
            <Field label="Your email (optional)" hint="Only used if we need to ask you something."><input className={inputClass} value={contact} onChange={(e) => setContact(e.target.value)} maxLength={200} /></Field>
            {error && <Notice kind="error">{error}</Notice>}
            <Button disabled={busy || !target.trim() || details.trim().length < 10}>{busy ? 'Sending…' : 'Send report'}</Button>
          </form>
        )}
        <p className="text-sm mt-4"><Link className="link" to="/">Back</Link></p>
      </Card>
    </div>
  )
}
