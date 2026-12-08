import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

// =====================================================
// PROPS
// =====================================================

interface ItemImageProps {
  src: string
  alt?: string
  fileName?: string
  size?: number
}

// =====================================================
// CONSTANTS
// =====================================================

const MIN_ZOOM = 0.5
const MAX_ZOOM = 5
const STEP = 0.25

const clamp = (value: number) => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, value))

// Slashes etc. (e.g. "M/12") are not allowed in file names
const safeFileName = (name: string) => name.replace(/[\\/:*?"<>|]+/g, '-')

const toolbarButton: React.CSSProperties = {
  border: 0,
  borderRadius: 6,
  padding: '8px 12px',
  background: 'rgba(255,255,255,0.15)',
  color: '#fff',
  fontSize: 14,
  fontWeight: 600,
  cursor: 'pointer',
}

// =====================================================
// COMPONENT
// =====================================================

export function ItemImage({
  src,
  alt = 'Image',
  fileName = 'image',
  size = 60,
}: ItemImageProps) {
  const [open, setOpen] = useState(false)
  const [zoom, setZoom] = useState(1)
  const [offset, setOffset] = useState({ x: 0, y: 0 })
  const [downloading, setDownloading] = useState(false)
  const [dragging, setDragging] = useState(false)

  const dragRef = useRef<{ x: number; y: number; ox: number; oy: number } | null>(null)

  const resetView = useCallback(() => {
    setZoom(1)
    setOffset({ x: 0, y: 0 })
  }, [])

  const close = useCallback(() => {
    setOpen(false)
    resetView()
  }, [resetView])

  const zoomIn = useCallback(() => setZoom((z) => clamp(z + STEP)), [])

  const zoomOut = useCallback(
    () =>
      setZoom((z) => {
        const next = clamp(z - STEP)
        if (next <= 1) setOffset({ x: 0, y: 0 })
        return next
      }),
    [],
  )

  // Keyboard: Esc closes, +/- zoom. Also lock page scroll while open.
  useEffect(() => {
    if (!open) return

    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close()
      if (event.key === '+' || event.key === '=') zoomIn()
      if (event.key === '-') zoomOut()
    }

    window.addEventListener('keydown', onKey)

    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'

    return () => {
      window.removeEventListener('keydown', onKey)
      document.body.style.overflow = previousOverflow
    }
  }, [open, close, zoomIn, zoomOut])

  // ---------------------------------------------------
  // DOWNLOAD
  // ---------------------------------------------------

  const handleDownload = async () => {
    setDownloading(true)

    const baseName = safeFileName(fileName)

    const saveFile = (href: string, name: string) => {
      const link = document.createElement('a')
      link.href = href
      link.download = name
      document.body.appendChild(link)
      link.click()
      link.remove()
    }

    try {
      const response = await fetch(src)
      const blob = await response.blob()
      const extension = blob.type.split('/')[1]?.split('+')[0] || 'png'
      const objectUrl = URL.createObjectURL(blob)

      saveFile(objectUrl, `${baseName}.${extension}`)
      setTimeout(() => URL.revokeObjectURL(objectUrl), 1000)
    } catch (downloadError) {
      // Fallback (e.g. CORS blocked): let the browser try directly
      console.error('Download failed, using fallback:', downloadError)
      saveFile(src, baseName)
    } finally {
      setDownloading(false)
    }
  }

  // ---------------------------------------------------
  // WHEEL ZOOM + DRAG PAN
  // ---------------------------------------------------

  const onWheel = (event: React.WheelEvent) => {
    setZoom((z) => {
      const next = clamp(z + (event.deltaY < 0 ? STEP : -STEP))
      if (next <= 1) setOffset({ x: 0, y: 0 })
      return next
    })
  }

  const onPointerDown = (event: React.PointerEvent) => {
    if (zoom <= 1) return
    event.currentTarget.setPointerCapture(event.pointerId)
    dragRef.current = {
      x: event.clientX,
      y: event.clientY,
      ox: offset.x,
      oy: offset.y,
    }
    setDragging(true)
  }

  const onPointerMove = (event: React.PointerEvent) => {
    const drag = dragRef.current
    if (!drag) return
    setOffset({
      x: drag.ox + (event.clientX - drag.x),
      y: drag.oy + (event.clientY - drag.y),
    })
  }

  const onPointerUp = () => {
    dragRef.current = null
    setDragging(false)
  }

  // ---------------------------------------------------
  // RENDER
  // ---------------------------------------------------

  return (
    <>
      {/* THUMBNAIL */}
      <img
        src={src}
        alt={alt}
        title="Click to view"
        onClick={() => setOpen(true)}
        style={{
          width: size,
          height: size,
          objectFit: 'cover',
          borderRadius: 6,
          cursor: 'zoom-in',
          border: '1px solid #d1d5db',
          display: 'block',
        }}
      />

      {/* POPUP VIEWER */}
      {open &&
        createPortal(
          <div
            onMouseDown={(event) => {
              if (event.target === event.currentTarget) close()
            }}
            style={{
              position: 'fixed',
              inset: 0,
              zIndex: 20000, // above the edit modal (9999)
              background: 'rgba(0,0,0,0.8)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              padding: 20,
            }}
          >
            <div
              style={{
                background: '#111827',
                borderRadius: 12,
                width: 'min(900px, 100%)',
                height: 'min(80vh, 700px)',
                display: 'flex',
                flexDirection: 'column',
                overflow: 'hidden',
                boxShadow: '0 20px 60px rgba(0,0,0,0.5)',
              }}
            >
              {/* TOOLBAR */}
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 10,
                  flexWrap: 'wrap',
                  padding: '10px 14px',
                  borderBottom: '1px solid rgba(255,255,255,0.12)',
                }}
              >
                <span
                  style={{
                    color: '#fff',
                    fontWeight: 600,
                    fontSize: 14,
                    maxWidth: 260,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {alt}
                </span>

                <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                  <button type="button" style={toolbarButton} onClick={zoomOut} title="Zoom out">
                    −
                  </button>

                  <span
                    style={{
                      color: '#fff',
                      fontSize: 13,
                      minWidth: 46,
                      textAlign: 'center',
                    }}
                  >
                    {Math.round(zoom * 100)}%
                  </span>

                  <button type="button" style={toolbarButton} onClick={zoomIn} title="Zoom in">
                    +
                  </button>

                  <button type="button" style={toolbarButton} onClick={resetView} title="Reset zoom">
                    Reset
                  </button>

                  <button
                    type="button"
                    style={{
                      ...toolbarButton,
                      background: '#2563eb',
                      opacity: downloading ? 0.6 : 1,
                    }}
                    onClick={handleDownload}
                    disabled={downloading}
                  >
                    {downloading ? 'Saving...' : '⬇ Download'}
                  </button>

                  <button
                    type="button"
                    style={{ ...toolbarButton, background: '#b91c1c' }}
                    onClick={close}
                    title="Close (Esc)"
                  >
                    ✕
                  </button>
                </div>
              </div>

              {/* IMAGE AREA */}
              <div
                onWheel={onWheel}
                onPointerDown={onPointerDown}
                onPointerMove={onPointerMove}
                onPointerUp={onPointerUp}
                onPointerCancel={onPointerUp}
                onDoubleClick={() => (zoom > 1 ? resetView() : setZoom(2))}
                style={{
                  flex: 1,
                  overflow: 'hidden',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  cursor: zoom > 1 ? (dragging ? 'grabbing' : 'grab') : 'default',
                  touchAction: 'none',
                  userSelect: 'none',
                }}
              >
                <img
                  src={src}
                  alt={alt}
                  draggable={false}
                  style={{
                    maxWidth: '100%',
                    maxHeight: '100%',
                    objectFit: 'contain',
                    transform: `translate(${offset.x}px, ${offset.y}px) scale(${zoom})`,
                    transition: dragging ? 'none' : 'transform 0.15s ease',
                  }}
                />
              </div>
            </div>
          </div>,
          document.body,
        )}
    </>
  )
}

export default ItemImage