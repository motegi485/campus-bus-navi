import { Component, type ErrorInfo, type ReactNode } from 'react'
import { fs } from '../utils/fontScale'
import { SCHOOL_BUS_INFO_URL, FEEDBACK_URL } from '../constants/links'

/** StatusCard のリンクと同じ見た目（12px・semibold・下線の代わりの下境界） */
const linkStyle = {
  fontSize: fs(12),
  fontWeight: 600,
  color: 'var(--chip-text)',
  textDecoration: 'none',
  borderBottom: '1px solid var(--chip-border)',
  paddingBottom: 1,
} as const

interface Props {
  children: ReactNode
}

interface State {
  hasError: boolean
}

export class ErrorBoundary extends Component<Props, State> {
  state: State = { hasError: false }

  static getDerivedStateFromError(): State {
    return { hasError: true }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('アプリでエラーが発生しました:', error, info.componentStack)
  }

  render() {
    if (!this.state.hasError) return this.props.children

    return (
      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          minHeight: '100vh',
          padding: 24,
          textAlign: 'center',
          background: 'var(--bg-page)',
          color: 'var(--text-primary)',
        }}
      >
        <p style={{ fontSize: fs(17), fontWeight: 700, marginBottom: 8 }}>
          問題が発生しました
        </p>
        <p style={{ fontSize: fs(13), color: 'var(--text-muted)', marginBottom: 20 }}>
          お手数ですが、再読み込みをお試しください。
        </p>
        <button
          onClick={() => window.location.reload()}
          style={{
            padding: '10px 24px',
            borderRadius: 999,
            background: '#0ea5e9',
            color: '#fff',
            fontSize: fs(14),
            fontWeight: 600,
          }}
        >
          再読み込み
        </button>
        {/* 再読み込みで直らないときの行き先。StatusCard（no-data）と同じ定数・同じ文言・
            同じ色のトークンにする（--chip-text は --bg-page の上でも AA を満たす）。
            初期化のボタンは置かない（処理は App の中にあり、落ちた App からは呼べない） */}
        <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'center', columnGap: 18, rowGap: 6, marginTop: 20 }}>
          <a href={SCHOOL_BUS_INFO_URL} target="_blank" rel="noopener noreferrer" style={linkStyle}>
            大学ホームページ ↗
          </a>
          <a href={FEEDBACK_URL} target="_blank" rel="noopener noreferrer" style={linkStyle}>
            不具合を報告 ↗
          </a>
        </div>
      </div>
    )
  }
}
