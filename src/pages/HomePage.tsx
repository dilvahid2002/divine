import './HomePage.css'

import { useEffect, useMemo, useState } from 'react'

import { useNavigate } from 'react-router-dom'

import {
  collection,
  doc,
  onSnapshot,
  query,
  setDoc,
  Timestamp,
  where,
} from 'firebase/firestore'

import { db } from '../firebase'

import { clearRememberedUser } from './authStorage'

import FaceVerifyModal from './FaceVerifyModal'

import ProfilePane from './ProfilePane'

import LoadingOverlay from './LoadingOverlay'

import {
  checkPunchLocation,
  PUNCH_RADIUS_M,
} from './punchLocation'

import { preloadFace } from './faceRecognition'

interface HomePageProps {
  user: {
    name: string
    username: string
    roles: string[]
  }
}

type DutyStatus =
  | 'Not Started'
  | 'Working'
  | 'Ended'

interface DailyDutyRecord {
  date: string
  startTime: Timestamp | null
  endTime: Timestamp | null
  branch: string
  totalWorkedSeconds?: number
  totalSessions?: number
}

interface DutySession {
  status: DutyStatus

  /*
   * IMPORTANT:
   * dutyDate is the date the current/last duty
   * session belongs to.
   *
   * It does NOT automatically change at midnight
   * while the employee is still working.
   */
  dutyDate: string

  branch: string

  currentSessionStartedAt?: Timestamp | null
  lastStartedAt?: Timestamp | null
  lastEndedAt?: Timestamp | null

  totalWorkedSeconds: number
  totalSessions: number

  dailySessions: Record<
    string,
    DailyDutyRecord
  >

  updatedAt?: Timestamp | null

  userName?: string
  username?: string
}

const dutyCollection = 'duty_sessions'

/* Never block the page longer than this (ms) if a loader fails to finish */
const INITIAL_LOAD_TIMEOUT_MS = 20000

const dutyBranches = [
  'Sulthan Bathery',
  'Kalpetta',
  'Kondotty',
]

const availableRoles = [
  'Sales',
  'Designer',
  'To Do List',
  'Cutting',
  'Printer',
  'Production',
  'Production Manager',
  'Sales Manager',
  'Accountant',
  'MD',
  'HR',
  'Price and Stock',
]

const departmentPaths: Record<string, string> = {
  Sales: '/departments/sales',
  Designer: '/departments/designer',
  'To Do List': '/departments/todo',
  Cutting: '/departments/cutting',
  Printer: '/departments/printer',
  Production: '/departments/production',
  'Production Manager': '/departments/production-manager',
  'Sales Manager': '/departments/sales-manager',
  Accountant: '/departments/accountant',
  MD: '/departments/md',
  HR: '/departments/hr',
  'Live Production': '/departments/live-production',
  'Price and Stock': '/departments/priceView',
}

/*
 * =========================================================
 * DATE HELPERS
 * =========================================================
 */

const getTodayDate = () => {
  const now = new Date()

  const year = now.getFullYear()

  const month = String(
    now.getMonth() + 1,
  ).padStart(2, '0')

  const day = String(
    now.getDate(),
  ).padStart(2, '0')

  return `${year}-${month}-${day}`
}

/*
 * =========================================================
 * PENDING WORK COUNTERS (Designer / Cutting / Printer)
 *
 * These mirror the "Pending" count logic of each
 * department page so the home badge matches what the
 * user sees after opening the department.
 * =========================================================
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type OrderData = Record<string, any>

type OrderSource = 'job_order' | 'measurement'

interface PendingUser {
  name: string
  username: string
}

const allItemsDone = (
  items: unknown,
  field: string,
  doneValues: string[],
): boolean => {
  if (!Array.isArray(items) || items.length === 0) {
    return false
  }

  return items.every((item) =>
    doneValues.includes(item?.[field]),
  )
}

/* DESIGNER: only MY assigned work (same as the Designer page default) */
const isDesignerPending = (
  data: OrderData,
  source: OrderSource,
  me: PendingUser,
): boolean => {
  const office = data.officeInfo ?? {}

  if (office.designJob !== true) return false

  const designStatus = data.statuses?.design

  if (designStatus === 'Finished') return false

  if (source === 'measurement') {
    // Measurement design work starts after quotation confirmation
    if (data.quotation?.status !== 'Confirmed') return false

    // The Designer page does not count these as pending
    if (designStatus === 'In Progress') return false
  }

  const assignedToMe = office.designerUsername
    ? office.designerUsername === me.username
    : !!office.designer && office.designer === me.name

  if (!assignedToMe) return false

  return !allItemsDone(data.items, 'designStatus', [
    'finished',
    'na',
  ])
}

/* CUTTING: only MY assigned work (same as the Cutting page default) */
const isCuttingPending = (
  data: OrderData,
  source: OrderSource,
  me: PendingUser,
): boolean => {
  const office = data.officeInfo ?? {}

  if (office.cuttingJob !== true) return false

  if (
    source === 'measurement' &&
    data.quotation?.status !== 'Confirmed'
  ) {
    return false
  }

  // Design must be finished before cutting can start
  if (
    office.designJob === true &&
    data.statuses?.design !== 'Finished'
  ) {
    return false
  }

  if (data.statuses?.cutting === 'Finished') return false

  const assignedToMe =
    office.cuttingUsername && me.username
      ? office.cuttingUsername === me.username
      : Boolean(office.cutting) && office.cutting === me.name

  if (!assignedToMe) return false

  return !allItemsDone(data.items, 'cuttingStatus', [
    'finished',
    'na',
  ])
}

/* PRINTER: all print work (the Printer page is not per-user) */
const isPrinterPending = (data: OrderData): boolean => {
  const office = data.officeInfo ?? {}

  if (office.printJob !== true) return false

  // Design must be finished before printing can start
  if (
    office.designJob === true &&
    data.statuses?.design !== 'Finished'
  ) {
    return false
  }

  if (data.statuses?.print === 'Finished') return false

  return !allItemsDone(data.items, 'printStatus', [
    'printed',
    'na',
  ])
}

/*
 * =========================================================
 * FORMAT TIME
 * =========================================================
 */

const formatDuration = (seconds: number) => {
  const safe = Math.max(0, Math.floor(seconds || 0))

  const hours = String(Math.floor(safe / 3600)).padStart(2, '0')
  const minutes = String(Math.floor((safe % 3600) / 60)).padStart(2, '0')
  const secondsPart = String(safe % 60).padStart(2, '0')

  return `${hours}:${minutes}:${secondsPart}`
}

/*
 * =========================================================
 * WORKED TIMER
 *
 * Owns the 1-second tick, so ONLY this small text re-renders
 * every second instead of the whole page (department grid,
 * buttons, header...). Works across midnight because it uses
 * the session start timestamp, not the calendar date.
 * =========================================================
 */

function WorkedTimer({
  storedSeconds,
  startedAt,
  active,
}: {
  storedSeconds: number
  startedAt: Timestamp | null | undefined
  active: boolean
}) {
  const [, setTick] = useState(0)

  useEffect(() => {
    if (!active) return

    const intervalId = window.setInterval(() => {
      setTick((tick) => tick + 1)
    }, 1000)

    return () => window.clearInterval(intervalId)
  }, [active])

  const running =
    active && startedAt
      ? Math.max(
          0,
          Math.floor((Date.now() - startedAt.toMillis()) / 1000),
        )
      : 0

  return <>{formatDuration(Number(storedSeconds || 0) + running)}</>
}

/*
 * =========================================================
 * COMPONENT
 * =========================================================
 */

function HomePage({
  user,
}: HomePageProps) {
  const navigate = useNavigate()

  /*
   * =========================================================
   * TODAY'S CALENDAR DATE
   * =========================================================
   */

  const [todayDate, setTodayDate] =
    useState(getTodayDate())

  /*
   * =========================================================
   * DUTY STATE
   * =========================================================
   */

  const [duty, setDuty] =
    useState<DutySession>({
      status: 'Not Started',

      dutyDate: todayDate,

      branch: '',

      currentSessionStartedAt:
        null,

      lastStartedAt: null,

      lastEndedAt: null,

      totalWorkedSeconds: 0,

      totalSessions: 0,

      dailySessions: {},
    })

  const [dutyLoading, setDutyLoading] =
    useState(true)

  const [dutyBusy, setDutyBusy] =
    useState(false)

  const [dutyMessage, setDutyMessage] =
    useState('')

  /*
   * =========================================================
   * STARTUP LOADER FLAGS
   *
   * One flag per startup loader. The loading overlay stays
   * up until ALL of them are ready (or the safety timeout
   * fires).
   * =========================================================
   */

  const [todosReady, setTodosReady] =
    useState(false)

  const [departmentReady, setDepartmentReady] =
    useState(false)

  const [faceReady, setFaceReady] =
    useState(false)

  /*
   * Latches to true once, so the startup overlay never
   * re-appears later (e.g. when the date changes at midnight
   * and dutyLoading flips back to true).
   */
  const [initialLoadDone, setInitialLoadDone] =
    useState(false)

  /* which duty action is waiting for face verification */
  const [faceAction, setFaceAction] =
    useState<'start' | 'end' | 'resume' | null>(null)

  /* distance in metres when a punch is refused for being too far (null = no popup) */
  const [farDistance, setFarDistance] =
    useState<number | null>(null)

  /*
   * Load face models + reference photo in the background.
   * faceReady becomes true when preloadFace finishes
   * (or fails), so the overlay can wait for it.
   *
   * NOTE: preloadFace should return a Promise that resolves
   * when the models and reference photo are loaded.
   */
  useEffect(() => {
    let cancelled = false

    setFaceReady(false)

    Promise.resolve(preloadFace(user.username))
      .catch((error) => {
        console.error('Face preload failed:', error)
      })
      .finally(() => {
        if (!cancelled) setFaceReady(true)
      })

    return () => {
      cancelled = true
    }
  }, [user.username])

  const [selectedBranch, setSelectedBranch] =
    useState('')

  const [
    showBranchDropdown,
    setShowBranchDropdown,
  ] = useState(false)

  /*
   * Number of PENDING tasks assigned to the logged-in user
   * (shown as a red badge on the "To Do List" card)
   */
  const [pendingTodoCount, setPendingTodoCount] =
    useState(0)

  /*
   * Pending counts for Designer / Cutting / Printer
   * e.g. { Designer: 3, Cutting: 1, Printer: 7 }
   */
  const [departmentPending, setDepartmentPending] =
    useState<Record<string, number>>({})

  /*
   * =========================================================
   * FIRESTORE DUTY DOCUMENT
   *
   * duty_sessions/{username}
   * =========================================================
   */

  const dutyRef = useMemo(
    () =>
      doc(
        db,
        dutyCollection,
        user.username
          .trim()
          .toLowerCase(),
      ),
    [user.username],
  )

  /*
   * =========================================================
   * LIVE PENDING TASK COUNT
   *
   * Listens to todos assigned to this user and counts the
   * ones that are not finished.
   *
   * todosReady becomes true on the first snapshot (or error).
   * =========================================================
   */

  useEffect(() => {
    setTodosReady(false)

    const todosQuery = query(
      collection(db, 'todos'),
      where(
        'assignedTo.username',
        '==',
        user.username,
      ),
    )

    const unsubscribe = onSnapshot(
      todosQuery,

      (snapshot) => {
        const pending =
          snapshot.docs.filter(
            (todoDoc) =>
              !todoDoc.data().finished,
          ).length

        setPendingTodoCount(pending)
        setTodosReady(true)
      },

      (error) => {
        console.error(
          'Unable to load pending tasks:',
          error,
        )

        setPendingTodoCount(0)
        setTodosReady(true)
      },
    )

    return unsubscribe
  }, [user.username])

  /*
   * =========================================================
   * LIVE PENDING COUNTS: DESIGNER / CUTTING / PRINTER
   *
   * Listens to job_orders + measurements and counts the
   * pending work for the departments this user has.
   * Only subscribes if the user has at least one of
   * these roles.
   *
   * departmentReady becomes true once BOTH collections have
   * delivered their first snapshot (or errored). Users with
   * none of these roles have nothing to wait for.
   * =========================================================
   */

  const userRolesKey = (user?.roles ?? [])
    .map((role) => role.trim().toLowerCase())
    .sort()
    .join('|')

  useEffect(() => {
    const roles = userRolesKey ? userRolesKey.split('|') : []

    const wantsDesigner = roles.includes('designer')
    const wantsCutting = roles.includes('cutting')
    const wantsPrinter = roles.includes('printer')

    if (!wantsDesigner && !wantsCutting && !wantsPrinter) {
      setDepartmentPending({})
      setDepartmentReady(true)
      return
    }

    setDepartmentReady(false)

    const me: PendingUser = {
      name: user.name,
      username: user.username,
    }

    let jobOrders: OrderData[] = []
    let measurements: OrderData[] = []

    let jobOrdersLoaded = false
    let measurementsLoaded = false

    const markLoaded = () => {
      if (jobOrdersLoaded && measurementsLoaded) {
        setDepartmentReady(true)
      }
    }

    const count = (
      test: (data: OrderData, source: OrderSource) => boolean,
    ) =>
      jobOrders.filter((data) => test(data, 'job_order'))
        .length +
      measurements.filter((data) =>
        test(data, 'measurement'),
      ).length

    const recalculate = () => {
      const next: Record<string, number> = {}

      if (wantsDesigner) {
        next['Designer'] = count((data, source) =>
          isDesignerPending(data, source, me),
        )
      }

      if (wantsCutting) {
        next['Cutting'] = count((data, source) =>
          isCuttingPending(data, source, me),
        )
      }

      if (wantsPrinter) {
        next['Printer'] = count((data) =>
          isPrinterPending(data),
        )
      }

      /* keep the old object when nothing changed -> no re-render */
      setDepartmentPending((previous) => {
        const keys = Object.keys(next)

        const same =
          keys.length === Object.keys(previous).length &&
          keys.every((key) => previous[key] === next[key])

        return same ? previous : next
      })
    }

    /*
     * After the first load, job_orders / measurements can change
     * many times a second. Batch them into one recalculation per
     * 400 ms so the main thread stays free for clicks and hover.
     */
    let recalcTimer: number | undefined

    const scheduleRecalculate = () => {
      if (recalcTimer !== undefined) return

      recalcTimer = window.setTimeout(() => {
        recalcTimer = undefined
        recalculate()
      }, 400)
    }

    const unsubscribeJobOrders = onSnapshot(
      collection(db, 'job_orders'),

      (snapshot) => {
        jobOrders = snapshot.docs.map((document) =>
          document.data(),
        )

        if (!jobOrdersLoaded) {
          jobOrdersLoaded = true
          recalculate()
          markLoaded()
        } else {
          scheduleRecalculate()
        }
      },

      (error) => {
        console.error(
          'Unable to load job order counts:',
          error,
        )
        jobOrders = []
        jobOrdersLoaded = true
        recalculate()
        markLoaded()
      },
    )

    const unsubscribeMeasurements = onSnapshot(
      collection(db, 'measurements'),

      (snapshot) => {
        measurements = snapshot.docs.map((document) =>
          document.data(),
        )

        if (!measurementsLoaded) {
          measurementsLoaded = true
          recalculate()
          markLoaded()
        } else {
          scheduleRecalculate()
        }
      },

      (error) => {
        console.error(
          'Unable to load measurement counts:',
          error,
        )
        measurements = []
        measurementsLoaded = true
        recalculate()
        markLoaded()
      },
    )

    return () => {
      unsubscribeJobOrders()
      unsubscribeMeasurements()

      if (recalcTimer !== undefined) {
        window.clearTimeout(recalcTimer)
      }
    }
  }, [userRolesKey, user.name, user.username])

  /*
   * =========================================================
   * STARTUP OVERLAY CONTROL
   *
   * allReady = every startup loader has finished.
   *
   * initialLoadDone only ever flips to true, so the overlay
   * does not come back when dutyLoading toggles again
   * (for example at midnight).
   * =========================================================
   */

  const allReady =
    !dutyLoading &&
    todosReady &&
    departmentReady &&
    faceReady

  useEffect(() => {
    if (allReady) setInitialLoadDone(true)
  }, [allReady])

  /* Safety net: never block the page forever if a loader fails */
  useEffect(() => {
    const timeoutId = window.setTimeout(() => {
      setInitialLoadDone(true)
    }, INITIAL_LOAD_TIMEOUT_MS)

    return () => window.clearTimeout(timeoutId)
  }, [])

  /*
   * =========================================================
   * KEEP CALENDAR DATE UPDATED
   *
   * Checks once per minute.
   *
   * IMPORTANT:
   * This only changes todayDate.
   * It does NOT automatically end or reset
   * an active duty session.
   * =========================================================
   */

  useEffect(() => {
    const intervalId =
      window.setInterval(() => {
        const currentDate =
          getTodayDate()

        setTodayDate(
          (previousDate) =>
            previousDate ===
            currentDate
              ? previousDate
              : currentDate,
        )
      }, 60 * 1000)

    return () => {
      window.clearInterval(
        intervalId,
      )
    }
  }, [])

  /*
   * =========================================================
   * LOAD DUTY FROM FIRESTORE
   *
   * IMPORTANT OVERNIGHT LOGIC:
   *
   * If:
   *
   * Monday 10 PM = started
   * Tuesday 1 AM = still working
   *
   * Firestore still has:
   *
   * status = Working
   * dutyDate = Monday
   * currentSessionStartedAt = Monday 10 PM
   *
   * We therefore DO NOT require:
   *
   * dutyDate === todayDate
   *
   * to decide whether the employee is working.
   * =========================================================
   */

  useEffect(() => {
    setDutyLoading(true)
    setDutyMessage('')

    const unsubscribe =
      onSnapshot(
        dutyRef,

        (snapshot) => {
          const today = todayDate

          /*
           * =================================================
           * NO FIRESTORE DOCUMENT
           * =================================================
           */

          if (!snapshot.exists()) {
            setDuty({
              status: 'Not Started',

              dutyDate: today,

              branch: '',

              currentSessionStartedAt:
                null,

              lastStartedAt: null,

              lastEndedAt: null,

              totalWorkedSeconds: 0,

              totalSessions: 0,

              dailySessions: {},

              userName: user.name,

              username:
                user.username,
            })

            setSelectedBranch('')

            setShowBranchDropdown(false)

            setDutyLoading(false)

            return
          }

          const data =
            snapshot.data() as Partial<DutySession>

          /*
           * =================================================
           * DAILY HISTORY
           * =================================================
           */

          const dailySessions =
            data.dailySessions &&
            typeof data.dailySessions ===
              'object'
              ? data.dailySessions
              : {}

          /*
           * =================================================
           * DETERMINE WHETHER THERE IS AN ACTIVE SESSION
           *
           * DO NOT COMPARE dutyDate WITH today.
           *
           * This is what allows overnight duty.
           * =================================================
           */

          const isWorking =
            data.status === 'Working' &&
            !!data.currentSessionStartedAt

          /*
           * =================================================
           * ACTIVE DUTY DATE
           *
           * If employee is currently working, use the
           * original dutyDate.
           *
           * Example:
           *
           * Monday 22:00
           * dutyDate = Monday
           *
           * Tuesday 00:30
           * dutyDate STILL = Monday
           * =================================================
           */

          const activeDutyDate =
            isWorking &&
            data.dutyDate
              ? data.dutyDate
              : today

          void activeDutyDate

          /*
           * =================================================
           * GET TODAY'S RECORD
           * =================================================
           */

          const todayRecord =
            dailySessions[today]

          /*
           * =================================================
           * GET ACTIVE DUTY RECORD
           *
           * During an overnight session this will point
           * to Monday's record while today is Tuesday.
           * =================================================
           */

          const activeRecord =
            data.dutyDate
              ? dailySessions[
                  data.dutyDate
                ]
              : undefined

          /*
           * =================================================
           * BACKWARD COMPATIBILITY
           *
           * Supports the old single-day document format.
           * =================================================
           */

          const legacyTodayRecord =
            !todayRecord &&
            data.dutyDate === today
              ? {
                  date: today,

                  startTime:
                    data.lastStartedAt ||
                    null,

                  endTime:
                    data.lastEndedAt ||
                    null,

                  branch:
                    data.branch || '',

                  totalWorkedSeconds:
                    Number(
                      data.totalWorkedSeconds ||
                        0,
                    ),

                  totalSessions:
                    Number(
                      data.totalSessions ||
                        0,
                    ),
                }
              : undefined

          /*
           * =================================================
           * OVERNIGHT LEGACY / ACTIVE RECORD
           * =================================================
           */

          const legacyActiveRecord =
            !activeRecord &&
            isWorking &&
            data.dutyDate
              ? {
                  date:
                    data.dutyDate,

                  startTime:
                    data.lastStartedAt ||
                    data.currentSessionStartedAt ||
                    null,

                  endTime: null,

                  branch:
                    data.branch || '',

                  totalWorkedSeconds:
                    Number(
                      data.totalWorkedSeconds ||
                        0,
                    ),

                  totalSessions:
                    Number(
                      data.totalSessions ||
                        1,
                    ),
                }
              : undefined

          /*
           * =================================================
           * CHOOSE THE RECORD
           *
           * If working, prioritize the active duty record.
           * Otherwise look for today's record.
           * =================================================
           */

          const record =
            isWorking
              ? activeRecord ||
                legacyActiveRecord
              : todayRecord ||
                legacyTodayRecord

          /*
           * =================================================
           * ACTIVE WORKING DUTY
           * =================================================
           */

          if (isWorking) {
            const workingRecord =
              record

            /*
             * Even if there is no dailySessions entry,
             * the top-level Firestore data still tells us
             * that the employee is actively working.
             */

            const branch =
              workingRecord?.branch ||
              data.branch ||
              ''

            const workedSeconds =
              Number(
                workingRecord?.totalWorkedSeconds ??
                  data.totalWorkedSeconds ??
                  0,
              )

            const totalSessions =
              Number(
                workingRecord?.totalSessions ??
                  data.totalSessions ??
                  1,
              )

            setDuty({
              status: 'Working',

              /*
               * KEEP ORIGINAL DUTY DATE.
               *
               * This can be yesterday if the employee
               * is working after midnight.
               */
              dutyDate:
                data.dutyDate ||
                today,

              branch,

              currentSessionStartedAt:
                data.currentSessionStartedAt ||
                null,

              lastStartedAt:
                workingRecord?.startTime ||
                data.lastStartedAt ||
                data.currentSessionStartedAt ||
                null,

              lastEndedAt:
                data.lastEndedAt ||
                null,

              totalWorkedSeconds:
                workedSeconds,

              totalSessions:
                totalSessions,

              dailySessions,

              updatedAt:
                data.updatedAt ||
                null,

              userName:
                data.userName ||
                user.name,

              username:
                data.username ||
                user.username,
            })

            setSelectedBranch(branch)

            /*
             * IMPORTANT:
             * Do NOT reset branch dropdown merely because
             * the calendar date changed while working.
             */

            setDutyLoading(false)

            return
          }

          /*
           * =================================================
           * NO ACTIVE SESSION
           * =================================================
           *
           * Now we only care about TODAY.
           *
           * If there is no record for today, this is a new
           * duty day and Start Duty becomes available.
           * =================================================
           */

          if (!todayRecord && !legacyTodayRecord) {
            setDuty({
              status: 'Not Started',

              dutyDate: today,

              branch: '',

              currentSessionStartedAt:
                null,

              lastStartedAt: null,

              lastEndedAt: null,

              totalWorkedSeconds: 0,

              totalSessions: 0,

              dailySessions,

              userName:
                data.userName ||
                user.name,

              username:
                data.username ||
                user.username,

              updatedAt:
                data.updatedAt ||
                null,
            })

            setSelectedBranch('')

            setShowBranchDropdown(false)

            setDutyLoading(false)

            return
          }

          /*
           * =================================================
           * TODAY HAS A RECORD
           * =================================================
           */

          const todayDuty =
            todayRecord ||
            legacyTodayRecord

          if (!todayDuty) {
            setDuty({
              status: 'Not Started',

              dutyDate: today,

              branch: '',

              currentSessionStartedAt:
                null,

              lastStartedAt: null,

              lastEndedAt: null,

              totalWorkedSeconds: 0,

              totalSessions: 0,

              dailySessions,
            })

            setSelectedBranch('')

            setDutyLoading(false)

            return
          }

          /*
           * =================================================
           * DETERMINE TODAY'S STATUS
           * =================================================
           */

          const status: DutyStatus =
            todayDuty.endTime
              ? 'Ended'
              : todayDuty.startTime
                ? 'Not Started'
                : 'Not Started'

          /*
           * =================================================
           * IMPORTANT:
           *
           * A historical Ended record should not become
           * the active status on a new date.
           *
           * We are already inside today's record here,
           * so this is safe.
           * =================================================
           */

          setDuty({
            status,

            dutyDate: today,

            branch:
              todayDuty.branch || '',

            currentSessionStartedAt:
              null,

            lastStartedAt:
              todayDuty.startTime ||
              data.lastStartedAt ||
              null,

            lastEndedAt:
              todayDuty.endTime ||
              data.lastEndedAt ||
              null,

            totalWorkedSeconds:
              Number(
                todayDuty.totalWorkedSeconds ||
                  0,
              ),

            totalSessions:
              Number(
                todayDuty.totalSessions ||
                  0,
              ),

            dailySessions,

            updatedAt:
              data.updatedAt ||
              null,

            userName:
              data.userName ||
              user.name,

            username:
              data.username ||
              user.username,
          })

          setSelectedBranch(
            todayDuty.branch || '',
          )

          setDutyLoading(false)
        },

        (firebaseError) => {
          console.error(
            'Load duty status failed:',
            firebaseError,
          )

          setDutyLoading(false)

          setDutyMessage(
            'Unable to load duty status.',
          )
        },
      )

    return unsubscribe
  }, [
    dutyRef,
    todayDate,
    user.name,
    user.username,
  ])

  /*
   * =========================================================
   * START DUTY
   * =========================================================
   */

  const runStartDuty =
    async () => {
      if (dutyBusy) return

      const today =
        getTodayDate()

      /*
       * NEVER allow Start Duty while an active session
       * exists, even if that session started yesterday.
       */
      if (
        duty.status === 'Working'
      ) {
        setDutyMessage(
          'You already have an active duty session.',
        )

        return
      }

      /*
       * Ended today's duty can only be resumed.
       */
      if (
        duty.status === 'Ended'
      ) {
        setDutyMessage(
          "Today's duty has already ended. Use 'Resume Duty' to continue today's duty.",
        )

        return
      }

      /*
       * Branch required.
       */
      if (!selectedBranch) {
        setShowBranchDropdown(true)

        setDutyMessage(
          'Please select a branch before starting duty.',
        )

        return
      }

      setDutyBusy(true)
      setDutyMessage('')

      try {
        const now =
          Timestamp.now()

        const existingDailySessions =
          duty.dailySessions || {}

        /*
         * =================================================
         * DO NOT OVERWRITE TODAY'S RECORD
         * =================================================
         */

        if (
          existingDailySessions[
            today
          ]
        ) {
          setDutyMessage(
            "Today's duty record already exists. Use 'Resume Duty' if it has ended.",
          )

          return
        }

        const dailyRecord: DailyDutyRecord =
          {
            date: today,

            startTime: now,

            endTime: null,

            branch:
              selectedBranch,

            totalWorkedSeconds: 0,

            totalSessions: 1,
          }

        const dailySessions = {
          ...existingDailySessions,

          [today]:
            dailyRecord,
        }

        /*
         * =================================================
         * WRITE NEW DUTY
         * =================================================
         */

        await setDoc(
          dutyRef,
          {
            status: 'Working',

            /*
             * This is the date the duty was started.
             */
            dutyDate: today,

            branch:
              selectedBranch,

            currentSessionStartedAt:
              now,

            lastStartedAt: now,

            lastEndedAt: null,

            totalWorkedSeconds: 0,

            totalSessions: 1,

            dailySessions,

            userName: user.name,

            username:
              user.username,

            updatedAt: now,
          },
          {
            merge: true,
          },
        )

        setShowBranchDropdown(false)

        setDutyMessage(
          `Duty started at ${selectedBranch}.`,
        )
      } catch (error) {
        console.error(
          'Start duty failed:',
          error,
        )

        setDutyMessage(
          'Could not start duty. Please try again.',
        )
      } finally {
        setDutyBusy(false)
      }
    }

  /*
   * =========================================================
   * END DUTY
   *
   * IMPORTANT OVERNIGHT FIX:
   *
   * We DO NOT use getTodayDate() as the dailySessions key.
   *
   * Instead we use duty.dutyDate.
   *
   * Example:
   *
   * Started Monday 22:00
   * Ended Tuesday 01:00
   *
   * The record updated is:
   *
   * dailySessions["Monday"]
   *
   * NOT:
   *
   * dailySessions["Tuesday"]
   * =========================================================
   */

  const runEndDuty =
    async () => {
      if (
        dutyBusy ||
        duty.status !== 'Working'
      ) {
        return
      }

      /*
       * IMPORTANT:
       * This is the original date on which the duty
       * was started.
       */
      const dutyDate =
        duty.dutyDate

      if (!dutyDate) {
        setDutyMessage(
          'Duty date could not be determined. Please refresh and try again.',
        )

        return
      }

      setDutyBusy(true)
      setDutyMessage('')

      try {
        const now =
          Timestamp.now()

        /*
         * =================================================
         * FIND THE ORIGINAL DUTY RECORD
         * =================================================
         */

        const existingDailySessions =
          duty.dailySessions || {}

        const currentRecord =
          existingDailySessions[
            dutyDate
          ]

        /*
         * =================================================
         * FALLBACK
         *
         * In case an older document doesn't contain the
         * dailySessions entry, we can still construct it
         * from the top-level data.
         * =================================================
         */

        const fallbackRecord: DailyDutyRecord =
          {
            date: dutyDate,

            startTime:
              duty.lastStartedAt ||
              duty.currentSessionStartedAt ||
              now,

            endTime: null,

            branch:
              duty.branch ||
              selectedBranch ||
              '',

            totalWorkedSeconds:
              Number(
                duty.totalWorkedSeconds ||
                  0,
              ),

            totalSessions:
              Number(
                duty.totalSessions ||
                  1,
              ),
          }

        const record =
          currentRecord ||
          fallbackRecord

        /*
         * =================================================
         * CURRENT SESSION START
         * =================================================
         */

        const started =
          duty.currentSessionStartedAt
            ?.toMillis() ??
          record.startTime?.toMillis() ??
          now.toMillis()

        /*
         * =================================================
         * CURRENT SESSION DURATION
         *
         * This works even if:
         *
         * started = Monday 22:00
         * now     = Tuesday 01:00
         *
         * Difference = 3 hours
         * =================================================
         */

        const sessionSeconds =
          Math.max(
            0,
            Math.floor(
              (
                now.toMillis() -
                started
              ) / 1000,
            ),
          )

        /*
         * =================================================
         * PREVIOUSLY COMPLETED WORK
         * =================================================
         */

        const previousWorkedSeconds =
          Number(
            record.totalWorkedSeconds ||
              duty.totalWorkedSeconds ||
              0,
          )

        /*
         * =================================================
         * NEW TOTAL
         * =================================================
         */

        const newTotalWorkedSeconds =
          previousWorkedSeconds +
          sessionSeconds

        /*
         * =================================================
         * SESSION COUNT
         * =================================================
         */

        const existingSessions =
          Number(
            record.totalSessions ||
              duty.totalSessions ||
              1,
          )

        /*
         * =================================================
         * UPDATE ORIGINAL DAY RECORD
         * =================================================
         */

        const updatedDailyRecord: DailyDutyRecord =
          {
            ...record,

            date: dutyDate,

            branch:
              record.branch ||
              duty.branch ||
              selectedBranch ||
              '',

            /*
             * Keep original first start time.
             */
            startTime:
              record.startTime ||
              duty.lastStartedAt ||
              duty.currentSessionStartedAt ||
              null,

            /*
             * End timestamp can be on the NEXT day.
             */
            endTime: now,

            totalWorkedSeconds:
              newTotalWorkedSeconds,

            totalSessions:
              existingSessions,
          }

        const dailySessions = {
          ...existingDailySessions,

          /*
           * CRITICAL:
           *
           * Use dutyDate, not today.
           */
          [dutyDate]:
            updatedDailyRecord,
        }

        /*
         * =================================================
         * SAVE
         * =================================================
         */

        await setDoc(
          dutyRef,
          {
            /*
             * Duty is now ended.
             */
            status: 'Ended',

            /*
             * Keep the original duty date.
             *
             * This allows the attendance record to remain
             * attached to the day the duty started.
             */
            dutyDate,

            branch:
              updatedDailyRecord.branch,

            currentSessionStartedAt:
              null,

            lastStartedAt:
              updatedDailyRecord.startTime,

            lastEndedAt:
              now,

            totalWorkedSeconds:
              newTotalWorkedSeconds,

            totalSessions:
              updatedDailyRecord.totalSessions,

            dailySessions,

            userName: user.name,

            username:
              user.username,

            updatedAt: now,
          },
          {
            merge: true,
          },
        )

        /*
         * =================================================
         * MESSAGE
         * =================================================
         */

        setDutyMessage(
          `Duty ended. Total worked time for ${dutyDate}: ${formatDuration(
            newTotalWorkedSeconds,
          )}.`,
        )
      } catch (error) {
        console.error(
          'End duty failed:',
          error,
        )

        setDutyMessage(
          'Could not end duty. Please try again.',
        )
      } finally {
        setDutyBusy(false)
      }
    }

  /*
   * =========================================================
   * RESUME DUTY
   * =========================================================
   *
   * Resume is allowed only when:
   *
   * 1. Today's duty has ended
   * 2. dutyDate === today's date
   *
   * Therefore:
   *
   * Monday 10 PM → Tuesday 1 AM
   *
   * After ending at Tuesday 1 AM:
   *
   * Monday record = Ended
   * Tuesday = new day
   *
   * Resume will NOT appear as an active option for
   * Monday's session.
   *
   * Tuesday can start a fresh duty.
   * =========================================================
   */

  const runResumeDuty =
    async () => {
      if (
        dutyBusy ||
        duty.status !== 'Ended'
      ) {
        return
      }

      const today =
        getTodayDate()

      /*
       * Resume only today's ended duty.
       */

      if (
        duty.dutyDate !== today
      ) {
        setDutyMessage(
          "The previous duty belongs to an earlier date. Please start today's duty.",
        )

        return
      }

      const currentRecord =
        duty.dailySessions?.[
          today
        ]

      if (!currentRecord) {
        setDutyMessage(
          "Today's duty record was not found. Please refresh and try again.",
        )

        return
      }

      /*
       * Branch should normally already exist.
       */

      if (
        !currentRecord.branch &&
        !selectedBranch
      ) {
        setShowBranchDropdown(true)

        setDutyMessage(
          'Please select a branch before resuming duty.',
        )

        return
      }

      setDutyBusy(true)
      setDutyMessage('')

      try {
        const now =
          Timestamp.now()

        /*
         * =================================================
         * PRESERVE PREVIOUSLY COMPLETED TIME
         * =================================================
         */

        const previousWorkedSeconds =
          Number(
            currentRecord.totalWorkedSeconds ||
              duty.totalWorkedSeconds ||
              0,
          )

        /*
         * =================================================
         * INCREMENT SESSION COUNT
         * =================================================
         */

        const previousSessions =
          Number(
            currentRecord.totalSessions ||
              duty.totalSessions ||
              0,
          )

        const dailyRecord: DailyDutyRecord =
          {
            ...currentRecord,

            date: today,

            startTime:
              currentRecord.startTime,

            branch:
              currentRecord.branch ||
              selectedBranch,

            /*
             * Clear previous end because the new session
             * is active.
             */
            endTime: null,

            totalWorkedSeconds:
              previousWorkedSeconds,

            totalSessions:
              previousSessions + 1,
          }

        const dailySessions = {
          ...(duty.dailySessions ||
            {}),

          [today]:
            dailyRecord,
        }

        /*
         * =================================================
         * SAVE RESUMED DUTY
         * =================================================
         */

        await setDoc(
          dutyRef,
          {
            status: 'Working',

            dutyDate: today,

            branch:
              dailyRecord.branch,

            currentSessionStartedAt:
              now,

            lastStartedAt: now,

            /*
             * Previous session end time is no longer the
             * active end time.
             */
            lastEndedAt:
              currentRecord.endTime ||
              null,

            totalWorkedSeconds:
              previousWorkedSeconds,

            totalSessions:
              dailyRecord.totalSessions,

            dailySessions,

            userName: user.name,

            username:
              user.username,

            updatedAt: now,
          },
          {
            merge: true,
          },
        )

        setDutyMessage(
          "Duty resumed. You're continuing today's duty.",
        )
      } catch (error) {
        console.error(
          'Resume duty failed:',
          error,
        )

        setDutyMessage(
          'Could not resume duty. Please try again.',
        )
      } finally {
        setDutyBusy(false)
      }
    }

  /*
   * =========================================================
   * DUTY ACTIVE
   * =========================================================
   */

  const dutyActive =
    duty.status === 'Working'

  /*
   * =========================================================
   * ROLE CHECK
   * =========================================================
   */

  const hasRole = (role: string) => {
    return (user?.roles ?? []).some(
      (userRole) =>
        userRole.trim().toLowerCase() ===
        role.trim().toLowerCase(),
    )
  }

  /*
   * =========================================================
   * FACE VERIFICATION GATE
   *
   * Start / End / Resume Duty first open the face check.
   * The real duty logic (run...Duty) only runs after the
   * camera face matches the user's reference photo.
   * =========================================================
   */

  /*
   * Location check first (only for users with "Current location only"),
   * then the face check.
   */
  const requestPunch = async (
    action: 'start' | 'end' | 'resume',
  ) => {
    setDutyBusy(true)
    setDutyMessage('Checking your location…')

    try {
      const check = await checkPunchLocation(user.username)

      if (!check.allowed) {
        setDutyMessage(check.message)

        if (check.distance !== undefined) {
          setFarDistance(check.distance)
        }

        return
      }

      setDutyMessage('')
      setFaceAction(action)
    } catch (error) {
      console.error(error)
      setDutyMessage('Could not check your location. Please try again.')
    } finally {
      setDutyBusy(false)
    }
  }

  const handleStartDuty = () => {
    if (dutyBusy) return

    /* validation failures show their own message, no camera needed */
    if (
      duty.status !== 'Not Started' ||
      !selectedBranch
    ) {
      void runStartDuty()
      return
    }

    void requestPunch('start')
  }

  const handleEndDuty = () => {
    if (dutyBusy || duty.status !== 'Working') return

    void requestPunch('end')
  }

  const handleResumeDuty = () => {
    if (dutyBusy || duty.status !== 'Ended') return

    if (duty.dutyDate !== getTodayDate()) {
      void runResumeDuty()
      return
    }

    void requestPunch('resume')
  }

  const handleFaceVerified = () => {
    const action = faceAction

    setFaceAction(null)

    if (action === 'start') void runStartDuty()
    if (action === 'end') void runEndDuty()
    if (action === 'resume') void runResumeDuty()
  }

  /*
   * =========================================================
   * DEPARTMENT NAVIGATION
   * =========================================================
   */

  const handleDepartmentClick =
    (role: string) => {
      if (!dutyActive) {
        setDutyMessage(
          'Start or resume your duty before opening department work.',
        )

        return
      }

      if (!hasRole(role)) {
        return
      }

      const path =
        departmentPaths[role]

      if (path) {
        navigate(path)
      }
    }

  /*
   * =========================================================
   * SALES STATISTICS
   * =========================================================
   */

  const handleSalesStatisticsClick =
    () => {
      if (!dutyActive) {
        setDutyMessage(
          'Start or resume your duty before opening department work.',
        )

        return
      }

      navigate(
        '/departments/sales-statistics',
      )
    }

  /*
   * =========================================================
   * MY ATTENDANCE
   * =========================================================
   */

  const handleMyAttendanceClick =
    () => {
      navigate('/my-attandance')
    }

  /*
   * =========================================================
   * LOGOUT
   * =========================================================
   */

  const handleLogout = () => {
    // Forget the saved "Remember me" login
    clearRememberedUser()

    window.location.href = '/'
  }

  /*
   * =========================================================
   * DEPARTMENT ACTIVE
   * =========================================================
   */

  const isDepartmentActive = (
    role: string,
  ) => {
    return (
      dutyActive &&
      hasRole(role)
    )
  }

  /*
   * =========================================================
   * DISPLAY DUTY DATE
   *
   * During overnight duty this may show yesterday's date.
   *
   * Example:
   *
   * Today = Tuesday
   * Duty date = Monday
   *
   * That is intentional.
   * =========================================================
   */

  const displayDutyDate =
    duty.dutyDate || todayDate

  /*
   * =========================================================
   * OVERLAY MESSAGE
   *
   * Shows which startup loader is still running.
   * =========================================================
   */

  const overlayMessage = !initialLoadDone
    ? dutyLoading
      ? 'Connecting, please wait…'
      : !todosReady || !departmentReady
        ? 'Loading your work…'
        : 'Preparing face verification…'
    : dutyMessage || 'Saving your duty…'

  /*
   * =========================================================
   * PAGE
   * =========================================================
   */

  return (
    <div className="home-page">

      {/* ===================================================
          HEADER
          =================================================== */}

      <header className="home-header">

        <div>
          <h1>
            Work Manager
          </h1>

          <p>
            Welcome{' '}
            <strong>
              {user.name}
            </strong>
          </p>
        </div>

        {/* =================================================
            DUTY CONTROL
            ================================================= */}

        <div
          className={`duty-control ${duty.status
            .toLowerCase()
            .replace(
              /\s+/g,
              '-',
            )}`}
        >

          <div className="duty-control-info">

            <span className="duty-label">
              Duty
            </span>

            <strong className="duty-status">
              {dutyLoading
                ? 'Checking...'
                : duty.status}
            </strong>

            {!dutyLoading && (
              <>
                <span className="duty-time">
                  Date{' '}
                  {displayDutyDate}
                </span>

                <span className="duty-time">
                  Branch{' '}
                  {duty.branch ||
                    '-'}
                </span>

                <span className="duty-time">
                  Worked{' '}
                  <WorkedTimer
                    storedSeconds={duty.totalWorkedSeconds}
                    startedAt={duty.currentSessionStartedAt}
                    active={duty.status === 'Working'}
                  />
                </span>
              </>
            )}

          </div>

          <div className="duty-buttons">

            {/* =============================================
                WORKING
                ============================================= */}

            {duty.status ===
            'Working' ? (

              <button
                type="button"
                className="duty-button end-duty-button"
                onClick={
                  handleEndDuty
                }
                disabled={
                  dutyLoading ||
                  dutyBusy
                }
              >
                {dutyBusy
                  ? 'Updating...'
                  : 'End Duty'}
              </button>

            ) : duty.status ===
              'Not Started' ? (

              <>
                {/* =========================================
                    START DUTY
                    ========================================= */}

                <button
                  type="button"
                  className="duty-button start-duty-button"
                  onClick={() => {
                    setShowBranchDropdown(
                      !showBranchDropdown,
                    )

                    setDutyMessage('')
                  }}
                  disabled={
                    dutyLoading ||
                    dutyBusy
                  }
                >
                  Start Duty
                </button>

                {showBranchDropdown && (

                  <div>

                    <label htmlFor="duty-branch">
                      Branch
                    </label>

                    <select
                      id="duty-branch"
                      value={
                        selectedBranch
                      }
                      onChange={(
                        event,
                      ) =>
                        setSelectedBranch(
                          event.target
                            .value,
                        )
                      }
                      disabled={
                        dutyBusy
                      }
                    >

                      <option value="">
                        Select Branch
                      </option>

                      {dutyBranches.map(
                        (branch) => (
                          <option
                            key={branch}
                            value={
                              branch
                            }
                          >
                            {branch}
                          </option>
                        ),
                      )}

                    </select>

                    <button
                      type="button"
                      className="duty-button not-started"
                      onClick={
                        handleStartDuty
                      }
                      disabled={
                        dutyLoading ||
                        dutyBusy ||
                        !selectedBranch
                      }
                    >
                      {dutyBusy
                        ? 'Updating...'
                        : 'Confirm Start'}
                    </button>

                  </div>
                )}

              </>

            ) : null}

            {/* =============================================
                RESUME DUTY
                ============================================= */}

            <button
              type="button"
              className="duty-button resume-duty-button"
              onClick={
                handleResumeDuty
              }
              disabled={
                dutyLoading ||
                dutyBusy ||
                duty.status !==
                  'Ended' ||
                duty.dutyDate !==
                  getTodayDate()
              }
            >
              {dutyBusy &&
              duty.status ===
                'Ended'
                ? 'Updating...'
                : 'Resume Duty'}
            </button>

          </div>

        </div>

        {/* =================================================
            DUTY MESSAGE
            ================================================= */}

        {dutyMessage && (
          <div
            className="duty-message"
            role="status"
          >
            {dutyMessage}
          </div>
        )}

        {/* =================================================
            PROFILE SIDE PANE
            ================================================= */}

        <ProfilePane
          name={user.name}
          username={user.username}
          onMyAttendance={handleMyAttendanceClick}
          onLogout={handleLogout}
        />

      </header>

      {/* ===================================================
          MAIN CONTENT
          =================================================== */}

      <FaceVerifyModal
        open={faceAction !== null}
        user={user}
        actionLabel={
          faceAction === 'start'
            ? 'Start Duty'
            : faceAction === 'end'
              ? 'End Duty'
              : 'Resume Duty'
        }
        onVerified={handleFaceVerified}
        onCancel={() => setFaceAction(null)}
      />

      {/* ===================================================
          TOO FAR FROM OFFICE WARNING
          =================================================== */}

      {farDistance !== null && (
        <div
          style={{
            position: 'fixed',
            inset: 0,
            zIndex: 3000,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: 16,
            background: 'rgba(15, 23, 42, 0.6)',
          }}
        >
          <div
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="far-title"
            aria-describedby="far-text"
            style={{
              width: '100%',
              maxWidth: 360,
              boxSizing: 'border-box',
              padding: 24,
              borderRadius: 14,
              borderTop: '6px solid #dc2626',
              background: '#fff',
              color: '#1e293b',
              textAlign: 'center',
            }}
          >
            <div aria-hidden="true" style={{ fontSize: 40 }}>
              ⚠️
            </div>

            <h3 id="far-title" style={{ margin: '8px 0', color: '#b91c1c' }}>
              Too far to punch
            </h3>

            <p id="far-text" style={{ margin: '0 0 8px', lineHeight: 1.5 }}>
              You are{' '}
              <strong>
                {farDistance.toLocaleString('en-IN')} m
                {farDistance >= 1000
                  ? ` (${(farDistance / 1000).toFixed(2)} km)`
                  : ''}
              </strong>{' '}
              far from home position / Office.
            </p>

            <p style={{ margin: '0 0 18px', fontSize: 13, color: '#64748b' }}>
              Move within {PUNCH_RADIUS_M} m and try again.
            </p>

            <button
              type="button"
              autoFocus
              onClick={() => setFarDistance(null)}
              style={{
                padding: '10px 32px',
                border: 'none',
                borderRadius: 8,
                background: '#dc2626',
                color: '#fff',
                fontWeight: 600,
                cursor: 'pointer',
              }}
            >
              OK
            </button>
          </div>
        </div>
      )}

      {/* ===================================================
          LOADING OVERLAY

          Startup: stays up until the duty document, todos,
          department counters and face models have ALL loaded
          (or the safety timeout fires).

          After startup: shown only while saving a duty action
          or checking GPS (dutyBusy).
          =================================================== */}

      {(!initialLoadDone || dutyBusy) && (
        <LoadingOverlay message={overlayMessage} />
      )}

      <main className="home-content">

        <div className="home-title">

          <h2>
            Departments
          </h2>

          <p>
            {dutyActive
              ? 'You are on duty. Select a department to continue.'
              : duty.status ===
                'Ended'
                ? 'Duty ended. Resume today’s duty to continue working, or start a new duty day.'
                : 'Start your duty to enable department work.'}
          </p>

        </div>

        {/* =================================================
            DUTY REQUIRED
            ================================================= */}

        {!dutyActive &&
          !dutyLoading && (

            <div className="duty-required-banner">

              <strong>
                Duty required
              </strong>

              <span>
                {duty.status ===
                'Ended'
                  ? 'Your duty has ended. Click “Resume Duty” to continue today, or “Start Duty” for a new duty day.'
                  : 'Click “Start Duty” to begin a new duty day.'}
              </span>

            </div>

          )}

        {/* =================================================
            DEPARTMENT GRID

            Departments the user has no role for are not
            rendered at all.
            ================================================= */}

        <div className="department-grid">

          {/* =================================================
              SALES
              ================================================= */}

          {hasRole('Sales') &&
            (() => {
              const role = 'Sales'

              const isActive =
                isDepartmentActive(
                  role,
                )

              return (

                <button
                  key={role}
                  type="button"
                  className={`department-card ${
                    isActive
                      ? 'active'
                      : 'disabled'
                  }`}
                  disabled={
                    !isActive
                  }
                  onClick={() =>
                    handleDepartmentClick(
                      role,
                    )
                  }
                >

                  <div className="department-icon">
                    {role.charAt(0)}
                  </div>

                  <div className="department-name">
                    {role}
                  </div>

                  <div className="department-status">
                    {isActive
                      ? 'Available'
                      : 'Duty Required'}
                  </div>

                </button>

              )
            })()}

          {/* =================================================
              SALES STATISTICS
              ================================================= */}

          <button
            type="button"
            className={`department-card ${
              dutyActive
                ? 'active'
                : 'disabled'
            }`}
            disabled={
              !dutyActive
            }
            onClick={
              handleSalesStatisticsClick
            }
          >

            <div className="department-icon">
              S
            </div>

            <div className="department-name">
              Sales Statistics
            </div>

            <div className="department-status">
              {dutyActive
                ? 'Available'
                : 'Duty Required'}
            </div>

          </button>

          {/* =================================================
              LIVE PRODUCTION
              ================================================= */}

          {hasRole('Live Production') &&
            (() => {
              const role =
                'Live Production'

              const isActive =
                isDepartmentActive(
                  role,
                )

              return (

                <button
                  key={role}
                  type="button"
                  className={`department-card ${
                    isActive
                      ? 'active'
                      : 'disabled'
                  }`}
                  disabled={
                    !isActive
                  }
                  onClick={() =>
                    handleDepartmentClick(
                      role,
                    )
                  }
                >

                  <div className="department-icon">
                    {role.charAt(0)}
                  </div>

                  <div className="department-name">
                    {role}
                  </div>

                  <div className="department-status">
                    {isActive
                      ? 'Available'
                      : 'Duty Required'}
                  </div>

                </button>

              )
            })()}

          {/* =================================================
              OTHER DEPARTMENTS

              Only departments the user has a role for are
              shown. Each card is wrapped in a div so the red
              pending badge stays fully visible even when the
              card itself is greyed out (duty not started).

              Badges:
              - To Do List  -> my pending tasks
              - Designer    -> my pending design work
              - Cutting     -> my pending cutting work
              - Printer     -> all pending print work
              ================================================= */}

          {availableRoles
            .filter(
              (role) =>
                role !== 'Sales' &&
                hasRole(role),
            )
            .map((role) => {

              const isActive =
                isDepartmentActive(
                  role,
                )

              const pendingForRole =
                role === 'To Do List'
                  ? pendingTodoCount
                  : departmentPending[role] ?? 0

              const showPendingBadge =
                pendingForRole > 0

              return (

                <div
                  key={role}
                  className="department-card-wrapper"
                >

                  <button
                    type="button"
                    className={`department-card ${
                      isActive
                        ? 'active'
                        : 'disabled'
                    }`}
                    disabled={
                      !isActive
                    }
                    onClick={() =>
                      handleDepartmentClick(
                        role,
                      )
                    }
                  >

                    <div className="department-icon">
                      {role.charAt(0)}
                    </div>

                    <div className="department-name">
                      {role}
                    </div>

                    <div className="department-status">
                      {isActive
                        ? 'Available'
                        : 'Duty Required'}
                    </div>

                  </button>

                  {/* RED PENDING BADGE */}

                  {showPendingBadge && (

                    <span
                      className="department-badge"
                      title={`${pendingForRole} pending`}
                    >
                      {pendingForRole > 99
                        ? '99+'
                        : pendingForRole}
                    </span>

                  )}

                </div>

              )
            })}

        </div>

      </main>

    </div>
  )
}

export default HomePage