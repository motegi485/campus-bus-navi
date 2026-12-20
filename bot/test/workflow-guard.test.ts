/**
 * .github/workflows/timetable-sync.yml の安全対策が消えていないことを静的に検査する。
 *
 * ワークフローは GitHub Actions 上でしか実走できないため、ここでは YAML の文面を読む。
 * - コミット対象の許可リスト（ALLOWED_PATHS_RE）が files.ts の書込みホワイトリストと一致すること
 * - token の復元（trap）、hook の無効化、install スクリプトの無効化、改名検出の無効化が残っていること
 * - run ブロックへ ${{ github.ref }} を直接展開していないこと（スクリプト注入の防止）
 * - 全ワークフローの action の SHA 固定と checkout の persist-credentials: false
 * - permissions・Guard ref・push の ref 条件・timeout と runDeadlineMs の対応
 * - Validate data のステップと、rebase 後の verify_tree での検証器の再実行
 * - 全ワークフローの setup-node が .node-version を読むこと、ci.yml の権限（contents: read だけ）と秘密情報の不参照
 * - Detect diff の後始末の判定（grep -vE の正規表現を取り出し、git status --porcelain の行に当てる）
 * - どのワークフローも pull_request_target を使わないこと
 */
import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { repoPath, isWritableTimetableFile } from '../src/files.js'
import { CONFIG } from '../src/config.js'

const WORKFLOW_PATH = repoPath('.github', 'workflows', 'timetable-sync.yml')
const yml = readFileSync(WORKFLOW_PATH, 'utf-8').replace(/\r\n/g, '\n')

/** yml から ALLOWED_PATHS_RE='...' を抜き出して RegExp にする（ERE の構文はこの範囲で JS と互換） */
function loadAllowedPathsRe(): RegExp {
  const m = yml.match(/^\s*ALLOWED_PATHS_RE='([^']+)'\s*$/m)
  if (!m) throw new Error('ALLOWED_PATHS_RE がワークフローに見つかりません')
  return new RegExp(m[1]!)
}

/** `run: |` ブロックの本文行だけを集める（インデントで終端を判定する） */
function runBlockLines(): string[] {
  const lines = yml.split('\n')
  const out: string[] = []
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i]!.match(/^(\s*)(?:-\s+)?run:\s*(.*)$/)
    if (!m) continue
    const keyIndent = m[1]!.length
    const rest = m[2]!
    if (!/^[|>]/.test(rest)) {
      out.push(rest) // 1 行の run
      continue
    }
    for (let j = i + 1; j < lines.length; j++) {
      const line = lines[j]!
      if (line.trim() === '') continue
      const indent = line.length - line.trimStart().length
      if (indent <= keyIndent) break
      out.push(line)
    }
  }
  return out
}

describe('timetable-sync.yml: コミット対象の許可リスト', () => {
  const re = loadAllowedPathsRe()

  it.each([
    'public/data/calendar_rules.json',
    'public/data/timetables/timetable_weekday.json',
    'public/data/timetables/timetable_holiday.json',
    'public/data/timetables/timetable_vacation_spring_weekday.json',
    'public/data/timetables/timetable_vacation_spring_holiday.json',
    'public/data/timetables/timetable_vacation_summer_weekday.json',
    'public/data/timetables/timetable_vacation_summer_holiday.json',
    'public/data/timetables/timetable_vacation_winter_weekday.json',
    'public/data/timetables/timetable_vacation_winter_holiday.json',
    'public/data/timetables/timetable_event_20261031.json',
    'bot/state.json',
    'bot/holidays.json',
  ])('Bot の書込み対象 %s は受理する', (p) => {
    expect(re.test(p)).toBe(true)
  })

  it.each([
    'public/data/news.json',
    'public/data/_examples/timetable_sample.json',
    'public/data/timetables/timetable_closed.json',
    'public/data/timetables/timetable_special.json',
    'public/data/timetables/timetable_vacation_obon.json',
    'public/data/timetables/timetable_event_2026103.json',
    'public/data/timetables/timetable_event_202610311.json',
    'public/data/timetables/timetable_weekday.json.bak',
    'public/data/timetables/sub/timetable_weekday.json',
    'public/data/calendar_rules.json.orig',
    '"public/data/timetables/timetable_event_2026\\343\\201\\202.json"',
    'xpublic/data/calendar_rules.json',
    'scripts/validate-data.mjs',
    '.github/workflows/timetable-sync.yml',
    'bot/src/index.ts',
    'bot/package.json',
    'public/sw.js',
    'public/_headers',
  ])('書込み対象外 %s は拒否する', (p) => {
    expect(re.test(p)).toBe(false)
  })

  it('timetables/ 配下の判定が files.ts の isWritableTimetableFile と一致する（二重管理の同期）', () => {
    const names = [
      'timetable_weekday.json',
      'timetable_holiday.json',
      ...(['spring', 'summer', 'winter', 'obon', 'autumn'] as const).flatMap((s) => [
        `timetable_vacation_${s}_weekday.json`,
        `timetable_vacation_${s}_holiday.json`,
      ]),
      'timetable_vacation_obon.json',
      'timetable_event_20261031.json',
      'timetable_event_19991231.json',
      'timetable_event_2026103.json',
      'timetable_event_202610311.json',
      'timetable_event_YYYYMMDD.json',
      'timetable_closed.json',
      'timetable_special.json',
      'timetable_sample.json',
      'timetable_weekday.json.bak',
      'timetable_Weekday.json',
      'news.json',
      'calendar_rules.json',
      ...CONFIG.protectedFiles,
    ]
    for (const name of names) {
      expect(re.test(`public/data/timetables/${name}`), name).toBe(isWritableTimetableFile(name))
    }
  })

  it('timetables/ 以外の許可パスが config.ts の書込み先と一致する', () => {
    for (const p of [CONFIG.calendarRulesPath, CONFIG.statePath, CONFIG.holidaysCachePath]) {
      expect(re.test(p), p).toBe(true)
    }
    expect(re.test(`${CONFIG.dataDir}/timetable_weekday.json`)).toBe(true)
    // レポートは gitignore 下で、コミット対象ではない
    expect(re.test(CONFIG.reportPath)).toBe(false)
  })

  it('許可リストはステージ後と rebase 後の両方で check_paths により検査される', () => {
    expect(yml).toMatch(/git diff --cached --name-only --no-renames \| check_paths/)
    expect(yml).toMatch(/changed=\$\(git diff --name-only --no-renames "\$base" HEAD\)/)
    expect(yml).toMatch(/printf '%s\\n' "\$changed" \| check_paths/)
    // 旧来の public/data 全体を通す正規表現が残っていない
    expect(yml).not.toContain("grep -qvE '^(public/data/|")
  })
})

describe('timetable-sync.yml: push ステップの堅牢化', () => {
  it('token 入りの remote URL を EXIT / INT / TERM で必ず戻す', () => {
    expect(yml).toMatch(/restore_remote\(\) \{/)
    expect(yml).toMatch(/^\s*trap restore_remote EXIT\s*$/m)
    expect(yml).toMatch(/^\s*trap 'exit 130' INT TERM\s*$/m)
    // trap は token を差す行より前に置く
    const trapAt = yml.indexOf('trap restore_remote EXIT')
    const tokenAt = yml.indexOf('x-access-token:${GH_TOKEN}')
    expect(trapAt).toBeGreaterThan(-1)
    expect(tokenAt).toBeGreaterThan(trapAt)
  })

  it('push ステップ全体で git hook を無効にする（GIT_CONFIG_* 経由の core.hooksPath）', () => {
    expect(yml).toMatch(/^\s*export GIT_CONFIG_COUNT=1\s*$/m)
    expect(yml).toMatch(/^\s*export GIT_CONFIG_KEY_0=core\.hooksPath\s*$/m)
    expect(yml).toMatch(/^\s*export GIT_CONFIG_VALUE_0=\/dev\/null\s*$/m)
    // 最初の git 呼び出し（git config user.name）より前に置く
    const hooksAt = yml.indexOf('GIT_CONFIG_KEY_0=core.hooksPath')
    const firstGitAt = yml.indexOf('git config user.name')
    expect(hooksAt).toBeGreaterThan(-1)
    expect(firstGitAt).toBeGreaterThan(hooksAt)
  })

  it('依存のインストールで lifecycle スクリプトを実行しない', () => {
    expect(yml).toMatch(/run: npm ci --ignore-scripts\s*$/m)
    expect(yml).not.toMatch(/run: npm ci\s*$/m)
  })

  it('run ブロックに ${{ github.ref }} を直接展開しない（env 経由にする）', () => {
    const lines = runBlockLines()
    expect(lines.length).toBeGreaterThan(10)
    for (const line of lines) {
      expect(line, line).not.toMatch(/\$\{\{\s*github\.ref\s*\}\}/)
      expect(line, line).not.toMatch(/\$\{\{\s*github\.head_ref\s*\}\}/)
    }
    // Guard ref は env: REF で受け取る
    expect(yml).toMatch(/REF: \$\{\{ github\.ref \}\}/)
  })
})

/**
 * `- name: <name>` から次のステップ（`- name:` でも `- uses:` でも）の手前までを抜き出す。
 * 見つからなければ失敗させる（黙って空文字を検査しない）。
 */
function stepBlock(name: string, source: string = yml): string {
  const start = source.indexOf(`\n      - name: ${name}\n`)
  expect(start, name).toBeGreaterThan(-1)
  const next = source.indexOf('\n      - ', start + 1)
  return source.slice(start + 1, next === -1 ? undefined : next)
}

/** ステップの `if: ${{ ... }}` の中身を取り出す */
function stepIf(step: string): string {
  const m = step.match(/^\s*if: \$\{\{ (.+) \}\}\s*$/m)
  expect(m, step.split('\n')[0]).not.toBeNull()
  return m![1]!
}

function composeStep(): string {
  return stepBlock('Compose notification')
}

describe('timetable-sync.yml: 反映済みの知らせと取り消し手順の出し分け', () => {
  it('push の結果（committed）を env 経由で受け取る', () => {
    expect(composeStep()).toMatch(/^\s*COMMITTED: \$\{\{ steps\.push\.outputs\.committed \}\}\s*$/m)
    // push のステップが committed を出力している
    expect(yml).toMatch(/^\s*echo "committed=true" >> "\$GITHUB_OUTPUT"\s*$/m)
  })

  it('末尾を付けるのは、利用者向けのデータが変わり、かつ push できた回だけ', () => {
    const step = composeStep()
    const footer = CONFIG.appliedFooterPath
    // state.json だけのコミットでも committed は true になるので、data_changed と両方を見る
    expect(step).toContain(
      `if [ "$DATA_CHANGED" = "true" ] && [ "$COMMITTED" = "true" ] && [ -f ${footer} ]; then\n` +
        `            cat ${footer} >> "$body"\n` +
        '          fi',
    )
    // 条件の外で末尾を足す行が無い（Bot の config.ts のパスと同じファイルを、この 1 か所だけが読む）
    expect(step.split(footer).length - 1).toBe(2)
  })

  it('末尾のファイルはコミット対象ではない', () => {
    expect(loadAllowedPathsRe().test(CONFIG.appliedFooterPath)).toBe(false)
  })
})

describe('timetable-sync.yml: 失敗メールの判定と、止まったステップの表示', () => {
  it('4 つのステップの outcome を env 経由で受け取る', () => {
    const step = composeStep()
    for (const [name, id] of [
      ['SYNC_OUTCOME', 'sync'],
      ['VALIDATE_OUTCOME', 'validate'],
      ['DIFF_OUTCOME', 'diff'],
      ['PUSH_OUTCOME', 'push'],
    ]) {
      expect(step, name).toMatch(new RegExp(`^\\s*${name}: \\$\\{\\{ steps\\.${id}\\.outcome \\}\\}\\s*$`, 'm'))
      // その id のステップが実在する
      expect(yml, id).toMatch(new RegExp(`^\\s*id: ${id}\\s*$`, 'm'))
    }
  })

  it('失敗の判定は sync・validate・diff・push のすべてを見る', () => {
    // Detect diff が失敗すると push は skipped になる。diff を見ないと失敗メールにならない
    expect(composeStep()).toContain(
      'if [ "$SYNC_OUTCOME" != "success" ] || [ "$VALIDATE_OUTCOME" = "failure" ] || [ "$DIFF_OUTCOME" = "failure" ] || [ "$PUSH_OUTCOME" = "failure" ]; then\n' +
        '            failed=yes\n',
    )
  })

  it('止まったステップの一覧は、失敗の分岐の中だけで出す', () => {
    const step = composeStep()
    const start = step.indexOf('if [ "$failed" = "yes" ]; then\n              echo\n')
    expect(start).toBeGreaterThan(-1)
    const block = step.slice(start, step.indexOf('\n            fi\n', start))
    for (const name of ['SYNC_OUTCOME', 'VALIDATE_OUTCOME', 'DIFF_OUTCOME', 'PUSH_OUTCOME']) {
      expect(block, name).toContain(`$(outcome_label "$${name}")`)
    }
    // 言い換えた語だけを出す。分岐の外に outcome_label の呼び出しは無い
    expect(step.split('$(outcome_label ').length - 1).toBe(4)
  })
})

describe('timetable-sync.yml: 実行成果物の保存', () => {
  const uploadStep = (): string => stepBlock('Upload run artifacts')

  it('隠しディレクトリ bot/.out を成果物に含める（既定では除外され 1 件も残らなかった）', () => {
    const step = uploadStep()
    expect(step).toMatch(/^\s*path: bot\/\.out\/\*\*\s*$/m)
    expect(step).toMatch(/^\s*include-hidden-files: true\s*$/m)
  })

  it('対象パスは bot/.out に限る（.git などほかの隠しファイルを上げない）', () => {
    const paths = [...uploadStep().matchAll(/^\s*path: (.+)$/gm)].map((m) => m[1]!.trim())
    expect(paths).toEqual(['bot/.out/**'])
  })
})

/** コメント行を除いたワークフローの本文（コメントの中の語に一致させない） */
function withoutComments(text: string): string {
  return text
    .split('\n')
    .filter((l) => !/^\s*#/.test(l))
    .join('\n')
}

describe('.github/workflows の全ワークフロー: action の固定と checkout の資格情報', () => {
  const dir = repoPath('.github', 'workflows')
  const files = readdirSync(dir).filter((f) => /\.ya?ml$/.test(f))
  const read = (file: string): string => withoutComments(readFileSync(join(dir, file), 'utf-8').replace(/\r\n/g, '\n'))

  it('一覧に timetable-sync.yml が入っている（空の一覧で素通りさせない）', () => {
    expect(files).toContain('timetable-sync.yml')
    expect(files).toContain('ci.yml')
  })

  it.each(files)('%s: setup-node の版は .node-version から読み、版を直書きしない', (file) => {
    const text = read(file)
    const at = [...text.matchAll(/uses: actions\/setup-node@/g)].map((m) => m.index!)
    expect(at.length).toBeGreaterThan(0)
    for (const i of at) {
      const start = text.lastIndexOf('\n      - ', i)
      const next = text.indexOf('\n      - ', i)
      expect(text.slice(start, next === -1 ? undefined : next)).toMatch(/^\s*node-version-file: \.node-version\s*$/m)
    }
    expect(text).not.toMatch(/^\s*node-version:/m)
  })

  it.each(files)('%s: pull_request_target を使わない（外部の PR に書込み権限と秘密情報を渡さない）', (file) => {
    expect(read(file)).not.toMatch(/pull_request_target/)
  })

  it.each(files)('%s: uses の action はすべて full commit SHA で固定し、版をコメントで添える', (file) => {
    const uses = [...read(file).matchAll(/^\s*(?:-\s+)?uses:\s*(.+)$/gm)].map((m) => m[1]!.trim())
    expect(uses.length).toBeGreaterThan(0)
    for (const u of uses) {
      expect(u, u).toMatch(/^[\w.-]+\/[\w./-]+@[0-9a-f]{40} # v\S+$/)
    }
  })

  it.each(files)('%s: checkout は資格情報を残さない（persist-credentials: false）', (file) => {
    const text = read(file)
    // `- uses:` の形でも、`- name:` の下に `uses:` を書く形でも拾う
    const at = [...text.matchAll(/uses: actions\/checkout@/g)].map((m) => m.index!)
    if (file === 'timetable-sync.yml') expect(at.length).toBeGreaterThan(0)
    for (const i of at) {
      const start = text.lastIndexOf('\n      - ', i)
      const next = text.indexOf('\n      - ', i)
      expect(text.slice(start, next === -1 ? undefined : next)).toMatch(/^\s*persist-credentials: false\s*$/m)
    }
  })
})

describe('ci.yml: 検査だけの権限', () => {
  const code = withoutComments(readFileSync(repoPath('.github', 'workflows', 'ci.yml'), 'utf-8').replace(/\r\n/g, '\n'))

  it('permissions は最上位の contents: read の 1 行だけで、job ごとの permissions を持たない', () => {
    const m = code.match(/^permissions:\n((?: {2,}.+\n)+)/m)
    expect(m).not.toBeNull()
    expect(m![1]!.trimEnd().split('\n').map((l) => l.trim())).toEqual(['contents: read'])
    expect(code.match(/^\s*permissions:/gm)).toHaveLength(1)
  })

  it('秘密情報を参照しない', () => {
    expect(code).not.toMatch(/secrets\./)
  })
})

/**
 * Detect diff の `grep -vE '<ERE>'` から正規表現を抜き出して RegExp にする。
 * 使ってよい構文は ^ $ ( | ) \. [0-9] {n} と英数字・空白・/ _ だけに限る
 * （ERE と JS で意味が変わる書き方 — 後方参照・\d・\s・文字クラスの [: :] など — が入ったら失敗させる）
 */
function loadCleanupRe(): RegExp {
  const step = stepBlock('Detect diff', withoutComments(yml))
  const m = step.match(/non_cleanup_data=\$\(printf '%s\\n' "\$data_status" \| grep -vE '([^']+)' \|\| true\)/)
  if (!m) throw new Error('Detect diff の grep -vE が見つかりません')
  const ere = m[1]!
  expect(ere, ere).toMatch(/^(?:[\w /^$()|]|\\\.|\[0-9\]|\{\d+\})+$/)
  return new RegExp(ere)
}

describe('timetable-sync.yml: 過去日の後始末だけの回は更新メールを送らない', () => {
  it.each([
    ' M public/data/calendar_rules.json',
    ' D public/data/timetables/timetable_event_20261212.json',
  ])('後始末とみなす行 %j は grep -v で除かれる', (line) => {
    expect(loadCleanupRe().test(line)).toBe(true)
  })

  it.each([
    '?? public/data/timetables/timetable_event_20261225.json',
    ' M public/data/timetables/timetable_event_20261212.json',
    ' D public/data/calendar_rules.json',
    'D  public/data/timetables/timetable_event_20261212.json',
    ' M public/data/timetables/timetable_weekday.json',
    ' D public/data/timetables/timetable_special.json',
  ])('通知に倒す行 %j は残る', (line) => {
    expect(loadCleanupRe().test(line)).toBe(false)
  })

  it('Detect diff は calendar_rules.json の変更と event ファイルの削除だけを後始末の差分とみなす', () => {
    const step = stepBlock('Detect diff', withoutComments(yml))
    expect(step).toContain(
      `non_cleanup_data=$(printf '%s\\n' "$data_status" | grep -vE '^( M public/data/calendar_rules\\.json| D public/data/timetables/timetable_event_[0-9]{8}\\.json)$' || true)\n` +
        '          if [ "$CALENDAR_CLEANUP_ONLY" = "true" ] && [ -z "$non_cleanup_data" ]; then\n' +
        '            echo "data_changed=false" >> "$GITHUB_OUTPUT"\n',
    )
    expect(step).toMatch(/^\s*CALENDAR_CLEANUP_ONLY: \$\{\{ steps\.sync\.outputs\.calendar_cleanup_only \}\}\s*$/m)
  })
})

describe('timetable-sync.yml: 権限・ref のガード・締切', () => {
  const code = withoutComments(yml)

  it('permissions は最上位の contents: write の 1 行だけで、job ごとの permissions を持たない', () => {
    const m = code.match(/^permissions:\n((?: {2,}.+\n)+)/m)
    expect(m).not.toBeNull()
    expect(m![1]!.trimEnd().split('\n').map((l) => l.trim())).toEqual(['contents: write'])
    expect(code.match(/^\s*permissions:/gm)).toHaveLength(1)
  })

  it('最初のステップは Guard ref で、dry_run でない main 以外の ref を exit 1 で止める', () => {
    const firstStep = code.indexOf('\n      - ', code.indexOf('\n    steps:\n'))
    expect(code.slice(firstStep + 1)).toMatch(/^ {6}- name: Guard ref\n/)
    const guard = stepBlock('Guard ref', code)
    expect(stepIf(guard)).toBe("inputs.dry_run != true && github.ref != 'refs/heads/main'")
    expect(guard).toMatch(/^\s*exit 1\s*$/m)
  })

  it('Commit and push は main と dry_run でないことを自分の if でも確かめる', () => {
    const cond = stepIf(stepBlock('Commit and push', code))
    expect(cond).toContain("github.ref == 'refs/heads/main'")
    expect(cond).toContain('inputs.dry_run != true')
  })

  it('job の timeout-minutes は Bot の runDeadlineMs より長い（締切で OCR を打ち切ったあとの検証・push・メールの分）', () => {
    const m = code.match(/^\s*timeout-minutes: (\d+)\s*(?:#.*)?$/m)
    expect(m).not.toBeNull()
    expect(Number(m![1]) * 60_000).toBeGreaterThan(CONFIG.runDeadlineMs)
  })
})

describe('timetable-sync.yml: 適用前のデータ検証', () => {
  const code = withoutComments(yml)

  it('Validate data は dry_run 以外で検証器を実行する', () => {
    const step = stepBlock('Validate data', code)
    expect(step).toMatch(/^\s*id: validate\s*$/m)
    expect(stepIf(step)).toBe('inputs.dry_run != true')
    expect(step).toMatch(/^\s*run: node scripts\/validate-data\.mjs\s*$/m)
  })

  it('ステップの順は Run sync → Validate data → Detect diff → Commit and push', () => {
    const at = ['Run sync', 'Validate data', 'Detect diff', 'Commit and push'].map((n) =>
      code.indexOf(`\n      - name: ${n}\n`),
    )
    expect(at.every((i) => i > -1), JSON.stringify(at)).toBe(true)
    expect([...at].sort((a, b) => a - b)).toEqual(at)
  })

  it('Commit and push は既定の success() のまま（検証が失敗したら push しない）', () => {
    expect(stepIf(stepBlock('Commit and push', code))).not.toMatch(/always\(\)|cancelled\(\)|failure\(\)/)
  })

  it('rebase のあと、2 回目の push の前に、verify_tree で検証器をもう一度通す', () => {
    const step = stepBlock('Commit and push', code)
    const fnStart = step.indexOf('verify_tree() {')
    expect(fnStart).toBeGreaterThan(-1)
    const fnBody = step.slice(fnStart, step.indexOf('\n          }\n', fnStart))
    expect(fnBody).toMatch(/if ! node scripts\/validate-data\.mjs; then\n.*\n\s*return 1\n/)

    const rebaseAt = step.indexOf('git pull --rebase')
    const verifyAt = step.indexOf('verify_tree FETCH_HEAD', rebaseAt)
    const retryPushAt = step.indexOf('git push origin HEAD:main', rebaseAt)
    expect(rebaseAt).toBeGreaterThan(-1)
    expect(verifyAt).toBeGreaterThan(rebaseAt)
    expect(retryPushAt).toBeGreaterThan(verifyAt)
  })
})
