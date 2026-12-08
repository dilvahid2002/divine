import { ChangeEvent, FormEvent, useEffect, useRef, useState } from 'react'
import {
  collection,
  doc,
  runTransaction,
  Timestamp,
  updateDoc,
} from 'firebase/firestore'
import { db } from '../../firebase'
import { useLocation, useNavigate } from 'react-router-dom'
import './Department.css'

// =========================================
// TYPES
// =========================================

type Branch = 'Kalpetta' | 'Kondotty' | 'Sulthan Bathery'

const BRANCHES: Branch[] = ['Kalpetta', 'Kondotty', 'Sulthan Bathery']

interface MeasurementLocationState {
  leadId?: string
  customerName?: string
  phoneNumber?: string
  place?: string
  branch?: Branch
  scheduleId?: string
}

interface MeasurementProps {
  user: {
    name: string
    username: string
    roles: string[]
  }
}

// Item as it lives in the form (the photo is only uploaded when the measurement is saved)
interface Item {
  id: string // stable id: used for React keys, file inputs and image updates
  slNo: number
  name: string
  width: string
  height: string
  qty: string
  price: string
  remarks: string
  imageFile: File | null // shrunk photo waiting to be uploaded
  imagePreview: string // local object URL for the preview
}

type TextField = 'name' | 'width' | 'height' | 'qty' | 'price' | 'remarks'

// =========================================
// HELPERS
// =========================================

const MAX_IMAGE_MB = 5
const MAX_DIMENSION = 1600

const newItemId = () =>
  typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`

// Serves a smaller, auto-converted (WebP/AVIF) version of the Cloudinary image.
// Use this when DISPLAYING saved measurement images elsewhere in the app.
// eslint-disable-next-line @typescript-eslint/no-unused-vars
const optimizedUrl = (url: string, width = 500) =>
  url.includes('/upload/')
    ? url.replace('/upload/', `/upload/f_auto,q_auto,w_${width}/`)
    : url

// Phone photos are often 4-8 MB. Shrink to max 1600px JPEG before upload.
async function shrinkImage(file: File): Promise<File> {
  try {
    const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' })
    const scale = Math.min(1, MAX_DIMENSION / Math.max(bitmap.width, bitmap.height))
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

    const blob = await new Promise<Blob | null>(resolve =>
      canvas.toBlob(resolve, 'image/jpeg', 0.85),
    )
    if (!blob || blob.size >= file.size) return file
    return new File([blob], file.name.replace(/\.[^.]+$/, '') + '.jpg', { type: 'image/jpeg' })
  } catch {
    return file
  }
}

async function uploadToCloudinary(file: File, publicIdBase: string) {
  const cloudName = import.meta.env.VITE_CLOUDINARY_CLOUD_NAME
  const preset = import.meta.env.VITE_CLOUDINARY_UPLOAD_PRESET

  if (!cloudName || !preset) {
    throw new Error('Cloudinary is not configured. Check your .env file.')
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
    throw new Error('Image upload failed. Check the Cloudinary preset (must be Unsigned).')
  }

  const data = await response.json()
  return { url: data.secure_url as string, publicId: data.public_id as string }
}

// =========================================
// COMPONENT
// =========================================

function Measurement({ user }: MeasurementProps) {
  const location = useLocation()
  const navigate = useNavigate()
  const locationState = (location.state ?? {}) as MeasurementLocationState

  const [date, setDate] = useState('')
  const [customerName, setCustomerName] = useState('')
  const [companyName, setCompanyName] = useState('')
  const [phoneNumber, setPhoneNumber] = useState('')
  const [whatsappNumber, setWhatsappNumber] = useState('')
  const [place, setPlace] = useState('')
  const [branch, setBranch] = useState<Branch | ''>('')

  const [items, setItems] = useState<Item[]>([])

  const [designJob, setDesignJob] = useState(false)
  const [printJob, setPrintJob] = useState(false)
  const [productionJob, setProductionJob] = useState(false)
  const [cuttingJob, setCuttingJob] = useState(false)

  const [message, setMessage] = useState('')
  const [saving, setSaving] = useState(false)
  const [savingStep, setSavingStep] = useState('')

  // Item ids whose photo is currently being shrunk
  const [processingIds, setProcessingIds] = useState<string[]>([])

  // One hidden file input per item, keyed by the item's stable id
  const fileInputRefs = useRef<Record<string, HTMLInputElement | null>>({})

  // Always holds the latest items (used to free preview URLs on unmount)
  const itemsRef = useRef<Item[]>([])

  useEffect(() => {
    itemsRef.current = items
  }, [items])

  useEffect(() => {
    return () => {
      itemsRef.current.forEach(item => {
        if (item.imagePreview) URL.revokeObjectURL(item.imagePreview)
      })
    }
  }, [])

  // =========================================
  // SET TODAY'S DATE
  // =========================================

  useEffect(() => {
    setDate(new Date().toISOString().split('T')[0])
  }, [])

  // =========================================
  // PREFILL CUSTOMER FROM LEAD
  // =========================================

  useEffect(() => {
    if (locationState.customerName) setCustomerName(locationState.customerName)

    if (locationState.phoneNumber) {
      setPhoneNumber(locationState.phoneNumber)
      setWhatsappNumber(locationState.phoneNumber)
    }

    if (locationState.place) setPlace(locationState.place)
    if (locationState.branch) setBranch(locationState.branch)
  }, [
    locationState.customerName,
    locationState.phoneNumber,
    locationState.place,
    locationState.branch,
  ])

  // =========================================
  // ITEMS
  // =========================================

  const handleAddItem = () => {
    setItems(previousItems => [
      ...previousItems,
      {
        id: newItemId(),
        slNo: previousItems.length + 1,
        name: '',
        width: '',
        height: '',
        qty: '',
        price: '',
        remarks: '',
        imageFile: null,
        imagePreview: '',
      },
    ])
  }

  const handleItemChange = (id: string, field: TextField, value: string) => {
    setItems(previousItems =>
      previousItems.map(item => (item.id === id ? { ...item, [field]: value } : item)),
    )
  }

  const handleRemoveItem = (id: string) => {
    const target = items.find(item => item.id === id)
    if (target?.imagePreview) URL.revokeObjectURL(target.imagePreview)
    delete fileInputRefs.current[id]

    setItems(previousItems =>
      previousItems
        .filter(item => item.id !== id)
        .map((item, itemIndex) => ({ ...item, slNo: itemIndex + 1 })),
    )
  }

  // =========================================
  // ITEM IMAGE (selected here, uploaded on save)
  // =========================================

  const handleSelectImage = (id: string) => {
    fileInputRefs.current[id]?.click()
  }

  const handleImageChange = async (id: string, event: ChangeEvent<HTMLInputElement>) => {
    const input = event.target
    const picked = input.files?.[0] ?? null
    input.value = '' // lets the same photo be picked again
    if (!picked) return

    if (!picked.type.startsWith('image/')) {
      setMessage('Please select an image file.')
      return
    }

    setMessage('')
    setProcessingIds(previous => [...previous, id])

    try {
      const file = await shrinkImage(picked)

      if (file.size > MAX_IMAGE_MB * 1024 * 1024) {
        setMessage(`Image must be smaller than ${MAX_IMAGE_MB} MB.`)
        return
      }

      const preview = URL.createObjectURL(file)

      setItems(previousItems => {
        const target = previousItems.find(item => item.id === id)

        // Item was removed while the photo was processing
        if (!target) {
          URL.revokeObjectURL(preview)
          return previousItems
        }

        if (target.imagePreview) URL.revokeObjectURL(target.imagePreview)

        return previousItems.map(item =>
          item.id === id ? { ...item, imageFile: file, imagePreview: preview } : item,
        )
      })
    } catch (error) {
      console.error('Error processing image:', error)
      setMessage('Unable to process the selected image.')
    } finally {
      setProcessingIds(previous => previous.filter(itemId => itemId !== id))
    }
  }

  const handleRemoveImage = (id: string) => {
    const target = items.find(item => item.id === id)
    if (target?.imagePreview) URL.revokeObjectURL(target.imagePreview)

    setItems(previousItems =>
      previousItems.map(item =>
        item.id === id ? { ...item, imageFile: null, imagePreview: '' } : item,
      ),
    )
  }

  // =========================================
  // SUBMIT MEASUREMENT
  // =========================================

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setMessage('')

    // ---------------------------------------
    // VALIDATION
    // ---------------------------------------

    if (!customerName.trim()) {
      setMessage('Please enter the customer name.')
      return
    }

    if (!phoneNumber.trim()) {
      setMessage('Please enter the phone number.')
      return
    }

    if (items.length === 0) {
      setMessage('Please add at least one item.')
      return
    }

    if (processingIds.length > 0) {
      setMessage('Please wait, images are still being processed.')
      return
    }

    if (!designJob && !printJob && !productionJob && !cuttingJob) {
      setMessage('Please select at least one office job type.')
      return
    }

    setSaving(true)

    try {
      // =====================================
      // 1) UPLOAD IMAGES TO CLOUDINARY
      // =====================================
      // Done BEFORE the Firestore transaction (a transaction must not
      // wait on slow network uploads, and it may be retried).

      const itemsWithPhotos = items.filter(item => item.imageFile).length

      if (itemsWithPhotos > 0) {
        setSavingStep(
          `Uploading ${itemsWithPhotos} image${itemsWithPhotos > 1 ? 's' : ''}...`,
        )
      }

      const savedItems = await Promise.all(
        items.map(async item => {
          let imageUrl = ''
          let imagePublicId = ''

          if (item.imageFile) {
            const uploaded = await uploadToCloudinary(
              item.imageFile,
              `measurement-item-${item.slNo}`,
            )
            imageUrl = uploaded.url
            imagePublicId = uploaded.publicId
          }

          // Only plain data goes to Firestore (no File / preview URL / temp id).
          // "image" keeps its old field name, but now holds the Cloudinary URL.
          return {
            slNo: item.slNo,
            name: item.name,
            width: item.width,
            height: item.height,
            qty: item.qty,
            price: item.price,
            remarks: item.remarks,
            image: imageUrl,
            imagePublicId,
          }
        }),
      )

      // =====================================
      // 2) FIRESTORE COUNTER + SAVE
      // =====================================
      //
      // settings/measurementsCounter { lastNumber: 5 } -> next ID is M/6

      setSavingStep('Saving measurement...')

      const counterRef = doc(db, 'settings', 'measurementsCounter')
      const measurementRef = doc(collection(db, 'measurements'))

      const measurementId = await runTransaction(db, async transaction => {
        const counterSnapshot = await transaction.get(counterRef)

        let nextNumber = 1

        if (counterSnapshot.exists()) {
          const currentNumber = counterSnapshot.data().lastNumber

          if (typeof currentNumber === 'number') {
            nextNumber = currentNumber + 1
          }
        }

        transaction.set(counterRef, { lastNumber: nextNumber }, { merge: true })

        const generatedId = `M/${nextNumber}`

        transaction.set(measurementRef, {
          measurementId: generatedId,
          date,

          customer: {
            name: customerName.trim(),
            companyName: companyName.trim(),
            phoneNumber: phoneNumber.trim(),
            whatsappNumber: whatsappNumber.trim(),
            place: place.trim(),
            branch,
          },

          items: savedItems,

          officeInfo: {
            designJob,
            printJob,
            productionJob,
            cuttingJob,
          },

          // Current logged-in user
          customerAdviser: {
            name: user.name,
            username: user.username,
          },

          createdAt: Timestamp.now(),
        })

        return generatedId
      })

      // =====================================
      // 3) LINK MEASUREMENT TO SCHEDULE
      // =====================================

      if (locationState.scheduleId) {
        await updateDoc(doc(db, 'measurementSchedules', locationState.scheduleId), {
          measurementId,
          status: 'Measurement Completed',
          measurementCompletedAt: Timestamp.now(),
        })
      }

      // =====================================
      // 4) RESET FORM
      // =====================================

      items.forEach(item => {
        if (item.imagePreview) URL.revokeObjectURL(item.imagePreview)
      })
      fileInputRefs.current = {}

      setCustomerName('')
      setCompanyName('')
      setPhoneNumber('')
      setWhatsappNumber('')
      setPlace('')
      setItems([])

      setDesignJob(false)
      setPrintJob(false)
      setProductionJob(false)
      setCuttingJob(false)

      setDate(new Date().toISOString().split('T')[0])

      setMessage(`Measurement ${measurementId} created successfully.`)
    } catch (error) {
      console.error('Error creating measurement:', error)

      setMessage(
        error instanceof Error && error.message
          ? error.message
          : 'Unable to create measurement. Please try again.',
      )
    } finally {
      setSaving(false)
      setSavingStep('')
    }
  }

  // =========================================
  // UI
  // =========================================

  return (
    <div className="department-page">
      <div className="department-container">
        {/* HEADER */}
        <div className="department-header measurement-page-header">
          <div>
            <h1>Measurement</h1>
            <p>Create a new customer measurement</p>
          </div>

          <button
            type="button"
            className="measurement-go-home-button"
            onClick={() => navigate('/')}
          >
            ← Go to Home
          </button>
        </div>

        <form onSubmit={handleSubmit}>
          {/* SECTION 1 - CUSTOMER DETAILS */}
          <section className="department-section">
            <h2>1. Customer Details</h2>

            <div className="form-grid">
              <div className="input-group">
                <label htmlFor="measurement-date">Date</label>
                <input
                  id="measurement-date"
                  type="date"
                  value={date}
                  onChange={event => setDate(event.target.value)}
                />
              </div>

              <div className="input-group">
                <label htmlFor="customer-name">Name of Customer</label>
                <input
                  id="customer-name"
                  type="text"
                  placeholder="Enter customer name"
                  value={customerName}
                  onChange={event => setCustomerName(event.target.value)}
                />
              </div>

              <div className="input-group">
                <label htmlFor="company-name">Name of Company</label>
                <input
                  id="company-name"
                  type="text"
                  placeholder="Enter company name"
                  value={companyName}
                  onChange={event => setCompanyName(event.target.value)}
                />
              </div>

              <div className="input-group">
                <label htmlFor="phone-number">Phone Number</label>
                <input
                  id="phone-number"
                  type="tel"
                  placeholder="Enter phone number"
                  value={phoneNumber}
                  onChange={event => setPhoneNumber(event.target.value)}
                />
              </div>

              <div className="input-group">
                <label htmlFor="whatsapp-number">WhatsApp Number</label>
                <input
                  id="whatsapp-number"
                  type="tel"
                  placeholder="Enter WhatsApp number"
                  value={whatsappNumber}
                  onChange={event => setWhatsappNumber(event.target.value)}
                />
              </div>

              <div className="input-group">
                <label htmlFor="place">Place</label>
                <input
                  id="place"
                  type="text"
                  placeholder="Enter place"
                  value={place}
                  onChange={event => setPlace(event.target.value)}
                />
              </div>

              <div className="input-group">
                <label htmlFor="measurement-branch">Branch</label>
                <select
                  id="measurement-branch"
                  value={branch}
                  onChange={event => setBranch(event.target.value as Branch | '')}
                >
                  <option value="">Select branch</option>

                  {BRANCHES.map(branchOption => (
                    <option key={branchOption} value={branchOption}>
                      {branchOption}
                    </option>
                  ))}
                </select>
              </div>
            </div>
          </section>

          {/* SECTION 2 - ITEMS DETAILS */}
          <section className="department-section">
            <div className="section-heading-row">
              <div>
                <h2>2. Items Details</h2>
                <p>Add the items included in this measurement.</p>
              </div>

              <button
                type="button"
                className="add-item-button"
                onClick={handleAddItem}
                disabled={saving}
              >
                + Add Item
              </button>
            </div>

            {items.length === 0 ? (
              <div className="empty-items">No items added yet.</div>
            ) : (
              <div className="items-table-wrapper">
                <table className="items-table">
                  <thead>
                    <tr>
                      <th>Sl No</th>
                      <th>Name of Item</th>
                      <th>Width</th>
                      <th>Height</th>
                      <th>Qty</th>
                      <th>Price</th>
                      <th>Remarks</th>
                      <th>Image</th>
                      <th>Action</th>
                    </tr>
                  </thead>

                  <tbody>
                    {items.map(item => {
                      const processing = processingIds.includes(item.id)

                      return (
                        <tr key={item.id}>
                          <td className="sl-number">{item.slNo}</td>

                          <td>
                            <input
                              type="text"
                              placeholder="Item name"
                              value={item.name}
                              onChange={event =>
                                handleItemChange(item.id, 'name', event.target.value)
                              }
                            />
                          </td>

                          <td>
                            <input
                              type="number"
                              min="0"
                              step="any"
                              placeholder="Width"
                              value={item.width}
                              onChange={event =>
                                handleItemChange(item.id, 'width', event.target.value)
                              }
                            />
                          </td>

                          <td>
                            <input
                              type="number"
                              min="0"
                              step="any"
                              placeholder="Height"
                              value={item.height}
                              onChange={event =>
                                handleItemChange(item.id, 'height', event.target.value)
                              }
                            />
                          </td>

                          <td>
                            <input
                              type="number"
                              min="1"
                              placeholder="Qty"
                              value={item.qty}
                              onChange={event =>
                                handleItemChange(item.id, 'qty', event.target.value)
                              }
                            />
                          </td>

                          <td>
                            <input
                              type="number"
                              min="0"
                              step="0.01"
                              placeholder="Price"
                              value={item.price}
                              onChange={event =>
                                handleItemChange(item.id, 'price', event.target.value)
                              }
                            />
                          </td>

                          <td>
                            <input
                              type="text"
                              placeholder="Remarks"
                              value={item.remarks}
                              onChange={event =>
                                handleItemChange(item.id, 'remarks', event.target.value)
                              }
                            />
                          </td>

                          {/* ITEM IMAGE (uploaded to Cloudinary when the measurement is saved) */}
                          <td>
                            <input
                              ref={element => {
                                fileInputRefs.current[item.id] = element
                              }}
                              type="file"
                              accept="image/*"
                              onChange={event => void handleImageChange(item.id, event)}
                              style={{ display: 'none' }}
                            />

                            {processing ? (
                              <span style={{ fontSize: '12px' }}>Processing...</span>
                            ) : item.imagePreview ? (
                              <div
                                style={{
                                  display: 'flex',
                                  flexDirection: 'column',
                                  alignItems: 'center',
                                  gap: '6px',
                                }}
                              >
                                <img
                                  src={item.imagePreview}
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
                                  onClick={() => handleSelectImage(item.id)}
                                  disabled={saving}
                                  style={{ fontSize: '12px' }}
                                >
                                  Change
                                </button>

                                <button
                                  type="button"
                                  onClick={() => handleRemoveImage(item.id)}
                                  disabled={saving}
                                  style={{ fontSize: '12px', color: '#d00' }}
                                >
                                  Remove
                                </button>
                              </div>
                            ) : (
                              <button
                                type="button"
                                className="select-image-button"
                                onClick={() => handleSelectImage(item.id)}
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
                              onClick={() => handleRemoveItem(item.id)}
                              disabled={saving}
                            >
                              Remove
                            </button>
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          {/* SECTION 3 - OFFICE INFORMATION */}
          <section className="department-section">
            <h2>3. Office Information</h2>

            <div className="job-options">
              <label className="checkbox-option">
                <input
                  type="checkbox"
                  checked={designJob}
                  onChange={event => setDesignJob(event.target.checked)}
                />
                <span>Design Job</span>
              </label>

              <label className="checkbox-option">
                <input
                  type="checkbox"
                  checked={printJob}
                  onChange={event => setPrintJob(event.target.checked)}
                />
                <span>Print Job</span>
              </label>

              <label className="checkbox-option">
                <input
                  type="checkbox"
                  checked={productionJob}
                  onChange={event => setProductionJob(event.target.checked)}
                />
                <span>Production Job</span>
              </label>

              <label className="checkbox-option">
                <input
                  type="checkbox"
                  checked={cuttingJob}
                  onChange={event => setCuttingJob(event.target.checked)}
                />
                <span>Cutting Job</span>
              </label>
            </div>

            <div className="customer-adviser">
              <label>Customer Adviser</label>
              <input type="text" value={user.name} readOnly />
              <small>Logged in as {user.username}</small>
            </div>
          </section>

          {/* MESSAGE */}
          {message && <div className="form-message">{message}</div>}

          {/* SUBMIT */}
          <div className="form-actions">
            <button
              type="submit"
              className="submit-job-button"
              disabled={saving || processingIds.length > 0}
            >
              {saving ? savingStep || 'Saving...' : 'Create Measurement'}
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}

export default Measurement