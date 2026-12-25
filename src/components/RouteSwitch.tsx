import type { RouteKey } from '../types/timetable'
import { tapFeedback } from '../utils/haptics'
import { fs } from '../utils/fontScale'
import { IconRouteSwap } from './AppIcons'

interface Props {
  route: RouteKey
  onChange: (route: RouteKey) => void
}

const OPTIONS: { key: RouteKey; label: string }[] = [
  { key: 'campus_to_station', label: '大学発' },
  { key: 'station_to_campus', label: '松永発' },
]

/**
 * 週間ダイヤの日別ビューのナビバー（--bg-card）に置く小型のルート切替スイッチ。
 *
 * ホームなどの RouteToggle とは別のコンポーネント。RouteToggle は --pill-track-bg の
 * トラックに共有ノブ（gap 4・padding 5）を置く形で、こちらは溝と落ち影で「動かせる部品」に
 * 見せる独自の表現と幾何を持つ（design-decisions.md の RouteSwitch・RouteToggle の項）。
 *
 * 「押せる部品」に見えることを最優先にしてある。ノブはルート色の縦グラデ
 * （--route-badge-grad、ヘッダーと同じ立体感）で塗り、選択中ラベルを白文字にする。
 * 以前の「白ノブ＋色文字」は白いページ面と明度差が小さく、ぱっと見でスイッチと
 * 分からなかった（2026-09-12 に変更）。塗られた側が選択中、という文法はヘッダーの
 * RouteToggle と同じ。
 * 面と影は index.css の .route-switch-track / .route-switch-knob が単一の真実源で、
 * ここには書かない。
 * 左の入替アイコンは何のスイッチかを示す静的な手掛かり（装飾なので aria-hidden）。
 *
 * 幾何はこのコンポーネント独自の契約: トラックの padding 3px・gap なしの 2 分割・
 * ノブ幅 calc(50% - 3px) が対になっている。gap を足すとノブ位置が崩れる
 * （RouteToggle は gap 4・padding 5・ノブ幅 calc(50% - 7px) で、別の幾何）。
 *
 * 文字色は AA を満たす組み合わせだけを使う。選択中の白文字はグラデの最も明るい上端でも
 * 大学発 4.54:1 / 松永発 5.72:1（index.css の実測）。未選択に --text-secondary を
 * 使うとライトで 4.20:1 となり AA を割るため、この問題のために用意された --chip-text を使う。
 */
export function RouteSwitch({ route, onChange }: Props) {
  const index = route === 'campus_to_station' ? 0 : 1

  const handle = (key: RouteKey) => {
    if (key === route) return
    tapFeedback(10)
    onChange(key)
  }

  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexShrink: 0 }}>
      <span aria-hidden="true" style={{ display: 'flex', color: 'var(--text-muted)', transition: 'color 0.35s' }}>
        <IconRouteSwap width={15} height={15} />
      </span>

      <div
        role="group"
        aria-label="ルート切替"
        className="route-switch-track"
        style={{ position: 'relative', display: 'flex', borderRadius: 9999, padding: 3 }}
      >
        {/* ノブ。位置だけをここで持ち、面・縁・影とばねは index.css 側 */}
        <div
          aria-hidden="true"
          className="route-switch-knob"
          style={{
            position: 'absolute',
            top: 3,
            bottom: 3,
            left: 3,
            width: 'calc(50% - 3px)',
            borderRadius: 9999,
            transform: `translateX(${index * 100}%)`,
          }}
        />

        {OPTIONS.map(opt => {
          const active = route === opt.key
          return (
            <button
              key={opt.key}
              type="button"
              onClick={() => handle(opt.key)}
              aria-pressed={active}
              className="tap-target"
              style={{
                position: 'relative',
                flex: 1,
                borderRadius: 9999,
                padding: '7px 14px',
                border: 'none',
                background: 'transparent',
                font: 'inherit',
                fontSize: fs(12.5),
                fontWeight: 700,
                lineHeight: 1.2,
                whiteSpace: 'nowrap',
                cursor: 'pointer',
                color: active ? '#ffffff' : 'var(--chip-text)',
                textShadow: active ? '0 1px 1px rgba(0,0,0,.16)' : 'none',
                transition: 'color .2s',
              }}
            >
              {opt.label}
            </button>
          )
        })}
      </div>
    </div>
  )
}
