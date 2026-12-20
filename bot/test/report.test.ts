/**
 * 実行レポートの出力安全性（Codex レビュー S3-BOT-08）と、取り消し手順の一貫性（S2-BOT-06）。
 *
 * レポートは通知メールの本文になる。掲載ページ由来の文字列（行テキスト・画像 URL・警告文）を
 * 素のまま埋めると、`|` がテーブルの列を割り、改行が行を割り、`](` がリンクの表示先を
 * 差し替えられる。危険なスクリプトが動くわけではないが、**確認する人が見る表とリンクを
 * 外部から改変できる**ため、用途ごとにエスケープする。
 */

import { describe, it, expect } from 'vitest'
import { buildAppliedFooter, buildReport, buildStepSummary, formatWarning, rollbackSection } from '../src/report.js'
import type { ClassifiedLink, FilePlan, Timetable } from '../src/types.js'

const RUN_AT = '2026-08-18T07:00:00+09:00'

function timetable(id: string): Timetable {
  const route = (origin: string, destination: string) => ({
    origin,
    destination,
    bus_stop_name: `${origin} バス乗り場`,
    bus_stop_coords: { lat: 34.4, lng: 133.2 },
    schedule: [{ departure: '08:00', note: '' }],
  })
  return {
    id,
    name: id,
    routes: {
      station_to_campus: route('松永発', '大学行き'),
      campus_to_station: route('大学発', '松永行き'),
    },
  }
}

function report(overrides: Partial<Parameters<typeof buildReport>[0]> = {}): string {
  return buildReport({
    runAt: RUN_AT,
    modelUsed: 'gemini-4-hydrogen',
    fallbackUsed: false,
    files: [],
    overrideChanges: [],
    deletions: [],
    warnings: [],
    ocrStats: { matched: 0, total: 0, majority: 0 },
    validationFailures: [],
    ...overrides,
  })
}

function reportWithoutOcr(): string {
  return buildReport({
    runAt: RUN_AT,
    fallbackUsed: false,
    files: [],
    overrideChanges: [],
    deletions: [],
    warnings: [],
    ocrStats: { matched: 0, total: 0, majority: 0 },
    validationFailures: [],
  })
}

describe('レポートのエスケープ（S3-BOT-08）', () => {
  it('OCR を一度も呼ばなかったときはモデル行を出さない', () => {
    const body = reportWithoutOcr()

    expect(body).toContain(`実行: ${RUN_AT}`)
    expect(body).not.toContain('モデル:')
    expect(body).not.toContain('フォールバックモデル使用')
  })

  it('画像 URL の括弧を percent encode して、リンクの閉じ位置を外から動かせないようにする', () => {
    const plan: FilePlan = {
      op: 'create',
      fileName: 'timetable_weekday.json',
      kind: 'regular',
      sourceUrl: 'https://www.fukuyama-u.ac.jp/a.jpg?x=(evil)',
      timetable: timetable('timetable_weekday'),
      counts: { station: 1, campus: 1 },
    }
    const body = report({ files: [plan] })
    expect(body).toContain('https://www.fukuyama-u.ac.jp/a.jpg?x=%28evil%29')
    // 素の `)` が残るとリンクがそこで閉じ、後続の文字が本文へ漏れる
    expect(body).not.toContain('a.jpg?x=(evil)')
  })

  // 2026-12-13 の監査の F077: HTML 化したときに href の属性値から外へ出られないようにする
  it('画像 URL の引用符（" と \'）も percent encode する', () => {
    const plan: FilePlan = {
      op: 'create',
      fileName: 'timetable_weekday.json',
      kind: 'regular',
      sourceUrl: `https://www.fukuyama-u.ac.jp/a.jpg?x="onmouseover=x'`,
      timetable: timetable('timetable_weekday'),
      counts: { station: 1, campus: 1 },
    }
    const body = report({ files: [plan] })
    expect(body).toContain('https://www.fukuyama-u.ac.jp/a.jpg?x=%22onmouseover=x%27')
    expect(body).not.toContain('"onmouseover')
    expect(body).not.toContain("onmouseover=x'")
  })

  it('テーブルのセルに入る値の `|` を逃がして列を割られないようにする', () => {
    const plan: FilePlan = {
      op: 'create',
      // 実運用のファイル名に | は入らないが、値の出所が変わっても表が壊れないことを固定する
      fileName: 'timetable_|_weekday.json',
      kind: 'regular',
      timetable: timetable('timetable_weekday'),
      counts: { station: 1, campus: 1 },
    }
    const body = report({ files: [plan] })
    const row = body.split('\n').find((l) => l.includes('weekday.json'))!
    expect(row).toContain('\\|')
    // 見出し（| 種別 | ファイル | 操作 | 便数 | 元画像 |）と同じ 5 列のままであること
    expect(row.split(/(?<!\\)\|/).length).toBe(7)
  })

  it('年推定テーブルの掲載原文に含まれる `|` と改行を逃がす', () => {
    const link: ClassifiedLink = {
      url: 'https://www.fukuyama-u.ac.jp/a.jpg',
      rawHref: 'https://www.fukuyama-u.ac.jp/a.jpg',
      anchorText: '時刻表はコチラ',
      lineText: '9月1日 | 改行\nあり',
      normalizedLine: '9月1日 | 改行\nあり',
      kind: 'event',
      dates: ['2026-09-01'],
      yearGuessed: true,
    }
    const body = report({ links: [link] })
    const row = body.split('\n').find((l) => l.includes('9月1日'))!
    expect(row).toContain('\\|')
    expect(row).toContain('改行 あり')
  })

  it('警告文の改行を畳んで箇条書きを割らない', () => {
    expect(formatWarning({ level: 'warn', code: 'x', message: '1行目\n2行目' })).toBe('1行目 2行目')
    expect(formatWarning({ level: 'warn', code: 'x', message: 'a', url: 'https://e.example/\nb' })).toBe(
      'a（https://e.example/ b）'
    )
  })

  it('単独の CR・NEL・行区切り・段落区切り・制御文字・DEL も 1 つの空白にする（CRLF は 1 つ）', () => {
    const message = 'a\r\nb\rc\u0085d\u2028e\u2029f\u0000g\u001bh\u007fi\tj'
    expect(formatWarning({ level: 'warn', code: 'x', message })).toBe('a b c d e f g h i j')
  })
})

/**
 * Codex レビュー SEC-20260912-02。レポートは convert_markdown: true で HTML メールになり、
 * Showdown は raw HTML を素通しする。掲載ページ由来の文字列に HTML タグや Markdown の
 * リンク記法が入っても、本文の構造・リンク先・画像を変えられないことを固定する。
 */
describe('外部文字列の HTML / Markdown エスケープ（SEC-20260912-02）', () => {
  const HTML = '<img src="https://evil.example/x.png" onerror="alert(1)">'
  const LINK = '[大学ページ](https://evil.example/phish)'

  it('元のバックスラッシュで Markdown のリンク・強調 escape を相殺させない', () => {
    const message = String.raw`\[大学ページ\](https://evil.example/phish) \_強調\_ \*強調\*`
    const body = report({ warnings: [{ level: 'warn', code: 'x', message }] })
    // 元の slash は2つ、角括弧・強調記号の escape は1つ。計3つで記法の復活を防ぐ。
    expect(body).toContain(String.raw`\\\[大学ページ\\\](https://evil.example/phish) \\\_強調\\\_ \\\*強調\\\*`)
  })

  it('警告文に含まれる HTML タグとリンク記法を逃がす', () => {
    const body = report({
      warnings: [
        { level: 'warn', code: 'x', message: `分類不能: 「${HTML} ${LINK}」`, url: 'https://www.fukuyama-u.ac.jp/<a>.jpg' },
        { level: 'info', code: 'y', message: `参考 ${HTML}` },
      ],
    })
    expect(body).toContain('&lt;img src="https://evil.example/x.png" onerror="alert(1)"&gt;')
    expect(body).toContain('\\[大学ページ\\](https://evil.example/phish)')
    expect(body).toContain('https://www.fukuyama-u.ac.jp/&lt;a&gt;.jpg')
    expect(body).not.toContain('<img')
    expect(body).not.toContain('[大学ページ](')
  })

  it('検証エラー（OCR のラベル・画像 URL を含む）も逃がす', () => {
    const body = report({ validationFailures: [`ダイヤ種別ラベル「<script>x</script>」を振り分けられません（元画像: https://a.example/?a=1&b=2）`] })
    expect(body).toContain('&lt;script&gt;x&lt;/script&gt;')
    expect(body).toContain('?a=1&amp;b=2')
    expect(body).not.toContain('<script>')
  })

  /**
   * 2026-09-12 に受信した実際の通知メールで、警告文の `timetable_weekday / timetable_holiday` が
   * 「timetableweekday / timetableholiday」と `_` を失って届いていた。Showdown は単語の途中の
   * `_` も強調記法として扱うため、`_weekday / timetable_` が斜体になっていた。
   */
  it('時刻表 ID・ファイル名の `_` を逃がして、HTML 化で斜体にならないようにする', () => {
    const plan: FilePlan = {
      op: 'update',
      fileName: 'timetable_vacation_summer_weekday.json',
      kind: 'vacation',
      timetable: timetable('timetable_vacation_summer_weekday'),
      counts: { station: 1, campus: 1 },
    }
    const body = report({
      files: [plan],
      overrideChanges: [{ date: '2026-08-17', op: 'add', id: 'timetable_vacation_summer_weekday' }],
      deletions: ['timetable_event_20260823.json'],
      warnings: [
        {
          level: 'warn',
          code: 'regular_link_missing',
          message: '既存の timetable_weekday / timetable_holiday は変更しません',
        },
      ],
    })
    expect(body).toContain('timetable\\_weekday / timetable\\_holiday')
    expect(body).toContain('| vacation | timetable\\_vacation\\_summer\\_weekday.json | 更新 |')
    expect(body).toContain('### timetable\\_vacation\\_summer\\_weekday.json（更新）')
    expect(body).toContain('- 追加: 2026-08-17 → timetable\\_vacation\\_summer\\_weekday')
    // runAt（2026-08-18）より後の日付のファイルの削除なので、理由は「掲示から外れた」（v1.16）
    expect(body).toContain('- timetable\\_event\\_20260823.json（掲示から外れた）')
    // 逃がしていない ID・ファイル名が残っていないこと
    expect(body).not.toContain('timetable_weekday')
    expect(body).not.toContain('timetable_vacation')
    expect(body).not.toContain('timetable_event')
  })

  it('年推定テーブルの掲載原文と override の理由も逃がす', () => {
    const link: ClassifiedLink = {
      url: 'https://www.fukuyama-u.ac.jp/a.jpg',
      rawHref: 'https://www.fukuyama-u.ac.jp/a.jpg',
      anchorText: '時刻表はコチラ',
      lineText: `9月1日 ${HTML}`,
      normalizedLine: `9月1日 ${HTML}`,
      kind: 'event',
      dates: ['2026-09-01'],
      yearGuessed: true,
    }
    const body = report({
      links: [link],
      overrideChanges: [{ date: '2026-09-01', op: 'skip', id: 'timetable_event_20260901', reason: `手動キーと衝突（既存値: ${HTML}）` }],
    })
    expect(body).not.toContain('<img')
    expect(body.match(/&lt;img/g)).toHaveLength(2)
  })
})

/**
 * 削除ファイルの理由（v1.16）。未来日のファイルの削除は利用者に影響するので、
 * 「適用日経過」と「掲示から外れた（中止・延期・日付の撤去）」を取り違えて書かないことを守る。
 */
describe('削除ファイルの理由（v1.16）', () => {
  function deletionLines(body: string): string[] {
    return body.split('\n').filter((l) => l.startsWith('- timetable\\_event'))
  }

  it('runAt より前の日付のファイルは「適用日経過」', () => {
    const body = report({ deletions: ['timetable_event_20260817.json'] })
    expect(deletionLines(body)).toEqual(['- timetable\\_event\\_20260817.json（適用日経過）'])
  })

  it('runAt 以降（当日を含む）の日付のファイルは「掲示から外れた」', () => {
    const body = report({ deletions: ['timetable_event_20260818.json', 'timetable_event_20260901.json'] })
    expect(deletionLines(body)).toEqual([
      '- timetable\\_event\\_20260818.json（掲示から外れた）',
      '- timetable\\_event\\_20260901.json（掲示から外れた）',
    ])
  })

  it('過去と未来が混在しても行ごとに理由を分ける', () => {
    const body = report({ deletions: ['timetable_event_20260801.json', 'timetable_event_20261003.json'] })
    expect(deletionLines(body)).toEqual([
      '- timetable\\_event\\_20260801.json（適用日経過）',
      '- timetable\\_event\\_20261003.json（掲示から外れた）',
    ])
  })
})

/**
 * FR-9【v1.16】取り込めなかったイベントの日を特別ダイヤにしたことを通知に出す。
 * 節は calendar で実際に special を put した日（specialDates）があるときだけ出し、
 * 掲載ページ由来の行テキスト・理由はセルとして逃がす。
 */
describe('特別ダイヤにした日（取り込み失敗）の節（FR-9 v1.16）', () => {
  const HEADING = '### 特別ダイヤにした日（取り込み失敗）'
  const CHECK = '- [ ] 特別ダイヤにした日（取り込み失敗）の元画像'

  it('failedEvents が無い・specialDates が空なら節も確認項目も出さない', () => {
    for (const failedEvents of [
      undefined,
      [],
      // 手動キー・suppressed で special を put しなかった日は誤報しない
      [{ url: 'https://www.fukuyama-u.ac.jp/a.jpg', line: '10月16日', reason: 'x', retry: true, specialDates: [] }],
    ]) {
      const body = report({ failedEvents })
      expect(body).not.toContain(HEADING)
      expect(body).not.toContain(CHECK)
    }
  })

  it('specialDates がある失敗だけを表に出し、確認する点に行を足す', () => {
    const body = report({
      failedEvents: [
        {
          url: 'https://www.fukuyama-u.ac.jp/1016.jpg',
          line: '● 学外行事 10月16日（金）',
          reason: 'Gemini の呼び出しに失敗しました: 503 UNAVAILABLE',
          retry: true,
          specialDates: ['2026-10-16'],
        },
        {
          url: 'https://www.fukuyama-u.ac.jp/x.jpg',
          line: '出さない行',
          reason: 'x',
          retry: true,
          specialDates: [],
        },
      ],
    })
    expect(body).toContain(HEADING)
    expect(body).toContain('| 日付 | 掲示 | 理由 | 次回 |')
    expect(body).toContain('| 2026-10-16 | ● 学外行事 10月16日（金） | Gemini の呼び出しに失敗しました: 503 UNAVAILABLE | 翌日以降に再読取り |')
    expect(body).not.toContain('出さない行')
    expect(body).toContain(CHECK)
    // 確認する点の節の中にあること
    expect(body.indexOf(CHECK)).toBeGreaterThan(body.indexOf('## 確認する点'))
  })

  it('retry が false（画像の内容による拒否）は「画像が変わるまで読み直さない」と書き、複数日をまとめる', () => {
    const body = report({
      failedEvents: [
        {
          url: 'https://www.fukuyama-u.ac.jp/2026-1011.1012.jpg',
          line: '薬学ワークショップ 10月11日（日）・12日（月・祝）',
          reason: '日付ごとに別の表がある',
          retry: false,
          specialDates: ['2026-10-11', '2026-10-12'],
        },
      ],
    })
    const row = body.split('\n').find((l) => l.startsWith('| 2026-10-11'))!
    expect(row).toContain('| 2026-10-11, 2026-10-12 |')
    expect(row).toContain('| 画像が変わるまで読み直さない |')
    expect(row).not.toContain('翌日以降に再読取り')
  })

  it('掲示の行テキスト・理由の `|`・改行・HTML・`_` を逃がして表を割らない', () => {
    const body = report({
      failedEvents: [
        {
          url: 'https://www.fukuyama-u.ac.jp/a.jpg',
          line: '● 行事 | 10月16日\n<img src=x onerror=alert(1)>',
          reason: 'timetable_event_20261016 [x](https://evil.example/)',
          retry: true,
          specialDates: ['2026-10-16'],
        },
      ],
    })
    const row = body.split('\n').find((l) => l.startsWith('| 2026-10-16'))!
    expect(row).toContain('● 行事 \\| 10月16日 &lt;img src=x onerror=alert(1)&gt;')
    expect(row).toContain('timetable\\_event\\_20261016 \\[x\\](https://evil.example/)')
    // 見出し（| 日付 | 掲示 | 理由 | 次回 |）と同じ 4 列のままであること
    expect(row.split(/(?<!\\)\|/).length).toBe(6)
    expect(body).not.toContain('<img')
  })

  // 【v1.26】長期休暇は最長 92 日あるので、日付を並べずに期間と日数で書く
  it('取り込めなかった長期休暇は、期間と日数で同じ表に出す', () => {
    const dates = ['2026-12-22', '2026-12-23', '2026-12-24']
    const body = report({
      failedVacations: [
        {
          url: 'https://www.fukuyama-u.ac.jp/winter.jpg',
          line: '冬季休業 12月22日～1月4日',
          reason: 'OCR に失敗しました',
          retry: true,
          period: { start: '2026-12-22', end: '2027-01-04' },
          dates,
          specialDates: dates.slice(0, 2),
        },
      ],
    })
    expect(body).toContain(HEADING)
    expect(body).toContain(
      '| 2026-12-22〜2027-01-04（今日以降 3 日のうち 2 日） | 冬季休業 12月22日～1月4日 | OCR に失敗しました | 翌日以降に再読取り |',
    )
    expect(body).not.toContain('2026-12-23')
    expect(body).toContain(CHECK)
  })

  it('特別ダイヤにできた日が無い長期休暇は、節に出さない', () => {
    const body = report({
      failedVacations: [
        {
          url: 'https://www.fukuyama-u.ac.jp/winter.jpg',
          line: '冬季休業',
          reason: 'x',
          retry: true,
          period: { start: '2026-12-22', end: '2026-12-23' },
          dates: ['2026-12-22', '2026-12-23'],
          specialDates: [],
        },
      ],
    })
    expect(body).not.toContain(HEADING)
    expect(body).not.toContain(CHECK)
  })
})

describe('取り消し手順の一貫性（S2-BOT-06）', () => {
  const text = rollbackSection().join('\n')

  it('revert だけでは翌日また反映されることを明示する', () => {
    expect(text).toContain('翌日の実行で同じ画像を読み直し')
  })

  it('再公開を止める手段（手動 override / ワークフロー停止）を示す', () => {
    expect(text).toContain('timetable_special')
    expect(text).toContain('Disable')
  })

  it('state キーの削除を「停止手段」として書かない', () => {
    expect(text).toContain('停止手段ではない')
    // 旧文面の危険な誘導が残っていないこと
    expect(text).not.toContain('消さないと再取得されない')
  })

  it('イベントはキーの削除では読み直されないことを書く（2026-12-13 の監査の F106）', () => {
    // state のどの derived にも無い既存の event ファイルは人の手置きとみなす（calendar.ts の isManualEventDate）。
    // キーを消すと、その日は取得も OCR もされず（detectChanges）、特別ダイヤと warn になる（plan.ts）
    expect(text).toContain('`regular` / `vacations.<season>`）を')
    expect(text).toContain('`events.<日付>`）は、時刻表ファイルが残っている間はキーを消しても読み直されない')
    expect(text).toContain('イベントの誤りは時刻表ファイルを手で直す')
  })
})

describe('反映済みの知らせと取り消し手順は、本体ではなく末尾に置く', () => {
  // Bot がレポートを書くのは push の前。本体に入れると、失敗した回や差分の無い回のメールにも付く
  it('レポート本体には入らない', () => {
    const body = report()
    expect(body).not.toContain('反映済み')
    expect(body).not.toContain('取り消したいとき')
  })

  it('末尾に、反映済みの知らせと取り消し手順が入る', () => {
    const footer = buildAppliedFooter()
    expect(footer).toContain('すでに本番（main）へ反映済みです')
    // 確かめているのは push まで。Pages のビルドは見ていないことを書く
    expect(footer).toContain('ビルドの成否は確かめていません')
    expect(footer).toContain(rollbackSection().join('\n'))
  })

  it('本体の直後に足すと、修正前の本文と同じ並びになる（箇条書きとのあいだに空行が入る）', () => {
    // ワークフローは cat で 2 つのファイルをそのままつなぐ
    const mail = report() + buildAppliedFooter()
    expect(mail).toContain(
      '- [ ] override の日付・参照先\n\n問題がなければ何もする必要はありません。すでに本番（main）へ反映済みです。',
    )
    expect(mail).toContain('確かめていません）。\n\n## 取り消したいとき\n')
  })
})

describe('GITHUB_STEP_SUMMARY の外部由来文字列（I7）', () => {
  // GitHub はジョブサマリーを Markdown として描画する。偽リンク・リモート画像・偽見出しで表示を改変させない
  const base = { today: '2026-11-01', dryRun: false, files: [], overrideChanges: [], deletions: [], validationFailures: [] }

  it('警告文の HTML・リンク記法・改行を逃がす', () => {
    const lines = buildStepSummary({
      ...base,
      links: [],
      warnings: [
        {
          level: 'warn',
          code: 'x',
          message: '<img src=https://evil.example/p.gif>[公式](https://evil.example)\r\n## 偽見出し',
          url: 'https://a.example/x_(1).jpg',
        },
      ],
    })
    const text = lines.join('\n')
    expect(text).not.toContain('<img')
    expect(text).not.toContain('[公式](')
    expect(text).not.toMatch(/\n## 偽見出し/)
    expect(text).toContain('&lt;img')
    expect(text).toContain('\\[公式\\]')
    // 1 件の警告は 1 行に収まる（改行で Markdown の行を割らない）
    expect(lines.filter((l) => l.includes('偽見出し'))).toHaveLength(1)
  })

  it('「要手動確認」は検証の失敗と warn の和で、メール本文と同じ項目が並ぶ', () => {
    const validationFailures = ['便の順序が崩れています']
    const warnings = [
      { level: 'warn' as const, code: 'x', message: '掲示が読めません' },
      { level: 'info' as const, code: 'y', message: '参考の知らせ' },
    ]
    const summary = buildStepSummary({ ...base, links: [], validationFailures, warnings })
    expect(summary).toContain('- 要手動確認: 2 件')
    expect(summary).toContain('- 便の順序が崩れています')
    expect(summary).toContain('- 掲示が読めません')
    expect(summary.join('\n')).not.toContain('参考の知らせ')

    // メール本文の「要手動確認」の節と、同じ項目が同じ順で並ぶ
    const mail = report({ validationFailures, warnings }).split('\n')
    const start = mail.indexOf('## ⚠ 要手動確認')
    expect(mail.slice(start + 1, start + 3)).toEqual(['- 便の順序が崩れています', '- 掲示が読めません'])
  })

  it('年推定の掲示行（link.line）も逃がす', () => {
    const text = buildStepSummary({
      ...base,
      warnings: [],
      links: [{ line: '● 行事 <b>x</b> [a](https://evil.example)', dates: ['2026-11-03'], yearGuessed: true }],
    }).join('\n')
    expect(text).not.toContain('<b>')
    expect(text).toContain('&lt;b&gt;x&lt;/b&gt;')
    expect(text).toContain('\\[a\\]')
  })
})

describe('全便運休にした日（運休の注記。FR-2 の 7【v1.33】）', () => {
  it('Bot が全便運休にした日がある注記だけを表にし、掲載ページ由来の文を escape する', () => {
    const body = report({
      closureNotes: [
        { line: '※ 10月20日（火）は運休 | <img src=x> [a](https://evil.example)', via: '規則', closedDates: ['2026-10-20'] },
        { line: '手動の指定で埋まった注記', via: '規則', closedDates: [] },
      ],
    })
    expect(body).toContain('### 全便運休にした日（運休の注記）')
    expect(body).toContain('| 2026-10-20 | ※ 10月20日（火）は運休 \\| &lt;img src=x&gt; \\[a\\](https://evil.example) | 規則 |')
    expect(body).not.toContain('<img')
    expect(body).not.toContain('手動の指定で埋まった注記')
    expect(body).toContain('全便運休にした日（運休の注記）が、掲載ページの注記と合っているか')
  })

  it('全便運休にした日が無ければ、節も確認する点も出さない', () => {
    const body = report({ closureNotes: [{ line: 'x', closedDates: [] }] })
    expect(body).not.toContain('全便運休にした日')
  })

  it('取り消し手順に、運休の注記の日は revert ではなく値の書き換えで直すことを書く', () => {
    const text = rollbackSection().join('\n')
    expect(text).toContain('revert しても')
    expect(text).toContain('正しい時刻表の ID に書き換える')
  })
})