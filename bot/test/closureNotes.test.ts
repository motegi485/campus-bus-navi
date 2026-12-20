/**
 * FR-2 の 7【v1.33】運休の注記の規則（C1〜C8）。掲載ページの「運休」の行を、決まった書き方に完全に合うときだけ
 * 自動で全便運休にし、それ以外は要確認にすることを固定する（監査の F201）。
 */

import { describe, expect, it } from 'vitest'
import { coverDatesOf, judgeByRule, judgeClosureLines } from '../src/closureNotes.js'
import { eachDate } from '../src/time.js'

const TODAY_OCT = '2026-10-03'
/** 2026-12 の実物の文（終わりの日の「日」が抜けている。bot/fixtures/page_snapshot_20261220.html の 529 行目） */
const NEW_YEAR = '※年末年始 2026年12月28日（月）～2027年1月3（日）は運休します。'
const NEW_YEAR_DAYS = eachDate('2026-12-28', '2027-01-03')
/** 2026-08-01 の実物の文（bot/fixtures/page_snapshot_20260801.html の 530 行目） */
const OBON = '→ 2026年 8月13日（木）～ 8月15日（土） 運休'

const confirmed = (dates: string[]) => ({ kind: 'confirmed', dates })

describe('規則で自動にする書き方（C1〜C8 をすべて満たす）', () => {
  it.each([
    ['既存の ● の行（年なし・曜日が一致）', '● 10月20日（火）は運休します', ['2026-10-20']],
    ['※ の注記（イベントの掲示のすぐ下でも、要確認にしない）', '※ 10月17日（土）は運休', ['2026-10-17']],
    ['臨時運休（今日ちょうど）', '2026年10月3日（土） 臨時運休', ['2026-10-03']],
    ['全便運休です', '2026年10月20日（火）は全便運休です', ['2026-10-20']],
    ['年が書いてあれば曜日なしでもよい', '2026年10月20日は運休', ['2026-10-20']],
    ['（月・祝）の曜日', '2026年11月23日（月・祝）は運休となります', ['2026-11-23']],
    ['列挙', '※ 10月17日（土）、10月24日（土）は運休いたします', ['2026-10-17', '2026-10-24']],
    ['見出しつきの範囲（「日」を補った年末年始）', '※年末年始 2026年12月28日（月）～2027年1月3日（日）は運休します。', NEW_YEAR_DAYS],
    ['14 日ちょうどの範囲', '2026年12月21日（月）～2027年1月3日（日）は運休', eachDate('2026-12-21', '2027-01-03')],
  ])('%s', (_name, line, dates) => {
    expect(judgeByRule(line, TODAY_OCT)).toEqual(confirmed(dates))
  })

  it('お盆の実例（→ の補足行・範囲・年あり）は 8/13〜15', () => {
    expect(judgeByRule(OBON, '2026-08-01')).toEqual(confirmed(['2026-08-13', '2026-08-14', '2026-08-15']))
  })
})

describe('規則で自動にしない書き方（要確認）', () => {
  const unconfirmed = (line: string, today = TODAY_OCT) => {
    const result = judgeByRule(line, today)
    expect(result.kind).toBe('unconfirmed')
    return result as { kind: 'unconfirmed'; reason: string; irregular: boolean }
  }

  it('C1: 「運休」が 2 回', () => {
    expect(unconfirmed('10月20日（火）は運休、10月21日（水）も運休').reason).toContain('2 回以上')
  })

  // C3: 一部の便・条件・時刻・予定。どれも Gemini に回さずメール（irregular ではない）
  it.each([
    ['一部の便', '10月20日（火）は一部の便が運休'],
    ['便', '10月20日（火）は最終便を運休'],
    ['のみ', '10月20日（火）は午後便のみ運休'],
    ['除く', '10月20日（火）は始発を除く全便運休'],
    ['場合', '10月20日（火）は台風の場合運休'],
    ['予定', '10月20日（火）は運休予定'],
    ['可能性', '10月20日（火）は運休の可能性があります'],
    ['見込', '10月20日（火）は運休の見込みです'],
    ['発', '10月20日（火）は大学発を運休'],
    ['着', '10月20日（火）は大学着を運休'],
    ['以降', '10月20日（火）以降は運休'],
    ['以前', '10月20日（火）以前は運休'],
    ['午前', '10月20日（火）午前は運休'],
    ['午後', '10月20日（火）午後は運休'],
    ['数字の後の時', '10月20日（火）17時から運休'],
    ['コロン', '10月20日（火）17:00 運休'],
    ['全角コロン', '10月20日（火）17：00 運休'],
    ['往路', '10月20日（火）往路は運休'],
    ['復路', '10月20日（火）復路は運休'],
    ['方面', '10月20日（火）福山方面は運休'],
    ['変更', '10月20日（火）は運休に変更'],
    ['未定', '10月20日（火）は運休（再開は未定）'],
    // 天候・状況による条件つきの語
    ['雨', '10月20日（火）は雨天時は運休'],
    ['荒天', '10月20日（火）は荒天時は運休'],
    ['悪天', '10月20日（火）は悪天候時は運休'],
    ['天候', '10月20日（火）は天候により運休'],
    ['台風', '10月20日（火）は台風接近時は運休'],
    ['警報', '10月20日（火）は警報発令時は運休'],
    ['積雪', '10月20日（火）は積雪時は運休'],
    ['降雪', '10月20日（火）は降雪時は運休'],
    ['状況', '10月20日（火）は状況により運休'],
    ['次第', '10月20日（火）は道路事情次第で運休'],
    ['ことがあ', '10月20日（火）は運休することがあります'],
    ['かもしれ', '10月20日（火）は運休するかもしれません'],
    ['中止', '10月20日（火）は行事中止の際は運休'],
  ])('C3: %s', (_word, line) => {
    const result = unconfirmed(line)
    expect(result.reason).toContain('一部の便・条件・時刻・予定を表す語')
    expect(result.irregular).toBe(false)
  })

  it('C3: 「全便」の「便」と「臨時」の「時」は除外語にしない', () => {
    expect(judgeByRule('2026年10月20日（火）は臨時全便運休', TODAY_OCT)).toEqual(confirmed(['2026-10-20']))
  })

  it('C2: 見出しに数字がある（読めない日付が残る場合を含む）→ irregular', () => {
    expect(unconfirmed('第2回入試のため 10月20日（火）は運休').irregular).toBe(true)
    // 「24日」は月が無いので日付として読まない。読めない日付が残るので、一部の日だけ張る事故を防ぐ
    expect(unconfirmed('10月17日（土）、24日（土）は運休').irregular).toBe(true)
  })

  it('C2: 見出しが 15 文字を超える → irregular', () => {
    expect(unconfirmed('学園祭準備と片付けのため施設点検の日 10月20日（火）は運休').irregular).toBe(true)
  })

  it('C2: 運休の後ろに文が続く → irregular', () => {
    expect(unconfirmed('10月20日（火）は運休します（学園祭のため）').irregular).toBe(true)
  })

  it('C2: 実物の年末年始（「1月3（日）」の「日」の抜け）→ irregular（規則では読めない）', () => {
    const result = unconfirmed(NEW_YEAR, '2026-12-20')
    expect(result.irregular).toBe(true)
  })

  it('C4: 波ダッシュが 2 つ → irregular', () => {
    expect(unconfirmed('10月20日（火）～10月21日（水）～10月22日（木）は運休').irregular).toBe(true)
  })

  it('C5: 実在しない日付は irregular にしない', () => {
    const result = unconfirmed('2027年2月30日は運休')
    expect(result.reason).toContain('実在しない日付')
    expect(result.irregular).toBe(false)
  })

  it('C5: 範囲の向きが逆', () => {
    expect(unconfirmed('2026年10月21日（水）～2026年10月20日（火）は運休').reason).toContain('始まりが終わりより後')
  })

  it('C6: 年も曜日も無い', () => {
    const result = unconfirmed('10月20日は運休')
    expect(result.reason).toContain('年が決まりません')
    expect(result.irregular).toBe(false)
  })

  it('C6: 曜日が合わない（年なし・年あり）', () => {
    expect(unconfirmed('10月20日（水）は運休').reason).toContain('2026-10-20 は火曜日')
    expect(unconfirmed('2026年10月20日（水）は運休').reason).toContain('曜日が合わない')
    // 書き方が崩れていても、規則で読めた日付の曜日の食い違いが分かれば Gemini に回さない
    expect(unconfirmed('第2回 10月20日（水）は運休').irregular).toBe(false)
    // 1 日に曜日が 2 つ
    expect(unconfirmed('2026年10月17日（土・日）は運休').reason).toContain('曜日が合わない')
  })

  it('C7: 15 日の範囲', () => {
    expect(unconfirmed('2026年12月20日（日）～2027年1月3日（日）は運休').reason).toContain('15 日')
  })

  it('C8: 今日から 183 日より先', () => {
    expect(unconfirmed('2027年5月1日（土）は運休').reason).toContain('183 日より先')
  })
})

describe('過ぎた注記（何もしない）', () => {
  it('今日より前の日付だけの行は past', () => {
    expect(judgeByRule('2026年10月3日（土） 臨時運休', '2026-10-04')).toEqual({ kind: 'past' })
    expect(judgeByRule(OBON, '2026-08-16')).toEqual({ kind: 'past' })
  })

  it('実物の年末年始は、終わりの日（「日」の抜けた 1月3）が過ぎるまで past にならない', () => {
    expect(judgeByRule(NEW_YEAR, '2027-01-03').kind).toBe('unconfirmed')
    expect(judgeByRule(NEW_YEAR, '2027-01-04')).toEqual({ kind: 'past' })
  })

  it('judgeClosureLines は過ぎた注記を落とす', () => {
    expect(judgeClosureLines([NEW_YEAR, OBON], '2027-01-04')).toEqual([])
  })
})

describe('要確認を人の指定で止めるかに使う日（coverDatesOf）', () => {
  it('範囲は間の日も含める（「日」の抜けた終わりの日も緩く読む）', () => {
    expect(coverDatesOf(NEW_YEAR, '2026-12-20')).toEqual(NEW_YEAR_DAYS)
    expect(coverDatesOf(NEW_YEAR, '2026-12-29')).toEqual(eachDate('2026-12-29', '2027-01-03'))
  })

  it('列挙は書かれた日だけ', () => {
    expect(coverDatesOf('※ 10月17日（土）、10月24日は運休', TODAY_OCT)).toEqual(['2026-10-17', '2026-10-24'])
  })
})

// ---------------------------------------------------------------------------
// 見直し（2026-12-20）の指摘の再現例。どれも自動で全便運休にしない
// ---------------------------------------------------------------------------

const TODAY_DEC = '2026-12-20'
const expectNotConfirmed = (line: string, today = TODAY_DEC) => {
  const result = judgeByRule(line, today)
  expect(result.kind).toBe('unconfirmed')
  return result as { kind: 'unconfirmed'; reason: string; irregular: boolean }
}

describe('指摘 1: 「から…まで」・ダッシュの範囲を列挙と読まない（両端の 2 日だけ張らない）', () => {
  it.each([
    ['から…まで', '12月28日（月）から1月3日（日）まで運休します'],
    ['より…まで', '12月28日（月）より1月3日（日）まで運休'],
    ['全角ダッシュ', '12月28日（月）－1月3日（日）は運休'],
    ['ダッシュ', '12月28日（月）―1月3日（日）は運休'],
    ['ハイフン', '12月28日（月）-1月3日（日）は運休'],
    ['長音', '12月28日（月）ー1月3日（日）は運休'],
    ['em ダッシュ', '12月28日（月）—1月3日（日）は運休'],
    ['異体の波ダッシュ（∼）', '12月28日（月）∼1月3日（日）は運休'],
    ['乃至', '12月28日（月）乃至1月3日（日）は運休'],
    ['から…迄', '12月28日（月）から1月3日（日）迄運休'],
  ])('%s: 規則では張らず、書き方の崩れとして Gemini に回す', (_name, line) => {
    expect(expectNotConfirmed(line).irregular).toBe(true)
  })

  it('14 日の上限をすり抜けない（31 日の「から…まで」）', () => {
    expect(expectNotConfirmed('12月1日（火）から12月31日（木）まで運休', '2026-11-20').irregular).toBe(true)
  })

  it.each([
    ['矢印', '12月28日（月）→12月29日（火）は運休'],
    ['二重矢印', '12月28日（月）⇒12月29日（火）は運休'],
  ])('%s（訂正の意味がありうる）は直接要確認', (_name, line) => {
    expect(expectNotConfirmed(line).irregular).toBe(false)
  })
})

describe('指摘 2: 条件・取消・否定・訂正を確定しない', () => {
  it.each([
    ['雨天時（日付の後ろ）', '12月28日（月）雨天時は運休します'],
    ['台風接近時（見出し）', '台風接近時 12月28日（月）は運休'],
    ['大雪の際', '大雪の際は12月28日（月）運休'],
    ['取消', '【取消】12月28日（月）は臨時運休します'],
    ['中止', '中止 12月28日（月）臨時運休'],
    ['以外', '12月28日（月）以外は運休'],
    ['除き', '12月28日（月）を除き運休'],
    ['ではなく', '12月28日（月）ではなく12月29日（火）が運休です'],
    ['訂正と矢印', '【訂正】12月28日（月）→12月29日（火）は運休'],
    // 自分で足した意地の悪い入力（否定・取消・延期・相対の日付・不完全な列挙・訂正・一時）
    ['しません', '12月28日（月）は運休しません'],
    ['ありません', '12月28日（月）の運休はありません'],
    ['なし', '12月28日（月）は運休なし'],
    ['取りやめ', '12月28日（月）の運休を取りやめます'],
    ['解除', '12月28日（月）の運休を解除'],
    ['延期', '12月28日（月）の運休は延期'],
    ['翌日', '12月28日（月）の翌日は運休'],
    ['前日', '12月28日（月）の前日は運休'],
    ['等', '12月28日（月）等は運休'],
    ['誤', '誤 12月28日（月） 正 12月29日（火）は運休'],
    ['一時', '12月28日（月）は一時運休'],
    ['運休明け', '12月28日（月）は運休明け'],
    ['ダイヤ', '12月28日（月）は運休（土曜ダイヤ）'],
  ])('%s: 除外語で直接要確認（Gemini に回さない）', (_name, line) => {
    const result = expectNotConfirmed(line)
    expect(result.reason).toContain('一部の便・条件・時刻・予定を表す語')
    expect(result.irregular).toBe(false)
  })

  it.each([
    ['日付の後ろの見出し', '12月28日（月）年末のため運休'],
    ['日付の間の文', '12月28日（月）、学園祭の12月29日（火）は運休'],
    ['述語が「が運休です」', '12月28日（月）が運休です'],
    ['2 つ目の文', '12月28日（月）は運休します。詳細は学生課へ'],
  ])('(a) 見出しは最初の日付より前だけ・間は区切りだけ・後ろは述語だけ: %s → 規則では張らない', (_name, line) => {
    expect(expectNotConfirmed(line).irregular).toBe(true)
  })

  it('区切り（と・及び・や・中黒）の列挙と、臨時・全便の順は規則で張る', () => {
    expect(judgeByRule('12月28日（月）と12月29日（火）は運休', TODAY_DEC)).toEqual(confirmed(['2026-12-28', '2026-12-29']))
    expect(judgeByRule('12月28日（月）及び12月30日（水）は全便臨時運休', TODAY_DEC)).toEqual(
      confirmed(['2026-12-28', '2026-12-30']),
    )
    expect(judgeByRule('12月28日（月）・12月29日（火）は臨時運休', TODAY_DEC)).toEqual(confirmed(['2026-12-28', '2026-12-29']))
  })

  it('実物の 2 行の判定は変わらない（年末年始は書き方の崩れ、お盆は規則で 8/13〜15）', () => {
    expect(expectNotConfirmed(NEW_YEAR).irregular).toBe(true)
    expect(judgeByRule(OBON, '2026-08-01')).toEqual(confirmed(['2026-08-13', '2026-08-14', '2026-08-15']))
  })
})

describe('指摘 3: 年の書かれていない年またぎの注記が 1/1 に外れない', () => {
  const line = '12月28日（月）～1月3日（日）は運休'
  it.each(['2026-12-20', '2026-12-31', '2027-01-01', '2027-01-03'])('%s: 12/28〜1/3 を張り続ける', (today) => {
    expect(judgeByRule(line, today)).toEqual(confirmed(NEW_YEAR_DAYS))
    expect(coverDatesOf(line, today)).toEqual(NEW_YEAR_DAYS.filter((d) => d >= today))
  })
  it.each(['2027-01-04', '2027-01-10'])('%s: 何も出さない', (today) => {
    expect(judgeByRule(line, today)).toEqual({ kind: 'past' })
    expect(judgeClosureLines([line], today)).toEqual([])
  })
})

// 年の下限を今日 − 183 日にした理由（下限が今日 − 14 日だと、過ぎた年なしの注記を翌年の日付と読み、
// 曜日の食い違いで要確認の warn を毎日出していた）
describe('ページに残った過ぎた年なしの注記は警告を出さない（年の下限は今日 − 183 日）', () => {
  it('今日 12/20 に「11月20日（金）は運休」→ 2026-11-20 と読んで黙る（2027-11-20 の土曜と読まない）', () => {
    const line = '11月20日（金）は運休'
    expect(judgeByRule(line, TODAY_DEC)).toEqual({ kind: 'past' })
    expect(judgeClosureLines([line], TODAY_DEC)).toEqual([])
  })

  it('今日 2027-01-12 に年なしの年末年始の行 → 2026-12-28〜2027-01-03 と読んで黙る', () => {
    const line = '12月28日（月）～1月3日（日）は運休'
    expect(judgeByRule(line, '2027-01-12')).toEqual({ kind: 'past' })
    expect(judgeClosureLines([line], '2027-01-12')).toEqual([])
  })
})

// 再確認の (E): 過去や慣例の話の行が、見出しの中身を問わずに確定していた
describe('過去や慣例の話は直接要確認', () => {
  it.each([
    ['例年', '例年 12月28日（月）は運休'],
    ['昨年', '昨年は12月28日（月）は運休'],
    ['前年', '前年 12月28日（月）は運休'],
    ['去年', '去年 12月28日（月）は運休'],
    ['毎年', '毎年 12月28日（月）は運休'],
  ])('%s', (_name, line) => {
    const result = expectNotConfirmed(line)
    expect(result.reason).toContain('一部の便・条件・時刻・予定を表す語')
    expect(result.irregular).toBe(false)
  })
})

describe('指摘 4: 運休の後ろに別の日付がある行は直接要確認', () => {
  it.each([
    ['通常運行', '12月28日（月）～1月3日（日）は運休します。1月4日（月）から通常運行します。'],
    ['授業日', '2026年12月28日（月）は運休 1月4日（月）は授業日'],
  ])('%s', (_name, line) => {
    expect(expectNotConfirmed(line).irregular).toBe(false)
  })
})

describe('指摘 5: 範囲の記号で始まる・終わる行（前の行から続く範囲の可能性）', () => {
  it.each([
    ['波ダッシュで始まる（前の行の記号を extractLinks が付けた形）', '～ 1月3日（日）は運休します'],
    ['から で始まる', 'から 1月3日（日）は運休します'],
    ['ダッシュで始まる', '－1月3日（日）は運休'],
    ['波ダッシュで終わる', '運休期間 12月28日（月）～'],
  ])('%s → 直接要確認', (_name, line) => {
    const result = expectNotConfirmed(line)
    expect(result.reason).toContain('前の行から続く範囲の可能性')
    expect(result.irregular).toBe(false)
  })
})

describe('judgeClosureLines', () => {
  it('規則で確定した行は via=rule、要確認の行は理由つき', () => {
    const notes = judgeClosureLines(['● 10月20日（火）は運休します', '10月20日は運休'], TODAY_OCT)
    expect(notes).toEqual([
      {
        line: '● 10月20日（火）は運休します',
        status: 'confirmed',
        dates: ['2026-10-20'],
        via: 'rule',
        coverDates: ['2026-10-20'],
      },
      {
        line: '10月20日は運休',
        status: 'unconfirmed',
        dates: [],
        reason: expect.stringContaining('年が決まりません'),
        coverDates: ['2026-10-20'],
      },
    ])
  })
})
