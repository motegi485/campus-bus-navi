import { usePressable } from '../hooks/usePressable'
import { tapFeedback } from '../utils/haptics'
import { fs } from '../utils/fontScale'

interface UpdateBannerProps {
  onUpdate: () => void
  onDismiss: () => void
}

/**
 * 新しいService Workerが検知されたときに画面下部に表示するバナー
 * registerType: 'prompt' との組み合わせで使用する
 * 「更新」タップ時は onUpdate で新しい版に切り替えて開き直す（App.tsx の handleUpdate）
 * 「あとで」タップ時は onDismiss でバナーを閉じる（セッション中は再表示しない）
 */
export function UpdateBanner({ onUpdate, onDismiss }: UpdateBannerProps) {
  const dismissPress = usePressable()
  const updatePress = usePressable()

  return (
    <div
      // 新しいバージョンの検知は、画面を見ていないと分からない状態変化なので
      // 支援技術へも通知する。操作を中断させたい性質ではないので polite
      role="status"
      aria-live="polite"
      style={{
        position: 'fixed',
        // ボトムタブバーの上に置く。以前は画面下端から 32px で、タブバー（高さ --tabbar-h）に
        // 重なり、「あとで」か「更新」を押すまでタブのアイコンを覆っていた。PC は
        // --tabbar-h が 0 なので、これまでと同じ位置になる。
        bottom: 'calc(var(--tabbar-h) + 32px)',
        left: '50%',
        transform: 'translateX(-50%)',
        background: 'rgba(15,23,42,0.92)',
        color: 'white',
        padding: '12px 20px',
        borderRadius: '24px',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        flexWrap: 'wrap',
        gap: '12px',
        fontSize: fs(13),
        fontWeight: 600,
        backdropFilter: 'blur(8px)',
        // レイヤー: 全時刻表シート(z-45/46) < NewsScreen等(50) < MobilePwaGuide(100) < UpdateBanner(110)
        zIndex: 110,
        // 幅は中身に合わせる。left: 50% で置いた要素は、幅を指定しないと使える幅が
        // 画面の半分になり、402px 幅でも 3 段に折れていた（文が 2 行に割れ、その下に
        // 「あとで」と「更新」が並ぶ。PC の実測 2026-12-23: 402px・標準で 201×118.5px。
        // max-content にすると 329×67.5px の 1 段）。
        width: 'max-content',
        // 狭い画面や文字サイズ「大」では 1 段に収まらないので、画面端に余白を残す
        // maxWidth を設け、あふれる場合だけ「文 / 2 つのボタン」の 2 段に折り返す
        // （同じ実測: 360px と 320px の標準で 99px、「大」で 104.8px）。
        maxWidth: 'calc(100vw - 32px)',
      }}
    >
      {/* アプリ本体の更新。時刻表データの更新（アプリ本体の更新を待たずに届く）と取り違えない文言にする */}
      <span>新しいバージョンがあります</span>
      {/* 2 つのボタンは 1 つにまとめる。別々に折り返すと「更新」だけが 2 段目に落ちる */}
      <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
        <button
          onClick={() => { tapFeedback(8); onDismiss() }}
          {...dismissPress.pressHandlers}
          style={{
            color: 'rgba(255,255,255,0.7)',
            fontWeight: 600,
            fontSize: fs(13),
            background: 'none',
            border: 'none',
            cursor: 'pointer',
            padding: '12px 8px',
            transform: dismissPress.pressed ? 'scale(.93)' : 'scale(1)',
            transition: 'transform .12s ease-out',
          }}
        >
          あとで
        </button>
        <button
          onClick={() => { tapFeedback(10); onUpdate() }}
          {...updatePress.pressHandlers}
          style={{
            // バナーはテーマに関わらず暗い面（rgba(15,23,42,.92)）なので、
            // テーマで反転する --ui-accent-fg ではなく固定側のトークンを使う
            color: 'var(--ui-accent-on-dark)',
            fontWeight: 800,
            fontSize: fs(13),
            background: 'none',
            border: 'none',
            cursor: 'pointer',
            padding: '12px 8px',
            transform: updatePress.pressed ? 'scale(.93)' : 'scale(1)',
            transition: 'transform .12s ease-out',
          }}
        >
          更新
        </button>
      </div>
    </div>
  )
}
