import * as faceapi from '@vladmandic/face-api'

// Model files must be copied to  public/models  (see setup notes).
const MODEL_URL = '/models'

// Lower = stricter. 0.45 strict, 0.5 balanced, 0.6 loose (more false accepts).
export const MATCH_THRESHOLD = 0.5

// Consecutive matching frames required before the face is accepted.
export const REQUIRED_MATCHES = 3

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

/** Face descriptor of the stored reference photo (Cloudinary URL). */
export const getReferenceDescriptor = async (
  photoUrl: string,
): Promise<Float32Array | null> => {
  const image = await faceapi.fetchImage(photoUrl)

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
export const getLiveDescriptor = async (
  video: HTMLVideoElement,
): Promise<LiveResult> => {
  const results = await faceapi
    .detectAllFaces(video, detectorOptions())
    .withFaceLandmarks()
    .withFaceDescriptors()

  if (results.length === 0) return { status: 'no-face' }
  if (results.length > 1) return { status: 'multiple-faces' }

  return { status: 'face', descriptor: results[0].descriptor }
}

export const faceDistance = (a: Float32Array, b: Float32Array) =>
  faceapi.euclideanDistance(a, b)