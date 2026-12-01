import './FaceVerifyModal.css'

import { useEffect, useRef, useState } from 'react'

import {
  addDoc,
  collection,
  serverTimestamp,
} from 'firebase/firestore'

import { db } from '../firebase'

import {
  faceDistance,
  getLiveDescriptor,
  getReferenceFor,
  loadFaceModels,
  MATCH_THRESHOLD,
  REQUIRED_MATCHES,
} from './faceRecognition'

interface FaceVerifyModalProps {
  open: boolean
  user: { name: string; username: string }
  /** e.g. "Start Duty" – shown in the title and saved in the log */
  actionLabel: string
  onVerified: () => void
  onCancel: () => void
}

const TIMEOUT_MS = 30000
const FRAME_INTERVAL_MS = 0 // detection time itself is the throttle

function FaceVerifyModal({
  open,
  user,
  actionLabel,
  onVerified,
  onCancel,
}: FaceVerifyModalProps) {
  const videoRef = useRef<HTMLVideoElement>(null)

  const [message, setMessage] = useState('Starting…')
  const [fatalError, setFatalError] = useState('')
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    if (!open) return

    let cancelled = false
    let stream: MediaStream | null = null
    let timer: number | undefined

    setFatalError('')
    setMessage('Loading face recognition…')

    const fail = (text: string) => {
      if (!cancelled) setFatalError(text)
    }

    const run = async () => {
      try {
        // 1. camera first, so the user sees themselves
        if (!navigator.mediaDevices?.getUserMedia) {
          fail('Camera is not available. Use HTTPS and a modern browser.')
          return
        }

        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: 'user', width: { ideal: 480 } },
          audio: false,
        })

        if (cancelled) {
          stream.getTracks().forEach((t) => t.stop())
          return
        }

        const video = videoRef.current
        if (!video) return

        video.srcObject = stream
        await video.play()

        setMessage('Loading face recognition…')

        // 2. reference descriptor (instant if preloaded by HomePage)
        const reference = await Promise.race([
          getReferenceFor(user.username),
          new Promise<never>((_, reject) =>
            window.setTimeout(
              () =>
                reject(
                  new Error(
                    'Loading your reference photo took too long. Check the internet connection.',
                  ),
                ),
              30000,
            ),
          ),
        ])
        if (cancelled) return

        if (typeof reference === 'string') {
          fail(reference)
          return
        }

        await loadFaceModels()
        setMessage('Look straight at the camera…')

        // 3. match loop
        const startedAt = Date.now()
        let matches = 0
        let bestDistance = 1

        const tick = async () => {
          if (cancelled) return

          if (Date.now() - startedAt > TIMEOUT_MS) {
            fail(
              'Face did not match. Make sure it is really you, with good light, and try again.',
            )
            return
          }

          try {
            const live = await getLiveDescriptor(video)

            if (live.status === 'no-face') {
              matches = 0
              setMessage('No face detected. Look at the camera.')
            } else if (live.status === 'multiple-faces') {
              matches = 0
              setMessage('Only one person must be in front of the camera.')
            } else {
              const distance = faceDistance(reference, live.descriptor)

              if (distance <= MATCH_THRESHOLD) {
                matches += 1
                bestDistance = Math.min(bestDistance, distance)
                setMessage(`Verifying… ${matches}/${REQUIRED_MATCHES}`)
              } else {
                matches = 0
                setMessage('Face does not match. Keep looking at the camera.')
              }

              if (matches >= REQUIRED_MATCHES) {
                // Log only the result – no image is stored.
                try {
                  await addDoc(collection(db, 'duty_face_logs'), {
                    username: user.username,
                    name: user.name,
                    action: actionLabel,
                    distance: Number(bestDistance.toFixed(3)),
                    verifiedAt: serverTimestamp(),
                  })
                } catch (logError) {
                  console.error(logError)
                }

                if (!cancelled) onVerified()
                return
              }
            }
          } catch (frameError) {
            console.error(frameError)
          }

          timer = window.setTimeout(tick, FRAME_INTERVAL_MS)
        }

        void tick()
      } catch (error) {
        console.error('Face verification error:', error)

        const errorName = error instanceof DOMException ? error.name : ''
        const detail =
          error instanceof Error && error.message ? error.message : String(error)

        if (
          errorName === 'NotAllowedError' ||
          errorName === 'NotFoundError' ||
          errorName === 'NotReadableError'
        ) {
          fail('Could not open the camera. Allow camera access and close other apps using it.')
        } else {
          // shows the real reason instead of a generic message
          fail(`Face verification failed: ${detail}`)
        }
      }
    }

    void run()

    return () => {
      cancelled = true
      window.clearTimeout(timer)
      stream?.getTracks().forEach((t) => t.stop())
    }
    // onVerified is intentionally not a dependency: the run must not restart.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, attempt, user.username, user.name, actionLabel])

  if (!open) return null

  return (
    <div className="face-overlay">
      <div className="face-modal">
        <h3>{actionLabel}</h3>
        <p className="face-sub">Face verification for {user.name}</p>

        <div className="face-video-wrap">
          {/* not mirrored on purpose: matches how the reference photo was taken */}
          <video ref={videoRef} playsInline muted />
        </div>

        <p className={fatalError ? 'face-msg error' : 'face-msg'}>
          {fatalError || message}
        </p>

        <div className="face-actions">
          {fatalError && (
            <button
              type="button"
              className="face-btn primary"
              onClick={() => setAttempt((n) => n + 1)}
            >
              Try again
            </button>
          )}

          <button
            type="button"
            className="face-btn"
            onClick={onCancel}
          >
            Cancel
          </button>
        </div>
      </div>
    </div>
  )
}

export default FaceVerifyModal