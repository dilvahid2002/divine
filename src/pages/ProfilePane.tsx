import './ProfilePane.css'

import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'

import {
  collection,
  limit,
  onSnapshot,
  query,
  where,
} from 'firebase/firestore'

import { db } from '../firebase'

interface ProfilePaneProps {
  name: string
  username: string
  onMyAttendance: () => void
  onLogout: () => void
}

const initialsOf = (name: string) =>
  name
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((part) => part.charAt(0).toUpperCase())
    .join('') || '?'

// Smaller, auto-converted version of a Cloudinary image.
const optimizedUrl = (url: string, width: number) =>
  url.includes('/upload/')
    ? url.replace('/upload/', `/upload/f_auto,q_auto,w_${width}/`)
    : url

function ProfilePane({ name, username, onMyAttendance, onLogout }: ProfilePaneProps) {
  const [open, setOpen] = useState(false)
  const [photoUrl, setPhotoUrl] = useState('')

  /* official profile photo (NOT the face verification photo), kept live */
  useEffect(() => {
    setPhotoUrl('')

    return onSnapshot(
      query(collection(db, 'users'), where('username', '==', username), limit(1)),
      (snapshot) => {
        setPhotoUrl(String(snapshot.docs[0]?.data().officialPhotoUrl ?? ''))
      },
      (error) => console.error('Unable to load profile photo:', error),
    )
  }, [username])

  /* while open: lock page scroll, close with Escape */
  useEffect(() => {
    if (!open) return

    const previous = document.body.style.overflow
    document.body.style.overflow = 'hidden'

    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false)
    }
    window.addEventListener('keydown', onKey)

    return () => {
      document.body.style.overflow = previous
      window.removeEventListener('keydown', onKey)
    }
  }, [open])

  const avatar = (size: 'small' | 'large') => (
    <span className={`pp-avatar pp-avatar-${size}`}>
      {photoUrl ? (
        <img src={optimizedUrl(photoUrl, size === 'small' ? 80 : 280)} alt="" />
      ) : (
        initialsOf(name)
      )}
    </span>
  )

  return (
    <>
      <button
        type="button"
        className="pp-trigger"
        onClick={() => setOpen(true)}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`Open profile menu for ${name}`}
      >
        {avatar('small')}
        <span className="pp-trigger-name">{name}</span>
        <span aria-hidden="true">☰</span>
      </button>

      {/* rendered on <body> so header styles cannot affect the pane */}
      {createPortal(
        <div className={open ? 'pp-root open' : 'pp-root'}>
          <div className="pp-backdrop" onClick={() => setOpen(false)} />

          <aside className="pp-pane" role="dialog" aria-modal="true" aria-label="Profile menu">
            <button
              type="button"
              className="pp-close"
              onClick={() => setOpen(false)}
              aria-label="Close"
            >
              ×
            </button>

            <div className="pp-profile">
              {avatar('large')}
              <div className="pp-name">{name}</div>
              <div className="pp-username">@{username}</div>
            </div>

            <nav className="pp-nav">
              <button
                type="button"
                className="pp-item"
                onClick={() => {
                  setOpen(false)
                  onMyAttendance()
                }}
              >
                <span aria-hidden="true">🗓️</span>
                My Attendance
              </button>
            </nav>

            <button type="button" className="pp-item pp-logout" onClick={onLogout}>
              <span aria-hidden="true">↪</span>
              Logout
            </button>
          </aside>
        </div>,
        document.body,
      )}
    </>
  )
}

export default ProfilePane