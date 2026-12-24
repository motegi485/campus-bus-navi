import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { VitePWA } from 'vite-plugin-pwa'
import packageJson from './package.json'

export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    VitePWA({
      // prompt: 新バージョン検知時にToastで通知し、ユーザーの任意タイミングで更新させる
      // autoUpdate は操作中に強制更新される危険があるため使用しない
      registerType: 'prompt',
      manifest: false, // public/manifest.json を直接使用
      workbox: {
        // 発車リマインダーの push 受信ハンドラ（public/push-sw.js）を、生成された SW へ
        // importScripts で足す。injectManifest へ移行せずに push 対応を入れるための構成で、
        // 下のキャッシュ設定（globIgnores・NetworkFirst・cacheName）には一切影響しない。
        // push-sw.js を変えると、プリキャッシュの revision（内容のハッシュ）が変わって sw.js も変わり、
        // 新しい SW が入る。
        // ⚠️ 取り込みは HTTP キャッシュを経由しうる（updateViaCache の既定は 'imports'）。
        //    public/_headers で push-sw.js に長いキャッシュを付けないこと（Pages の既定は毎回再検証）。
        importScripts: ['/push-sw.js'],
        globPatterns: ['**/*.{js,css,html,ico,png,svg,json}'],
        // data/ 配下の JSON（カレンダー・時刻表・お知らせ）はプリキャッシュ対象から除外する。
        // 除外しないと素のURL (/data/xxx.json) がプリキャッシュに先勝ちでヒットし、
        // 下の NetworkFirst が「通常起動の読み込み経路」では効かなくなる
        // （ビルド時スナップショットが固定表示され、サーバ側のダイヤ更新が
        //   更新ボタンを押すまで反映されない）。除外することで通常起動も NetworkFirst を通り、
        // 常に最新ダイヤを取得しつつ、取得済み分をオフライン用フォールバックとして保持できる。
        // 404.html も除く。Pages が無いパスに返すためのページで、アプリからは開かない。
        globIgnores: ['data/**/*.json', '404.html'],
        runtimeCaching: [
          {
            // 時刻表・カレンダー・お知らせ JSON: NetworkFirst（ネットワーク優先）。
            // 通常起動・更新ボタン・お知らせ取得のすべてがこの経路を通る。
            // StaleWhileRevalidate は古い時刻表を表示するリスクがあるため使用しない。
            // ネットワークが 3 秒で応答しなければ timetable-data キャッシュ（前回取得分）に
            // フォールバックする。オフライン・低速時もここで最後に取得したダイヤを表示できる。
            // ⚠️ キャッシュバスター（?t=timestamp）付きURLにも対応するため
            //    末尾に (\?.*)? を追加。/\.json$/ では ?t= 付きURLがマッチしなくなるバグが発生する
            urlPattern: /\/data\/.*\.json(\?.*)?$/,
            handler: 'NetworkFirst',
            options: {
              // ⚠️ このキャッシュ名は src/hooks/useTimetable.ts の DATA_CACHE と結合している。
              //    更新ボタン（?t= 付き）で取得した内容を素のURLのエントリへ書き戻すために
              //    アプリ側から caches.open() している。変更するときは両方を直すこと。
              cacheName: 'timetable-data',
              networkTimeoutSeconds: 3,
              expiration: {
                // 更新ボタンは ?t=timestamp 付きで取得するため、押すたびに
                // クエリの違う一意のエントリが同じキャッシュへ増える。
                // useTimetable が書き戻し後に消しているが、SW 側の cache.put と
                // 競合して消し損ねうるので、枠自体にも余裕を持たせる。
                // 枠が尽きると、オフライン起動が頼りにしている素の URL のエントリが
                // 押し出される（= 更新直後にオフラインで開くと旧ダイヤに戻る）。
                maxEntries: 60,
                maxAgeSeconds: 60 * 60 * 24 * 7, // 7日
              },
            },
          },
        ],
      },
    }),
  ],
  build: {
    outDir: 'dist',
    // 同梱した依存（JS のチャンクに入った node_modules のパッケージ）の許諾表示を 1 ファイルに出す
    // （Vite 組み込みの build.license。中身は Markdown）。既定の .vite/license.md は
    // ドットで始まるフォルダを Pages が配るか確かめていないので使わない。拡張子を .json に
    // しないこと（上の globPatterns に当たってプリキャッシュに入る）。
    // Tailwind が生成する CSS と、sw.js に入る Workbox のランタイムは対象外。
    license: { fileName: 'third-party-licenses.txt' },
  },
  define: {
    '__APP_VERSION__': JSON.stringify(packageJson.version),
  },
})
