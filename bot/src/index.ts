/**
 * オーケストレータ（要件定義 §6 の手順）。
 *
 *   1. fetchPage → 2. extractLinks → 3. classify → 4. fetchHolidays → 5. detectChanges
 *   → 6. fetchImage → 7. ocr → 8. assemble → 9. validate → 10. writeFiles
 *   → 11. updateCalendar → 12. cleanup → 13. writeState → 14. report
 *
 * 8〜13 の純粋部分は plan.ts（buildPlan）に切り出してある。
 * DRY_RUN=1 のときはファイル書込・state 更新・レポート生成を行わず、変更計画を JSON で出力する。
 *
 * このプロセスは commit も push もしない。書いたファイルをコミットして main へ反映し、
 * 結果をメールで通知するのは .github/workflows/timetable-sync.yml の後続ステップである。
 * そのための判断材料（要手動確認の有無・レポートの有無）は GITHUB_OUTPUT へ渡す。
 */

import { appendFileSync } from 'node:fs'
import { loadLocalEnv } from './env.js'
import { CONFIG } from './config.js'
import { fetchPage } from './fetchPage.js'
import { extractLinks, classifyLinks } from './extractLinks.js'
import { fetchHolidays } from './holidays.js'
import { detectChanges, sortOcrTargets } from './detectChanges.js'
import { OcrClient, ocrSkipReason } from './ocr.js'
import { buildPlan } from './plan.js'
import {
  academicReadResult,
  academicResultWithoutRead,
  detectAcademicChanges,
  extractAcademicCalendarLinks,
  type AcademicDecision,
  type AcademicLink,
  type AcademicResult,
} from './academicCalendar.js'
import { botOwnedEventIds, isManualEventDate, isPastCleanupOnly } from './calendar.js'
import { CLOSURE_VIA_LABEL, closureReadTargets, readClosureLines } from './closureNotes.js'
import { buildAppliedFooter, buildReport, buildStepSummary, formatWarning, linkDates, oneLine } from './report.js'
import {
  readState,
  writeState,
  readCalendarRules,
  writeCalendarRules,
  writeTimetableFile,
  deleteTimetableFile,
  writeHolidaysCache,
  writeTextFile,
  timetableExists,
} from './files.js'
import { nowIsoJst, todayJst } from './time.js'
import type { Intermediate, State, Warning } from './types.js'

loadLocalEnv()

const isDryRun = process.env.DRY_RUN === '1'
const today = todayJst()

/**
 * ログ 1 件を 1 行で出す。警告や検証失敗の文には、大学ページの URL や OCR のラベルなど
 * 外部由来の文字列が入るので、改行と制御文字を oneLine（report.ts）で空白へ畳む
 */
function log(step: string, message: string, detail?: unknown): void {
  const suffix = detail === undefined ? '' : ` ${JSON.stringify(detail)}`
  console.log(`[${step}] ${oneLine(message)}${suffix}`)
}

function summary(lines: string[]): void {
  const target = process.env.GITHUB_STEP_SUMMARY
  if (!target) return
  try {
    appendFileSync(target, lines.join('\n') + '\n', 'utf-8')
  } catch (e) {
    console.warn(`[summary] GITHUB_STEP_SUMMARY への書き込みに失敗しました: ${(e as Error).message}`)
  }
}

/**
 * ステップ出力（GITHUB_OUTPUT）。後続のコミット・通知ステップが読む。
 * ローカル実行では GITHUB_OUTPUT が無いので何もしない。
 * 書けなければ例外を投げて実行を失敗させる（main().catch で終了コード 1）。
 * 欠けた値のまま後続の通知判定（has_warn など）が動き、要確認メールが黙って消えるのを防ぐ。
 */
function output(key: string, value: string): void {
  const target = process.env.GITHUB_OUTPUT
  if (!target) return
  try {
    appendFileSync(target, `${key}=${value}\n`, 'utf-8')
  } catch (e) {
    throw new Error(`GITHUB_OUTPUT への書き込みに失敗しました（${key}）: ${(e as Error).message}`)
  }
}

async function main(): Promise<void> {
  const startedAt = Date.now()
  const runAt = nowIsoJst()
  const warnings: Warning[] = []
  log('start', `campus-bus-navi-bot 開始（today=${today} / DRY_RUN=${isDryRun ? '1' : '0'}）`)

  // ---- 1. ページ取得 ---------------------------------------------------
  const state: State = readState()
  const html = await fetchPage()
  log('fetchPage', `ページを取得しました（${html.length} 文字）`)

  // ---- 2〜3. 抽出と分類 ------------------------------------------------
  const extracted = extractLinks(html, CONFIG.pageUrl, today)
  warnings.push(...extracted.warnings)
  const classified = classifyLinks(extracted.links, today)
  log(
    'extractLinks',
    `時刻表リンク ${classified.length} 件`,
    classified.map((c) => ({
      kind: c.kind,
      line: c.normalizedLine,
      url: c.url,
      dates: linkDates(c),
      ...(c.yearGuessed ? { yearGuessed: true } : {}),
    })),
  )
  // FR-2 の 7【v1.33】運休の注記の候補（自動で全便運休にするかは plan.ts が決める）
  if (extracted.closureLines.length > 0) log('extractLinks', `運休の注記の候補 ${extracted.closureLines.length} 件`, extracted.closureLines)

  // ---- 4. 祝日 ---------------------------------------------------------
  const holidaysResult = await fetchHolidays()
  warnings.push(...holidaysResult.warnings)
  log(
    'fetchHolidays',
    `祝日 ${holidaysResult.holidays.length} 件（キャッシュ更新: ${holidaysResult.cacheToWrite ? 'あり' : 'なし'}）`,
  )

  // ---- 4'. 学年暦（FR-13【v1.19】） --------------------------------------
  // 教務課ページの取得に失敗しても実行全体は止めない（時刻表の取り込みとは独立した情報源のため）。
  // 今年度の記録が無いままなら nextAcademicCalendars が warn を出す
  let academicLinks: AcademicLink[] = []
  let academicPageHealthy = false
  try {
    const academicHtml = await fetchPage(CONFIG.academicCalendarPageUrl)
    const extractedAcademic = extractAcademicCalendarLinks(academicHtml, CONFIG.academicCalendarPageUrl, today)
    warnings.push(...extractedAcademic.warnings)
    academicLinks = extractedAcademic.links
    academicPageHealthy = true
  } catch (e) {
    warnings.push({
      level: 'info',
      code: 'academic_page_fetch_failed',
      message: `教務課ページ（学年暦）を取得できませんでした。前回取り込んだ学年暦を使います。理由: ${(e as Error).message}`,
    })
  }
  const academicDecisions: AcademicDecision[] = await detectAcademicChanges(
    academicLinks,
    state.academic_calendars,
    today,
  )
  log(
    'academicCalendar',
    `学年暦リンク ${academicLinks.length} 件`,
    academicDecisions.map((d) => ({ fiscalYear: d.fiscalYear, action: d.action, url: d.link.url, reason: d.reason })),
  )
  const academicReadTargets = academicDecisions.filter((d) => d.action === 'read')

  // ---- 5〜6. 変更検知（必要なら画像 DL） --------------------------------
  // 取得フェーズにも締切と件数上限を渡す。無いと遅い応答が並んだだけで
  // 取得だけに実行時間を使い切り、レポートもメールも残さずジョブが強制終了される
  const ownedEventIds = botOwnedEventIds(state)
  const detected = await detectChanges(classified, state, today, {
    deadlineAt: startedAt + CONFIG.fetchDeadlineMs,
    maxFetches: CONFIG.maxImageFetchesPerRun,
    // §1.4-4: state に記録の無い（人が手置きした）event ファイルの日は取り込まない（取得も OCR もしない）
    isManualEventDate: (date) => isManualEventDate(date, ownedEventIds, timetableExists),
  })
  warnings.push(...detected.warnings)
  log(
    'detectChanges',
    '変更検知の結果',
    detected.decisions.map((d) => ({ key: d.key, action: d.action, reason: d.reason })),
  )

  // ---- 7. OCR ----------------------------------------------------------
  // SKIP_OCR=1 は「OCR を通さずに計画だけ見たい」ローカル検証用の逃げ道。
  // Gemini の無料枠は RPD（1日あたりリクエスト数）が 20 程度しかないため、
  // 抽出・分類・カレンダーだけ確認したいときに枠を消費しないようにする。
  const skipOcr = process.env.SKIP_OCR === '1'
  const apiKey = skipOcr ? undefined : process.env.GEMINI_API_KEY
  // 直近の適用日の画像から読む。上限・締切に当たっても、近い日ほど先に読めているようにする
  const ocrTargets = sortOcrTargets(
    detected.decisions.filter((d) => d.action === 'ocr'),
    today,
  )
  const intermediates = new Map<string, Intermediate>()
  const ocrFailures = new Map<string, string>()
  const ocrStats = { matched: 0, total: 0, majority: 0 }
  let ocrClient: OcrClient | null = null

  // 規則で読めない運休の注記の行（控えの無いもの）も、同じクライアントで読む（FR-2 の 7【v1.33】）
  const closureTargets = closureReadTargets(extracted.closureLines, state.closure_reads, today)

  // 学年暦の PDF・運休の注記も同じクライアント（同じ呼び出し上限）で読む
  const ocrTargetCount = ocrTargets.length + academicReadTargets.length + closureTargets.length
  if (ocrTargetCount > 0) {
    if (!apiKey) {
      if (isDryRun || skipOcr) {
        const cause = skipOcr ? 'SKIP_OCR=1 が指定された' : 'GEMINI_API_KEY が未設定の'
        warnings.push({
          level: 'info',
          code: 'ocr_skipped',
          message: `${cause}ため OCR をスキップしました（対象 ${ocrTargetCount} 件）。`,
        })
        log('ocr', `${cause}ため OCR をスキップします（対象 ${ocrTargetCount} 件）`)
      } else {
        // AC-5: 鍵が無く OCR 対象がある場合は明確に失敗させる（不正なファイルは書かない）
        throw new Error(
          `OCR 対象が ${ocrTargetCount} 件ありますが GEMINI_API_KEY が設定されていません。ファイルは一切変更していません。`,
        )
      }
    } else {
      // 締切はプロセス開始基準。ジョブが強制終了される前に、読めなかった分を取り込まずに警告へ落とす。
      // 同じ日に既に使った回数を渡し、本番の再実行が無料枠の RPD を超えないようにする。
      // 持ち越せるのは main に入った state.json の分だけ（ドライラン・開発ツール・state が main に
      // 入らなかった実行の分は数えない。最後の歯止めは Gemini 側の RPD の 429。ocr.ts の dailyQuotaHit）
      const usedToday = state.ocr_usage?.date === today ? state.ocr_usage.calls : 0
      if (usedToday > 0) log('ocr', `本日は既に ${usedToday} 回呼び出しています（日次上限 ${CONFIG.geminiMaxCallsPerDay}）`)
      ocrClient = new OcrClient(apiKey, undefined, startedAt + CONFIG.runDeadlineMs, usedToday)
    }
  }

  if (ocrClient) {
    for (const decision of ocrTargets) {
      if (!decision.image) continue
      // 締切・無料枠を使い切った残りは「読めなかった」として顕在化させる（古いデータは触らない）
      const skipReason = ocrSkipReason(ocrClient)
      if (skipReason) {
        ocrFailures.set(decision.key, `${skipReason}。翌日の実行で再試行されます（元画像: ${decision.imageUrl}）`)
        const cause = ocrClient.deadlineExceeded ? '実行時間の上限に達したため' : ocrClient.budgetReason
        log('ocr', `${decision.key}: ${cause}スキップします`)
        continue
      }
      ocrStats.total += 1
      log('ocr', `${decision.key}: ${decision.imageUrl} を読み取ります`)
      const outcome = await ocrClient.read(decision.image.buffer, decision.image.mimeType)
      if (!outcome.ok || !outcome.intermediate) {
        ocrFailures.set(decision.key, `${outcome.reason ?? 'OCR に失敗しました'}（元画像: ${decision.imageUrl}）`)
        log('ocr', `${decision.key}: 失敗 — ${outcome.reason}`)
        continue
      }
      if (outcome.majority) ocrStats.majority += 1
      else ocrStats.matched += 1
      // 2回読み照合（§8.5.4）の保証点。OcrClient.read が ok を返すのは 2 回の読みが一致したか、
      // 3 回のうち 2 回が一致したときだけで、組み立てと検証へ回すのはここで入れた中間構造だけ。
      // validateTimetable では照合を検査しない
      intermediates.set(decision.key, outcome.intermediate)
      log('ocr', `${decision.key}: 成功（${outcome.attempts}回読み${outcome.majority ? '・多数決採用' : '・一致'}）`)
    }
  }

  // ---- 7''. 運休の注記の読み取り（FR-2 の 7【v1.33】）。event の後・学年暦の前に読む ----
  // 呼び出しがどう失敗しても実行は止めず、その行は要確認になる（翌日に読み直す）
  const closureReads = await readClosureLines(closureTargets, ocrClient, {
    noReaderReason: skipOcr ? 'SKIP_OCR=1 のため読み取りませんでした' : 'GEMINI_API_KEY が無いため読み取りませんでした',
    skipReason: () => (ocrClient ? ocrSkipReason(ocrClient) : null),
    runAt,
    log: (message) => log('closureNotes', message),
  })

  // ---- 7'. 学年暦の読み取り（FR-13）。event の後に読む（event のほうが適用日が近いため） ----
  const academicResults: AcademicResult[] = []
  // 結果の組み立て（unchanged・failed の写し、読めなかったときの pending、toAcademicDays の検査）は
  // academicCalendar.ts の純関数にある。ここに残すのは OCR の呼び出しとログだけ
  for (const decision of academicDecisions) {
    if (decision.action !== 'read') {
      academicResults.push(academicResultWithoutRead(decision))
      continue
    }
    let result: AcademicResult
    let attempts = ''
    const skipReason = ocrClient ? ocrSkipReason(ocrClient) : null
    if (!ocrClient) {
      result = academicReadResult(decision, {
        reason: skipOcr ? 'SKIP_OCR=1 のため読み取りませんでした' : 'GEMINI_API_KEY が無いため読み取りませんでした',
      })
    } else if (skipReason) {
      result = academicReadResult(decision, { reason: skipReason })
    } else {
      log('academicCalendar', `${decision.fiscalYear}年度: ${decision.link.url} を読み取ります（${decision.reason}）`)
      const outcome = await ocrClient.readAcademicCalendar(decision.pdf.buffer)
      result = academicReadResult(
        decision,
        outcome.ok && outcome.calendar
          ? { calendar: outcome.calendar }
          : { reason: outcome.reason ?? '学年暦の読み取りに失敗しました' },
      )
      attempts = `${outcome.attempts}回読み${outcome.majority ? '・多数決採用' : '・一致'}`
    }
    academicResults.push(result)
    if (result.status === 'failed') {
      log('academicCalendar', `${decision.fiscalYear}年度: 失敗 — ${result.reason}`)
    } else if (result.status === 'accepted') {
      log('academicCalendar', `${decision.fiscalYear}年度: 成功（${attempts}、${result.days.length} 日）`)
    }
  }

  if (ocrClient) {
    log(
      'ocr',
      `Gemini 呼び出し回数: 今回 ${ocrClient.calls} / 上限 ${CONFIG.geminiMaxCallsPerRun}、` +
        `本日累計 ${ocrClient.callsToday} / 上限 ${CONFIG.geminiMaxCallsPerDay}`,
    )
    if (ocrClient.deadlineExceeded) {
      warnings.push({
        level: 'warn',
        code: 'run_deadline_exceeded',
        message:
          `実行時間の上限（${Math.round(CONFIG.runDeadlineMs / 60000)}分）に達したため OCR を打ち切りました。` +
          'Gemini 側の応答が遅い状態が続いている可能性があります。読めなかった分は翌日の実行で再試行されます。',
      })
    }
  }

  // ---- 8〜13(計算). 組み立て・検証・state・カレンダー -------------------
  const rules = readCalendarRules()
  const planned = buildPlan({
    decisions: detected.decisions,
    intermediates,
    ocrFailures,
    needsReviewLinks: classified.filter((c) => c.kind === 'needs_review'),
    // 前回 special にした掲示がまだ載っているかの判定材料（分類・採否を問わず全リンク）
    presentUrls: new Set(classified.map((c) => c.url)),
    state,
    liveOverrides: rules.overrides,
    holidays: holidaysResult.holidays,
    today,
    runAt,
    // 時刻表リンクを1件も抽出できていない実行では、消えたイベントの連続確認を進めない
    extractionHealthy: classified.length > 0,
    academic: { results: academicResults, pageHealthy: academicPageHealthy },
    closureLines: extracted.closureLines,
    closureReads,
  })
  warnings.push(...planned.warnings)
  if (holidaysResult.source) planned.nextState.holidays_source = holidaysResult.source
  // 日次の呼び出し回数を持ち越す（同じ日の再実行が無料枠の RPD を超えないようにする）
  if (ocrClient) planned.nextState.ocr_usage = { date: today, calls: ocrClient.callsToday }

  log('calendar', `overrides ${Object.keys(planned.calendar.nextOverrides).length} 件`, {
    changes: planned.calendar.changes.length,
    deletions: planned.calendar.deletions,
  })

  const summaryData = {
    today,
    dryRun: isDryRun,
    links: classified.map((c) => ({
      kind: c.kind,
      line: c.normalizedLine,
      url: c.url,
      reason: c.reason,
      dates: linkDates(c),
      // FR-3: 年が書かれておらず Bot が補った日付はレビュー材料として必ず出す
      yearGuessed: c.yearGuessed === true,
    })),
    decisions: detected.decisions.map((d) => ({ key: d.key, action: d.action, reason: d.reason })),
    files: planned.filePlans.map((f) => ({ op: f.op, fileName: f.fileName, kind: f.kind, counts: f.counts })),
    overrideChanges: planned.calendar.changes,
    deletions: planned.calendar.deletions,
    failedEvents: planned.failedEvents.map((f) => ({
      line: f.line,
      dates: f.dates,
      specialDates: f.specialDates,
      retry: f.retry,
      reason: f.reason,
    })),
    failedVacations: planned.failedVacations.map((f) => ({
      season: f.season,
      line: f.line,
      period: f.period,
      dates: f.dates,
      specialDates: f.specialDates,
      retry: f.retry,
      reason: f.reason,
    })),
    academic: {
      decisions: academicDecisions.map((d) => ({ fiscalYear: d.fiscalYear, action: d.action, url: d.link.url, reason: d.reason })),
      reports: planned.academicReports,
    },
    closureNotes: planned.closureNotes.map((n) => ({
      line: n.line,
      status: n.status,
      ...(n.via ? { via: n.via } : {}),
      ...(n.reason ? { reason: n.reason } : {}),
      dates: n.dates,
      closedDates: n.closedDates,
      conflictDates: n.conflictDates,
    })),
    warnings,
    validationFailures: planned.validationFailures,
  }

  /**
   * 人が読む必要のあることが起きたか。
   *
   * リポジトリ差分が無くても、読めない掲示が居座っている・画像が取れない等の状態は
   * 人に届かないと「古いダイヤのまま止まっている」ことに気づけない。
   * ワークフローはこの値を見て、差分が無くても通知メールを送る。
   */
  const hasWarn = warnings.some((w) => w.level === 'warn') || planned.validationFailures.length > 0
  output('has_warn', hasWarn ? 'true' : 'false')

  /**
   * 前日までの override を calendar_rules.json から落とすことと、前日までの event ファイルを
   * 消すことだけの定期的な保守差分は、アプリが今日以降に選ぶ時刻表を変えない。
   * ワークフローは実際の git 差分も併せて確認し、calendar_rules.json の変更と
   * event ファイルの削除のほかに変更が無い場合だけ更新メールを抑止する。
   */
  const calendarCleanupOnly = isPastCleanupOnly(planned.calendar.changes, planned.filePlans, today)
  output('calendar_cleanup_only', calendarCleanupOnly ? 'true' : 'false')

  // ---- FR-12: ドライランはここで計画を出力して終了 ----------------------
  if (isDryRun) {
    console.log('\n===== DRY RUN 変更計画 =====')
    console.log(JSON.stringify(summaryData, null, 2))
    console.log('===== ファイルは一切変更していません =====')
    summary(buildStepSummary(summaryData))
    output('report_written', 'false')
    return
  }

  // ---- 10 / 12. ファイル書き込みと削除 ----------------------------------
  for (const filePlan of planned.filePlans) {
    if (filePlan.op === 'delete') {
      deleteTimetableFile(filePlan.fileName)
      log('writeFiles', `削除: ${filePlan.fileName}`)
      continue
    }
    writeTimetableFile(filePlan.fileName, filePlan.timetable!)
    log('writeFiles', `${filePlan.op === 'create' ? '新規' : '更新'}: ${filePlan.fileName}`)
  }

  // ---- 11. calendar_rules.json -----------------------------------------
  rules.overrides = planned.calendar.nextOverrides
  writeCalendarRules(rules)

  // ---- 13. state / holidays --------------------------------------------
  writeState(planned.nextState)
  if (holidaysResult.cacheToWrite) writeHolidaysCache(holidaysResult.cacheToWrite)

  // ---- 14. 実行レポート（通知メールの本文になる） -------------------------
  // OCR クライアントを生成しただけでは「モデルを使用した」とは扱わない。
  // 予算・締切・SKIP_OCR 等で API を一度も呼ばなかった実行ではモデル行を省略する。
  const reportOcrClient = ocrClient && ocrClient.calls > 0 ? ocrClient : null
  const body = buildReport({
    runAt,
    modelUsed: reportOcrClient?.modelUsed,
    fallbackUsed: reportOcrClient?.usedFallback ?? false,
    files: planned.filePlans,
    overrideChanges: planned.calendar.changes,
    deletions: planned.calendar.deletions,
    warnings,
    ocrStats,
    validationFailures: planned.validationFailures,
    links: classified,
    failedEvents: planned.failedEvents,
    failedVacations: planned.failedVacations,
    academicReports: planned.academicReports,
    closureNotes: planned.closureNotes.map((n) => ({
      line: n.line,
      ...(n.via ? { via: CLOSURE_VIA_LABEL[n.via] } : {}),
      closedDates: n.closedDates,
    })),
  })
  writeTextFile(CONFIG.reportPath, body)
  // 反映済みの知らせと取り消し手順は別のファイルに書く。この時点では push の結果が
  // 分からないので、メールに付けるかどうかはワークフローが決める
  writeTextFile(CONFIG.appliedFooterPath, buildAppliedFooter())
  log('report', `${CONFIG.reportPath} を生成しました`)
  output('report_written', 'true')
  summary(buildStepSummary(summaryData))

  /**
   * 要手動確認はログにも出す（メールが届かなかったときの二重化）。
   *
   * 【要件定義 v1.7 からの変更・2026-08-16 の自動適用化に伴い承認済み】
   * 以前はここで「警告あり かつ リポジトリ差分ゼロ」のとき process.exitCode = 1 として
   * ジョブを赤くしていた。PR も通知も残らないサイレント失敗を防ぐためである。
   * 通知メールが入ったことでその前提は消えた。読めない掲示が数週間居座るだけで
   * Actions が常時赤くなると、本当の失敗（取得失敗・鍵なし・検証エラー）の信号が
   * 埋もれるため、警告は ⚠ 付きのメールで伝え、終了コードは 0 のままにする。
   */
  if (hasWarn) {
    console.warn('[warn] 要手動確認があります（通知メールの「⚠ 要手動確認」節と同じ内容）:')
    for (const warning of warnings.filter((w) => w.level === 'warn')) {
      console.warn(`  - ${oneLine(formatWarning(warning))}`)
    }
    for (const failure of planned.validationFailures) console.warn(`  - ${oneLine(failure)}`)
  }
}

main().catch((error: unknown) => {
  console.error(`[fatal] ${(error as Error).message}`)
  console.error((error as Error).stack)
  process.exit(1)
})
