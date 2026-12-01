import { useEffect, useState } from 'react'

// After this long, tell the user the connection looks slow.
const SLOW_AFTER_MS = 10000

function LoadingOverlay({ message }: { message: string }) {
  const [slow, setSlow] = useState(false)

  useEffect(() => {
    const timer = window.setTimeout(() => setSlow(true), SLOW_AFTER_MS)
    return () => window.clearTimeout(timer)
  }, [])

  return (
    <div className="lo-overlay">
      <div className="lo-box" role="status">
        <div className="lo-spinner" aria-hidden="true" />
        <div>{message}</div>

        {slow && (
          <>
            <p className="lo-slow">
              This is taking longer than usual. Check your internet connection.
            </p>
            <button type="button" className="lo-reload" onClick={() => window.location.reload()}>
              Reload
            </button>
          </>
        )}
      </div>

      <style>{`
        .lo-overlay {
          position: fixed;
          inset: 0;
          z-index: 2500;
          display: flex;
          align-items: center;
          justify-content: center;
          padding: 16px;
          background: rgba(15, 23, 42, 0.55);
          cursor: wait;
        }
        .lo-box {
          display: flex;
          flex-direction: column;
          align-items: center;
          gap: 14px;
          min-width: 220px;
          max-width: 300px;
          padding: 26px 28px;
          border-radius: 14px;
          background: #fff;
          color: #1e293b;
          font-size: 15px;
          font-weight: 600;
          text-align: center;
          box-shadow: 0 20px 45px rgba(0, 0, 0, 0.25);
        }
        .lo-spinner {
          width: 42px;
          height: 42px;
          border: 4px solid #dbeafe;
          border-top-color: #2563eb;
          border-radius: 50%;
          animation: lo-spin 0.8s linear infinite;
        }
        .lo-slow {
          margin: 0;
          font-size: 13px;
          font-weight: 400;
          color: #64748b;
        }
        .lo-reload {
          padding: 8px 22px;
          border: none;
          border-radius: 8px;
          background: #2563eb;
          color: #fff;
          font-weight: 600;
          cursor: pointer;
        }
        @keyframes lo-spin {
          to {
            transform: rotate(360deg);
          }
        }
      `}</style>
    </div>
  )
}

export default LoadingOverlay