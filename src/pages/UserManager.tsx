import { useEffect, useRef, useState } from 'react'
import {
  addDoc,
  collection,
  deleteDoc,
  doc,
  onSnapshot,
  serverTimestamp,
  updateDoc,
} from 'firebase/firestore'
import { db } from '../firebase'
import './UserManager.css'

interface User {
  id: string
  name: string
  username: string
  password: string
  roles: string[]
  photoUrl: string
  photoPublicId: string
}

const availableRoles = [
  'Sales',
  'To Do List',
  'Designer',
  'Printer',
  'cutting',
  'Production',
  'Production Manager',
  'Sales Manager',
  'Live Production',
  'Accountant',
  'MD',
  'HR',
  'Price and Stock',
]

// =========================================
// PROFILE PHOTO SETTINGS
// =========================================

// Cloudinary folder for the reference photos (must match the folder name in Cloudinary).
const PROFILE_FOLDER = 'User Profiles'

// Reference photo quality limits. Tune these if the checks are too strict / too loose.
const MIN_PHOTO_SIZE = 480 // px, the square photo must be at least this wide
const OUTPUT_SIZE = 1000 // px, max size of the saved square photo
const DARK_LIMIT = 70 // average brightness (0-255) below this = too dark
const BRIGHT_LIMIT = 205 // average brightness above this = too bright
const BLUR_LIMIT = 35 // sharpness score below this = too blurry
const MIN_FACE_RATIO = 0.25 // face width must be at least 25% of the photo (when detectable)

type PhotoCheck = {
  issues: string[] // problems that block the photo
  notes: string[] // information only
}

// =========================================
// HELPERS
// =========================================

const slugify = (value: string) =>
  value
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '')

const initialsOf = (name: string) =>
  name
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((part) => part.charAt(0).toUpperCase())
    .join('') || '?'

// Smaller, auto-converted version of a Cloudinary image (for lists / avatars).
const optimizedUrl = (url: string, width = 200) =>
  url.includes('/upload/')
    ? url.replace('/upload/', `/upload/f_auto,q_auto,w_${width}/`)
    : url

// Checks brightness and sharpness on a small grayscale copy of the photo.
function measureImage(source: HTMLCanvasElement) {
  const size = 256
  const small = document.createElement('canvas')
  small.width = size
  small.height = size
  const context = small.getContext('2d', { willReadFrequently: true })
  if (!context) return { brightness: 128, sharpness: 999 }

  context.drawImage(source, 0, 0, size, size)
  const { data } = context.getImageData(0, 0, size, size)

  const gray = new Float32Array(size * size)
  let total = 0
  for (let i = 0; i < gray.length; i++) {
    const value = 0.299 * data[i * 4] + 0.587 * data[i * 4 + 1] + 0.114 * data[i * 4 + 2]
    gray[i] = value
    total += value
  }
  const brightness = total / gray.length

  // Variance of the Laplacian: low value = blurry image.
  let sum = 0
  let sumSquares = 0
  let count = 0
  for (let y = 1; y < size - 1; y++) {
    for (let x = 1; x < size - 1; x++) {
      const i = y * size + x
      const laplacian =
        4 * gray[i] - gray[i - 1] - gray[i + 1] - gray[i - size] - gray[i + size]
      sum += laplacian
      sumSquares += laplacian * laplacian
      count++
    }
  }
  const mean = sum / count
  const sharpness = sumSquares / count - mean * mean

  return { brightness, sharpness }
}

// Runs all quality checks on the captured square photo.
async function checkPhoto(canvas: HTMLCanvasElement): Promise<PhotoCheck> {
  const issues: string[] = []
  const notes: string[] = []

  if (canvas.width < MIN_PHOTO_SIZE) {
    issues.push('Photo resolution is too low. Move to a better camera or closer to it.')
  }

  const { brightness, sharpness } = measureImage(canvas)
  if (brightness < DARK_LIMIT) issues.push('Too dark. Face a light source and retake.')
  if (brightness > BRIGHT_LIMIT) issues.push('Too bright. Avoid direct light or a bright window behind you.')
  if (sharpness < BLUR_LIMIT) issues.push('Photo is blurry. Hold the camera steady and retake.')

  // Face detection is only available in some browsers (Shape Detection API).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const FaceDetectorApi = (window as any).FaceDetector
  if (FaceDetectorApi) {
    try {
      const detector = new FaceDetectorApi({ fastMode: false, maxDetectedFaces: 5 })
      const faces = await detector.detect(canvas)
      if (faces.length === 0) {
        issues.push('No face detected. Look straight at the camera.')
      } else if (faces.length > 1) {
        issues.push('More than one face detected. Only the user must be in the photo.')
      } else if (faces[0].boundingBox.width < canvas.width * MIN_FACE_RATIO) {
        issues.push('Face is too small. Move closer to the camera.')
      }
    } catch {
      notes.push('Automatic face check could not run. Please check the photo yourself.')
    }
  } else {
    notes.push(
      'Automatic face check is not available in this browser. Make sure ONE face, facing the camera, is clearly visible.',
    )
  }

  return { issues, notes }
}

async function uploadProfilePhoto(file: File, username: string) {
  const cloudName = import.meta.env.VITE_CLOUDINARY_CLOUD_NAME
  const preset = import.meta.env.VITE_CLOUDINARY_UPLOAD_PRESET

  if (!cloudName || !preset) {
    throw new Error('Cloudinary is not configured. Check your .env file.')
  }

  const form = new FormData()
  form.append('file', file)
  form.append('upload_preset', preset)
  form.append('folder', PROFILE_FOLDER)
  form.append('public_id', `user-${slugify(username)}-${Date.now()}`)

  const response = await fetch(
    `https://api.cloudinary.com/v1_1/${cloudName}/image/upload`,
    { method: 'POST', body: form },
  )

  if (!response.ok) {
    throw new Error('Photo upload failed. Check the Cloudinary preset (must be Unsigned).')
  }

  const data = await response.json()
  return { url: data.secure_url as string, publicId: data.public_id as string }
}

// =========================================
// COMPONENT
// =========================================

function UserManager() {
  const [users, setUsers] = useState<User[]>([])

  const [showForm, setShowForm] = useState(false)
  const [editingUser, setEditingUser] = useState<User | null>(null)

  const [name, setName] = useState('')
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [roles, setRoles] = useState<string[]>([])

  // profile photo
  const [photoFile, setPhotoFile] = useState<File | null>(null)
  const [photoPreview, setPhotoPreview] = useState('')
  const [consent, setConsent] = useState(false)

  // camera
  const [showCamera, setShowCamera] = useState(false)
  const [cameraError, setCameraError] = useState('')
  const [cameraReady, setCameraReady] = useState(false)
  const [shotBlob, setShotBlob] = useState<Blob | null>(null)
  const [shotUrl, setShotUrl] = useState('')
  const [shotCheck, setShotCheck] = useState<PhotoCheck | null>(null)
  const [checking, setChecking] = useState(false)
  const videoRef = useRef<HTMLVideoElement>(null)

  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)

  // Load users from Firestore
  useEffect(() => {
    const usersRef = collection(db, 'users')

    const unsubscribe = onSnapshot(
      usersRef,
      (snapshot) => {
        const userData: User[] = snapshot.docs.map((item) => {
          const data = item.data()

          return {
            id: item.id,
            name: data.name || '',
            username: data.username || '',
            password: data.password || '',
            roles: Array.isArray(data.roles) ? data.roles : [],
            photoUrl: String(data.photoUrl ?? ''),
            photoPublicId: String(data.photoPublicId ?? ''),
          }
        })

        setUsers(userData)
        setLoading(false)
      },
      (firebaseError) => {
        console.error(firebaseError)
        setError('Unable to load users from Firebase.')
        setLoading(false)
      },
    )

    return () => unsubscribe()
  }, [])

  // Local preview of the chosen reference photo
  useEffect(() => {
    if (!photoFile) {
      setPhotoPreview('')
      return
    }
    const objectUrl = URL.createObjectURL(photoFile)
    setPhotoPreview(objectUrl)
    return () => URL.revokeObjectURL(objectUrl)
  }, [photoFile])

  // Preview of the photo just taken (review step)
  useEffect(() => {
    if (!shotBlob) {
      setShotUrl('')
      return
    }
    const objectUrl = URL.createObjectURL(shotBlob)
    setShotUrl(objectUrl)
    return () => URL.revokeObjectURL(objectUrl)
  }, [shotBlob])

  // Start the camera while the camera window is open and no photo has been taken yet
  useEffect(() => {
    if (!showCamera || shotBlob) return

    let cancelled = false
    let stream: MediaStream | null = null
    setCameraReady(false)
    setCameraError('')

    if (!navigator.mediaDevices?.getUserMedia) {
      setCameraError(
        'The camera is not available. Open this page over HTTPS (or localhost) and use a modern browser.',
      )
      return
    }

    navigator.mediaDevices
      .getUserMedia({
        video: {
          facingMode: 'user',
          width: { ideal: 1280 },
          height: { ideal: 960 },
        },
        audio: false,
      })
      .then((mediaStream) => {
        if (cancelled) {
          mediaStream.getTracks().forEach((track) => track.stop())
          return
        }
        stream = mediaStream
        const video = videoRef.current
        if (video) {
          video.srcObject = mediaStream
          void video.play().then(() => {
            if (!cancelled) setCameraReady(true)
          })
        }
      })
      .catch(() => {
        if (!cancelled) {
          setCameraError(
            'Could not open the camera. Allow camera access in the browser settings and try again.',
          )
        }
      })

    return () => {
      cancelled = true
      stream?.getTracks().forEach((track) => track.stop())
    }
  }, [showCamera, shotBlob])

  // =========================================
  // CAMERA ACTIONS
  // =========================================

  const openCamera = () => {
    setError('')
    setShotBlob(null)
    setShotCheck(null)
    setShowCamera(true)
  }

  const closeCamera = () => {
    setShowCamera(false)
    setShotBlob(null)
    setShotCheck(null)
    setChecking(false)
    setCameraReady(false)
  }

  const takeShot = async () => {
    const video = videoRef.current
    if (!video || !video.videoWidth || !video.videoHeight) return

    // Centered square crop, NOT mirrored (a mirrored image would hurt face matching later).
    const side = Math.min(video.videoWidth, video.videoHeight)
    const sx = (video.videoWidth - side) / 2
    const sy = (video.videoHeight - side) / 2
    const outputSide = Math.min(side, OUTPUT_SIZE)

    const canvas = document.createElement('canvas')
    canvas.width = outputSide
    canvas.height = outputSide
    canvas.getContext('2d')?.drawImage(video, sx, sy, side, side, 0, 0, outputSide, outputSide)

    setChecking(true)
    try {
      const blob = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob(resolve, 'image/jpeg', 0.92),
      )
      if (!blob) {
        setCameraError('Could not capture the photo. Try again.')
        return
      }
      const result = await checkPhoto(canvas)
      setShotCheck(result)
      setShotBlob(blob) // stops the live camera and shows the review step
    } finally {
      setChecking(false)
    }
  }

  const retake = () => {
    setShotBlob(null)
    setShotCheck(null)
  }

  const usePhoto = () => {
    if (!shotBlob || !shotCheck || shotCheck.issues.length > 0) return
    const person = username.trim() || 'user'
    setPhotoFile(
      new File([shotBlob], `${slugify(person)}-reference.jpg`, { type: 'image/jpeg' }),
    )
    closeCamera()
  }

  // =========================================
  // FORM ACTIONS
  // =========================================

  const resetPhotoState = () => {
    setPhotoFile(null)
    setConsent(false)
    closeCamera()
  }

  const openCreateForm = () => {
    setEditingUser(null)
    setName('')
    setUsername('')
    setPassword('')
    setRoles([])
    resetPhotoState()
    setError('')
    setShowForm(true)
  }

  const openEditForm = (user: User) => {
    setEditingUser(user)
    setName(user.name)
    setUsername(user.username)
    setPassword(user.password)
    setRoles(user.roles)
    resetPhotoState()
    setError('')
    setShowForm(true)
  }

  const closeForm = () => {
    setShowForm(false)
    setEditingUser(null)
    setName('')
    setUsername('')
    setPassword('')
    setRoles([])
    resetPhotoState()
    setError('')
  }

  const handleRoleChange = (role: string) => {
    setRoles((currentRoles) => {
      if (currentRoles.includes(role)) {
        return currentRoles.filter(
          (currentRole) => currentRole !== role,
        )
      }

      return [...currentRoles, role]
    })
  }

  const handleSubmit = async (
    event: React.FormEvent<HTMLFormElement>,
  ) => {
    event.preventDefault()
    setError('')

    if (
      !name.trim() ||
      !username.trim() ||
      !password.trim()
    ) {
      setError('Please fill in all fields.')
      return
    }

    if (roles.length === 0) {
      setError('Please select at least one role.')
      return
    }

    // New users must have a reference photo. Existing users (created before photos
    // existed) can still be edited without one, but a photo can be added.
    if (!editingUser && !photoFile) {
      setError('Please take a profile photo.')
      return
    }

    if (photoFile && !consent) {
      setError('Please confirm the user has agreed to the photo being used for face recognition.')
      return
    }

    const duplicate = users.find(
      (user) =>
        user.username.toLowerCase() ===
          username.trim().toLowerCase() &&
        user.id !== editingUser?.id,
    )

    if (duplicate) {
      setError('Username already exists.')
      return
    }

    setSaving(true)

    try {
      // Upload only after every check passed, so no photo is wasted on a rejected save.
      const uploaded = photoFile
        ? await uploadProfilePhoto(photoFile, username.trim())
        : null

      const userData = {
        name: name.trim(),
        username: username.trim(),
        password: password,
        roles: roles,
        // Photo fields are only written when a new photo was taken,
        // so editing a user never wipes an existing photo.
        ...(uploaded
          ? {
              photoUrl: uploaded.url,
              photoPublicId: uploaded.publicId,
              photoUpdatedAt: serverTimestamp(),
              faceConsent: true,
              faceConsentAt: serverTimestamp(),
            }
          : {}),
      }

      if (editingUser) {
        await updateDoc(
          doc(db, 'users', editingUser.id),
          userData,
        )
      } else {
        await addDoc(collection(db, 'users'), userData)
      }

      closeForm()
    } catch (firebaseError) {
      console.error(firebaseError)
      setError(
        firebaseError instanceof Error && firebaseError.message
          ? firebaseError.message
          : 'Unable to save user.',
      )
    } finally {
      setSaving(false)
    }
  }

  const handleDelete = async (user: User) => {
    const confirmed = window.confirm(
      `Are you sure you want to delete "${user.name}"?`,
    )

    if (!confirmed) {
      return
    }

    try {
      await deleteDoc(doc(db, 'users', user.id))
    } catch (firebaseError) {
      console.error(firebaseError)
      setError('Unable to delete user.')
    }
  }

  const currentPhoto = photoPreview || (editingUser?.photoUrl ? optimizedUrl(editingUser.photoUrl, 400) : '')

  return (
    <div className="user-manager">
      <header className="user-manager-header">
        <div>
          <h1>User Manager</h1>
          <p>Manage users and their accounts</p>
        </div>

        <button
          type="button"
          className="create-user-button"
          onClick={openCreateForm}
        >
          + Create User
        </button>
      </header>

      <main className="user-manager-content">

        {/* CREATE / EDIT FORM */}
        {showForm && (
          <div className="user-form-card">
            <div className="form-header">
              <div>
                <h2>
                  {editingUser
                    ? 'Edit User'
                    : 'Create User'}
                </h2>

                <p>
                  {editingUser
                    ? 'Update the user information.'
                    : 'Enter the new user information.'}
                </p>
              </div>

              <button
                type="button"
                className="close-button"
                onClick={closeForm}
              >
                ×
              </button>
            </div>

            <form onSubmit={handleSubmit}>
              <div className="form-grid">

                {/* NAME */}
                <div className="form-group">
                  <label htmlFor="name">
                    Name
                  </label>

                  <input
                    id="name"
                    type="text"
                    placeholder="Enter name"
                    value={name}
                    onChange={(event) =>
                      setName(event.target.value)
                    }
                  />
                </div>

                {/* USERNAME */}
                <div className="form-group">
                  <label htmlFor="username">
                    Username
                  </label>

                  <input
                    id="username"
                    type="text"
                    placeholder="Enter username"
                    value={username}
                    onChange={(event) =>
                      setUsername(event.target.value)
                    }
                  />
                </div>

                {/* PASSWORD */}
                <div className="form-group">
                  <label htmlFor="password">
                    Password
                  </label>

                  <input
                    id="password"
                    type="password"
                    placeholder="Enter password"
                    value={password}
                    onChange={(event) =>
                      setPassword(event.target.value)
                    }
                  />
                </div>

              </div>

              {/* PROFILE PHOTO */}
              <div className="um-photo-section">
                <label className="roles-title">
                  Profile Photo {editingUser ? '(optional - take a new one to replace)' : '*'}
                </label>

                <div className="um-photo-row">
                  <div className="um-photo-box">
                    {currentPhoto ? (
                      <img src={currentPhoto} alt="Profile" />
                    ) : (
                      <span>No photo</span>
                    )}
                  </div>

                  <div className="um-photo-info">
                    <button
                      type="button"
                      className="um-photo-button"
                      onClick={openCamera}
                      disabled={saving}
                    >
                      {currentPhoto ? 'Retake photo' : 'Take photo'}
                    </button>
                    <p>
                      This photo is the reference image for face recognition. Face the
                      camera in good light, one person only, no cap, mask or sunglasses.
                    </p>
                  </div>
                </div>

                {photoFile && (
                  <label className="um-consent">
                    <input
                      type="checkbox"
                      checked={consent}
                      onChange={(event) => setConsent(event.target.checked)}
                    />
                    <span>
                      This user has agreed that this photo is stored and used for face
                      recognition.
                    </span>
                  </label>
                )}
              </div>

              {/* ROLES */}
              <div className="roles-section">
                <label className="roles-title">
                  Select Roles
                </label>

                <div className="roles-grid">
                  {availableRoles.map((role) => (
                    <label
                      className="role-checkbox"
                      key={role}
                    >
                      <input
                        type="checkbox"
                        checked={roles.includes(role)}
                        onChange={() =>
                          handleRoleChange(role)
                        }
                      />

                      <span>{role}</span>
                    </label>
                  ))}
                </div>
              </div>

              {error && (
                <div className="form-error">
                  {error}
                </div>
              )}

              <div className="form-actions">
                <button
                  type="button"
                  className="cancel-button"
                  onClick={closeForm}
                >
                  Cancel
                </button>

                <button
                  type="submit"
                  className="save-button"
                  disabled={saving}
                >
                  {saving
                    ? 'Saving...'
                    : editingUser
                      ? 'Update User'
                      : 'Create User'}
                </button>
              </div>
            </form>
          </div>
        )}

        {/* USERS TABLE */}
        <div className="users-card">
          <div className="users-card-header">
            <div>
              <h2>All Users</h2>
              <span>
                {users.length} user(s)
              </span>
            </div>
          </div>

          {loading ? (
            <div className="empty-state">
              <h3>Loading users...</h3>
            </div>
          ) : users.length === 0 ? (
            <div className="empty-state">
              <h3>No users found</h3>

              <p>
                Click "Create User" to add your
                first user.
              </p>
            </div>
          ) : (
            <div className="table-container">
              <table>
                <thead>
                  <tr>
                    <th>#</th>
                    <th>Photo</th>
                    <th>Name</th>
                    <th>Username</th>
                    <th>Password</th>
                    <th>Roles</th>
                    <th>Actions</th>
                  </tr>
                </thead>

                <tbody>
                  {users.map((user, index) => (
                    <tr key={user.id}>
                      <td>{index + 1}</td>

                      <td>
                        {user.photoUrl ? (
                          <img
                            className="um-avatar"
                            src={optimizedUrl(user.photoUrl, 120)}
                            alt={user.name}
                            loading="lazy"
                          />
                        ) : (
                          <span className="um-avatar um-avatar-empty" title="No reference photo yet">
                            {initialsOf(user.name)}
                          </span>
                        )}
                      </td>

                      <td className="user-name">
                        {user.name}
                      </td>

                      <td>
                        {user.username}
                      </td>

                      <td className="password-value">
                        {user.password}
                      </td>

                      <td>
                        <div className="roles-list">
                          {user.roles.map((role) => (
                            <span
                              className="role-badge"
                              key={role}
                            >
                              {role}
                            </span>
                          ))}
                        </div>
                      </td>

                      <td>
                        <div className="action-buttons">
                          <button
                            type="button"
                            className="edit-button"
                            onClick={() =>
                              openEditForm(user)
                            }
                          >
                            Edit
                          </button>

                          <button
                            type="button"
                            className="delete-button"
                            onClick={() =>
                              handleDelete(user)
                            }
                          >
                            Delete
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </main>

      {/* CAMERA WINDOW */}
      {showCamera && (
        <div className="um-camera-overlay">
          <div className="um-camera">
            <h2>{shotBlob ? 'Check the photo' : 'Take reference photo'}</h2>

            {cameraError ? (
              <div className="form-error">{cameraError}</div>
            ) : shotBlob ? (
              <>
                <div className="um-camera-frame">
                  <img src={shotUrl} alt="Captured" className="um-camera-media" />
                </div>

                {shotCheck && shotCheck.issues.length > 0 && (
                  <ul className="um-check-list um-check-bad">
                    {shotCheck.issues.map((issue) => (
                      <li key={issue}>{issue}</li>
                    ))}
                  </ul>
                )}

                {shotCheck && shotCheck.issues.length === 0 && (
                  <div className="um-check-ok">Photo looks good.</div>
                )}

                {shotCheck && shotCheck.notes.length > 0 && (
                  <ul className="um-check-list um-check-note">
                    {shotCheck.notes.map((note) => (
                      <li key={note}>{note}</li>
                    ))}
                  </ul>
                )}
              </>
            ) : (
              <>
                <div className="um-camera-frame">
                  <video
                    ref={videoRef}
                    className="um-camera-media um-camera-video"
                    playsInline
                    muted
                  />
                  <div className="um-face-guide" />
                </div>
                <p className="um-camera-tip">
                  {cameraReady
                    ? 'Keep your face inside the oval, look straight at the camera, then press Capture.'
                    : 'Starting camera...'}
                </p>
              </>
            )}

            <div className="um-camera-actions">
              <button type="button" className="cancel-button" onClick={closeCamera}>
                Cancel
              </button>

              {shotBlob ? (
                <>
                  <button type="button" className="cancel-button" onClick={retake}>
                    Retake
                  </button>
                  <button
                    type="button"
                    className="save-button"
                    onClick={usePhoto}
                    disabled={!shotCheck || shotCheck.issues.length > 0}
                  >
                    Use this photo
                  </button>
                </>
              ) : (
                !cameraError && (
                  <button
                    type="button"
                    className="save-button"
                    onClick={() => void takeShot()}
                    disabled={!cameraReady || checking}
                  >
                    {checking ? 'Checking...' : 'Capture'}
                  </button>
                )
              )}
            </div>
          </div>
        </div>
      )}

      <style>{`
        .um-photo-section {
          margin-top: 20px;
          display: grid;
          gap: 10px;
        }
        .um-photo-row {
          display: flex;
          align-items: center;
          gap: 16px;
          flex-wrap: wrap;
        }
        .um-photo-box {
          width: 96px;
          height: 96px;
          border-radius: 50%;
          overflow: hidden;
          flex-shrink: 0;
          background: #f1f5f9;
          border: 2px solid #cbd5e1;
          display: flex;
          align-items: center;
          justify-content: center;
          color: #94a3b8;
          font-size: 12px;
          text-align: center;
        }
        .um-photo-box img {
          width: 100%;
          height: 100%;
          object-fit: cover;
          display: block;
        }
        .um-photo-info {
          display: grid;
          gap: 8px;
          max-width: 420px;
        }
        .um-photo-info p {
          margin: 0;
          font-size: 12px;
          color: #64748b;
          line-height: 1.45;
        }
        .um-photo-button {
          justify-self: start;
          padding: 10px 18px;
          border: 1px solid #2563eb;
          border-radius: 8px;
          background: #eff6ff;
          color: #1d4ed8;
          font-size: 14px;
          font-weight: 600;
          cursor: pointer;
        }
        .um-photo-button:disabled {
          opacity: 0.55;
          cursor: not-allowed;
        }
        .um-consent {
          display: flex;
          align-items: flex-start;
          gap: 10px;
          padding: 10px 12px;
          border: 1px solid #fde68a;
          border-radius: 8px;
          background: #fffbeb;
          color: #92400e;
          font-size: 13px;
          line-height: 1.4;
          cursor: pointer;
        }
        .um-consent input {
          margin-top: 2px;
          width: 16px;
          height: 16px;
          flex-shrink: 0;
        }

        .um-avatar {
          width: 40px;
          height: 40px;
          border-radius: 50%;
          object-fit: cover;
          display: block;
        }
        .um-avatar-empty {
          display: flex;
          align-items: center;
          justify-content: center;
          background: #e2e8f0;
          color: #64748b;
          font-size: 13px;
          font-weight: 700;
        }

        .um-camera-overlay {
          position: fixed;
          inset: 0;
          z-index: 2000;
          display: flex;
          align-items: center;
          justify-content: center;
          padding: 16px;
          background: rgba(15, 23, 42, 0.6);
        }
        .um-camera {
          width: 100%;
          max-width: 460px;
          max-height: 95vh;
          overflow-y: auto;
          box-sizing: border-box;
          padding: 20px;
          border-radius: 14px;
          background: #fff;
          display: grid;
          gap: 12px;
        }
        .um-camera h2 {
          margin: 0;
          font-size: 19px;
          color: #1e293b;
        }
        .um-camera-frame {
          position: relative;
          width: 100%;
          aspect-ratio: 1 / 1;
          border-radius: 12px;
          overflow: hidden;
          background: #0f172a;
        }
        .um-camera-media {
          width: 100%;
          height: 100%;
          object-fit: cover;
          display: block;
        }
        /* Mirror only the live preview (feels natural); the saved photo is NOT mirrored */
        .um-camera-video {
          transform: scaleX(-1);
        }
        .um-face-guide {
          position: absolute;
          top: 12%;
          left: 20%;
          width: 60%;
          height: 76%;
          border: 3px dashed rgba(255, 255, 255, 0.85);
          border-radius: 50%;
          box-shadow: 0 0 0 999px rgba(15, 23, 42, 0.25);
          pointer-events: none;
        }
        .um-camera-tip {
          margin: 0;
          font-size: 13px;
          color: #475569;
          text-align: center;
        }
        .um-check-list {
          margin: 0;
          padding: 10px 12px 10px 28px;
          border-radius: 8px;
          font-size: 13px;
          line-height: 1.45;
        }
        .um-check-bad {
          background: #fef2f2;
          border: 1px solid #fecaca;
          color: #b91c1c;
        }
        .um-check-note {
          background: #f8fafc;
          border: 1px solid #e2e8f0;
          color: #64748b;
        }
        .um-check-ok {
          padding: 10px 12px;
          border-radius: 8px;
          background: #f0fdf4;
          border: 1px solid #bbf7d0;
          color: #166534;
          font-size: 13px;
          font-weight: 600;
        }
        .um-camera-actions {
          display: flex;
          justify-content: flex-end;
          gap: 8px;
          flex-wrap: wrap;
        }

        @media (max-width: 600px) {
          .um-camera {
            padding: 14px;
          }
          .um-photo-box {
            width: 80px;
            height: 80px;
          }
        }
      `}</style>
    </div>
  )
}

export default UserManager