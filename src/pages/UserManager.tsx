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
import PhotoCropper, { type CropView } from './PhotoCropper'
import { clearRememberedUser } from './authStorage'
import {
  getCurrentFix,
  MAX_CALIBRATION_ACCURACY_M,
  PUNCH_RADIUS_M,
} from './punchLocation'

interface User {
  id: string
  name: string
  username: string
  password: string
  roles: string[]
  photoUrl: string
  photoPublicId: string
  officialPhotoUrl: string
  officialPhotoPublicId: string
  punchLocationOnly: boolean
  punchLat: number | null
  punchLng: number | null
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

// Official profile photo (shown in the user list, NOT used for face verification).
const OFFICIAL_FOLDER = 'Official Photos'
const OFFICIAL_MAX_MB = 5
const OFFICIAL_TYPES = ['image/jpeg', 'image/png', 'image/webp']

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

async function uploadPhoto(
  file: File,
  username: string,
  folder: string,
  prefix: string,
) {
  const cloudName = import.meta.env.VITE_CLOUDINARY_CLOUD_NAME
  const preset = import.meta.env.VITE_CLOUDINARY_UPLOAD_PRESET

  if (!cloudName || !preset) {
    throw new Error('Cloudinary is not configured. Check your .env file.')
  }

  const form = new FormData()
  form.append('file', file)
  form.append('upload_preset', preset)
  form.append('folder', folder)
  form.append('public_id', `${prefix}-${slugify(username)}-${Date.now()}`)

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

// Accepts "latitude, longitude", the format Google Maps copies.
const parsePoint = (value: string) => {
  const parts = value.split(',').map((part) => part.trim())
  if (parts.length !== 2 || parts.some((part) => part === '')) return null

  const [lat, lng] = parts.map(Number)
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null
  if (Math.abs(lat) > 90 || Math.abs(lng) > 180) return null

  return { lat, lng }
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

  // official profile photo
  const [officialFile, setOfficialFile] = useState<File | null>(null)
  const [officialPreview, setOfficialPreview] = useState('')
  const [removeOfficial, setRemoveOfficial] = useState(false)
  // cropping: the original image and its last position, so it can be re-adjusted
  const [officialSource, setOfficialSource] = useState<File | null>(null)
  const [officialView, setOfficialView] = useState<CropView | undefined>()
  const [cropFile, setCropFile] = useState<File | null>(null)
  const [showPassword, setShowPassword] = useState(false)

  // camera
  const [showCamera, setShowCamera] = useState(false)
  const [cameraError, setCameraError] = useState('')
  const [cameraReady, setCameraReady] = useState(false)
  const [shotBlob, setShotBlob] = useState<Blob | null>(null)
  const [shotUrl, setShotUrl] = useState('')
  const [shotCheck, setShotCheck] = useState<PhotoCheck | null>(null)
  const [checking, setChecking] = useState(false)
  const videoRef = useRef<HTMLVideoElement>(null)

  // punch location
  const [punchOnly, setPunchOnly] = useState(false)
  const [punchPoint, setPunchPoint] = useState('')
  const [calibrating, setCalibrating] = useState(false)
  const [calibrationInfo, setCalibrationInfo] = useState('')
  const calibrationRun = useRef(0)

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
            officialPhotoUrl: String(data.officialPhotoUrl ?? ''),
            officialPhotoPublicId: String(data.officialPhotoPublicId ?? ''),
            punchLocationOnly: data.punchLocationOnly === true,
            punchLat: typeof data.punchLat === 'number' ? data.punchLat : null,
            punchLng: typeof data.punchLng === 'number' ? data.punchLng : null,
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

  // Local preview of the chosen official photo
  useEffect(() => {
    if (!officialFile) {
      setOfficialPreview('')
      return
    }
    const objectUrl = URL.createObjectURL(officialFile)
    setOfficialPreview(objectUrl)
    return () => URL.revokeObjectURL(objectUrl)
  }, [officialFile])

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
  // PUNCH LOCATION ACTIONS
  // =========================================

  const resetPunchState = (user?: User) => {
    calibrationRun.current += 1 // ignore any GPS request still running
    setPunchOnly(user?.punchLocationOnly ?? false)
    setPunchPoint(
      user && user.punchLat !== null && user.punchLng !== null
        ? `${user.punchLat}, ${user.punchLng}`
        : '',
    )
    setCalibrating(false)
    setCalibrationInfo('')
  }

  const calibrate = async () => {
    const run = ++calibrationRun.current
    setCalibrating(true)
    setCalibrationInfo('Getting location...')

    try {
      const fix = await getCurrentFix()
      if (run !== calibrationRun.current) return

      if (fix.accuracy > MAX_CALIBRATION_ACCURACY_M) {
        setCalibrationInfo(
          `Not accurate enough (±${Math.round(fix.accuracy)} m). Use a phone with GPS on, or paste the coordinates.`,
        )
        return
      }

      setPunchPoint(`${fix.lat.toFixed(6)}, ${fix.lng.toFixed(6)}`)
      setCalibrationInfo(
        `Captured (±${Math.round(fix.accuracy)} m). Press Create/Update User to save.`,
      )
    } catch (locationError) {
      if (run !== calibrationRun.current) return
      setCalibrationInfo(
        locationError instanceof Error ? locationError.message : 'Could not get location.',
      )
    } finally {
      if (run === calibrationRun.current) setCalibrating(false)
    }
  }

  // =========================================
  // FORM ACTIONS
  // =========================================

  const resetPhotoState = () => {
    setPhotoFile(null)
    setConsent(false)
    setOfficialFile(null)
    setRemoveOfficial(false)
    setOfficialSource(null)
    setOfficialView(undefined)
    setCropFile(null)
    setShowPassword(false)
    closeCamera()
  }

  const handleOfficialChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    event.target.value = '' // lets the same file be chosen again
    if (!file) return

    if (!OFFICIAL_TYPES.includes(file.type)) {
      setError('Profile photo must be a JPG, PNG or WebP image.')
      return
    }

    if (file.size > OFFICIAL_MAX_MB * 1024 * 1024) {
      setError(`Profile photo must be smaller than ${OFFICIAL_MAX_MB} MB.`)
      return
    }

    setError('')
    setCropFile(file) // opens the crop window
  }

  const handleCropDone = (cropped: File, view: CropView) => {
    setOfficialSource(cropFile)
    setOfficialView(view)
    setOfficialFile(cropped)
    setRemoveOfficial(false)
    setCropFile(null)
  }

  const handleCropError = (message: string) => {
    setCropFile(null)
    setError(message)
  }

  const handleRemoveOfficial = () => {
    setOfficialFile(null)
    setOfficialSource(null)
    setOfficialView(undefined)
    setRemoveOfficial(true)
  }

  const openCreateForm = () => {
    setEditingUser(null)
    setName('')
    setUsername('')
    setPassword('')
    setRoles([])
    resetPhotoState()
    resetPunchState()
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
    resetPunchState(user)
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
    resetPunchState()
    setError('')
  }

  const handleLogout = () => {
    // Forget the saved "Remember me" login
    clearRememberedUser()
    window.location.href = '/'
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
      setError('Please take a face verification photo.')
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

    const point = parsePoint(punchPoint)

    if ((punchPoint.trim() && !point) || (punchOnly && !point)) {
      setError('Enter a valid punch location as "latitude, longitude".')
      return
    }

    setSaving(true)

    try {
      // Upload only after every check passed, so no photo is wasted on a rejected save.
      const uploaded = photoFile
        ? await uploadPhoto(photoFile, username.trim(), PROFILE_FOLDER, 'user')
        : null

      const official = officialFile
        ? await uploadPhoto(officialFile, username.trim(), OFFICIAL_FOLDER, 'official')
        : null

      const userData = {
        name: name.trim(),
        username: username.trim(),
        password: password,
        roles: roles,
        punchLocationOnly: punchOnly,
        punchLat: point?.lat ?? null,
        punchLng: point?.lng ?? null,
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
        ...(official
          ? {
              officialPhotoUrl: official.url,
              officialPhotoPublicId: official.publicId,
            }
          : removeOfficial
            ? { officialPhotoUrl: '', officialPhotoPublicId: '' }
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

  // While the pop-up is open: lock page scroll and close it with Escape
  useEffect(() => {
    if (!showForm) return
    const previous = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      document.body.style.overflow = previous
    }
  }, [showForm])

  useEffect(() => {
    if (!showForm || showCamera || cropFile || saving) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') closeForm()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
    // closeForm only resets state, so it is safe to leave out
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showForm, showCamera, cropFile, saving])

  const currentPhoto = photoPreview || (editingUser?.photoUrl ? optimizedUrl(editingUser.photoUrl, 400) : '')

  const currentOfficial =
    officialPreview ||
    (!removeOfficial && editingUser?.officialPhotoUrl
      ? optimizedUrl(editingUser.officialPhotoUrl, 400)
      : '')

  const allRolesSelected = availableRoles.every((role) => roles.includes(role))

  return (
    <div className="user-manager">
      <header className="user-manager-header">
        <div>
          <h1>User Manager</h1>
          <p>Manage users and their accounts</p>
        </div>

        <div className="um-header-actions">
          <button
            type="button"
            className="create-user-button"
            onClick={openCreateForm}
          >
            + Create User
          </button>

          <button
            type="button"
            className="um-logout-button"
            onClick={handleLogout}
          >
            <span className="um-logout-icon">↪</span>
            <span>Logout</span>
          </button>
        </div>
      </header>

      <main className="user-manager-content">

        {!showForm && error && <div className="form-error um-page-error">{error}</div>}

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
                        {user.officialPhotoUrl ? (
                          <img
                            className="um-avatar"
                            src={optimizedUrl(user.officialPhotoUrl, 120)}
                            alt={user.name}
                            loading="lazy"
                          />
                        ) : (
                          <span className="um-avatar um-avatar-empty" title="No profile photo yet">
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

      {/* CREATE / EDIT POP-UP */}
      {showForm && (
        <div className="um-modal-overlay">
          <div
            className="um-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="um-modal-title"
          >
            <header className="um-modal-header">
              <div>
                <h2 id="um-modal-title">{editingUser ? 'Edit User' : 'Create User'}</h2>
                <p>
                  {editingUser
                    ? `Update details for ${editingUser.name}.`
                    : 'Add a new user account.'}
                </p>
              </div>

              <button
                type="button"
                className="um-modal-close"
                onClick={closeForm}
                disabled={saving}
                aria-label="Close"
              >
                ×
              </button>
            </header>

            <form className="um-modal-form" onSubmit={handleSubmit}>
              <div className="um-modal-body">
                {/* LEFT: PHOTOS */}
                <aside className="um-side">
                  <section className="um-card um-card-center">
                    <h3>Profile Photo</h3>
                    <p className="um-hint">Passport size, 35 × 45 mm (optional)</p>

                    <div className="um-official-box">
                      {currentOfficial ? (
                        <img src={currentOfficial} alt="Official profile" />
                      ) : (
                        <span>{initialsOf(name)}</span>
                      )}
                    </div>

                    {officialSource && (
                      <button
                        type="button"
                        className="um-link"
                        onClick={() => setCropFile(officialSource)}
                        disabled={saving}
                      >
                        Adjust position
                      </button>
                    )}

                    <div className="um-button-row">
                      <label className="um-btn um-btn-outline">
                        {currentOfficial ? 'Change' : 'Upload photo'}
                        <input
                          type="file"
                          className="um-file-input"
                          accept={OFFICIAL_TYPES.join(',')}
                          onChange={handleOfficialChange}
                          disabled={saving}
                        />
                      </label>

                      {currentOfficial && (
                        <button
                          type="button"
                          className="um-btn um-btn-danger"
                          onClick={handleRemoveOfficial}
                          disabled={saving}
                        >
                          Remove
                        </button>
                      )}
                    </div>

                    <p className="um-hint">JPG, PNG or WebP, up to {OFFICIAL_MAX_MB} MB</p>
                  </section>

                  <section className="um-card um-card-center">
                    <h3>Face Verification</h3>
                    <p className="um-hint">
                      Used for punching {editingUser ? '' : '(required)'}
                    </p>

                    <div className="um-face-box">
                      {currentPhoto ? (
                        <img src={currentPhoto} alt="Face reference" />
                      ) : (
                        <span>No photo</span>
                      )}
                    </div>

                    <button
                      type="button"
                      className="um-btn um-btn-outline"
                      onClick={openCamera}
                      disabled={saving}
                    >
                      {currentPhoto ? 'Retake photo' : 'Take photo'}
                    </button>

                    <p className="um-hint">
                      Good light, one person, no cap, mask or sunglasses.
                    </p>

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
                  </section>
                </aside>

                {/* RIGHT: DETAILS */}
                <div className="um-main">
                  <section className="um-card">
                    <h3>Account Details</h3>

                    <div className="um-fields">
                      <div className="um-field um-field-wide">
                        <label htmlFor="um-name">Full name</label>
                        <input
                          id="um-name"
                          type="text"
                          placeholder="Enter name"
                          value={name}
                          onChange={(event) => setName(event.target.value)}
                        />
                      </div>

                      <div className="um-field">
                        <label htmlFor="um-username">Username</label>
                        <input
                          id="um-username"
                          type="text"
                          placeholder="Enter username"
                          autoComplete="off"
                          value={username}
                          onChange={(event) => setUsername(event.target.value)}
                        />
                      </div>

                      <div className="um-field">
                        <label htmlFor="um-password">Password</label>
                        <div className="um-password">
                          <input
                            id="um-password"
                            type={showPassword ? 'text' : 'password'}
                            placeholder="Enter password"
                            autoComplete="new-password"
                            value={password}
                            onChange={(event) => setPassword(event.target.value)}
                          />
                          <button type="button" onClick={() => setShowPassword(!showPassword)}>
                            {showPassword ? 'Hide' : 'Show'}
                          </button>
                        </div>
                      </div>
                    </div>
                  </section>

                  <section className="um-card">
                    <div className="um-card-head">
                      <h3>Roles</h3>
                      <button
                        type="button"
                        className="um-link"
                        onClick={() => setRoles(allRolesSelected ? [] : [...availableRoles])}
                      >
                        {allRolesSelected ? 'Clear all' : 'Select all'}
                      </button>
                    </div>

                    <div className="um-roles">
                      {availableRoles.map((role) => (
                        <label
                          className={roles.includes(role) ? 'um-role selected' : 'um-role'}
                          key={role}
                        >
                          <input
                            type="checkbox"
                            checked={roles.includes(role)}
                            onChange={() => handleRoleChange(role)}
                          />
                          <span>{role}</span>
                        </label>
                      ))}
                    </div>
                  </section>

                  <section className="um-card">
                    <h3>Punch Location</h3>

                    <label className="um-toggle">
                      <input
                        type="checkbox"
                        checked={punchOnly}
                        onChange={(event) => setPunchOnly(event.target.checked)}
                      />
                      <span>Allow punching only within {PUNCH_RADIUS_M} m of this point</span>
                    </label>

                    <div className="um-field">
                      <label htmlFor="um-punch-point">Central point (latitude, longitude)</label>
                      <input
                        id="um-punch-point"
                        type="text"
                        placeholder="latitude, longitude"
                        value={punchPoint}
                        onChange={(event) => {
                          setPunchPoint(event.target.value)
                          setCalibrationInfo('')
                        }}
                      />
                    </div>

                    <div className="um-button-row um-button-row-start">
                      <button
                        type="button"
                        className="um-btn um-btn-outline"
                        onClick={() => void calibrate()}
                        disabled={calibrating || saving}
                      >
                        {calibrating ? 'Locating...' : 'Use my current location'}
                      </button>

                      {parsePoint(punchPoint) && (
                        <a
                          className="um-link"
                          href={`https://www.google.com/maps?q=${encodeURIComponent(punchPoint)}`}
                          target="_blank"
                          rel="noreferrer"
                        >
                          View on Google Maps
                        </a>
                      )}
                    </div>

                    {calibrationInfo && (
                      <p className="um-hint" role="status">
                        {calibrationInfo}
                      </p>
                    )}
                  </section>
                </div>
              </div>

              <footer className="um-modal-footer">
                {error && (
                  <div className="um-modal-error" role="alert">
                    {error}
                  </div>
                )}

                <button
                  type="button"
                  className="cancel-button"
                  onClick={closeForm}
                  disabled={saving}
                >
                  Cancel
                </button>

                <button type="submit" className="save-button" disabled={saving}>
                  {saving ? 'Saving...' : editingUser ? 'Update User' : 'Create User'}
                </button>
              </footer>
            </form>
          </div>
        </div>
      )}

      {/* CROP WINDOW */}
      {cropFile && (
        <PhotoCropper
          file={cropFile}
          initialView={cropFile === officialSource ? officialView : undefined}
          onCancel={() => setCropFile(null)}
          onDone={handleCropDone}
          onError={handleCropError}
        />
      )}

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
    </div>
  )
}

export default UserManager