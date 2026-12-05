import Card from '../card/Card'

export default function Widget({ icon, title, subtitle, accent = 'text-brand-500' }) {
  return (
    <Card extra="p-4">
      <div className="flex items-center justify-between gap-3">
        <p className="text-xs font-bold uppercase tracking-wide text-gray-500">{title}</p>
        <span className={`rounded-xl border border-gray-200 p-2 text-lg dark:border-white/10 dark:bg-white/5 ${accent}`}>{icon}</span>
      </div>
      <h4 className="mt-2 text-2xl font-bold tabular-nums text-navy-700 dark:text-white">{subtitle}</h4>
    </Card>
  )
}
