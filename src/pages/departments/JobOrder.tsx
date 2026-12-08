import { useEffect, useMemo, useRef, useState } from 'react'
    import {
    useLocation,
    useNavigate,
    useParams,
  } from 'react-router-dom'
    import {
      collection,
      doc,
      getDoc,
      getDocs,
      query,
      runTransaction,
      serverTimestamp,
      Timestamp,
      where,
    } from 'firebase/firestore'
    import type {
      DocumentReference,
      Transaction,
    } from 'firebase/firestore'
    import { db } from '../../firebase'
    import './Department.css'

    interface JobOrderLocationState {
    leadId?: string
    customerName?: string
    phoneNumber?: string
    place?: string
    branch?: Branch
    jobOrderId?: string
  }

  interface JobOrderProps {
      user: {
        name: string
        username: string
        roles: string[]
      }
    }

    interface Item {
      slNo: number
      name: string
      width: string
      height: string
      qty: string
      price: string
      remarks: string
      /* Set only when the item was picked from the price list */
      itemCode?: string

      /* Stable id: used for React keys, file inputs and image updates */
      id: string

      /* Saved Cloudinary photo ('' when there is none) */
      image: string
      imagePublicId: string

      /* New photo waiting to be uploaded on save */
      imageFile: File | null
      /* Local object URL for that new photo */
      imagePreview: string
    }

    interface Designer {
      id: string
      name: string
      username: string
    }

    type Branch =
      | 'Kalpetta'
      | 'Kondotty'
      | 'Sulthan Bathery'

    const BRANCHES: Branch[] = [
      'Kalpetta',
      'Kondotty',
      'Sulthan Bathery',
    ]


    const BRANCH_CODES: Record<Branch, string> = {
      Kalpetta: 'KPT',
      Kondotty: 'KDY',
      'Sulthan Bathery': 'SBY',
    }

    /* =========================================
      PRICE LIST + STOCK CHECK (settings)

      PRICE_LIST_RATE_FIELD decides which column of the
      "priceList" collection fills the Price field.
      Options: 'retailRate' | 'mrp' | 'silverAgency' |
               'goldenAgency' | 'platinumAgency'

      Stock is read from the collections written by the
      Stock Report page. Branches missing here (Kondotty)
      have no stock data, so no stock check is done.
    ========================================== */

    const PRICE_LIST_RATE_FIELD:
      | 'retailRate'
      | 'mrp'
      | 'silverAgency'
      | 'goldenAgency'
      | 'platinumAgency' = 'retailRate'

    const STOCK_COLLECTION_BY_BRANCH: Partial<
      Record<Branch, string>
    > = {
      Kalpetta: 'stockKalpetta',
      'Sulthan Bathery': 'stockBathery',
    }

    const STOCK_META_ID_BY_BRANCH: Partial<
      Record<Branch, string>
    > = {
      Kalpetta: 'kalpetta',
      'Sulthan Bathery': 'bathery',
    }

    const STOCK_BRANCHES = Object.keys(
      STOCK_COLLECTION_BY_BRANCH,
    ) as Branch[]

    const MAX_SUGGESTIONS = 8

    interface PriceEntry {
      itemCode: string
      name: string
      batchCode: string
      price: string
      searchText: string
    }

    type StockInfo =
      | { status: 'loading' }
      | { status: 'found'; stock: number }
      | { status: 'missing' }
      | { status: 'error' }

    const parsePrice = (value: unknown): string => {
      const parsed = Number(
        String(value ?? '')
          .replace(/,/g, '')
          .trim(),
      )

      return Number.isFinite(parsed) && parsed > 0
        ? String(parsed)
        : ''
    }

    const stockKey = (
      branchName: string,
      itemCode: string,
    ) => `${branchName}|${itemCode}`

    const formatStockNumber = (value: number) =>
      new Intl.NumberFormat('en-IN', {
        maximumFractionDigits: 2,
      }).format(value)

    /* =========================================
      STOCK DEDUCTION

      Saving a job order reduces the stock of every item
      that was picked from the price list. What was taken
      is saved on the order (stockDeductions) so editing
      the order can put the old quantities back first.
    ========================================== */

    interface StockDeduction {
      branch: Branch
      itemCode: string
      qty: number
    }

    interface PreviousDeductions {
      items: StockDeduction[]
      at: Date | null
    }

    const NO_PREVIOUS_DEDUCTIONS: PreviousDeductions = {
      items: [],
      at: null,
    }

    const stockRef = (
      stockBranch: Branch,
      itemCode: string,
    ) => {
      const collectionName =
        STOCK_COLLECTION_BY_BRANCH[stockBranch]

      return collectionName
        ? doc(
            db,
            collectionName,
            encodeURIComponent(itemCode),
          )
        : null
    }

    // Quantity to put back when an order is edited. Nothing is
    // put back if the branch's stock list was uploaded AFTER the
    // deduction, because the new upload is already the truth.
    const restoreAmount = (
      previous: PreviousDeductions,
      stockBranch: Branch,
      itemCode: string,
      uploadedAt: Date | null,
    ) => {
      if (
        previous.at &&
        uploadedAt &&
        uploadedAt > previous.at
      ) {
        return 0
      }

      return previous.items
        .filter(
          (entry) =>
            entry.branch === stockBranch &&
            entry.itemCode === itemCode,
        )
        .reduce((sum, entry) => sum + entry.qty, 0)
    }

    const readStockSnapshot = async (codes: string[]) => {
      const stock = new Map<string, number | null>()
      const uploadedAt: Partial<
        Record<Branch, Date | null>
      > = {}

      await Promise.all(
        STOCK_BRANCHES.flatMap((stockBranch) => {
          const tasks: Promise<void>[] = codes.map(
            async (code) => {
              const ref = stockRef(stockBranch, code)

              if (!ref) {
                return
              }

              const snapshot = await getDoc(ref)

              stock.set(
                stockKey(stockBranch, code),
                snapshot.exists()
                  ? Number(snapshot.data().stock) || 0
                  : null,
              )
            },
          )

          const metaId =
            STOCK_META_ID_BY_BRANCH[stockBranch]

          if (metaId) {
            tasks.push(
              (async () => {
                const meta = await getDoc(
                  doc(db, 'stockUploadMeta', metaId),
                )

                const updated = meta.exists()
                  ? meta.data().lastUpdated?.toDate?.()
                  : null

                uploadedAt[stockBranch] =
                  updated instanceof Date ? updated : null
              })(),
            )
          }

          return tasks
        }),
      )

      return { stock, uploadedAt }
    }

    // Runs inside a Firestore transaction: reads the CURRENT
    // stock, puts back the previous deduction (edit mode),
    // takes the planned quantity (never below 0) and returns
    // what was really taken. Call apply() after all reads.
    const prepareStockTransaction = async (
      transaction: Transaction,
      plan: StockDeduction[],
      previous: PreviousDeductions,
    ) => {
      const targets = new Map<
        string,
        { stockBranch: Branch; code: string }
      >()

      ;[...plan, ...previous.items].forEach((entry) => {
        targets.set(
          stockKey(entry.branch, entry.itemCode),
          {
            stockBranch: entry.branch,
            code: entry.itemCode,
          },
        )
      })

      const uploadedAt: Partial<
        Record<Branch, Date | null>
      > = {}

      for (const stockBranch of new Set(
        previous.items.map((entry) => entry.branch),
      )) {
        const metaId =
          STOCK_META_ID_BY_BRANCH[stockBranch]

        if (!metaId) {
          continue
        }

        const meta = await transaction.get(
          doc(db, 'stockUploadMeta', metaId),
        )

        const updated = meta.exists()
          ? meta.data().lastUpdated?.toDate?.()
          : null

        uploadedAt[stockBranch] =
          updated instanceof Date ? updated : null
      }

      const writes: {
        ref: DocumentReference
        stock: number
      }[] = []

      const actual: StockDeduction[] = []

      for (const { stockBranch, code } of targets.values()) {
        const ref = stockRef(stockBranch, code)

        if (!ref) {
          continue
        }

        const snapshot = await transaction.get(ref)

        if (!snapshot.exists()) {
          continue
        }

        const current =
          Number(snapshot.data().stock) || 0

        const available =
          current +
          restoreAmount(
            previous,
            stockBranch,
            code,
            uploadedAt[stockBranch] ?? null,
          )

        const wanted = plan
          .filter(
            (entry) =>
              entry.branch === stockBranch &&
              entry.itemCode === code,
          )
          .reduce((sum, entry) => sum + entry.qty, 0)

        const taken = Math.min(wanted, available)
        const next = available - taken

        if (taken > 0) {
          actual.push({
            branch: stockBranch,
            itemCode: code,
            qty: taken,
          })
        }

        if (next !== current) {
          writes.push({ ref, stock: next })
        }
      }

      return {
        actual,
        apply: () => {
          writes.forEach((write) => {
            transaction.update(write.ref, {
              stock: write.stock,
            })
          })
        },
      }
    }

    /* =========================================
      ITEM IMAGES (same flow as the Measurement page)
    ========================================== */

    const MAX_IMAGE_MB = 5
    const MAX_DIMENSION = 1600

    const newItemId = () =>
      typeof crypto !== 'undefined' && 'randomUUID' in crypto
        ? crypto.randomUUID()
        : `${Date.now()}-${Math.random().toString(36).slice(2)}`

    // Smaller, auto-converted version of a Cloudinary image for display
    const optimizedUrl = (url: string, width = 500) =>
      url.includes('/upload/')
        ? url.replace('/upload/', `/upload/f_auto,q_auto,w_${width}/`)
        : url

    // Phone photos are often 4-8 MB. Shrink to max 1600px JPEG before upload.
    async function shrinkImage(file: File): Promise<File> {
      try {
        const bitmap = await createImageBitmap(file, {
          imageOrientation: 'from-image',
        })
        const scale = Math.min(
          1,
          MAX_DIMENSION / Math.max(bitmap.width, bitmap.height),
        )
        const canvas = document.createElement('canvas')
        canvas.width = Math.round(bitmap.width * scale)
        canvas.height = Math.round(bitmap.height * scale)

        const context = canvas.getContext('2d')
        if (context) {
          // White background so transparent PNGs don't turn black as JPEG
          context.fillStyle = '#ffffff'
          context.fillRect(0, 0, canvas.width, canvas.height)
          context.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
        }
        bitmap.close()

        const blob = await new Promise<Blob | null>((resolve) =>
          canvas.toBlob(resolve, 'image/jpeg', 0.85),
        )
        if (!blob || blob.size >= file.size) {
          return file
        }

        return new File(
          [blob],
          file.name.replace(/\.[^.]+$/, '') + '.jpg',
          { type: 'image/jpeg' },
        )
      } catch {
        return file
      }
    }

    async function uploadToCloudinary(
      file: File,
      publicIdBase: string,
    ) {
      const cloudName = import.meta.env.VITE_CLOUDINARY_CLOUD_NAME
      const preset = import.meta.env.VITE_CLOUDINARY_UPLOAD_PRESET

      if (!cloudName || !preset) {
        throw new Error(
          'Cloudinary is not configured. Check your .env file.',
        )
      }

      const form = new FormData()
      form.append('file', file)
      form.append('upload_preset', preset)
      // Timestamp avoids clashes on unsigned uploads
      form.append('public_id', `${publicIdBase}-${Date.now()}`)

      const response = await fetch(
        `https://api.cloudinary.com/v1_1/${cloudName}/image/upload`,
        { method: 'POST', body: form },
      )

      if (!response.ok) {
        throw new Error(
          'Image upload failed. Check the Cloudinary preset (must be Unsigned).',
        )
      }

      const data = await response.json()

      return {
        url: data.secure_url as string,
        publicId: data.public_id as string,
      }
    }

    // Uploads new photos and returns plain data for Firestore
    // (no File, preview URL or temporary id).
    const uploadItemImages = (items: Item[]) =>
      Promise.all(
        items.map(async (item) => {
          const {
            id: _id,
            imageFile,
            imagePreview: _preview,
            ...saved
          } = item

          if (!imageFile) {
            return saved
          }

          const uploaded = await uploadToCloudinary(
            imageFile,
            `job-order-item-${item.slNo}`,
          )

          return {
            ...saved,
            image: uploaded.url,
            imagePublicId: uploaded.publicId,
          }
        }),
      )

    function JobOrder({ user }: JobOrderProps) {
      const navigate = useNavigate()
      const location = useLocation()
      const locationState =
        (location.state ?? {}) as JobOrderLocationState

      /* =========================================
        EDIT MODE

        Edit mode is on when the route has an :id
        param (e.g. /departments/sales/job-orders/:id/edit)
        or when navigate() passes { jobOrderId } in state.
      ========================================== */

      const { id: routeId } = useParams()

      const editId = routeId ?? locationState.jobOrderId

      const isEditMode = Boolean(editId)

      const [loadingOrder, setLoadingOrder] =
        useState(false)

      const [orderIdLabel, setOrderIdLabel] =
        useState('')

      const [originalOrder, setOriginalOrder] =
        useState<{
          statuses: Record<string, string>
          officeInfo: Record<string, unknown>
        }>({ statuses: {}, officeInfo: {} })

      // Stock taken by this order when it was last saved
      const [originalDeductions, setOriginalDeductions] =
        useState<PreviousDeductions>(NO_PREVIOUS_DEDUCTIONS)

      /* =========================================
        BRANCH
      ========================================== */

      const [branch, setBranch] =
        useState<Branch | ''>('')


      /* =========================================
        CUSTOMER DETAILS
      ========================================== */

      const [date, setDate] =
        useState('')

      const [
        expectedDeliveryDate,
        setExpectedDeliveryDate,
      ] = useState('')

      const [customerName, setCustomerName] =
        useState('')

      const [companyName, setCompanyName] =
        useState('')

      const [phoneNumber, setPhoneNumber] =
        useState('')

      const [whatsappNumber, setWhatsappNumber] =
        useState('')

      const [place, setPlace] =
        useState('')


      /* =========================================
        ITEMS
      ========================================== */

      const [items, setItems] =
        useState<Item[]>([])


      /* =========================================
        ITEM IMAGE STATE
      ========================================== */

      // Item ids whose photo is currently being shrunk
      const [processingIds, setProcessingIds] =
        useState<string[]>([])

      const [savingStep, setSavingStep] =
        useState('')

      // One hidden file input per item, keyed by the item's id
      const fileInputRefs =
        useRef<Record<string, HTMLInputElement | null>>({})

      // Latest items, used to free preview URLs on unmount
      const itemsRef = useRef<Item[]>([])

      useEffect(() => {
        itemsRef.current = items
      }, [items])

      useEffect(() => {
        return () => {
          itemsRef.current.forEach((item) => {
            if (item.imagePreview) {
              URL.revokeObjectURL(item.imagePreview)
            }
          })
        }
      }, [])


      /* =========================================
        PRICE LIST (for item search + auto price)
      ========================================== */

      const [priceList, setPriceList] =
        useState<PriceEntry[]>([])

      const [activeSuggestRow, setActiveSuggestRow] =
        useState<number | null>(null)

      useEffect(() => {
        let cancelled = false

        const loadPriceList = async () => {
          try {
            const snapshot = await getDocs(
              collection(db, 'priceList'),
            )

            if (cancelled) {
              return
            }

            const seen = new Set<string>()
            const entries: PriceEntry[] = []

            snapshot.docs.forEach((document) => {
              const data = document.data()

              const name = String(
                data.itemname ?? '',
              ).trim()

              if (!name) {
                return
              }

              const itemCode = String(
                data.itemcode ?? '',
              ).trim()

              // The same item can appear once per batch;
              // keep a single entry per item.
              const dedupeKey =
                itemCode || name.toLowerCase()

              if (seen.has(dedupeKey)) {
                return
              }

              seen.add(dedupeKey)

              const batchCode = String(
                data.batchCode ?? '',
              ).trim()

              entries.push({
                itemCode,
                name,
                batchCode,
                price: parsePrice(
                  data[PRICE_LIST_RATE_FIELD],
                ),
                searchText:
                  `${name} ${itemCode} ${batchCode}`.toLowerCase(),
              })
            })

            entries.sort((a, b) =>
              a.name.localeCompare(b.name),
            )

            setPriceList(entries)
          } catch (error) {
            // Not fatal: items can still be typed manually.
            console.error(
              'Error loading price list:',
              error,
            )
          }
        }

        loadPriceList()

        return () => {
          cancelled = true
        }
      }, [])


      /* =========================================
        STOCK CHECK
      ========================================== */

      const [stockInfo, setStockInfo] =
        useState<Record<string, StockInfo>>({})

      const [stockUpdated, setStockUpdated] =
        useState<Record<string, string>>({})

      const requestedStock =
        useRef<Set<string>>(new Set())

      const requestedStockMeta =
        useRef<Set<string>>(new Set())

      // Stock of every item picked from the price list is read
      // for EVERY branch that has stock data, so other branches'
      // counts can be shown next to the selected branch.
      useEffect(() => {
        const codes = Array.from(
          new Set(
            items
              .map((item) => item.itemCode)
              .filter((code): code is string =>
                Boolean(code),
              ),
          ),
        )

        if (codes.length === 0) {
          return
        }

        STOCK_BRANCHES.forEach((stockBranch) => {
          const collectionName =
            STOCK_COLLECTION_BY_BRANCH[stockBranch]

          if (!collectionName) {
            return
          }

          // When this branch's stock list was last uploaded
          if (
            !requestedStockMeta.current.has(stockBranch)
          ) {
            requestedStockMeta.current.add(stockBranch)

            const metaId =
              STOCK_META_ID_BY_BRANCH[stockBranch]

            if (metaId) {
              getDoc(doc(db, 'stockUploadMeta', metaId))
                .then((metaSnapshot) => {
                  const updated = metaSnapshot.exists()
                    ? metaSnapshot
                        .data()
                        .lastUpdated?.toDate?.()
                    : null

                  if (updated instanceof Date) {
                    setStockUpdated((previous) => ({
                      ...previous,
                      [stockBranch]:
                        updated.toLocaleString('en-IN', {
                          day: '2-digit',
                          month: 'short',
                          hour: '2-digit',
                          minute: '2-digit',
                        }),
                    }))
                  }
                })
                .catch((error) => {
                  console.error(
                    'Error loading stock update time:',
                    error,
                  )
                })
            }
          }

          codes.forEach((code) => {
            const key = stockKey(stockBranch, code)

            if (requestedStock.current.has(key)) {
              return
            }

            requestedStock.current.add(key)

            setStockInfo((previous) => ({
              ...previous,
              [key]: { status: 'loading' },
            }))

            getDoc(
              doc(
                db,
                collectionName,
                encodeURIComponent(code),
              ),
            )
              .then((stockSnapshot) => {
                const next: StockInfo =
                  stockSnapshot.exists()
                    ? {
                        status: 'found',
                        stock:
                          Number(
                            stockSnapshot.data().stock,
                          ) || 0,
                      }
                    : { status: 'missing' }

                setStockInfo((previous) => ({
                  ...previous,
                  [key]: next,
                }))
              })
              .catch((error) => {
                console.error(
                  'Error checking stock:',
                  error,
                )

                requestedStock.current.delete(key)

                setStockInfo((previous) => ({
                  ...previous,
                  [key]: { status: 'error' },
                }))
              })
          })
        })
      }, [items])

      // Total quantity required per item (all rows combined)
      const requiredByCode = useMemo(() => {
        const totals = new Map<string, number>()

        items.forEach((item) => {
          if (!item.itemCode) {
            return
          }

          const qty = Number(item.qty) || 0

          totals.set(
            item.itemCode,
            (totals.get(item.itemCode) ?? 0) + qty,
          )
        })

        return totals
      }, [items])


      /* =========================================
        OFFICE INFORMATION
      ========================================== */

      const [designJob, setDesignJob] =
        useState(false)

      const [printJob, setPrintJob] =
        useState(false)

      const [productionJob, setProductionJob] =
        useState(false)

      /*
      * NEW:
      * Cutting job
      */
      const [cuttingJob, setCuttingJob] =
        useState(false)


      /* =========================================
        DESIGNER
      ========================================== */

      const [designers, setDesigners] =
        useState<Designer[]>([])

      const [selectedDesigner, setSelectedDesigner] =
        useState('')

      const [loadingDesigners, setLoadingDesigners] =
        useState(false)


      /* =========================================
        PRINT BRANCH
      ========================================== */

      const [printBranch, setPrintBranch] =
        useState<Branch | ''>('')


      /* =========================================
        FORM STATE
      ========================================== */

      const [saving, setSaving] =
        useState(false)

      const [message, setMessage] =
        useState('')

      const [messageType, setMessageType] =
        useState<'error' | 'success'>('error')


      /* =========================================
        SET CURRENT DATE
      ========================================== */

      useEffect(() => {
        const today = new Date()

        const formattedDate =
          today.toISOString().split('T')[0]

        setDate(formattedDate)
      }, [])

      /* =========================================
        PREFILL CUSTOMER FROM LEAD
      ========================================== */

      useEffect(() => {
        if (!locationState.customerName &&
            !locationState.phoneNumber &&
            !locationState.place &&
            !locationState.branch) {
          return
        }

        if (locationState.customerName) {
          setCustomerName(locationState.customerName)
        }

        if (locationState.phoneNumber) {
          setPhoneNumber(locationState.phoneNumber)
          setWhatsappNumber(locationState.phoneNumber)
        }

        if (locationState.place) {
          setPlace(locationState.place)
        }

        if (locationState.branch) {
          setBranch(locationState.branch)
        }
      }, [
        locationState.customerName,
        locationState.phoneNumber,
        locationState.place,
        locationState.branch,
      ])


      /* =========================================
        FETCH DESIGNERS
        
        Designers are loaded when Design Job
        is selected.
      ========================================== */

      useEffect(() => {
        if (!designJob) {
          setDesigners([])
          setSelectedDesigner('')
          return
        }

        const fetchDesigners = async () => {
          setLoadingDesigners(true)
          setMessage('')

          try {
            const usersRef =
              collection(db, 'users')

            /*
            * First try lowercase "designer"
            */
            const designerQuery =
              query(
                usersRef,
                where(
                  'roles',
                  'array-contains',
                  'designer',
                ),
              )

            const snapshot =
              await getDocs(
                designerQuery,
              )

            const designerList: Designer[] =
              snapshot.docs.map(
                (document) => {
                  const data =
                    document.data()

                  return {
                    id: document.id,
                    name:
                      data.name || '',
                    username:
                      data.username || '',
                  }
                },
              )

            /*
            * Backward compatibility:
            * Some users may have "Designer"
            * with capital D.
            */
            if (
              designerList.length === 0
            ) {
              const capitalDesignerQuery =
                query(
                  usersRef,
                  where(
                    'roles',
                    'array-contains',
                    'Designer',
                  ),
                )

              const capitalSnapshot =
                await getDocs(
                  capitalDesignerQuery,
                )

              const capitalDesignerList:
                Designer[] =
                capitalSnapshot.docs.map(
                  (document) => {
                    const data =
                      document.data()

                    return {
                      id: document.id,
                      name:
                        data.name || '',
                      username:
                        data.username || '',
                    }
                  },
                )

              setDesigners(
                capitalDesignerList,
              )
            } else {
              setDesigners(
                designerList,
              )
            }
          } catch (error) {
            console.error(
              'Error fetching designers:',
              error,
            )

            setMessage(
              'Unable to load designers from Firebase.',
            )

            setMessageType('error')
          } finally {
            setLoadingDesigners(false)
          }
        }

        fetchDesigners()
      }, [designJob])


      /* =========================================
        LOAD JOB ORDER (EDIT MODE)
      ========================================== */

      useEffect(() => {
        if (!editId) {
          return
        }

        let cancelled = false

        const loadJobOrder = async () => {
          setLoadingOrder(true)
          setMessage('')

          try {
            const snapshot = await getDoc(
              doc(db, 'job_orders', editId),
            )

            if (cancelled) {
              return
            }

            if (!snapshot.exists()) {
              setMessage('Job order not found.')
              setMessageType('error')
              return
            }

            const data = snapshot.data()
            const office = data.officeInfo ?? {}

            setBranch(data.branch ?? '')
            setDate(data.date ?? '')
            setExpectedDeliveryDate(
              data.expectedDeliveryDate ?? '',
            )

            setCustomerName(data.customer?.name ?? '')
            setCompanyName(data.customer?.companyName ?? '')
            setPhoneNumber(data.customer?.phoneNumber ?? '')
            setWhatsappNumber(
              data.customer?.whatsappNumber ?? '',
            )
            setPlace(data.customer?.place ?? '')

            setItems(
              Array.isArray(data.items)
                ? data.items.map(
                    (
                      item: Partial<Item>,
                      index: number,
                    ) => ({
                      slNo: index + 1,
                      name: String(item.name ?? ''),
                      width: String(item.width ?? ''),
                      height: String(item.height ?? ''),
                      qty: String(item.qty ?? ''),
                      price: String(item.price ?? ''),
                      remarks: String(item.remarks ?? ''),
                      id: newItemId(),
                      image: String(item.image ?? ''),
                      imagePublicId: String(item.imagePublicId ?? ''),
                      imageFile: null,
                      imagePreview: '',
                      ...(item.itemCode
                        ? { itemCode: String(item.itemCode) }
                        : {}),
                    }),
                  )
                : [],
            )

            setDesignJob(Boolean(office.designJob))
            setPrintJob(Boolean(office.printJob))
            setProductionJob(Boolean(office.productionJob))
            setCuttingJob(Boolean(office.cuttingJob))
            setSelectedDesigner(office.designer ?? '')
            setPrintBranch(office.printBranch ?? '')

            setOrderIdLabel(data.orderId ?? '')

            setOriginalOrder({
              statuses: data.statuses ?? {},
              officeInfo: office,
            })

            const deductedAt =
              data.stockDeductedAt?.toDate?.()

            setOriginalDeductions({
              items: Array.isArray(data.stockDeductions)
                ? data.stockDeductions
                    .filter(
                      (entry: Partial<StockDeduction>) =>
                        entry &&
                        typeof entry.itemCode === 'string' &&
                        BRANCHES.includes(
                          entry.branch as Branch,
                        ) &&
                        Number(entry.qty) > 0,
                    )
                    .map(
                      (entry: StockDeduction) => ({
                        branch: entry.branch,
                        itemCode: entry.itemCode,
                        qty: Number(entry.qty),
                      }),
                    )
                : [],
              at:
                deductedAt instanceof Date
                  ? deductedAt
                  : null,
            })
          } catch (error) {
            console.error(
              'Error loading job order:',
              error,
            )

            setMessage('Unable to load the job order.')
            setMessageType('error')
          } finally {
            if (!cancelled) {
              setLoadingOrder(false)
            }
          }
        }

        loadJobOrder()

        return () => {
          cancelled = true
        }
      }, [editId])


      /* =========================================
        ADD ITEM
      ========================================== */

      const handleAddItem = () => {
        const newItem: Item = {
          slNo: items.length + 1,
          name: '',
          width: '',
          height: '',
          qty: '',
          price: '',
          remarks: '',
          id: newItemId(),
          image: '',
          imagePublicId: '',
          imageFile: null,
          imagePreview: '',
        }

        setItems(
          (previousItems) => [
            ...previousItems,
            newItem,
          ],
        )
      }


      /* =========================================
        UPDATE ITEM
      ========================================== */

      const handleItemChange = (
        index: number,
        field: keyof Item,
        value: string,
      ) => {
        setItems(
          (previousItems) =>
            previousItems.map(
              (
                item,
                itemIndex,
              ) => {
                if (
                  itemIndex !== index
                ) {
                  return item
                }

                return {
                  ...item,
                  [field]: value,
                }
              },
            ),
        )
      }
      /* =========================================
        ITEM NAME: typing + price list search
      ========================================== */

      // Typing a different name unlinks the item from the
      // price list, so stale stock info is never shown.
      const handleNameChange = (
        index: number,
        value: string,
      ) => {
        setItems((previousItems) =>
          previousItems.map((item, itemIndex) => {
            if (itemIndex !== index) {
              return item
            }

            const { itemCode: _unlinked, ...rest } = item

            return { ...rest, name: value }
          }),
        )
      }

      const handlePickPriceItem = (
        index: number,
        entry: PriceEntry,
      ) => {
        setItems((previousItems) =>
          previousItems.map((item, itemIndex) => {
            if (itemIndex !== index) {
              return item
            }

            const { itemCode: _unlinked, ...rest } = item

            return {
              ...rest,
              name: entry.name,
              price: entry.price || item.price,
              ...(entry.itemCode
                ? { itemCode: entry.itemCode }
                : {}),
            }
          }),
        )

        setActiveSuggestRow(null)
      }

      const getSuggestions = (item: Item): PriceEntry[] => {
        const text = item.name.trim().toLowerCase()

        if (!text || item.itemCode) {
          return []
        }

        const tokens = text.split(/\s+/)
        const matches: PriceEntry[] = []

        for (const entry of priceList) {
          if (
            tokens.every((token) =>
              entry.searchText.includes(token),
            )
          ) {
            matches.push(entry)

            if (matches.length >= MAX_SUGGESTIONS) {
              break
            }
          }
        }

        return matches
      }

      const renderStockNote = (item: Item) => {
        if (!item.itemCode) {
          return null
        }

        const code = item.itemCode

        const noteStyle = {
          marginTop: '4px',
          fontSize: '12px',
          color: '#667085',
        }

        const infos = STOCK_BRANCHES.map((stockBranch) => ({
          branch: stockBranch,
          info: stockInfo[stockKey(stockBranch, code)],
        }))

        if (
          infos.some(
            ({ info }) => !info || info.status === 'loading',
          )
        ) {
          return (
            <div style={noteStyle}>
              Checking stock...
            </div>
          )
        }

        const required = requiredByCode.get(code) ?? 0

        // Selected branch (only if it has stock data)
        const selected = infos.find(
          ({ branch: stockBranch }) =>
            stockBranch === branch,
        )

        const showWarning =
          selected?.info?.status === 'found' &&
          required > selected.info.stock

        const otherBranchesWithEnough = infos.filter(
          ({ branch: stockBranch, info }) =>
            stockBranch !== branch &&
            info?.status === 'found' &&
            info.stock >= required,
        )

        const rows = items.filter(
          (other) => other.itemCode === code,
        ).length

        const updatedTitle = STOCK_BRANCHES.filter(
          (stockBranch) => stockUpdated[stockBranch],
        )
          .map(
            (stockBranch) =>
              `${stockBranch} stock as of ${stockUpdated[stockBranch]}`,
          )
          .join(' | ')

        return (
          <>
            {showWarning &&
              selected?.info?.status === 'found' && (
                <div
                  role="alert"
                  style={{
                    marginTop: '4px',
                    padding: '4px 8px',
                    borderRadius: '6px',
                    background: '#fef3f2',
                    color: '#b42318',
                    fontSize: '12px',
                    fontWeight: 600,
                  }}
                >
                  ⚠ Not enough stock at {branch}:{' '}
                  {formatStockNumber(required)} required
                  {rows > 1 ? ' (all rows)' : ''}, only{' '}
                  {formatStockNumber(selected.info.stock)}{' '}
                  available.
                  {otherBranchesWithEnough.length > 0 &&
                    ` Available at ${otherBranchesWithEnough
                      .map(({ branch: other, info }) =>
                        info?.status === 'found'
                          ? `${other} (${formatStockNumber(info.stock)})`
                          : other,
                      )
                      .join(', ')}.`}
                </div>
              )}

            <div style={noteStyle} title={updatedTitle}>
              Stock:{' '}
              {infos.map(
                ({ branch: stockBranch, info }, index) => {
                  const text =
                    info?.status === 'found'
                      ? formatStockNumber(info.stock)
                      : info?.status === 'missing'
                        ? 'not listed'
                        : 'unavailable'

                  return (
                    <span key={stockBranch}>
                      {index > 0 ? ' · ' : ''}
                      <span
                        style={{
                          fontWeight:
                            stockBranch === branch
                              ? 700
                              : 400,
                        }}
                      >
                        {stockBranch}: {text}
                      </span>
                    </span>
                  )
                },
              )}
              {branch && !selected && (
                <span>
                  {' '}
                  · No stock data for {branch}
                </span>
              )}
            </div>
          </>
        )
      }





      /* =========================================
        REMOVE ITEM
      ========================================== */

      const handleRemoveItem = (
        index: number,
      ) => {
        const target = items[index]

        if (target) {
          if (target.imagePreview) {
            URL.revokeObjectURL(target.imagePreview)
          }

          delete fileInputRefs.current[target.id]
        }
        setItems(
          (previousItems) =>
            previousItems
              .filter(
                (
                  _,
                  itemIndex,
                ) =>
                  itemIndex !== index,
              )
              .map(
                (
                  item,
                  itemIndex,
                ) => ({
                  ...item,
                  slNo:
                    itemIndex + 1,
                }),
              ),
        )
      }


      /* =========================================
        ITEM IMAGE (selected here, uploaded on save)
      ========================================== */

      const handleSelectImage = (id: string) => {
        fileInputRefs.current[id]?.click()
      }

      const handleImageChange = async (
        id: string,
        event: React.ChangeEvent<HTMLInputElement>,
      ) => {
        const input = event.target
        const picked = input.files?.[0] ?? null
        input.value = '' // lets the same photo be picked again

        if (!picked) {
          return
        }

        if (!picked.type.startsWith('image/')) {
          setMessage('Please select an image file.')
          setMessageType('error')
          return
        }

        setMessage('')
        setProcessingIds((previous) => [...previous, id])

        try {
          const file = await shrinkImage(picked)

          if (file.size > MAX_IMAGE_MB * 1024 * 1024) {
            setMessage(
              `Image must be smaller than ${MAX_IMAGE_MB} MB.`,
            )
            setMessageType('error')
            return
          }

          const preview = URL.createObjectURL(file)

          setItems((previousItems) => {
            const target = previousItems.find(
              (item) => item.id === id,
            )

            // Item was removed while the photo was processing
            if (!target) {
              URL.revokeObjectURL(preview)
              return previousItems
            }

            if (target.imagePreview) {
              URL.revokeObjectURL(target.imagePreview)
            }

            return previousItems.map((item) =>
              item.id === id
                ? { ...item, imageFile: file, imagePreview: preview }
                : item,
            )
          })
        } catch (error) {
          console.error('Error processing image:', error)
          setMessage('Unable to process the selected image.')
          setMessageType('error')
        } finally {
          setProcessingIds((previous) =>
            previous.filter((itemId) => itemId !== id),
          )
        }
      }

      // Clears both a newly picked photo and a saved one
      const handleRemoveImage = (id: string) => {
        const target = items.find((item) => item.id === id)

        if (target?.imagePreview) {
          URL.revokeObjectURL(target.imagePreview)
        }

        setItems((previousItems) =>
          previousItems.map((item) =>
            item.id === id
              ? {
                  ...item,
                  image: '',
                  imagePublicId: '',
                  imageFile: null,
                  imagePreview: '',
                }
              : item,
          ),
        )
      }


      /* =========================================
        CREATE JOB ORDER
      ========================================== */

      /* =========================================
        STOCK PLAN

        Works out how much to take from which branch.
        If the order's branch is short and another branch
        has the item, the user is asked whether to take the
        missing quantity from the other branch as well.
        Kondotty has no stock data, so nothing is deducted
        for Kondotty orders.
      ========================================== */

      const prepareStockPlan = async (): Promise<
        StockDeduction[]
      > => {
        if (
          !branch ||
          !STOCK_COLLECTION_BY_BRANCH[branch]
        ) {
          return []
        }

        const codes = new Set<string>()

        requiredByCode.forEach((qty, code) => {
          if (qty > 0) {
            codes.add(code)
          }
        })

        originalDeductions.items.forEach((entry) => {
          codes.add(entry.itemCode)
        })

        if (codes.size === 0) {
          return []
        }

        const { stock, uploadedAt } =
          await readStockSnapshot(Array.from(codes))

        // Current stock + what this order already took
        // (edit mode), or null if not in the stock list
        const availableAt = (
          stockBranch: Branch,
          code: string,
        ): number | null => {
          const current = stock.get(
            stockKey(stockBranch, code),
          )

          if (current === null || current === undefined) {
            return null
          }

          return (
            current +
            restoreAmount(
              originalDeductions,
              stockBranch,
              code,
              uploadedAt[stockBranch] ?? null,
            )
          )
        }

        const selectedTakes: StockDeduction[] = []
        const otherTakes: StockDeduction[] = []
        const lines: string[] = []

        requiredByCode.forEach((need, code) => {
          if (need <= 0) {
            return
          }

          const have = availableAt(branch, code) ?? 0
          const fromSelected = Math.min(need, have)

          if (fromSelected > 0) {
            selectedTakes.push({
              branch,
              itemCode: code,
              qty: fromSelected,
            })
          }

          let shortfall = need - fromSelected

          if (shortfall <= 0) {
            return
          }

          const itemName =
            items.find((item) => item.itemCode === code)
              ?.name || code

          const parts: string[] = []

          STOCK_BRANCHES.filter(
            (stockBranch) => stockBranch !== branch,
          ).forEach((stockBranch) => {
            if (shortfall <= 0) {
              return
            }

            const other =
              availableAt(stockBranch, code) ?? 0

            const take = Math.min(shortfall, other)

            if (take > 0) {
              otherTakes.push({
                branch: stockBranch,
                itemCode: code,
                qty: take,
              })

              parts.push(
                `${formatStockNumber(take)} from ${stockBranch} (has ${formatStockNumber(other)})`,
              )

              shortfall -= take
            }
          })

          if (parts.length > 0) {
            lines.push(
              `• ${itemName}: need ${formatStockNumber(need)}, ${branch} has ${formatStockNumber(have)} → take ${parts.join(' + ')}`,
            )
          }
        })

        if (otherTakes.length === 0) {
          return selectedTakes
        }

        const useOtherBranch = window.confirm(
          `Not enough stock at ${branch}:\n\n` +
            `${lines.join('\n')}\n\n` +
            'Do you want to use stock from the other branch as well?\n\n' +
            "OK = Yes, reduce the other branch's stock too\n" +
            `Cancel = No, use only ${branch} stock`,
        )

        return useOtherBranch
          ? [...selectedTakes, ...otherTakes]
          : selectedTakes
      }


      const handleSubmit = async (
        event: React.FormEvent<HTMLFormElement>,
      ) => {
        event.preventDefault()

        setMessage('')


        /* -----------------------------------------
          VALIDATION
        ------------------------------------------ */

        if (!branch) {
          setMessage(
            'Please select a branch.',
          )

          setMessageType('error')

          return
        }


        if (!date) {
          setMessage(
            'Please select the entry date.',
          )

          setMessageType('error')

          return
        }


        if (!expectedDeliveryDate) {
          setMessage(
            'Please select the expected delivery date.',
          )

          setMessageType('error')

          return
        }


        if (
          expectedDeliveryDate < date
        ) {
          setMessage(
            'Expected delivery date cannot be before the entry date.',
          )

          setMessageType('error')

          return
        }


        if (!customerName.trim()) {
          setMessage(
            'Please enter the customer name.',
          )

          setMessageType('error')

          return
        }


        if (!phoneNumber.trim()) {
          setMessage(
            'Please enter the phone number.',
          )

          setMessageType('error')

          return
        }


        if (items.length === 0) {
          setMessage(
            'Please add at least one item.',
          )

          setMessageType('error')

          return
        }


        /*
        * IMPORTANT:
        *
        * Cutting is now included here.
        */
        if (
          !designJob &&
          !printJob &&
          !productionJob &&
          !cuttingJob
        ) {
          setMessage(
            'Please select at least one office job type.',
          )

          setMessageType('error')

          return
        }


        if (
          designJob &&
          !selectedDesigner
        ) {
          setMessage(
            'Please select a designer for the design job.',
          )

          setMessageType('error')

          return
        }


        if (
          printJob &&
          !printBranch
        ) {
          setMessage(
            'Please select a branch for the print job.',
          )

          setMessageType('error')

          return
        }


        if (processingIds.length > 0) {
          setMessage(
            'Please wait, images are still being processed.',
          )

          setMessageType('error')

          return
        }


        const hasNewImages = items.some((item) => item.imageFile)


        /* -----------------------------------------
          START SAVING
        ------------------------------------------ */

        /* -----------------------------------------
          EDIT MODE: update the existing job order
          (order ID, branch, delivery state, adviser
          and created date are left untouched)
        ------------------------------------------ */

        if (isEditMode && editId) {
          setSaving(true)

          /*
          * A department keeps its current status if its
          * job stays selected. Newly selected jobs start
          * as Pending; deselected jobs become Finished.
          */
          const nextStatus = (
            enabled: boolean,
            wasEnabled: unknown,
            statusKey: string,
          ) => {
            if (!enabled) {
              return 'Finished'
            }

            return wasEnabled
              ? originalOrder.statuses[statusKey] ?? 'Pending'
              : 'Pending'
          }

          try {
            const stockPlan = await prepareStockPlan()

            // Upload BEFORE the transaction (it must not wait on
            // slow uploads, and it may be retried)
            if (hasNewImages) {
              setSavingStep('Uploading images...')
            }

            const savedItems = await uploadItemImages(items)

            setSavingStep('')

            await runTransaction(
              db,
              async (transaction) => {
            // Reads first: put back the old stock deduction and
            // take the new one, then write everything together.
            const stockTx = await prepareStockTransaction(
              transaction,
              stockPlan,
              originalDeductions,
            )

            transaction.update(
              doc(db, 'job_orders', editId),
              {
                stockDeductions: stockTx.actual,
                stockDeductedAt: Timestamp.now(),

                date,
                expectedDeliveryDate,

                'customer.name': customerName.trim(),
                'customer.companyName': companyName.trim(),
                'customer.phoneNumber': phoneNumber.trim(),
                'customer.whatsappNumber':
                  whatsappNumber.trim(),
                'customer.place': place.trim(),

                items: savedItems,

                'officeInfo.designJob': designJob,
                'officeInfo.designer':
                  designJob ? selectedDesigner : null,
                'officeInfo.printJob': printJob,
                'officeInfo.printBranch':
                  printJob ? printBranch : null,
                'officeInfo.productionJob': productionJob,
                'officeInfo.cuttingJob': cuttingJob,

                'statuses.design': nextStatus(
                  designJob,
                  originalOrder.officeInfo.designJob,
                  'design',
                ),
                'statuses.print': nextStatus(
                  printJob,
                  originalOrder.officeInfo.printJob,
                  'print',
                ),
                'statuses.production': nextStatus(
                  productionJob,
                  originalOrder.officeInfo.productionJob,
                  'production',
                ),
                'statuses.cutting': nextStatus(
                  cuttingJob,
                  originalOrder.officeInfo.cuttingJob,
                  'cutting',
                ),

                updatedAt: serverTimestamp(),

                updatedBy: {
                  name: user.name,
                  username: user.username,
                },
              },
            )

            stockTx.apply()
              },
            )

            setMessage(
              `Job Order ${orderIdLabel} updated successfully.`,
            )

            setMessageType('success')

            setTimeout(() => {
              navigate('/departments/sales')
            }, 700)
          } catch (error) {
            console.error(
              'Error updating job order:',
              error,
            )

            setMessage(
              error instanceof Error &&
                /image|Cloudinary/i.test(error.message)
                ? error.message
                : 'Unable to update the job order. Please try again.',
            )

            setMessageType('error')
          } finally {
            setSaving(false)
            setSavingStep('')
          }

          return
        }


        setSaving(true)

        try {
          /*
          * Each branch has its own counter so order IDs are
          * numbered independently: KPT/1, KDY/1, SBY/1, etc.
          * The transaction prevents duplicate numbers when
          * multiple users create orders simultaneously.
          */

          const branchCode = BRANCH_CODES[branch]
          const counterRef = doc(
            db,
            'counters',
            `jobOrders_${branchCode}`,
          )

          const jobOrderRef = doc(
            collection(db, 'job_orders'),
          )

          // Stock to take (asks about other branches if needed)
          const stockPlan = await prepareStockPlan()

          if (hasNewImages) {
            setSavingStep('Uploading images...')
          }

          const savedItems = await uploadItemImages(items)

          setSavingStep('')

          let newOrderId = 1

          await runTransaction(
            db,
            async (transaction) => {
              const counterSnapshot = await transaction.get(counterRef)

              // All reads must happen before any write
              const stockTx = await prepareStockTransaction(
                transaction,
                stockPlan,
                NO_PREVIOUS_DEDUCTIONS,
              )

              if (!counterSnapshot.exists()) {
                newOrderId = 1
                transaction.set(counterRef, {
                  lastOrderId: newOrderId,
                })
              } else {
                const lastOrderId = Number(
                  counterSnapshot.data().lastOrderId,
                )

                newOrderId = Number.isFinite(lastOrderId)
                  ? lastOrderId + 1
                  : 1

                transaction.update(counterRef, {
                  lastOrderId: newOrderId,
                })
              }


              /*
              * Create job order
              */
              transaction.set(
                jobOrderRef,
                {
                  /* =========================
                    ORDER
                  ========================== */

                  orderId:
                    `${branchCode}/${newOrderId}`,


                  /* =========================
                    BRANCH
                  ========================== */

                  branch,


                  /* =========================
                    DATES
                  ========================== */

                  date,

                  expectedDeliveryDate,


                  /* =========================
                    CUSTOMER
                  ========================== */

                  customer: {
                    name:
                      customerName.trim(),

                    companyName:
                      companyName.trim(),

                    phoneNumber:
                      phoneNumber.trim(),

                    whatsappNumber:
                      whatsappNumber.trim(),

                    place:
                      place.trim(),
                  },


                  /* =========================
                    ITEMS
                  ========================== */

                  items: savedItems,


                  /* =========================
                    OFFICE INFORMATION
                  ========================== */

                  officeInfo: {
                    /*
                    * DESIGN
                    */
                    designJob,

                    designer:
                      designJob
                        ? selectedDesigner
                        : null,


                    /*
                    * PRINT
                    */
                    printJob,

                    printBranch:
                      printJob
                        ? printBranch
                        : null,


                    /*
                    * PRODUCTION
                    */
                    productionJob,


                    /*
                    * CUTTING
                    *
                    * NEW
                    */
                    cuttingJob,
                  },


                  /* =========================
                    STATUSES
                  ========================== */

                  statuses: {
                    /*
                    * DESIGN
                    */
                    design:
                      designJob
                        ? 'Pending'
                        : 'Finished',


                    /*
                    * PRINT
                    */
                    print:
                      printJob
                        ? 'Pending'
                        : 'Finished',


                    /*
                    * PRODUCTION
                    */
                    production:
                      productionJob
                        ? 'Pending'
                        : 'Finished',


                    /*
                    * CUTTING
                    *
                    * NEW
                    */
                    cutting:
                      cuttingJob
                        ? 'Pending'
                        : 'Finished',
                  },


                  /* =========================
                    DELIVERY
                  ========================== */

                  delivered: false,


                  /* =========================
                    CUSTOMER ADVISER
                  ========================== */

                  customerAdviser: {
                    name:
                      user.name,

                    username:
                      user.username,
                  },


                  /* =========================
                    CREATED AT
                  ========================== */

                  /* =========================
                    STOCK TAKEN BY THIS ORDER
                  ========================== */

                  stockDeductions: stockTx.actual,

                  stockDeductedAt: Timestamp.now(),


                  createdAt:
                    serverTimestamp(),
                },
              )

              stockTx.apply()
            },
          )


          /* -----------------------------------------
            SUCCESS
          ------------------------------------------ */

          setMessage(
            `Job Order #${newOrderId} created successfully.`,
          )

          setMessageType('success')


          /*
          * Return to Sales after
          * displaying success message.
          */
          setTimeout(() => {
            navigate(
              '/departments/sales',
            )
          }, 700)

        } catch (error) {
          console.error(
            'Error creating job order:',
            error,
          )

          setMessage(
              error instanceof Error &&
                /image|Cloudinary/i.test(error.message)
                ? error.message
                : 'Unable to create the job order. Please try again.',
            )

          setMessageType('error')
        } finally {
          setSaving(false)
          setSavingStep('')
        }
      }


      /* =========================================
        RENDER
      ========================================== */

      return (
        <div className="department-page">

          <div className="department-container">


            {/* =====================================
                HEADER
            ====================================== */}

            <div className="department-header">

              <div>

                <h1>
                  {isEditMode
                    ? `Edit Job Order${
                        orderIdLabel
                          ? ` ${orderIdLabel}`
                          : ''
                      }`
                    : 'Create Job Order'}
                </h1>

                <p>
                  {isEditMode
                    ? 'Update this customer job order'
                    : 'Create a new customer job order'}
                </p>

              </div>


              <button
                type="button"
                className="department-back-button"
                onClick={() =>
                  navigate(
                    '/departments/sales',
                  )
                }
              >
                ← Back to Sales
              </button>
                <button
              type="button"
              className="measurement-go-home-button"
              onClick={() => navigate('/')}
            >
              ← Go to Home
            </button>
            </div>


            {/* =====================================
                BRANCH SELECTION
            ====================================== */}

            {isEditMode && !branch && (loadingOrder || message) && (

              <div className="form-message">
                {loadingOrder
                  ? 'Loading job order...'
                  : message}
              </div>

            )}


            {!branch && !isEditMode && (

              <section className="department-content">

                <div
                  style={{
                    maxWidth:
                      '650px',

                    margin:
                      '0 auto',
                  }}
                >

                  <h2
                    style={{
                      textAlign:
                        'center',

                      marginBottom:
                        '8px',
                    }}
                  >
                    Select Branch
                  </h2>


                  <p
                    style={{
                      textAlign:
                        'center',

                      color:
                        '#64748b',

                      marginBottom:
                        '30px',
                    }}
                  >
                    Select the branch for this job
                    order before continuing.
                  </p>


                  <div
                    style={{
                      display:
                        'grid',

                      gridTemplateColumns:
                        'repeat(3, 1fr)',

                      gap:
                        '15px',
                    }}
                  >

                    {BRANCHES.map(
                      (
                        branchOption,
                      ) => (

                        <button
                          key={
                            branchOption
                          }
                          type="button"
                          onClick={() =>
                            setBranch(
                              branchOption,
                            )
                          }
                          style={{
                            padding:
                              '25px 15px',

                            border:
                              '1px solid #cbd5e1',

                            borderRadius:
                              '12px',

                            background:
                              'white',

                            color:
                              '#172033',

                            fontSize:
                              '16px',

                            fontWeight:
                              600,

                            cursor:
                              'pointer',

                            boxShadow:
                              '0 3px 10px rgba(0,0,0,0.06)',
                          }}
                        >
                          {
                            branchOption
                          }
                        </button>

                      ),
                    )}

                  </div>

                </div>

              </section>

            )}


            {/* =====================================
                MAIN FORM
            ====================================== */}

            {branch && (

              <form
                onSubmit={
                  handleSubmit
                }
              >


                {/* =================================
                    SELECTED BRANCH
                ================================== */}

                <section className="department-section">

                  <div
                    style={{
                      display:
                        'flex',

                      justifyContent:
                        'space-between',

                      alignItems:
                        'center',

                      gap:
                        '15px',

                      flexWrap:
                        'wrap',
                    }}
                  >

                    <div>

                      <h2>
                        Branch
                      </h2>

                      <p
                        style={{
                          margin:
                            '5px 0 0',

                          color:
                            '#64748b',
                        }}
                      >
                        {isEditMode
                          ? 'Branch cannot be changed on an existing job order.'
                          : 'Job order will be created under this branch.'}
                      </p>

                    </div>


                    {!isEditMode && (
                      <button
                        type="button"
                        className="department-back-button"
                        onClick={() =>
                          setBranch('')
                        }
                      >
                        Change Branch
                      </button>
                    )}

                  </div>


                  <div
                    style={{
                      marginTop:
                        '15px',

                      padding:
                        '14px 18px',

                      background:
                        '#eff6ff',

                      borderRadius:
                        '10px',

                      color:
                        '#1d4ed8',

                      fontWeight:
                        700,
                    }}
                  >
                    {branch}
                  </div>

                </section>


                {/* =================================
                    CUSTOMER DETAILS
                ================================== */}

                <section className="department-section">

                  <h2>
                    1. Customer Details
                  </h2>


                  <div className="form-grid">


                    {/* ENTRY DATE */}

                    <div className="input-group">

                      <label htmlFor="date">
                        Entry Date
                      </label>

                      <input
                        id="date"
                        type="date"
                        value={
                          date
                        }
                        onChange={(
                          event,
                        ) =>
                          setDate(
                            event.target
                              .value,
                          )
                        }
                      />

                    </div>


                    {/* EXPECTED DELIVERY */}

                    <div className="input-group">

                      <label htmlFor="expectedDeliveryDate">
                        Expected Delivery Date
                      </label>

                      <input
                        id="expectedDeliveryDate"
                        type="date"
                        min={date}
                        value={
                          expectedDeliveryDate
                        }
                        onChange={(
                          event,
                        ) =>
                          setExpectedDeliveryDate(
                            event.target
                              .value,
                          )
                        }
                      />

                    </div>


                    {/* CUSTOMER NAME */}

                    <div className="input-group">

                      <label htmlFor="customerName">
                        Name of Customer
                      </label>

                      <input
                        id="customerName"
                        type="text"
                        placeholder="Enter customer name"
                        value={
                          customerName
                        }
                        onChange={(
                          event,
                        ) =>
                          setCustomerName(
                            event.target
                              .value,
                          )
                        }
                      />

                    </div>


                    {/* COMPANY */}

                    <div className="input-group">

                      <label htmlFor="companyName">
                        Name of Company
                      </label>

                      <input
                        id="companyName"
                        type="text"
                        placeholder="Enter company name"
                        value={
                          companyName
                        }
                        onChange={(
                          event,
                        ) =>
                          setCompanyName(
                            event.target
                              .value,
                          )
                        }
                      />

                    </div>


                    {/* PHONE */}

                    <div className="input-group">

                      <label htmlFor="phoneNumber">
                        Phone Number
                      </label>

                      <input
                        id="phoneNumber"
                        type="tel"
                        placeholder="Enter phone number"
                        value={
                          phoneNumber
                        }
                        onChange={(
                          event,
                        ) =>
                          setPhoneNumber(
                            event.target
                              .value,
                          )
                        }
                      />

                    </div>


                    {/* WHATSAPP */}

                    <div className="input-group">

                      <label htmlFor="whatsappNumber">
                        WhatsApp Number
                      </label>

                      <input
                        id="whatsappNumber"
                        type="tel"
                        placeholder="Enter WhatsApp number"
                        value={
                          whatsappNumber
                        }
                        onChange={(
                          event,
                        ) =>
                          setWhatsappNumber(
                            event.target
                              .value,
                          )
                        }
                      />

                    </div>


                    {/* PLACE */}

                    <div className="input-group">

                      <label htmlFor="place">
                        Place
                      </label>

                      <input
                        id="place"
                        type="text"
                        placeholder="Enter place"
                        value={place}
                        onChange={(
                          event,
                        ) =>
                          setPlace(
                            event.target
                              .value,
                          )
                        }
                      />

                    </div>

                  </div>

                </section>


                {/* =================================
                    ITEMS
                ================================== */}

                <section className="department-section">

                  <div className="section-heading-row">

                    <div>

                      <h2>
                        2. Items Details
                      </h2>

                      <p>
                        Add the items included
                        in this job order.
                      </p>

                    </div>


                    <button
                      type="button"
                      className="add-item-button"
                      onClick={
                        handleAddItem
                      }
                      disabled={saving}
                    >
                      + Add Item
                    </button>

                  </div>


                  {items.length === 0 ? (

                    <div className="empty-items">
                      No items added yet.
                    </div>

                  ) : (

                    <div className="items-table-wrapper">

                      <table className="items-table">

                        <thead>

                          <tr>

                            <th>
                              Sl No
                            </th>

                            <th>
                              Name of Item
                            </th>

                            <th>
                              Width
                            </th>

                            <th>
                              Height
                            </th>

                            <th>
                              Qty
                            </th>

                            <th>
                              Price
                            </th>

                            <th>
                              Remarks
                            </th>

                            <th>
                              Image
                            </th>

                            <th>
                              Action
                            </th>

                          </tr>

                        </thead>


                        <tbody>

                          {items.map(
                            (
                              item,
                              index,
                            ) => (

                              <tr key={item.id}>

                                <td className="sl-number">
                                  {
                                    item.slNo
                                  }
                                </td>


                                <td>

                                  <input
                                    type="text"
                                    placeholder="Item name"
                                    autoComplete="off"
                                    value={
                                      item.name
                                    }
                                    onFocus={() =>
                                      setActiveSuggestRow(
                                        index,
                                      )
                                    }
                                    onBlur={() =>
                                      setActiveSuggestRow(
                                        (previous) =>
                                          previous === index
                                            ? null
                                            : previous,
                                      )
                                    }
                                    onKeyDown={(
                                      event,
                                    ) => {
                                      if (
                                        event.key ===
                                        'Escape'
                                      ) {
                                        setActiveSuggestRow(
                                          null,
                                        )
                                      }
                                    }}
                                    onChange={(
                                      event,
                                    ) => {
                                      handleNameChange(
                                        index,
                                        event
                                          .target
                                          .value,
                                      )

                                      setActiveSuggestRow(
                                        index,
                                      )
                                    }}
                                  />

                                  {activeSuggestRow ===
                                    index &&
                                    getSuggestions(item)
                                      .length > 0 && (
                                      <div
                                        style={{
                                          marginTop: '4px',
                                          border:
                                            '1px solid #d0d5dd',
                                          borderRadius: '8px',
                                          background: '#fff',
                                          overflow: 'hidden',
                                        }}
                                      >
                                        {getSuggestions(
                                          item,
                                        ).map((entry) => (
                                          <button
                                            type="button"
                                            key={`${entry.itemCode}-${entry.name}`}
                                            onMouseDown={(
                                              event,
                                            ) => {
                                              // keep focus so the
                                              // click is not lost
                                              event.preventDefault()

                                              handlePickPriceItem(
                                                index,
                                                entry,
                                              )
                                            }}
                                            style={{
                                              display: 'block',
                                              width: '100%',
                                              textAlign: 'left',
                                              padding:
                                                '6px 10px',
                                              border: 0,
                                              borderBottom:
                                                '1px solid #f2f4f7',
                                              background:
                                                'transparent',
                                              cursor: 'pointer',
                                              fontSize: '13px',
                                            }}
                                          >
                                            <strong>
                                              {entry.name}
                                            </strong>

                                            <span
                                              style={{
                                                display: 'block',
                                                fontSize: '11px',
                                                color: '#667085',
                                              }}
                                            >
                                              {[
                                                entry.itemCode,
                                                entry.batchCode,
                                                entry.price
                                                  ? `₹${entry.price}`
                                                  : 'no price',
                                              ]
                                                .filter(Boolean)
                                                .join(' · ')}
                                            </span>
                                          </button>
                                        ))}
                                      </div>
                                    )}

                                  {renderStockNote(item)}

                                </td>


                                <td>

                                  <input
                                    type="number"
                                    min="0"
                                    step="any"
                                    placeholder="Width"
                                    value={
                                      item.width
                                    }
                                    onChange={(
                                      event,
                                    ) =>
                                      handleItemChange(
                                        index,
                                        'width',
                                        event
                                          .target
                                          .value,
                                      )
                                    }
                                  />

                                </td>


                                <td>

                                  <input
                                    type="number"
                                    min="0"
                                    step="any"
                                    placeholder="Height"
                                    value={
                                      item.height
                                    }
                                    onChange={(
                                      event,
                                    ) =>
                                      handleItemChange(
                                        index,
                                        'height',
                                        event
                                          .target
                                          .value,
                                      )
                                    }
                                  />

                                </td>


                                <td>

                                  <input
                                    type="number"
                                    min="1"
                                    placeholder="Qty"
                                    value={
                                      item.qty
                                    }
                                    onChange={(
                                      event,
                                    ) =>
                                      handleItemChange(
                                        index,
                                        'qty',
                                        event
                                          .target
                                          .value,
                                      )
                                    }
                                  />

                                </td>


                                <td>

                                  <input
                                    type="number"
                                    min="0"
                                    step="0.01"
                                    placeholder="Price"
                                    value={
                                      item.price
                                    }
                                    onChange={(
                                      event,
                                    ) =>
                                      handleItemChange(
                                        index,
                                        'price',
                                        event
                                          .target
                                          .value,
                                      )
                                    }
                                  />

                                </td>


                                <td>

                                  <input
                                    type="text"
                                    placeholder="Remarks"
                                    value={
                                      item.remarks
                                    }
                                    onChange={(
                                      event,
                                    ) =>
                                      handleItemChange(
                                        index,
                                        'remarks',
                                        event
                                          .target
                                          .value,
                                      )
                                    }
                                  />

                                </td>


                                {/* ITEM IMAGE (uploaded to Cloudinary on save) */}
                                <td>

                                  <input
                                    ref={(element) => {
                                      fileInputRefs.current[item.id] = element
                                    }}
                                    type="file"
                                    accept="image/*"
                                    onChange={(event) =>
                                      void handleImageChange(item.id, event)
                                    }
                                    style={{ display: 'none' }}
                                  />

                                  {processingIds.includes(item.id) ? (
                                    <span style={{ fontSize: '12px' }}>
                                      Processing...
                                    </span>
                                  ) : item.imagePreview || item.image ? (
                                    <div
                                      style={{
                                        display: 'flex',
                                        flexDirection: 'column',
                                        alignItems: 'center',
                                        gap: '6px',
                                      }}
                                    >
                                      <img
                                        src={
                                          item.imagePreview ||
                                          optimizedUrl(item.image, 200)
                                        }
                                        alt={`Item ${item.slNo}`}
                                        style={{
                                          width: '70px',
                                          height: '70px',
                                          objectFit: 'cover',
                                          borderRadius: '8px',
                                          border: '1px solid #ccc',
                                        }}
                                      />

                                      <button
                                        type="button"
                                        onClick={() =>
                                          handleSelectImage(item.id)
                                        }
                                        disabled={saving}
                                        style={{ fontSize: '12px' }}
                                      >
                                        Change
                                      </button>

                                      <button
                                        type="button"
                                        onClick={() =>
                                          handleRemoveImage(item.id)
                                        }
                                        disabled={saving}
                                        style={{
                                          fontSize: '12px',
                                          color: '#d00',
                                        }}
                                      >
                                        Remove
                                      </button>
                                    </div>
                                  ) : (
                                    <button
                                      type="button"
                                      className="select-image-button"
                                      onClick={() =>
                                        handleSelectImage(item.id)
                                      }
                                      disabled={saving}
                                    >
                                      📷 Select Image
                                    </button>
                                  )}

                                </td>


                                <td>

                                  <button
                                    type="button"
                                    className="remove-item-button"
                                    onClick={() =>
                                      handleRemoveItem(
                                        index,
                                      )
                                    }
                                    disabled={saving}
                                  >
                                    Remove
                                  </button>

                                </td>

                              </tr>

                            ),
                          )}

                        </tbody>

                      </table>

                    </div>

                  )}

                </section>


                {/* =================================
                    OFFICE INFORMATION
                ================================== */}

                <section className="department-section">

                  <h2>
                    3. Office Information
                  </h2>


                  <div className="job-options">


                    {/* =================================
                        DESIGN JOB
                    ================================== */}

                    <label className="checkbox-option">

                      <input
                        type="checkbox"
                        checked={
                          designJob
                        }
                        onChange={(
                          event,
                        ) =>
                          setDesignJob(
                            event.target
                              .checked,
                          )
                        }
                      />

                      <span>
                        Design Job
                      </span>

                    </label>


                    {/* =================================
                        PRINT JOB
                    ================================== */}

                    <label className="checkbox-option">

                      <input
                        type="checkbox"
                        checked={
                          printJob
                        }
                        onChange={(
                          event,
                        ) =>
                          setPrintJob(
                            event.target
                              .checked,
                          )
                        }
                      />

                      <span>
                        Print Job
                      </span>

                    </label>


                    {/* =================================
                        PRODUCTION JOB
                    ================================== */}

                    <label className="checkbox-option">

                      <input
                        type="checkbox"
                        checked={
                          productionJob
                        }
                        onChange={(
                          event,
                        ) =>
                          setProductionJob(
                            event.target
                              .checked,
                          )
                        }
                      />

                      <span>
                        Production Job
                      </span>

                    </label>


                    {/* =================================
                        CUTTING JOB
                    ================================== */}

                    <label className="checkbox-option">

                      <input
                        type="checkbox"
                        checked={
                          cuttingJob
                        }
                        onChange={(
                          event,
                        ) =>
                          setCuttingJob(
                            event.target
                              .checked,
                          )
                        }
                      />

                      <span>
                        Cutting Job
                      </span>

                    </label>

                  </div>


                  {/* =================================
                      DESIGNER SELECTION
                  ================================== */}

                  {designJob && (

                    <div className="designer-selection">

                      <label htmlFor="designer">
                        Select Designer
                      </label>


                      <select
                        id="designer"
                        value={
                          selectedDesigner
                        }
                        onChange={(
                          event,
                        ) =>
                          setSelectedDesigner(
                            event.target
                              .value,
                          )
                        }
                        disabled={
                          loadingDesigners
                        }
                      >

                        <option value="">
                          {loadingDesigners
                            ? 'Loading designers...'
                            : 'Select a designer'}
                        </option>


                        {designers.map(
                          (
                            designer,
                          ) => (

                            <option
                              key={
                                designer.id
                              }
                              value={
                                designer.name
                              }
                            >
                              {
                                designer.name
                              }{' '}
                              (
                              {
                                designer.username
                              }
                              )
                            </option>

                          ),
                        )}

                      </select>


                      {!loadingDesigners &&
                        designers.length ===
                          0 && (

                          <p className="field-help">
                            No designers found.
                          </p>

                        )}

                    </div>

                  )}


                  {/* =================================
                      PRINT BRANCH
                  ================================== */}

                  {printJob && (

                    <div className="designer-selection">

                      <label htmlFor="printBranch">
                        Select Print Branch
                      </label>


                      <select
                        id="printBranch"
                        value={
                          printBranch
                        }
                        onChange={(
                          event,
                        ) =>
                          setPrintBranch(
                            event.target
                              .value as
                              Branch | '',
                          )
                        }
                      >

                        <option value="">
                          Select a print branch
                        </option>


                        {BRANCHES.map(
                          (
                            branchOption,
                          ) => (

                            <option
                              key={
                                branchOption
                              }
                              value={
                                branchOption
                              }
                            >
                              {
                                branchOption
                              }
                            </option>

                          ),
                        )}

                      </select>

                    </div>

                  )}


                  {/* =================================
                      CUSTOMER ADVISER
                  ================================== */}

                  <div className="customer-adviser">

                    <label>
                      Customer Adviser
                    </label>


                    <input
                      type="text"
                      value={
                        user.name
                      }
                      readOnly
                    />


                    <small>
                      Logged in as{' '}
                      {
                        user.username
                      }
                    </small>

                  </div>

                </section>


                {/* =================================
                    MESSAGE
                ================================== */}

                {message && (

                  <div
                    className="form-message"
                    style={{
                      background:
                        messageType ===
                        'success'
                          ? '#dcfce7'
                          : undefined,

                      color:
                        messageType ===
                        'success'
                          ? '#166534'
                          : undefined,
                    }}
                  >
                    {message}
                  </div>

                )}


                {/* =================================
                    FORM ACTIONS
                ================================== */}

                <div className="form-actions">

                  <button
                    type="button"
                    className="cancel-button"
                    onClick={() =>
                      navigate(
                        '/departments/sales',
                      )
                    }
                    disabled={saving}
                  >
                    Cancel
                  </button>


                  <button
                    type="submit"
                    className="submit-job-button"
                    disabled={saving || processingIds.length > 0}
                  >
                    {saving
                      ? savingStep
                        ? savingStep
                        : isEditMode
                        ? 'Saving Changes...'
                        : 'Creating Job Order...'
                      : isEditMode
                        ? 'Save Changes'
                        : 'Create Job Order'}
                  </button>

                </div>

              </form>

            )}

          </div>

        </div>
      )
    }

    export default JobOrder