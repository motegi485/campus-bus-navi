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
    ['中止の', '10月20日（火）は行事中止の際は運休'],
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
    expect(unconfirmed('10月20日（火）は運休します（振替なし）').irregular).toBe(true)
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
