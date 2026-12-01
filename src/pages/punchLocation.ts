import {
  collection,
  getDocs,
  limit,
  query,
  where,
} from 'firebase/firestore'

import { db } from '../firebase'

/** Allowed distance from the calibrated location when "Current location only" is on. */
export const PUNCH_RADIUS_M = 500

/** A punch is refused if the device reports a worse accuracy than this (metres). */
export const MAX_PUNCH_ACCURACY_M = 200

/** Calibration (admin) needs a better fix than punching, so the saved point is reliable. */
export const MAX_CALIBRATION_ACCURACY_M = 100

export interface GeoFix {
  lat: number
  lng: number
  accuracy: number
}

/** Fresh GPS / network position (never a cached one). */
export const getCurrentFix = (): Promise<GeoFix> =>
  new Promise((resolve, reject) => {
    if (!navigator.geolocation) {
      reject(new Error('Location is not available in this browser.'))
      return
    }

    navigator.geolocation.getCurrentPosition(
      (position) =>
        resolve({
          lat: position.coords.latitude,
          lng: position.coords.longitude,
          accuracy: position.coords.accuracy,
        }),
      (error) => {
        if (error.code === error.PERMISSION_DENIED) {
          reject(
            new Error(
              'Location permission is blocked. Allow location access in the browser settings and try again.',
            ),
          )
        } else if (error.code === error.TIMEOUT) {
          reject(new Error('Could not get your location in time. Try again.'))
        } else {
          reject(new Error('Could not get your location. Turn on GPS and try again.'))
        }
      },
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 0 },
    )
  })

/** Distance between two points in metres (haversine). */
export const distanceMeters = (
  a: { lat: number; lng: number },
  b: { lat: number; lng: number },
) => {
  const R = 6371000
  const rad = (deg: number) => (deg * Math.PI) / 180

  const dLat = rad(b.lat - a.lat)
  const dLng = rad(b.lng - a.lng)

  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2

  return 2 * R * Math.asin(Math.sqrt(h))
}

export interface PunchCheck {
  allowed: boolean
  message: string
  /** Set only when the punch is refused for being outside the radius (metres). */
  distance?: number
}

/**
 * Used before Start / End / Resume Duty.
 * Users without "Current location only" are always allowed.
 */
export const checkPunchLocation = async (
  username: string,
): Promise<PunchCheck> => {
  const snap = await getDocs(
    query(
      collection(db, 'users'),
      where('username', '==', username),
      limit(1),
    ),
  )

  const data = snap.docs[0]?.data()

  if (!data || data.punchLocationOnly !== true) {
    return { allowed: true, message: '' }
  }

  if (
    typeof data.punchLat !== 'number' ||
    typeof data.punchLng !== 'number'
  ) {
    return {
      allowed: false,
      message:
        'Your punch location is not calibrated yet. Ask the admin to calibrate it in User Manager.',
    }
  }

  let fix: GeoFix

  try {
    fix = await getCurrentFix()
  } catch (error) {
    return {
      allowed: false,
      message:
        error instanceof Error ? error.message : 'Could not get your location.',
    }
  }

  if (fix.accuracy > MAX_PUNCH_ACCURACY_M) {
    return {
      allowed: false,
      message: `Your location is not accurate enough (±${Math.round(
        fix.accuracy,
      )} m). Turn on GPS or move near a window, then try again.`,
    }
  }

  const distance = distanceMeters(fix, {
    lat: data.punchLat,
    lng: data.punchLng,
  })

  if (distance > PUNCH_RADIUS_M) {
    return {
      allowed: false,
      distance: Math.round(distance),
      message: `You are about ${Math.round(
        distance,
      )} m away from your punch location. You must be within ${PUNCH_RADIUS_M} m to punch.`,
    }
  }

  return { allowed: true, message: '' }
}