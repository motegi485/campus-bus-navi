/**
 * FR-9: calendar_rules.overrides の再構築（中核アルゴリズム）。
 * 優先順位: 手動 > 運休の注記（全便運休。FR-2 の 7【v1.33】）
 *          > 特別ダイヤ（読めない掲示・取り込めなかったイベント日）> イベント
 *          > 長期休暇（取り込めなかった季節は、掲示の期間を特別ダイヤにする。【v1.26】）
 *          > 学年暦の授業日（土日・祝日の授業日。FR-13【v1.19】）> 祝日(baseline) > default_rules
 *
 * 大原則「手動データ不可侵」: Bot は state.managed_overrides に記録した自分の管理分だけを
 * 変更・削除する。それ以外のキー（手動 override）は読み取り専用として素通しする。
 *
 * 特別ダイヤ（timetable_special）をイベントより上に置くのは安全側の判断。
 * 「読めなかった掲示」が指す期間に、別に読めた掲示のダイヤを重ねると、
 * 実際にはその掲示で上書きされている運行を表示してしまいうるため。
 */

import { isRemarkGrounded } from './academicCalendar.js'
import { CONFIG } from './config.js'
import type { FilePlan, Holiday, ManagedOverrides, OverrideChange, Season, State, Warning } from './types.js'
import { dayOfWeek, daysInclusive, eachDate, isAfter, isBefore, todayJst } from './time.js'

export interface CalendarInput {
  /** live の overrides（リポジトリ HEAD の calendar_rules.json） */
  liveOverrides: Record<string, string>
  /** 前回の管理 override（state.managed_overrides） */
  prevManaged?: ManagedOverrides
  /** 前回までに人が削除した管理 override（state.suppressed_overrides） */
  prevSuppressed?: Record<string, string>
  /** 本実行の結果を反映した後の state（全既知エントリを入力にする） */
  state: State
  holidays: Holiday[]
  today?: string
  /**
   * 撤去された event 時刻表の ID（掲載から消えた・適用日から外れた）。
   * どの override からも参照されなくなっていれば削除計画に載せる。
   * 手動 override が参照している場合は残す（nextOverrides に入るので stillNeeded で守られる）。
   */
  retiredEventIds?: string[]
  /**
   * 掲示はあるのに取り込めなかったイベントの、今日以降の適用日（FR-9【v1.16】）。
   * 特別ダイヤと同じ段（イベントより上）で timetable_special にする。
   */
  failedEventDates?: string[]
  /**
   * 掲示はあるのに取り込めなかった長期休暇の、掲示の期間（FR-9【v1.26】）。
   * 長期休暇の段（イベントより下）で、長期休暇ダイヤの代わりに timetable_special にする。
   * 期間のまま渡す（張れる期間かどうかの検査を、記録の期間と同じ場所で行うため）。
   */
  failedVacations?: Partial<Record<Season, { start: string; end?: string }>>
  /**
   * 掲載ページの運休の注記から全便運休にする日（FR-2 の 7・FR-9 の 3-0【v1.33】）。
   * 手動の次に強い段で timetable_closed にする（カテゴリ closed）。イベントの日と重なる日は plan.ts が外してから渡す。
   * state には持たず、毎回ページから求め直す
   */
  closureDates?: string[]
  /** 書き込み後に {id}.json が存在するか */
  timetableExists: (id: string) => boolean
}

export interface CalendarResult {
  nextOverrides: Record<string, string>
  managed: ManagedOverrides
  /** 人が削除した管理 override の記録（今後 Bot は再生成しない） */
  suppressed: Record<string, string>
  changes: OverrideChange[]
  warnings: Warning[]
  /** 削除すべき event ファイル名 */
  deletions: string[]
  /**
   * 取り込めなかった長期休暇（failedVacations）のうち、掲示の期間が使えた季節の、今日以降の日。
   * 特別ダイヤを張ろうとした日で、実際に張れたかは nextOverrides を見る（イベント・手動が勝つ日がある）。
   * 掲示の期間が使えなかった季節は載らない。
   */
  failedVacationDates: Partial<Record<Season, string[]>>
}

/** 管理カテゴリ（state.managed_overrides のキー）。優先順位の高い順 */
export const MANAGED_CATEGORIES = ['closed', 'special', 'event', 'vacation', 'academic', 'holiday'] as const
export type ManagedCategory = (typeof MANAGED_CATEGORIES)[number]

// キーは MANAGED_CATEGORIES と揃える
const emptyManaged = (): ManagedOverrides => ({
  closed: {},
  special: {},
  event: {},
  vacation: {},
  academic: {},
  holiday: {},
})

function flatten(managed: ManagedOverrides): Record<string, string> {
  // closed・special・academic は後から追加したフィールドなので、旧 state.json を読んだときは undefined になりうる
  return Object.assign({}, ...MANAGED_CATEGORIES.map((cat) => managed[cat] ?? {}))
}

/** 土日か祝日か（学年暦の授業日を override にするかの判定） */
export function isOffDay(date: string, holidaySet: Set<string>): boolean {
  const dow = dayOfWeek(date)
  return dow === 0 || dow === 6 || holidaySet.has(date)
}

export function eventIdForDate(date: string): string {
  return `timetable_event_${date.replace(/-/g, '')}`
}

/**
 * Bot が作った event 時刻表の ID（state.events のいずれかの derived に記録したもの）。
 * derived が「Bot が作った」ことを示す唯一の恒久的な記録（§1.4-4）。
 */
export function botOwnedEventIds(state: State): Set<string> {
  return new Set(Object.values(state.events ?? {}).flatMap((entry) => entry.derived))
}

/** その日の event ファイルが、state に記録の無い（人が手置きした）ものか（§1.4-4） */
export function isManualEventDate(date: string, owned: Set<string>, exists: (fileName: string) => boolean): boolean {
  const id = eventIdForDate(date)
  return !owned.has(id) && exists(`${id}.json`)
}

/** event ファイル名（timetable_event_YYYYMMDD.json）から日付を取り出す */
const EVENT_FILE_RE = /^timetable_event_(\d{4})(\d{2})(\d{2})\.json$/

/**
 * この実行の public/data の変更が、過ぎた日の後始末だけかを判定する。
 * 後始末とは、前日までの override を calendar_rules.json から落とすことと、
 * 前日までの event ファイル（timetable_event_YYYYMMDD.json）を消すことの 2 つ。
 *
 * `skip` は手動 override を優先したという計画上の記録で、ファイル自体は変更しないため
 * 判定対象から外す。今日以降の日に関わる変更（追加・撤去・今日以降の event ファイルの削除）や、
 * 削除以外のファイル操作が 1 件でもあれば false。空のときも false にする
 * （true にすると、想定外の差分まで通知対象外にしてしまう）。
 *
 * この値は通知判定にだけ使う。後始末自体と、その差分の commit は従来どおり行う。
 */
export function isPastCleanupOnly(changes: OverrideChange[], filePlans: FilePlan[], today: string): boolean {
  const mutations = changes.filter((change) => change.op !== 'skip')
  if (mutations.length + filePlans.length === 0) return false
  const overridesOk = mutations.every((change) => change.op === 'remove' && isBefore(change.date, today))
  const filesOk = filePlans.every((plan) => {
    if (plan.op !== 'delete') return false
    const m = EVENT_FILE_RE.exec(plan.fileName)
    return m !== null && isBefore(`${m[1]}-${m[2]}-${m[3]}`, today)
  })
  return overridesOk && filesOk
}

type CheckedPeriod = { ok: true; start: string; end: string } | { ok: false; warning: Warning }

/** 長期休暇の期間が override を張れる形か。張れないときは、その理由の警告を返す */
function checkVacationPeriod(season: Season, period: { start: string; end?: string }): CheckedPeriod {
  const { start, end } = period
  if (!end) {
    return {
      ok: false,
      warning: {
        level: 'warn',
        code: 'vacation_period_unknown',
        message: `長期休暇（${season}）の終了日が不明なため override を生成しません。手動で追加してください（開始: ${start}）。`,
      },
    }
  }
  if (isAfter(start, end)) {
    return {
      ok: false,
      warning: {
        level: 'warn',
        code: 'vacation_period_invalid',
        message: `長期休暇（${season}）の期間が逆転しています（${start}〜${end}）。日付の誤読の可能性があるため override を生成しません。`,
      },
    }
  }
  // 年の誤読などで長大な期間になった掲示は張らない（学年暦・祝日・曜日の既定を、長期休暇ダイヤで
  // 覆い尽くさないため）。上限は特別ダイヤを張る期間と同じ
  const days = daysInclusive(start, end)
  if (days > CONFIG.periodMaxRangeDays) {
    return {
      ok: false,
      warning: {
        level: 'warn',
        code: 'vacation_period_too_long',
        message:
          `長期休暇（${season}）の期間が ${days} 日（${start}〜${end}）と長すぎるため ` +
          'override を生成しません。日付の誤読の可能性があります。掲示を確認し、正しい期間なら手動で override を追加してください。',
      },
    }
  }
  return { ok: true, start, end }
}

export function calculateOverrides(input: CalendarInput): CalendarResult {
  const today = input.today ?? todayJst()
  const O = input.liveOverrides
  const prevManaged = input.prevManaged ?? emptyManaged()
  const warnings: Warning[] = []

  // 人が削除した管理キーの記録。過去日になったものは捨てる。
  const suppressed: Record<string, string> = {}
  for (const [date, id] of Object.entries(input.prevSuppressed ?? {})) {
    if (!isBefore(date, today)) suppressed[date] = id
  }

  // ---------------------------------------------------------------------
  // 1) 改ざん検査: 人が触った管理キーは「手動化」して以後 Bot は触らない
  // ---------------------------------------------------------------------
  const survivingManaged: Record<string, string> = {}
  for (const [key, value] of Object.entries(flatten(prevManaged))) {
    if (!(key in O)) {
      // 削除は恒久的に尊重する（記録しないと翌実行で再生成されて復活してしまう）
      if (!isBefore(key, today)) suppressed[key] = value
      warnings.push({
        level: 'warn',
        code: 'managed_override_deleted',
        // 特別ダイヤを消した日だけは、抑止するのが特別ダイヤだけなので（下の put）、文を分ける
        message:
          `管理していた override ${key} が calendar_rules.json から削除されていました。` +
          (value === CONFIG.specialTimetableId
            ? 'Bot は今後この日付を特別ダイヤにしません（ほかの段のダイヤは張ります）。'
            : 'Bot は今後この日付の override を再生成しません。' +
              'この日付は、祝日や長期休暇の日でも曜日の既定のダイヤになります。別のダイヤにする場合は、削除せずに値を書き換えてください。'),
      })
      continue
    }
    if (O[key] !== value) {
      // 削除と同じく恒久記録する。記録しないと Bot が毎回この日付を再計算しては
      // 「手動と衝突」を報告し続け、通知メールに同じ警告が出続けて確認の妨げになる。
      if (!isBefore(key, today)) suppressed[key] = value
      warnings.push({
        level: 'warn',
        code: 'managed_override_modified',
        message: `管理していた override ${key} が手動で変更されています（${value} → ${O[key]}）。手動キーとして扱い、以後 Bot は触りません。`,
      })
      continue
    }
    survivingManaged[key] = value
  }

  // ---------------------------------------------------------------------
  // 2) 手動キー集合 H（Bot は一切触らない）
  // ---------------------------------------------------------------------
  const H: Record<string, string> = {}
  for (const [key, value] of Object.entries(O)) {
    if (!(key in survivingManaged)) H[key] = value
  }

  // ---------------------------------------------------------------------
  // 3) 望ましい管理集合 D を優先順に構築（today 以降の日付のみ）
  // ---------------------------------------------------------------------
  const D: Record<string, string> = {}
  const category: Record<string, ManagedCategory> = {}
  const holidaySet = new Set(input.holidays.map((h) => h.date))
  const put = (date: string, id: string, cat: ManagedCategory): void => {
    if (isBefore(date, today)) return
    if (date in D) return
    // 人が削除した日付は再生成しない。ただし人が消したのが特別ダイヤ（取り込めなかった日の
    // 一時的な「時刻を出さない」表示）なら、抑止するのは特別ダイヤだけにする。後で取り込めた
    // イベントダイヤまで抑止すると、警告なしで既定ダイヤを出し続けてしまう（v1.16）
    if (date in suppressed && !(suppressed[date] === CONFIG.specialTimetableId && id !== CONFIG.specialTimetableId)) return
    D[date] = id
    category[date] = cat
  }

  // 3-0. 運休の注記（FR-2 の 7【v1.33】）。掲載ページにはっきり「運休」と書いてある日は、手動の次に強い。
  // 特別ダイヤ・長期休暇より上に置くのは、お盆（8/8〜16 の読めない掲示のうち 8/13〜15 が運休）や、
  // 長期休暇の期間に含まれる年末年始で、人が置いてきた指定と同じ結果にするため
  for (const date of input.closureDates ?? []) {
    put(date, CONFIG.closedTimetableId, 'closed')
  }

  // 3a. 特別ダイヤ。読めなかった掲示が指す期間には誤った時刻を出さない
  for (const entry of Object.values(input.state.specials ?? {})) {
    for (const date of eachDate(entry.period.start, entry.period.end)) {
      put(date, CONFIG.specialTimetableId, 'special')
    }
  }
  // 3a'. 取り込めなかったイベントの適用日（2026-10-03 ユーザー決定「成功するまで特別ダイヤ」）。
  // イベントより上に置く。前に取り込んだ同じ掲示の時刻があっても、画像が差し替わって読めなかった
  // 以上、その時刻はもう正しいと言えないため。ファイルと state は消さない（override で隠すだけ）
  for (const date of input.failedEventDates ?? []) {
    put(date, CONFIG.specialTimetableId, 'special')
  }

  // 3b. event。取り込めなかった日は、前に取り込んだ時刻（差し替え前の画像）があっても張らない。
  // 人が特別ダイヤを消して 3a' が抑止された日に、古い時刻が代わりに出るのを防ぐ（v1.16）
  const failedDates = new Set(input.failedEventDates ?? [])
  for (const entry of Object.values(input.state.events ?? {})) {
    for (const date of entry.dates) {
      if (failedDates.has(date)) continue
      put(date, eventIdForDate(date), 'event')
    }
  }

  // 3c. vacation（期間内。月〜金かつ祝日でなければ平日ダイヤ、土日または祝日なら休日ダイヤ）
  //
  // 【v1.26】今回の掲示を取り込めなかった季節は、掲示の期間を長期休暇ダイヤの代わりに特別ダイヤにする
  // （通常ダイヤという誤った時刻を出さない。イベントの 3a' と同じ考え方）。その季節では、前に取り込んだ
  // 期間・時刻は張らない。画像が差し替わって読めなかった以上、前の時刻はもう正しいと言えないため。
  // 3a' と違ってイベントより下に置くのは、休暇中に取り込めたイベントの時刻まで隠さないため。
  // 掲示の期間が使えない（終了日なし・逆転・長すぎる）ときは保護せず、記録の期間でこれまでどおり張る
  const failedVacationDates: Partial<Record<Season, string[]>> = {}
  const seasons = new Set([
    ...Object.keys(input.state.vacations ?? {}),
    ...Object.keys(input.failedVacations ?? {}),
  ]) as Set<Season>
  for (const season of seasons) {
    const failed = input.failedVacations?.[season]
    const failedPeriod = failed ? checkVacationPeriod(season, failed) : undefined
    if (failedPeriod?.ok) {
      const dates = eachDate(failedPeriod.start, failedPeriod.end).filter((date) => !isBefore(date, today))
      failedVacationDates[season] = dates
      for (const date of dates) put(date, CONFIG.specialTimetableId, 'special')
      continue
    }

    const entry = input.state.vacations?.[season]
    if (!entry) continue
    const period = checkVacationPeriod(season, entry.period)
    if (!period.ok) {
      warnings.push(period.warning)
      continue
    }
    for (const date of eachDate(period.start, period.end)) {
      const dow = dayOfWeek(date)
      const isHolidayLike = dow === 0 || dow === 6 || holidaySet.has(date)
      put(date, `timetable_vacation_${season}_${isHolidayLike ? 'holiday' : 'weekday'}`, 'vacation')
    }
  }

  // 3c'. 学年暦（FR-13【v1.19】）。土日・祝日に授業・試験がある日を授業日ダイヤにする。
  // 祝日 baseline より上に置くので、祝日の授業日も授業日ダイヤになる。平日は既定で授業日ダイヤなので張らない。
  // 【v1.21】張るのは備考欄の文字で裏付けられた日（曜日調整日・授業予備日）だけ。セルの色だけで
  // 判断した日は誤読が続いたため（2026-11-14）、張らずに祝日 baseline・曜日の既定に任せ、通知で要確認にする。
  // 長期休暇・イベント・特別ダイヤとは重なれば上の段が勝つ。休暇との重なりは学年暦と大学の掲示の
  // 食い違いなので info で残す（イベント・特別ダイヤは日付を指定した掲示なので、勝つのが当然）
  for (const [fiscalYear, entry] of Object.entries(input.state.academic_calendars ?? {})) {
    for (const day of entry.days) {
      if (isBefore(day.date, today)) continue
      if (!isOffDay(day.date, holidaySet)) continue
      if (!isRemarkGrounded(day)) continue
      if (category[day.date] === 'vacation') {
        warnings.push({
          level: 'info',
          code: 'academic_vacation_conflict',
          message:
            `${day.date} は学年暦（${fiscalYear}年度）では${day.kind}ですが、長期休暇ダイヤの期間内のため長期休暇ダイヤを優先します。` +
            '大学の掲示と学年暦が食い違っていないか確認してください。',
          url: entry.url,
        })
        continue
      }
      put(day.date, CONFIG.academicTimetableId, 'academic')
    }
  }

  // 3d. 祝日 baseline（月〜金の祝日のみ。土日は default_rules で既に休業日ダイヤ）
  for (const holiday of input.holidays) {
    const dow = dayOfWeek(holiday.date)
    if (dow === 0 || dow === 6) continue
    put(holiday.date, 'timetable_holiday', 'holiday')
  }

  // ---------------------------------------------------------------------
  // 4) 衝突解決: 手動が勝つ
  // ---------------------------------------------------------------------
  const changes: OverrideChange[] = []
  for (const date of Object.keys(D)) {
    if (date in H) {
      if (H[date] !== D[date]) {
        warnings.push({
          level: 'info',
          code: 'override_conflict_manual_wins',
          message: `${date} は手動 override（${H[date]}）があるため、Bot の計算値（${D[date]}）を適用しません。`,
        })
        changes.push({ date, op: 'skip', id: D[date], reason: `手動キーと衝突（既存値: ${H[date]}）` })
      }
      delete D[date]
      delete category[date]
    }
  }

  // ---------------------------------------------------------------------
  // 5) 整合: 参照先ファイルが存在しない管理キーは外す
  // ---------------------------------------------------------------------
  for (const [date, id] of Object.entries(D)) {
    if (!input.timetableExists(id)) {
      warnings.push({
        level: 'warn',
        code: 'override_target_missing',
        message: `${date} → ${id} は対応する時刻表ファイルが無いため override を追加しません。`,
      })
      changes.push({ date, op: 'skip', id, reason: '参照先の時刻表ファイルが存在しない' })
      delete D[date]
      delete category[date]
    }
  }

  // 運休の注記から張っていた今日以降の全便運休が外れた（注記がページから消えた・日付や書き方が変わった・
  // 要確認になった）。運休を外すと通常の時刻が出るので、人の確認を求める（FR-2 の 7【v1.33】。
  // 期間の途中で注記が消えても運休を残す案は採らない: 2026-12-20 ユーザー決定）。
  // 人が消した・書き換えた日は 1) の警告が出ているので数えない（survivingManaged だけを見る）
  const removedClosures = Object.keys(prevManaged.closed ?? {})
    .filter((date) => !isBefore(date, today) && survivingManaged[date] === CONFIG.closedTimetableId)
    .filter((date) => category[date] !== 'closed')
    .sort()
  if (removedClosures.length > 0) {
    warnings.push({
      level: 'warn',
      code: 'closure_note_removed',
      message:
        `運休の注記から全便運休にしていた ${removedClosures.join(', ')} を、運休の指定から外しました` +
        '（掲載ページの注記が消えたか、日付・書き方が変わったか、自動では決められなくなった可能性があります）。' +
        'その日は通常の時刻が出ます。運休のままにするなら、calendar_rules.json の overrides に timetable_closed を手動で指定してください。',
    })
  }

  // SHOULD（情報）: 手動キーの参照先が存在しない場合は列挙のみ（修正・削除はしない）
  for (const [date, id] of Object.entries(H)) {
    if (!input.timetableExists(id)) {
      warnings.push({
        level: 'info',
        code: 'manual_override_target_missing',
        message: `手動 override ${date} → ${id} に対応する時刻表ファイルがありません（Bot は変更しません）。`,
      })
    }
  }

  // ---------------------------------------------------------------------
  // 6) 新 overrides = H ∪ D を日付昇順で
  // ---------------------------------------------------------------------
  const merged = { ...H, ...D }
  const nextOverrides: Record<string, string> = {}
  for (const date of Object.keys(merged).sort()) nextOverrides[date] = merged[date]!

  // 差分（レポート表示用）
  for (const [date, id] of Object.entries(nextOverrides)) {
    if (!(date in O)) changes.push({ date, op: 'add', id })
    else if (O[date] !== id) changes.push({ date, op: 'add', id, reason: `変更（${O[date]} → ${id}）` })
  }
  for (const date of Object.keys(O)) {
    if (!(date in nextOverrides)) {
      // 今日以降の日が外れる原因（掲示の撤去・期間の変更・参照先の欠落）は、ここでは分からない。
      // 断定せず、計算から外れたことだけを書く
      const reason = isBefore(date, today) ? '過去日付の管理キー' : '今日以降の管理キー（Bot の計算から外れた）'
      changes.push({ date, op: 'remove', id: O[date], reason })
    }
  }

  // ---------------------------------------------------------------------
  // 7) 管理集合をカテゴリ別に記録
  // ---------------------------------------------------------------------
  const managed = emptyManaged()
  for (const [date, id] of Object.entries(D)) {
    const bucket = (managed[category[date]!] ??= {})
    bucket[date] = id
  }
  for (const cat of MANAGED_CATEGORIES) {
    const current = managed[cat] ?? {}
    const sorted: Record<string, string> = {}
    for (const date of Object.keys(current).sort()) sorted[date] = current[date]!
    managed[cat] = sorted
  }

  // ---------------------------------------------------------------------
  // event ファイルの削除計画
  // 旧管理キーにあり、適用日が過去で、state に記録のあるものだけを消す。
  // 人が手置きした event ファイルは state に無いので消さない。
  // ---------------------------------------------------------------------
  const deletions: string[] = []
  const stillNeeded = new Set(Object.values(nextOverrides))
  for (const [date, id] of Object.entries(prevManaged.event ?? {})) {
    if (!isBefore(date, today)) continue
    if (stillNeeded.has(id)) continue
    const fileName = `${id}.json`
    if (!/^timetable_event_\d{8}\.json$/.test(fileName)) continue
    if (!deletions.includes(fileName)) deletions.push(fileName)
  }
  // 撤去された event（中止・延期・適用日から外れた）。過去日でなくても消す
  for (const id of input.retiredEventIds ?? []) {
    if (stillNeeded.has(id)) continue
    const fileName = `${id}.json`
    if (!/^timetable_event_\d{8}\.json$/.test(fileName)) continue
    if (!deletions.includes(fileName)) deletions.push(fileName)
  }

  const sortedSuppressed: Record<string, string> = {}
  for (const date of Object.keys(suppressed).sort()) sortedSuppressed[date] = suppressed[date]!

  return { nextOverrides, managed, suppressed: sortedSuppressed, changes, warnings, deletions, failedVacationDates }
}
