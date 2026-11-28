import { ChangeEvent, FormEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  runTransaction,
  serverTimestamp,
  setDoc,
} from 'firebase/firestore'
import { db } from '../../firebase'
import './PriceView.css'

// =========================================
// TYPES
// =========================================

type SignageDoc = {
  docId: string // actual Firestore document ID (may be a legacy, non-normalized ID)
  itemCode: string
  barcode: string
  imageUrl: string
  imagePublicId: string
  price?: string
  category: string // '' for items saved without a category
}

type PriceInfo = { code: string; name: string; price: string }

type SignageCard = SignageDoc & {
  name: string
  price: string
  kalpettaStock: number
  batheryStock: number
  totalStock: number
  isDuplicate: boolean
}

// =========================================
// CONSTANTS
// =========================================

// Firestore collection that stores the signage material records.
const SIGNAGE_COLLECTION = 'signageMaterials'

// Cloudinary folder for signage photos. Spelling must match the folder name in Cloudinary.
const CLOUDINARY_FOLDER = 'Signage Meterials'

// Edit this list to match your real categories.
const CATEGORIES = [
  'SMPS',
  'LED',
'Reflective Tapes',
'Double Sided Tapes',
'Gum',
'Pasting Tools',
  
] as const

const ALL_CATEGORIES = 'All'
const UNCATEGORIZED = 'Uncategorized' // items that have no category yet

// =========================================
// HELPERS
// =========================================

// Item codes are matched ignoring case and surrounding/inner spaces: "ABC" = "abc" = " Abc ".
const normalizeCode = (value: string) => value.trim().toLowerCase()

// Same item code (any case) => same document ID => Firestore can never hold two.
const docIdFor = (code: string) => encodeURIComponent(normalizeCode(code))

const slugify = (value: string) =>
  value
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '')

const formatNumber = (value: number) =>
  new Intl.NumberFormat('en-IN', { maximumFractionDigits: 2 }).format(value)

const formatPrice = (value: string) => {
  const parsed = Number(value.replace(/,/g, ''))
  if (!value || !Number.isFinite(parsed)) return '—'
  return `₹${new Intl.NumberFormat('en-IN', { maximumFractionDigits: 2 }).format(parsed)}`
}

// Serves a smaller, auto-converted (WebP/AVIF) version of the Cloudinary image.
const optimizedUrl = (url: string, width = 500) =>
  url.includes('/upload/')
    ? url.replace('/upload/', `/upload/f_auto,q_auto,w_${width}/`)
    : url

const MAX_IMAGE_MB = 5
const MAX_DIMENSION = 1600

// Phone photos are often 4-8 MB. Shrink to max 1600px JPEG before upload.
async function shrinkImage(file: File): Promise<File> {
  try {
    const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' })
    const scale = Math.min(1, MAX_DIMENSION / Math.max(bitmap.width, bitmap.height))
    const canvas = document.createElement('canvas')
    canvas.width = Math.round(bitmap.width * scale)
    canvas.height = Math.round(bitmap.height * scale)
    canvas.getContext('2d')?.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
    bitmap.close()

    const blob = await new Promise<Blob | null>(resolve =>
      canvas.toBlob(resolve, 'image/jpeg', 0.85),
    )
    if (!blob || blob.size >= file.size) return file
    return new File([blob], file.name.replace(/\.[^.]+$/, '') + '.jpg', { type: 'image/jpeg' })
  } catch {
    return file
  }
}

async function uploadToCloudinary(file: File, itemCode: string) {
  const cloudName = import.meta.env.VITE_CLOUDINARY_CLOUD_NAME
  const preset = import.meta.env.VITE_CLOUDINARY_UPLOAD_PRESET

  if (!cloudName || !preset) {
    throw new Error('Cloudinary is not configured. Check your .env file.')
  }

  const form = new FormData()
  form.append('file', file)
  form.append('upload_preset', preset)
  // Image file name = item code (timestamp avoids clashes on unsigned uploads)
  form.append('public_id', `signage-${slugify(itemCode)}-${Date.now()}`)
  // Save into the "Signage Meterials" folder in Cloudinary (name must match exactly)
  form.append('folder', CLOUDINARY_FOLDER)

  const response = await fetch(
    `https://api.cloudinary.com/v1_1/${cloudName}/image/upload`,
    { method: 'POST', body: form },
  )

  if (!response.ok) {
    throw new Error('Image upload failed. Check the Cloudinary preset (must be Unsigned).')
  }

  const data = await response.json()
  return { url: data.secure_url as string, publicId: data.public_id as string }
}

// =========================================
// COMPONENT
// =========================================

function SignageView() {
  const [items, setItems] = useState<SignageDoc[]>([])
  const [prices, setPrices] = useState<Map<string, PriceInfo>>(new Map())
  const [kalpetta, setKalpetta] = useState<Map<string, { stock: number; barcode: string }>>(new Map())
  const [bathery, setBathery] = useState<Map<string, { stock: number; barcode: string }>>(new Map())

  const [search, setSearch] = useState('')
  const [categoryFilter, setCategoryFilter] = useState<string>(ALL_CATEGORIES)
  const [loading, setLoading] = useState(true)
  const [message, setMessage] = useState('')
  const [messageType, setMessageType] = useState<'success' | 'error'>('success')

  // form state
  const [showForm, setShowForm] = useState(false)
  const [editingItem, setEditingItem] = useState<SignageDoc | null>(null)
  const [saving, setSaving] = useState(false)
  const [deletingDocId, setDeletingDocId] = useState('')
  const [formItemCode, setFormItemCode] = useState('')
  const [formCategory, setFormCategory] = useState('')
  const [formBarcode, setFormBarcode] = useState('')
  const [formPrice, setFormPrice] = useState('')
  const [formFile, setFormFile] = useState<File | null>(null)
  const [preview, setPreview] = useState('')
  const [formError, setFormError] = useState('')
  const [showSuggestions, setShowSuggestions] = useState(false)
  const [barcodeAuto, setBarcodeAuto] = useState(false)
  const cameraInputRef = useRef<HTMLInputElement>(null)
  const galleryInputRef = useRef<HTMLInputElement>(null)
  const [showCamera, setShowCamera] = useState(false)
  const [cameraError, setCameraError] = useState('')
  const videoRef = useRef<HTMLVideoElement>(null)

  // =========================================
  // LOAD DATA
  // =========================================

  const loadAll = useCallback(async () => {
    setLoading(true)
    try {
      const [signageSnap, priceSnap, kalpettaSnap, batherySnap] = await Promise.all([
        getDocs(collection(db, SIGNAGE_COLLECTION)),
        getDocs(collection(db, 'priceList')),
        getDocs(collection(db, 'stockKalpetta')),
        getDocs(collection(db, 'stockBathery')),
      ])

      setItems(
        signageSnap.docs.map(d => {
          const data = d.data()
          return {
            docId: d.id,
            itemCode: String(data.itemCode ?? ''),
            barcode: String(data.barcode ?? ''),
            imageUrl: String(data.imageUrl ?? ''),
            imagePublicId: String(data.imagePublicId ?? ''),
            price: String(data.price ?? ''),
            category: String(data.category ?? ''),
          }
        }),
      )

      // Price list: first row found for an item code is used.
      const priceMap = new Map<string, PriceInfo>()
      priceSnap.docs.forEach(d => {
        const data = d.data()
        const key = normalizeCode(String(data.itemcode ?? ''))
        if (key && !priceMap.has(key)) {
          priceMap.set(key, {
            code: String(data.itemcode ?? '').trim(),
            name: String(data.itemname ?? ''),
            price: String(data.retailRate ?? ''),
          })
        }
      })
      setPrices(priceMap)

      const toStockMap = (docs: typeof kalpettaSnap.docs) => {
        const map = new Map<string, { stock: number; barcode: string }>()
        docs.forEach(d => {
          const data = d.data()
          const key = normalizeCode(String(data.itemCode ?? d.id))
          if (key) {
            map.set(key, {
              stock: Number(data.stock ?? 0),
              barcode: String(data.barcode ?? ''),
            })
          }
        })
        return map
      }
      setKalpetta(toStockMap(kalpettaSnap.docs))
      setBathery(toStockMap(batherySnap.docs))
    } catch (error) {
      console.error('Error loading signage data:', error)
      setMessage('Failed to load data from Firestore.')
      setMessageType('error')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadAll()
  }, [loadAll])

  // Local preview of the selected photo
  useEffect(() => {
    if (!formFile) {
      setPreview('')
      return
    }
    const objectUrl = URL.createObjectURL(formFile)
    setPreview(objectUrl)
    return () => URL.revokeObjectURL(objectUrl)
  }, [formFile])

  // =========================================
  // DUPLICATE DETECTION
  // =========================================

  // Normalized codes that already exist in the list (any case).
  const existingCodes = useMemo(
    () => new Set(items.map(m => normalizeCode(m.itemCode))),
    [items],
  )

  // Legacy duplicates already in the database (e.g. "ABC" and "abc" saved separately).
  const duplicateCodes = useMemo(() => {
    const counts = new Map<string, number>()
    items.forEach(m => {
      const key = normalizeCode(m.itemCode)
      counts.set(key, (counts.get(key) ?? 0) + 1)
    })
    return new Set([...counts.entries()].filter(([, n]) => n > 1).map(([key]) => key))
  }, [items])

  // Live check inside the form (only when ADDING; edit mode keeps its own code).
  const isDuplicate = !editingItem && !!formItemCode.trim() && existingCodes.has(normalizeCode(formItemCode))

  // =========================================
  // JOIN ITEMS + PRICE + STOCK
  // =========================================

  const cards: SignageCard[] = useMemo(() => {
    return items
      .map(item => {
        const key = normalizeCode(item.itemCode)
        const priceInfo = prices.get(key)
        const kal = kalpetta.get(key)
        const bat = bathery.get(key)
        const kalpettaStock = kal?.stock ?? 0
        const batheryStock = bat?.stock ?? 0

        return {
          ...item,
          // If no barcode was typed, fall back to the barcode in the stock CSV.
          barcode: item.barcode || kal?.barcode || bat?.barcode || '',
          name: priceInfo?.name ?? '',
          price: item.price || priceInfo?.price || '',
          kalpettaStock,
          batheryStock,
          totalStock: kalpettaStock + batheryStock,
          isDuplicate: duplicateCodes.has(key),
        }
      })
      .sort((a, b) =>
        a.itemCode.localeCompare(b.itemCode, undefined, { numeric: true, sensitivity: 'base' }),
      )
  }, [items, prices, kalpetta, bathery, duplicateCodes])

  const filteredCards = useMemo(() => {
    const query = search.trim().toLowerCase()
    return cards.filter(item => {
      const matchesCategory =
        categoryFilter === ALL_CATEGORIES ||
        (categoryFilter === UNCATEGORIZED ? !item.category : item.category === categoryFilter)
      if (!matchesCategory) return false
      if (!query) return true
      return [item.name, item.price, item.barcode, item.itemCode, item.category].some(value =>
        value.toLowerCase().includes(query),
      )
    })
  }, [cards, search, categoryFilter])

  // Number of items per category (items without a category count as "Uncategorized")
  const categoryCounts = useMemo(() => {
    const counts = new Map<string, number>()
    cards.forEach(item => {
      const key = item.category || UNCATEGORIZED
      counts.set(key, (counts.get(key) ?? 0) + 1)
    })
    return counts
  }, [cards])

  // Live hint inside the form: shows what was found for the typed item code
  const formMatch = useMemo(() => {
    const key = normalizeCode(formItemCode)
    if (!key) return null
    return {
      price: prices.get(key),
      inStock: kalpetta.has(key) || bathery.has(key),
    }
  }, [formItemCode, prices, kalpetta, bathery])

  // =========================================
  // FORM ACTIONS
  // =========================================

  const openForm = () => {
    setEditingItem(null)
    setFormItemCode('')
    setFormCategory('')
    setFormBarcode('')
    setFormPrice('')
    setFormFile(null)
    setFormError('')
    setShowSuggestions(false)
    setBarcodeAuto(false)
    setShowForm(true)
  }

  const openEditForm = (item: SignageDoc) => {
    setEditingItem(item)
    setFormItemCode(item.itemCode)
    setFormCategory(item.category)
    setFormBarcode(item.barcode)
    setFormPrice(item.price || prices.get(normalizeCode(item.itemCode))?.price || '')
    setFormFile(null)
    setFormError('')
    setShowSuggestions(false)
    setBarcodeAuto(false)
    setShowForm(true)
  }

  const handleDelete = async (item: SignageDoc) => {
    const confirmed = window.confirm(
      `Are you sure you want to delete "${item.itemCode}"? This cannot be undone.`,
    )
    if (!confirmed) return

    try {
      setDeletingDocId(item.docId)
      // Use the real document ID so legacy (non-normalized) documents can be deleted too.
      await deleteDoc(doc(db, SIGNAGE_COLLECTION, item.docId))
      await loadAll()
      setMessage(`Signage material "${item.itemCode}" deleted.`)
      setMessageType('success')
    } catch (error) {
      console.error('Signage delete failed:', error)
      setMessage(error instanceof Error ? error.message : 'Failed to delete item.')
      setMessageType('error')
    } finally {
      setDeletingDocId('')
    }
  }

  const closeForm = () => {
    if (saving) return
    setShowForm(false)
  }

  // Laptop/desktop webcam: start the stream while the camera window is open
  useEffect(() => {
    if (!showCamera) return
    let cancelled = false
    let stream: MediaStream | null = null

    navigator.mediaDevices
      .getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false })
      .then(mediaStream => {
        if (cancelled) {
          mediaStream.getTracks().forEach(track => track.stop())
          return
        }
        stream = mediaStream
        if (videoRef.current) {
          videoRef.current.srcObject = mediaStream
          void videoRef.current.play()
        }
      })
      .catch(() => {
        if (!cancelled) {
          setCameraError('Could not open the camera. Allow camera access in the browser, or use "Choose from gallery".')
        }
      })

    return () => {
      cancelled = true
      stream?.getTracks().forEach(track => track.stop())
    }
  }, [showCamera])

  const openCamera = () => {
    setFormError('')
    setCameraError('')
    // Phones/tablets: the native camera app opens directly.
    if (window.matchMedia('(pointer: coarse)').matches) {
      cameraInputRef.current?.click()
      return
    }
    // Laptops/desktops: browsers ignore "capture", so use the webcam.
    if (!navigator.mediaDevices?.getUserMedia) {
      setFormError('This browser cannot open the camera. Use "Choose from gallery".')
      return
    }
    setShowCamera(true)
  }

  const capturePhoto = async () => {
    const video = videoRef.current
    if (!video || !video.videoWidth) return

    const canvas = document.createElement('canvas')
    canvas.width = video.videoWidth
    canvas.height = video.videoHeight
    canvas.getContext('2d')?.drawImage(video, 0, 0, canvas.width, canvas.height)

    const blob = await new Promise<Blob | null>(resolve =>
      canvas.toBlob(resolve, 'image/jpeg', 0.9),
    )
    if (!blob) {
      setCameraError('Could not capture the photo. Try again.')
      return
    }

    const captured = new File([blob], `signage-${Date.now()}.jpg`, { type: 'image/jpeg' })
    setFormFile(await shrinkImage(captured))
    setShowCamera(false)
  }

  // Item suggestions from the price list while typing the item code
  const suggestions = useMemo(() => {
    const query = formItemCode.trim().toLowerCase()
    if (!query) return []
    const matches: PriceInfo[] = []
    for (const info of prices.values()) {
      const code = info.code.toLowerCase()
      if (code.includes(query) || info.name.toLowerCase().includes(query)) {
        matches.push(info)
      }
    }
    return matches
      .sort((a, b) => {
        const aStarts = a.code.toLowerCase().startsWith(query) ? 0 : 1
        const bStarts = b.code.toLowerCase().startsWith(query) ? 0 : 1
        return aStarts - bStarts || a.code.localeCompare(b.code, undefined, { numeric: true })
      })
      .slice(0, 8)
  }, [formItemCode, prices])

  const selectSuggestion = (info: PriceInfo) => {
    setFormItemCode(info.code)
    setFormPrice(info.price)
    setShowSuggestions(false)

    // Barcode comes from the stock data (the price list has none).
    const key = normalizeCode(info.code)
    const foundBarcode = kalpetta.get(key)?.barcode || bathery.get(key)?.barcode || ''
    if (foundBarcode) {
      setFormBarcode(foundBarcode.replace(/\D/g, ''))
      setBarcodeAuto(true)
    } else if (barcodeAuto) {
      // clear a barcode that was auto-filled for the previous suggestion
      setFormBarcode('')
      setBarcodeAuto(false)
    }
  }

  const handleFileSelect = async (event: ChangeEvent<HTMLInputElement>) => {
    const input = event.target
    const picked = input.files?.[0] ?? null
    input.value = '' // lets the same camera/gallery input be used again
    setFormError('')
    if (!picked) return

    if (!picked.type.startsWith('image/')) {
      return setFormError('Please choose an image file.')
    }

    const file = await shrinkImage(picked)
    if (file.size > MAX_IMAGE_MB * 1024 * 1024) {
      return setFormError(`Image must be smaller than ${MAX_IMAGE_MB} MB.`)
    }
    setFormFile(file)
  }

  const handleSave = async (event: FormEvent) => {
    event.preventDefault()
    setFormError('')

    const itemCode = formItemCode.trim()
    if (!itemCode) return setFormError('Item code is required.')
    // Required when adding. When editing, old items may still have no category.
    if (!editingItem && !formCategory) return setFormError('Please select a category.')
    if (!formFile && !editingItem?.imageUrl) {
      return setFormError('Please choose an image.')
    }

    // Adding: ID is the normalized code, so ABC / abc / Abc all point to the same document.
    // Editing: keep the document's real ID (works for legacy documents too).
    const targetDocId = editingItem ? editingItem.docId : docIdFor(itemCode)
    const docRef = doc(db, SIGNAGE_COLLECTION, targetDocId)

    try {
      setSaving(true)

      // 1) Duplicate check BEFORE uploading, so no image is wasted on a rejected save.
      if (!editingItem) {
        // a) Local list (catches legacy documents saved under another-case ID)
        const localDuplicate = items.find(
          m => normalizeCode(m.itemCode) === normalizeCode(itemCode),
        )
        if (localDuplicate) {
          return setFormError(
            `Item code "${localDuplicate.itemCode}" already exists. Use Edit on that item instead.`,
          )
        }
        // b) Fresh server check (the local list may be stale if someone else just added it)
        const existing = await getDoc(docRef)
        if (existing.exists()) {
          return setFormError(
            `Item code "${String(existing.data().itemCode ?? itemCode)}" already exists. Use Edit on that item instead.`,
          )
        }
      }

      // 2) Upload image (keeps existing image during edits unless a replacement is selected).
      const uploadedImage = formFile
        ? await uploadToCloudinary(formFile, itemCode)
        : null

      const payload = {
        itemCode,
        category: formCategory,
        barcode: formBarcode.trim(),
        price: formPrice.trim(),
        imageUrl: uploadedImage?.url ?? editingItem?.imageUrl ?? '',
        imagePublicId: uploadedImage?.publicId ?? editingItem?.imagePublicId ?? '',
        updatedAt: serverTimestamp(),
      }

      // 3) Write.
      if (editingItem) {
        await setDoc(docRef, payload)
      } else {
        // Transaction closes the race window: if two users add the same code at the same
        // moment, only the first one succeeds.
        await runTransaction(db, async transaction => {
          const snapshot = await transaction.get(docRef)
          if (snapshot.exists()) {
            throw new Error(`Item code "${itemCode}" already exists. Use Edit on that item instead.`)
          }
          transaction.set(docRef, payload)
        })
      }

      await loadAll()
      setShowForm(false)
      setEditingItem(null)
      setMessage(`Signage material "${itemCode}" ${editingItem ? 'updated' : 'saved'}.`)
      setMessageType('success')
    } catch (error) {
      console.error('Signage save failed:', error)
      setFormError(error instanceof Error ? error.message : 'Failed to save item.')
    } finally {
      setSaving(false)
    }
  }

  // =========================================
  // RENDER
  // =========================================

  return (
    <div className="price-page">
      <div className="price-container">
        {/* HEADER */}
        <div className="price-header">
          <div>
            <h1>Signage Materials</h1>
            <p>Signage materials with live price and stock.</p>
          </div>
          <div className="price-upload-area">
            <button type="button" className="price-upload-button" onClick={openForm}>
              Add Material
            </button>
          </div>
        </div>

        {/* MESSAGE */}
        {message && (
          <div className={messageType === 'success' ? 'price-success-message' : 'price-error-message'}>
            {message}
          </div>
        )}

        {/* LEGACY DUPLICATE WARNING */}
        {duplicateCodes.size > 0 && (
          <div className="price-error-message">
            {duplicateCodes.size} item code{duplicateCodes.size > 1 ? 's are' : ' is'} saved more than once
            (different upper/lower case). Delete the extra copies marked "Duplicate".
          </div>
        )}

        {/* SEARCH */}
        <div className="price-toolbar">
          <div className="price-search">
            <input
              type="text"
              placeholder="Search name, price, barcode, category or item code..."
              value={search}
              onChange={event => setSearch(event.target.value)}
            />
          </div>
          <div className="price-count">
            {filteredCards.length} / {cards.length} Items
          </div>
        </div>

        {/* CATEGORY FILTERS */}
        <div className="signage-filters">
          {[ALL_CATEGORIES, ...CATEGORIES, UNCATEGORIZED]
            .filter(cat => cat !== UNCATEGORIZED || (categoryCounts.get(UNCATEGORIZED) ?? 0) > 0)
            .map(cat => (
              <button
                key={cat}
                type="button"
                className={categoryFilter === cat ? 'signage-chip signage-chip-active' : 'signage-chip'}
                onClick={() => setCategoryFilter(cat)}
              >
                {cat}
                <span>{cat === ALL_CATEGORIES ? cards.length : categoryCounts.get(cat) ?? 0}</span>
              </button>
            ))}
        </div>

        {/* ITEM BOXES */}
        {loading ? (
          <div className="price-empty">Loading signage materials...</div>
        ) : filteredCards.length === 0 ? (
          <div className="price-empty">
            {search || categoryFilter !== ALL_CATEGORIES
              ? 'No matching items found.'
              : 'No signage materials yet. Click "Add Material" to add one.'}
          </div>
        ) : (
          <div className="signage-grid">
            {filteredCards.map(item => (
              <article className="signage-card" key={item.docId}>
                <div className="signage-photo">
                  {item.imageUrl ? (
                    <img src={optimizedUrl(item.imageUrl)} alt={item.name || item.itemCode} loading="lazy" />
                  ) : (
                    <span>No photo</span>
                  )}
                  {item.isDuplicate && <span className="signage-dup-badge">Duplicate</span>}
                </div>
                <div className="signage-body">
                  {item.name && <p className="signage-name">{item.name}</p>}
                  <dl className="signage-details">
                    <div>
                      <dt>Category</dt>
                      <dd>{item.category || UNCATEGORIZED}</dd>
                    </div>
                    <div>
                      <dt>Item code</dt>
                      <dd>{item.itemCode}</dd>
                    </div>
                    <div>
                      <dt>Barcode</dt>
                      <dd>{item.barcode || '—'}</dd>
                    </div>
                    <div>
                      <dt>Price</dt>
                      <dd className="signage-price">{formatPrice(item.price)}</dd>
                    </div>
                    <div>
                      <dt>Stock in Kalpetta</dt>
                      <dd className={item.kalpettaStock > 0 ? 'signage-stock' : 'signage-stock signage-stock-out'}>
                        {formatNumber(item.kalpettaStock)}
                      </dd>
                    </div>
                    <div>
                      <dt>Stock in Bathery</dt>
                      <dd className={item.batheryStock > 0 ? 'signage-stock' : 'signage-stock signage-stock-out'}>
                        {formatNumber(item.batheryStock)}
                      </dd>
                    </div>
                  </dl>
                  <div className="signage-card-actions">
                    <button
                      type="button"
                      className="signage-edit-button"
                      onClick={() => openEditForm(item)}
                      disabled={saving || deletingDocId === item.docId}
                    >
                      Edit
                    </button>
                    <button
                      type="button"
                      className="signage-delete-button"
                      onClick={() => void handleDelete(item)}
                      disabled={deletingDocId === item.docId || saving}
                    >
                      {deletingDocId === item.docId ? 'Deleting...' : 'Delete'}
                    </button>
                  </div>
                </div>
              </article>
            ))}
          </div>
        )}
      </div>

      {/* ADD / EDIT FORM */}
      {showForm && (
        <div className="signage-overlay" onClick={closeForm}>
          <form
            className="signage-form"
            onClick={event => event.stopPropagation()}
            onSubmit={event => void handleSave(event)}
          >
            <h2>{editingItem ? 'Edit Signage Material' : 'Add Signage Material'}</h2>

            <div className="signage-field">
              <label htmlFor="signage-item-code">Item code *</label>
              <input
                id="signage-item-code"
                type="text"
                value={formItemCode}
                onChange={event => {
                  const value = event.target.value
                  setFormItemCode(value)
                  const matchedPrice = prices.get(normalizeCode(value))
                  if (matchedPrice) setFormPrice(matchedPrice.price)
                  setShowSuggestions(true)
                }}
                onFocus={() => !editingItem && setShowSuggestions(true)}
                onBlur={() => window.setTimeout(() => setShowSuggestions(false), 150)}
                placeholder="Type item code or name"
                autoComplete="off"
                autoFocus
                readOnly={!!editingItem}
                required
              />
              {!editingItem && showSuggestions && suggestions.length > 0 && (
                <ul className="signage-suggestions">
                  {suggestions.map(info => (
                    <li key={info.code}>
                      <button
                        type="button"
                        onMouseDown={event => event.preventDefault()}
                        onClick={() => selectSuggestion(info)}
                      >
                        <strong>{info.code}</strong>
                        <span>{info.name}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            {isDuplicate && (
              <p className="signage-hint signage-hint-error">
                This item code already exists (upper/lower case is ignored). Use Edit on the existing item instead.
              </p>
            )}

            {formMatch && !isDuplicate && (
              <p className={formMatch.price || formMatch.inStock ? 'signage-hint' : 'signage-hint signage-hint-warn'}>
                {formMatch.price
                  ? `Found in price list: ${formMatch.price.name} (${formatPrice(formMatch.price.price)})`
                  : 'Not found in the price list yet. Price will show as "—".'}
                {formMatch.inStock ? ' Stock data found.' : ' No stock data found.'}
              </p>
            )}

            <label>
              Category {editingItem ? '' : '*'}
              <select
                value={formCategory}
                onChange={event => setFormCategory(event.target.value)}
                required={!editingItem}
              >
                <option value="">
                  {editingItem ? 'Not set yet – choose a category' : 'Select category'}
                </option>
                {CATEGORIES.map(cat => (
                  <option key={cat} value={cat}>
                    {cat}
                  </option>
                ))}
              </select>
            </label>

            <label>
              Price (₹)
              <input
                type="text"
                inputMode="decimal"
                value={formPrice}
                onChange={event => setFormPrice(event.target.value.replace(/[^0-9.]/g, ''))}
                placeholder="Enter price"
              />
            </label>

            <label>
              Barcode (number)
              <input
                type="text"
                inputMode="numeric"
                value={formBarcode}
                onChange={event => {
                  setFormBarcode(event.target.value.replace(/\D/g, ''))
                  setBarcodeAuto(false)
                }}
                placeholder="Digits only (optional)"
              />
            </label>

            <div className="signage-field">
              <label>{editingItem ? 'Image (optional - choose a replacement)' : 'Image *'}</label>
              <input
                ref={cameraInputRef}
                type="file"
                accept="image/*"
                capture="environment"
                hidden
                onChange={event => void handleFileSelect(event)}
              />
              <input
                ref={galleryInputRef}
                type="file"
                accept="image/*"
                hidden
                onChange={event => void handleFileSelect(event)}
              />
              <div className="signage-image-buttons">
                <button type="button" className="signage-cancel" onClick={openCamera}>
                  Take photo
                </button>
                <button type="button" className="signage-cancel" onClick={() => galleryInputRef.current?.click()}>
                  Choose from gallery
                </button>
              </div>
            </div>

            {(preview || (!formFile && editingItem?.imageUrl)) && (
              <img
                className="signage-preview"
                src={preview || optimizedUrl(editingItem?.imageUrl ?? '')}
                alt={formFile ? 'Selected preview' : 'Current material'}
              />
            )}

            {formError && <div className="price-error-message">{formError}</div>}

            <div className="signage-form-actions">
              <button type="button" className="signage-cancel" onClick={closeForm} disabled={saving}>
                Cancel
              </button>
              <button type="submit" className="price-upload-button" disabled={saving || isDuplicate}>
                {saving ? 'Saving...' : editingItem ? 'Update Material' : 'Save Material'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* WEBCAM WINDOW (laptop / desktop) */}
      {showCamera && (
        <div className="signage-overlay signage-camera-overlay">
          <div className="signage-form signage-camera">
            <h2>Take photo</h2>
            {cameraError ? (
              <div className="price-error-message">{cameraError}</div>
            ) : (
              <video ref={videoRef} className="signage-video" playsInline muted />
            )}
            <div className="signage-form-actions">
              <button type="button" className="signage-cancel" onClick={() => setShowCamera(false)}>
                Cancel
              </button>
              {!cameraError && (
                <button type="button" className="price-upload-button" onClick={() => void capturePhoto()}>
                  Capture
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      <style>{`
        .signage-grid {
          display: grid;
          grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
          gap: 16px;
        }
        .signage-card {
          background: #fff;
          border: 1px solid #e2e8f0;
          border-radius: 10px;
          overflow: hidden;
          display: flex;
          flex-direction: column;
          min-width: 0;
        }
        .signage-photo {
          position: relative;
          aspect-ratio: 1 / 1;
          background: #f1f5f9;
          display: flex;
          align-items: center;
          justify-content: center;
          color: #94a3b8;
          font-size: 13px;
        }
        .signage-photo img {
          width: 100%;
          height: 100%;
          object-fit: cover;
          display: block;
        }
        .signage-dup-badge {
          position: absolute;
          top: 8px;
          left: 8px;
          background: #dc2626;
          color: #fff;
          font-size: 11px;
          font-weight: 700;
          padding: 3px 8px;
          border-radius: 999px;
        }
        .signage-body { padding: 12px 14px 14px; }
        .signage-name {
          margin: 0 0 8px;
          font-weight: 600;
          color: #1e293b;
          font-size: 14px;
          overflow-wrap: anywhere;
        }
        .signage-details { margin: 0; display: grid; gap: 4px; }
        .signage-details > div {
          display: flex;
          justify-content: space-between;
          gap: 8px;
          font-size: 13px;
        }
        .signage-details dt { color: #64748b; }
        .signage-details dd { margin: 0; color: #1e293b; font-weight: 600; text-align: right; overflow-wrap: anywhere; }
        .signage-price { color: #047857 !important; }
        .signage-stock { color: #1d4ed8 !important; }
        .signage-stock-out { color: #b91c1c !important; }

        .signage-filters {
          display: flex;
          gap: 8px;
          flex-wrap: wrap;
          margin-bottom: 16px;
        }
        .signage-chip {
          display: inline-flex;
          align-items: center;
          gap: 6px;
          padding: 7px 12px;
          border: 1px solid #cbd5e1;
          background: #fff;
          color: #334155;
          border-radius: 999px;
          font-size: 13px;
          font-weight: 600;
          cursor: pointer;
        }
        .signage-chip span {
          background: #f1f5f9;
          color: #64748b;
          border-radius: 999px;
          padding: 1px 7px;
          font-size: 11px;
        }
        .signage-chip-active {
          background: #1d4ed8;
          border-color: #1d4ed8;
          color: #fff;
        }
        .signage-chip-active span {
          background: rgba(255, 255, 255, 0.2);
          color: #fff;
        }

        .signage-overlay {
          position: fixed;
          inset: 0;
          background: rgba(15, 23, 42, 0.5);
          display: flex;
          align-items: center;
          justify-content: center;
          padding: 16px;
          z-index: 1000;
        }
        .signage-form {
          background: #fff;
          border-radius: 12px;
          padding: 22px;
          width: 100%;
          max-width: 420px;
          max-height: 90vh;
          overflow-y: auto;
          display: grid;
          gap: 14px;
        }
        .signage-form h2 { margin: 0; color: #1e293b; font-size: 20px; }
        .signage-form label {
          display: grid;
          gap: 6px;
          font-size: 13px;
          font-weight: 600;
          color: #334155;
        }
        .signage-form input[type='text'] {
          padding: 10px 12px;
          border: 1px solid #cbd5e1;
          border-radius: 8px;
          font-size: 14px;
        }
        .signage-form select {
          padding: 10px 12px;
          border: 1px solid #cbd5e1;
          border-radius: 8px;
          font-size: 14px;
          background: #fff;
        }
        .signage-preview {
          width: 100%;
          max-height: 220px;
          object-fit: contain;
          border-radius: 8px;
          background: #f1f5f9;
        }
        .signage-field { display: grid; gap: 6px; position: relative; }
        .signage-field > label { font-size: 13px; font-weight: 600; color: #334155; }
        .signage-suggestions {
          position: absolute;
          top: 100%;
          left: 0;
          right: 0;
          margin: 4px 0 0;
          padding: 4px;
          list-style: none;
          background: #fff;
          border: 1px solid #cbd5e1;
          border-radius: 8px;
          box-shadow: 0 8px 20px rgba(15, 23, 42, 0.12);
          max-height: 240px;
          overflow-y: auto;
          z-index: 10;
        }
        .signage-suggestions button {
          width: 100%;
          display: grid;
          gap: 2px;
          text-align: left;
          padding: 8px 10px;
          border: 0;
          background: transparent;
          border-radius: 6px;
          cursor: pointer;
          font-size: 13px;
        }
        .signage-suggestions button:hover,
        .signage-suggestions button:focus-visible { background: #f1f5f9; }
        .signage-suggestions strong { color: #1e293b; }
        .signage-suggestions span { color: #64748b; overflow-wrap: anywhere; }
        .signage-camera-overlay { z-index: 1100; }
        .signage-camera { max-width: 560px; }
        .signage-video {
          width: 100%;
          max-height: 60vh;
          background: #0f172a;
          border-radius: 8px;
          object-fit: contain;
        }
        .signage-image-buttons { display: flex; gap: 8px; flex-wrap: wrap; }
        .signage-hint { margin: -6px 0 0; font-size: 12px; color: #047857; }
        .signage-hint-warn { color: #b45309; }
        .signage-hint-error { color: #b91c1c; font-weight: 600; }
        .signage-form-actions { display: flex; justify-content: flex-end; gap: 10px; }
        .signage-card-actions {
          display: flex;
          gap: 8px;
          margin-top: 14px;
        }
        .signage-card-actions button {
          flex: 1;
          padding: 8px 12px;
          border-radius: 7px;
          font-size: 13px;
          font-weight: 600;
          cursor: pointer;
        }
        .signage-edit-button {
          border: 1px solid #2563eb;
          background: #eff6ff;
          color: #1d4ed8;
        }
        .signage-delete-button {
          border: 1px solid #dc2626;
          background: #fef2f2;
          color: #b91c1c;
        }
        .signage-card-actions button:disabled {
          opacity: 0.55;
          cursor: not-allowed;
        }
        .signage-cancel {
          padding: 10px 16px;
          border: 1px solid #cbd5e1;
          background: #fff;
          border-radius: 8px;
          cursor: pointer;
          color: #334155;
        }
      `}</style>
    </div>
  )
}

export default SignageView