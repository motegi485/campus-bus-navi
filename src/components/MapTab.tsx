import type { CSSProperties } from 'react'
import { MapPin } from '@phosphor-icons/react'
import type { BusStopCoords, RouteKey } from '../types/timetable'
import { buildMapUrl } from '../utils/buildMapUrl'
import { buildEmbedMapUrl, buildEmbedStreetViewUrl, STREET_VIEW_SPOTS } from '../utils/buildEmbedUrl'
import { fs } from '../utils/fontScale'
import { RouteToggle } from './RouteToggle'
import { ExternalLinkIcon } from './ExternalLinkIcon'

/**
 * 地図と Street View の枠。下の 2 つの角だけ角丸を小さくする。Google の帰属表示（「利用規約」
 * などのリンク）が下端の角まで並び、22px では右端の文字が欠けるため。帰属表示は隠せない。
 * 欠けないのは PC の Chrome の実測で 15px まで（2026-12-25）。フォントの違いのぶん余裕を取る。
 */
const EMBED_FRAME_STYLE: CSSProperties = {
  height: 326, borderRadius: '22px 22px 12px 12px', border: '1px solid var(--row-card-border)', overflow: 'hidden',
}

interface Props {
  coords: BusStopCoords
  stopName: string
  destination: string
  route: RouteKey
  onChangeRoute: (route: RouteKey) => void
}

/**
 * マップタブ（改修たたき台 2b）。
 * 地図・Street View とも APIキー不要の Google 埋め込み iframe（buildEmbedUrl.ts）を使う。
 * ルート案内行は buildMapUrl.ts の Google マップ起動リンクをそのまま流用する。
 */
export function MapTab({ coords, stopName, destination, route, onChangeRoute }: Props) {
  const mapUrl = buildMapUrl(coords)

  return (
    <div className="flex flex-col" style={{ paddingBottom: 'calc(var(--tabbar-h) + env(safe-area-inset-bottom, 0px) + 16px)' }}>
      {/* 上端の余白はバスタブのヘッダー（App.tsx）と同じ計算にする。safe-area を
          足さないと、ノッチ機でタイトルが端末のステータスバー（時刻・電池）と重なる。 */}
      <header style={{ padding: 'calc(env(safe-area-inset-top, 0px) + 22px) 20px 0' }}>
        <h1 style={{ margin: 0, fontSize: fs(27), fontWeight: 800, letterSpacing: '-0.7px', lineHeight: 1.2, color: 'var(--text-primary)' }}>
          スクールバス乗り場
        </h1>
        <p style={{ margin: '5px 0 0', fontSize: fs(14), fontWeight: 500, color: 'var(--text-muted)' }}>
          {route === 'campus_to_station' ? '大学発' : '松永発'} → {destination}
        </p>
        <div className="mt-5">
          <RouteToggle route={route} onChange={onChangeRoute} />
        </div>
      </header>

      <div style={{ padding: '16px 16px 0' }}>
        {/* 見出しは下の「乗り場の様子」と同じ形にそろえる */}
        <h2 style={{ margin: '0 0 8px', padding: '0 4px', fontSize: fs(15), fontWeight: 700, color: 'var(--chip-text)' }}>
          乗り場マップ
        </h2>
        <div style={EMBED_FRAME_STYLE}>
          <iframe
            title={`${stopName}の地図`}
            src={buildEmbedMapUrl(coords)}
            style={{ border: 0, width: '100%', height: '100%' }}
            loading="lazy"
            referrerPolicy="no-referrer-when-downgrade"
          />
        </div>

        {/* ルート案内行（改修たたき台の行カード共通デザイン） */}
        <a
          href={mapUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="flex items-center w-full"
          style={{
            gap: 12, marginTop: 12, padding: '13px 14px', borderRadius: 16,
            background: 'var(--menu-group-bg)', border: '1px solid var(--row-card-border)',
            textDecoration: 'none', color: 'inherit',
          }}
        >
          <span
            aria-hidden="true"
            style={{
              width: 38, height: 38, flexShrink: 0, borderRadius: 12,
              background: 'var(--slot-current-bg)', color: 'var(--slot-current-fg)',
              display: 'flex', alignItems: 'center', justifyContent: 'center',
            }}
          >
            <MapPin size={20} weight="fill" aria-hidden="true" />
          </span>
          <span className="min-w-0" style={{ flex: 1 }}>
            <p style={{ margin: 0, fontSize: fs(14), fontWeight: 700, color: 'var(--text-primary)' }}>現在地からのルートを見る</p>
            <p style={{ margin: '3px 0 0', fontSize: fs(12), fontWeight: 500, color: 'var(--text-secondary)' }}>Googleマップで徒歩ルートを開く</p>
          </span>
          <span style={{ flexShrink: 0, color: 'var(--text-muted)' }}>
            <ExternalLinkIcon width={13} height={13} />
          </span>
        </a>
      </div>

      {/* 乗り場の様子（Street View 埋め込み）。パノラマ・向きはルート別に固定（STREET_VIEW_SPOTS） */}
      <div style={{ padding: '14px 16px 0' }}>
        <h2 style={{ margin: '0 0 8px', padding: '0 4px', fontSize: fs(15), fontWeight: 700, color: 'var(--chip-text)' }}>
          乗り場の様子
        </h2>
        <div style={EMBED_FRAME_STYLE}>
          <iframe
            title={`${stopName}のストリートビュー`}
            src={buildEmbedStreetViewUrl(coords, STREET_VIEW_SPOTS[route])}
            style={{ border: 0, width: '100%', height: '100%' }}
            loading="lazy"
            referrerPolicy="no-referrer-when-downgrade"
          />
        </div>
      </div>

      <div style={{ height: 22 }} />
    </div>
  )
}
