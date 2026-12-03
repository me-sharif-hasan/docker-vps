import React from 'react'
import { Info } from './ui'

export default function Card ({ title, children, className = '', actions, hint }) {
  return (
    <section className={`bg-white rounded-2xl shadow-sm p-5 ${className}`}>
      {(title || actions) && (
        <div className="flex items-center gap-3 mb-3">
          {title && <h2 className="text-navy-700 font-bold">{title}</h2>}
          {hint && <Info>{hint}</Info>}
          {actions && <div className="ml-auto flex gap-2">{actions}</div>}
        </div>
      )}
      {children}
    </section>
  )
}
