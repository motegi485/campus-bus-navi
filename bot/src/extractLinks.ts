/**
 * FR-2: リンク抽出（md-box スコープ・2条件 AND・トリップワイヤー・サイレント欠落警告）
 * FR-3: 分類と日付解析
 */

import * as cheerio from 'cheerio'
import type { AnyNode, Element, Text } from 'domhandler'
import { CONFIG } from './config.js'
import type { ClassifiedLink, LinkInfo, LinkKind, Season, Warning } from './types.js'
import { formatDate, isAfter, isBefore, isRealDate, parseDate, todayJst } from './time.js'
import { checkUrl } from './url.js'

const BLOCK_TAGS = new Set(['p', 'li', 'td', 'th', 'div', 'section', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6'])

/**
 * 年（任意）＋月日。年月日の間の空白を許容（2026-07 ライブの「2026年 7月  5日」形式に対応）。
 * lastIndex の共有事故を避けるため、使うたびに新しいインスタンスを作る。
 */
const dateRe = (): RegExp => /(?:(\d{4})\s*年\s*)?(\d{1,2})\s*月\s*(\d{1,2})\s*日/g
/** 波ダッシュ: U+FF5E（実測）/ U+301C / ASCII チルダ */
export const TILDE_RE = /[～〜~]/
/**
 * 曜日の括弧。`（土）` だけでなく `（月・祝）` のような複数文字も対象にする。
 * 1 文字だけを対象にしていた頃は、10/12 の行ラベルが「（月 祝）」という残骸になっていた（2026-10-03）。
 */
export const WEEKDAY_PAREN_RE = /[（(][日月火水木金土祝・\s]+[）)]/g

/**
 * 掲示の見出し記号。2026-10 からの掲載形式では「● 行事名」が独立した行になり、
 * その後に日付だけの行が続いて、最後の行にリンクが付く。
 */
const BULLET_RE = /^[●○◆◇■□]/
/**
 * 補足行の記号。8/1 形式ではリンク行の【後ろ】に「→ 8月12日 … 最終時刻」が続く。
 * 「※」の注記行も同じ扱い（日付を含んでも適用日ではない。まとめを止め、未使用の警告にもしない）
 */
const NOTE_LINE_RE = /^[→⇒※]/
/** 見出しまで遡る行数の上限（日付行の数）。これを超える掲示はまとめない */
const MAX_GROUP_LINES = 5

/**
 * 運休の注記に使う、緩い形の日付の字句（FR-2 の 7【v1.33】）。月日（「日」が抜けた「1月3（日）」や「12/28」も拾う。
 * 年は「年」か「/」で区切られたものだけ）と、月の省かれた日（「8月13日～15日」の「15日」。グループ 4）。
 * 候補を見つけること・過ぎた注記の判定・Gemini に回すかの判定にだけ使い、時刻表リンクの行の日付の読み方（dateRe）は変えない。
 * lastIndex の共有事故を避けるため、使うたびに新しいインスタンスを作る
 */
export const looseDateTokenRe = (): RegExp =>
  /(?<!\d)(?:(?:(\d{4})\s*[年/]\s*)?(\d{1,2})\s*[月/]\s*(\d{1,2})(?!\d)|(\d{1,2})\s*日)/g

/** 範囲の記号のうち波ダッシュの仲間（U+FF5E・U+301C・ASCII・U+223C「∼」）。時刻表リンクの行の TILDE_RE は変えない */
const RANGE_TILDE_CHARS = '～〜~∼'
/** 範囲の記号のうちダッシュ類（－ ― ‐ - ー — – −） */
const RANGE_DASH_CHARS = String.raw`－―‐\-ー—–−`
/** 範囲の記号のうち語（から・より・まで・乃至・迄） */
const RANGE_WORD_SOURCE = 'から|より|まで|乃至|迄'
/**
 * 範囲を表す記号（運休の注記。規則・Gemini の答えの裏付け・前の行から続く範囲の検査で同じ定義を使う。v1.33）。
 * 波ダッシュの仲間、ダッシュ類（数字・「日」・曜日の括弧の直後のものだけ。「スクールバス」の長音を数えない）、
 * から・より・まで・乃至・迄
 */
const RANGE_MARK_SOURCE = String.raw`[${RANGE_TILDE_CHARS}]|(?<=[\d日）)]\s*)[${RANGE_DASH_CHARS}]|${RANGE_WORD_SOURCE}`
/** 範囲の記号を数える・探す（g） */
export const rangeMarkRe = (): RegExp => new RegExp(RANGE_MARK_SOURCE, 'g')
/** 日付と日付の間に置かれた範囲の記号（間の文字だけを見るので、ダッシュ類も前の字を問わない。g） */
export const rangeMarkInGapRe = (): RegExp => new RegExp(`[${RANGE_TILDE_CHARS}${RANGE_DASH_CHARS}]|${RANGE_WORD_SOURCE}`, 'g')
/** 範囲の記号で終わる行（後ろの句読点・空白は除いて見る）。グループ 1 が記号 */
export const RANGE_MARK_AT_END_RE = new RegExp(`(${RANGE_MARK_SOURCE})[\\s。、，,.]*$`)
/** 範囲の記号で始まる行（前の行から記号を付けて渡した形を含む。行頭なので、ダッシュ類は前の字を問わない） */
export const RANGE_MARK_AT_START_RE = new RegExp(`^(?:[${RANGE_TILDE_CHARS}${RANGE_DASH_CHARS}]|${RANGE_WORD_SOURCE})`)
/** 列挙の区切り（読点・中黒・と・や・及び）。空白は含めない */
export const ENUMERATION_SEPARATOR_SOURCE = String.raw`[、，,・とや]|及び`
/** 列挙の区切りで終わる行（「※12月28日（月）及び」） */
const ENUMERATION_AT_END_RE = new RegExp(`(?:${ENUMERATION_SEPARATOR_SOURCE})\\s*$`)

/**
 * 前後の行から、運休の候補を自動にしない理由の印（候補の行の頭に付けて渡す。closureNotes.ts が要確認にする）。
 *   struck: 行に取り消し線（<s>・<del>・<strike>）がある / afterStruck: 直前の行に取り消し線がある /
 *   correction: 運休の候補の次の行が「→」「⇒」で始まる運休の候補（訂正の可能性。両方の行に付ける） /
 *   enumeration: 直前の行が列挙の区切りで終わる（前の行から続く列挙の可能性。行頭の「・」の箇条書きと区別するため、
 *   範囲の記号のように記号そのものは付けない）
 */
export const CLOSURE_CONTEXT_TAGS = {
  struck: '［取り消し線のある行］',
  afterStruck: '［直前の行に取り消し線］',
  correction: '［矢印で続く運休の行］',
  enumeration: '［前の行から続く列挙］',
} as const
/** 行頭が「→」「⇒」の行（訂正の矢印の検査） */
const ARROW_LINE_RE = /^[→⇒]/
/** 取り消し線の要素 */
const STRUCK_SELECTOR = 's, del, strike'

/**
 * 運休の注記の候補か（FR-2 の 7【v1.33】）。「運休」を含み、緩い形の月日（月の無い日だけの行は除く）がある行。
 * 過去の日付だけの行も候補にする（「日」の抜けで終わりの日を読めない注記が、期間の途中で候補から落ちないため）。
 * 自動で運休にするかの判定は closureNotes.ts が行う
 */
export function isClosureCandidate(normalized: string): boolean {
  if (!normalized.includes(CONFIG.closureKeyword)) return false
  return [...normalized.matchAll(looseDateTokenRe())].some((m) => m[2] !== undefined)
}

// ---------------------------------------------------------------------------
// 正規化
// ---------------------------------------------------------------------------

/** 全角数字→半角、全角空白・NBSP→半角空白、連続空白を1つに圧縮 */
export function normalizeLineText(raw: string): string {
  return raw
    .replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/[　 ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function decodeHref(href: string): string {
  try {
    return decodeURIComponent(href)
  } catch {
    return href
  }
}

function absolutize(href: string, baseUrl: string): string {
  try {
    return new URL(href, baseUrl).toString()
  } catch {
    return href
  }
}

/**
 * 画像リンクかどうかを、URL の **パス部分**の拡張子で判定する。
 *
 * URL 全体の末尾へ拡張子パターンを当てると、`timetable.jpg?v=2` や `timetable.png#x`
 * が画像として扱われない。CMS がキャッシュバスターやアンカーを付けただけで、
 * その系列を無警告で取りこぼす（`possible_missed_link` にも入らない）。
 *
 * パースできない href はパターンを文字列にそのまま当てる従来動作へ落とす
 * （相対 href や壊れたマークアップでも判定を諦めない）。
 */
function hasImageExtension(href: string, baseUrl: string): boolean {
  const decoded = decodeHref(href)
  try {
    // decode してから解釈する。全角空白などを含むファイル名があるため
    const pathname = decodeHref(new URL(href, baseUrl).pathname)
    return CONFIG.imageExtPattern.test(pathname)
  } catch {
    return CONFIG.imageExtPattern.test(decoded)
  }
}

// ---------------------------------------------------------------------------
// FR-2: 抽出
// ---------------------------------------------------------------------------

function nearestBlock($: cheerio.CheerioAPI, el: Element): Element {
  let cur: AnyNode | null = el.parent as AnyNode | null
  while (cur && cur.type === 'tag') {
    const tag = cur as Element
    if ($(tag).hasClass('md-box')) return tag // md-box まで来たら打ち切り（degenerate fallback）
    if (BLOCK_TAGS.has(tag.name)) return tag
    cur = tag.parent as AnyNode | null
  }
  return el
}

/**
 * 同一ブロック内に対象アンカーが複数ある場合、<br> でテキストを分割し
 * 当該アンカーを含むセグメントを lineText とする（将来のマークアップ変化への防御）。
 * <br> が無く分けられないときはブロック全体を使う。どのリンクも同じ日付を持つことになるので、
 * イベントどうしなら detectChanges の event_conflict で保留される（安全側）。
 *
 * 同じ href のアンカーが別の区間にもあるとき（同じ画像への 2 件目のリンク）は、このアンカーが
 * 同じ href の対象アンカーの何番目かで区間を決める（区間ごとの数は、対象外のサムネイルも含めた
 * 同じ href のアンカーで数える）。1 件目は従来どおり同じ href が最初に現れる区間になるので、
 * 取り込む行は変わらない。変わるのは重複として捨てる 2 件目以降の行だけで、以前はこれも最初の
 * 区間になり、その区間の日付がどの警告にも出なかった（2026-12-13 の監査の F068）
 */
function lineTextForAnchor(
  $: cheerio.CheerioAPI,
  block: Element,
  anchor: Element,
  matchesInBlock: number,
  isTarget: (a: Element) => boolean,
): string {
  const fullText = $(block).text()
  if (matchesInBlock <= 1) return fullText

  const inner = $(block).html() ?? ''
  const segments = inner.split(/<br\s*\/?>/i)
  if (segments.length <= 1) return fullText

  const rawHref = $(anchor).attr('href') ?? ''
  const sameHrefTargets = $(block)
    .find('a[href]')
    .toArray()
    .filter((a) => ($(a).attr('href') ?? '') === rawHref && isTarget(a))
  let remaining = Math.max(0, sameHrefTargets.indexOf(anchor))
  for (const seg of segments) {
    const $seg = cheerio.load(`<div>${seg}</div>`)
    const hits = $seg('a[href]').filter((_, a) => ($seg(a).attr('href') ?? '') === rawHref).length
    if (hits > remaining) return $seg('div').first().text()
    remaining -= hits
  }
  return fullText
}

/** 兄弟ノード 1 つを「1 行」として読む。行として扱えないノードは null */
function nodeLine($: cheerio.CheerioAPI, node: AnyNode): { text: string; hasAnchor: boolean } | null {
  if (node.type === 'text') return { text: (node as Text).data, hasAnchor: false }
  if (node.type === 'tag') {
    const el = node as Element
    return { text: $(el).text(), hasAnchor: el.name === 'a' || $(el).find('a').length > 0 }
  }
  return null
}

/** 空白だけのテキストノードとコメントは、行の区切りとして数えない（実ページの <p> 間には "\n" がある） */
function isIgnorableNode(node: AnyNode): boolean {
  if (node.type === 'comment') return true
  return node.type === 'text' && normalizeLineText((node as Text).data) === ''
}

/**
 * 複数行に分かれた掲示を 1 件にまとめる（FR-2 の 3【v1.16】）。
 *
 * 2026-10 から掲載形式が次のように変わった:
 *   <p>● 公開講座</p><p>2026年 10月 3日（土）</p><p>10月10日（土）</p><p>10月31日（土） <a>時刻表はコチラ</a></p>
 * リンクを含む <p> だけを読むと 10/31 しか取れず、10/03・10/10 の override が作られなかった。
 *
 * リンク行が見出し記号で始まらない場合だけ、直前の行を遡る。日付行は取り込んで遡り続け、
 * 見出し記号の行に着いたらそこまでを 1 件として確定する。次のどれかに当たったら【まとめない】
 * （＝リンク行だけを使う従来どおりの動作）。別の掲示の日付を取り違えるより、取りこぼして
 * possible_missed_dates で知らせる方が安全なため。
 *   - 空行 / <a> を含む行（画像リンクに限らない）/ 補足行（→・※）
 *   - 日付も見出し記号も無い行 / 日付入りの見出し記号の行 / 行数の上限超え / 兄弟の先頭
 * 8/1 形式は見出し記号がリンク行の中にあり、リンク行の前は別のリンク行か補足行なので、
 * この規則では遡りが起きない（結果は従来と同じ）。
 */
function groupWithPrecedingLines(
  $: cheerio.CheerioAPI,
  block: Element,
  ownText: string,
): { text: string; nodes: AnyNode[] } | null {
  if ($(block).hasClass('md-box')) return null // md-box 直下のアンカー。遡ると告知ボックスの外に出る
  if (BULLET_RE.test(normalizeLineText(ownText))) return null // 見出しがリンク行の中にある（従来形式）

  const lines: string[] = []
  const nodes: AnyNode[] = []
  for (let node = block.prev; node; node = node.prev) {
    if (isIgnorableNode(node)) continue
    const line = nodeLine($, node)
    if (!line || line.hasAnchor) return null
    const normalized = normalizeLineText(line.text)
    if (normalized === '' || NOTE_LINE_RE.test(normalized)) return null
    // 運休の注記の候補の行（「2026年10月3日（土） 臨時運休」など。記号の有無を問わない）は別の告知。
    // 取り込むと運休日にイベントダイヤを張る（下の日付入りの ● 行と同じ理由。v1.33）。
    // 日付の無い見出し（「● 運休と特別ダイヤのお知らせ」）では止めない（リンク行の読み方を変えない）
    if (isClosureCandidate(normalized)) return null
    if (BULLET_RE.test(normalized)) {
      // 見出しは行事名の行。日付入りの ● 行（「● 10月20日（火）は運休します」等）は
      // 別の告知とみなし、その日付を取り込まない（運休日にイベントダイヤを張る事故の防止）
      if (dateRe().test(normalized)) return null
      lines.unshift(line.text)
      nodes.unshift(node)
      return { text: [...lines, ownText].join(' '), nodes }
    }
    if (!dateRe().test(normalized)) return null
    if (lines.length >= MAX_GROUP_LINES) return null
    lines.unshift(line.text)
    nodes.unshift(node)
  }
  return null
}

/**
 * 行に書かれた今日以降の実在日（possible_missed_dates の判定に使う）。
 * 補足行（→・※）と空行は注記なので対象にしない（空配列）。
 */
function futureDatesInLine(normalized: string, today: string): string[] {
  if (normalized === '' || NOTE_LINE_RE.test(normalized)) return []
  const raws = findRawDates(normalized)
  if (raws.length === 0) return []
  const { dates } = resolveDates(raws, today)
  return dates.filter((d) => isRealDate(d) && !isBefore(d, today))
}

/**
 * md-box 内で日付を含むのに、どのリンクにも使われなかった行を探す（FR-2 の 6(c)【v1.16】）。
 *
 * 2026-10-03 の不具合は「掲載に日付は書いてあるのに Bot が読んでいない」状態で、警告が何も
 * 出ていなかった。まとめの規則に合わない掲示（見出しと日付の間に注記がある等）が来ても、
 * 黙って適用日を落とさないように、使われなかった日付行を警告にする。
 * 補足行（→・※）は注記なので対象外。
 *
 * 今日以降の日付を含む行だけを対象にする。過ぎた日付の告知（「● 8月13日～8月15日 運休」等）が
 * 掲示に残り続けると、毎日 warn になって「⚠ 要確認」メールが届き続けるため。
 * 同じブロックに対象アンカーが複数あるブロックは <br> ごとに見る（各リンクは自分の区間しか
 * 使わないので、リンクの無い区間の日付は取りこぼしの疑いがある）。
 *
 * 【v1.33】同じ走査で、運休の注記の候補（isClosureCandidate）も集める。記号（●・→・※・なし）を問わない。
 * 候補になった行は possible_missed_dates にしない（同じ行が 2 つの警告になるのを避ける。
 * 運休の注記の判定と警告は closureNotes.ts と plan.ts が行う）。
 * 直前の行（アンカーの無い行・区間。空の行は飛ばす）が範囲の記号で終わるとき（「※12月28日（月）～」の次の
 * 「1月3日（日）は運休します」）は、前の行から続く範囲の可能性があるので、その記号を候補の行の頭に付けて渡す
 * （closureNotes.ts は範囲の記号で始まる行を要確認にする）。
 * 直前の行が列挙の区切りで終わる候補・取り消し線のある候補・取り消し線の行の次の候補・運休の候補の次の「→」の候補
 * （と、その前の候補）には、CLOSURE_CONTEXT_TAGS の印を頭に付けて渡す（closureNotes.ts が要確認にする）
 */
function findUnusedDateLines(
  $: cheerio.CheerioAPI,
  usedNodes: Set<AnyNode>,
  multiAnchorBlocks: Set<AnyNode>,
  today: string,
): { unused: string[]; closureLines: string[] } {
  const unused: string[] = []
  const closureLines: string[] = []
  /**
   * 直前の行（アンカーを含む行・区間の後は null。空の行は飛ばす）。
   * struck は取り消し線があるか、closureIndex はその行が運休の候補なら closureLines の位置
   */
  let previous: { text: string; struck: boolean; closureIndex: number | null } | null = null
  const tagClosureLine = (index: number, tag: string): void => {
    const line = closureLines[index]!
    if (!Object.values(CLOSURE_CONTEXT_TAGS).some((t) => line.startsWith(t))) closureLines[index] = `${tag} ${line}`
  }
  /** text が null はアンカーを含む行。asPreviousOnly はリンクの適用日に使った行（直前の行としてだけ数える） */
  const check = (text: string | null, struck: boolean, asPreviousOnly = false): void => {
    if (text === null) {
      previous = null
      return
    }
    const normalized = normalizeLineText(text)
    if (normalized === '') return // 空の行（&nbsp;・空白・<br> だけ）は直前の行の記憶を変えない
    const before = previous
    previous = { text: normalized, struck, closureIndex: null }
    if (asPreviousOnly) return
    if (!isClosureCandidate(normalized)) {
      if (futureDatesInLine(normalized, today).length > 0) unused.push(normalized)
      return
    }
    const carried = before?.text.match(RANGE_MARK_AT_END_RE)?.[1]
    let line = carried ? `${carried} ${normalized}` : normalized
    if (struck) line = `${CLOSURE_CONTEXT_TAGS.struck} ${line}`
    else if (before?.struck) line = `${CLOSURE_CONTEXT_TAGS.afterStruck} ${line}`
    else if (ARROW_LINE_RE.test(normalized) && before?.closureIndex != null) {
      // 運休の候補の次の「→」の運休の候補は、訂正の可能性があるので両方を要確認にする
      line = `${CLOSURE_CONTEXT_TAGS.correction} ${line}`
      tagClosureLine(before.closureIndex, CLOSURE_CONTEXT_TAGS.correction)
    } else if (before && ENUMERATION_AT_END_RE.test(before.text)) line = `${CLOSURE_CONTEXT_TAGS.enumeration} ${line}`
    let index = closureLines.indexOf(line)
    if (index < 0) index = closureLines.push(line) - 1
    previous.closureIndex = index
  }

  for (const box of $(CONFIG.announceBoxSelector).toArray() as Element[]) {
    if (usedNodes.has(box)) continue // md-box 直下のアンカーで、ボックス全体を lineText に使った
    previous = null
    for (const node of box.children as AnyNode[]) {
      if (isIgnorableNode(node)) continue
      if (multiAnchorBlocks.has(node)) {
        for (const segment of ($(node as Element).html() ?? '').split(/<br\s*\/?>/i)) {
          const $seg = cheerio.load(`<div>${segment}</div>`)
          check($seg('a').length > 0 ? null : $seg('div').first().text(), $seg(STRUCK_SELECTOR).length > 0)
        }
        continue
      }
      const line = nodeLine($, node)
      if (!line || line.hasAnchor) {
        previous = null
        continue
      }
      const struck = node.type === 'tag' && ($(node as Element).is(STRUCK_SELECTOR) || $(node as Element).find(STRUCK_SELECTOR).length > 0)
      check(line.text, struck, usedNodes.has(node))
    }
  }
  return { unused, closureLines }
}

export interface ExtractResult {
  links: LinkInfo[]
  warnings: Warning[]
  /**
   * 運休の注記の候補（正規化した行。ページ上の順、重複なし。FR-2 の 7【v1.33】）。
   * アンカーを含まない行だけ。自動で全便運休にするかは closureNotes.ts が決める
   */
  closureLines: string[]
}

export function extractLinks(
  html: string,
  baseUrl: string = CONFIG.pageUrl,
  today: string = todayJst(),
): ExtractResult {
  const $ = cheerio.load(html)
  const warnings: Warning[] = []
  const links: LinkInfo[] = []
  /** 正規化 URL → 最初のリンクの lineText（同じ画像への 2 件目以降の重複排除と、その行の日付の確認に使う） */
  const seen = new Map<string, string>()
  /** 同じ画像への 2 件目以降のリンクの行で、最初の行に無い今日以降の日付を持つもの（possible_missed_dates） */
  const duplicateLinkLines: string[] = []
  /** リンクの lineText に使った行（possible_missed_dates の判定用） */
  const usedNodes = new Set<AnyNode>()
  /** 対象アンカーが複数あり、<br> 区間ごとに lineText を取ったブロック */
  const multiAnchorBlocks = new Set<AnyNode>()

  const anchors = $(`${CONFIG.announceBoxSelector} a[href]`).toArray() as Element[]

  // ブロックごとの「条件を満たすアンカー数」を先に数える（<br> 分割の要否判定に使う）
  const matchCountByBlock = new Map<Element, number>()
  const isTarget = (a: Element): boolean => {
    const rawHref = $(a).attr('href') ?? ''
    const hasImageExt = hasImageExtension(rawHref, baseUrl)
    const hasKeyword = $(a).text().includes(CONFIG.anchorKeyword)
    return hasImageExt && hasKeyword
  }
  for (const a of anchors) {
    if (!isTarget(a)) continue
    const block = nearestBlock($, a)
    matchCountByBlock.set(block, (matchCountByBlock.get(block) ?? 0) + 1)
  }

  for (const a of anchors) {
    const rawHref = $(a).attr('href') ?? ''
    if (!rawHref) continue
    const decoded = decodeHref(rawHref)
    const anchorText = $(a).text()
    const hasImageExt = hasImageExtension(rawHref, baseUrl)
    const hasKeyword = anchorText.includes(CONFIG.anchorKeyword)

    if (hasImageExt && hasKeyword) {
      const block = nearestBlock($, a)
      const matchesInBlock = matchCountByBlock.get(block) ?? 1
      const ownLineText = lineTextForAnchor($, block, a, matchesInBlock, isTarget)
      // 同じブロックに対象アンカーが複数あるときは <br> 分割だけで扱い、前の行へは遡らない
      const grouped = matchesInBlock <= 1 ? groupWithPrecedingLines($, block, ownLineText) : null
      const lineText = grouped ? grouped.text : ownLineText
      if (matchesInBlock > 1) multiAnchorBlocks.add(block)
      else usedNodes.add(block)
      for (const node of grouped?.nodes ?? []) usedNodes.add(node)
      // 正規化 URL は「絶対化 → デコード」。state との突合・重複排除・ログ表示に使う。
      // 実際のフェッチは % エンコードのままの rawHref を使う（全角空白を含むファイル名があるため）。
      const absolute = absolutize(rawHref, baseUrl)
      const url = decodeHref(absolute)
      const firstLineText = seen.get(url)
      if (firstLineText !== undefined) {
        // 同じ画像への 2 件目以降は取り込まない（重複排除）。ただし、その行にだけ書かれた今日以降の日付は
        // どのリンクの適用日にもならないので、取りこぼしとして知らせる（FR-2 の 6(c)。2026-12-13 の監査の F068）。
        // 同じブロックの同じリンク（サムネイルと文字リンク）や同じ日付の再掲は、日付が同じなので知らせない
        const firstDates = futureDatesInLine(normalizeLineText(firstLineText), today)
        const line = normalizeLineText(lineText)
        if (futureDatesInLine(line, today).some((d) => !firstDates.includes(d))) duplicateLinkLines.push(line)
        continue
      }
      seen.set(url, lineText)
      // 掲載ページの改ざん・誤リンクで許可外のホストへ取得に行かないよう、候補の時点で弾く
      const allowed = checkUrl(absolute, CONFIG.allowedImageHostSuffixes)
      if (!allowed.ok) {
        warnings.push({
          level: 'warn',
          code: 'link_host_not_allowed',
          message: `時刻表リンクの取得先が許可されていないため取り込みません（${allowed.reason}）。`,
          url,
        })
        continue
      }
      links.push({
        url,
        rawHref: absolute,
        anchorText: normalizeLineText(anchorText),
        lineText,
        ...(grouped ? { ownLineText } : {}),
      })
      continue
    }

    // FR-2 の 6(a): 画像リンクだが『時刻表』文言が無く、行に日付がある → 取りこぼしの疑い
    if (hasImageExt && !hasKeyword) {
      const block = nearestBlock($, a)
      const line = normalizeLineText($(block).text())
      if (dateRe().test(line)) {
        warnings.push({
          level: 'warn',
          code: 'possible_missed_link',
          message: `『${CONFIG.anchorKeyword}』を含まない画像リンクの行に日付があります。リンク文言の変更で取りこぼしている可能性があります: 「${line}」`,
          url: absolutize(decoded, baseUrl),
        })
      }
    }
  }

  // FR-2 の 6(c): 日付が書いてあるのに、どのリンクにも使われなかった行（運休の注記の候補は除く。v1.33）
  const scanned = findUnusedDateLines($, usedNodes, multiAnchorBlocks, today)
  for (const line of [...duplicateLinkLines, ...scanned.unused]) {
    warnings.push({
      level: 'warn',
      code: 'possible_missed_dates',
      message:
        `掲載ページに日付の行がありますが、どの時刻表リンクの適用日にも使われませんでした: 「${line}」。` +
        '掲載形式の変化で適用日を取りこぼしている可能性があります（その日は時刻表が切り替わりません）。',
    })
  }

  // FR-2 の 5: トリップワイヤー
  if (links.length === 0) {
    // ここまでに集めた警告は、例外で捨てられる。原因の手がかりになる 2 種類だけ、件数を例外の文に残す。
    // 入れるのは件数と設定値だけ（掲載ページ由来の文字列は入れない。実行ログに 1 行で出すため）
    const count = (code: string) => warnings.filter((w) => w.code === code).length
    const notAllowed = count('link_host_not_allowed')
    const missed = count('possible_missed_link')
    throw new Error(
      'ページ取得は成功しましたが時刻表リンクが1件も抽出できませんでした。' +
        (notAllowed > 0
          ? `取得先が許可されていないため外した時刻表リンクが ${notAllowed} 件あります（allowedImageHostSuffixes と掲載ページのリンク先を確認してください）。`
          : '') +
        (missed > 0
          ? `『${CONFIG.anchorKeyword}』を含まない、日付のある行の画像リンクが ${missed} 件あります（リンク文言の変更の可能性）。`
          : '') +
        `ページ構造変更の可能性があります。セレクタ（${CONFIG.announceBoxSelector}）と抽出条件を確認してください。`,
    )
  }

  return { links, warnings, closureLines: scanned.closureLines }
}

// ---------------------------------------------------------------------------
// FR-3: 日付解析
// ---------------------------------------------------------------------------

export interface RawDate {
  year?: number
  month: number
  day: number
}

/** findDateMatches の 1 件。日付の直後の曜日の括弧と、行の中の位置も持つ */
export interface RawDateMatch extends RawDate {
  /**
   * 直後の曜日の括弧の中の曜日の字（「（月・祝）」なら「月」）。括弧が無い・曜日の字が無い（「（祝）」）ときは undefined。
   * 曜日の字が 2 つ以上ある（「（土・日）」）ときはつなげた文字列（「土日」）になり、どの曜日とも一致しない
   */
  weekday?: string
  /** 日付（と直後の曜日の括弧）が行の中で占める範囲 */
  index: number
  length: number
}

/** 曜日の括弧の中の曜日の字（「（月・祝）」→「月」、「（土・日）」→「土日」、「（祝）」→ undefined） */
export function weekdayInParen(paren: string): string | undefined {
  const chars = paren.match(/[日月火水木金土]/g)
  return chars ? chars.join('') : undefined
}

/** findRawDates と同じ日付の読み方（dateRe）で、直後の曜日の括弧と位置も返す（運休の注記の判定用。v1.33） */
export function findDateMatches(normalized: string): RawDateMatch[] {
  const re = new RegExp(`${dateRe().source}(?:\\s*([（(][日月火水木金土祝・\\s]+[）)]))?`, 'g')
  const out: RawDateMatch[] = []
  let m: RegExpExecArray | null
  while ((m = re.exec(normalized)) !== null) {
    const weekday = m[4] ? weekdayInParen(m[4]) : undefined
    out.push({
      ...(m[1] ? { year: Number(m[1]) } : {}),
      month: Number(m[2]),
      day: Number(m[3]),
      ...(weekday ? { weekday } : {}),
      index: m.index,
      length: m[0].length,
    })
  }
  return out
}

export function findRawDates(normalized: string): RawDate[] {
  const out: RawDate[] = []
  const re = dateRe()
  let m: RegExpExecArray | null
  while ((m = re.exec(normalized)) !== null) {
    out.push({
      year: m[1] ? Number(m[1]) : undefined,
      month: Number(m[2]),
      day: Number(m[3]),
    })
  }
  return out
}

/**
 * 年の補完（FR-3 補助規則）。
 * - 先頭の日付: 年が無ければ現在 JST 年を補い、today-180日 より過去なら +1 年 →【年推定】フラグ
 * - 2つ目以降 : 年が無ければ先頭と同年。それでも先頭より前なら +1 年
 *               （これは規則で一意に決まるので推定フラグは立てない）
 * earliest を渡すと、先頭の日付は「earliest の年。earliest より前なら +1 年」にする（運休の注記。v1.33。
 * 年の書かれていない年またぎの注記が 1/1 に翌年へ外れないよう、今日 − 183 日（eventMaxDaysAhead）を渡す）。
 * 渡さなければ従来どおり（時刻表リンクの行の読み方は変えない）
 */
export function resolveDates(
  raws: RawDate[],
  today: string = todayJst(),
  earliest?: string,
): { dates: string[]; yearGuessed: boolean } {
  const dates: string[] = []
  let yearGuessed = false
  const threshold = earliest ? parseDate(earliest) : parseDate(today).subtract(180, 'day')

  raws.forEach((raw, i) => {
    if (raw.year !== undefined) {
      dates.push(formatDate(raw.year, raw.month, raw.day))
      return
    }
    if (i === 0 || dates.length === 0) {
      yearGuessed = true
      let year = (earliest ? threshold : parseDate(today)).year()
      let candidate = formatDate(year, raw.month, raw.day)
      if (parseDate(candidate).isBefore(threshold, 'day')) {
        year += 1
        candidate = formatDate(year, raw.month, raw.day)
      }
      dates.push(candidate)
      return
    }
    const base = dates[0]!
    let year = parseDate(base).year()
    let candidate = formatDate(year, raw.month, raw.day)
    if (isBefore(candidate, base)) {
      year += 1
      candidate = formatDate(year, raw.month, raw.day)
    }
    dates.push(candidate)
  })

  return { dates, yearGuessed }
}

// ---------------------------------------------------------------------------
// FR-3: 分類
// ---------------------------------------------------------------------------

function matchVacation(normalized: string): { matched: string } | null {
  for (const re of CONFIG.vacationPatterns) {
    const m = normalized.match(re)
    if (m) return { matched: m[0] }
  }
  return null
}

function detectSeason(matched: string, normalized: string): Season | undefined {
  for (const source of [matched, normalized]) {
    for (const [kanji, season] of Object.entries(CONFIG.seasonMap)) {
      if (source.includes(kanji)) return season
    }
  }
  return undefined
}

/** イベント行の見出しラベルを取り出す（レポート表示・OCR ラベル欠損時のフォールバック） */
export function extractEventLabel(normalized: string, anchorText: string): string {
  let s = normalized.replace(dateRe(), ' ')
  s = s.replace(WEEKDAY_PAREN_RE, ' ')
  if (anchorText) s = s.split(anchorText).join(' ')
  s = s.replace(/時刻表はコチラ/g, ' ')
  s = s.replace(/[●○◆■□▲△▼▽・→⇒※【】[\]「」『』｜|／/＝=～〜~,、。:：]/g, ' ')
  return s.replace(/\s+/g, ' ').trim()
}

export function classifyLink(link: LinkInfo, today: string = todayJst()): ClassifiedLink {
  const normalizedLine = normalizeLineText(link.lineText)
  const base = { ...link, normalizedLine }
  const raws = findRawDates(normalizedLine)
  const hasTilde = TILDE_RE.test(normalizedLine)
  const vac = matchVacation(normalizedLine)

  /**
   * needs_review でも【期間の両端が読めているときは start/end を残す】。
   * plan.ts がこれを見て、その期間を特別ダイヤ（timetable_special）で塗り潰す。
   * 読めない掲示の期間に通常ダイヤの時刻を出し続けないためのフェイルセーフ。
   */
  const reviewed = (reason: string, range?: { start?: string; end?: string }): ClassifiedLink => ({
    ...base,
    kind: 'needs_review' as LinkKind,
    reason,
    ...(range?.start ? { start: range.start } : {}),
    ...(range?.end ? { end: range.end } : {}),
  })

  /**
   * 日付そのものが破綻している掲示は、期間を残さず needs_review にする。
   *
   * `parseDate` は strict ではないので `2月30日` は `3月2日` へ黙って正規化される。
   * そのまま通すと「読めたつもりで別の日に override を張る」ことになるため、ここで止める。
   * 期間（start/end）も残さない ＝ 特別ダイヤの塗り潰しもしない。日付が読めていない以上、
   * どの期間に適用すべきかを決められないためである。
   */
  if (raws.length > 0) {
    const resolvedAll = resolveDates(raws, today)
    const invalid = resolvedAll.dates.filter((d) => !isRealDate(d))
    if (invalid.length > 0) {
      return reviewed(`実在しない日付が含まれるため取り込みません（${invalid.join(', ')}）: 「${normalizedLine}」`)
    }
    if (hasTilde && resolvedAll.dates.length >= 2 && isAfter(resolvedAll.dates[0]!, resolvedAll.dates[1]!)) {
      return reviewed(
        `期間の開始日が終了日より後になっています（${resolvedAll.dates[0]}〜${resolvedAll.dates[1]}）。` +
          `日付の誤読の可能性があるため取り込みません: 「${normalizedLine}」`,
      )
    }
  }

  // 優先1: 長期休暇
  if (vac) {
    if (raws.length === 0) {
      return reviewed(`長期休暇の告知と判定しましたが日付が読み取れません: 「${normalizedLine}」`)
    }
    const season = detectSeason(vac.matched, normalizedLine)
    if (!season) {
      const { dates } = resolveDates(raws.slice(0, 2), today)
      return reviewed(`長期休暇の告知ですが季節（春/夏/冬）が特定できません: 「${normalizedLine}」`, {
        start: dates[0],
        end: dates[1],
      })
    }
    const { dates, yearGuessed } = resolveDates(raws.slice(0, 2), today)
    return {
      ...base,
      kind: 'vacation',
      season,
      start: dates[0],
      end: dates[1],
      yearGuessed,
    }
  }

  // 優先2: イベント（日付が1つ以上あり `～` を含まない）
  if (raws.length >= 1 && !hasTilde) {
    const { dates, yearGuessed } = resolveDates(raws, today)
    // 適用日の件数・距離の上限。誤読や改ざんされた掲示で大量のファイルと override を作らない。
    // reviewed() に期間を渡さない ＝ 特別ダイヤも張らない（special_range_too_long と同じ方針）
    const unique = [...new Set(dates)]
    if (unique.length > CONFIG.eventMaxDatesPerLink) {
      return reviewed(
        `イベントの適用日が ${unique.length} 件あり、上限（${CONFIG.eventMaxDatesPerLink} 件）を超えるため取り込みません。` +
          `日付の誤読の可能性があります: 「${normalizedLine}」`,
      )
    }
    const limit = parseDate(today).add(CONFIG.eventMaxDaysAhead, 'day')
    const far = unique.filter((d) => parseDate(d).isAfter(limit, 'day'))
    if (far.length > 0) {
      return reviewed(
        `イベントの適用日 ${far.join(', ')} が今日から ${CONFIG.eventMaxDaysAhead} 日より先のため取り込みません。` +
          `日付の誤読の可能性があります（正しければ、その日が近づいた実行で取り込みます）: 「${normalizedLine}」`,
      )
    }
    return {
      ...base,
      kind: 'event',
      dates,
      label: extractEventLabel(normalizedLine, link.anchorText),
      yearGuessed,
    }
  }

  // 優先3: 通常ダイヤ（日付がちょうど1つ ＋ `～` あり）
  if (raws.length === 1 && hasTilde) {
    const { dates, yearGuessed } = resolveDates(raws, today)
    return { ...base, kind: 'regular', start: dates[0], yearGuessed }
  }

  // 日付が2つ以上 ＋ `～` あり だが休暇語彙に不一致 → 通常ダイヤを期間ダイヤで上書きする事故を防ぐ
  if (raws.length >= 2 && hasTilde) {
    const { dates } = resolveDates(raws.slice(0, 2), today)
    return reviewed(
      '期間指定（日付2つ＋波ダッシュ）ですが長期休暇の語彙に一致しません。' +
        `通常ダイヤの誤上書きを避けるため取り込みません: 「${normalizedLine}」`,
      { start: dates[0], end: dates[1] },
    )
  }

  return reviewed(`分類不能の時刻表リンクです: 「${normalizedLine}」`)
}

export function classifyLinks(links: LinkInfo[], today: string = todayJst()): ClassifiedLink[] {
  return links.map((l) => {
    const classified = classifyLink(l, today)
    if (l.ownLineText === undefined) return classified
    // 前の行とまとめた掲示は、リンク行だけで分類した場合の種別も残す。見出しの語（例「冬季休業を除く」）を
    // 巻き込んで種別が変わっていないかを detectChanges が確かめる（grouping_changed_kind）
    const ungrouped = classifyLink({ ...l, lineText: l.ownLineText }, today)
    return { ...classified, ungroupedKind: ungrouped.kind }
  })
}
