import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  extractLinks,
  classifyLinks,
  classifyLink,
  normalizeLineText,
  findRawDates,
  resolveDates,
  extractEventLabel,
} from '../src/extractLinks.js'
import { judgeClosureLines } from '../src/closureNotes.js'
import { isRealDate } from '../src/time.js'
import { CONFIG } from '../src/config.js'
import type { LinkInfo } from '../src/types.js'

const FIXTURES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures')
const readFixture = (name: string) => readFileSync(path.join(FIXTURES, name), 'utf-8')

/** テストの決定性のため today を固定する */
const TODAY = '2026-08-01'

function link(lineText: string, anchorText = '時刻表はコチラ'): LinkInfo {
  return { url: 'https://example.com/x.jpg', rawHref: 'https://example.com/x.jpg', anchorText, lineText }
}

// ---------------------------------------------------------------------------
// テスト1: 凍結スナップショット（regular + event×2）
// ---------------------------------------------------------------------------

describe('テスト1: extractLinks(page_snapshot.html)', () => {
  const html = readFixture('page_snapshot.html')

  it('時刻表リンクを3件だけ抽出する（乗り場写真・キャンパスマップ・学生課ボタンを拾わない）', () => {
    const { links } = extractLinks(html)
    expect(links).toHaveLength(3)
    expect(links.map((l) => l.url)).toEqual([
      'https://www.fukuyama-u.ac.jp/wp-content/uploads/2026/04/R8スクールバス時刻表.jpg',
      'https://www.fukuyama-u.ac.jp/wp-content/uploads/2026/05/0614　簿記-724x1024.jpg',
      'https://www.fukuyama-u.ac.jp/wp-content/uploads/2026/05/0620　オープンキャンパス-724x1024.jpg',
    ])
    // 除外されるべきもの
    const joined = links.map((l) => l.url).join('\n')
    expect(joined).not.toContain('busstop_matsunagastation')
    expect(joined).not.toContain('キャンパスマップ')
  })

  it('href は % エンコードのまま保持し、フェッチ用 rawHref とデコード済み url を両方持つ', () => {
    const { links } = extractLinks(html)
    expect(links[1]!.rawHref).toContain('%E7%B0%BF%E8%A8%98')
    expect(links[1]!.url).toContain('簿記')
  })

  it('regular / event×2 に分類され、日付とラベルが取れる', () => {
    const { links } = extractLinks(html)
    const classified = classifyLinks(links, TODAY)

    expect(classified.map((c) => c.kind)).toEqual(['regular', 'event', 'event'])
    expect(classified[0]!.start).toBe('2026-04-04')
    expect(classified[1]!.dates).toEqual(['2026-06-14'])
    expect(classified[1]!.label).toBe('日商簿記検定試験日')
    expect(classified[2]!.dates).toEqual(['2026-06-20'])
    expect(classified[2]!.label).toBe('オープンキャンパス')
    expect(classified.every((c) => c.yearGuessed !== true)).toBe(true)
  })

  it('サイレント欠落警告を誤発火させない（乗り場写真・キャンパスマップの行に日付が無い）', () => {
    // today は掲示の全日付（4/4・6/14・6/20）より前にする。過去日フィルタで偶然 0 件になるのではなく、
    // 日付行がすべてリンクに使われていることを確かめるため
    const { warnings } = extractLinks(html, undefined, '2026-04-01')
    expect(warnings).toHaveLength(0)
  })
})

// ---------------------------------------------------------------------------
// 追加: 2026-08-01 のライブ凍結スナップショット（regular + お盆 + 夏季休業 + event）
// ---------------------------------------------------------------------------

describe('追加: extractLinks(page_snapshot_20260801.html) — 実ライブの4リンク', () => {
  const html = readFixture('page_snapshot_20260801.html')

  it('4件抽出し、regular / needs_review / vacation / event に分類される', () => {
    const { links } = extractLinks(html)
    expect(links).toHaveLength(4)
    const c = classifyLinks(links, TODAY)
    expect(c.map((x) => x.kind)).toEqual(['regular', 'needs_review', 'vacation', 'event'])
  })

  it('通常ダイヤ行「通常授業日／休業日」を休暇と誤判定しない', () => {
    const c = classifyLinks(extractLinks(html).links, TODAY)
    expect(c[0]!.kind).toBe('regular')
    expect(c[0]!.start).toBe('2026-04-04')
  })

  it('お盆特別ダイヤ（日付2つ＋波ダッシュ・休暇語彙なし）は needs_review になる', () => {
    const c = classifyLinks(extractLinks(html).links, TODAY)
    expect(c[1]!.kind).toBe('needs_review')
    expect(c[1]!.reason).toContain('長期休暇の語彙に一致しません')
    // 時刻は取り込まないが、期間は残す（特別ダイヤの適用先になる）
    expect(c[1]!.start).toBe('2026-08-08')
    expect(c[1]!.end).toBe('2026-08-16')
  })

  it('「夏季休業」を vacation(summer) として期間つきで取り込む', () => {
    const c = classifyLinks(extractLinks(html).links, TODAY)
    expect(c[2]!.kind).toBe('vacation')
    expect(c[2]!.season).toBe('summer')
    expect(c[2]!.start).toBe('2026-08-17')
    expect(c[2]!.end).toBe('2026-09-23')
    // 2つ目の日付の年補完は規則で一意なので「年推定」フラグは立てない
    expect(c[2]!.yearGuessed).toBe(false)
  })

  it('オープンキャンパスを単日イベントとして取り込む', () => {
    const c = classifyLinks(extractLinks(html).links, TODAY)
    expect(c[3]!.kind).toBe('event')
    expect(c[3]!.dates).toEqual(['2026-08-23'])
    expect(c[3]!.label).toBe('オープンキャンパス')
  })

  // v1.16 の複数行まとめ・possible_missed_dates を足しても、旧形式（見出しがリンク行の中・→ 補足行）では警告が増えない
  it('警告を出さない（possible_missed_dates を誤発火させない）', () => {
    // スナップショット取得日に固定（8/8・8/17・8/23 は今日以降として判定対象になる）
    const { warnings } = extractLinks(html, undefined, TODAY)
    expect(warnings).toHaveLength(0)
  })
})

// ---------------------------------------------------------------------------
// 追加: 旧スナップショットは複数行まとめの影響を受けない（v1.16 の回帰防止）
// ---------------------------------------------------------------------------

describe('追加: 旧スナップショットでは前の行とまとめない', () => {
  // まとめが起きると ownLineText が入り、lineText が前の行を含むようになる。
  // 旧 2 形式では lineText がリンクを含む <p> だけ（従来どおり）であることを守る
  for (const name of ['page_snapshot.html', 'page_snapshot_20260801.html']) {
    it(`${name}: どのリンクも ownLineText / ungroupedKind を持たない`, () => {
      const { links } = extractLinks(readFixture(name))
      expect(links.every((l) => l.ownLineText === undefined)).toBe(true)
      const c = classifyLinks(links, TODAY)
      expect(c.every((x) => x.ungroupedKind === undefined)).toBe(true)
    })
  }

  it('page_snapshot_20260801.html: lineText はリンクを含む行だけ（前のリンク行を巻き込まない）', () => {
    const { links } = extractLinks(readFixture('page_snapshot_20260801.html'))
    expect(links.map((l) => normalizeLineText(l.lineText))).toEqual([
      '● 2026年 4月 4日（土）～ 通常授業日／休業日 時刻表はコチラ',
      '● 2026年 8月 8日（土）～ 8月16日（日） 時刻表はコチラ',
      '● 2026年 8月 17日（月）～ 9月23日（水） 夏季休業 時刻表はコチラ',
      '● 2026年 8月 23日（日） オープンキャンパス 時刻表はコチラ',
    ])
  })
})

// ---------------------------------------------------------------------------
// 追加: 2026-10-03 のライブ凍結スナップショット（見出し／日付行／リンク行が別の <p>）
// ---------------------------------------------------------------------------

describe('追加: extractLinks(page_snapshot_20261003.html) — 複数行に分かれた掲示', () => {
  const html = readFixture('page_snapshot_20261003.html')
  /** このスナップショットを取得した日 */
  const TODAY_1003 = '2026-10-03'

  // 2026-10-03 の不具合（10/03・10/10・10/11・10/17 の欠落、10/16 のラベル欠落）を再発させない
  it('6 リンクを抽出し、種別・日付・ラベル・年推定・まとめ前の種別が期待どおり', () => {
    const { links } = extractLinks(html)
    const c = classifyLinks(links, TODAY_1003)
    expect(c.map((x) => x.url)).toEqual([
      'https://www.fukuyama-u.ac.jp/wp-content/uploads/2026/09/20260924.jpg',
      'https://www.fukuyama-u.ac.jp/wp-content/uploads/2026/09/公開講座-1-724x1024.jpg',
      'https://www.fukuyama-u.ac.jp/wp-content/uploads/2026/10/2026-1011.1012-1024x709.jpg',
      'https://www.fukuyama-u.ac.jp/wp-content/uploads/2026/10/2026-1016-724x1024.jpg',
      'https://www.fukuyama-u.ac.jp/wp-content/uploads/2026/10/2026-1017.1018-724x1024.jpg',
      'https://www.fukuyama-u.ac.jp/wp-content/uploads/2026/10/2026-1019-724x1024.jpg',
    ])
    expect(c.map((x) => x.kind)).toEqual(['regular', 'event', 'event', 'event', 'event', 'event'])
    // 見出し・日付行の連結で種別が変わっていない（grouping_changed_kind を出さない前提）
    expect(c.map((x) => x.ungroupedKind)).toEqual(['regular', 'event', 'event', 'event', 'event', 'event'])

    expect(c[0]!.start).toBe('2026-09-24')

    expect(c[1]!.dates).toEqual(['2026-10-03', '2026-10-10', '2026-10-31'])
    expect(c[1]!.label).toBe('公開講座')

    expect(c[2]!.dates).toEqual(['2026-10-11', '2026-10-12'])

    expect(c[3]!.dates).toEqual(['2026-10-16'])
    expect(c[3]!.label).toBe('令和8年度後期学長杯争奪競技大会 第52回福山大学三蔵祭 準備日')

    expect(c[4]!.dates).toEqual(['2026-10-17', '2026-10-18'])
    expect(c[4]!.label).toBe('第52回福山大学三蔵祭')

    expect(c[5]!.dates).toEqual(['2026-10-19'])
    expect(c[5]!.label).toBe('第52回福山大学三蔵祭 片付け日')

    // 年は見出し直後の日付行に書いてあるので、まとめれば推定にならない
    expect(c.map((x) => x.yearGuessed)).toEqual([false, false, false, false, false, false])
  })

  it('全リンクが前の行とまとめられ、ownLineText にリンク行だけのテキストが残る', () => {
    const { links } = extractLinks(html)
    expect(links.every((l) => l.ownLineText !== undefined)).toBe(true)
    expect(normalizeLineText(links[1]!.ownLineText!)).toBe('10月31日（土） 時刻表はコチラ')
  })

  it('警告を出さない（日付行はすべてどれかのリンクに使われている）', () => {
    const { warnings } = extractLinks(html, undefined, TODAY_1003)
    expect(warnings).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// 追加: 運休の注記の候補（FR-2 の 7【v1.33】）
// ---------------------------------------------------------------------------

describe('追加: 運休の注記の候補（closureCandidates）', () => {
  const lines = (candidates: { line: string }[]) => candidates.map((c) => c.line)

  it('page_snapshot_20261220.html: 年末年始の ※ 行（「1月3（日）」の「日」が抜けた実物）を候補にし、リンクと警告は変えない', () => {
    const today = '2026-12-20'
    const { links, warnings, closureCandidates } = extractLinks(readFixture('page_snapshot_20261220.html'), undefined, today)
    // 同じブロックのほかの行は、題・時刻表リンクの行・リンクにまとめた見出しの行だけ（空の段落は数えない）
    expect(closureCandidates).toEqual([
      {
        line: '※年末年始 2026年12月28日（月）～2027年1月3（日）は運休します。',
        others: [
          { text: '無料スクールバス運行アナウンス' },
          { text: '● 後期授業期間', timetableLink: true },
          { text: '2026年 9月24日（木）～ 時刻表はコチラ', timetableLink: true },
          { text: '● 冬季休業', timetableLink: true },
          { text: '2026年12月22日（火）～12月27日（日） 時刻表はコチラ', timetableLink: true },
        ],
      },
    ])
    expect(judgeClosureLines(closureCandidates, today)).toEqual([expect.objectContaining({ status: 'confirmed' })])
    const c = classifyLinks(links, today)
    expect(c.map((x) => `${x.kind}:${x.start}:${x.end ?? ''}`)).toEqual([
      'regular:2026-09-24:',
      'vacation:2026-12-22:2026-12-27',
    ])
    expect(warnings).toEqual([])
  })

  it.each([
    ['page_snapshot.html', '2026-04-01', []],
    ['page_snapshot_20260801.html', TODAY, ['→ 2026年 8月13日（木）～ 8月15日（土） 運休']],
    ['page_snapshot_20261003.html', '2026-10-03', []],
  ])('%s: 運休の行だけが候補になり、警告は増えない', (name, today, expected) => {
    const { warnings, closureCandidates } = extractLinks(readFixture(name), undefined, today)
    expect(lines(closureCandidates)).toEqual(expected)
    expect(warnings).toEqual([])
  })

  it('お盆の実例（同じブロックに「→ 8月12日…最終時刻」「→ 8月16日…始発時刻」の行）は、8/13〜15 に確定するまま', () => {
    const { closureCandidates } = extractLinks(readFixture('page_snapshot_20260801.html'), undefined, TODAY)
    expect(closureCandidates).toEqual([
      {
        line: '→ 2026年 8月13日（木）～ 8月15日（土） 運休',
        others: [
          { text: '無料スクールバス運行アナウンス' },
          { text: '【 令和8年度 前期 スクールバス時刻表 】' },
          { text: '● 2026年 4月 4日（土）～ 通常授業日／休業日 時刻表はコチラ', timetableLink: true },
          { text: '● 2026年 8月 8日（土）～ 8月16日（日） 時刻表はコチラ', timetableLink: true },
          { text: '→ 2026年 8月12日（水） 大学発10：00 最終時刻' },
          { text: '→ 2026年 8月16日（日） 大学発17：00 始発時刻' },
          { text: '● 2026年 8月 17日（月）～ 9月23日（水） 夏季休業 時刻表はコチラ', timetableLink: true },
          { text: '● 2026年 8月 23日（日） オープンキャンパス 時刻表はコチラ', timetableLink: true },
        ],
      },
    ])
    expect(judgeClosureLines(closureCandidates, TODAY)).toEqual([
      expect.objectContaining({ status: 'confirmed', dates: ['2026-08-13', '2026-08-14', '2026-08-15'] }),
    ])
  })

  it('運休の行（記号なし）でまとめを止め、運休日をイベントの適用日に取り込まない', () => {
    const html = box(`<p>● 公開講座</p><p>2026年10月3日（土） 臨時運休</p><p>10月10日（土） ${anchor('a')}</p>`)
    const { links, closureCandidates } = extractLinks(html, undefined, TODAY_OCT)
    expect(links[0]!.ownLineText).toBeUndefined()
    expect(classifyLinks(links, TODAY_OCT)[0]!.dates).toEqual(['2026-10-10'])
    // 直前の「● 公開講座」は問題なしとする形でないので、要確認にする
    expect(lines(closureCandidates)).toEqual(['2026年10月3日（土） 臨時運休'])
    expect(judgeClosureLines(closureCandidates, TODAY_OCT)[0]).toMatchObject({
      status: 'unconfirmed',
      reason: expect.stringContaining('同じブロックの行が、問題なしとする形'),
    })
  })

  it('リンクのある行・日付の無い運休の行は候補にしない', () => {
    const html = box(`<p>● 2026年10月10日（土） 運休日の時刻表 ${anchor('a')}</p><p>台風の際は運休することがあります</p>`)
    expect(extractLinks(html, undefined, TODAY_OCT).closureCandidates).toEqual([])
  })

  it('対象アンカーが複数ある <p> では、リンクの無い <br> 区間の運休の行を候補にし、ほかの区間を時刻表リンクの行として持たせる', () => {
    const html = box(`<p>10月10日（土） ${anchor('a')}<br>※ 10月17日（土）は運休<br>10月31日（土） ${anchor('b')}</p>`)
    const { closureCandidates } = extractLinks(html, undefined, TODAY_OCT)
    expect(closureCandidates).toEqual([
      {
        line: '※ 10月17日（土）は運休',
        others: [
          { text: '10月10日（土） 時刻表はコチラ', timetableLink: true },
          { text: '10月31日（土） 時刻表はコチラ', timetableLink: true },
        ],
      },
    ])
    expect(judgeClosureLines(closureCandidates, TODAY_OCT)).toEqual([expect.objectContaining({ status: 'confirmed' })])
  })

  /** リンクの行の後ろに inner を置き、候補を判定する */
  const judgeAfterLink = (inner: string, today = '2026-12-20') => {
    const { closureCandidates, warnings } = extractLinks(box(`<p>2026年9月24日（木）～ ${anchor('a')}</p>${inner}`), undefined, today)
    return { closureCandidates, warnings, notes: judgeClosureLines(closureCandidates, today) }
  }

  it('ほかの行が時刻表リンクの行だけなら、形だけで判定する（行の文に印を付けない）', () => {
    const { closureCandidates, notes } = judgeAfterLink('<p>● 12月28日（月）は運休します</p><p>&nbsp;</p>')
    expect(lines(closureCandidates)).toEqual(['● 12月28日（月）は運休します'])
    expect(closureCandidates[0]!.others).toEqual([{ text: '2026年9月24日（木）～ 時刻表はコチラ', timetableLink: true }])
    expect(notes).toEqual([expect.objectContaining({ status: 'confirmed', dates: ['2026-12-28'] })])
  })

  // 注記が <p> 2 つに分かれる（空の段落を挟む場合を含む）と、後ろの 1 日だけが確定していた
  it.each([
    ['波ダッシュ', '<p>※12月28日（月）～</p>'],
    ['から', '<p>※12月28日（月）から</p>'],
    ['ダッシュ', '<p>※12月28日（月）－</p>'],
    ['及び', '<p>※12月28日（月）及び</p>'],
    ['読点', '<p>※12月28日（月）、</p>'],
    ['中黒', '<p>※12月28日（月）・</p>'],
    ['と', '<p>※12月28日（月）と</p>'],
    ['&nbsp; の段落を挟む', '<p>※12月28日（月）～</p><p>&nbsp;</p>'],
    ['空白だけの段落を挟む', '<p>※12月28日（月）～</p><p> </p>'],
    ['<br> だけの段落を挟む', '<p>※12月28日（月）～</p><p><br></p>'],
    ['空の段落を 2 つ挟む', '<p>※12月28日（月）～</p><p>&nbsp;</p><p>&nbsp;</p>'],
  ])('直前の行が範囲の記号・列挙の区切りで終わる（%s）候補は要確認', (_name, previous) => {
    const { closureCandidates, warnings, notes } = judgeAfterLink(`${previous}<p>1月3日（日）は運休します</p>`)
    expect(lines(closureCandidates)).toEqual(['1月3日（日）は運休します'])
    expect(warnings).toEqual([])
    expect(notes[0]).toMatchObject({ status: 'unconfirmed', reason: expect.stringContaining('同じブロックの行') })
  })

  // 訂正の矢印・取り消し線の行が、両方とも規則で確定していた
  it('運休の候補の次の「→」の運休の候補は、両方を要確認にする（訂正の可能性）', () => {
    const { notes } = judgeAfterLink('<p>● 12月28日（月）は運休します</p><p>&nbsp;</p><p>→ 12月29日（火）は運休します</p>')
    expect(notes.map((n) => n.status)).toEqual(['unconfirmed', 'unconfirmed'])
    expect(notes.every((n) => n.reason!.includes('どちらかが「→」で始まります'))).toBe(true)
  })

  it('運休の候補が 2 つ続いても「→」が無く、どちらも許可の形なら、それぞれ確定する', () => {
    const { notes } = judgeAfterLink('<p>12月28日（月）は運休します</p><p>12月29日（火）は運休します</p>')
    expect(notes.map((n) => [n.status, n.dates])).toEqual([
      ['confirmed', ['2026-12-28']],
      ['confirmed', ['2026-12-29']],
    ])
  })

  // 2026-12-21 の見直しで見つかった穴: 次の行の「→」・見出し記号の行、前後の運休の行・リンクの行の中身を見ていなかった
  it.each([
    ['変更', '<p>→12月29日（火）に変更しました</p>'],
    ['訂正', '<p>⇒ 訂正: 12月29日（火）</p>'],
    ['取り消し（日付なし）', '<p>→ 取り消しました</p>'],
    ['延期', '<p>&nbsp;</p><p>→ 1月4日（月）に延期</p>'],
    ['通常どおり運行（訂正の語なし）', '<p>→ 12月28日（月）は通常どおり運行します</p>'],
    ['平常ダイヤで運行', '<p>→ 2026年12月28日（月）～1月3日（日）も平常ダイヤで運行</p>'],
    ['運行を再開', '<p>→ 12月28日（月）の運行を再開します</p>'],
    ['別の路線だけ運行', '<p>→ 12月28日（月）は松永線のみ運行</p>'],
    ['日付の無い ● の取りやめ', '<p>● 上記の運休は取りやめになりました</p>'],
    ['日付の無い ■ の中止', '<p>■ 運休を中止し、通常ダイヤで運行します</p>'],
    ['日付の無い ● 見出し', '<p>● 後期授業期間</p>'],
    ['リンク（時刻表でない）を含む取りやめ', '<p>※上記の運休は取りやめました（<a href="https://www.fukuyama-u.ac.jp/news.html">お知らせ</a>）</p>'],
    ['運休の取り消しの行（許可の形でない）', '<p>※上記12月28日の運休は取り消します</p>'],
    ['条件つきの運休の行', '<p>12月29日（火）は大雪の場合のみ運休</p>'],
    ['最終時刻の補足に別の文', '<p>→ 12月27日（日） 大学発10：00 最終時刻（運休は取りやめ）</p>'],
  ])('候補の直後の行が %s なら要確認', (_name, next) => {
    const { notes } = judgeAfterLink(`<p>● 12月28日（月）は運休します</p>${next}`)
    expect(notes[0]).toMatchObject({ line: '● 12月28日（月）は運休します', status: 'unconfirmed', reason: expect.stringContaining('同じブロックの行') })
  })

  it.each([
    ['リンク（時刻表でない）を含む取り消し', '<p>下記の運休は取り消しました。詳細は<a href="https://www.fukuyama-u.ac.jp/news.html">こちら</a></p>'],
    ['過去の日付だけの取り消しの行（それ自体は過ぎた注記として黙る）', '<p>※12月10日掲載の下記の運休は中止します</p>'],
    ['見出しの一覧の語だけの行', '<p>年末年始</p>'],
    ['日付の無い ● 見出し', '<p>● 冬季休業</p>'],
    ['「→」の訂正（日付つき）', '<p>→ 12月27日（日）から運行を再開します</p>'],
  ])('候補の直前の行が %s なら要確認', (_name, previous) => {
    const { notes } = judgeAfterLink(`${previous}<p>12月28日（月）は運休します</p>`)
    expect(notes).toEqual([
      expect.objectContaining({ line: '12月28日（月）は運休します', status: 'unconfirmed', reason: expect.stringContaining('同じブロックの行') }),
    ])
  })

  it.each([
    ['お盆の実例の形の補足（前）', '<p>→ 12月27日（日） 大学発10：00 最終時刻</p><p>12月28日（月）は運休します</p>'],
    ['お盆の実例の形の補足（後ろ・曜日なし・半角コロン）', '<p>12月28日（月）は運休します</p><p>⇒ 1月4日 松永発7:30 始発時刻</p>'],
    ['時刻表の見出し', '<p>【 令和8年度 後期 スクールバス時刻表 】</p><p>12月28日（月）は運休します</p>'],
    ['ボックスの題', '<p><b>無料スクールバス運行アナウンス</b></p><p>12月28日（月）は運休します</p>'],
  ])('同じブロックのほかの行が %s なら問題なし', (_name, inner) => {
    const { notes } = judgeAfterLink(inner)
    expect(notes).toEqual([expect.objectContaining({ status: 'confirmed', dates: ['2026-12-28'] })])
  })

  // 既知の制約（2026-12-21 ユーザー決定で直さない）: 見るのは同じブロック（md-box）の行だけ。
  // 隣のブロックやブロックの外の取り消しは見ないので、ここでは確定する
  it('既知の制約: 隣のブロックの取り消しは見ない', () => {
    const html = `<html><body><div class="md-box"><p>12月28日（月）は運休します</p><p>● 冬季休業 12月22日（火）～ ${anchor('a')}</p></div><div class="md-box"><p>※上記の運休は取りやめました</p></div></body></html>`
    const notes = judgeClosureLines(extractLinks(html, undefined, '2026-12-20').closureCandidates, '2026-12-20')
    expect(notes).toEqual([expect.objectContaining({ status: 'confirmed' })])
  })

  // 2026-12-21 の独立した確認で見つかった配置（前後 1 行だけを見ていた頃は確定していた）
  const SNAPSHOT_1220 = readFixture('page_snapshot_20261220.html')
  const TITLE_1220 = '<p><span style="font-size: 14pt;"><b>無料スクールバス運行アナウンス</b></span></p>'
  const WINTER_1220 = '<p><span style="font-size: 14pt;">　</span><span style="font-size: 14pt;">● 冬季休業</span></p>'
  const NOTE_1220 = '<p><span style="font-size: 14pt;">　　※年末年始 2026年12月28日（月）～2027年1月3（日）は運休します。</span></p>'
  it.each([
    ['題の直後の取りやめ（注記から離れた行）', SNAPSHOT_1220.replace(TITLE_1220, `${TITLE_1220}<p>● 年末年始の運休は取りやめになりました</p>`)],
    ['見出しの上の中止（間に時刻表リンクの行）', SNAPSHOT_1220.replace(WINTER_1220, `<p>※下記の運休は中止します</p>${WINTER_1220}`)],
    ['「運休」を含む時刻表リンクの行', SNAPSHOT_1220.replace(NOTE_1220, `<p>● 年末年始の運休は取りやめ、通常ダイヤで運行します ${anchor('x')}</p>${NOTE_1220}`)],
    ['運休の日の中の日付の補足', SNAPSHOT_1220.replace(NOTE_1220, `${NOTE_1220}<p>　　→　2026年12月28日（月）　大学発10：00　最終時刻</p>`)],
    ['スクールバス時刻表でない【】', SNAPSHOT_1220.replace(NOTE_1220, `${NOTE_1220}<p>【時刻表のとおり運行します】</p>`)],
  ])('実物の年末年始のブロックに %s を足すと要確認', (_name, html) => {
    expect(html).not.toBe(SNAPSHOT_1220)
    const notes = judgeClosureLines(extractLinks(html, undefined, '2026-12-21').closureCandidates, '2026-12-21')
    expect(notes).toEqual([
      expect.objectContaining({ line: '※年末年始 2026年12月28日（月）～2027年1月3（日）は運休します。', status: 'unconfirmed', reason: expect.stringContaining('同じブロックの行') }),
    ])
  })

  it('お盆の実物で、補足の日付を運休の期間の中（8/15 の始発時刻）にすると要確認', () => {
    const html = readFixture('page_snapshot_20260801.html').replace('→　2026年 8月16日（日）　大学発17：00　始発時刻', '→　2026年 8月15日（土）　大学発17：00　始発時刻')
    const notes = judgeClosureLines(extractLinks(html, undefined, TODAY).closureCandidates, TODAY)
    expect(notes).toEqual([expect.objectContaining({ status: 'unconfirmed', reason: expect.stringContaining('8月15日（土）') })])
  })

  it.each([
    ['s', '<p><s>● 12月28日（月）は運休します</s></p><p>→ 12月29日（火）は運休します</p>'],
    ['del', '<p><del>12月28日（月）は運休します</del></p><p>12月29日（火）は運休します</p>'],
    ['strike（span の中）', '<p><span><strike>12月28日（月）は運休します</strike></span></p><p>12月29日（火）は運休します</p>'],
    ['CSS の line-through（span の中）', '<p><span style="text-decoration: line-through;">12月28日（月）は運休します</span></p><p>12月29日（火）は運休します</p>'],
    ['CSS の line-through（段落そのもの・大文字）', '<p style="TEXT-DECORATION: LINE-THROUGH">12月28日（月）は運休します</p><p>12月29日（火）は運休します</p>'],
  ])('取り消し線（%s）のある候補と、その次の候補を要確認にする', (_name, inner) => {
    const { closureCandidates, notes } = judgeAfterLink(inner)
    expect(closureCandidates.map((c) => c.struck)).toEqual([true, undefined])
    expect(notes.map((n) => n.status)).toEqual(['unconfirmed', 'unconfirmed'])
    expect(notes[1]!.reason).toContain('同じブロックの行に取り消し線')
  })

  it('ボックスの祖先に line-through がある候補も要確認にする', () => {
    const html = `<div style="text-decoration:line-through">${box(`<p>2026年9月24日（木）～ ${anchor('a')}</p><p>12月28日（月）は運休します</p>`)}</div>`
    const { closureCandidates } = extractLinks(html, undefined, '2026-12-20')
    expect(closureCandidates.map((c) => [c.line, c.struck])).toEqual([['12月28日（月）は運休します', true]])
  })

  it('行の一部に取り消し線がある候補も要確認にする（「<del>12月28日（月）</del>12月29日（火）は運休します」）', () => {
    const { notes } = judgeAfterLink('<p><del>12月28日（月）</del>12月29日（火）は運休します</p>')
    expect(notes).toEqual([expect.objectContaining({ status: 'unconfirmed', reason: expect.stringContaining('取り消し線') })])
  })

  it.each([
    ['直前の行の取消の見出し', '<p>【取消】</p><p>12月28日（月）は運休します</p>', '同じブロックの行'],
    ['直前の行の条件', '<p>● 台風が接近した場合、次の日を運休します</p><p>12月28日（月）は運休します</p>', '同じブロックの行'],
    ['直後の行の但し書き（※ ただし）', '<p>12月28日（月）は運休します</p><p>※ただし、午前の便は運行します</p>', '同じブロックの行'],
    ['直後の行の但し書き（日付つきの ※）', '<p>12月28日（月）は運休します</p><p>※12月28日（月）午前は運行します</p>', '同じブロックの行'],
    ['直後の行の補足（日付の無い文）', '<p>12月28日（月）は運休します</p><p>なお、天候により中止します</p>', '同じブロックの行'],
    ['直後の行の日付のある文', '<p>12月28日（月）は運休します</p><p>12月29日（火）は午前のみ運行</p>', '同じブロックの行'],
    ['直前の行の日付のある文（「を除き」）', '<p>※12月26日（土）を除き</p><p>12月28日（月）は運休します</p>', '同じブロックの行'],
    ['直前の行の箱の題（一覧に無い文）', '<p>スクールバス運行のお知らせ</p><p>12月28日（月）は運休します</p>', '同じブロックの行'],
  ])('%s は要確認（理由に合わなかった行の文を入れる）', (_name, inner, side) => {
    const { notes } = judgeAfterLink(inner)
    expect(notes[0]).toMatchObject({ line: '12月28日（月）は運休します', status: 'unconfirmed', reason: expect.stringContaining(side) })
  })

  it.each([
    ['<br> の後ろの但し書き', '<p>12月28日（月）は運休します<br>※ただし、午前の便は運行します</p>'],
    ['<br> の前の取消', '<p>【取消】<br>12月28日（月）は運休します</p>'],
    ['箇条書き（ul）の 2 行', '<ul><li>12月28日（月）は運休</li><li>12月29日（火）は午前のみ運行</li></ul>'],
  ])('1 つの要素の中で改行された文（%s）は 1 行につながり、許可の形に合わないので要確認', (_name, inner) => {
    const { notes } = judgeAfterLink(inner)
    expect(notes).toHaveLength(1)
    expect(notes[0]!.status).toBe('unconfirmed')
  })

  it('同じ行が 2 か所にあり、片方だけ同じブロックに問題があれば、1 件の要確認にまとめる', () => {
    const html =
      `<html><body><div class="md-box"><p>2026年9月24日（木）～ ${anchor('a')}</p><p>12月28日（月）は運休します</p></div>` +
      '<div class="md-box"><p>【取消】</p><p>12月28日（月）は運休します</p></div></body></html>'
    const { closureCandidates } = extractLinks(html, undefined, '2026-12-20')
    expect(closureCandidates).toHaveLength(2)
    const notes = judgeClosureLines(closureCandidates, '2026-12-20')
    expect(notes).toEqual([expect.objectContaining({ line: '12月28日（月）は運休します', status: 'unconfirmed' })])
  })

  // 日付の無い見出しに「運休」があるだけでリンク行のまとめを止めない（リンク行の読み方を変えない）
  it('日付の無い「● 運休と特別ダイヤのお知らせ」は見出しとしてまとめる（v1.33 の前と同じ）', () => {
    const html = box(`<p>● 運休と特別ダイヤのお知らせ</p><p>2026年10月3日（土）</p><p>10月10日（土） ${anchor('a')}</p>`)
    const { links, closureCandidates, warnings } = extractLinks(html, undefined, TODAY_OCT)
    expect(links[0]!.ownLineText).toBeDefined()
    expect(classifyLinks(links, TODAY_OCT)[0]!.dates).toEqual(['2026-10-03', '2026-10-10'])
    expect(closureCandidates).toEqual([])
    expect(warnings).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// 追加: 複数行まとめの境界（最小 HTML）
// ---------------------------------------------------------------------------

/** md-box 1 つだけの最小ページ */
const box = (inner: string) => `<html><body><div class="md-box">${inner}</div></body></html>`
const IMG = (name: string) => `https://www.fukuyama-u.ac.jp/${name}.jpg`
const anchor = (name: string, text = '時刻表はコチラ') => `<a href="${IMG(name)}">${text}</a>`
const TODAY_OCT = '2026-10-03'

describe('追加: 複数行まとめ — まとめるケース', () => {
  it('見出し・日付行・リンク行を 1 件にまとめる（基本形）', () => {
    const html = box(`<p>● 公開講座</p><p>2026年10月3日（土）</p><p>10月10日（土） ${anchor('a')}</p>`)
    const { links, warnings } = extractLinks(html, undefined, TODAY_OCT)
    expect(links).toHaveLength(1)
    expect(normalizeLineText(links[0]!.lineText)).toBe('● 公開講座 2026年10月3日（土） 10月10日（土） 時刻表はコチラ')
    expect(normalizeLineText(links[0]!.ownLineText!)).toBe('10月10日（土） 時刻表はコチラ')
    const c = classifyLinks(links, TODAY_OCT)
    expect(c[0]!.dates).toEqual(['2026-10-03', '2026-10-10'])
    expect(c[0]!.label).toBe('公開講座')
    expect(c[0]!.yearGuessed).toBe(false)
    // まとめに使った行は possible_missed_dates の対象外
    expect(warnings).toEqual([])
  })

  it('<p> 間の空白だけのテキストノードとコメントは飛ばして遡る', () => {
    const html = box(
      `<p>● 公開講座</p>\n  \n<!-- 編集メモ -->\n<p>2026年10月3日（土）</p>\n\t<p>10月10日（土） ${anchor('a')}</p>`,
    )
    const { links, warnings } = extractLinks(html, undefined, TODAY_OCT)
    expect(links[0]!.ownLineText).toBeDefined()
    expect(classifyLinks(links, TODAY_OCT)[0]!.dates).toEqual(['2026-10-03', '2026-10-10'])
    expect(warnings).toEqual([])
  })

  it('空白でない裸のテキストノードは 1 行として扱う（日付行として取り込める）', () => {
    const html = box(`<p>● 公開講座</p>2026年10月3日（土）<p>10月10日（土） ${anchor('a')}</p>`)
    const { links, warnings } = extractLinks(html, undefined, TODAY_OCT)
    expect(links[0]!.ownLineText).toBeDefined()
    const c = classifyLinks(links, TODAY_OCT)
    expect(c[0]!.dates).toEqual(['2026-10-03', '2026-10-10'])
    expect(c[0]!.label).toBe('公開講座')
    // 取り込んだテキストノードは「使われた行」になり、警告されない
    expect(warnings).toEqual([])
  })

  it('空白でない裸のテキストノードは 1 行として扱う（見出し行として取り込める）', () => {
    const html = box(`● 公開講座<p>2026年10月3日（土）</p><p>10月10日（土） ${anchor('a')}</p>`)
    const { links, warnings } = extractLinks(html, undefined, TODAY_OCT)
    const c = classifyLinks(links, TODAY_OCT)
    expect(c[0]!.dates).toEqual(['2026-10-03', '2026-10-10'])
    expect(c[0]!.label).toBe('公開講座')
    expect(warnings).toEqual([])
  })

  it('日付も見出し記号も無い裸のテキストノードは 1 行として扱い、そこで止まる', () => {
    const html = box(`<p>● 公開講座</p>ご注意ください<p>2026年10月3日（土） ${anchor('a')}</p>`)
    const { links } = extractLinks(html)
    expect(links[0]!.ownLineText).toBeUndefined()
    expect(normalizeLineText(links[0]!.lineText)).toBe('2026年10月3日（土） 時刻表はコチラ')
  })

  it('日付行が 5 行までならまとめる（上限ちょうど）', () => {
    const dateLines = [3, 4, 5, 6, 7].map((d) => `<p>2026年10月${d}日</p>`).join('')
    const html = box(`<p>● 公開講座</p>${dateLines}<p>10月10日（土） ${anchor('a')}</p>`)
    const { links, warnings } = extractLinks(html, undefined, TODAY_OCT)
    expect(links[0]!.ownLineText).toBeDefined()
    expect(classifyLinks(links, TODAY_OCT)[0]!.dates).toEqual([
      '2026-10-03',
      '2026-10-04',
      '2026-10-05',
      '2026-10-06',
      '2026-10-07',
      '2026-10-10',
    ])
    expect(warnings).toEqual([])
  })

  // 見出しの語を巻き込んで種別が変わったことを detectChanges（grouping_changed_kind）が検知できるよう、
  // リンク行だけで分類した種別を ungroupedKind に残す
  it('まとめで種別が変わる場合、ungroupedKind にリンク行だけの種別が残る', () => {
    const html = box(`<p>● 冬季休業を除く</p><p>2026年10月3日（土）～ ${anchor('a')}</p>`)
    const c = classifyLinks(extractLinks(html).links, TODAY_OCT)
    expect(c[0]!.kind).toBe('vacation')
    expect(c[0]!.ungroupedKind).toBe('regular')
  })

  it('まとめていないリンクには ungroupedKind を付けない', () => {
    const html = box(`<p>● 2026年10月3日（土） 公開講座 ${anchor('a')}</p>`)
    const c = classifyLinks(extractLinks(html).links, TODAY_OCT)
    expect(c[0]!.ungroupedKind).toBeUndefined()
  })
})

describe('追加: 複数行まとめ — まとめない境界（リンク行だけを使う従来動作）', () => {
  /** まとめが起きていないこと＝ ownLineText が無く、lineText がリンク行だけ */
  function expectUngrouped(html: string, ownText: string, today = TODAY_OCT) {
    const { links, warnings } = extractLinks(html, undefined, today)
    const target = links.find((l) => normalizeLineText(l.lineText).includes(ownText))
    expect(target, `「${ownText}」を含むリンクが無い`).toBeDefined()
    expect(target!.ownLineText).toBeUndefined()
    expect(normalizeLineText(target!.lineText)).toBe(ownText)
    return { links, warnings, classified: classifyLinks(links, today) }
  }

  it('空行（<p>&nbsp;</p>）で止まる', () => {
    const { warnings } = expectUngrouped(
      box(`<p>● 公開講座</p><p>&nbsp;</p><p>2026年10月3日（土） ${anchor('a')}</p>`),
      '2026年10月3日（土） 時刻表はコチラ',
    )
    expect(warnings).toEqual([])
  })

  it('画像でない <a> を含む行で止まる', () => {
    const { warnings } = expectUngrouped(
      box(
        `<p>● 公開講座</p><p>2026年10月3日（土） <a href="https://www.fukuyama-u.ac.jp/info.pdf">案内</a></p>` +
          `<p>10月10日（土） ${anchor('a')}</p>`,
      ),
      '10月10日（土） 時刻表はコチラ',
    )
    // アンカーを含む行は possible_missed_dates の対象外（リンク側の警告で扱う）
    expect(warnings.map((w) => w.code)).not.toContain('possible_missed_dates')
  })

  it('『時刻表』文言の無い画像 <a> を含む行で止まる', () => {
    const { warnings } = expectUngrouped(
      box(`<p>● 公開講座</p><p>2026年10月3日（土） ${anchor('b', 'こちら')}</p><p>10月10日（土） ${anchor('a')}</p>`),
      '10月10日（土） 時刻表はコチラ',
    )
    // 文言なし画像リンクの行は従来どおり possible_missed_link で知らせる
    expect(warnings.map((w) => w.code)).toEqual(['possible_missed_link'])
  })

  it('→ で始まる補足行で止まる', () => {
    const { warnings } = expectUngrouped(
      box(`<p>● お盆</p><p>→ 8月12日 最終便の時刻変更</p><p>2026年8月8日（土） ${anchor('a')}</p>`),
      '2026年8月8日（土） 時刻表はコチラ',
      // 8/12 が今日以降になる日付で判定し、「補足行だから警告しない」ことを確かめる
      TODAY,
    )
    expect(warnings).toEqual([])
  })

  it('日付も見出し記号も無い行で止まる', () => {
    const { warnings } = expectUngrouped(
      box(`<p>● 公開講座</p><p>2026年10月3日（土）</p><p>ご注意ください</p><p>10月10日（土） ${anchor('a')}</p>`),
      '10月10日（土） 時刻表はコチラ',
    )
    // 止まった結果使われなかった日付行は警告で知らせる
    expect(warnings.map((w) => w.code)).toEqual(['possible_missed_dates'])
  })

  it('日付行が 6 行以上ならまとめない（上限超え）', () => {
    const dateLines = [3, 4, 5, 6, 7, 8].map((d) => `<p>2026年10月${d}日</p>`).join('')
    const { warnings } = expectUngrouped(
      box(`<p>● 公開講座</p>${dateLines}<p>10月10日（土） ${anchor('a')}</p>`),
      '10月10日（土） 時刻表はコチラ',
    )
    expect(warnings.filter((w) => w.code === 'possible_missed_dates')).toHaveLength(6)
  })

  it('見出しに着く前に兄弟の先頭へ達したらまとめない', () => {
    const { warnings } = expectUngrouped(
      box(`<p>2026年10月3日（土）</p><p>10月10日（土） ${anchor('a')}</p>`),
      '10月10日（土） 時刻表はコチラ',
    )
    expect(warnings.map((w) => w.code)).toEqual(['possible_missed_dates'])
  })

  it('md-box 直下のアンカーは遡らない（md-box の外の行を取り込まない）', () => {
    // md-box の前の兄弟に見出し・日付行があっても、告知ボックスの外なのでまとめない
    const html =
      `<html><body><div class="md-box_glow"><p>● 公開講座</p><p>2026年10月3日（土）</p>` +
      `<div class="md-box">10月10日（土） ${anchor('a')}</div></div></body></html>`
    expectUngrouped(html, '10月10日（土） 時刻表はコチラ')
  })

  // 修正 1(e) の回帰: md-box 直下のアンカーでは lineText ＝ md-box 全体のテキストで、隣の裸テキスト
  // 「10月10日（土）」は適用日として使われている。md-box 自身が usedNodes に入っていればボックス内を
  // 未使用判定しないので、possible_missed_dates を誤発火しない（md-box の外の行は判定範囲外）
  it('md-box 直下のアンカーでは、リンクと同じ行の日付を possible_missed_dates にしない', () => {
    const html =
      `<html><body><div class="md-box_glow"><p>● 公開講座</p><p>2026年10月3日（土）</p>` +
      `<div class="md-box">10月10日（土） ${anchor('a')}</div></div></body></html>`
    const { warnings } = extractLinks(html, undefined, TODAY_OCT)
    expect(warnings).toEqual([])
  })

  it('同じ <p> に対象アンカーが 2 つ（<br> 区切り）なら <br> 分割だけで、前の行へは遡らない', () => {
    const html = box(
      `<p>● 公開講座</p><p>2026年10月3日（土）</p>` +
        `<p>10月10日（土） ${anchor('a')}<br>10月31日（土） ${anchor('b')}</p>`,
    )
    const { links, warnings } = extractLinks(html, undefined, TODAY_OCT)
    expect(links).toHaveLength(2)
    expect(links.every((l) => l.ownLineText === undefined)).toBe(true)
    expect(links.map((l) => normalizeLineText(l.lineText))).toEqual([
      '10月10日（土） 時刻表はコチラ',
      '10月31日（土） 時刻表はコチラ',
    ])
    // 警告は遡らなかった別の <p> の 10/3 行だけ。リンクのある <br> 区間（10/10・10/31）は警告しない
    expect(warnings.map((w) => w.code)).toEqual(['possible_missed_dates'])
    expect(warnings[0]!.message).toContain('「2026年10月3日（土）」')
  })

  it('見出し記号がリンク行の中にある従来形式は遡らない', () => {
    const { warnings } = expectUngrouped(
      box(`<p>2026年10月3日（土）</p><p>● 2026年10月10日（土） 公開講座 ${anchor('a')}</p>`),
      '● 2026年10月10日（土） 公開講座 時刻表はコチラ',
    )
    expect(warnings.map((w) => w.code)).toEqual(['possible_missed_dates'])
  })

  it('連続するリンク行どうしはまとめない（前のリンク行で止まる）', () => {
    const { links } = extractLinks(
      box(`<p>● 公開講座</p><p>2026年10月3日（土） ${anchor('a')}</p><p>2026年10月10日（土） ${anchor('b')}</p>`),
    )
    expect(links).toHaveLength(2)
    // 1 件目は見出しとまとめる。2 件目は直前がリンク行なのでまとめない
    expect(links[0]!.ownLineText).toBeDefined()
    expect(links[1]!.ownLineText).toBeUndefined()
  })
})

describe('追加: possible_missed_dates', () => {
  it('どのリンクのまとめにも使われない日付行を warn で知らせる（行のテキストを含む）', () => {
    const { warnings } = extractLinks(
      box(`<p>2026年10月3日（土） 公開講座</p><p>&nbsp;</p><p>● 2026年10月10日（土） 公開講座 ${anchor('a')}</p>`),
      undefined,
      TODAY_OCT,
    )
    expect(warnings).toHaveLength(1)
    expect(warnings[0]!.code).toBe('possible_missed_dates')
    expect(warnings[0]!.level).toBe('warn')
    expect(warnings[0]!.message).toContain('「2026年10月3日（土） 公開講座」')
  })

  it('→ で始まる補足行は日付を含んでも警告しない', () => {
    const { warnings } = extractLinks(
      box(`<p>● 2026年8月8日（土）～8月16日（日） ${anchor('a')}</p><p>→ 8月12日（水） 最終便の時刻変更</p>`),
      undefined,
      // 8/12 が今日以降になる日付で判定し、過去日だからではなく補足行だから警告しないことを確かめる
      TODAY,
    )
    expect(warnings).toEqual([])
  })

  it('まとめに使われた日付行は警告しない', () => {
    const { warnings } = extractLinks(
      box(`<p>● 公開講座</p><p>2026年10月3日（土）</p><p>10月10日（土） ${anchor('a')}</p>`),
      undefined,
      TODAY_OCT,
    )
    expect(warnings).toEqual([])
  })

  it('日付の無い行（見出しだけ・空行）は警告しない', () => {
    const { warnings } = extractLinks(
      box(`<p>無料スクールバス運行アナウンス</p><p>&nbsp;</p><p>● 2026年10月10日（土） 公開講座 ${anchor('a')}</p>`),
      undefined,
      TODAY_OCT,
    )
    expect(warnings).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// 追加: レビュー指摘の回帰（extractLinks 修正 1(a)〜(d)）
// ---------------------------------------------------------------------------

/** possible_missed_dates の警告メッセージだけを取り出す */
const missedDates = (html: string, today: string) =>
  extractLinks(html, undefined, today)
    .warnings.filter((w) => w.code === 'possible_missed_dates')
    .map((w) => w.message)

describe('追加: 修正 1(a) — 日付入りの見出し記号の行はまとめない', () => {
  // 「● 10月20日（火）は運休します」は別の告知。次の見出し無しリンク行に取り込むと、
  // 運休日にイベントダイヤを張る事故になる
  // 【v1.33】運休の行は possible_missed_dates ではなく、運休の注記の候補（closureCandidates）になる
  it('日付入り ● 行の直後の見出し無しリンク行はまとめず、● 行は運休の注記の候補になる', () => {
    const html = box(`<p>● 10月20日（火）は運休します</p><p>2026年10月24日（土） ${anchor('a')}</p>`)
    const { links, warnings, closureCandidates } = extractLinks(html, undefined, TODAY_OCT)
    expect(links).toHaveLength(1)
    expect(links[0]!.ownLineText).toBeUndefined()
    expect(normalizeLineText(links[0]!.lineText)).toBe('2026年10月24日（土） 時刻表はコチラ')
    // 運休日 10/20 を適用日に取り込まない
    expect(classifyLinks(links, TODAY_OCT)[0]!.dates).toEqual(['2026-10-24'])
    expect(warnings).toEqual([])
    expect(closureCandidates.map((c) => c.line)).toEqual(['● 10月20日（火）は運休します'])
  })

  it('日付入り ● 行とリンク行の間に日付行があってもまとめず、日付行を警告し、● 行は運休の注記の候補になる', () => {
    const html = box(
      `<p>● 2026年10月20日（火）は運休します</p><p>10月24日（土）</p><p>10月25日（日） ${anchor('a')}</p>`,
    )
    const { links, closureCandidates } = extractLinks(html, undefined, TODAY_OCT)
    expect(links[0]!.ownLineText).toBeUndefined()
    expect(classifyLinks(links, TODAY_OCT)[0]!.dates).toEqual(['2026-10-25'])
    const messages = missedDates(html, TODAY_OCT)
    expect(messages).toHaveLength(1)
    expect(messages[0]).toContain('「10月24日（土）」')
    // 次の行が問題なしとする形でない日付の行なので、運休の行は要確認にする（前後の文が但し書きの可能性）
    expect(closureCandidates.map((c) => c.line)).toEqual(['● 2026年10月20日（火）は運休します'])
    expect(judgeClosureLines(closureCandidates, TODAY_OCT)[0]!.reason).toContain('同じブロックの行')
  })
})

describe('追加: 修正 1(b) — ※ 注記行', () => {
  // ※ 行は注記で、日付を含んでも適用日ではない。まとめを止め、未使用の警告にもしない
  it('※ 行でまとめが止まり、※ 行自体は警告しない（手前の日付行だけ警告）', () => {
    const html = box(
      `<p>● 公開講座</p><p>2026年10月3日（土）</p><p>※ 10月10日は午前のみ運行</p><p>10月31日（土） ${anchor('a')}</p>`,
    )
    const { links } = extractLinks(html, undefined, TODAY_OCT)
    expect(links[0]!.ownLineText).toBeUndefined()
    expect(normalizeLineText(links[0]!.lineText)).toBe('10月31日（土） 時刻表はコチラ')
    const messages = missedDates(html, TODAY_OCT)
    expect(messages).toHaveLength(1)
    expect(messages[0]).toContain('「2026年10月3日（土）」')
    expect(messages.some((m) => m.includes('※'))).toBe(false)
  })

  it('リンク行の後ろの ※ 行は、今日以降の日付を含んでも警告しない（運休の行は運休の注記の候補になる）', () => {
    const html = box(`<p>● 2026年10月10日（土） 公開講座 ${anchor('a')}</p><p>※ 10月17日（土）は運休</p>`)
    const extracted = extractLinks(html, undefined, TODAY_OCT)
    expect(extracted.warnings).toEqual([])
    expect(extracted.closureCandidates.map((c) => c.line)).toEqual(['※ 10月17日（土）は運休'])
  })
})

describe('追加: 修正 1(c) — possible_missed_dates は今日以降の日付を含む行だけ', () => {
  // 過ぎた告知が掲示に残っても、毎日 warn（⚠ 要確認メール）にならないようにする
  const pastNotice = box(`<p>● 8月13日～8月15日 運休</p><p>&nbsp;</p><p>● 2026年10月10日（土） 公開講座 ${anchor('a')}</p>`)

  it('過去日だけの行は警告しない（年なしの 8/13 は 180 日以内なので 2026 年＝過去）', () => {
    expect(missedDates(pastNotice, TODAY_OCT)).toEqual([])
  })

  it('【v1.33】運休の行は、今日以降の日付を含む日でも possible_missed_dates にせず、運休の注記の候補にする', () => {
    expect(missedDates(pastNotice, TODAY)).toEqual([])
    expect(extractLinks(pastNotice, undefined, TODAY).closureCandidates.map((c) => c.line)).toEqual(['● 8月13日～8月15日 運休'])
    // 過去日だけの行も候補に残す（自動で運休にするかと、過ぎた注記かは closureNotes.ts が判定する）
    expect(extractLinks(pastNotice, undefined, TODAY_OCT).closureCandidates.map((c) => c.line)).toEqual(['● 8月13日～8月15日 運休'])
  })

  it('過去と今日以降の日付を両方含む行は警告する', () => {
    const html = box(`<p>2026年9月20日（日）～10月20日（火） 工事</p><p>&nbsp;</p><p>● 2026年10月10日（土） 公開講座 ${anchor('a')}</p>`)
    expect(missedDates(html, TODAY_OCT)).toHaveLength(1)
  })

  it('今日ちょうどの日付は「今日以降」に含めて警告する', () => {
    const html = box(`<p>2026年10月3日（土） 公開講座</p><p>&nbsp;</p><p>● 2026年10月10日（土） 公開講座 ${anchor('a')}</p>`)
    expect(missedDates(html, TODAY_OCT)).toHaveLength(1)
    // 翌日に判定すれば過去日なので警告しない
    expect(missedDates(html, '2026-10-04')).toEqual([])
  })
})

describe('追加: 修正 1(d) — <br> 区切りで対象アンカーが複数あるブロック', () => {
  // 各リンクは自分の <br> 区間しか使わないので、リンクの無い区間の日付は取りこぼしの疑いがある
  it('リンクの無い日付区間を警告し、リンク区間は警告しない', () => {
    const html = box(
      `<p>2026年10月3日（土） 公開講座<br>10月10日（土） ${anchor('a')}<br>10月31日（土） ${anchor('b')}</p>`,
    )
    const { links, warnings } = extractLinks(html, undefined, TODAY_OCT)
    expect(links).toHaveLength(2)
    expect(warnings.map((w) => w.code)).toEqual(['possible_missed_dates'])
    expect(warnings[0]!.message).toContain('「2026年10月3日（土） 公開講座」')
    expect(warnings.some((w) => w.message.includes('10月10日') || w.message.includes('10月31日'))).toBe(false)
  })

  it('リンクの無い区間でも、過去日だけなら警告しない', () => {
    const html = box(
      `<p>2026年9月1日（火） 前期終了<br>10月10日（土） ${anchor('a')}<br>10月31日（土） ${anchor('b')}</p>`,
    )
    expect(extractLinks(html, undefined, TODAY_OCT).warnings).toEqual([])
  })
})

// 2026-12-13 の監査の F068: 同じ画像 URL の 2 件目のリンクは重複として捨てるが、
// その行にだけ書かれた今日以降の日付まで黙って落とさない（FR-2 の 6(c)）
describe('追加: 同じ画像 URL への 2 件目のリンクの行', () => {
  it('別の行に同じ画像へのリンクがあり、最初の行に無い今日以降の日付があれば possible_missed_dates', () => {
    const html = box(
      `<p>● 2026年10月10日（土） 公開講座 ${anchor('a')}</p><p>&nbsp;</p><p>● 2026年10月17日（土） 公開講座 ${anchor('a')}</p>`,
    )
    const { links, warnings } = extractLinks(html, undefined, TODAY_OCT)
    expect(links).toHaveLength(1)
    expect(normalizeLineText(links[0]!.lineText)).toContain('10月10日')
    expect(warnings.map((w) => w.code)).toEqual(['possible_missed_dates'])
    expect(warnings[0]!.level).toBe('warn')
    expect(warnings[0]!.message).toContain('「● 2026年10月17日（土） 公開講座 時刻表はコチラ」')
  })

  it('同じ行（同じブロック）に同じ画像へのリンクが 2 つあっても警告しない', () => {
    const html = box(`<p>● 2026年10月10日（土） 公開講座 ${anchor('a')} ${anchor('a', '時刻表はこちら（拡大）')}</p>`)
    const { links, warnings } = extractLinks(html, undefined, TODAY_OCT)
    expect(links).toHaveLength(1)
    expect(warnings).toEqual([])
  })

  it('別の行でも、日付が最初の行と同じ（文面だけ違う再掲）なら警告しない', () => {
    const html = box(
      `<p>● 2026年10月10日（土） 公開講座 ${anchor('a')}</p><p>&nbsp;</p><p>● 10月10日（土）の時刻表（再掲） ${anchor('a')}</p>`,
    )
    expect(extractLinks(html, undefined, TODAY_OCT).warnings).toEqual([])
  })

  it('2 件目の行の日付が過去だけなら警告しない', () => {
    const html = box(
      `<p>● 2026年10月10日（土） 公開講座 ${anchor('a')}</p><p>&nbsp;</p><p>● 2026年9月26日（土） 公開講座 ${anchor('a')}</p>`,
    )
    expect(extractLinks(html, undefined, TODAY_OCT).warnings).toEqual([])
  })

  // 同じ <p> の中で <br> に分かれた 2 件目は、以前は最初の区間を自分の行として読み、警告に出なかった
  it('同じ <p> の別の <br> 区間に同じ画像へのリンクがあり、新しい今日以降の日付があれば possible_missed_dates', () => {
    const html = box(
      `<p>● 2026年10月10日（土） 公開講座 ${anchor('a')}<br>● 2026年10月17日（土） 公開講座 ${anchor('a')}</p>`,
    )
    const { links, warnings } = extractLinks(html, undefined, TODAY_OCT)
    expect(links).toHaveLength(1)
    expect(normalizeLineText(links[0]!.lineText)).toBe('● 2026年10月10日（土） 公開講座 時刻表はコチラ')
    expect(warnings.map((w) => w.code)).toEqual(['possible_missed_dates'])
    expect(warnings[0]!.message).toContain('「● 2026年10月17日（土） 公開講座 時刻表はコチラ」')
  })

  it('<br> で分かれたブロックでも、同じ区間のサムネイルと文字リンクは警告しない', () => {
    const html = box(
      `<p>● 2026年10月10日（土） 公開講座 ${anchor('a')} ${anchor('a', '時刻表はこちら（拡大）')}<br>● 2026年10月24日（土） 公開講座 ${anchor('b')}</p>`,
    )
    const { links, warnings } = extractLinks(html, undefined, TODAY_OCT)
    expect(links.map((l) => normalizeLineText(l.lineText))).toEqual([
      '● 2026年10月10日（土） 公開講座 時刻表はコチラ 時刻表はこちら（拡大）',
      '● 2026年10月24日（土） 公開講座 時刻表はコチラ',
    ])
    expect(warnings).toEqual([])
  })

  // 番号は対象アンカーの中で数える。サムネイル（対象外）も数えると、1 件目の文字リンクが日付の無い区間を行にしてしまう
  it('日付の区間にサムネイル、次の <br> 区間に文字リンクがあっても、1 件目の行は従来どおり日付の区間', () => {
    const thumb = (name: string) => `<a href="${IMG(name)}"><img src="${IMG(name)}"></a>`
    const html = box(
      `<p>● 2026年10月10日（土） 公開講座 ${thumb('a')}<br>${anchor('a')}<br>● 2026年10月24日（土） 公開講座 ${anchor('b')}</p>`,
    )
    const { links, warnings } = extractLinks(html, undefined, TODAY_OCT)
    expect(links.map((l) => normalizeLineText(l.lineText))).toEqual([
      '● 2026年10月10日（土） 公開講座',
      '● 2026年10月24日（土） 公開講座 時刻表はコチラ',
    ])
    // 文言の無いサムネイルには既存の possible_missed_link が出る（この修正とは別の判定）
    expect(warnings.map((w) => w.code)).not.toContain('possible_missed_dates')
  })
})

// ---------------------------------------------------------------------------
// テスト2: トリップワイヤー
// ---------------------------------------------------------------------------

describe('テスト2: トリップワイヤー', () => {
  it('アンカー0件の HTML は例外を投げる', () => {
    expect(() => extractLinks('<html><body><div class="md-box"><p>お知らせ</p></div></body></html>')).toThrow(
      /時刻表リンクが1件も抽出できませんでした/,
    )
  })

  // 例外で警告が捨てられるので、原因の手がかりになる 2 種類は件数だけを例外の文に残す
  it('許可されていない取得先のリンクしか無いときは、その件数を例外の文に入れる', () => {
    const html =
      '<html><body><div class="md-box"><p>2026年4月4日 <a href="https://evil.example.com/a.jpg">時刻表はコチラ</a></p></div></body></html>'
    let message = ''
    try {
      extractLinks(html)
    } catch (error) {
      message = (error as Error).message
    }
    expect(message).toMatch(/時刻表リンクが1件も抽出できませんでした/)
    expect(message).toContain('取得先が許可されていないため外した時刻表リンクが 1 件あります')
    expect(message).toContain('ページ構造変更の可能性があります')
    // 掲載ページ由来の文字列は入れない。1 行のまま
    expect(message).not.toContain('evil.example.com')
    expect(message).not.toContain('\n')
  })

  it('リンク文言が変わった疑いのある行しか無いときは、その件数を例外の文に入れる', () => {
    const html =
      '<html><body><div class="md-box"><p>2026年4月4日（土） <a href="https://www.fukuyama-u.ac.jp/a.jpg">ダイヤはこちら</a></p></div></body></html>'
    expect(() => extractLinks(html)).toThrow(/を含まない、日付のある行の画像リンクが 1 件あります/)
  })

  it('md-box の外にしかリンクが無い場合も例外を投げる', () => {
    const html = `<html><body><div class="other"><p>2026年4月4日 <a href="a.jpg">時刻表はコチラ</a></p></div></body></html>`
    expect(() => extractLinks(html)).toThrow(/時刻表リンクが1件も抽出できませんでした/)
  })

  it('相対の href は掲載ページの URL を基準に絶対 URL にする', () => {
    const html = box(`<p>2026年4月4日（土）～　通常授業日／休業日　<a href="/wp-content/uploads/2026/04/r8.jpg">時刻表はコチラ</a></p>`)
    const { links } = extractLinks(html, undefined, TODAY)
    expect(links.map((l) => [l.url, l.rawHref])).toEqual([
      ['https://www.fukuyama-u.ac.jp/wp-content/uploads/2026/04/r8.jpg', 'https://www.fukuyama-u.ac.jp/wp-content/uploads/2026/04/r8.jpg'],
    ])
  })

  it('画像リンクだが『時刻表』文言が無く行に日付がある場合は警告を出す（処理は継続）', () => {
    const html = `<html><body><div class="md-box">
      <p>2026年9月1日（火）　特別ダイヤ　<a href="https://www.fukuyama-u.ac.jp/2026.jpg">こちら</a></p>
      <p>2026年4月4日（土）～　通常授業日／休業日　<a href="https://www.fukuyama-u.ac.jp/r8.jpg">時刻表はコチラ</a></p>
    </div></body></html>`
    const { links, warnings } = extractLinks(html, undefined, TODAY)
    expect(links).toHaveLength(1)
    expect(warnings).toHaveLength(1)
    expect(warnings[0]!.code).toBe('possible_missed_link')
  })

  // Codex レビュー S2-BOT-04: 拡張子の判定を URL 全体末尾で行っていたため、
  // CMS がキャッシュバスターやアンカーを足しただけで無警告の取りこぼしになっていた
  it('クエリ付きの画像 URL（.jpg?v=2）も画像リンクとして拾う', () => {
    const html = `<html><body><div class="md-box">
      <p>2026年4月4日（土）～　通常授業日／休業日　<a href="https://www.fukuyama-u.ac.jp/r8.jpg?v=2">時刻表はコチラ</a></p>
    </div></body></html>`
    const { links, warnings } = extractLinks(html, undefined, TODAY)
    expect(links).toHaveLength(1)
    expect(links[0]!.url).toBe('https://www.fukuyama-u.ac.jp/r8.jpg?v=2')
    expect(warnings).toHaveLength(0)
  })

  it('フラグメント付きの画像 URL（.png#x）も画像リンクとして拾う', () => {
    const html = `<html><body><div class="md-box">
      <p>2026年6月20日（土）　オープンキャンパス　<a href="https://www.fukuyama-u.ac.jp/b.png#x">時刻表はコチラ</a></p>
    </div></body></html>`
    const { links } = extractLinks(html)
    expect(links).toHaveLength(1)
    expect(links[0]!.url).toBe('https://www.fukuyama-u.ac.jp/b.png#x')
  })

  it('クエリ付きで『時刻表』文言が無い画像リンクは、取りこぼし警告の対象になる', () => {
    const html = `<html><body><div class="md-box">
      <p>2026年9月1日（火）　特別ダイヤ　<a href="https://www.fukuyama-u.ac.jp/2026.jpg?v=3">こちら</a></p>
      <p>2026年4月4日（土）～　通常授業日／休業日　<a href="https://www.fukuyama-u.ac.jp/r8.jpg">時刻表はコチラ</a></p>
    </div></body></html>`
    const { links, warnings } = extractLinks(html, undefined, TODAY)
    expect(links).toHaveLength(1)
    expect(warnings.map((w) => w.code)).toContain('possible_missed_link')
  })

  it('画像でない拡張子はクエリが付いていても拾わない', () => {
    const html = `<html><body><div class="md-box">
      <p>2026年4月4日（土）～　通常授業日／休業日　<a href="https://www.fukuyama-u.ac.jp/r8.pdf?v=2">時刻表はコチラ</a></p>
      <p>2026年6月20日（土）　オープンキャンパス　<a href="https://www.fukuyama-u.ac.jp/b.jpg">時刻表はコチラ</a></p>
    </div></body></html>`
    const { links } = extractLinks(html)
    expect(links.map((l) => l.url)).toEqual(['https://www.fukuyama-u.ac.jp/b.jpg'])
  })

  it('同一ブロック内に複数リンクがある場合は <br> で行を分割する', () => {
    const html = `<html><body><div class="md-box"><p>
      2026年6月14日（日）　簿記検定　<a href="https://www.fukuyama-u.ac.jp/a.jpg">時刻表はコチラ</a><br>
      2026年6月20日（土）　オープンキャンパス　<a href="https://www.fukuyama-u.ac.jp/b.jpg">時刻表はコチラ</a>
    </p></div></body></html>`
    const c = classifyLinks(extractLinks(html).links, TODAY)
    expect(c).toHaveLength(2)
    expect(c[0]!.label).toBe('簿記検定')
    expect(c[1]!.label).toBe('オープンキャンパス')
  })
})

// ---------------------------------------------------------------------------
// テスト3: 日付パース
// ---------------------------------------------------------------------------

describe('テスト3: 正規化と日付パース', () => {
  it('全角数字・全角空白・NBSP を正規化し連続空白を圧縮する', () => {
    expect(normalizeLineText('２０２６年　８月  １日')).toBe('2026年 8月 1日')
  })

  it('桁揃えの空白入り表記をパースできる（2026-07 ライブ形式）', () => {
    expect(findRawDates(normalizeLineText('2026年 8月  17日（月）'))).toEqual([{ year: 2026, month: 8, day: 17 }])
  })

  it('波ダッシュは U+FF5E / U+301C / ASCII のいずれも受理する', () => {
    for (const t of ['～', '〜', '~']) {
      expect(classifyLink(link(`2026年4月4日（土）${t} 通常授業日／休業日`), TODAY).kind).toBe('regular')
    }
  })

  it('年なしの日付は現在年を補い、180日以上過去なら +1 年する', () => {
    // today=2026-08-01。9月1日 → 2026-09-01（未来なのでそのまま）
    expect(resolveDates([{ month: 9, day: 1 }], TODAY)).toEqual({ dates: ['2026-09-01'], yearGuessed: true })
    // 1月1日 → 2026-01-01 は today-180日(2026-02-02) より過去 → 2027-01-01
    expect(resolveDates([{ month: 1, day: 1 }], TODAY)).toEqual({ dates: ['2027-01-01'], yearGuessed: true })
    // 3月1日 → 2026-03-01 は閾値より後なのでそのまま
    expect(resolveDates([{ month: 3, day: 1 }], TODAY)).toEqual({ dates: ['2026-03-01'], yearGuessed: true })
  })

  it('earliest（運休の注記の下限の日）を渡したときだけ、その日の年から探す。渡さなければ従来どおり', () => {
    const raws = [{ month: 12, day: 28 }, { month: 1, day: 3 }]
    // 2027-01-01: 従来は 2027-12-28（年またぎの注記が翌年へ外れる）
    expect(resolveDates(raws, '2027-01-01').dates).toEqual(['2027-12-28', '2028-01-03'])
    expect(resolveDates(raws, '2027-01-01', '2026-12-18').dates).toEqual(['2026-12-28', '2027-01-03'])
    // 下限より前なら +1 年
    expect(resolveDates(raws, '2027-01-20', '2027-01-06').dates).toEqual(['2027-12-28', '2028-01-03'])
  })

  it('期間の2つ目の日付は開始日と同年、跨ぐ場合は +1 年する', () => {
    expect(resolveDates([{ year: 2026, month: 8, day: 1 }, { month: 9, day: 20 }], TODAY).dates).toEqual([
      '2026-08-01',
      '2026-09-20',
    ])
    expect(resolveDates([{ year: 2026, month: 12, day: 24 }, { month: 1, day: 6 }], TODAY).dates).toEqual([
      '2026-12-24',
      '2027-01-06',
    ])
  })

  it('vacation の語彙バリエーションを吸収する', () => {
    const cases: [string, string][] = [
      ['2026年8月17日～9月23日 夏季休業', 'summer'],
      ['2026年8月17日～9月23日 夏期休暇', 'summer'],
      ['2026年8月17日～9月23日 夏休み', 'summer'],
      ['2026年2月1日～3月31日 春季休業', 'spring'],
      ['2026年12月24日～1月6日 冬季休業', 'winter'],
    ]
    for (const [text, season] of cases) {
      const c = classifyLink(link(text), TODAY)
      expect(c.kind, text).toBe('vacation')
      expect(c.season, text).toBe(season)
    }
  })

  it('vacation で終了日が無い場合も start だけ取れる', () => {
    const c = classifyLink(link('2026年8月17日～ 夏季休業'), TODAY)
    expect(c.kind).toBe('vacation')
    expect(c.start).toBe('2026-08-17')
    expect(c.end).toBeUndefined()
  })

  it('季節が特定できない休暇告知は needs_review になる', () => {
    const c = classifyLink(link('2026年8月17日～9月23日 長期休業'), TODAY)
    expect(c.kind).toBe('needs_review')
    expect(c.reason).toContain('季節')
    expect(c.start).toBe('2026-08-17')
    expect(c.end).toBe('2026-09-23')
  })

  it('複数日イベントは全日付を拾う', () => {
    const c = classifyLink(link('2026年8月22日（土）　2026年8月23日（日）　オープンキャンパス'), TODAY)
    expect(c.kind).toBe('event')
    expect(c.dates).toEqual(['2026-08-22', '2026-08-23'])
    expect(c.label).toBe('オープンキャンパス')
  })

  it('日付が無い行は needs_review になり、期間も持たない', () => {
    const c = classifyLink(link('スクールバス時刻表について'), TODAY)
    expect(c.kind).toBe('needs_review')
    // 適用先を決められないので特別ダイヤも張らない
    expect(c.start).toBeUndefined()
    expect(c.end).toBeUndefined()
  })

  it('イベントラベルから日付・曜日・記号・リンク文言を除去する', () => {
    expect(extractEventLabel('● 2026年 6月14日（日） 日商簿記検定試験日 時刻表はコチラ', '時刻表はコチラ')).toBe(
      '日商簿記検定試験日',
    )
  })

  // 1 文字の曜日括弧だけを除いていた頃は、10/12 のラベルが「（月 祝）」という残骸になっていた（2026-10-03）
  it('複数文字の曜日括弧（月・祝）も除去する', () => {
    expect(
      extractEventLabel('● 薬学教育者ワークショップ 2026年 10月11日（日） 10月12日（月・祝） 時刻表はコチラ', '時刻表はコチラ'),
    ).toBe('薬学教育者ワークショップ')
    // 半角括弧・中黒の代わりの空白も同様
    expect(extractEventLabel('2026年10月12日(月 祝) 学園祭', '')).toBe('学園祭')
    expect(extractEventLabel('2026年10月17日（土・日） 学園祭', '')).toBe('学園祭')
  })

  it('曜日以外の括弧書き（第1回 など）はラベルに残す', () => {
    expect(extractEventLabel('2026年10月3日（土） 公開講座（第1回）', '')).toBe('公開講座（第1回）')
  })
})

// ---------------------------------------------------------------------------
// テスト4: 日付の実在検証と取得先の許可（Codex レビュー F-018 / F-009）
// ---------------------------------------------------------------------------

describe('テスト4: 日付の実在検証（F-018）', () => {
  it('isRealDate は非実在日を弾く（dayjs の正規化を通さない）', () => {
    expect(isRealDate('2026-02-28')).toBe(true)
    expect(isRealDate('2024-02-29')).toBe(true) // 閏年
    expect(isRealDate('2026-02-29')).toBe(false)
    expect(isRealDate('2026-02-30')).toBe(false)
    expect(isRealDate('2026-13-01')).toBe(false)
    expect(isRealDate('2026-99-99')).toBe(false)
    expect(isRealDate('2026-8-1')).toBe(false) // ゼロ埋めなし
  })

  it('非実在日を含む掲示は needs_review になり、期間も持たない', () => {
    const c = classifyLink(link('2026年2月30日（月）　オープンキャンパス'), TODAY)
    expect(c.kind).toBe('needs_review')
    expect(c.reason).toMatch(/実在しない日付/)
    // 誤読の可能性が高いので特別ダイヤの塗り潰しもしない
    expect(c.start).toBeUndefined()
    expect(c.end).toBeUndefined()
  })

  it('期間が逆転している掲示は needs_review になり、期間も持たない', () => {
    const c = classifyLink(link('2026年8月16日～2026年8月8日 夏季休業'), TODAY)
    expect(c.kind).toBe('needs_review')
    expect(c.reason).toMatch(/開始日が終了日より後/)
    expect(c.start).toBeUndefined()
    expect(c.end).toBeUndefined()
  })

  it('正しい期間はこれまでどおり vacation として取り込む', () => {
    const c = classifyLink(link('2026年8月17日～9月23日 夏季休業'), TODAY)
    expect(c.kind).toBe('vacation')
    expect(c.start).toBe('2026-08-17')
    expect(c.end).toBe('2026-09-23')
  })
})

describe('テスト4: 取得先ホストの制限（F-009）', () => {
  it('許可外ホストの絶対 URL は候補にせず警告を出す', () => {
    const html = `<html><body><div class="md-box">
      <p>2026年6月14日（日）　簿記検定　<a href="https://evil.example.com/a.jpg">時刻表はコチラ</a></p>
      <p>2026年6月20日（土）　オープンキャンパス　<a href="https://www.fukuyama-u.ac.jp/b.jpg">時刻表はコチラ</a></p>
    </div></body></html>`
    const { links, warnings } = extractLinks(html, undefined, TODAY)
    expect(links.map((l) => l.url)).toEqual(['https://www.fukuyama-u.ac.jp/b.jpg'])
    expect(warnings.map((w) => w.code)).toContain('link_host_not_allowed')
  })

  it('平文 http のリンクも取り込まない', () => {
    const html = `<html><body><div class="md-box">
      <p>2026年6月14日（日）　簿記検定　<a href="http://www.fukuyama-u.ac.jp/a.jpg">時刻表はコチラ</a></p>
      <p>2026年6月20日（土）　オープンキャンパス　<a href="https://www.fukuyama-u.ac.jp/b.jpg">時刻表はコチラ</a></p>
    </div></body></html>`
    const { links, warnings } = extractLinks(html, undefined, TODAY)
    expect(links).toHaveLength(1)
    expect(warnings.some((w) => w.code === 'link_host_not_allowed')).toBe(true)
  })
})

describe('イベント適用日の上限（L5）', () => {
  // 誤読や改ざんで 1 掲示に大量の日付・遠い未来の日付が入ると、日付ごとのファイルと override を作ってしまう
  const L5_TODAY = '2026-11-01'
  const L5_URL = 'https://www.fukuyama-u.ac.jp/wp-content/uploads/2026/10/x.jpg'
  const eventInfo = (lineText: string): LinkInfo => ({
    url: L5_URL,
    rawHref: L5_URL,
    anchorText: '時刻表はコチラ',
    lineText,
  })
  const days = (n: number) => Array.from({ length: n }, (_, i) => `11月${i + 2}日`).join('・')

  it(`適用日が ${CONFIG.eventMaxDatesPerLink} 件までは event`, () => {
    expect(CONFIG.eventMaxDatesPerLink).toBe(10)
    const c = classifyLink(eventInfo(`● 行事 ${days(10)} 時刻表はコチラ`), L5_TODAY)
    expect(c.kind).toBe('event')
    expect(c.dates).toHaveLength(10)
  })

  it('上限を超えると needs_review で、期間（start/end）を残さない＝特別ダイヤも張らない', () => {
    const c = classifyLink(eventInfo(`● 行事 ${days(11)} 時刻表はコチラ`), L5_TODAY)
    expect(c.kind).toBe('needs_review')
    expect(c.start).toBeUndefined()
    expect(c.end).toBeUndefined()
  })

  it('今日から 183 日目までは event、184 日目は needs_review', () => {
    expect(CONFIG.eventMaxDaysAhead).toBe(183)
    expect(classifyLink(eventInfo('● 行事 2027年5月3日 時刻表はコチラ'), L5_TODAY).kind).toBe('event') // +183
    expect(classifyLink(eventInfo('● 行事 2027年5月4日 時刻表はコチラ'), L5_TODAY).kind).toBe('needs_review') // +184
  })

  it('年の誤記（翌年）は needs_review', () => {
    expect(classifyLink(eventInfo('● 行事 2027年11月3日 時刻表はコチラ'), L5_TODAY).kind).toBe('needs_review')
  })

  it('年なしで並びが逆の日付（2 つ目が翌年に回る）も needs_review', () => {
    const c = classifyLink(eventInfo('● 行事 11月3日・11月2日 時刻表はコチラ'), L5_TODAY)
    expect(c.kind).toBe('needs_review')
    expect(c.start).toBeUndefined()
    expect(c.end).toBeUndefined()
  })
})
