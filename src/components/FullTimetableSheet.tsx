import { X, CalendarBlank } from '@phosphor-icons/react'
import { useEffect, useRef, useState } from 'react'
import type { Dayjs } from 'dayjs'
import type { ScheduleEntry, RouteKey, DiagramType } from '../types/timetable'
import { tapFeedback } from '../utils/haptics'
import { LEAD_OPTIONS, MAX_DEPARTURES_PER_ROUTE, type ReminderLead, type ReminderLoadState } from '../hooks/useDepartureReminders'
import { TimetableGrid } from './TimetableGrid'
import { RouteToggle } from './RouteToggle'
import { DayBadge } from './DayBadge'
import { Spinner } from './StatusParts'
import { BellIcon } from './BellIcon'
import { useOverlayA11y } from '../hooks/useOverlayA11y'
import { useBodyScrollLock } from '../hooks/useBodyScrollLock'
import { useSheetDragToClose } from '../hooks/useSheetDragToClose'
import { useIsDesktop } from '../hooks/useIsDesktop'
import { fs } from '../utils/fontScale'
import { parseHHmmToMinutes } from '../utils/parseTime'

const DAYS_JA = ['日', '月', '火', '水', '木', '金', '土']

interface Props {
  open: boolean
  /** 日付不一致・初回取得中では、閉じアニメーション中も旧便を露出させない */
  dataAvailable: boolean
  onClose: () => void
  schedule: ScheduleEntry[]
  route: RouteKey
  onChangeRoute: (route: RouteKey) => void
  now: Dayjs
  diagramType: DiagramType
  currentDeparture?: string
  nowMinutes: number
  remaining: number
  marked: ReadonlySet<string>
  reminderReady: boolean
  reminderLoadState: ReminderLoadState
  onReloadReminders: () => void
  lead: ReminderLead
  onSave: (departures: string[], leadMinutes: ReminderLead) => Promise<boolean>
  saving: boolean
  reminderError: string | null
}

/**
 * 「本日の全時刻表」を下から出す全画面シート（改修デザイン §10, §20 画面別メモ 2a）。
 * ホームの「全時刻表 ›」から開く。ルートトグルと日付ピルはシート内にも置き、
 * ホームを閉じなくてもルートや日付の文脈を保てるようにする。
 */
export function FullTimetableSheet({
  open: requestedOpen,
  dataAvailable,
  onClose,
  schedule,
  route,
  onChangeRoute,
  now,
  diagramType,
  currentDeparture,
  nowMinutes,
  remaining,
  marked,
  reminderReady,
  reminderLoadState,
  onReloadReminders,
  lead,
  onSave,
  saving,
  reminderError,
}: Props) {
  const open = requestedOpen && dataAvailable
  const contextKey = JSON.stringify([now.format('YYYY-MM-DD'), route, schedule.map(entry => entry.departure)])
  const [selectionKey, setSelectionKey] = useState<string | null>(null)
  // 方向・日付・便一覧・読み込み状態が変わった最初の描画から旧選択を使わせない。
  const selectMode = open && selectionKey === contextKey && reminderReady && reminderLoadState === 'ok'
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set())
  // 選んだあとに発車した便は、数・上限・保存のどれにも入れない（マスは押せなくなるので、残すと外せない）
  const selected = new Set(
    schedule.map(entry => entry.departure).filter(d => picked.has(d) && (parseHHmmToMinutes(d) ?? -1) > nowMinutes)
  )
  // 何も選ばず、解除する予約も無い。保存するものが無いので、保存ボタンを押せなくする
  const nothingToSave = selected.size === 0 && marked.size === 0
  // 「何分前」も便と同じく、保存するまではここの下書き。キャンセルすれば捨てられる
  const [draftLead, setDraftLead] = useState(lead)
  const rootRef = useOverlayA11y(open, { onEscape: onClose })
  const grabberRef = useRef<HTMLDivElement>(null)
  // 1024px以上は下からのシートではなく中央モーダル（見た目の入れ物だけの
  // 切替。背面スクロールロック・Escape・背景タップ・×ボタンで閉じる・
  // タップだけでは閉じない、という契約はここでは一切変更しない）。
  const desktop = useIsDesktop()

  // 開いている間は背面のホームを固定する（シートの非スクロール領域から背面が動くため）
  useBodyScrollLock(open)
  // 上グラバーを下へ引いて閉じる。PC 幅ではグラバーを描画しないので無効にする。開いたまま
  // 幅の境をまたいだとき（iPad の回転・分割表示など）は、ここが変わってリスナーを張り直す
  useSheetDragToClose(rootRef, grabberRef, open && !desktop, onClose)

  // 閉じた後や文脈が変わった後に、前の選択を復活させない。
  useEffect(() => {
    if (!open || selectionKey !== contextKey || !reminderReady || reminderLoadState !== 'ok') {
      setSelectionKey(null)
    }
  }, [open, selectionKey, contextKey, reminderReady, reminderLoadState])

  const isLastBus = remaining === 1
  const lastEntry = schedule.length > 0 ? schedule[schedule.length - 1] : null

  const enterSelectMode = () => {
    if (!open || saving || !reminderReady || reminderLoadState !== 'ok') return
    tapFeedback(8)
    setPicked(marked)
    setDraftLead(lead)
    setSelectionKey(contextKey)
  }

  const toggle = (departure: string) => {
    if (!selectMode || saving) return
    tapFeedback(6)
    setPicked(prev => {
      const next = new Set(prev)
      next.has(departure) ? next.delete(departure) : next.add(departure)
      return next
    })
  }

  const commit = async () => {
    if (!selectMode || saving || nothingToSave) return
    tapFeedback(10)
    const ok = await onSave(Array.from(selected), draftLead)
    if (ok) setSelectionKey(null)
  }

  return (
    <>
      <div
        aria-hidden="true"
        className="sheet-backdrop"
        style={{ zIndex: 45, opacity: open ? 1 : 0, pointerEvents: open ? 'auto' : 'none' }}
        onClick={onClose}
      />
      <div
        ref={rootRef}
        role="dialog"
        aria-modal="true"
        aria-label="本日の全時刻表"
        aria-hidden={!open}
        className={`sheet-panel${open ? '' : ' sheet-panel-closed'}`}
        style={{ zIndex: 46, pointerEvents: open ? 'auto' : 'none', visibility: dataAvailable ? undefined : 'hidden' }}
      >
        {/* 上グラバー（下へ引くと閉じるハンドル）。PC（中央モーダル）では
            ドラッグクローズ自体が不要なため描画しない。
            当たり判定は横いっぱい・上下の余白込みで確保する。指で掴む対象なので
            見た目の 36×5 のままでは狭い。touchAction: none はハンドル上での
            ブラウザ既定のスクロールを止め、ドラッグを確実に拾うために必要。 */}
        {!desktop && (
          <div
            ref={grabberRef}
            aria-hidden="true"
            style={{
              display: 'flex', justifyContent: 'center', alignItems: 'center',
              padding: '10px 0 12px', flexShrink: 0,
              touchAction: 'none', cursor: 'grab',
            }}
          >
            <div style={{ width: 36, height: 5, borderRadius: 9999, background: 'var(--sheet-grabber)' }} />
          </div>
        )}

        {/* 本文スクローラ。タイトルと閉じるボタンもこの中に入れる（外に固定すると
            下に引っ張ったとき本文だけが動き、見出しだけ取り残されて見えるため）。 */}
        <div
          style={{
            flex: 1, overflowY: 'auto', overscrollBehavior: 'contain',
            // 選択モードでは、下端に張り付く保存ボタンの高さぶん（エラー文が出ている間はそのぶんも）。
            // キーボードで移ったマスが下に隠れないようにする
            scrollPaddingBottom: selectMode ? `calc(env(safe-area-inset-bottom, 0px) + ${reminderError ? 160 : 80}px)` : undefined,
          }}
        >
          {/* ヘッダー: タイトル + 閉じるボタン。グラバーが無い分、PCでは上の余白を足す */}
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: desktop ? '18px 20px 0' : '2px 20px 0' }}>
            <h2 style={{ fontSize: fs(20), fontWeight: 800, color: 'var(--text-primary)', letterSpacing: '-.4px' }}>本日の全時刻表</h2>
            <button
              type="button"
              onClick={onClose}
              aria-label="閉じる"
              // すぐ上でスクローラが切れるので、押せる範囲を下へずらす
              className="tap-target [--tap-shift:4px]"
              style={{
                width: 32, height: 32, borderRadius: '50%', flexShrink: 0,
                background: 'var(--past-bg)', border: 'none', cursor: 'pointer',
                display: 'flex', alignItems: 'center', justifyContent: 'center',
              }}
            >
              <X size={15} weight="bold" color="var(--chip-text)" aria-hidden="true" />
            </button>
          </div>

          <div style={{ padding: '14px 20px 0' }}>
            {/* ルートトグル（シート内にも置く） */}
            <fieldset disabled={saving} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
              <RouteToggle route={route} onChange={next => { if (!saving) onChangeRoute(next) }} />
            </fieldset>

            {/* 日付ピル（種別バッジも同じピルの中に置く） */}
            <div
              // 1 行に入らないときは、日付を途中で折らずに種別を次の行へ送る（ホームの日付ピルと同じ）
              className="flex flex-wrap items-center gap-[9px]"
              style={{ background: 'var(--past-bg)', borderRadius: 14, padding: '10px 13px', marginTop: 14 }}
            >
              <CalendarBlank size={18} weight="regular" color="var(--text-muted)" aria-hidden="true" />
              <span style={{ fontSize: fs(14.5), fontWeight: 700, color: 'var(--text-primary)', whiteSpace: 'nowrap' }}>
                {now.month() + 1}/{now.date()}（{DAYS_JA[now.day()]}）
              </span>
              <DayBadge type={diagramType} />
            </div>

            {/* 残り本数・最終便の情報ピル */}
            {schedule.length > 0 && (
              <div className="flex items-center" style={{ gap: 8, marginTop: 12 }}>
                <span
                  className="inline-flex items-center whitespace-nowrap"
                  style={{ gap: 6, borderRadius: 9999, padding: '7px 12px', fontSize: fs(12.5), fontWeight: 800, background: 'var(--slot-current-bg)', color: 'var(--slot-current-fg)' }}
                >
                  <span aria-hidden="true" style={{ width: 7, height: 7, borderRadius: '50%', background: 'var(--route-solid)', display: 'inline-block' }} />
                  {isLastBus ? '最終便' : `残り${remaining}本`}
                </span>
                {lastEntry && (
                  <span
                    className="whitespace-nowrap"
                    // --past-bg 上の 12.5px。--text-secondary はライトで 4.40:1 と AA を割るので --chip-text（6.88:1）
                    style={{ borderRadius: 9999, padding: '7px 12px', fontSize: fs(12.5), fontWeight: 800, background: 'var(--past-bg)', color: 'var(--chip-text)' }}
                  >
                    最終 {lastEntry.departure}
                  </span>
                )}
              </div>
            )}
          </div>

          {schedule.length === 0 ? (
            <p className="text-[calc(13px*var(--font-scale))] text-center py-10" style={{ color: 'var(--text-muted)', padding: '0 20px' }}>
              本日の運行はありません
            </p>
          ) : (
            <>
              {selectMode && (
                <div className="mb-3" style={{ padding: '0 20px' }}>
                  <div className="flex items-center justify-between mb-2">
                    <span className="inline-flex items-center gap-1.5 text-[calc(12.5px*var(--font-scale))] font-bold" style={{ color: 'var(--text-primary)' }}>
                      <BellIcon width={13} height={13} /> 通知する便を選ぶ
                    </span>
                    <button
                      type="button"
                      onClick={() => { if (!saving) { tapFeedback(8); setSelectionKey(null) } }}
                      disabled={saving}
                      className="text-[calc(12px*var(--font-scale))] font-bold"
                      // padding と同じ量の負の margin で、文字の位置を変えずに押せる範囲だけを広げる
                      style={{ color: 'var(--route-accent-fg)', background: 'none', border: 'none', cursor: 'pointer', padding: '8px 12px', margin: '-8px -12px' }}
                    >
                      キャンセル
                    </button>
                  </div>

                  <p className="text-[calc(11px*var(--font-scale))] mb-1.5" style={{ color: 'var(--text-secondary)' }}>
                    何分前に通知しますか
                  </p>
                  <div className="flex gap-[2px] rounded-[20px] p-[3px] mb-3" style={{ background: 'var(--bg-input)' }}>
                    {LEAD_OPTIONS.map(option => {
                      const active = option === draftLead
                      return (
                        <button
                          key={option}
                          type="button"
                          onClick={() => { if (!saving) { tapFeedback(6); setDraftLead(option) } }}
                          disabled={saving}
                          aria-pressed={active}
                          className="tap-target flex-1 rounded-[18px] py-[5px] text-[calc(11.5px*var(--font-scale))] font-bold tabular-nums"
                          style={{
                            background: active ? 'var(--bg-card)' : 'transparent',
                            color: active ? 'var(--route-accent-fg)' : 'var(--chip-text)',
                            border: 'none',
                            boxShadow: active ? '0 1px 2px rgba(15,23,42,.14)' : 'none',
                            cursor: 'pointer',
                          }}
                        >
                          {option}分前
                        </button>
                      )
                    })}
                  </div>

                  <p className="text-[calc(11px*var(--font-scale))]" style={{ color: 'var(--text-secondary)' }}>
                    通知したい便をタップしてください（{MAX_DEPARTURES_PER_ROUTE} 件まで選べます）。過ぎた便は選べません。
                  </p>
                </div>
              )}

              <div style={{ padding: '14px 20px 22px' }}>
                <fieldset disabled={saving} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
                  <TimetableGrid
                    schedule={schedule}
                    currentDeparture={currentDeparture}
                    nowMinutes={nowMinutes}
                    marked={marked}
                    selectMode={selectMode}
                    selected={selected}
                    selectLimit={MAX_DEPARTURES_PER_ROUTE}
                    onToggle={toggle}
                    futureBg="var(--bg-card)"
                  />
                </fieldset>
              </div>

              {/* 選択モードの間だけ、下端に張り付ける（便の多い日は、送らないと保存ボタンが見えないため）。
                  変えるのは入れ物の style だけ。中のボタンの前に要素を足したり key を付けたりすると、
                  「通知を設定」と保存ボタンが同じ要素でなくなり、押したあとフォーカスが外れる */}
              <div
                style={selectMode ? {
                  position: 'sticky', bottom: 0,
                  background: 'var(--bg-page)', borderTop: '1px solid var(--row-card-border)',
                  padding: '12px 20px calc(env(safe-area-inset-bottom, 0px) + 12px)',
                } : { padding: '0 20px 24px' }}
              >
                {selectMode ? (
                  <>
                    <button
                      type="button"
                      onClick={commit}
                      // disabled にすると、押したこのボタンからフォーカスが外れる。押しても進まないようにするのは commit
                      aria-disabled={saving || nothingToSave || undefined}
                      className="tap-target w-full rounded-[12px] py-[11px] text-[calc(13px*var(--font-scale))] font-extrabold flex items-center justify-center gap-2"
                      style={{
                        // 地の --slot-current-fg はダークテーマで明るい色になる。文字は白固定にせず、
                        // テーマで明暗が入れ替わる --bg-card にする（NextBusCard と同じ 2 色の組み合わせ）
                        background: 'var(--slot-current-fg)',
                        color: 'var(--bg-card)', border: 'none', cursor: saving || nothingToSave ? 'default' : 'pointer',
                        opacity: nothingToSave ? 0.6 : 1,
                      }}
                    >
                      {/* 塗りつぶしボタンの上なので、中立色ではなくボタンの文字色を継ぐ */}
                      {saving && <Spinner size={13} color="currentColor" />}
                      {saving
                        ? '保存中...'
                        : nothingToSave
                        ? '通知する便を選んでください'
                        : selected.size === 0
                        ? 'このルートの通知をすべて解除'
                        : `${selected.size} 件の通知を設定`}
                    </button>
                    {reminderError && (
                      <p role="alert" className="selectable text-[calc(11.5px*var(--font-scale))] mt-2 leading-relaxed" style={{ color: 'var(--status-danger-fg)' }}>
                        {reminderError}
                      </p>
                    )}
                  </>
                ) : reminderReady && reminderLoadState === 'error' ? (
                  <div>
                    <p className="text-[calc(11.5px*var(--font-scale))] text-center leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                      設定済みの通知を読み込めませんでした。通信を確認して読み込み直してください。
                    </p>
                    <button
                      type="button"
                      onClick={() => { tapFeedback(8); onReloadReminders() }}
                      className="w-full mt-2 rounded-[12px] py-[10px] text-[calc(12px*var(--font-scale))] font-bold"
                      style={{ background: 'transparent', color: 'var(--text-secondary)', border: '1px dashed var(--chip-border)', cursor: 'pointer' }}
                    >
                      ↻ 読み込み直す
                    </button>
                  </div>
                ) : reminderReady ? (
                  <button
                    type="button"
                    onClick={enterSelectMode}
                    disabled={saving || reminderLoadState !== 'ok'}
                    className="tap-target w-full rounded-[12px] py-[10px] text-[calc(12px*var(--font-scale))] font-bold flex items-center justify-center gap-1.5"
                    style={{
                      background: 'transparent',
                      color: 'var(--text-secondary)',
                      border: '1px dashed var(--chip-border)',
                      cursor: !saving && reminderLoadState === 'ok' ? 'pointer' : 'default',
                      opacity: !saving && reminderLoadState === 'ok' ? 1 : 0.6,
                    }}
                  >
                    {saving ? (
                      '保存中...'
                    ) : reminderLoadState === 'loading' ? (
                      '設定を読み込み中...'
                    ) : (
                      <>
                        <BellIcon width={13} height={13} />
                        {marked.size > 0 ? `通知を変更（${marked.size} 件設定中）` : '通知を設定'}
                      </>
                    )}
                  </button>
                ) : (
                  <p className="text-[calc(11px*var(--font-scale))] text-center leading-relaxed" style={{ color: 'var(--text-muted)' }}>
                    発車前の通知を使うには、メニューの「設定」で通知をオンにしてください。
                  </p>
                )}
              </div>
            </>
          )}
        </div>
      </div>
    </>
  )
}
