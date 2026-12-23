/**
 * PC 向けレイアウト（サイドバー表示）に切り替える画面幅の境界。
 *
 * CSS の `@media` はこの定数を直接参照できないため、index.css 側の
 * 各 `@media (min-width: 1024px)` ブロックには「この値と合わせること」という
 * コメントを添えている。値を変える場合は両方を手で揃えること。
 */
export const PC_BREAKPOINT_PX = 1024

/**
 * 画面上端のセーフエリア（ノッチ・Dynamic Island）のすぐ下で、文字を置かない高さ。
 *
 * iOS 26 以降のホーム画面 PWA は、ステータスバーの下に潜った内容を OS がぼかして
 * 薄める（スクロールの端の効果）。position:fixed の面にもかかる。実機 iPhone 17
 * （iOS 27.2.1、safe-area-inset-top = 62px）の 2026-12-23 の撮影では、ホームの見出しの
 * 文字の濃さが、上端から 94px で 39/255、96px で 30、98px 以降は地の値（28）だった
 * （下位画面のタイトルでは 93px で 39、97px で 29、99px で 28）。つまり効果が
 * 届くのはセーフエリアの下およそ 36px まで。ほかの機種の値は測っていない。
 */
const TOP_EDGE_FADE_PX = 36

/**
 * 下位画面（設定・ヘルプ・お知らせ・週間ダイヤ）のナビバーの padding。
 *
 * 以前は上端から固定 52px だった。セーフエリアが 62px の機種では「戻る」が
 * セーフエリアに 10px 食い込み、上の効果でぼやけて読めなかった（同じ日の実機）。
 * 「戻る」とタイトルの字の上端はボタンの上端から約 8〜10px 下にあるので、ボタンは
 * 効果の下端より 10px 上に置ける。セーフエリアが小さい端末（PC・Android・ホーム
 * ボタンのある iPhone）は 52px のまま。
 */
export const SUBSCREEN_NAV_PADDING =
  `max(52px, calc(env(safe-area-inset-top, 0px) + ${TOP_EDGE_FADE_PX - 10}px)) 18px 14px`

/**
 * トーストの上端。以前は固定 60px で、同じ機種では効果の中に入って薄くぼやけていた。
 * トーストは面ごと薄まるので、効果の下端より下に置く。セーフエリアが小さい端末は
 * 60px のまま。
 */
export const TOAST_TOP = `max(60px, calc(env(safe-area-inset-top, 0px) + ${TOP_EDGE_FADE_PX}px))`
