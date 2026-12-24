import { CaretLeft } from '@phosphor-icons/react'
import { useEffect, useRef, useState } from 'react'
import { setInert, useOverlayA11y } from '../hooks/useOverlayA11y'
import { usePressable } from '../hooks/usePressable'
import { RetryButton, StatusIcon } from './StatusParts'
import type { NewsItem } from '../types/timetable'
import { fs } from '../utils/fontScale'
import { SUBSCREEN_NAV_PADDING } from '../constants/layout'

// news.json は Git 管理の信頼できる静的ソース前提。CMS 等の動的ソースに切り替える場合は body のサニタイズ（DOMPurify 等）を必須にすること。

// bg は正しくは background（旧実装は誤ったキー名のため背景が一度も描画されていなかった）。
// 値は index.css の --news-tag-*-bg/-fg（ライト/ダーク両対応）。以前流用していた
// --icon-*-fg は線アイコン用（非文字 3:1）で、10px の文字としては AA を割っていた。
const TAG_STYLES: Record<string, { background: string; color: string }> = {
  important: { background: 'var(--news-tag-important-bg)', color: 'var(--news-tag-important-fg)' },
  info:      { background: 'var(--news-tag-info-bg)', color: 'var(--news-tag-info-fg)' },
  change:    { background: 'var(--news-tag-change-bg)', color: 'var(--news-tag-change-fg)' },
  event:     { background: 'var(--news-tag-event-bg)', color: 'var(--news-tag-event-fg)' },
}

interface Props {
  open: boolean
  onClose: () => void
  // お知らせ状態は App（useNews）から受け取る。本体UIの未読インジケーターと同一ソースで同期させるため。
  news: NewsItem[]
  loading: boolean
  error: string | null
  readIds: Set<number>
  markAsRead: (id: number) => void
  /** 取得に失敗したときの再取得 */
  reload: () => Promise<void>
}

function BackButton({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button
      onClick={onClick}
      className="tap-target"
      style={{ display: 'flex', alignItems: 'center', gap: 4, background: 'none', border: 'none', color: 'var(--ui-accent-fg)', fontSize: fs(15), fontWeight: 600, cursor: 'pointer', padding: '4px 0' }}
    >
      <CaretLeft size={18} weight="bold" color="var(--ui-accent-fg)" aria-hidden="true" />
      {label}
    </button>
  )
}

function NewsTag({ tag, tagLabel }: { tag: string; tagLabel: string }) {
  const style = TAG_STYLES[tag] ?? TAG_STYLES.info
  return (
    <span style={{ ...style, fontSize: fs(10), fontWeight: 700, padding: '3px 8px', borderRadius: 20, display: 'inline-flex', alignItems: 'center' }}>
      {tagLabel}
    </span>
  )
}

interface NewsListItemProps {
  item: NewsItem
  isUnread: boolean
  onOpen: () => void
}

/**
 * 一覧の各行はカード単位で押下状態を持つ。
 * 親で状態を共有すると、複数カードが同時に押下表示になるためここへ閉じ込める。
 */
function NewsListItem({ item, isUnread, onOpen }: NewsListItemProps) {
  const { pressed, pressHandlers } = usePressable()

  return (
    <button
      type="button"
      onClick={onOpen}
      {...pressHandlers}
      aria-label={`${item.tagLabel} ${item.title}${isUnread ? '（未読）' : ''}`}
      style={{
        background: pressed ? 'var(--row-active)' : isUnread ? 'var(--news-unread-bg)' : 'var(--bg-card)',
        borderRadius: 18, padding: '16px 18px', cursor: 'pointer',
        display: 'flex', flexDirection: 'column', gap: 8, width: '100%', textAlign: 'left', font: 'inherit',
        border: 'none',
        // 地（--bg-page）が白なので、既読カード（--bg-card = 白）は輪郭が無いと
        // 面として立たない。未読カードは自前の色を持つので囲わない。
        boxShadow: !pressed && !isUnread ? 'inset 0 0 0 1px var(--row-card-border)' : 'none',
        transition: pressed ? 'none' : 'background 0.3s',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
          <NewsTag tag={item.tag} tagLabel={item.tagLabel} />
          {isUnread && (
            <span style={{ fontSize: fs(10), fontWeight: 700, padding: '3px 8px', borderRadius: 20, background: 'var(--news-unread-accent)', color: 'var(--news-unread-on-accent)' }}>
              未読
            </span>
          )}
        </div>
        <span style={{ fontSize: fs(11), color: 'var(--text-muted)' }}>{item.date}</span>
      </div>
      <p style={{ fontSize: fs(15), fontWeight: 700, color: 'var(--text-primary)', lineHeight: 1.35 }}>{item.title}</p>
      <p style={{ fontSize: fs(12), color: 'var(--chip-text)', lineHeight: 1.5, display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>
        {item.preview}
      </p>
    </button>
  )
}

function NewsDetail({ item, onBack }: { item: NewsItem; onBack: () => void }) {
  const backRef = useRef<HTMLDivElement>(null)
  // 詳細を開いた直後は「お知らせ」（戻る）へフォーカスを移す
  useEffect(() => {
    backRef.current?.querySelector<HTMLButtonElement>('button')?.focus()
  }, [])

  return (
    /* overflow:hidden の本パネル自体がスクロールコンテナ扱いになり親の touchAction が
       効かないため、ここにも touchAction を付けて NavBar 起点の貫通スクロールを防ぐ */
    <div style={{ position: 'absolute', inset: 0, background: 'var(--bg-page)', display: 'flex', flexDirection: 'column', overflow: 'hidden', zIndex: 10, transition: 'background 0.35s', touchAction: 'pinch-zoom' }}>
      <div ref={backRef} style={{ background: 'var(--bg-card)', padding: SUBSCREEN_NAV_PADDING, borderBottom: '.5px solid var(--border2)', flexShrink: 0, transition: 'background 0.35s' }}>
        <div className="pc-bounded" style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
          <BackButton label="お知らせ" onClick={onBack} />
        </div>
      </div>
      {/* 本文スクローラ（contain + 常時スクロール可能化。露出色 = --bg-page） */}
      <div style={{ flex: 1, overflowY: 'auto', overscrollBehavior: 'contain' }}>
        <div className="pc-bounded" style={{ minHeight: 'calc(100% + 1px)', padding: '24px 20px 40px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 12 }}>
          <NewsTag tag={item.tag} tagLabel={item.tagLabel} />
          <span style={{ fontSize: fs(12), color: 'var(--text-muted)' }}>{item.date}</span>
        </div>
        <h2 className="selectable" style={{ fontSize: fs(20), fontWeight: 800, color: 'var(--text-primary)', lineHeight: 1.3, marginBottom: 16, letterSpacing: '-.3px' }}>
          {item.title}
        </h2>
        <div style={{ height: .5, background: 'var(--border2)', marginBottom: 16 }} />
        <div
          className="selectable"
          style={{ fontSize: fs(14), color: 'var(--text-secondary)', lineHeight: 1.8 }}
          dangerouslySetInnerHTML={{ __html: item.body }}
        />
        </div>{/* / 内側ラッパー */}
      </div>
    </div>
  )
}

export function NewsScreen({ open, onClose, news, loading, error, readIds, markAsRead, reload }: Props) {
  const [selected, setSelected] = useState<NewsItem | null>(null)
  const [reloading, setReloading] = useState(false)

  const handleRetry = () => {
    if (reloading) return
    setReloading(true)
    void reload().finally(() => setReloading(false))
  }

  // 閉時の inert 化、開いた直後の初期フォーカス、閉時のフォーカス復帰。
  // Escape は詳細を開いていれば詳細を、そうでなければ画面を閉じる。
  const rootRef = useOverlayA11y(open, {
    onEscape: () => { if (selected) closeDetail(); else onClose() },
  })

  // 詳細パネルを開いている間は、その背後のナビバーとリストを操作対象から外す
  const navRef = useRef<HTMLDivElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const returnFocusRef = useRef<HTMLElement | null>(null)
  useEffect(() => {
    setInert(navRef.current, selected !== null)
    setInert(listRef.current, selected !== null)
  }, [selected])

  // 画面を閉じたら詳細も畳む（次に開いたときリストから始まるように）
  useEffect(() => { if (!open) setSelected(null) }, [open])

  const openDetail = (item: NewsItem) => {
    returnFocusRef.current = document.activeElement as HTMLElement | null
    markAsRead(item.id)
    setSelected(item)
  }

  const closeDetail = () => {
    setSelected(null)
    const prev = returnFocusRef.current
    returnFocusRef.current = null
    // リストの inert 解除（再描画後の effect）を待ってから戻す
    setTimeout(() => {
      if (prev && document.contains(prev)) prev.focus()
    }, 0)
  }

  return (
    /* fixed: ビューポート基準の全画面パネル（absolute だとドキュメント全高になり
       内部スクローラが機能しない）。touchAction: NavBar 等の非スクロール部起点の
       タッチによる背後 body への貫通スクロールを防ぐ（ピンチズームは許可）。 */
    <div ref={rootRef} role="dialog" aria-modal="true" aria-label="お知らせ" aria-hidden={!open} style={{
      position: 'fixed', inset: 0, background: 'var(--bg-page)',
      transform: open ? 'translateX(0)' : 'translateX(100%)',
      transition: 'transform 0.32s cubic-bezier(.4,0,.2,1), background 0.35s',
      zIndex: 50, display: 'flex', flexDirection: 'column',
      touchAction: 'pinch-zoom',
    }}>
      {/* ナビバー */}
      <div ref={navRef} style={{ background: 'var(--bg-card)', padding: SUBSCREEN_NAV_PADDING, borderBottom: '.5px solid var(--border2)', flexShrink: 0, transition: 'background 0.35s' }}>
        <div className="pc-bounded" style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
          <BackButton label="戻る" onClick={onClose} />
          <h1 style={{ fontSize: fs(17), fontWeight: 700, color: 'var(--text-primary)', letterSpacing: '-.3px' }}>お知らせ</h1>
        </div>
      </div>

      {/* リスト。contain で外への連鎖を遮断し、バウンス/ストレッチは領域自身が担う
          （露出色 = パネル背景 --bg-page）。内側ラッパーの minHeight 100%+1px で
          内容が短くても常にスクロール可能にする（iOS の連鎖遮断の成立条件）。 */}
      <div ref={listRef} style={{ flex: 1, overflowY: 'auto', overscrollBehavior: 'contain' }}>
        <div className="pc-bounded" style={{ minHeight: 'calc(100% + 1px)', padding: '16px 14px 32px', display: 'flex', flexDirection: 'column', gap: 10 }}>
        {loading && <p style={{ textAlign: 'center', color: 'var(--text-muted)', fontSize: fs(13), padding: '32px 0' }}>読み込み中...</p>}
        {error && !loading && (
          <div
            className="section-card rounded-[20px] text-center"
            style={{ padding: 'var(--card-pad-message)', background: 'rgba(239,68,68,0.1)', border: '1px solid rgba(239,68,68,0.3)' }}
          >
            <div className="flex flex-col items-center gap-2">
              <div className="mb-0.5"><StatusIcon status="no-data" /></div>
              <p className="text-[calc(14px*var(--font-scale))] font-bold leading-normal" style={{ color: 'var(--text-primary)' }}>
                お知らせを取得できませんでした
              </p>
              <p className="selectable text-[calc(12px*var(--font-scale))] leading-relaxed" style={{ color: 'var(--chip-text)' }}>
                {error}
              </p>
              <RetryButton size="lg" refreshing={reloading} onRetry={handleRetry} />
            </div>
          </div>
        )}
        {/* 取得に成功して 0 件のとき。白い画面のままにしない（書式は読み込み中の行と同じ） */}
        {!loading && !error && news.length === 0 && (
          <p style={{ textAlign: 'center', color: 'var(--text-muted)', fontSize: fs(13), padding: '32px 0' }}>お知らせはありません</p>
        )}
        {!loading && news.map(item => (
          <NewsListItem
            key={item.id}
            item={item}
            isUnread={!readIds.has(item.id) && item.unread}
            onOpen={() => openDetail(item)}
          />
        ))}
        </div>{/* / 内側ラッパー */}
      </div>

      {/* 詳細スクリーン */}
      {selected && <NewsDetail item={selected} onBack={closeDetail} />}
    </div>
  )
}
