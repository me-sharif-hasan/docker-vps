import React from 'react'

// The ServerKit app icon (the same artwork as the Android app).
export default function Logo ({ className = 'h-9 w-9 rounded-xl' }) {
  return <img src={`${import.meta.env.BASE_URL}logo.png`} alt="ServerKit" width="48" height="48" className={`shrink-0 ${className}`} />
}
