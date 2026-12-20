/**
 * Bot 全体の定数。要件定義 §7.2 が正本。
 * リポジトリルートからの相対パスは repoPath()（files.ts）で絶対化する。
 */

export type Season = 'spring' | 'summer' | 'winter'
export type DayKind = 'weekday' | 'holiday'
/**
 * Gemini の考える深さ（thinking_level）【v1.21】。SDK の ThinkingLevel と同じ文字列。
 * 文字列で持つのは、この定数ファイルを SDK に依存させないため。SDK 2.15.0 に XHIGH は無いので 3 つに限る。
 */
export type GeminiThinkingLevel = 'LOW' | 'MEDIUM' | 'HIGH'
export const GEMINI_THINKING_LEVELS: readonly GeminiThinkingLevel[] = ['LOW', 'MEDIUM', 'HIGH']

export const CONFIG = {
  pageUrl: 'https://www.fukuyama-u.ac.jp/campuslife/student-affairs/attending-school/',
  userAgent: 'campus-bus-navi-bot/1.0 (+https://github.com/motegi485/campus-bus-navi)',
  fetchTimeoutMs: 30_000,

  announceBoxSelector: 'div.md-box',
  anchorKeyword: '時刻表',
  imageExtPattern: /\.(jpe?g|png)$/i,
  resizedSuffixPattern: /-\d+x\d+(?=\.(jpe?g|png)$)/i,
  maxImageBytes: 10 * 1024 * 1024,
  /** 掲載ページ本体（HTML）のサイズ上限 */
  maxPageBytes: 5 * 1024 * 1024,
  /** 祝日 CSV のサイズ上限 */
  maxCsvBytes: 5 * 1024 * 1024,
  /** リダイレクトの追従上限。各ホップで許可ホストを再検証する */
  maxRedirects: 5,

  /**
   * 「URL が同じ画像」を再検証する間隔（日）。
   *
   * 【2026-08-18 追加】以前は URL が前回と同じなら画像を取得すらせず `unchanged` に
   * していたため、大学の CMS が同じ URL の内容を差し替えると、URL か state が別途
   * 変わるまで古い時刻表を出し続けた（見逃し期間に上限が無かった）。
   *
   * ETag / Last-Modified が state にあれば毎回の条件付き GET で確かめる
   * （変わっていなければ 304 が返るだけで、画像本体の転送は発生しない）。
   * 検証子を返さないサーバ向けの保険としてこの間隔を置き、最後に確認した日から
   * これだけ経っていれば画像を取り直して SHA-256 を比べる。
   */
  imageRevalidateIntervalDays: 7,
  /**
   * 再検証が続けて失敗しているときに警告へ格上げするまでの日数。
   * 一時的な失敗で毎日メールを鳴らさず、恒久的な失敗は見逃さないための境目。
   */
  imageRecheckStaleDays: 21,

  /**
   * 取得を許可するホスト（完全一致 or そのサブドメイン）。
   *
   * 掲載ページの href をそのまま取得しにいく作りなので、ページの改ざん・誤リンク・
   * リダイレクト先の乗っ取りがあると CI から任意のホストへ接続できてしまう。
   * 【大学が画像の配信先を別ホスト（CDN 等）に変えたら、ここへ追加すること。】
   * 追加を忘れると image_fetch_failed の警告になり、古いダイヤのまま止まる（安全側）。
   */
  allowedPageHostSuffixes: ['fukuyama-u.ac.jp'] as string[],
  allowedImageHostSuffixes: ['fukuyama-u.ac.jp'] as string[],
  allowedHolidayHostSuffixes: ['cao.go.jp'] as string[],

  /**
   * OCR モデル（時刻表・イベント・長期休暇・学年暦のすべての読み取りがこの 1 つを使う）。
   *
   * 【2026-11-28 ユーザー決定】Bot の Gemini モデルを gemini-4-hydrogen に統一する。
   * - それまでの gemini-3.7-flash は、公式のモデル一覧・料金・レート制限のページに載らなくなった
   *   （2026-11-28 確認）。2026-11-12 には、3.7 を指定した呼び出しが 3.8 の枠の超過として 429 を受けている。
   * - Gemini 4 世代で無料枠があるのは Hydrogen だけ（Carbon・Argon・Neon は有料のみ）。
   *   このプロジェクトの無料枠は 1 分 5 回・1 日 20 回・1 分 25 万トークン（AI Studio でユーザーが確認）。
   * - 正解 fixture 4 組（通常・夏季休暇・イベント 2 枚）を 2 回読み照合で完全一致し、
   *   学年暦の自動で予約する日も期待値の 11 日と一致した（2026-11-28）。
   *   ただし確認中の呼び出し 19 回のうち 7 回が 503（混雑）で、どれも再試行で回復した。
   *
   * フォールバックは置かない（modelFallback は未設定。2026-10-03 の決定を引き継ぐ）。
   * Hydrogen が使えない日は読み取りに失敗し、イベントの適用日は特別ダイヤになる（FR-9【v1.16】）。
   * 安全側に倒れるので、別のモデルへ黙って切り替えるより観測しやすい。
   * modelFallback を設定すれば ocr.ts の切替分岐がそのまま働く。
   * 経緯: 2026-09-03 に primary 3.8 / fallback 3.7、2026-10-03 に 3.8 の 503 連発で 3.7 単独（要件定義 §5.4）。
   */
  modelPrimary: 'gemini-4-hydrogen',
  modelFallback: undefined as string | undefined,
  /**
   * 無料枠 RPM 対策: 呼び出し開始の間隔の下限。
   * Hydrogen の無料枠は 1 分 5 回（12 秒に 1 回）なので、余裕を見て 13 秒（2026-11-28。それまでは 6 秒）。
   * 1 実行の上限 18 回をすべて使っても待ちは約 4 分で、1 リクエスト 180 秒・OCR の締切 15 分に収まる
   */
  geminiMinIntervalMs: 13_000,
  geminiMaxRetries429: 3, // 429: 30s/60s/120s 指数バックオフ
  geminiBackoffMs: [30_000, 60_000, 120_000],

  /**
   * 一時障害（503 UNAVAILABLE / 500 INTERNAL / ネットワーク断）のリトライ。
   *
   * 【要件定義 v1.4 への追加・2026-08-01 の実地検証で必要と判明】
   * v1.4 は 429 しか扱っていないが、実際に鍵を入れて叩いたところ
   * `gemini-3.5-flash` が 503（高負荷）を継続的に返し、1回でジョブ全体が落ちた。
   * 503 は数分で解消する一時障害なので、短いバックオフでリトライし、
   * それでも駄目なら、modelFallback を設定した構成ではフォールバックへ切り替える（いまは未設定。§5.4）。
   * どちらでも日次ジョブは落とさず、その画像の読み取り失敗にする。
   */
  geminiMaxRetriesTransient: 3,
  geminiTransientBackoffMs: [5_000, 15_000, 45_000],
  /** 1リクエストの上限時間。無いと接続が張り付いたまま何分も戻らないことがある */
  geminiRequestTimeoutMs: 180_000,

  /**
   * 1実行あたりの Gemini 呼び出し上限。
   *
   * 【要件定義 v1.4 への追加・2026-08-01 の実測で判明】
   * gemini-3.5-flash の無料枠は RPD（1日あたりリクエスト数）が 20。
   * リトライも枠を消費するため、1枚の画像で 503/429 のリトライが重なると
   * 後続画像の分まで枯渇する。上限に達したら残りは needs_review に落として
   * 「読めなかった」と顕在化させる（黙って古いデータのままにしない）。
   */
  geminiMaxCallsPerRun: 18,

  /**
   * 1 日あたりの Gemini 呼び出し上限。
   *
   * 【2026-08-18 追加】上限が 1 実行単位でしか無かったため、手動実行を 2 回行えば
   * 36 回試行でき、無料枠の RPD（1 日あたりリクエスト数）を超えられた。
   * state.json に日次カウンタを持ち、同じ日の実行をまたいで守る。
   * 日付が変われば 0 に戻る（RPD は太平洋時間の深夜＝日本時間 16:00（夏時間）／17:00（冬時間）リセットなので、
   * JST の日付境界とは一致しないが、上限を跨いで積み上がらないことが目的）。
   */
  geminiMaxCallsPerDay: 18,

  holidayCsvUrl: 'https://www8.cao.go.jp/chosei/shukujitsu/syukujitsu.csv',

  dataDir: 'public/data/timetables',
  calendarRulesPath: 'public/data/calendar_rules.json',
  statePath: 'bot/state.json',
  holidaysCachePath: 'bot/holidays.json',
  /** 実行レポート（通知メールの本文になる）。gitignore 下 */
  reportPath: 'bot/.out/report.md',
  /**
   * 本番へ反映した回のメールにだけ付ける末尾（反映済みの知らせと取り消し手順）。gitignore 下。
   * 付けるかどうかはワークフローの Compose notification が決める。パスはワークフローと対
   * （bot/test/workflow-guard.test.ts が食い違いを検出する）
   */
  appliedFooterPath: 'bot/.out/applied-footer.md',

  seasonMap: { 春: 'spring', 夏: 'summer', 冬: 'winter' } as Record<string, Season>,

  /**
   * 長期休暇（vacation）判定パターン。
   *
   * 【要件定義 v1.4 からの変更・2026-08-01 実地検証で承認済み】
   * 元の vacationKeywords（'休暇' / '春休み' / '夏休み' / '冬休み'）ではライブ掲載の
   * 「夏季休業」に一致せず、長期休暇ダイヤが needs_review に落ちて自動取込されなかった。
   * かといって「休業」を単純に追加すると、通常ダイヤ行の
   * 「2026年4月4日（土）～　通常授業日／休業日」を休暇と誤判定してしまう。
   * そこで【季節接頭辞を必須】にしたパターンを採用する。
   *   - seasonal: 夏季休業 / 夏期休暇 / 夏休み / 春季休業 … に一致し、
   *               「通常授業日／休業日」（季節接頭辞なし）には一致しない
   *   - generic : 従来どおり単独の「休暇」「長期休業」も拾う（regular 行には出現しない語）
   */
  vacationPatterns: [
    /[春夏冬][季期]?(?:休業|休暇|休み)/, // 夏季休業 / 夏期休暇 / 夏休み …
    /長期休業/,
    /休暇/,
  ] as RegExp[],

  /**
   * 「特別ダイヤ」の待機ファイル ID。
   *
   * 【要件定義 v1.5 への追加・2026-08-02 承認済み】
   * needs_review（読めない・解釈が割れる掲示）と判定した期間は、この ID で塗り潰す。
   * フロントは id に 'special' を含むことを見て、発車時刻を出さず大学ホームページへ誘導する。
   * 通知メールを見落としても誤った時刻を表示しないためのフェイルセーフであり、
   * 自動適用（人間の事前レビューなし）を許容できる最大の根拠でもある。
   * Bot はこのファイルを【書かない】（files.ts のホワイトリスト外。参照するだけ）。
   */
  specialTimetableId: 'timetable_special',
  /**
   * 掲示から読んだ「期間」（開始日〜終了日）で override を張るときの、期間の上限日数（両端を含む）。
   * 特別ダイヤを張る期間と、長期休暇の期間の両方に使う。日付（とくに年）の誤読で、長大な期間を
   * 塗り潰すのを防ぐ。超えたら張らずに警告する（special_range_too_long / vacation_period_too_long）
   */
  periodMaxRangeDays: 92,
  /**
   * 全便運休ダイヤの ID（手動運用の待機ファイル）。
   * 【v1.33】Bot はファイルを書かないが、掲載ページの運休の注記（FR-2 の 7）から override で参照する。
   */
  closedTimetableId: 'timetable_closed',
  /** 運休の注記の候補にする語（FR-2 の 7【v1.33】）。この語を含み、日付のある、リンクの無い行が候補 */
  closureKeyword: '運休',
  /**
   * 運休の注記から自動で全便運休にする日数の上限（両端を含む。1 行の合計）。2026-12-20 ユーザー決定。
   * 実例は年末年始 7 日・お盆 3 日。超える注記は誤読を疑い、要確認（warn）にして人が入れる
   */
  closureMaxDays: 14,
  /**
   * 運休の注記を自動にしない語。当たった行は規則でも Gemini でも自動にせず、要確認（warn）にする。
   * 行頭の記号（● ※ → など）を除き、「全便」の「便」も除いてから当てる。「時」は「臨時」の「時」だけを除く。
   *   一部の便・時刻: 便 一部 のみ 除く 除き 以外 発 着 午前 午後 時 : 往路 復路 方面
   *   条件（天候・状況）: 場合 際 雨 雪 荒天 悪天 天候 台風 警報 状況 次第 ことがあ かもしれ
   *   予定・変更・取消・否定・訂正: 予定 可能性 見込 変更 未定 取消 取り消 取りやめ 中止 解除 延期 ではなく 訂正 誤 → ⇒
   *     ません ない なし 無し 無い せず
   *   運休でない日・相対の日付・不完全な列挙: 以降 以前 運行 通常 平常 再開 ダイヤ 明け 翌 前日 など 等
   *   過去や慣例の話: 例年 昨年 前年 去年 毎年
   */
  closureExcludePattern:
    /便|一部|のみ|除く|除き|以外|発|着|午前|午後|(?<!臨)時|[:：]|往路|復路|方面|場合|際|雨|雪|荒天|悪天|天候|台風|警報|状況|次第|ことがあ|かもしれ|予定|可能性|見込|変更|未定|取消|取り消|取りやめ|中止|解除|延期|ではなく|訂正|誤|[→⇒]|ません|ない|なし|無し|無い|せず|以降|以前|運行|通常|平常|再開|ダイヤ|明け|翌|前日|など|等|例年|昨年|前年|去年|毎年/,
  /** 1 掲示あたりのイベント適用日の上限。超えたら日付の誤読を疑い needs_review（特別ダイヤも張らない） */
  eventMaxDatesPerLink: 10,
  /** イベント適用日の、今日からの上限日数。超える日を含む掲示は needs_review（近づけば翌日以降に自動で取り込む） */
  eventMaxDaysAhead: 183,

  /**
   * 掲載ページから消えた未来イベントを撤去するまでの連続確認回数。
   *
   * イベントが中止・延期されると掲載行ごと消えるが、1回消えただけで撤去すると
   * ページ側の一時的な編集ミスで有効なイベントを落としてしまう。3 回連続で消えていることを
   * 確認してから override とファイルを撤去する。
   * 数えるのは日数ではなく実行の回数（plan.ts の reconcileEvents の missing_count と、
   * applyRemovalGrace の removed_dates。どちらも実行ごとに 1 ずつ増え、日付を見ない）。
   * 回数が次の実行へ持ち越されるのは state.json を main にコミットした実行の分だけ
   * （dry_run は state を書かない）。定時実行だけなら 3 回 ＝ 3 日連続だが、同じ日に
   * 本実行を重ねると、そのぶん猶予が縮む（2026-12-13 の監査の F056。直さないと決定）。
   * ページ全体からリンクを1件も抽出できなかった実行は「消えた」と数えない。
   */
  eventMissingRunsBeforeRemoval: 3,

  /**
   * 1実行の締切（ミリ秒）。ワークフローの timeout-minutes: 20 から、レポート生成・
   * コミット・メール送信などの後処理ぶんの余裕を引いた値。OCR のリトライはこの締切を
   * 越えないところで打ち切り、ジョブが強制終了される前に、読めなかった分を取り込まずに警告へ落とす
   * （強制終了されるとレポートも Step Summary も残らず、通知も飛ばないため、
   * 失敗が最も観測しにくい形になる）。
   */
  runDeadlineMs: 15 * 60 * 1000,

  /**
   * 取得フェーズ（画像の取得・再検証）の締切。プロセス開始からの経過で測る。
   *
   * 【2026-08-18 追加】runDeadlineMs は OCR クライアントにしか渡っておらず、
   * 画像の逐次取得には全体予算が無かった。1 リンクあたり原寸・リサイズ版の 2 候補 ×
   * リクエスト 30 秒で最大 1 分（2026-12-13 の監査の F063 で足した取り直しを含めると最大 3 分。pageFetchRetryDelayMs）かかるため、遅い新規リンクが十数件並ぶだけで
   * 取得だけでジョブの timeout-minutes: 20 に迫り、レポートもメールも残らずに
   * 強制終了する（失敗が最も観測しにくい形）。
   *
   * 締切に達した分は取り込まず警告に落として、翌日の実行で再試行する。
   * OCR 用に runDeadlineMs との差を残してある。
   */
  fetchDeadlineMs: 8 * 60 * 1000,

  /**
   * 取得がネットワーク層の失敗か 5xx だったときに、取り直すまでの待ち時間（名前は v1.20 のまま）。
   *
   * 【v1.20 追加・2026-11-02】2026-11-01 の定時実行は大学ページへの `fetch failed` 1 回で
   * 実行全体が失敗した。再試行は 1 回だけ（fetchPage.ts の fetchWithRetry）。
   * 画像と学年暦 PDF の取得にも同じ規則を使う（2026-12-13 の監査の F063）。
   * 1 回の取得は、待ち 30 秒＋各 30 秒のタイムアウトで最悪 90 秒（再試行しなければ 30 秒）。
   * 画像は原寸とリンク記載 URL の 2 候補を試すので、新規リンク 1 件で最悪 180 秒。
   * 取得フェーズの締切（fetchDeadlineMs）はリンクを始める前にしか見ないので、最悪で 8 分＋180 秒
   * （学年暦 PDF は締切の前に取得し、遅れた分だけ画像の取得の時間が減る）。OCR は runDeadlineMs で
   * 自分で打ち切るので、ジョブの timeout-minutes: 20 より前に収まる。
   */
  pageFetchRetryDelayMs: 30_000,

  /**
   * 1 実行で画像を取得しにいくリンク数の上限。
   * 掲載が壊れて大量のリンクが並んだときに、取得だけで実行を使い切らないための歯止め。
   * 超えた分は取り込まず警告に落とす（黙って切らない）。
   */
  maxImageFetchesPerRun: 24,

  /**
   * 学年暦（FR-13【v1.19】）。
   *
   * 土日・祝日に授業がある日（曜日調整日・授業予備日など）は、バス時刻表ページに特別ダイヤとして
   * 掲載されない（通常の授業日ダイヤが走るだけ）。教務課ページに載る学年暦 PDF を読み、
   * その年度の該当日に授業日ダイヤの override を前もって張る。
   */
  academicCalendarPageUrl: 'https://www.fukuyama-u.ac.jp/education/academic-affairs/academic-affairs_guide/',
  /** 学年暦 PDF のリンクを見分ける語（href かリンク文字列に含まれること） */
  academicCalendarKeyword: '学年暦',
  /** 学年暦 PDF のサイズ上限（2026 年度版は約 120KB） */
  maxPdfBytes: 10 * 1024 * 1024,
  /**
   * 1 年度あたりの読み取り件数の上限。超えたら誤読を疑ってその版を採らない。
   * 2026 年度の実データは 11 件（土日 8・平日 3）
   */
  academicMaxDaysPerYear: 40,
  /** 授業日扱いにする時刻表 ID */
  academicTimetableId: 'timetable_weekday',
  /**
   * 学年暦の読み取りの考える深さ（thinking_level）【v1.21】。時刻表の読み取りは LOW 固定（§8.5）。
   * 【2026-11-28 ユーザー決定】LOW。gemini-4-hydrogen で LOW と HIGH を比べた（tools/academic-check.ts の
   * --thinking=）。自動で予約する日はどちらも期待値の 11 日と一致し、色だけで判断した誤りの候補は
   * どちらも同じ 7 件だった。HIGH は時間が約 2 倍（1 回あたり約 60 秒）かかるだけだった。
   * 設定として残すのは、モデルを替えたときに比べ直せるようにするため。
   */
  academicThinkingLevel: 'LOW' as GeminiThinkingLevel,

  /**
   * 祝日データに求める将来カバレッジ日数。今日からこの日数先まで収録が無ければ警告。
   * キャッシュの経過日数による警告は持たない（fetched_at は内容が変わった日で、取得の失敗と区別できない。holidays.ts）
   */
  holidayCoverageMinDays: 120,

  /**
   * 祝日 CSV の健全性しきい値。
   *
   * 【2026-08-18 追加】CSV は「1 データ行以上」なら受理していたため、途中で切れた
   * HTTP 200 応答（プロキシ・CDN の部分応答など）をそのまま正規のキャッシュとして
   * 採用し、既存の祝日 override を消してしまう経路があった。祝日に平日ダイヤを
   * 案内するのは誤案内そのものなので、明らかに痩せた応答は採用しない。
   */
  /** 既存キャッシュが無いときに受理する最小件数（初回 bootstrap 用） */
  holidayMinRowsWithoutCache: 100,
  /** 既存キャッシュに対して許容する最小比率。これを下回る応答は採用しない */
  holidayMinRatioVsCache: 0.7,

  protectedFiles: [
    // §7.4。書込/削除はホワイトリスト方式（files.ts）が正であり、これは追加の明示ガード。
    'timetable_closed.json', // 全便運休ダイヤ（手動運用）。Bot は書かず、運休の注記から override で参照するだけ【v1.33】
    'timetable_special.json', // 特別ダイヤ（手動運用）。Bot は override から参照するだけで書かない
  ] as string[],

  newFileNames: {
    weekday: '授業日ダイヤ',
    holiday: '休業日ダイヤ',
    vacation: (s: Season, d: DayKind) =>
      `${{ spring: '春季', summer: '夏季', winter: '冬季' }[s]}休暇ダイヤ（${d === 'weekday' ? '平日' : '休日'}）`,
    event: (label: string) => `${label}ダイヤ`,
  },

  busStops: {
    station_to_campus: {
      origin: '松永発',
      destination: '大学行き',
      bus_stop_name: '松永 バス乗り場',
      bus_stop_coords: { lat: 34.45115430055426, lng: 133.25675090356862 },
    },
    campus_to_station: {
      origin: '大学発',
      destination: '松永行き',
      bus_stop_name: '大学 バス乗り場',
      bus_stop_coords: { lat: 34.459281686471684, lng: 133.23183492499786 },
    },
  },
} as const

/** 発車時刻として許容する範囲（FR-8） */
export const EARLIEST_DEPARTURE = '05:00'
export const LATEST_DEPARTURE = '23:59'

/** ダイヤ種別ラベル → 出力先の振り分けキーワード（FR-7 の 3） */
export const LABEL_KEYWORDS = {
  weekday: ['授業', '平日'],
  holiday: ['休業', '休日', '土日', '祝'],
} as const
