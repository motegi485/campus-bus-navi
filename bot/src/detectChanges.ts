/**
 * FR-4: 変更検知。
 * state.json と URL / SHA-256 を突合して OCR 対象を決める。
 * 「安全側 default」に従い、判定できないものは取り込まず警告に落とす。
 */

import { CONFIG } from './config.js'
import { fetchImage, revalidateImage, type ImageResult } from './fetchImage.js'
import { isAfter, isBefore, parseDate, todayJst } from './time.js'
import type { ClassifiedLink, Season, State, StateFetchCheck, StateVacation, Warning } from './types.js'

/**
 * 取り込めなかった理由（FR-9【v1.16】）。
 *
 * event がこれを持つ（または OCR に回ったのに成功しなかった）と、buildPlan はその適用日を
 * 特別ダイヤにする。理由文を解析せずに済むよう、決定の段階で構造化しておく。
 * retry=false は画像の内容による拒否で、同じ内容の間は読み直さない。
 */
export interface DecisionFailure {
  code: 'fetch_failed' | 'fetch_deferred' | 'rejected' | 'conflict'
  retry: boolean
}

/** 画像に対して行う処理 */
export type ChangeAction =
  | 'ocr' // 新規 or 画像が変わった → OCR する
  | 'url_only' // 画像は同一で URL だけ変わった → state の URL を更新するだけ
  | 'meta_only' // 画像は同一で期間・日付だけ変わった → override 再計算のみ
  | 'unchanged' // 変化なし（override 再計算のみ）
  | 'skip' // 取り込まない（将来開始の regular・全日過去の event など）

export interface ChangeDecision {
  /** 論理キー: `regular` / `vacation:{season}` / `event:{最初の日付}` */
  key: string
  link: ClassifiedLink
  action: ChangeAction
  reason: string
  /** action==='ocr' のとき必ず入る */
  image?: Extract<ImageResult, { ok: true }>
  /** 既知 or 取得した画像の SHA-256 */
  sha256?: string
  /** 実際に取得した URL（原寸フォールバック後） */
  imageUrl?: string
  /** event: today 以降に絞った適用日 */
  effectiveDates?: string[]
  /** 次回の条件付き GET に使う検証子と、内容一致を確認できた日（state へ引き継ぐ） */
  check?: StateFetchCheck
  /**
   * event: このリンクに対応すると判断した state.events のキー（同じ画像 URL を最優先）。
   * 掲示の先頭日付が変わると論理キー（event:{dates[0]}）も変わるため、旧キーを引き継ぐのに使う。
   */
  stateKeys?: string[]
  /** 取り込めなかった理由（skip のときだけ。全日過去の skip には付かない） */
  failure?: DecisionFailure
}

export interface DetectResult {
  decisions: ChangeDecision[]
  warnings: Warning[]
}

export function logicalKey(link: ClassifiedLink): string | null {
  if (link.kind === 'regular') return 'regular'
  if (link.kind === 'vacation') return link.season ? `vacation:${link.season}` : null
  if (link.kind === 'event') return link.dates?.[0] ? `event:${link.dates[0]}` : null
  return null
}

/**
 * event リンクに対応する state.events のキーを探す（FR-4【v1.16】）。
 *
 * 【同じ画像 URL を最優先にする理由】論理キーは掲示の先頭日付だが、先頭日付は次の理由で変わる:
 *   - 2026-10-03 のように、取りこぼしていた前の日付が読めるようになった（10-31 → 10-03）
 *   - 大学が過ぎた日付を掲示から消した
 * キーだけで探すと、同じ画像を「新規」として読み直し（Gemini の枠を使う）、旧キーの項目は
 * 「掲示から消えた」と数えられて 3 回目に撤去される。撤去対象には新しい項目も使っている
 * ファイルが含まれうる。同じ画像 URL の項目は同じ掲示とみなして引き継ぐ。
 * 同じ URL の項目が無いときだけ、従来どおり先頭日付のキーで探す。
 */
export function findEventStateKeys(state: State, link: ClassifiedLink): string[] {
  if (link.kind !== 'event') return []
  const events = state.events ?? {}
  const byUrl = Object.keys(events).filter((key) => events[key]!.url === link.url)
  if (byUrl.length > 0) {
    // 先頭は今回の論理キーと一致するものを優先（無ければ日付順で最初）
    const own = link.dates?.[0]
    return byUrl.sort((a, b) => (a === own ? -1 : b === own ? 1 : a.localeCompare(b)))
  }
  const own = link.dates?.[0]
  return own && events[own] ? [own] : []
}

function stateEntry(
  state: State,
  link: ClassifiedLink,
): ({ url: string; sha256: string } & StateFetchCheck) | undefined {
  if (link.kind === 'regular') return state.regular
  if (link.kind === 'vacation' && link.season) return state.vacations?.[link.season]
  if (link.kind === 'event') {
    const [key] = findEventStateKeys(state, link)
    return key ? state.events?.[key] : undefined
  }
  return undefined
}

/** a から b までの経過日数（負にならないよう 0 で下げ止める） */
function daysSince(from: string | undefined, today: string): number | null {
  if (!from || !/^\d{4}-\d{2}-\d{2}$/.test(from)) return null
  return Math.max(0, parseDate(today).diff(parseDate(from), 'day'))
}

/**
 * URL が同じエントリを、今回の実行で再検証するべきか。
 *
 * - 検証子がある → 毎回確かめる（304 が返るだけで画像本体は流れない）
 * - 検証子が無い → 最後に確認できた日から間隔が空いたときだけ（大学サイトへの配慮）
 * - 一度も確認していない（古い state） → 確かめる
 */
function shouldRevalidate(prev: StateFetchCheck, today: string): boolean {
  if (prev.etag || prev.last_modified) return true
  const age = daysSince(prev.checked_at, today)
  if (age === null) return true
  return age >= CONFIG.imageRevalidateIntervalDays
}

/**
 * 期間・日付などテキスト側のメタが state と変わったか。
 *
 * event は今日以降の適用日どうしで比べる。state の dates は今日以降に絞って保存しているので、
 * 掲示に残っている過去日と比べると、複数日イベントの途中で毎日「変わった」と判定してしまう。
 * 旧キーから引き継ぐ（先頭日付が変わった）場合は、キーの付け替えが要るので必ず変更扱い。
 */
function metaChanged(state: State, link: ClassifiedLink, today: string): boolean {
  if (link.kind === 'regular') return state.regular?.start !== link.start
  if (link.kind === 'vacation' && link.season) {
    const v = state.vacations?.[link.season]
    if (!v) return false
    return v.period.start !== link.start || v.period.end !== link.end
  }
  if (link.kind === 'event' && link.dates?.[0]) {
    const keys = findEventStateKeys(state, link)
    if (keys.length === 0) return false
    if (keys.length > 1 || keys[0] !== link.dates[0]) return true
    const future = (dates: string[]) => dates.filter((d) => !isBefore(d, today))
    const e = state.events![keys[0]!]!
    return JSON.stringify(future(e.dates)) !== JSON.stringify(future(link.dates))
  }
  return false
}

/**
 * OCR を読む順番の基準日（今日以降で最も近い適用日）。
 *
 * 呼び出し上限に当たったとき、直近の日の画像から読まれているようにする（2026-10-03 は
 * ページ順に読んで、上限に当たった 10/19 が読めなかった）。
 */
export function ocrPriorityDate(decision: ChangeDecision, today: string): string {
  const { link } = decision
  if (link.kind === 'event') {
    const dates = decision.effectiveDates ?? link.dates ?? []
    // 掲示の並び順に依存しないよう最小値を取る
    return dates.filter((d) => !isBefore(d, today)).sort()[0] ?? today
  }
  if (link.kind === 'vacation' && link.start && isAfter(link.start, today)) return link.start
  return today
}

/** OCR 対象を直近の適用日の順に並べる（同じ日なら元の順を保つ） */
export function sortOcrTargets(decisions: ChangeDecision[], today: string): ChangeDecision[] {
  return decisions
    .map((decision, index) => ({ decision, index, date: ocrPriorityDate(decision, today) }))
    .sort((a, b) => a.date.localeCompare(b.date) || a.index - b.index)
    .map((entry) => entry.decision)
}

/**
 * 今日が長期休暇の期間内か。
 *
 * state に記録済みの休暇と、今回のページで vacation に分類されたリンク（休暇初日など、
 * まだ state に入る前の掲示）の両方を見る。終了日が読めていない期間は「いつ終わるか
 * 分からない」ので数えない（安全側: 通常どおり warn になる）。
 */
export function isInVacationPeriod(links: ClassifiedLink[], state: State, today: string): boolean {
  const periods: { start: string; end?: string }[] = [
    ...Object.values(state.vacations ?? {})
      .filter((v): v is StateVacation => Boolean(v))
      .map((v) => v.period),
    ...links.filter((l) => l.kind === 'vacation' && l.start).map((l) => ({ start: l.start!, ...(l.end ? { end: l.end } : {}) })),
  ]
  return periods.some((p) => p.end !== undefined && !isBefore(today, p.start) && !isAfter(today, p.end))
}

/**
 * regular が複数併存する場合（前期・後期の移行期等）は
 * start ≤ today のうち start が最新の1件を採用し、他はログに残す。
 */
function selectRegular(
  links: ClassifiedLink[],
  today: string,
  warnings: Warning[],
): { chosen: ClassifiedLink | null; future: ClassifiedLink[] } {
  const regulars = links.filter((l) => l.kind === 'regular')
  if (regulars.length === 0) return { chosen: null, future: [] }

  const parsable = regulars.filter((l) => Boolean(l.start))
  for (const l of regulars) {
    if (!l.start) {
      warnings.push({
        level: 'warn',
        code: 'regular_unparsable_start',
        message: `通常ダイヤの適用開始日が解析できません: 「${l.normalizedLine}」`,
        url: l.url,
      })
    }
  }

  const applicable = parsable.filter((l) => !isAfter(l.start!, today))
  const future = parsable.filter((l) => isAfter(l.start!, today))

  for (const l of future) {
    warnings.push({
      level: 'info',
      code: 'regular_future_start',
      message: `将来開始の通常ダイヤを検知しました（${l.start}〜）。開始日以降に自動取込します。`,
      url: l.url,
    })
  }

  if (applicable.length === 0) return { chosen: null, future }

  const chosen = applicable.reduce((a, b) => (isBefore(a.start!, b.start!) ? b : a))
  for (const l of applicable) {
    if (l !== chosen) {
      warnings.push({
        level: 'info',
        code: 'regular_superseded',
        message: `複数の通常ダイヤリンクがあるため、開始日が最新の ${chosen.start} を採用しました（不採用: ${l.start}）。`,
        url: l.url,
      })
    }
  }
  return { chosen, future }
}

export interface DetectOptions {
  /**
   * 取得フェーズの締切（epoch ミリ秒）。これを過ぎたら新たな取得を始めない。
   * 省略すると締切なし（テスト・ドライラン用）。
   */
  deadlineAt?: number
  /** 1 実行で画像を取得しにいくリンク数の上限。省略すると CONFIG の値 */
  maxFetches?: number
  /** 人が手置きした event ファイルがある日か（§1.4-4）。その日は取り込み対象から外す */
  isManualEventDate?: (date: string) => boolean
}

export async function detectChanges(
  links: ClassifiedLink[],
  state: State,
  today: string = todayJst(),
  options: DetectOptions = {},
): Promise<DetectResult> {
  const warnings: Warning[] = []
  const decisions: ChangeDecision[] = []

  // ── 取得の予算 ──────────────────────────────────────────────────────────
  // 逐次取得には全体の上限が要る。無いと、遅い新規リンクが並ぶだけで取得だけに
  // 実行時間を使い切り、レポートもメールも残さずジョブごと強制終了される。
  const maxFetches = options.maxFetches ?? CONFIG.maxImageFetchesPerRun
  let fetchCount = 0
  /** 予算切れで取り込まなかったリンク（まとめて 1 件の警告にする） */
  const deferred: { link: ClassifiedLink; reason: string }[] = []

  /** いま新しい取得を始めてよいか。駄目なら理由を返す */
  const budgetBlock = (): string | null => {
    if (fetchCount >= maxFetches) {
      return `1 実行で取得できるリンク数の上限（${maxFetches} 件）に達しました`
    }
    if (options.deadlineAt !== undefined && Date.now() >= options.deadlineAt) {
      return `取得フェーズの締切（${Math.round(CONFIG.fetchDeadlineMs / 60000)} 分）に達しました`
    }
    return null
  }

  // needs_review はここで警告に落として以降の処理から外す
  for (const l of links.filter((x) => x.kind === 'needs_review')) {
    warnings.push({
      level: 'warn',
      code: 'needs_review_link',
      message: l.reason ?? '分類不能の時刻表リンクがあります。',
      url: l.url,
    })
  }

  // 前の行とまとめた掲示で、まとめたことで種別が変わったもの（見出しの語を巻き込んだ可能性）。
  // リンク行だけでは分類できなかった（needs_review）ものは、まとめて初めて読める正常な形なので除く
  for (const l of links) {
    if (l.ungroupedKind === undefined || l.ungroupedKind === 'needs_review' || l.ungroupedKind === l.kind) continue
    warnings.push({
      level: 'warn',
      code: 'grouping_changed_kind',
      message:
        `見出し・日付の行とまとめたことで、時刻表の種別が ${l.ungroupedKind} から ${l.kind} に変わりました。` +
        `見出しの語を誤って巻き込んでいないか掲載ページを確認してください: 「${l.normalizedLine}」`,
      url: l.url,
    })
  }

  // FR-2 の 6(b): state に regular があるのに今回1件も抽出できなかった。
  //
  // 【level は warn】通常ダイヤは平日・休日の 2 系列を支える土台で、リンクを見失うと
  // URL か state が変わるまで古い表を出し続ける。info のままだと、他に差分が無い日は
  // メールの送信条件に入らず、「書かなかった判断も通知する」という約束から漏れる。
  // 掲示の一時的な揺れでも鳴るが、古い表が数週間居座るより誤報の方が安い。
  //
  // 【例外: 長期休暇中は info】大学ページは長期休暇中、通常ダイヤの掲示そのものを外す
  // のが通常（2026-09-12 ユーザー説明。今回に限らず毎回）。休暇期間中に warn のままだと、
  // 差分ゼロの日も数週間にわたり毎日「⚠ 要確認」メールが届き、本当の警告が埋もれる。
  // 期間が確定している休暇（state か今回の掲示）に今日が含まれる間だけ info に落とし、
  // レポートの「参考情報」には残す。休暇期間外で消えた場合は従来どおり warn。
  if (state.regular && !links.some((l) => l.kind === 'regular')) {
    if (isInVacationPeriod(links, state, today)) {
      warnings.push({
        level: 'info',
        code: 'regular_link_missing',
        message:
          '通常ダイヤのリンクが今回のページにありませんが、長期休暇の期間中です' +
          '（休暇中は通常ダイヤの掲示が外れるのが通常です）。既存の timetable_weekday / timetable_holiday は変更しません。',
      })
    } else {
      warnings.push({
        level: 'warn',
        code: 'regular_link_missing',
        message:
          '前回まで存在した通常ダイヤのリンクが今回のページから見つかりませんでした。' +
          '既存の timetable_weekday / timetable_holiday は変更しません（ページ文言の変更を確認してください）。',
      })
    }
  }

  const { chosen: chosenRegular } = selectRegular(links, today, warnings)

  const targets: ClassifiedLink[] = []
  if (chosenRegular) targets.push(chosenRegular)
  targets.push(...links.filter((l) => l.kind === 'vacation' || l.kind === 'event'))

  // 別画像が同じ論理キー・適用日を共有すると、OCR の Map や出力ファイルが衝突する。
  // 優先する掲示を推測せず、関係する画像を丸ごと保留して全未来日を特別ダイヤにする。
  const eventGroups = new Map<string, ClassifiedLink[]>()
  for (const link of targets) {
    if (link.kind !== 'event') continue
    const futureDates = (link.dates ?? []).filter((date) => !isBefore(date, today))
    if (futureDates.length === 0) continue
    const groupKeys = new Set([`key:${logicalKey(link)}`, ...futureDates.map((date) => `date:${date}`)])
    for (const groupKey of groupKeys) {
      const group = eventGroups.get(groupKey) ?? []
      group.push(link)
      eventGroups.set(groupKey, group)
    }
  }
  const conflictingEvents = new Map<string, Set<string>>()
  for (const [groupKey, group] of eventGroups) {
    if (new Set(group.map((link) => link.url)).size < 2) continue
    const reason = groupKey.startsWith('date:')
      ? `適用日 ${groupKey.slice(5)}`
      : `論理キー ${groupKey.slice(4)}`
    for (const link of group) {
      const reasons = conflictingEvents.get(link.url) ?? new Set<string>()
      reasons.add(reason)
      conflictingEvents.set(link.url, reasons)
    }
  }

  const seenSeasons = new Set<Season>()

  /** 内容を理由に拒否した記録（event のみ。regular / vacation は拒否しない） */
  const rejectedFor = (url: string) => state.rejected_images?.[url]
  /** 拒否した画像と同じ内容だった event の決定（読み直さず、取り込めなかった扱いを引き継ぐ） */
  const rejectedDecision = (
    key: string,
    link: ClassifiedLink,
    sha256: string,
    imageUrl: string,
    check: StateFetchCheck,
    effectiveDates?: string[],
  ): ChangeDecision => ({
    key,
    link,
    action: 'skip',
    reason: `以前に取り込みを見送った画像と同じ内容です（${state.rejected_images?.[link.url]?.reason ?? '理由不明'}）。読み直しません。`,
    sha256,
    imageUrl,
    check,
    failure: { code: 'rejected', retry: false },
    ...(effectiveDates ? { effectiveDates } : {}),
  })

  for (const link of targets) {
    const key = logicalKey(link)
    if (!key) {
      warnings.push({
        level: 'warn',
        code: 'logical_key_unresolved',
        message: `論理キーを決められないリンクをスキップしました: 「${link.normalizedLine}」`,
        url: link.url,
      })
      continue
    }

    // vacation: 期間がすべて過去ならスキップ（event の「全日付が過去」と同じ規則）。
    // 下の重複の判定より前に置く。過ぎた掲示がページに残っていても、同じ季節の新しい掲示を
    // 「2 件目」として捨てさせないため。failure は付けない（取り込みの失敗ではない）
    if (link.kind === 'vacation' && link.end && isBefore(link.end, today)) {
      decisions.push({
        key,
        link,
        action: 'skip',
        reason: `期間がすべて過去の長期休暇のため取り込みません（${link.start}〜${link.end}）。`,
      })
      continue
    }

    // 同一季節の vacation が複数ある場合は最初の1件のみ採用
    if (link.kind === 'vacation' && link.season) {
      if (seenSeasons.has(link.season)) {
        warnings.push({
          level: 'warn',
          code: 'vacation_duplicate_season',
          message: `同じ季節（${link.season}）の長期休暇リンクが複数あります。2件目以降は取り込みません: 「${link.normalizedLine}」`,
          url: link.url,
        })
        continue
      }
      seenSeasons.add(link.season)
    }

    // event: 全日付が過去ならスキップ、一部過去なら today 以降のみ
    let effectiveDates: string[] | undefined
    if (link.kind === 'event') {
      const dates = link.dates ?? []
      effectiveDates = dates.filter((d) => !isBefore(d, today))
      if (effectiveDates.length === 0) {
        decisions.push({
          key,
          link,
          action: 'skip',
          reason: `適用日がすべて過去のイベントのため取り込みません（${dates.join(', ')}）。`,
        })
        continue
      }
      if (effectiveDates.length < dates.length) {
        const past = dates.filter((d) => isBefore(d, today))
        warnings.push({
          level: 'info',
          code: 'event_partially_past',
          message: `複数日イベントのうち過去日はスキップしました（スキップ: ${past.join(', ')} / 取込: ${effectiveDates.join(', ')}）。`,
          url: link.url,
        })
      }
      const conflicts = conflictingEvents.get(link.url)
      if (conflicts) {
        const reason =
          `別のイベント画像と ${[...conflicts].join('・')} が重複しています。` +
          '掲示の優先順位を決められないため、この画像の今日以降の適用日をすべて特別ダイヤにして取り込みを保留します。'
        warnings.push({ level: 'warn', code: 'event_conflict', message: reason, url: link.url })
        decisions.push({ key, link, action: 'skip', reason, failure: { code: 'conflict', retry: true }, effectiveDates })
        continue
      }
      // §1.4-4: state に記録の無い（人が手置きした）event ファイルの日は取り込まない。
      // 全日が手置きなら画像の取得も OCR もしない（取り込み失敗ではないので failure は付けない）
      const manual = options.isManualEventDate ? effectiveDates.filter(options.isManualEventDate) : []
      if (manual.length > 0) {
        effectiveDates = effectiveDates.filter((d) => !manual.includes(d))
        if (effectiveDates.length === 0) {
          decisions.push({
            key,
            link,
            action: 'skip',
            reason: `今日以降の適用日（${manual.join(', ')}）はすべて人が置いた時刻表ファイルがあるため取り込みません。`,
            effectiveDates,
          })
          continue
        }
      }
    }

    const prev = stateEntry(state, link)

    // URL 同一。ただし「URL が同じ ＝ 中身も同じ」とは限らないので、
    // 検証子つきの条件付き GET（または間隔を空けた再取得）で確かめる。
    // 変わっていなければ Gemini 呼び出しは 0 回のまま。
    if (prev && prev.url === link.url) {
      const meta = metaChanged(state, link, today)
      const baseReason = meta
        ? '画像は同一で掲載テキストの日付・期間のみ変わったため、override を再計算します。'
        : '前回から変化なし。'
      const unchangedDecision = (check: StateFetchCheck, note: string) => {
        decisions.push({
          key,
          link,
          action: meta ? 'meta_only' : 'unchanged',
          reason: `${baseReason}${note}`,
          sha256: prev.sha256,
          imageUrl: prev.url,
          check,
          ...(effectiveDates ? { effectiveDates } : {}),
        })
      }

      // 前回、差し替わった画像を取り込めなかった（event のみ）。内容を確かめられない回に
      // 「変化なし」とすると、特別ダイヤが外れて差し替え前の古い時刻に戻ってしまう
      const pending = link.kind === 'event' ? (prev as { pending_sha256?: string }).pending_sha256 : undefined
      const pendingFailure = (code: DecisionFailure['code'], note: string) => {
        decisions.push({
          key,
          link,
          action: 'skip',
          reason: `差し替わった画像をまだ取り込めていません（${note}）。前回の時刻は使いません。`,
          failure: { code, retry: true },
          ...(effectiveDates ? { effectiveDates } : {}),
        })
      }

      const blocked = budgetBlock()
      if (blocked) {
        // 予算切れ。既存データはそのまま維持し、確認できていないことだけ記録する
        deferred.push({ link, reason: blocked })
        if (pending) {
          pendingFailure('fetch_deferred', blocked)
          continue
        }
        unchangedDecision(
          {
            ...(prev.etag ? { etag: prev.etag } : {}),
            ...(prev.last_modified ? { last_modified: prev.last_modified } : {}),
            ...(prev.checked_at ? { checked_at: prev.checked_at } : {}),
          },
          '（予算切れのため再確認せず）',
        )
        continue
      }

      if (!pending && !shouldRevalidate(prev, today)) {
        // 前回の確認から間もない。検証子を持たない配信元への配慮で毎日は取りに行かない
        unchangedDecision(
          {
            ...(prev.etag ? { etag: prev.etag } : {}),
            ...(prev.last_modified ? { last_modified: prev.last_modified } : {}),
            ...(prev.checked_at ? { checked_at: prev.checked_at } : {}),
          },
          '',
        )
        continue
      }

      // 差し替え後の画像を内容で拒否済み（pending と拒否記録の SHA が同じ）。state の検証子は差し替え前の
      // ものなので、そのままだと毎回 200 で本体を取り直す。拒否記録の検証子で条件付き GET する
      const rejectedPending = pending ? rejectedFor(link.url) : undefined
      if (rejectedPending && rejectedPending.sha256 === pending) {
        fetchCount += 1
        const recheck = await revalidateImage(link.rawHref, {
          sha256: rejectedPending.sha256,
          ...(rejectedPending.etag ? { etag: rejectedPending.etag } : {}),
          ...(rejectedPending.last_modified ? { lastModified: rejectedPending.last_modified } : {}),
        })
        if (recheck.status === 'unchanged') {
          decisions.push(rejectedDecision(key, link, rejectedPending.sha256, link.url, {
            ...(recheck.etag ? { etag: recheck.etag } : {}),
            ...(recheck.lastModified ? { last_modified: recheck.lastModified } : {}),
            checked_at: today,
          }, effectiveDates))
          continue
        }
        if (recheck.status === 'unknown') {
          warnings.push({
            level: 'info',
            code: 'image_revalidate_failed',
            message: `取り込みを見送った画像が差し替わっていないかを確認できませんでした（${recheck.reason}）。`,
            url: link.url,
          })
          pendingFailure('fetch_failed', recheck.reason)
          continue
        }
        const recheckCheck: StateFetchCheck = {
          ...(recheck.image.etag ? { etag: recheck.image.etag } : {}),
          ...(recheck.image.lastModified ? { last_modified: recheck.image.lastModified } : {}),
          checked_at: today,
        }
        if (recheck.image.sha256 === prev.sha256) {
          // 差し替え前（取り込み済み）の内容に戻った
          unchangedDecision(recheckCheck, '（差し替え前の内容に戻ったことを確認）')
          continue
        }
        decisions.push({
          key,
          link,
          action: 'ocr',
          reason: '取り込みを見送った画像がさらに差し替わったため、読み直します。',
          image: recheck.image,
          sha256: recheck.image.sha256,
          imageUrl: recheck.image.url,
          check: recheckCheck,
          ...(effectiveDates ? { effectiveDates } : {}),
        })
        continue
      }

      fetchCount += 1
      const revalidated = await revalidateImage(link.rawHref, {
        sha256: prev.sha256,
        ...(prev.etag ? { etag: prev.etag } : {}),
        ...(prev.last_modified ? { lastModified: prev.last_modified } : {}),
      })

      if (revalidated.status === 'unchanged') {
        unchangedDecision(
          {
            ...(revalidated.etag ? { etag: revalidated.etag } : {}),
            ...(revalidated.lastModified ? { last_modified: revalidated.lastModified } : {}),
            checked_at: today,
          },
          '（同一 URL の内容も再確認済み）',
        )
        continue
      }

      if (revalidated.status === 'unknown') {
        // 確かめられなかった。既存データは触らないが、黙って「変化なし」とはしない。
        // 一時障害で毎日メールを鳴らさないよう、長く確認できていないときだけ warn へ上げる
        const age = daysSince(prev.checked_at, today)
        const stale = age === null || age >= CONFIG.imageRecheckStaleDays
        warnings.push({
          level: stale ? 'warn' : 'info',
          code: 'image_revalidate_failed',
          message:
            `同一 URL の画像が差し替わっていないかを確認できませんでした（${revalidated.reason}）。` +
            (stale
              ? `最後に内容を確認できてから ${age === null ? '記録がありません' : `${age} 日経過しています`}。` +
                '掲載ページと配信ホストの状態を確認してください。'
              : '既存のデータはそのまま維持します。'),
          url: link.url,
        })
        if (pending) {
          pendingFailure('fetch_failed', revalidated.reason)
          continue
        }
        unchangedDecision(
          {
            ...(prev.etag ? { etag: prev.etag } : {}),
            ...(prev.last_modified ? { last_modified: prev.last_modified } : {}),
            ...(prev.checked_at ? { checked_at: prev.checked_at } : {}),
          },
          '（再確認は失敗）',
        )
        continue
      }

      // 中身が差し替わっていたが、以前に内容を理由に拒否した画像と同じ（読み直しても同じ結果になる）
      const rejectedSame = rejectedFor(link.url)
      if (rejectedSame && rejectedSame.sha256 === revalidated.image.sha256) {
        decisions.push(rejectedDecision(key, link, revalidated.image.sha256, revalidated.image.url, {
          ...(revalidated.image.etag ? { etag: revalidated.image.etag } : {}),
          ...(revalidated.image.lastModified ? { last_modified: revalidated.image.lastModified } : {}),
          checked_at: today,
        }, effectiveDates))
        continue
      }

      // 中身が差し替わっていた。URL は同じでも OCR し直す
      warnings.push({
        level: 'info',
        code: 'image_replaced_same_url',
        message: '同じ URL のまま画像が差し替わっていました。読み直します。',
        url: link.url,
      })
      decisions.push({
        key,
        link,
        action: 'ocr',
        reason: '同一 URL のまま画像が差し替わっていたため再 OCR します。',
        image: revalidated.image,
        sha256: revalidated.image.sha256,
        imageUrl: revalidated.image.url,
        check: {
          ...(revalidated.image.etag ? { etag: revalidated.image.etag } : {}),
          ...(revalidated.image.lastModified ? { last_modified: revalidated.image.lastModified } : {}),
          checked_at: today,
        },
        ...(effectiveDates ? { effectiveDates } : {}),
      })
      continue
    }

    // 新規 or URL 変更 → 画像を取得して SHA-256 を突合
    const blockedNew = budgetBlock()
    if (blockedNew) {
      // 新規は既存データが無いので取り込めない。翌日の実行で再試行される
      deferred.push({ link, reason: blockedNew })
      decisions.push({
        key,
        link,
        action: 'skip',
        reason: `${blockedNew}。翌日の実行で再試行します。`,
        failure: { code: 'fetch_deferred', retry: true },
        ...(effectiveDates ? { effectiveDates } : {}),
      })
      continue
    }

    // 以前に内容を理由に拒否した画像なら、条件付き GET で内容が変わっていないかだけを確かめる。
    // 変わっていなければ読み直さない（同じ理由で拒否されるだけで、Gemini の枠を毎日使う）
    const rejected = rejectedFor(link.url)
    if (rejected) {
      fetchCount += 1
      const recheck = await revalidateImage(link.rawHref, {
        sha256: rejected.sha256,
        ...(rejected.etag ? { etag: rejected.etag } : {}),
        ...(rejected.last_modified ? { lastModified: rejected.last_modified } : {}),
      })
      if (recheck.status === 'unchanged') {
        decisions.push(rejectedDecision(key, link, rejected.sha256, link.url, {
          ...(recheck.etag ? { etag: recheck.etag } : {}),
          ...(recheck.lastModified ? { last_modified: recheck.lastModified } : {}),
          checked_at: today,
        }, effectiveDates))
        continue
      }
      if (recheck.status === 'unknown') {
        warnings.push({
          level: 'warn',
          code: 'image_fetch_failed',
          message: `${recheck.reason}（${link.kind}: 「${link.normalizedLine}」）`,
          url: link.url,
        })
        decisions.push({
          key,
          link,
          action: 'skip',
          reason: recheck.reason,
          failure: { code: 'fetch_failed', retry: true },
          ...(effectiveDates ? { effectiveDates } : {}),
        })
        continue
      }
      // 内容が変わった。拒否は前の画像に対する判断なので、新しい画像として読む
      decisions.push({
        key,
        link,
        action: 'ocr',
        reason: '以前に取り込みを見送った画像が差し替わったため、読み直します。',
        image: recheck.image,
        sha256: recheck.image.sha256,
        imageUrl: recheck.image.url,
        check: {
          ...(recheck.image.etag ? { etag: recheck.image.etag } : {}),
          ...(recheck.image.lastModified ? { last_modified: recheck.image.lastModified } : {}),
          checked_at: today,
        },
        ...(effectiveDates ? { effectiveDates } : {}),
      })
      continue
    }

    fetchCount += 1
    const image = await fetchImage(link.rawHref)
    if (!image.ok) {
      warnings.push({
        level: 'warn',
        code: 'image_fetch_failed',
        message: `${image.reason}（${link.kind}: 「${link.normalizedLine}」）`,
        url: image.url,
      })
      decisions.push({
        key,
        link,
        action: 'skip',
        reason: image.reason,
        failure: { code: 'fetch_failed', retry: true },
        ...(effectiveDates ? { effectiveDates } : {}),
      })
      continue
    }

    // 取得できた回は必ず検証子と確認日を残す（次回以降の再検証の起点になる）
    const check: StateFetchCheck = {
      ...(image.etag ? { etag: image.etag } : {}),
      ...(image.lastModified ? { last_modified: image.lastModified } : {}),
      checked_at: today,
    }

    if (prev && prev.sha256 === image.sha256) {
      decisions.push({
        key,
        link,
        action: 'url_only',
        reason: '画像の内容は同一で URL だけが変わったため、OCR せず state の URL を更新します。',
        sha256: image.sha256,
        imageUrl: image.url,
        check,
        ...(effectiveDates ? { effectiveDates } : {}),
      })
      continue
    }

    decisions.push({
      key,
      link,
      action: 'ocr',
      reason: prev ? '画像が変更されたため再 OCR します。' : '新規の時刻表画像です。',
      image,
      sha256: image.sha256,
      imageUrl: image.url,
      check,
      ...(effectiveDates ? { effectiveDates } : {}),
    })
  }

  // event は対応する state のキー（旧キーを含む）を載せる。plan.ts が引き継ぎと撤去判定に使う
  for (const decision of decisions) {
    const keys = findEventStateKeys(state, decision.link)
    if (keys.length > 0) decision.stateKeys = keys
  }

  // 予算切れで見送った分は必ず顕在化させる（黙って切らない）
  if (deferred.length > 0) {
    warnings.push({
      level: 'warn',
      code: 'fetch_budget_exhausted',
      message:
        `${deferred[0]!.reason}。${deferred.length} 件のリンクを今回は確認・取得しませんでした` +
        `（対象: ${deferred.map((d) => d.link.normalizedLine).join(' / ')}）。` +
        '既存のデータはそのまま維持し、翌日の実行で再試行します。',
    })
  }

  return { decisions, warnings }
}

/** writeState 時の event プルーニング: dates が全日過去のエントリを落とす */
export function pruneEvents(state: State, today: string = todayJst()): State {
  if (!state.events) return state
  const kept: Record<string, (typeof state.events)[string]> = {}
  for (const [key, entry] of Object.entries(state.events)) {
    if (entry.dates.some((d) => !isBefore(d, today))) kept[key] = entry
  }
  return { ...state, events: kept }
}
