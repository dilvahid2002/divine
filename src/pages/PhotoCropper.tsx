import { useEffect, useRef, useState } from 'react'

// Passport photo ratio 35 x 45 mm, saved at 700 x 900 px.
const OUTPUT_W = 700
const OUTPUT_H = 900
const MAX_ZOOM = 4

/** x / y are the photo centre's offset from the frame centre, in output pixels. */
export interface CropView {
  zoom: number
  x: number
  y: number
}

interface PhotoCropperProps {
  file: File
  initialView?: CropView
  onCancel: () => void
  onDone: (cropped: File, view: CropView) => void
  onError: (message: string) => void
}

function PhotoCropper({ file, initialView, onCancel, onDone, onError }: PhotoCropperProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const dragRef = useRef<{ x: number; y: number } | null>(null)

  const [image, setImage] = useState<HTMLImageElement | null>(null)
  const [view, setView] = useState<CropView>(initialView ?? { zoom: 1, x: 0, y: 0 })
  const [working, setWorking] = useState(false)

  useEffect(() => {
    const url = URL.createObjectURL(file)
    const loaded = new Image()
    loaded.onload = () => setImage(loaded)
    loaded.onerror = () => onError('This image could not be opened. Choose another one.')
    loaded.src = url

    return () => {
      loaded.onload = null
      loaded.onerror = null
      URL.revokeObjectURL(url)
    }
    // onError is only a message callback; reload only when the file changes
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [file])

  // Keeps the photo covering the whole frame, so there are never empty edges.
  const clamp = (next: CropView): CropView => {
    if (!image) return next

    const zoom = Math.min(MAX_ZOOM, Math.max(1, next.zoom))
    const scale = Math.max(OUTPUT_W / image.width, OUTPUT_H / image.height) * zoom
    const maxX = Math.max(0, (image.width * scale - OUTPUT_W) / 2)
    const maxY = Math.max(0, (image.height * scale - OUTPUT_H) / 2)

    return {
      zoom,
      x: Math.min(maxX, Math.max(-maxX, next.x)),
      y: Math.min(maxY, Math.max(-maxY, next.y)),
    }
  }

  // The canvas is both the preview and the saved result.
  useEffect(() => {
    const context = canvasRef.current?.getContext('2d')
    if (!context || !image) return

    const scale = Math.max(OUTPUT_W / image.width, OUTPUT_H / image.height) * view.zoom
    const width = image.width * scale
    const height = image.height * scale

    context.fillStyle = '#fff' // for transparent PNG / WebP
    context.fillRect(0, 0, OUTPUT_W, OUTPUT_H)
    context.drawImage(
      image,
      (OUTPUT_W - width) / 2 + view.x,
      (OUTPUT_H - height) / 2 + view.y,
      width,
      height,
    )
  }, [image, view])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onCancel()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onCancel])

  const move = (dx: number, dy: number) =>
    setView((current) => clamp({ ...current, x: current.x + dx, y: current.y + dy }))

  const changeZoom = (zoom: number) =>
    setView((current) => {
      // zoom around the middle of the frame
      const ratio = zoom / current.zoom
      return clamp({ zoom, x: current.x * ratio, y: current.y * ratio })
    })

  const handlePointerMove = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const last = dragRef.current
    if (!last) return

    // screen pixels -> output pixels
    const factor = OUTPUT_W / event.currentTarget.clientWidth
    move((event.clientX - last.x) * factor, (event.clientY - last.y) * factor)
    dragRef.current = { x: event.clientX, y: event.clientY }
  }

  const handleKeyDown = (event: React.KeyboardEvent) => {
    const steps: Record<string, [number, number]> = {
      ArrowLeft: [-10, 0],
      ArrowRight: [10, 0],
      ArrowUp: [0, -10],
      ArrowDown: [0, 10],
    }
    const step = steps[event.key]
    if (!step) return

    event.preventDefault()
    move(...step)
  }

  const apply = () => {
    const canvas = canvasRef.current
    if (!canvas || !image) return

    setWorking(true)
    canvas.toBlob(
      (blob) => {
        if (!blob) {
          setWorking(false)
          onError('Could not crop the photo. Try another image.')
          return
        }
        onDone(new File([blob], 'official-passport.jpg', { type: 'image/jpeg' }), view)
      },
      'image/jpeg',
      0.92,
    )
  }

  return (
    <div className="um-camera-overlay">
      <div className="um-camera um-crop" role="dialog" aria-modal="true" aria-label="Adjust photo">
        <h2>Adjust photo</h2>

        <div className="um-crop-frame">
          <canvas
            ref={canvasRef}
            width={OUTPUT_W}
            height={OUTPUT_H}
            tabIndex={0}
            aria-label="Photo preview. Drag or use arrow keys to move."
            onPointerDown={(event) => {
              event.currentTarget.setPointerCapture(event.pointerId)
              dragRef.current = { x: event.clientX, y: event.clientY }
            }}
            onPointerMove={handlePointerMove}
            onPointerUp={() => (dragRef.current = null)}
            onPointerCancel={() => (dragRef.current = null)}
            onKeyDown={handleKeyDown}
          />
          <div className="um-crop-guide" />
        </div>

        <p className="um-camera-tip">Drag to position. Keep the face inside the oval.</p>

        <label className="um-crop-zoom">
          <span>Zoom</span>
          <input
            type="range"
            min={1}
            max={MAX_ZOOM}
            step={0.01}
            value={view.zoom}
            onChange={(event) => changeZoom(Number(event.target.value))}
          />
        </label>

        <div className="um-camera-actions">
          <button type="button" className="cancel-button" onClick={onCancel}>
            Cancel
          </button>
          <button
            type="button"
            className="cancel-button"
            onClick={() => setView({ zoom: 1, x: 0, y: 0 })}
          >
            Reset
          </button>
          <button type="button" className="save-button" onClick={apply} disabled={!image || working}>
            Apply crop
          </button>
        </div>
      </div>
    </div>
  )
}

export default PhotoCropper