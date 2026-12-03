import React from 'react'

export default function Card ({ title, children, className = '', actions }) {
  return (
    <section className={`bg-white rounded-2xl shadow-sm p-5 ${className}`}>
      {(title || actions) && (
        <div className="flex items-center gap-3 mb-3">
          {title && <h2 className="text-navy-700 font-bold">{title}</h2>}
          {actions && <div className="ml-auto flex gap-2">{actions}</div>}
        </div>
      )}
      {children}
    </section>
  )
}
