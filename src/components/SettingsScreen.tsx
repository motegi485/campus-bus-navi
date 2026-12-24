import { CaretLeft, CaretRight, Check } from '@phosphor-icons/react'
import { useEffect, useRef, useState } from 'react'
import { setInert, useOverlayA11y } from '../hooks/useOverlayA11y'
import { usePressable } from '../hooks/usePressable'
import { fs } from '../utils/fontScale'
import { SUBSCREEN_NAV_PADDING } from '../constants/layout'
import type { AppSettings, DefaultRoute, Theme, FontSize } from '../types/timetable'
import { ReminderSection } from './ReminderSection'
import type { PushStatus } from '../hooks/usePushSubscription'
import {
  IconRouteSwap,
  IconContrast,
  IconFontSize,
  IconInfo,
  type AppIcon,
  type IconTone,
} from './AppIcons'

interface Props {
  open: boolean
  settings: AppSettings
  onClose: () => void
  onSetDefaultRoute: (v: DefaultRoute) => void
  onSetTheme: (v: Theme) => void
  onSetFontSize: (v: FontSize) => void
  push: {
    status: PushStatus
    busy: boolean
    error: string | null
    enable: () => void
    disable: () => void
  }
  /** 待機中の新しい Service Worker（アプリ本体の更新）があるか。無いときに「最新」とは言わない */
  updateAvailable: boolean
}

type SelectKey = 'route' | 'theme' | 'font'

function BackButton({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button onClick={onClick} className="tap-target" style={{ display: 'flex', alignItems: 'center', gap: 4, background: 'none', border: 'none', color: 'var(--ui-accent-fg)', fontSize: fs(15), fontWeight: 600, cursor: 'pointer', padding: '4px 0' }}>
      <CaretLeft size={18} weight="bold" color="var(--ui-accent-fg)" aria-hidden="true" />
      {label}
    </button>
  )
}

function NavBar({ title, onBack, backLabel = '戻る', covered = false }: { title: string; onBack: () => void; backLabel?: string; covered?: boolean }) {
  // covered: サブ画面（選択リスト）が上に重なっている間は Tab 順から外す
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => { setInert(ref.current, covered) }, [covered])

  return (
    <div ref={ref} style={{ background: 'var(--bg-card)', padding: SUBSCREEN_NAV_PADDING, borderBottom: '.5px solid var(--border2)', flexShrink: 0, transition: 'background 0.35s' }}>
      <div className="pc-bounded" style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
        <BackButton label={backLabel} onClick={onBack} />
        <h1 style={{ fontSize: fs(17), fontWeight: 700, color: 'var(--text-primary)', letterSpacing: '-.3px' }}>{title}</h1>
      </div>
    </div>
  )
}

/**
 * 設定行のアイコンタイル（34×34 / 角丸 10）。
 * アイコンは 19px。
 * 色は CSS 変数から引き、テーマ切替に自動追従する。
 */
function IconTile({ icon: Icon, tone }: { icon: AppIcon; tone: IconTone }) {
  return (
    <div
      style={{
        width: 34,
        height: 34,
        borderRadius: 10,
        backgroundColor: `var(--icon-${tone}-bg)`,
        color: `var(--icon-${tone}-fg)`,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        flexShrink: 0,
        transition: 'background-color 0.35s, color 0.35s',
      }}
    >
      <Icon width={19} height={19} />
    </div>
  )
}

function SettingRow({ icon, tone, title, sub, value, onClick }: { icon: AppIcon; tone: IconTone; title: string; sub: string; value: string; onClick: () => void }) {
  const { pressed, pressHandlers } = usePressable()
  return (
    <button
      type="button"
      onClick={onClick}
      {...pressHandlers}
      aria-label={`${title}（現在: ${value}）`}
      style={{
        display: 'flex', alignItems: 'center', gap: 14, padding: '14px 16px',
        width: '100%', textAlign: 'left',
        // 押した瞬間は即時に色が付き、離すと 0.3s で戻す
        background: pressed ? 'var(--row-active)' : 'transparent',
        border: 'none', borderBottom: '.5px solid var(--border)',
        cursor: 'pointer',
        transition: pressed ? 'none' : 'background 0.3s',
        font: 'inherit', color: 'inherit',
      }}
    >
      <IconTile icon={icon} tone={tone} />
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontSize: fs(15), fontWeight: 600, color: 'var(--text-primary)' }}>{title}</div>
        <div style={{ fontSize: fs(12), color: 'var(--text-muted)', marginTop: 2 }}>{sub}</div>
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
        <span style={{ fontSize: fs(14), color: 'var(--text-muted)', fontWeight: 500 }}>{value}</span>
        <CaretRight size={18} weight="bold" color="var(--text-muted)" aria-hidden="true" style={{ flexShrink: 0 }} />
      </div>
    </button>
  )
}

export function SettingsScreen({
  open,
  settings,
  onClose,
  onSetDefaultRoute,
  onSetTheme,
  onSetFontSize,
  push,
  updateAvailable,
}: Props) {
  const [selKey, setSelKey] = useState<SelectKey | null>(null)

  const SELECTS: Record<SelectKey, { title: string; current: string; options: string[]; apply: (v: string) => void }> = {
    route: {
      title: 'デフォルトルート',
      current: settings.defaultRoute === 'campus_to_station' ? '大学発' : '松永発',
      options: ['大学発', '松永発'],
      apply: (v) => onSetDefaultRoute(v === '大学発' ? 'campus_to_station' : 'station_to_campus'),
    },
    theme: {
      title: 'カラーテーマ',
      current: settings.theme === 'light' ? 'ライト' : settings.theme === 'dark' ? 'ダーク' : 'システム',
      options: ['ライト', 'ダーク', 'システム'],
      apply: (v) => onSetTheme(v === 'ライト' ? 'light' : v === 'ダーク' ? 'dark' : 'system'),
    },
    font: {
      title: 'フォントサイズ',
      current: settings.fontSize === 'small' ? '小' : settings.fontSize === 'large' ? '大' : '標準',
      options: ['小', '標準', '大'],
      apply: (v) => onSetFontSize(v === '小' ? 'small' : v === '大' ? 'large' : 'medium'),
    },
  }

  // 選択しても自動では戻らない。設定を反映するだけで、サブスクリーンは
  // ユーザーが「設定」(戻る)を押すまで開いたままにする。
  const select = (v: string) => {
    if (!selKey) return
    SELECTS[selKey].apply(v)
  }

  // 閉時の inert 化、開いた直後の初期フォーカス、閉時のフォーカス復帰。
  // Escape はサブ画面を開いていればサブ画面を、そうでなければ設定画面を閉じる。
  const rootRef = useOverlayA11y(open, {
    onEscape: () => { if (selKey) closeSelect(); else onClose() },
  })

  // サブ画面（選択リスト）を開いている間は背後の設定一覧を操作対象から外す
  const listRef = useRef<HTMLDivElement>(null)
  useEffect(() => { setInert(listRef.current, selKey !== null) }, [selKey])

  // 画面を閉じたらサブ画面も畳む
  useEffect(() => { if (!open) setSelKey(null) }, [open])

  // サブ画面の開閉時のフォーカス移動（開いたら「設定」(戻る)へ、閉じたら元の行へ）
  const subRef = useRef<HTMLDivElement>(null)
  const returnFocusRef = useRef<HTMLElement | null>(null)
  useEffect(() => {
    if (!selKey) return
    subRef.current?.querySelector<HTMLButtonElement>('button')?.focus()
  }, [selKey])

  const openSelect = (key: SelectKey) => {
    returnFocusRef.current = document.activeElement as HTMLElement | null
    setSelKey(key)
  }

  const closeSelect = () => {
    setSelKey(null)
    const prev = returnFocusRef.current
    returnFocusRef.current = null
    // 設定一覧の inert 解除（再描画後の effect）を待ってから戻す
    setTimeout(() => {
      if (prev && document.contains(prev)) prev.focus()
    }, 0)
  }

  return (
    /* fixed: ビューポート基準の全画面パネル。touchAction: NavBar 等起点の
       背後 body への貫通スクロールを防ぐ（詳細は NewsScreen.tsx のコメント参照） */
    <div ref={rootRef} role="dialog" aria-modal="true" aria-label="設定" aria-hidden={!open} style={{ position: 'fixed', inset: 0, background: 'var(--bg-page)', transform: open ? 'translateX(0)' : 'translateX(100%)', transition: 'transform 0.32s cubic-bezier(.4,0,.2,1), background 0.35s', zIndex: 50, display: 'flex', flexDirection: 'column', touchAction: 'pinch-zoom' }}>
      <NavBar title="設定" onBack={onClose} covered={selKey !== null} />

      {/* スクローラ（contain + 常時スクロール可能化。露出色 = --bg-page） */}
      <div ref={listRef} style={{ flex: 1, overflowY: 'auto', overscrollBehavior: 'contain' }}>
        <div className="pc-bounded" style={{ minHeight: 'calc(100% + 1px)', padding: '20px 16px 40px', display: 'flex', flexDirection: 'column', gap: 24 }}>

        {/* 表示セクション */}
        <Section label="表示">
          {/* タイルは緑のまま（ユーザー指示）。ここの --icon-*-bg/fg は設定の各行を
              見分けるためのカテゴリ色で、ルート色でもテーマ色でもない。
              このすぐ下の行が violet、その下が amber であるのと同列に扱う。 */}
          <SettingRow icon={IconRouteSwap} tone="green" title="デフォルトルート" sub="起動時に最初に表示するルート" value={SELECTS.route.current} onClick={() => openSelect('route')} />
          <SettingRow icon={IconContrast} tone="violet" title="カラーテーマ" sub="背景の表示モード" value={SELECTS.theme.current} onClick={() => openSelect('theme')} />
          <SettingRow icon={IconFontSize} tone="amber" title="フォントサイズ" sub="アプリ全体の文字の大きさ" value={SELECTS.font.current} onClick={() => openSelect('font')} />
        </Section>

        {/* 通知セクション（「近日公開」のプレースホルダをこの実装で置き換えた） */}
        <Section label="通知">
          <ReminderSection
            status={push.status}
            busy={push.busy}
            error={push.error}
            onEnable={push.enable}
            onDisable={push.disable}
          />
        </Section>

        {/* アプリ情報 */}
        <Section label="アプリ情報">
          <div style={{ display: 'flex', alignItems: 'center', gap: 14, padding: '14px 16px' }}>
            <IconTile icon={IconInfo} tone="indigo" />
            <div style={{ flex: 1 }}>
              <div style={{ fontSize: fs(15), fontWeight: 600, color: 'var(--text-primary)' }}>バージョン</div>
              {/* 更新が待っていないことは「最新である」ことを意味しない（確かめていない）ので、
                  そのときは補足の行を出さない */}
              {updateAvailable && (
                <div style={{ fontSize: fs(12), color: 'var(--icon-amber-fg)', marginTop: 2 }}>
                  新しいバージョンがあります
                </div>
              )}
            </div>
            <span style={{ fontSize: fs(14), color: 'var(--text-muted)', fontWeight: 500 }}>{__APP_VERSION__}</span>
          </div>
        </Section>
        </div>{/* / 内側ラッパー */}
      </div>

      {/* 選択サブスクリーン */}
      {selKey && (
        <div ref={subRef} style={{ position: 'absolute', inset: 0, background: 'var(--bg-page)', transition: 'background 0.35s', zIndex: 60, display: 'flex', flexDirection: 'column', overflow: 'hidden', touchAction: 'pinch-zoom' }}>
          <NavBar title={SELECTS[selKey].title} onBack={closeSelect} backLabel="設定" />
          <div style={{ flex: 1, overflowY: 'auto', overscrollBehavior: 'contain' }}>
            <div className="pc-bounded" style={{ minHeight: 'calc(100% + 1px)', padding: '20px 16px' }}>
            <div className="clip-focus" style={{ background: 'var(--bg-card)', borderRadius: 18, overflow: 'hidden', boxShadow: 'inset 0 0 0 1px var(--row-card-border)', transition: 'background 0.35s' }}>
              {SELECTS[selKey].options.map((opt, i) => {
                const isSelected = opt === SELECTS[selKey].current
                return (
                  <button
                    type="button"
                    key={opt}
                    onClick={() => select(opt)}
                    aria-pressed={isSelected}
                    style={{
                      display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                      width: '100%', textAlign: 'left', font: 'inherit',
                      padding: '16px 18px',
                      background: 'transparent',
                      border: 'none',
                      borderBottom: i < SELECTS[selKey].options.length - 1 ? '.5px solid var(--border)' : 'none',
                      cursor: 'pointer',
                    }}
                  >
                    <span style={{ fontSize: fs(15), fontWeight: isSelected ? 700 : 500, color: isSelected ? 'var(--ui-accent-fg)' : 'var(--text-primary)' }}>{opt}</span>
                    <Check size={20} weight="bold" color="var(--ui-accent-fg)" aria-hidden="true" style={{ flexShrink: 0, opacity: isSelected ? 1 : 0, transition: 'opacity 0.15s' }} />
                  </button>
                )
              })}
            </div>
            </div>{/* / 内側ラッパー */}
          </div>
        </div>
      )}
    </div>
  )
}

function Section({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <div style={{ fontSize: fs(11), fontWeight: 700, color: 'var(--text-muted)', letterSpacing: '1.1px', textTransform: 'uppercase', padding: '0 4px 8px' }}>{label}</div>
      {/* 地（--bg-page）が白になったので、白いカードは輪郭が無いと面として立たない。
          border ではなく inset の影で描くのは、行の内側余白・高さを 1px も
          変えないため（.section-card::after と同じ考え方）。 */}
      <div className="clip-focus" style={{ background: 'var(--bg-card)', borderRadius: 18, overflow: 'hidden', boxShadow: 'inset 0 0 0 1px var(--row-card-border)', transition: 'background 0.35s' }}>{children}</div>
    </div>
  )
}
