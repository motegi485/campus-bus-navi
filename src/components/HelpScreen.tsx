import { CaretLeft, Chat } from '@phosphor-icons/react'
import { useState, useEffect } from 'react'
import { useOverlayA11y } from '../hooks/useOverlayA11y'
import { usePressable } from '../hooks/usePressable'
import { FEEDBACK_URL } from '../constants/links'
import { SUBSCREEN_NAV_PADDING } from '../constants/layout'
import { fs } from '../utils/fontScale'

interface Props {
  open: boolean
  onClose: () => void
}

const FAQ = [
  {
    q: 'バスの発車前に通知を受け取りたい',
    a: '2 段階の操作で設定します。\n\n1. メニューの「設定」を開き、「発車リマインダー」をオンにします。ここで通知の許可を求められます。\n2. ホームの「本日の全時刻表」を開き、「通知を設定」をタップします。何分前に通知するかを選び、通知したい便の時刻をタップして保存してください。複数の便を選べます。\n\n設定した便には、時刻表・「今後の発車時刻」・「次のバス」にベルの印が付きます。通知はアプリを閉じていても届きます。',
  },
  {
    q: '通知はいつまで有効ですか？',
    a: '設定したその日限りです。日付が変わると自動的に解除されます。ダイヤは日によって変わるため、翌日以降の便を先に予約することはできません。乗りたい日の当日に設定してください。',
  },
  {
    q: '設定した通知をやめたい',
    a: '個別にやめる場合は、「本日の全時刻表」の「通知を変更」から、その便をもう一度タップして選択を外し、保存してください。すべて選択を外して保存すると、表示中のルート（大学発・松永発のどちらか）の通知をすべて解除できます。もう一方のルートの通知は残ります。\n\nまとめてやめる場合は、メニューの「設定」で「発車リマインダー」をオフにしてください。設定済みの通知もすべて解除されます。',
  },
  {
    q: '通知を設定したのに届かなかった',
    a: '次の場合は、設計上あえて通知を送りません。\n\n・全便運休日\n・時刻を確定できない特別ダイヤの日\n・ダイヤが差し替わり、設定した時刻の便がなくなった日\n\n存在しない便をお知らせしないための動作です。\n\nそれ以外で届かない場合は、端末の通知設定でこのアプリが許可されているか、また Android の場合は省電力設定で制限されていないかをご確認ください。',
  },
  {
    q: '時刻表が古い情報を表示している',
    a: '右上の更新ボタン（↺）をタップすると、サーバーから時刻データを取り直します。それでも改善しない場合はメニューの「アプリの初期化」をお試しください。',
  },
  {
    q: 'オフラインでも時刻表は見られますか？',
    // 「7 日」は vite.config.ts の timetable-data の maxAgeSeconds。期限は URL ごとに、その表を
    // 最後に取得した日から数える（最後に起動した日ではない）ので「おおむね」と書く
    a: 'はい。一度読み込んだ時刻表データは、読み込んでからおおむね 7 日のあいだ、オフラインでも参照できます。ただし、キャッシュにない日の時刻表や、地図・ストリートビューの表示、データ更新にはネット接続が必要です。',
  },
  {
    q: 'ホーム画面への追加方法は？',
    a: 'iOSの場合：Safariで開き、共有ボタン →「ホーム画面に追加」を選択してください。\nAndroidの場合：Chromeのメニュー →「ホーム画面に追加」を選択してください。',
  },
  {
    q: '現在地からのルート案内が開かない',
    a: '「現在地からのルートを見る」ボタンは Google マップで徒歩ルートを開きます。Google マップアプリがあればアプリで、なければブラウザで開きます。開かない場合はネット接続をご確認ください。',
  },
]

interface FaqRowProps {
  faq: (typeof FAQ)[number]
  isOpen: boolean
  isLast: boolean
  onToggle: () => void
}

function FaqRow({ faq, isOpen, isLast, onToggle }: FaqRowProps) {
  const { pressed, pressHandlers } = usePressable()

  return (
    <div style={{ borderBottom: isLast ? 'none' : '.5px solid var(--border)' }}>
      <button
        type="button"
        onClick={onToggle}
        {...pressHandlers}
        aria-expanded={isOpen}
        style={{
          display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12,
          padding: '15px 16px', width: '100%', textAlign: 'left',
          background: pressed ? 'var(--row-active)' : 'transparent',
          border: 'none', font: 'inherit', cursor: 'pointer',
          transition: pressed ? 'none' : 'background 0.3s',
        }}
      >
        <span style={{ fontSize: fs(14), fontWeight: 600, color: 'var(--text-primary)', flex: 1 }}>{faq.q}</span>
        <span aria-hidden="true" style={{ fontSize: fs(10), color: 'var(--text-muted)', transition: 'transform 0.22s', transform: isOpen ? 'rotate(180deg)' : '' }}>▼</span>
      </button>
      {isOpen && (
        <div style={{ padding: '0 16px 14px', fontSize: fs(13), color: 'var(--text-secondary)', lineHeight: 1.7, whiteSpace: 'pre-wrap' }}>
          {faq.a}
        </div>
      )}
    </div>
  )
}

export function HelpScreen({ open, onClose }: Props) {
  const [openFaqs, setOpenFaqs] = useState<Set<number>>(new Set())

  const toggleFaq = (i: number) => {
    setOpenFaqs(prev => {
      const next = new Set(prev)
      next.has(i) ? next.delete(i) : next.add(i)
      return next
    })
  }

  const handleFeedback = () => {
    window.open(FEEDBACK_URL, '_blank', 'noopener noreferrer')
  }

  useEffect(() => {
    if (!open) setOpenFaqs(new Set())
  }, [open])

  // 閉時の inert 化、開いた直後の初期フォーカス、閉時のフォーカス復帰、Esc で閉じる
  const rootRef = useOverlayA11y(open, { onEscape: onClose })

  return (
    /* fixed: ビューポート基準の全画面パネル。touchAction: NavBar 等起点の
       背後 body への貫通スクロールを防ぐ（詳細は NewsScreen.tsx のコメント参照） */
    <div ref={rootRef} role="dialog" aria-modal="true" aria-label="ヘルプ" aria-hidden={!open} style={{ position: 'fixed', inset: 0, background: 'var(--bg-page)', transform: open ? 'translateX(0)' : 'translateX(100%)', transition: 'transform 0.32s cubic-bezier(.4,0,.2,1), background 0.35s', zIndex: 50, display: 'flex', flexDirection: 'column', touchAction: 'pinch-zoom' }}>
      {/* ナビバー */}
      <div style={{ background: 'var(--bg-card)', padding: SUBSCREEN_NAV_PADDING, borderBottom: '.5px solid var(--border2)', flexShrink: 0, transition: 'background 0.35s' }}>
        <div className="pc-bounded" style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
          <button onClick={onClose} className="tap-target" style={{ display: 'flex', alignItems: 'center', gap: 4, background: 'none', border: 'none', color: 'var(--ui-accent-fg)', fontSize: fs(15), fontWeight: 600, cursor: 'pointer', padding: '4px 0' }}>
            <CaretLeft size={18} weight="bold" color="var(--ui-accent-fg)" aria-hidden="true" />
            戻る
          </button>
          <h1 style={{ fontSize: fs(17), fontWeight: 700, color: 'var(--text-primary)', letterSpacing: '-.3px' }}>ヘルプ</h1>
        </div>
      </div>

      {/* スクローラ（contain + 常時スクロール可能化。露出色 = --bg-page） */}
      <div style={{ flex: 1, overflowY: 'auto', overscrollBehavior: 'contain' }}>
        <div className="pc-bounded" style={{ minHeight: 'calc(100% + 1px)', padding: '20px 16px 40px', display: 'flex', flexDirection: 'column', gap: 20 }}>

        {/* バナー */}
        <div style={{ background: 'var(--ui-accent-grad)', borderRadius: 20, padding: '25px 20px', color: '#fff', textAlign: 'center' }}>
          <div style={{ fontSize: fs(20), fontWeight: 800, marginBottom: 4 }}>バスNAVI</div>
          <div style={{ fontSize: fs(12), color: 'rgba(255,255,255,.8)' }}>ver {__APP_VERSION__}</div>
        </div>

        {/* FAQ */}
        <div>
          <div style={{ fontSize: fs(11), fontWeight: 700, color: 'var(--text-muted)', letterSpacing: '1.1px', textTransform: 'uppercase', padding: '0 4px 8px' }}>よくある質問</div>
          {/* 白地に白いカードなので、輪郭は inset の影のヘアラインで作る（行高は不変） */}
          <div className="clip-focus" style={{ background: 'var(--bg-card)', borderRadius: 18, overflow: 'hidden', boxShadow: 'inset 0 0 0 1px var(--row-card-border)', transition: 'background 0.35s' }}>
            {FAQ.map((faq, i) => (
              <FaqRow
                key={faq.q}
                faq={faq}
                isOpen={openFaqs.has(i)}
                isLast={i === FAQ.length - 1}
                onToggle={() => toggleFaq(i)}
              />
            ))}
          </div>
        </div>

        {/* このアプリについて — 非公式であること・出典・外部サービス（README の権利・外部サービスの節と揃える） */}
        <div>
          <div style={{ fontSize: fs(11), fontWeight: 700, color: 'var(--text-muted)', letterSpacing: '1.1px', textTransform: 'uppercase', padding: '0 4px 8px' }}>このアプリについて</div>
          <div style={{ background: 'var(--bg-card)', borderRadius: 20, padding: 20, boxShadow: 'inset 0 0 0 1px var(--row-card-border)', transition: 'background 0.35s' }}>
            <p style={{ fontSize: fs(12), color: 'var(--text-secondary)', lineHeight: 1.6 }}>
              バスNAVI は大学の公式アプリではなく、非公式に運営しています。時刻表は大学の公式サイトに掲載された時刻表と学年暦をもとに作成しています。正確な情報は大学の公式ページでご確認ください。
            </p>
            <p style={{ fontSize: fs(12), color: 'var(--text-secondary)', lineHeight: 1.6, marginTop: 8 }}>
              地図とルート案内に Google マップ、ご意見の受付に Google フォーム、アプリと通知の配信・アクセス解析に Cloudflare を利用しています。
            </p>
          </div>
        </div>

        {/* フィードバック — Googleフォーム接続口 */}
        <div>
          <div style={{ fontSize: fs(11), fontWeight: 700, color: 'var(--text-muted)', letterSpacing: '1.1px', textTransform: 'uppercase', padding: '0 4px 8px' }}>お問い合わせ</div>
          <div style={{ background: 'var(--bg-card)', borderRadius: 20, padding: 20, boxShadow: 'inset 0 0 0 1px var(--row-card-border)', transition: 'background 0.35s' }}>
            <p style={{ fontSize: fs(14), fontWeight: 700, color: 'var(--text-primary)', marginBottom: 6 }}>ご意見・不具合のご報告</p>
            <p style={{ fontSize: fs(12), color: 'var(--text-secondary)', lineHeight: 1.6, marginBottom: 16 }}>
              アプリをより良くするためのご意見や、気になった不具合などをお気軽にお寄せください。いただいた内容は今後の改善に活用させていただきます。
            </p>
            <button
              onClick={handleFeedback}
              style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8, width: '100%', padding: 14, background: 'var(--ui-accent-grad)', color: '#fff', fontSize: fs(14), fontWeight: 700, borderRadius: 14, border: 'none', cursor: 'pointer' }}
            >
              <Chat size={15} weight="bold" color="white" aria-hidden="true" />
              フィードバックを送る
            </button>
            <p style={{ textAlign: 'center', fontSize: fs(11), color: 'var(--text-muted)', marginTop: 8 }}>
              Googleフォームで回答を受け付けます
            </p>
          </div>
        </div>
        </div>{/* / 内側ラッパー */}
      </div>
    </div>
  )
}
