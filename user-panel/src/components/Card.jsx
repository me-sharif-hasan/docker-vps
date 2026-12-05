import React from 'react'
import { Info } from './ui'

export default function Card ({ title, icon: Icon, children, className = '', actions, hint, premium = false }) {
  return (
    <section className={`${premium ? 'panel-premium' : 'panel'} p-5 ${className}`}>
      {(title || actions) && (
        <div className="mb-4 flex flex-wrap items-center gap-2.5">
          {Icon && (
            <span className="flex h-8 w-8 items-center justify-center rounded-lg border border-line bg-white/[0.08] text-gold">
              <Icon className="h-4 w-4" aria-hidden="true" />
            </span>
          )}
          {title && <h2 className="text-[15px] font-semibold">{title}</h2>}
          {hint && <Info>{hint}</Info>}
          {actions && <div className="ml-auto flex flex-wrap items-center gap-2">{actions}</div>}
        </div>
      )}
      {children}
    </section>
  )
}
