/**
 * FR-11: 実行レポート（bot/.out/report.md）の生成。
 *
 * 【2026-08-16 の自動適用化まで、このファイルは prBody.ts という名前で
 *   「PR 本文」を作っていた】人間が PR をレビューしてマージする設計だったため、
 * 実際の発車時刻は PR の diff で見る前提で、ここには便数しか出していなかった。
 *
 * 自動適用に切り替えたことで PR が無くなり、diff を人が見る機会そのものが消えた。
 * そこで本文の役割を「レビュー依頼」から「事後確認できる通知」へ変え、
 * 元画像リンクと並べて【発車時刻そのもの】を載せる。メール 1 通で
 * 「画像と時刻の突き合わせ」が完結することが、失われた PR レビューの代替になる。
 */

import type { ClassifiedLink, FilePlan, OverrideChange, Route, Timetable, Warning } from './types.js'

export interface ReportInput {
  runAt: string
  /** この実行で Gemini を1回以上呼んだときだけ設定する */
  modelUsed?: string
  fallbackUsed: boolean
  files: FilePlan[]
  overrideChanges: OverrideChange[]
  deletions: string[]
  warnings: Warning[]
  ocrStats: { matched: number; total: number; majority: number }
  validationFailures: string[]
  /** 分類済みリンク（FR-3 の「年推定」表示に使う） */
  links?: ClassifiedLink[]
  /** 取り込めなかったイベントと、実際に特別ダイヤにした日（FR-9【v1.16】） */
  failedEvents?: FailedEventSummary[]
  /** 取り込めなかった長期休暇と、実際に特別ダイヤにした日（FR-9【v1.26】） */
  failedVacations?: FailedVacationSummary[]
  /** 学年暦の取り込み内容が変わった年度（FR-13【v1.19】） */
  academicReports?: AcademicReportSummary[]
  /** 運休の注記と、Bot が全便運休にした日（FR-2 の 7【v1.33】） */
  closureNotes?: ClosureNoteSummary[]
}

/** plan.ts の ClosureNoteResult のうち、レポートに使う部分 */
export interface ClosureNoteSummary {
  line: string
  /** 通知メールの「読み方」（closureNotes.ts の CLOSURE_VIA_LABEL） */
  via?: string
  closedDates: string[]
}

/** plan.ts の AcademicReport のうち、レポートに使う部分 */
export interface AcademicReportSummary {
  fiscalYear: string
  url: string
  first: boolean
  added: string[]
  removed: string[]
  days: { date: string; kind: string; note: string; status: string }[]
}

/** plan.ts の FailedEvent のうち、レポートに使う部分 */
export interface FailedEventSummary {
  url: string
  line: string
  reason: string
  retry: boolean
  specialDates: string[]
}

/** plan.ts の FailedVacation のうち、レポートに使う部分 */
export interface FailedVacationSummary {
  url: string
  line: string
  reason: string
  retry: boolean
  period: { start: string; end: string }
  /** 期間のうち今日以降の日 */
  dates: string[]
  specialDates: string[]
}

const OP_LABEL: Record<FilePlan['op'], string> = { create: '新規', update: '更新', delete: '削除' }

// ---------------------------------------------------------------------------
// Markdown / HTML のエスケープ
//
// レポートには外部由来の文字列（掲載ページの行テキスト、画像 URL、警告文、OCR の
// ラベル）が入る。素のまま埋めると、`|` がテーブルの列を割り、改行が行を割り、`](` が
// リンクの表示先を差し替えられる。危険なスクリプトが動くわけではないが、**確認する人が
// 見る表とリンクを改変できる**ので、用途ごとに逃がす。
//
// 【Codex レビュー SEC-20260912-02】このレポートは timetable-sync.yml が
// `convert_markdown: true` で HTML メールにする。使われる Showdown は raw HTML を
// そのまま通すので、掲載ページのテキスト（cheerio の .text() でエンティティが復号される）や
// decodeURIComponent 済みの URL に `<img ...>` のようなタグが含まれると、メール本文の
// 構造・リンク先・リモート画像を外部から変えられる。外部由来の文字列は HTML の特殊文字も
// エスケープしてから埋める。エンティティは Showdown を素通りして HTML 側で元の文字に戻る。
// Markdown のリンク記法（`[text](url)`）も同じ経路で作れるので、角括弧は `\[` `\]` に逃がす。
//
// Showdown は既定で単語の途中の `_` も強調記法として扱う（GitHub の Markdown とは違う）。
// `timetable_weekday / timetable_holiday` は `_weekday / timetable_` が斜体になり、実際の
// 通知メールで「timetableweekday / timetableholiday」と `_` が消えて届いていた（2026-09-12 に
// 受信メールで確認）。時刻表 ID・ファイル名は Bot 生成の文字列だが、本文へ埋めるときは
// 同じ関数で `_` と `*` も逃がす。
// ---------------------------------------------------------------------------

/**
 * 1 行に収める（改行はセル・箇条書きの構造を壊す）。
 *
 * LF だけでなく単独の CR・NEL（U+0085）・行/段落区切り（U+2028/2029）も畳む。
 * 外部由来の URL は `%0D` がデコードされて生の CR になり得るため、LF だけを見ていると
 * Showdown（CR を LF に正規化する）でメールの箇条書きが割れ、Actions のログでも行が分かれる。
 * その他の C0 制御文字と DEL も空白にする（表示されず、ログやメールの解釈を乱すだけなので）。
 *
 * index.ts の実行ログもこれを通す。改行が残ると、GitHub Actions は次の行の先頭の `::` を
 * ワークフローコマンド（`::warning::`、`::add-mask::` など）として解釈し得る。
 * 行頭は呼出し側の `[step]` や `  - ` で始まるので `::` にはならない。
 */
export function oneLine(value: string): string {
  // eslint-disable-next-line no-control-regex
  return String(value).replace(/\r\n|[\r\n\u0085\u2028\u2029]/g, ' ').replace(/[\u0000-\u001f\u007f]/g, ' ')
}

const BODY_ESCAPES: Record<string, string> = {
  '\\': '\\\\',
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '[': '\\[',
  ']': '\\]',
  '_': '\\_',
  '*': '\\*',
}

/**
 * 本文へ埋める文字列の共通エスケープ（外部由来の文字列と、`_` を含む時刻表 ID・ファイル名）。
 * 改行を畳み、HTML として解釈される `& < >`、Markdown のリンク記法になる `[ ]`、
 * 強調記法になる `_ *` と、これらの escape を相殺しうる元のバックスラッシュを逃がす。
 * URL 中の `&` も `&amp;` になるが、HTML として描画されれば
 * 元の `&` に戻る。バックスラッシュ escape も HTML 化の時点で消える。
 */
export function escapeExternal(value: string): string {
  return oneLine(value).replace(/[\\&<>[\]_*]/g, (c) => BODY_ESCAPES[c] ?? c)
}

/** テーブルのセルへ入れる文字列 */
function cell(value: string): string {
  return escapeExternal(value).replace(/\|/g, '\\|')
}

/** リンクの表示テキストへ入れる文字列 */
function linkText(value: string): string {
  return escapeExternal(value)
}

/**
 * リンク先 URL。空白と括弧・山括弧を percent encode して、
 * `](` の閉じ位置を外部から動かせないようにする。
 *
 * 引用符も encode する。HTML 化したときに href の属性値から外へ出られないようにするため
 * （Showdown が href の中の引用符を逃がすかは確かめていないので、どちらでも安全な形にする。2026-12-13 の監査の F077）。
 * URL の意味は percent encode しても変わらない。
 *
 * ⚠️ `encodeURIComponent` は `!'()*-._~` を変換しない（RFC 3986 の unreserved mark）。
 *    括弧と `'` はここで明示的に置き換える必要がある。
 */
const URL_ESCAPES: Record<string, string> = {
  '(': '%28',
  ')': '%29',
  '<': '%3C',
  '>': '%3E',
  '"': '%22',
  "'": '%27',
}

function linkUrl(value: string): string {
  return oneLine(value).replace(/[\s<>()"']/g, (c) => URL_ESCAPES[c] ?? encodeURIComponent(c))
}

function countCell(plan: FilePlan): string {
  if (!plan.counts) return '-'
  const { station, campus } = plan.counts
  if (!plan.prevCounts) return `${station}/${campus}`
  const ds = station - plan.prevCounts.station
  const dc = campus - plan.prevCounts.campus
  const sign = (n: number) => (n >= 0 ? `+${n}` : `${n}`)
  return `${station}/${campus} (${sign(ds)}/${sign(dc)})`
}

function overrideLine(change: OverrideChange): string {
  // reason には手動 override の値（calendar_rules.json 由来）が入るので同じ規律で逃がす。
  // id（timetable_vacation_summer_weekday など）は `_` を含むので強調記法にならないよう逃がす
  const reason = change.reason ? `（${escapeExternal(change.reason)}）` : ''
  const id = escapeExternal(change.id ?? '')
  if (change.op === 'add') {
    return `- 追加: ${change.date} → ${id}${reason}`
  }
  if (change.op === 'remove') {
    return `- 削除: ${change.date}${reason}`
  }
  return `- スキップ: ${change.date} → ${id}${reason}`
}

function departures(route: Route): string[] {
  return route.schedule.map((entry) => entry.departure)
}

/** 1 ルート分の発車時刻を、旧との差分つきで書き出す */
function routeLines(label: string, next: string[], prev?: string[]): string[] {
  const lines: string[] = []

  if (!prev) {
    lines.push(`**${label}** ${next.length} 便`)
    lines.push(`- 全便: ${next.join(', ')}`)
    return lines
  }

  const prevSet = new Set(prev)
  const nextSet = new Set(next)
  const added = next.filter((t) => !prevSet.has(t))
  const removed = prev.filter((t) => !nextSet.has(t))

  lines.push(`**${label}** ${prev.length} → ${next.length} 便`)
  if (added.length === 0 && removed.length === 0) {
    lines.push('- 発車時刻の変更なし')
    return lines
  }
  if (added.length > 0) lines.push(`- 追加: ${added.join(', ')}`)
  if (removed.length > 0) lines.push(`- 削除: ${removed.join(', ')}`)
  lines.push(`- 全便: ${next.join(', ')}`)
  return lines
}

/**
 * 書き込む時刻表ごとの発車時刻。元画像リンクを隣に置き、
 * メールを見たまま画像と突き合わせられる形にする。
 */
export function departureSection(files: FilePlan[]): string[] {
  const writes = files.filter((f) => f.op !== 'delete' && f.timetable)
  if (writes.length === 0) return []

  const lines: string[] = ['## 発車時刻', '', '元画像と突き合わせて確認してください。', '']

  for (const plan of writes) {
    const timetable = plan.timetable as Timetable
    const image = plan.sourceUrl ? `　[元画像を開く](${linkUrl(plan.sourceUrl)})` : ''
    lines.push(`### ${linkText(plan.fileName)}（${OP_LABEL[plan.op]}）${image}`)
    lines.push('')

    for (const key of ['station_to_campus', 'campus_to_station'] as const) {
      const route = timetable.routes[key]
      if (!route) continue
      const prevRoute = plan.prevTimetable?.routes?.[key]
      lines.push(...routeLines(route.origin, departures(route), prevRoute ? departures(prevRoute) : undefined))
      lines.push('')
    }
  }

  return lines
}

/**
 * 運休の注記から全便運休にした日（FR-2 の 7【v1.33】）。人の事前確認なしに「本日の運行はありません」になるので、
 * 日付と元の文を並べて、掲載ページと突き合わせられる形で出す。元の文は掲載ページ由来なので escape する。
 * 載せるのは、この実行で Bot の管理 override として全便運休になっている日がある注記だけ
 */
export function closureSection(notes: ClosureNoteSummary[]): string[] {
  if (notes.length === 0) return []
  const lines: string[] = ['### 全便運休にした日（運休の注記）']
  lines.push(
    '掲載ページの注記に運休と書いてあるため、アプリはその日「本日の運行はありません」と表示します。' +
      '誤りなら、calendar\\_rules.json のその日を正しい時刻表の ID に書き換えてください' +
      '（revert だけでは翌日の実行でまた運休になります。削除すると、その日は祝日や長期休暇の日でも曜日の既定のダイヤになります）。',
  )
  lines.push('')
  lines.push('| 日付 | 注記 | 読み方 |')
  lines.push('|---|---|---|')
  for (const note of notes) {
    lines.push(`| ${cell(note.closedDates.join(', '))} | ${cell(note.line)} | ${cell(note.via ?? '-')} |`)
  }
  lines.push('')
  return lines
}

/**
 * 学年暦から読み取った日と、その扱い（FR-13【v1.19】）。
 * 予約は数か月先の日に及び、人の事前確認なしに反映されるので、読み取った全日を PDF と並べて確かめられる形で出す。
 * 備考・URL は PDF・掲載ページ由来なので escape する。
 */
export function academicSection(reports: AcademicReportSummary[]): string[] {
  if (reports.length === 0) return []
  const lines: string[] = ['## 学年暦から予約した授業日']
  lines.push(
    '備考欄に曜日調整日・授業予備日と書かれた日は、土日・祝日なら通常の授業日ダイヤ（timetable\\_weekday）を予約します。平日の日は記録だけです。',
  )
  lines.push(
    '扱いが「要確認」の日は、セルの色だけで判断したため自動では予約していません。学年暦 PDF で確かめ、授業があるなら calendar\\_rules.json に手動で override を追加してください。',
  )
  lines.push('')
  for (const report of reports) {
    lines.push(`### ${escapeExternal(report.fiscalYear)}年度（[学年暦 PDF](${linkUrl(report.url)})）`)
    if (!report.first) {
      lines.push(
        `前回からの変化: 追加 ${report.added.length > 0 ? cell(report.added.join(', ')) : 'なし'}／` +
          `削除 ${report.removed.length > 0 ? cell(report.removed.join(', ')) : 'なし'}`,
      )
      lines.push('')
    }
    lines.push('| 日付 | 種別 | 備考 | 扱い |')
    lines.push('|---|---|---|---|')
    for (const day of report.days) {
      lines.push(`| ${cell(day.date)} | ${cell(day.kind)} | ${cell(day.note || '-')} | ${cell(day.status)} |`)
    }
    lines.push('')
  }
  return lines
}

export function buildReport(input: ReportInput): string {
  const lines: string[] = []

  lines.push('## 概要')
  const modelLine = input.modelUsed
    ? ` / モデル: ${input.modelUsed}${input.fallbackUsed ? '（⚠ フォールバックモデル使用）' : ''}`
    : ''
  lines.push(`実行: ${input.runAt}${modelLine}`)
  lines.push('')

  lines.push('## 変更')
  lines.push('### 時刻表ファイル')
  const writes = input.files.filter((f) => f.op !== 'delete')
  if (writes.length === 0) {
    lines.push('変更なし')
  } else {
    lines.push('| 種別 | ファイル | 操作 | 便数(松永発/大学発) | 元画像 |')
    lines.push('|---|---|---|---|---|')
    for (const plan of writes) {
      const image = plan.sourceUrl ? `[画像](${linkUrl(plan.sourceUrl)})` : '-'
      lines.push(
        `| ${cell(plan.kind)} | ${cell(plan.fileName)} | ${OP_LABEL[plan.op]} | ${countCell(plan)} | ${image} |`,
      )
    }
  }
  lines.push('')

  lines.push('### calendar_rules.overrides')
  if (input.overrideChanges.length === 0) {
    lines.push('変更なし')
  } else {
    // 件数が多くなるため種別ごとにまとめる（省略はしない）
    for (const [op, title] of [
      ['add', '追加・変更'],
      ['remove', '削除'],
      ['skip', 'スキップ'],
    ] as const) {
      const group = input.overrideChanges.filter((c) => c.op === op)
      if (group.length === 0) continue
      lines.push(`**${title}（${group.length}件）**`)
      for (const change of group.sort((a, b) => a.date.localeCompare(b.date))) lines.push(overrideLine(change))
      lines.push('')
    }
    lines.pop() // 最後のグループ直後の空行は下の共通処理と重複するので落とす
  }
  lines.push('')

  lines.push('### 削除ファイル')
  if (input.deletions.length === 0) {
    lines.push('なし')
  } else {
    // 削除は「適用日が過ぎた」と「掲示から外れた（中止・延期・日付の撤去）」の 2 通りある。
    // 未来日のファイルの削除は利用者に影響するので、理由を取り違えて書かない
    const today = input.runAt.slice(0, 10)
    for (const fileName of input.deletions) {
      const date = /^timetable_event_(\d{4})(\d{2})(\d{2})\.json$/.exec(fileName)
      const day = date ? `${date[1]}-${date[2]}-${date[3]}` : ''
      const reason = day && day >= today ? '掲示から外れた' : '適用日経過'
      lines.push(`- ${escapeExternal(fileName)}（${reason}）`)
    }
  }
  lines.push('')

  // 取り込めなかったイベントの日（FR-9【v1.16】）と長期休暇の期間（【v1.26】）は、時刻を出さず
  // 大学ホームページへ誘導している。長期休暇は最長 92 日あるので、日付を並べずに期間と日数で書く
  const specialFailed = [
    ...(input.failedEvents ?? []).map((f) => ({ ...f, when: f.specialDates.join(', ') })),
    ...(input.failedVacations ?? []).map((f) => ({
      ...f,
      when: `${f.period.start}〜${f.period.end}（今日以降 ${f.dates.length} 日のうち ${f.specialDates.length} 日）`,
    })),
  ].filter((f) => f.specialDates.length > 0)
  if (specialFailed.length > 0) {
    lines.push('### 特別ダイヤにした日（取り込み失敗）')
    lines.push('掲示はありますが時刻表を取り込めなかったため、アプリは発車時刻を出さず大学ホームページへ誘導します。')
    lines.push('')
    lines.push('| 日付 | 掲示 | 理由 | 次回 |')
    lines.push('|---|---|---|---|')
    for (const failed of specialFailed) {
      const next = failed.retry ? '翌日以降に再読取り' : '画像が変わるまで読み直さない'
      lines.push(`| ${cell(failed.when)} | ${cell(failed.line)} | ${cell(failed.reason)} | ${next} |`)
    }
    lines.push('')
  }

  const closed = (input.closureNotes ?? []).filter((note) => note.closedDates.length > 0)
  lines.push(...closureSection(closed))

  lines.push(...academicSection(input.academicReports ?? []))

  // 自動適用では PR の diff が存在しないため、時刻そのものをここに出す
  lines.push(...departureSection(input.files))

  lines.push('## 検証')
  const { matched, total, majority } = input.ocrStats
  lines.push(`- 2回読み照合: 一致 ${matched}/${total}（多数決採用: ${majority}件）`)
  if (input.validationFailures.length === 0) {
    lines.push('- スキーマ検証: すべて合格')
  } else {
    lines.push(`- スキーマ検証: ⚠ 失敗 ${input.validationFailures.length}件（下記）`)
  }
  lines.push('')

  // 警告文・検証エラーは掲載ページの行テキスト・URL・OCR のラベルを含む（外部由来）。
  // formatWarning はログ用に素のまま返すので、本文へ埋めるここでエスケープする
  lines.push('## ⚠ 要手動確認')
  const manual = manualItems(input.validationFailures, input.warnings)
  if (manual.length === 0) {
    lines.push('なし')
  } else {
    for (const item of manual) lines.push(`- ${escapeExternal(item)}`)
  }
  lines.push('')

  const infos = input.warnings.filter((w) => w.level === 'info')
  if (infos.length > 0) {
    lines.push('## 参考情報')
    for (const info of infos) lines.push(`- ${escapeExternal(formatWarning(info))}`)
    lines.push('')
  }

  // FR-3: 掲載に年が書かれておらず Bot が補った日付は、必ず人の目に触れるようにする
  const guessed = guessedYearLinks(input.links ?? [])
  if (guessed.length > 0) {
    lines.push('## 年を推定した日付')
    lines.push('掲載に年が書かれていないため Bot が補いました。原文と解決後の日付が合っているか確認してください。')
    lines.push('')
    lines.push('| 解決後 | 掲載原文 |')
    lines.push('|---|---|')
    for (const link of guessed) {
      lines.push(`| ${cell(linkDates(link).join(', ') || '-')} | ${cell(link.normalizedLine)} |`)
    }
    lines.push('')
  }

  lines.push('## 確認する点')
  lines.push('- [ ] 上の「発車時刻」と元画像が一致しているか（特に JR 列の混入がないか）')
  lines.push('- [ ] override の日付・参照先')
  if (guessed.length > 0) {
    lines.push('- [ ] 年を推定した日付が掲載の意図どおりか')
  }
  if (specialFailed.length > 0) {
    lines.push('- [ ] 特別ダイヤにした日（取り込み失敗）の元画像。手で時刻表を作る場合は手動 override で置き換えられる')
  }
  if (closed.length > 0) {
    lines.push(
      '- [ ] 全便運休にした日（運休の注記）が、掲載ページの注記と合っているか（違えば calendar\\_rules.json のその日を正しい時刻表の ID に書き換える）',
    )
  }
  if ((input.academicReports ?? []).length > 0) {
    lines.push('- [ ] 学年暦から予約した授業日が、学年暦 PDF の曜日調整日・授業予備日と合っているか')
    lines.push('- [ ] 「要確認」の日に授業があるか（あれば calendar\\_rules.json に手動で override を追加する）')
  }
  if (input.warnings.some((w) => w.code === 'special_applied')) {
    lines.push('- [ ] 特別ダイヤにした期間の妥当性（通常どおり読める日は手動で個別 override に置き換えられる）')
  }
  lines.push('')

  return lines.join('\n')
}

/**
 * 本番へ反映した回のメールにだけ、本文の後ろへ付ける末尾（反映済みの知らせと取り消し手順）。
 *
 * レポート本体（buildReport）には入れない。Bot がレポートを書くのは push の前で、
 * その時点では反映できたかどうかが分からない。以前は本体に入れていたため、失敗のメールや
 * 差分の無い回のメールにも「反映済みです」と取り消し手順が付いていた。
 * 付けるかどうかは、ワークフローの Compose notification が push の結果を見て決める
 * （利用者向けのデータが変わり、かつ push できた回だけ）。
 *
 * 先頭は空行にする。ワークフローはレポート本体の直後にこのファイルをそのまま足す。
 * 本体は箇条書きで終わるので、空行が無いと最初の文が箇条書きの続きとして描画される。
 */
export function buildAppliedFooter(): string {
  // 「反映済み」は main への push までを指す。Pages のビルドは見ていないので、そう書く
  return [
    '',
    '問題がなければ何もする必要はありません。すでに本番（main）へ反映済みです。' +
      'アプリに出るのは、Cloudflare Pages が main からビルドして公開したあとです（このメールでは、ビルドの成否は確かめていません）。',
    '',
    ...rollbackSection(),
  ].join('\n')
}

/**
 * 取り消し手順。自動適用では「気づいたときにはもう公開されている」ため、
 * 本番へ反映した回の通知には必ず戻し方を添える（buildAppliedFooter）。
 *
 * 【2026-08-18 修正】以前の文面は「revert だけでは再取得されないので state キーも消せ」
 * としていたが、実装はその逆である。Bot は data と state を**同じコミット**で更新するので、
 * revert すると state も一緒に戻り、Bot から見て「未処理」に戻る。つまり翌日の実行で
 * 同じ画像を読み直して同じ誤りを再公開する。state キーの削除は「再取得を促す」操作であって
 * 停止手段ではない。**再公開を止める手順と、読み直させる手順を混ぜてはいけない。**
 */
export function rollbackSection(): string[] {
  return [
    '## 取り消したいとき',
    '',
    '1. GitHub の該当コミット画面で **Revert** して打ち消しコミットを作る。',
    '   `public/data/` と `bot/state.json` が一緒に戻る。',
    '2. **そのままだと翌日の実行で同じ画像を読み直し、同じ内容が再び反映される。**',
    '   revert で state も戻り、Bot から見て「未処理」に戻るため。再公開を止めるには次のどちらかを行う。',
    '   - `public/data/calendar_rules.json` の `overrides` に手動で `timetable_special` を',
    '     指定する（手動 override を Bot は書き換えない）。時刻を出さず大学ホームページへ誘導する。',
    '   - 急ぐ場合は GitHub の Actions 画面で `timetable-sync` を Disable する。',
    '3. `bot/state.json` の該当キー（`regular` / `vacations.<season>`）を',
    '   削除するのは、**わざと読み直させたいとき**だけ。停止手段ではない。',
    '   イベント（`events.<日付>`）は、時刻表ファイルが残っている間はキーを消しても読み直されない',
    '   （人が置いたファイルとみなされ、手動 override が無ければその日は特別ダイヤになり、毎日 warn が届く）。',
    '   イベントの誤りは時刻表ファイルを手で直す。',
    '4. 運休の注記から全便運休（`timetable_closed`）にした日は、毎回掲載ページの注記から求め直すので、revert しても',
    '   翌日の実行でまた運休になる。誤りなら `calendar_rules.json` のその日を正しい時刻表の ID に書き換える',
    '   （手動の値として扱われ、Bot は以後その日を変えない）。',
    '',
  ]
}

/**
 * 警告 1 件を箇条書き 1 行にする。
 *
 * message は掲載ページ由来の文字列を含みうるので改行を畳む（改行は箇条書きを割る）。
 * URL はリンクにせず素の文字列で出す（リンク表示先の改変余地を作らない）。
 * HTML / Markdown のエスケープはここでは行わない。console 用には素のまま返し、
 * Markdown として描画される先（メール本文の buildReport と、GITHUB_STEP_SUMMARY の
 * buildStepSummary）へ埋めるときに escapeExternal を通す。
 */
export function formatWarning(warning: Warning): string {
  const message = oneLine(warning.message)
  return warning.url ? `${message}（${oneLine(warning.url)}）` : message
}

/**
 * 「要手動確認」に並べる項目（検証の失敗と、warn の警告）。
 * メール本文と Step Summary で件数と中身が食い違わないよう、両方がこれを使う。
 * 中身は外部由来の文字列を含むので、埋める側で escapeExternal を通す
 */
function manualItems(validationFailures: string[], warnings: Warning[]): string[] {
  return [...validationFailures, ...warnings.filter((w) => w.level === 'warn').map(formatWarning)]
}

export interface StepSummaryInput {
  today: string
  dryRun: boolean
  links: { line: string; dates: string[]; yearGuessed: boolean }[]
  files: { op: string; fileName: string }[]
  overrideChanges: unknown[]
  deletions: string[]
  warnings: Warning[]
  validationFailures: string[]
}

/**
 * GITHUB_STEP_SUMMARY（GitHub が Markdown として描画する）の行。
 * 警告文と掲示行は外部由来なので、通知メールと同じ escapeExternal を通す
 * （偽リンク・リモート画像・偽見出しでサマリーの表示を改変させない）。
 * index.ts は import した時点で main() を実行するため、テストできるようここに置く。
 */
export function buildStepSummary(data: StepSummaryInput): string[] {
  const manual = manualItems(data.validationFailures, data.warnings)
  const lines = [
    `## timetable-sync (${data.today})${data.dryRun ? ' — DRY RUN' : ''}`,
    '',
    `- 時刻表ファイル: ${data.files.length} 件`,
    `- overrides 差分: ${data.overrideChanges.length} 件`,
    `- 削除: ${data.deletions.length} 件`,
    `- 要手動確認: ${manual.length} 件`,
  ]
  if (manual.length > 0) {
    lines.push('', '### ⚠ 要手動確認')
    for (const item of manual) lines.push(`- ${escapeExternal(item)}`)
  }
  // FR-3: 年を推定した日付は必ず人の目に触れるところへ出す
  const guessed = data.links.filter((l) => l.yearGuessed)
  if (guessed.length > 0) {
    lines.push('', '### 年を推定した日付')
    for (const link of guessed) {
      lines.push(`- ${escapeExternal(link.dates.join(', ') || '-')} ← 「${escapeExternal(link.line)}」`)
    }
  }
  return lines
}

/** 年を推定して日付を解決したリンク（FR-3） */
export function guessedYearLinks(links: ClassifiedLink[]): ClassifiedLink[] {
  return links.filter((l) => l.yearGuessed === true)
}

/** リンクが指す日付（event は dates、それ以外は start〜end）を表示用に並べる */
export function linkDates(link: ClassifiedLink): string[] {
  if (link.dates && link.dates.length > 0) return link.dates
  if (link.start && link.end) return [`${link.start}〜${link.end}`]
  if (link.start) return [`${link.start}〜`]
  return []
}
