import * as faceapi from '@vladmandic/face-api'

import {
  collection,
  getDocs,
  limit,
  query,
  where,
} from 'firebase/firestore'

import { db } from '../firebase'

// Model files must be copied to  public/models  (see setup notes).
const MODEL_URL = '/models'

// Lower = stricter. 0.45 strict, 0.5 balanced, 0.6 loose (more false accepts).
export const MATCH_THRESHOLD = 0.5

// Consecutive matching frames required before the face is accepted.
export const REQUIRED_MATCHES = 2

let modelsPromise: Promise<void> | null = null

export const loadFaceModels = () => {
  if (!modelsPromise) {
    modelsPromise = Promise.all([
      faceapi.nets.tinyFaceDetector.loadFromUri(MODEL_URL),
      faceapi.nets.faceLandmark68Net.loadFromUri(MODEL_URL),
      faceapi.nets.faceRecognitionNet.loadFromUri(MODEL_URL),
    ]).then(() => undefined)

    // allow a retry if loading failed
    modelsPromise.catch(() => {
      modelsPromise = null
    })
  }

  return modelsPromise
}

const detectorOptions = () =>
  new faceapi.TinyFaceDetectorOptions({
    inputSize: 416,
    scoreThreshold: 0.5,
  })

/** Downloads the photo; falls back to an <img> with CORS if fetch() is blocked. */
const loadImage = async (url: string): Promise<HTMLImageElement> => {
  try {
    return await faceapi.fetchImage(url)
  } catch (fetchError) {
    console.warn('fetchImage failed, trying <img> fallback:', fetchError)

    return new Promise((resolve, reject) => {
      const img = new Image()
      img.crossOrigin = 'anonymous'
      img.onload = () => resolve(img)
      img.onerror = () =>
        reject(new Error('Could not download the reference photo.'))
      img.src = url + (url.includes('?') ? '&' : '?') + 'fv=' + Date.now()
    })
  }
}

/** Face descriptor of the stored reference photo (Cloudinary URL). */
export const getReferenceDescriptor = async (
  photoUrl: string,
): Promise<Float32Array | null> => {
  const image = await loadImage(photoUrl)

  // Work on a smaller copy (max 640px): the detector is more reliable on it
  const scale = Math.min(1, 640 / Math.max(image.width, image.height))
  const canvas = document.createElement('canvas')
  canvas.width = Math.round(image.width * scale)
  canvas.height = Math.round(image.height * scale)
  canvas.getContext('2d')?.drawImage(image, 0, 0, canvas.width, canvas.height)

  // Try several detector sizes / thresholds until a face is found
  for (const inputSize of [416, 320, 512, 608, 224]) {
    for (const scoreThreshold of [0.5, 0.3]) {
      const result = await faceapi
        .detectSingleFace(
          canvas,
          new faceapi.TinyFaceDetectorOptions({ inputSize, scoreThreshold }),
        )
        .withFaceLandmarks()
        .withFaceDescriptor()

      if (result) return result.descriptor
    }
  }

  console.warn('Reference photo: no face found', photoUrl, canvas.width, canvas.height)
  return null
}

export type LiveResult =
  | { status: 'no-face' }
  | { status: 'multiple-faces' }
  | { status: 'face'; descriptor: Float32Array }

/** Face descriptor of the current camera frame. */
const liveOptions = () =>
  new faceapi.TinyFaceDetectorOptions({
    inputSize: 224, // smaller = much faster
    scoreThreshold: 0.5,
  })

export const getLiveDescriptor = async (
  video: HTMLVideoElement,
): Promise<LiveResult> => {
  const results = await faceapi
    .detectAllFaces(video, liveOptions())
    .withFaceLandmarks()
    .withFaceDescriptors()

  if (results.length === 0) return { status: 'no-face' }
  if (results.length > 1) return { status: 'multiple-faces' }

  return { status: 'face', descriptor: results[0].descriptor }
}

export const faceDistance = (a: Float32Array, b: Float32Array) =>
  faceapi.euclideanDistance(a, b)

/*
 * Reference descriptor cache: the photo is downloaded and analysed
 * only once per user per page load (kept in memory only, never saved).
 */
const referenceCache = new Map<string, Promise<Float32Array | string>>()

/** Resolves to the descriptor, or a string with the error message. */
export const getReferenceFor = (
  username: string,
): Promise<Float32Array | string> => {
  const cached = referenceCache.get(username)
  if (cached) return cached

  const promise = (async () => {
    const snap = await getDocs(
      query(
        collection(db, 'users'),
        where('username', '==', username),
        limit(1),
      ),
    )

    const photoUrl = String(snap.docs[0]?.data().photoUrl ?? '')

    if (!photoUrl) {
      return 'No reference photo is saved for your account. Ask the admin to add one in User Manager.'
    }

    await loadFaceModels()

    const descriptor = await getReferenceDescriptor(photoUrl)

    return (
      descriptor ??
      'No clear face was found in your reference photo. Ask the admin to retake it.'
    )
  })()

  referenceCache.set(username, promise)

  // do not keep failures / error messages cached, so "Try again" retries
  promise
    .then((value) => {
      if (typeof value === 'string') referenceCache.delete(username)
    })
    .catch(() => referenceCache.delete(username))

  return promise
}

/** Call early (e.g. when the home page opens) so Start Duty is instant. */
export const preloadFace = (username: string) => {
  void getReferenceFor(username).catch(() => undefined)
}