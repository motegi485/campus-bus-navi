import { useState, useCallback, useRef } from 'react'
import { fs } from '../utils/fontScale'
import { TOAST_TOP } from '../constants/layout'

interface ToastState {
  message: string
  visible: boolean
}

export function useToast() {
  const [toast, setToast] = useState<ToastState>({ message: '', visible: false })
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const showToast = useCallback((message: string, duration = 2200) => {
    if (timerRef.current) clearTimeout(timerRef.current)
    setToast({ message, visible: true })
    timerRef.current = setTimeout(() => {
      setToast(prev => ({ ...prev, visible: false }))
    }, duration)
  }, [])

  return { toast, showToast }
}

interface ToastProps {
  message: string
  visible: boolean
}

export function Toast({ message, visible }: ToastProps) {
  return (
    <div
      // 更新の開始・成功・失敗はここにしか出ない。live region が無いと
      // 画面を見ていない利用者には結果が一切伝わらない。
      // 本文は visible のときだけ入れる（消えるときに読み上げ直させない）
      role="status"
      aria-live="polite"
      aria-atomic="true"
      style={{
        position: 'absolute',
        top: TOAST_TOP,
        left: '50%',
        transform: `translateX(-50%) translateY(${visible ? '0' : '-8px'})`,
        background: 'rgba(15,23,42,0.88)',
        color: 'white',
        fontSize: fs(12),
        fontWeight: 600,
        padding: '8px 16px',
        borderRadius: '20px',
        whiteSpace: 'nowrap',
        zIndex: 200,
        opacity: visible ? 1 : 0,
        transition: 'opacity 0.2s, transform 0.2s',
        pointerEvents: 'none',
        backdropFilter: 'blur(8px)',
      }}
    >
      {visible ? message : ''}
    </div>
  )
}
