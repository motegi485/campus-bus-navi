// 実行: node --test scripts/frontend-regressions.test.mjs
// 既存の TypeScript と React JSX を使い、通信・DOM・hook の時系列を局所的に制御する。
// 実ブラウザの描画・Service Worker・IndexedDB の検証は別途必要。
import assert from 'node:assert/strict'
import { readFileSync, existsSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const require = createRequire(import.meta.url)
const ts = require('typescript')
const dayjs = require('dayjs')
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
/**
 * テスト用の最小の時刻表（本番の public/data は Bot が書き換えるので読まない）。
 * 使う便: 大学発 08:10・08:20（07:00 より後）と松永発 08:35。23:59 は無い（ダイヤに無い予約の検査に使う）。
 */
const fixtureTimetable = (id, campus, station) => ({
  id, name: id,
  routes: {
    campus_to_station: { origin: '大学発', destination: '松永行き', bus_stop_name: '大学 バス乗り場', bus_stop_coords: { lat: 0, lng: 0 }, schedule: campus.map(departure => ({ departure, note: '' })) },
    station_to_campus: { origin: '松永発', destination: '大学行き', bus_stop_name: '松永 バス乗り場', bus_stop_coords: { lat: 0, lng: 0 }, schedule: station.map(departure => ({ departure, note: '' })) },
  },
})
const timetable = fixtureTimetable('timetable_weekday', ['08:10', '08:20'], ['08:35'])

function createRunner() {
  const slots = []
  let cursor = 0, pending = [], dirty = false, currentFn, currentProps, result
  const changed = (a, b) => !a || !b || b.some((value, i) => !Object.is(value, a[i]))
  const hooks = {
    useState(initial) {
      const i = cursor++
      if (!slots[i]) slots[i] = { value: typeof initial === 'function' ? initial() : initial }
      return [slots[i].value, next => {
        const value = typeof next === 'function' ? next(slots[i].value) : next
        if (!Object.is(value, slots[i].value)) { slots[i].value = value; dirty = true }
      }]
    },
    useRef(initial) {
      const i = cursor++
      return (slots[i] ??= { current: initial })
    },
    useMemo(fn, deps) {
      const i = cursor++
      if (!slots[i] || changed(slots[i].deps, deps)) slots[i] = { value: fn(), deps }
      return slots[i].value
    },
    useCallback(fn, deps) { return hooks.useMemo(() => fn, deps) },
    useEffect(fn, deps) {
      const i = cursor++
      if (!slots[i] || changed(slots[i].deps, deps)) pending.push({ i, fn, deps })
    },
  }
  hooks.useLayoutEffect = hooks.useEffect
  function renderOnce(fn = currentFn, props = currentProps) {
    currentFn = fn; currentProps = props; cursor = 0; pending = []; dirty = false
    result = fn(props)
    return result
  }
  function flush(fn = currentFn, props = currentProps) {
    for (let limit = 0; limit < 25; limit++) {
      renderOnce(fn, props)
      for (const { i, fn: effect, deps } of pending) {
        slots[i]?.cleanup?.()
        slots[i] = { deps, cleanup: effect() }
      }
      if (!dirty) return result
    }
    throw new Error('hook の再描画が収束しません')
  }
  return { hooks, renderOnce, flush, unmount: () => slots.forEach(slot => slot?.cleanup?.()) }
}

function loader(runner, overrides = {}, expose = {}) {
  const modules = new Map()
  function load(file) {
    const absolute = path.resolve(root, file)
    if (modules.has(absolute)) return modules.get(absolute)
    const module = { exports: {} }
    modules.set(absolute, module.exports)
    const source = readFileSync(absolute, 'utf8') + (expose[file] ?? '')
    const output = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
      fileName: absolute,
    }).outputText
    function localRequire(specifier) {
      if (specifier === 'react') return runner.hooks
      if (specifier in overrides) return overrides[specifier]
      if (!specifier.startsWith('.')) return require(specifier)
      const base = path.resolve(path.dirname(absolute), specifier)
      const target = ['.ts', '.tsx'].map(ext => base + ext).find(existsSync)
      if (!target) throw new Error(`テスト用 import を解決できません: ${specifier}`)
      return load(path.relative(root, target).replaceAll('\\', '/'))
    }
    new Function('require', 'module', 'exports', output)(localRequire, module, module.exports)
    return module.exports
  }
  return load
}

const savedGlobals = new WeakMap()
function globals(t, values) {
  let originals = savedGlobals.get(t)
  if (!originals) {
    originals = new Map()
    savedGlobals.set(t, originals)
    t.after(() => {
      for (const [key, previous] of originals) {
        if (previous) Object.defineProperty(globalThis, key, previous)
        else delete globalThis[key]
      }
    })
  }
  for (const [key, value] of Object.entries(values)) {
    if (!originals.has(key)) originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }
}
const storage = () => ({ getItem: () => null, setItem: () => {} })
const tick = () => new Promise(resolve => setImmediate(resolve))
const deferred = () => {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
const response = (body, date) => ({ ok: true, json: async () => body, headers: { get: () => date ?? null } })
/** 手動更新（本文を読む前に複製する経路）用。clone() を持つ応答 */
const cloneable = (body, date) => ({ ...response(body, date), clone: () => cloneable(body, date) })
/** 全曜日が平日ダイヤのカレンダー */
const weekdayRules = () => ({ default_rules: Object.fromEntries([0, 1, 2, 3, 4, 5, 6].map(day => [day, 'timetable_weekday'])), overrides: {} })
const marker = name => Object.defineProperty(() => null, 'name', { value: name })
const components = Object.fromEntries(['FullTimetableSheet', 'TimetableGrid', 'RouteToggle', 'DayBadge', 'Spinner', 'RouteSwitch', 'EndOfServiceCard', 'SpecialScheduleCard', 'StatusIcon', 'RetryButton', 'BellIcon'].map(name => [name, marker(name)]))
const componentMocks = {
  '@phosphor-icons/react': new Proxy({}, { get: (_, name) => name === '__esModule' ? false : marker(name) }),
  '../hooks/useOverlayA11y': { useOverlayA11y: () => ({ current: null }), setInert: () => {} },
  '../hooks/useBodyScrollLock': { useBodyScrollLock: () => {} },
  '../hooks/useSheetDragToClose': { useSheetDragToClose: () => {} },
  '../hooks/useIsDesktop': { useIsDesktop: () => true },
  '../hooks/usePressable': { usePressable: () => ({ pressed: false, pressHandlers: {} }) },
  '../hooks/useDepartureReminders': { LEAD_OPTIONS: [5, 10, 15, 20], MAX_DEPARTURES_PER_ROUTE: 12 },
  '../utils/haptics': { tapFeedback: () => {} },
  '../utils/fontScale': { fs: value => value },
  './StatusParts': components,
  ...Object.fromEntries(Object.entries(components).map(([name, component]) => [`./${name}`, { [name]: component }])),
  // 種別のラベルは DayBadge が持つ。読み上げに入ったかを見分けられる値を返す
  './DayBadge': { DayBadge: components.DayBadge, diagramTypeLabel: type => `label:${type}` },
}
function walk(node, accept) {
  if (Array.isArray(node)) return node.flatMap(child => walk(child, accept))
  if (!node || typeof node !== 'object') return []
  return [...(accept(node) ? [node] : []), ...walk(node.props?.children, accept)]
}
function text(node) {
  if (Array.isArray(node)) return node.map(text).join('')
  if (node == null || typeof node === 'boolean') return ''
  return typeof node === 'object' ? text(node.props?.children) : String(node)
}
const findButton = (tree, label) => walk(tree, node => node.type === 'button' && text(node).includes(label))[0]
function sheetProps() {
  return {
    open: true, dataAvailable: true, onClose() {}, route: 'campus_to_station', onChangeRoute() {},
    schedule: timetable.routes.campus_to_station.schedule, now: dayjs('2026-10-15T07:00'),
    diagramType: 'weekday', nowMinutes: 420, remaining: 30, marked: new Set(['08:10']),
    reminderReady: true, reminderLoadState: 'ok', onReloadReminders() {}, lead: 10,
    onSave: async () => true, saving: false, reminderError: null,
  }
}

test('全時刻表の選択は方向・日付・便一覧変更直後の描画から破棄される', () => {
  for (const change of [{ route: 'station_to_campus', marked: new Set(['08:35']) }, { now: dayjs('2026-10-16T00:00') }, { schedule: [{ departure: '08:20', note: '' }] }]) {
    const runner = createRunner(), load = loader(runner, componentMocks)
    const { FullTimetableSheet } = load('src/components/FullTimetableSheet.tsx')
    const props = sheetProps()
    let tree = runner.flush(FullTimetableSheet, props)
    findButton(tree, '通知を変更').props.onClick()
    tree = runner.flush()
    assert.equal(walk(tree, n => n.type === components.TimetableGrid)[0].props.selectMode, true)
    tree = runner.renderOnce(FullTimetableSheet, { ...props, ...change })
    assert.equal(walk(tree, n => n.type === components.TimetableGrid)[0].props.selectMode, false)
    assert.equal(findButton(tree, '件の通知を設定'), undefined)
  }
})

test('変更後の時刻表に存在しない予約を不可視のまま再保存しない', () => {
  const runner = createRunner(), load = loader(runner, componentMocks)
  const { FullTimetableSheet } = load('src/components/FullTimetableSheet.tsx')
  let tree = runner.flush(FullTimetableSheet, { ...sheetProps(), marked: new Set(['08:10', '23:59']) })
  findButton(tree, '通知を変更').props.onClick()
  tree = runner.flush()
  assert.deepEqual([...walk(tree, n => n.type === components.TimetableGrid)[0].props.selected], ['08:10'])
})

test('保存中は方向・リード時間・便選択を変更できない', () => {
  const runner = createRunner(), load = loader(runner, componentMocks)
  const { FullTimetableSheet } = load('src/components/FullTimetableSheet.tsx')
  let changes = 0
  const props = { ...sheetProps(), onChangeRoute: () => changes++ }
  let tree = runner.flush(FullTimetableSheet, props)
  findButton(tree, '通知を変更').props.onClick()
  tree = runner.flush(FullTimetableSheet, { ...props, saving: true })
  walk(tree, n => n.type === components.RouteToggle)[0].props.onChange('station_to_campus')
  findButton(tree, '5分前').props.onClick()
  walk(tree, n => n.type === components.TimetableGrid)[0].props.onToggle('08:20')
  tree = runner.flush()
  assert.equal(changes, 0)
  assert.equal(findButton(tree, '10分前').props['aria-pressed'], true)
  assert.deepEqual([...walk(tree, n => n.type === components.TimetableGrid)[0].props.selected], ['08:10'])
  assert.equal(walk(tree, n => n.type === 'fieldset' && n.props.disabled).length, 2)
})

test('何分前かの下書きはキャンセルで捨て、確定したときだけ保存へ渡す', async () => {
  const runner = createRunner(), load = loader(runner, componentMocks), saves = []
  const { FullTimetableSheet } = load('src/components/FullTimetableSheet.tsx')
  let tree = runner.flush(FullTimetableSheet, { ...sheetProps(), onSave: async (...args) => { saves.push(args); return true } })
  const press = label => { findButton(tree, label).props.onClick(); tree = runner.flush() }
  const pressedLead = () => text(walk(tree, n => n.type === 'button' && n.props['aria-pressed'] === true))
  press('通知を変更'); press('5分前')
  assert.equal(pressedLead(), '5分前')
  press('キャンセル'); press('通知を変更')
  assert.equal(pressedLead(), '10分前', '前にキャンセルした値を持ち越さない')
  press('5分前'); press('件の通知を設定')
  assert.deepEqual(saves, [[['08:10'], 5]])
})

test('保存中の保存ボタンはフォーカスを失わせず（disabled にせず）、押し直しは無視する', () => {
  const runner = createRunner(), load = loader(runner, componentMocks)
  const { FullTimetableSheet } = load('src/components/FullTimetableSheet.tsx')
  let saves = 0
  const props = { ...sheetProps(), onSave: async () => { saves++; return true } }
  let tree = runner.flush(FullTimetableSheet, props)
  findButton(tree, '通知を変更').props.onClick()
  tree = runner.flush(FullTimetableSheet, { ...props, saving: true })
  const button = findButton(tree, '保存中...')
  assert.equal(!!button.props.disabled, false)
  assert.equal(button.props['aria-disabled'], true)
  button.props.onClick()
  assert.equal(saves, 0)
})

test('便を 1 件も選んでいない保存ボタン: 予約があれば「このルート」の解除、無ければ押しても何も起きない', () => {
  const open = marked => {
    const runner = createRunner(), saves = []
    const { FullTimetableSheet } = loader(runner, componentMocks)('src/components/FullTimetableSheet.tsx')
    const props = { ...sheetProps(), marked: new Set(marked), onSave: async (...args) => { saves.push(args); return true } }
    findButton(runner.flush(FullTimetableSheet, props), marked.length > 0 ? '通知を変更' : '通知を設定').props.onClick()
    const toggle = departure => { walk(runner.flush(), n => n.type === components.TimetableGrid)[0].props.onToggle(departure); return runner.flush() }
    return { runner, saves, toggle }
  }
  const reserved = open(['08:10'])
  const clear = findButton(reserved.toggle('08:10'), 'このルートの通知をすべて解除')
  assert.equal(clear.props['aria-disabled'], undefined)
  clear.props.onClick()
  assert.deepEqual(reserved.saves, [[[], 10]])

  const empty = open([])
  const guide = findButton(empty.runner.flush(), '通知する便を選んでください')
  assert.equal(!!guide.props.disabled, false, 'disabled にするとフォーカスが外れる')
  assert.equal(guide.props['aria-disabled'], true)
  guide.props.onClick()
  assert.deepEqual(empty.saves, [])
  assert.equal(findButton(empty.toggle('08:10'), '1 件の通知を設定').props['aria-disabled'], undefined)
})

test('選択中に発車した便は、選択の数・マス・保存の対象から外れる', () => {
  const runner = createRunner(), saves = []
  const { FullTimetableSheet } = loader(runner, componentMocks)('src/components/FullTimetableSheet.tsx')
  const props = { ...sheetProps(), marked: new Set(['08:10', '08:20']), onSave: async (...args) => { saves.push(args); return true } }
  findButton(runner.flush(FullTimetableSheet, props), '通知を変更').props.onClick()
  assert.ok(findButton(runner.flush(), '2 件の通知を設定'))
  // 08:10 ちょうど。設定済みの予約（marked）は App が同じ境目で絞って渡す
  const tree = runner.flush(FullTimetableSheet, { ...props, nowMinutes: 490, marked: new Set(['08:20']) })
  assert.deepEqual([...walk(tree, n => n.type === components.TimetableGrid)[0].props.selected], ['08:20'])
  findButton(tree, '1 件の通知を設定').props.onClick()
  assert.deepEqual(saves, [[['08:20'], 10]])
})

test('保存ボタンの入れ物は選択モードの間だけ下端に張り付き、ボタンは同じ位置・key なしのまま（押したあともフォーカスが残る）', () => {
  const runner = createRunner()
  const { FullTimetableSheet } = loader(runner, componentMocks)('src/components/FullTimetableSheet.tsx')
  // 保存ボタンの入れ物は、本文スクローラの最後の子
  const footer = tree => walk(tree, n => n.props.style?.overflowY === 'auto')[0].props.children.at(-1).props.children.at(-1)
  const firstOf = node => node.type === 'button' ? node : [node.props.children].flat()[0]
  const before = footer(runner.flush(FullTimetableSheet, sheetProps()))
  assert.deepEqual(before.props.style, { padding: '0 20px 24px' })
  firstOf(before.props.children).props.onClick()
  const after = footer(runner.flush())
  assert.equal(after.props.style.position, 'sticky')
  assert.equal(after.props.style.bottom, 0)
  for (const node of [before, after]) {
    const button = firstOf(node.props.children)
    assert.deepEqual([button.type, button.key], ['button', null])
  }
})

test('便の選択: 上限に達したら未選択のマスだけを押せなくし、1 件外せばまた押せる。上限を渡さなければ止めない', () => {
  const schedule = Array.from({ length: 14 }, (_, i) => ({ departure: `${String(8 + i).padStart(2, '0')}:00`, note: '' }))
  const disabled = (count, selectLimit) => {
    const runner = createRunner()
    const { TimetableGrid } = loader(runner, componentMocks)('src/components/TimetableGrid.tsx')
    const selected = new Set(schedule.slice(0, count).map(entry => entry.departure))
    const tree = runner.flush(TimetableGrid, { schedule, nowMinutes: 420, selectMode: true, selected, selectLimit, onToggle() {} })
    return walk(tree, n => n.type === 'button').filter(n => n.props.disabled).map(n => text(n))
  }
  assert.deepEqual(disabled(12, 12), ['20:00', '21:00'])
  assert.deepEqual(disabled(11, 12), [])
  assert.deepEqual(disabled(12, undefined), [])

  // シートは上限をグリッドへ渡し、案内文にも同じ数を出す
  const runner = createRunner()
  const { FullTimetableSheet } = loader(runner, componentMocks)('src/components/FullTimetableSheet.tsx')
  findButton(runner.flush(FullTimetableSheet, sheetProps()), '通知を変更').props.onClick()
  const tree = runner.flush()
  assert.equal(walk(tree, n => n.type === components.TimetableGrid)[0].props.selectLimit, 12)
  assert.ok(text(tree).includes('通知したい便をタップしてください（12 件まで選べます）。過ぎた便は選べません。'))
})

test('時刻表のマスの読み上げ: 次発・通知の印・備考が伝わる（色やアイコンだけにしない）', () => {
  const schedule = [{ departure: '06:50', note: '' }, { departure: '08:10', note: '' }, { departure: '08:20', note: '最終' }]
  const render = props => {
    const runner = createRunner()
    const { TimetableGrid } = loader(runner, componentMocks)('src/components/TimetableGrid.tsx')
    return runner.flush(TimetableGrid, { schedule, nowMinutes: 420, currentDeparture: '08:10', marked: new Set(['08:20']), ...props })
  }
  const tree = render({})
  assert.deepEqual(walk(tree, n => n.props.className === 'sr-only').map(text), ['（次発）'])
  const cells = tree.props.children
  assert.deepEqual(cells.map(text), ['06:50', '08:10（次発）', '08:20最終'])
  assert.deepEqual(cells.map(cell => walk(cell, n => n.props.role === 'img').map(n => n.props['aria-label'])), [[], [], ['発車前の通知を設定済み']])

  // 選択モードのボタンは本文が名前になる。aria-label で上書きすると備考の「最終」が消える
  const buttons = walk(render({ selectMode: true, selected: new Set(['08:20']), onToggle() {} }), n => n.type === 'button')
  assert.deepEqual(buttons.map(b => [text(b), b.props['aria-label'], b.props['aria-pressed']]), [
    ['06:50', undefined, false], ['08:10（次発）', undefined, false], ['08:20最終', undefined, true],
  ])
})

test('未読のドットは「未読のお知らせあり」と読み上げられ、未読が無ければ出ない', () => {
  const label = tree => walk(tree, n => n.props.role === 'img').map(n => n.props['aria-label'])
  for (const hasUnread of [true, false]) {
    const expected = hasUnread ? ['未読のお知らせあり'] : []
    for (const name of ['BottomTabBar', 'Sidebar']) {
      const runner = createRunner()
      const component = loader(runner, { ...componentMocks, './BusGlyph': { BusGlyph: marker('BusGlyph') } })(`src/components/${name}.tsx`)[name]
      assert.deepEqual(label(runner.flush(component, { active: 'bus', onChange() {}, hasUnread })), expected, name)
    }
    const runner = createRunner()
    const { MenuTab, MenuRow } = loader(runner, componentMocks, { 'src/components/MenuTab.tsx': '\nexports.MenuRow = MenuRow' })('src/components/MenuTab.tsx')
    const rows = walk(MenuTab({ hasUnread }), n => n.type === MenuRow)
    assert.deepEqual(rows.flatMap(row => label(MenuRow(row.props)).map(l => [row.props.title, l])), expected.map(l => ['お知らせ', l]))
  }
})

test('全画面の画面の題は見出し（h1）にする', t => {
  globals(t, { __APP_VERSION__: 'test' })
  const headings = tree => walk(tree, n => n.type === 'h1').map(text)
  const render = (name, props) => {
    const runner = createRunner()
    return runner.flush(loader(runner, componentMocks)(`src/components/${name}.tsx`)[name], { open: true, onClose() {}, ...props })
  }
  assert.deepEqual(headings(render('NewsScreen', { news: [], loading: false, error: null, readIds: new Set() })), ['お知らせ'])
  assert.deepEqual(headings(render('WeeklyScreen', { days: [], loading: false, error: null, route: 'campus_to_station', now: dayjs('2026-10-15T07:00') })), ['週間ダイヤ'])
  assert.deepEqual(headings(render('HelpScreen', {})), ['ヘルプ'])
  const runner = createRunner()
  const { NavBar } = loader(runner, componentMocks, { 'src/components/SettingsScreen.tsx': '\nexports.NavBar = NavBar' })('src/components/SettingsScreen.tsx')
  assert.deepEqual(headings(runner.flush(NavBar, { title: '設定', onBack() {} })), ['設定'])
})

test('全時刻表シートのドラッグで閉じる操作は、開いたまま PC 幅からモバイル幅になっても付く', t => {
  const runner = createRunner()
  let desktop = true, enabled
  const { FullTimetableSheet } = loader(runner, {
    ...componentMocks,
    '../hooks/useIsDesktop': { useIsDesktop: () => desktop },
    '../hooks/useSheetDragToClose': { useSheetDragToClose: (_panel, _handle, open) => { enabled = open } },
  })('src/components/FullTimetableSheet.tsx')
  runner.flush(FullTimetableSheet, sheetProps())
  assert.equal(enabled, false)
  desktop = false
  runner.flush()
  assert.equal(enabled, true)
  runner.flush(FullTimetableSheet, { ...sheetProps(), open: false })
  assert.equal(enabled, false)

  // フックは、無効から有効に変わった描画でグラバーへリスナーを付ける
  globals(t, { setTimeout: () => 0, clearTimeout() {} })
  const hookRunner = createRunner(), listeners = []
  const panel = { current: { style: {} } }, handle = { current: null }
  const { useSheetDragToClose } = loader(hookRunner)('src/hooks/useSheetDragToClose.ts')
  const hook = open => useSheetDragToClose(panel, handle, open, () => {})
  hookRunner.flush(hook, false)
  handle.current = { addEventListener: type => listeners.push(type), removeEventListener() {} }
  hookRunner.flush(hook, true)
  assert.deepEqual(listeners, ['touchstart', 'touchmove', 'touchend', 'touchcancel'])
})

test('不正な対象日のシートは閉じアニメーション中も旧便を見せない', () => {
  const runner = createRunner(), load = loader(runner, componentMocks)
  const { FullTimetableSheet } = load('src/components/FullTimetableSheet.tsx')
  runner.flush(FullTimetableSheet, sheetProps())
  const tree = runner.renderOnce(FullTimetableSheet, { ...sheetProps(), dataAvailable: false })
  const dialog = walk(tree, node => node.props.role === 'dialog')[0]
  assert.equal(dialog.props['aria-hidden'], true)
  assert.equal(dialog.props.style.visibility, 'hidden')
})

test('週間ダイヤ本文の取得中は運休と表示しない', () => {
  const runner = createRunner()
  const load = loader(runner, componentMocks, { 'src/components/WeeklyScreen.tsx': '\nexports.DayDetailView = DayDetailView' })
  const { DayDetailView } = load('src/components/WeeklyScreen.tsx')
  const tree = runner.flush(DayDetailView, {
    day: { date: dayjs('2026-10-15'), dateKey: '2026-10-15', diagramType: 'weekday', status: 'loading', timetable: null },
    route: 'campus_to_station', nowMinutes: 420, isOnline: true, reloading: false, onRetry() {}, onBack() {},
  })
  assert.equal(walk(tree, n => n.type === components.EndOfServiceCard).length, 0)
  assert.equal(walk(tree, n => n.type === components.Spinner).length, 1)
})

test('週間ダイヤのルート切替は日別の時刻表にあり、一覧へ戻らずに切り替わる', t => {
  globals(t, { document: { activeElement: null } })
  const runner = createRunner()
  const load = loader(runner, componentMocks, { 'src/components/WeeklyScreen.tsx': '\nexports.WeekRow = WeekRow; exports.DayDetailView = DayDetailView' })
  const { WeeklyScreen, WeekRow, DayDetailView } = load('src/components/WeeklyScreen.tsx')
  const day = { date: dayjs('2026-10-16'), dateKey: '2026-10-16', timetableId: 'timetable_weekday', diagramType: 'weekday', status: 'ok', timetable }
  const props = {
    open: true, onClose() {}, days: [day], loading: false, error: null, onReload: async () => {},
    route: 'campus_to_station', onChangeRoute: next => { props.route = next }, now: dayjs('2026-10-15T07:00'), isOnline: true,
  }
  const switches = tree => walk(tree, n => n.type === components.RouteSwitch)

  // 一覧には切替が無く、本数がどちらのルートのものかを文字で示す
  let tree = runner.flush(WeeklyScreen, props)
  assert.equal(switches(tree).length, 0)
  assert.match(text(tree), /大学発の本数/)

  walk(tree, n => n.type === WeekRow)[0].props.onSelect()
  tree = runner.flush()
  // 日別ビューは自分の hook を持つので、別の runner で描く
  const detailRunner = createRunner()
  const { DayDetailView: Detail } = loader(detailRunner, componentMocks, { 'src/components/WeeklyScreen.tsx': '\nexports.DayDetailView = DayDetailView' })('src/components/WeeklyScreen.tsx')
  const renderDetail = () => detailRunner.flush(Detail, walk(tree, n => n.type === DayDetailView)[0].props)
  const times = view => walk(view, n => n.type === components.TimetableGrid)[0].props.schedule.map(e => e.departure)

  const before = renderDetail()
  assert.deepEqual(times(before), ['08:10', '08:20'])
  switches(before)[0].props.onChange('station_to_campus')
  tree = runner.flush()
  assert.deepEqual(times(renderDetail()), ['08:35'])
  assert.match(text(tree), /松永発の本数/)
})

function reminderHarness(t) {
  const runner = createRunner(), calls = [], mirrors = []
  globals(t, { localStorage: storage(), fetch: (url, options) => {
    const pending = deferred(); calls.push({ url, options, ...pending }); return pending.promise
  } })
  const load = loader(runner, { '../utils/pushMirror': {
    writePushMirror: async (dateKey, reminders) => { mirrors.push({ dateKey, reminders }) },
    clearPushMirror: async () => { mirrors.push(null) },
  } })
  const { useDepartureReminders } = load('src/hooks/useDepartureReminders.ts')
  const props = { endpoint: 'https://push.example.test/subscription', dateKey: '2026-10-15', route: 'campus_to_station' }
  return { runner, calls, mirrors, hook: useDepartureReminders, props }
}

test('古いGETと方向変更直後の予約を新方向の状態へ適用しない', async t => {
  const { runner, calls, mirrors, hook, props } = reminderHarness(t)
  runner.flush(hook, props); await tick()
  runner.flush(hook, { ...props, route: 'station_to_campus' }); await tick()
  calls[1].resolve(response({ reminders: [{ route: 'station_to_campus', departure: '08:35', leadMinutes: 10 }] }))
  await tick(); let value = runner.flush()
  assert.deepEqual([...value.marked], ['08:35'])
  calls[0].resolve(response({ reminders: [{ route: 'campus_to_station', departure: '08:10', leadMinutes: 5 }] }))
  await tick(); value = runner.flush()
  assert.deepEqual([...value.marked], ['08:35'])
  assert.equal(mirrors.length, 1)
  value = runner.renderOnce(hook, { ...props, dateKey: '2026-10-16' })
  assert.equal(value.marked.size, 0)
  assert.equal(value.loadState, 'loading')
})

test('保存を二重送信せず、旧POST後に新方向を読み直してミラーへ反映する', async t => {
  const { runner, calls, mirrors, hook, props } = reminderHarness(t)
  runner.flush(hook, props); await tick()
  calls[0].resolve(response({ reminders: [{ route: 'campus_to_station', departure: '08:10', leadMinutes: 10 }] }))
  await tick(); let value = runner.flush()
  const save = value.save(['08:20'], 10)
  assert.equal(await value.save(['08:10'], 10), false)
  assert.equal(calls.filter(call => call.options?.method === 'POST').length, 1)
  runner.flush(hook, { ...props, route: 'station_to_campus' }); await tick()
  assert.equal(calls.length, 2, '旧POSTの確定前にGETしてはいけない')
  calls[1].resolve(response({ ok: true }))
  assert.equal(await save, false, '旧方向の保存完了を新画面の成功にしない')
  await tick()
  assert.equal(mirrors.length, 1, '旧POSTはミラーを書き換えない')
  calls[2].resolve(response({ reminders: [{ route: 'station_to_campus', departure: '08:35', leadMinutes: 15 }] }))
  await tick(); value = runner.flush()
  assert.deepEqual([...value.marked], ['08:35'])
  assert.equal(value.lead, 15)
  assert.equal(value.saving, false)
  assert.equal(mirrors.length, 2)
})

test('日付・端末の変更やunmount後に旧POSTをミラーへ書き戻さず、endpoint が null でも写しを消さない', async t => {
  for (const change of [{ dateKey: '2026-10-16' }, { endpoint: null }, null]) {
    const { runner, calls, mirrors, hook, props } = reminderHarness(t)
    runner.flush(hook, props); await tick()
    calls[0].resolve(response({ reminders: [] })); await tick()
    const value = runner.flush(), saved = value.save(['08:20'], 10)
    if (change) runner.flush(hook, { ...props, ...change })
    else runner.unmount()
    calls[1].resolve(response({ ok: true })); await saved; await tick()
    assert.equal(mirrors.length, 1)
  }
  // 起動直後（購読の確認が終わる前）の endpoint は null。ここで消すと、オフラインで開いたときに写しが戻らない
  const { runner, calls, mirrors, hook, props } = reminderHarness(t)
  assert.equal(runner.flush(hook, { ...props, endpoint: null }).loadState, 'idle')
  await tick()
  assert.equal(calls.length, 0)
  assert.equal(mirrors.length, 0)
})

test('同方向の保存中に再読込しても古いGETは保存結果を消さない', async t => {
  const { runner, calls, mirrors, hook, props } = reminderHarness(t)
  runner.flush(hook, props); await tick()
  calls[0].resolve(response({ reminders: [] })); await tick()
  const value = runner.flush(), saved = value.save(['08:20'], 10)
  value.reload(); runner.flush(); await tick()
  assert.equal(calls.length, 2)
  calls[1].resolve(response({ ok: true })); await saved; await tick()
  calls[2].resolve(response({ reminders: [{ route: props.route, departure: '08:20', leadMinutes: 10 }] }))
  await tick()
  assert.deepEqual([...runner.flush().marked], ['08:20'])
  assert.equal(mirrors.length, 2)
})

test('GET失敗中は総入替保存せず、POST失敗時も既存の印とミラーを維持する', async t => {
  const { runner, calls, mirrors, hook, props } = reminderHarness(t)
  runner.flush(hook, props); await tick()
  calls[0].reject(new Error('offline')); await tick()
  let value = runner.flush()
  assert.equal(value.loadState, 'error')
  assert.equal(await value.save(['08:20'], 10), false)
  assert.equal(calls.length, 1)
  value.reload(); runner.flush(); await tick()
  calls[1].resolve(response({ reminders: [{ route: props.route, departure: '08:10', leadMinutes: 10 }] }))
  await tick(); value = runner.flush()
  const saved = value.save(['08:20'], 10)
  calls[2].resolve({ ok: false, json: async () => ({ error: '保存できません' }) })
  assert.equal(await saved, false)
  value = runner.flush()
  assert.deepEqual([...value.marked], ['08:10'])
  assert.equal(value.error, '保存できません')
  assert.equal(value.saving, false)
  assert.equal(mirrors.length, 1)
})

test('便の集合もリード時間もサーバの値と同じ保存は POST しない。リードだけ変えた保存は POST する', async t => {
  const posts = calls => calls.filter(call => call.options?.method === 'POST').length
  {
    const { runner, calls, mirrors, hook, props } = reminderHarness(t)
    runner.flush(hook, props); await tick()
    calls[0].resolve(response({ reminders: [{ route: 'campus_to_station', departure: '08:10', leadMinutes: 10 }] }))
    await tick(); let value = runner.flush()
    assert.equal(await value.save(['08:10'], 10), true)
    assert.equal(posts(calls), 0)
    assert.equal(mirrors.length, 1, '送らなかった保存はミラーを書かない')
    const saved = value.save(['08:10'], 15)
    assert.equal(posts(calls), 1)
    assert.equal(JSON.parse(calls.at(-1).options.body).leadMinutes, 15)
    assert.equal(runner.flush().lead, 10, '保存が済むまでは元の値のまま')
    calls.at(-1).resolve(response({ ok: true }))
    assert.equal(await saved, true)
    value = runner.flush()
    assert.equal(value.lead, 15)
    assert.equal(mirrors.at(-1).reminders[0].leadMinutes, 15)
    const failed = value.save(['08:10'], 5)
    calls.at(-1).resolve({ ok: false, json: async () => ({ error: '保存できません' }) })
    assert.equal(await failed, false)
    assert.equal(runner.flush().lead, 15, '失敗した保存の値は残さない')
  }
  {
    const { runner, calls, hook, props } = reminderHarness(t)
    runner.flush(hook, props); await tick()
    calls[0].resolve(response({ reminders: [] }))
    await tick(); const value = runner.flush()
    assert.equal(await value.save([], 10), true)
    assert.equal(posts(calls), 0)
  }
})

test('予約の一覧が無い 200 の応答を「予約 0 件」と扱わず、保存も写しの上書きもしない', async t => {
  for (const body of [{}, { reminders: null }]) {
    const { runner, calls, mirrors, hook, props } = reminderHarness(t)
    runner.flush(hook, props); await tick()
    calls[0].resolve(response(body)); await tick()
    const value = runner.flush()
    assert.equal(value.loadState, 'error')
    assert.equal(await value.save(['08:20'], 10), false)
    assert.equal(calls.length, 1)
    assert.equal(mirrors.length, 0)
  }
})

test('保存の失敗: サーバの文が無いとき（通信断・JSON でない応答）は、例外文や HTTP の番号を出さない', async t => {
  const fail = [
    call => call.reject(new TypeError('Load failed')),
    call => call.resolve({ ok: false, status: 502, json: async () => { throw new SyntaxError('Unexpected token') } }),
  ]
  for (const settle of fail) {
    const { runner, calls, hook, props } = reminderHarness(t)
    runner.flush(hook, props); await tick()
    calls[0].resolve(response({ reminders: [] })); await tick()
    const saved = runner.flush().save(['08:20'], 10)
    settle(calls[1])
    assert.equal(await saved, false)
    assert.equal(runner.flush().error, '通知を保存できませんでした。通信を確認して、もう一度お試しください')
  }
})

/** 端末の購読のフック。購読・許可・SW の準備・サーバの応答を state で差し替える */
function pushHarness(t, initial = {}) {
  const runner = createRunner(), listeners = new Set()
  const state = { permission: 'granted', existing: null, registered: true, requests: [], cleared: 0, prompts: 0, unsubscribed: 0, ...initial }
  const subscription = {
    endpoint: 'https://push.example.test/subscription',
    toJSON: () => ({ endpoint: subscription.endpoint, keys: { p256dh: 'p', auth: 'a' } }),
    unsubscribe: async () => { state.unsubscribed++; state.existing = null; return state.unsubscribeResult ?? true },
  }
  if (state.existing) state.existing = subscription
  state.getSubscription ??= async () => state.existing
  state.subscribe ??= async () => (state.existing = subscription)
  state.fetch ??= async () => response({ publicKey: 'AAAA' })
  const registration = { pushManager: { getSubscription: () => state.getSubscription(), subscribe: () => state.subscribe() } }
  globals(t, {
    window: {}, PushManager: class {},
    Notification: { get permission() { return state.permission }, requestPermission: async () => { state.prompts++; return (state.permission = state.answer ?? 'granted') } },
    navigator: { serviceWorker: { ready: state.ready ?? Promise.resolve(registration), getRegistration: async () => state.registered ? registration : undefined } },
    document: { visibilityState: 'visible', addEventListener: (_type, fn) => listeners.add(fn), removeEventListener: (_type, fn) => listeners.delete(fn) },
    fetch: (url, options) => { state.requests.push(`${options?.method ?? 'GET'} ${url}`); return state.fetch(url, options) },
  })
  const { usePushSubscription } = loader(runner, {
    '../utils/platform': { isIOS: () => false, isStandalone: () => false },
    '../utils/pushMirror': { clearPushMirror: () => { state.cleared++; return state.clearing ?? Promise.resolve() } },
  })('src/hooks/usePushSubscription.ts')
  /** 設定アプリなどから戻る（前面に出る） */
  const comeBack = () => { for (const fn of [...listeners]) fn(); return runner.flush() }
  return { runner, state, subscription, hook: usePushSubscription, comeBack, listeners }
}

test('通知の起動時の確認: SW の準備を待たずに購読の有無を読み、許可は要求しない', async t => {
  const never = new Promise(() => {})
  for (const [initial, status] of [
    [{ registered: false }, 'idle'],
    [{ existing: true }, 'subscribed'],
    [{}, 'idle'],
    [{ getSubscription: async () => { throw new Error('broken') } }, 'idle'],
  ]) {
    const { runner, state, subscription, hook, listeners } = pushHarness(t, { ready: never, ...initial })
    runner.flush(hook); await tick()
    const value = runner.flush()
    assert.equal(value.status, status)
    assert.equal(value.endpoint, status === 'subscribed' ? subscription.endpoint : null)
    assert.equal(state.prompts, 0)
    assert.equal(state.cleared, 0)
    runner.unmount()
    assert.equal(listeners.size, 0)
  }
})

test('通知の許可を端末の設定で変えて戻ると、表示が追いつく。拒否の赤字も残さない', async t => {
  const { runner, state, subscription, hook, comeBack } = pushHarness(t, { permission: 'default', answer: 'denied' })
  runner.flush(hook); await tick()
  await runner.flush().enable()
  let value = runner.flush()
  assert.equal(value.status, 'denied')
  assert.equal(value.error, '通知が許可されませんでした')
  state.permission = 'granted'; state.existing = subscription
  comeBack(); await tick(); value = runner.flush()
  assert.equal(value.status, 'subscribed')
  assert.equal(value.endpoint, subscription.endpoint)
  assert.equal(value.error, null)
  state.permission = 'denied'
  value = comeBack()
  assert.equal(value.status, 'denied')
  assert.equal(state.prompts, 1, '戻ったときに許可を要求しない')
})

test('通知の許可は、オンの操作で変わった値も覚える（戻ったときに変化を取り違えない）', async t => {
  // 拒否したあと、ブラウザの設定で「未選択」へ戻して戻る: 起動時と同じ値でも、変化として拾う
  {
    const { runner, state, hook, comeBack } = pushHarness(t, { permission: 'default', answer: 'denied' })
    runner.flush(hook); await tick()
    await runner.flush().enable()
    assert.equal(runner.flush().status, 'denied')
    state.permission = 'default'
    comeBack(); await tick()
    const value = runner.flush()
    assert.equal(value.status, 'idle')
    assert.equal(value.error, null)
  }
  // オンにしたあと、オフに失敗した赤字は、許可を変えずに戻っただけでは消さない
  {
    const failing = async url => { if (url === '/api/subscribe') throw new TypeError('Load failed'); return response({ publicKey: 'AAAA' }) }
    const { runner, state, subscription, hook, comeBack } = pushHarness(t, { permission: 'default' })
    runner.flush(hook); await tick()
    state.fetch = async url => url === '/api/subscribe' ? response({}) : response({ publicKey: 'AAAA' })
    await runner.flush().enable()
    assert.equal(runner.flush().status, 'subscribed')
    state.fetch = failing
    await runner.flush().disable()
    const message = '通知をオフにできませんでした。通信を確認して、もう一度お試しください'
    assert.equal(runner.flush().error, message)
    // 戻ったときの購読の読み取りが失敗しても、「オン」を「オフ」に変えない
    state.getSubscription = async () => { throw new Error('broken') }
    comeBack(); await tick()
    const value = runner.flush()
    assert.equal(value.error, message)
    assert.equal(value.status, 'subscribed')
    assert.equal(value.endpoint, subscription.endpoint)
  }
})

test('通知をオンにする処理の途中で前面に戻っても、登録前の購読を「オン」と読まない', async t => {
  const posting = deferred()
  const { runner, state, hook, comeBack } = pushHarness(t, {
    permission: 'default',
    fetch: async url => url === '/api/subscribe' ? posting.promise : response({ publicKey: 'AAAA' }),
  })
  runner.flush(hook); await tick()
  const reading = deferred()
  const enabling = runner.flush().enable()
  // 許可のダイアログで隠れたページが、requestPermission の解決より先に前面に戻る。
  // 許可の値は変わっているので購読の読み直しが走り、その結果は処理中のあいだに届く
  state.getSubscription = () => reading.promise
  comeBack(); await tick()
  assert.equal(state.requests.at(-1), 'POST /api/subscribe')
  reading.resolve(state.existing); await tick()
  assert.equal(runner.flush().status, 'idle')
  posting.reject(new TypeError('Load failed'))
  await enabling
  const value = runner.flush()
  assert.equal(value.status, 'idle')
  assert.equal(value.busy, false)
  assert.equal(state.unsubscribed, 1)
})

test('通知をオンにできないとき: SW の準備は 10 秒で諦め、サーバの文だけをそのまま出す', async t => {
  const fallback = '通知をオンにできませんでした。通信の状態を確認し、しばらくしてからもう一度お試しください'
  const subscribeFails = result => async url => url === '/api/subscribe' ? result() : response({ publicKey: 'AAAA' })
  for (const [initial, message] of [
    [{ subscribe: async () => { throw new DOMException('Registration failed', 'AbortError') } }, fallback],
    [{ fetch: async () => { throw new TypeError('Load failed') } }, fallback],
    [{ fetch: subscribeFails(() => ({ ok: false, status: 502, json: async () => { throw new SyntaxError('Unexpected token') } })) }, fallback],
    [{ fetch: subscribeFails(() => ({ ok: false, status: 400, json: async () => ({ error: 'サーバの文' }) })) }, 'サーバの文'],
  ]) {
    const { runner, hook } = pushHarness(t, initial)
    runner.flush(hook); await tick()
    await runner.flush().enable()
    const value = runner.flush()
    assert.equal(value.error, message)
    assert.equal(value.status, 'idle')
    assert.equal(value.busy, false)
  }

  const { runner, hook } = pushHarness(t, { ready: new Promise(() => {}) })
  runner.flush(hook); await tick()
  t.mock.timers.enable({ apis: ['setTimeout'] })
  void runner.flush().enable()
  await tick()
  t.mock.timers.tick(9_999); await tick()
  assert.equal(runner.flush().busy, true)
  // enable() の完了は待たない。上限が無くなったときに、固まらずに失敗として終わらせるため
  t.mock.timers.tick(1); await tick()
  const value = runner.flush()
  assert.equal(value.busy, false)
  assert.equal(value.error, '通知の準備ができませんでした。アプリを開き直してからもう一度お試しください')
})

test('通知をオフにする: SW の準備・IndexedDB の応答・unsubscribe の false で止まらず、失敗したら「オン」のまま', async t => {
  const never = new Promise(() => {})
  for (const initial of [
    { existing: true, ready: never, clearing: never },
    { existing: true, unsubscribeResult: false },
    { registered: false },
  ]) {
    const { runner, state, hook } = pushHarness(t, initial)
    runner.flush(hook); await tick()
    void runner.flush().disable()
    await tick()
    const value = runner.flush()
    assert.equal(value.status, 'idle')
    assert.equal(value.endpoint, null)
    assert.equal(value.error, null)
    assert.equal(value.busy, false)
    assert.equal(state.cleared, 1)
    assert.deepEqual(state.requests, initial.existing ? ['DELETE /api/subscribe'] : [])
  }

  const { runner, state, hook } = pushHarness(t, { existing: true, fetch: async () => { throw new TypeError('Load failed') } })
  runner.flush(hook); await tick()
  await runner.flush().disable()
  const value = runner.flush()
  assert.equal(value.status, 'subscribed')
  assert.equal(value.error, '通知をオフにできませんでした。通信を確認して、もう一度お試しください')
  assert.equal(state.unsubscribed, 0)
  assert.equal(state.cleared, 0)
})

test('設定の通知トグル: 状態ごとに押せるかを決め、処理中はフォーカスを失わせずに押し直しを無視する', () => {
  let calls = 0
  const render = props => {
    const runner = createRunner()
    const { ReminderSection } = loader(runner, componentMocks)('src/components/ReminderSection.tsx')
    return runner.flush(ReminderSection, { busy: false, error: null, onEnable: () => calls++, onDisable: () => calls++, ...props })
  }
  const button = tree => walk(tree, n => n.type === 'button')[0]
  for (const [status, label, canToggle] of [
    ['unsupported', 'この環境では利用できません', false],
    ['ios-needs-install', 'ホーム画面への追加が必要です', false],
    ['denied', '通知が拒否されています', false],
    ['idle', 'オフ', true],
    ['subscribed', 'オン', true],
  ]) {
    const tree = render({ status })
    assert.ok(text(tree).includes(label), status)
    assert.equal(button(tree).props.disabled, !canToggle, status)
    assert.equal(walk(tree, n => n.type?.name === 'Switch').length, canToggle ? 1 : 0, status)
  }
  assert.ok(text(render({ status: 'denied' })).includes('iPhone・iPad は「設定」アプリの「通知」で'))
  // 処理の結果は、ボタンの外に常にある role="status" が読み上げる
  const announced = props => {
    const tree = render(props)
    assert.equal(walk(button(tree), n => n.props.role === 'status').length, 0)
    return walk(tree, n => n.props.role === 'status').map(text)
  }
  assert.deepEqual(announced({ status: 'idle' }), ['オフ'])
  assert.deepEqual(announced({ status: 'idle', busy: true }), ['処理中...'])
  assert.deepEqual(announced({ status: 'subscribed' }), ['オン'])
  for (const status of ['idle', 'subscribed']) {
    const pressed = button(render({ status, busy: true }))
    assert.equal(pressed.props.disabled, false)
    assert.equal(pressed.props['aria-disabled'], true)
    pressed.props.onClick()
    assert.equal(calls, 0)
  }
})

test('お知らせの古い応答が後着しても最新の再取得を上書きしない', async t => {
  const runner = createRunner(), calls = []
  globals(t, { localStorage: storage(), fetch: () => { const pending = deferred(); calls.push(pending); return pending.promise } })
  const { useNews } = loader(runner)('src/hooks/useNews.ts')
  let value = runner.flush(useNews)
  const reloaded = value.reload()
  calls[1].resolve(response([{ id: 2 }]))
  await reloaded; await tick(); value = runner.flush()
  calls[0].resolve(response([{ id: 1 }]))
  await tick(); value = runner.flush()
  assert.equal(value.news[0].id, 2)
  assert.equal(value.loading, false)
})

test('鮮度はカレンダーと本文の古い妥当Dateを使う', t => {
  globals(t, { navigator: { onLine: true } })
  const runner = createRunner()
  const { resolveFetchedAt } = loader(runner, {}, { 'src/hooks/useTimetable.ts': '\nexports.resolveFetchedAt = resolveFetchedAt' })('src/hooks/useTimetable.ts')
  const now = Date.now(), old = now - 2 * 24 * 60 * 60 * 1000
  assert.equal(resolveFetchedAt(old, now), old)
  assert.equal(resolveFetchedAt(now, old), old)
  assert.equal(resolveFetchedAt(null, old), old)
  assert.equal(resolveFetchedAt(Number.NaN, now + 10 * 60 * 1000, old), old)
  globalThis.navigator.onLine = false
  assert.equal(resolveFetchedAt(null, null), null)
})

test('時刻表フックは新しい本文だけで古いカレンダーの鮮度を上書きしない', async t => {
  const oldDate = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toUTCString()
  const rules = { default_rules: Object.fromEntries([0, 1, 2, 3, 4, 5, 6].map(day => [day, 'timetable_weekday'])), overrides: {} }
  globals(t, {
    localStorage: storage(), navigator: { onLine: true },
    fetch: async url => url.includes('calendar_rules')
      ? response(rules, oldDate) : response(structuredClone(timetable), new Date().toUTCString()),
  })
  const runner = createRunner(), { useTimetable } = loader(runner)('src/hooks/useTimetable.ts')
  const hook = () => useTimetable(dayjs('2026-10-15T07:00'))
  runner.flush(hook); await tick()
  const value = runner.flush()
  assert.equal(value.loading, false)
  assert.equal(value.error, null)
  assert.equal(value.fetchedAt, Date.parse(oldDate))
})

// 当日表示の安全規則を担う純関数（2026-12-13 の監査 F043）
test('次発: 現在の分と同じ発車は通過済み、不正な時刻は飛ばし、最終便のあとは null と 0', t => {
  t.mock.method(console, 'warn', () => {})
  const { findNextBus, countRemainingBuses } = loader(createRunner())('src/utils/findNextBus.ts')
  const schedule = ['07:50', '08:10', '08:10', '8:15', '08:30'].map(departure => ({ departure, note: '' }))
  const at = hhmm => dayjs(`2026-10-15T${hhmm}`)
  assert.deepEqual(findNextBus(schedule, at('08:00')), { entry: schedule[1], minutesUntil: 10, index: 1, headwayMinutes: 20 })
  // 08:10 ちょうどは通過済み。前便は同じ時刻の 2 本ではなく 08:10（間隔 0 にしない）、不正な 8:15 は飛ばす
  assert.deepEqual(findNextBus(schedule, at('08:10')), { entry: schedule[4], minutesUntil: 20, index: 4, headwayMinutes: 20 })
  assert.equal(findNextBus(schedule, at('07:00')).headwayMinutes, null)
  assert.equal(countRemainingBuses(schedule, at('08:00')), 3)
  assert.equal(findNextBus(schedule, at('08:30')), null)
  assert.equal(countRemainingBuses(schedule, at('08:30')), 0)
})

test('データ状態: 判定の順（読み込み中 → データなし → 日付跨ぎ → オフライン → 取得失敗 → 本文の古さ）と、時刻を隠す状態', () => {
  const { deriveDataStatus, hidesTimes, showsBand, STALE_DATA_THRESHOLD_MS } = loader(createRunner())('src/utils/deriveDataStatus.ts')
  const nowMs = Date.UTC(2026, 9, 15, 0, 0, 0)
  const base = { loading: false, refetching: false, error: null, stale: false, hasTimetable: true, isOnline: true, fetchedAt: nowMs, nowMs }
  const cases = [
    [{ loading: true, error: 'x', stale: true, isOnline: false }, 'ok'],
    [{ error: 'x', hasTimetable: false, stale: true }, 'no-data'],
    [{ stale: true, refetching: true, isOnline: false }, 'refetching-stale'],
    [{ stale: true, error: 'x', isOnline: false }, 'stale'],
    [{ isOnline: false, error: 'x' }, 'offline'],
    [{ error: 'x' }, 'fetch-failed'],
    [{ fetchedAt: nowMs - STALE_DATA_THRESHOLD_MS }, 'stale-data'],
    [{ fetchedAt: nowMs - STALE_DATA_THRESHOLD_MS + 1 }, 'ok'],
    // 端末時計の巻き戻し（差が負）は判定しない
    [{ fetchedAt: nowMs + 60_000 }, 'ok'],
    [{ fetchedAt: null }, 'ok'],
  ]
  for (const [input, expected] of cases) assert.equal(deriveDataStatus({ ...base, ...input }), expected, JSON.stringify(input))
  assert.deepEqual(['no-data', 'refetching-stale', 'stale', 'offline', 'fetch-failed', 'stale-data', 'ok'].filter(hidesTimes), ['no-data', 'refetching-stale', 'stale'])
  assert.deepEqual(['no-data', 'refetching-stale', 'stale', 'offline', 'fetch-failed', 'stale-data', 'ok'].filter(showsBand), ['offline', 'fetch-failed', 'stale-data'])
})

test('時刻表の正規化: 不正な便を除いて昇順にし、全件が不正なら運休日・特別ダイヤ以外は投げる', t => {
  t.mock.method(console, 'warn', () => {})
  const { normalizeTimetable } = loader(createRunner())('src/utils/normalizeTimetable.ts')
  const sorted = normalizeTimetable(fixtureTimetable('timetable_weekday', ['08:20', 'x', '08:10'], ['08:35']))
  assert.deepEqual(sorted.routes.campus_to_station.schedule.map(e => e.departure), ['08:10', '08:20'])
  for (const id of ['timetable_closed', 'timetable_special']) {
    assert.equal(normalizeTimetable(fixtureTimetable(id, [], [])).id, id)
  }
  assert.throws(() => normalizeTimetable(fixtureTimetable('timetable_weekday', ['x'], ['08:35'])), /時刻表データが壊れています/)
  assert.throws(() => normalizeTimetable(fixtureTimetable('timetable_holiday', [], ['08:35'])), /時刻表データが壊れています/)
})

test('カレンダーの解決: 特定日の上書きが曜日の規則に勝ち、上書きが無くても曜日の規則へ落ちる', () => {
  const { resolveCalendar } = loader(createRunner())('src/utils/resolveCalendar.ts')
  // 2026-10-15 は木曜（4）
  const rules = { default_rules: { 4: 'timetable_weekday' }, overrides: { '2026-10-15': 'timetable_event_20261015' } }
  assert.equal(resolveCalendar(rules, dayjs('2026-10-15T07:00')), 'timetable_event_20261015')
  assert.equal(resolveCalendar({ default_rules: rules.default_rules }, dayjs('2026-10-15T07:00')), 'timetable_weekday')
  // 曜日の規則も無い日は平日ダイヤ
  assert.equal(resolveCalendar({ default_rules: {}, overrides: {} }, dayjs('2026-10-16T07:00')), 'timetable_weekday')
})

test('時刻表フックの日付跨ぎ: 取得が終わる前でも、前日に取った翌日分を今日分にして stale にしない。翌日分と合わない日は stale', async t => {
  // 10/15（木）は平日、10/16（金）は上書きで休日ダイヤ。前日のうちに翌日分（休日）も取っておく
  const rules = { default_rules: Object.fromEntries([0, 1, 2, 3, 4, 5, 6].map(day => [day, 'timetable_weekday'])), overrides: { '2026-10-16': 'timetable_holiday' } }
  const files = {
    timetable_weekday: fixtureTimetable('timetable_weekday', ['08:10', '08:20'], ['08:35']),
    timetable_holiday: fixtureTimetable('timetable_holiday', ['09:00'], ['09:30']),
  }
  // 返らない取得のタイムアウト（fetchData の 15 秒のタイマー）がプロセスの終了を待たせないよう、タイマーを偽物にする
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let hang = false
  globals(t, {
    localStorage: storage(), navigator: { onLine: true },
    fetch: async url => {
      // 日付が変わったあとの取得は返さない（オフラインや遅い回線のまま）
      if (hang) return new Promise(() => {})
      if (url.includes('calendar_rules')) return response(rules)
      const id = url.match(/timetables\/(\w+)\.json/)[1]
      return response(structuredClone(files[id]))
    },
  })
  /** 10/15 23:59 に今日分と翌日分を取り終えた状態から、日付を next にして描画し直す */
  async function crossTo(next) {
    hang = false
    const runner = createRunner(), { useTimetable } = loader(runner)('src/hooks/useTimetable.ts')
    let now = dayjs('2026-10-15T23:59')
    const hook = () => useTimetable(now)
    runner.flush(hook); await tick()
    const before = runner.flush()
    assert.equal(before.timetable.id, 'timetable_weekday')
    assert.equal(before.tomorrowTimetable.id, 'timetable_holiday')
    hang = true
    now = dayjs(next)
    runner.flush(); await tick()
    return runner.flush()
  }

  const nextDay = await crossTo('2026-10-16T00:00')
  assert.equal(nextDay.stale, false)
  assert.equal(nextDay.timetable.id, 'timetable_holiday')

  // 翌日分の対象日（10/16）と合わない日（10/17）へ進んだら、前日に取った時刻は出さない
  const skipped = await crossTo('2026-10-17T00:00')
  assert.equal(skipped.stale, true)
})

test('時刻表フックの日付跨ぎ: 日付が変わった最初の描画（effect の前）から、翌日分があれば今日分として出し、無ければ stale', async t => {
  // 10/16 は上書きで休日ダイヤ。翌日分の取得を失敗させる場合（tomorrowTimetable が null）も試す
  const rules = { ...weekdayRules(), overrides: { '2026-10-16': 'timetable_holiday' } }
  const files = {
    timetable_weekday: fixtureTimetable('timetable_weekday', ['08:10', '08:20'], ['08:35']),
    timetable_holiday: fixtureTimetable('timetable_holiday', ['09:00'], ['09:30']),
  }
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let failTomorrow = false
  globals(t, {
    localStorage: storage(), navigator: { onLine: true },
    fetch: async url => {
      if (url.includes('calendar_rules')) return response(rules)
      const id = url.match(/timetables\/(\w+)\.json/)[1]
      if (failTomorrow && id === 'timetable_holiday') throw new Error('offline')
      return response(structuredClone(files[id]))
    },
  })
  /** 10/15 23:59 に取り終えたあと、日付を 10/16 00:00 にして effect を走らせずに 1 回だけ描画する */
  async function firstRenderAfterMidnight() {
    const runner = createRunner(), { useTimetable } = loader(runner)('src/hooks/useTimetable.ts')
    let now = dayjs('2026-10-15T23:59')
    const hook = () => useTimetable(now)
    runner.flush(hook); await tick()
    assert.equal(runner.flush().timetable.id, 'timetable_weekday')
    now = dayjs('2026-10-16T00:00')
    return runner.renderOnce()
  }

  const promoted = await firstRenderAfterMidnight()
  assert.equal(promoted.stale, false)
  assert.equal(promoted.timetable.id, 'timetable_holiday')
  assert.equal(promoted.tomorrowTimetable, null)

  failTomorrow = true
  const missing = await firstRenderAfterMidnight()
  assert.equal(missing.stale, true)
})

// データ JSON の取得の共通部分（src/utils/fetchData.ts。2026-12-13 の監査 F036・F164・F009）
test('取得: JSON として読めない応答は読める文のエラーにし、手動更新でも素の URL のキャッシュへ書き戻さない', async t => {
  const puts = []
  let broken = false
  // /data/*.json に HTML が 200 で返った場合（ふつうは 404 になる。その保険）
  const html = () => ({ ok: true, json: async () => { throw new SyntaxError("Unexpected token '<'") }, headers: { get: () => null }, clone: html })
  globals(t, {
    localStorage: storage(), navigator: { onLine: true },
    caches: { open: async () => ({ put: async key => { puts.push(key) }, delete: async () => true }) },
    fetch: async url => broken ? html() : cloneable(url.includes('calendar_rules') ? weekdayRules() : structuredClone(timetable)),
  })
  const runner = createRunner(), { useTimetable } = loader(runner)('src/hooks/useTimetable.ts')
  runner.flush(() => useTimetable(dayjs('2026-10-15T07:00'))); await tick()
  // 読めた応答は、これまでどおり素の URL へ書き戻す
  assert.equal(await runner.flush().refresh(), true); await tick()
  assert.deepEqual(puts.sort(), ['/data/calendar_rules.json', '/data/timetables/timetable_weekday.json'])
  puts.length = 0
  broken = true
  assert.equal(await runner.flush().refresh(), false); await tick()
  const value = runner.flush()
  assert.equal(value.error, '/data/calendar_rules.json を読み取れませんでした（JSON ではない応答）')
  assert.deepEqual(puts, [], '読めなかった応答はキャッシュへ書き込まない')
  assert.equal(value.timetable.id, 'timetable_weekday', '前回取得した時刻表は残す')
})

test('取得: 15 秒応答しない取得はタイムアウトのエラーにし、読み込み中のままにしない', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  globals(t, {
    localStorage: storage(), navigator: { onLine: true },
    // signal で中断されるまで応答しない
    fetch: (url, init) => new Promise((_, reject) => {
      init.signal.addEventListener('abort', () => reject(new DOMException('The operation was aborted.', 'AbortError')))
    }),
  })
  const runner = createRunner(), { useTimetable } = loader(runner)('src/hooks/useTimetable.ts')
  runner.flush(() => useTimetable(dayjs('2026-10-15T07:00'))); await tick()
  t.mock.timers.tick(14_999); await tick()
  assert.equal(runner.flush().loading, true)
  t.mock.timers.tick(1); await tick(); await tick()
  const value = runner.flush()
  assert.equal(value.loading, false)
  assert.equal(value.error, '/data/calendar_rules.json の取得がタイムアウトしました')
})

test('取得: 応答は来ても本文の読み取りが 15 秒終わらなければ、JSON ではない応答ではなくタイムアウトのエラーにする', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  globals(t, {
    localStorage: storage(), navigator: { onLine: true },
    // ヘッダーまでは返るが、本文は signal で中断されるまで読み終わらない
    fetch: async (url, init) => ({
      ok: true, headers: { get: () => null },
      json: () => new Promise((_, reject) => {
        init.signal.addEventListener('abort', () => reject(new DOMException('The operation was aborted.', 'AbortError')))
      }),
    }),
  })
  const runner = createRunner(), { useTimetable } = loader(runner)('src/hooks/useTimetable.ts')
  runner.flush(() => useTimetable(dayjs('2026-10-15T07:00'))); await tick()
  t.mock.timers.tick(14_999); await tick()
  assert.equal(runner.flush().loading, true)
  t.mock.timers.tick(1); await tick(); await tick()
  const value = runner.flush()
  assert.equal(value.loading, false)
  assert.equal(value.error, '/data/calendar_rules.json の取得がタイムアウトしました')
})

test('お知らせ: news.json が配列でなければ、画面を落とさず取得の失敗として扱う', async t => {
  globals(t, { localStorage: storage(), fetch: async () => response({}) })
  const runner = createRunner(), { useNews } = loader(runner)('src/hooks/useNews.ts')
  runner.flush(useNews); await tick()
  const value = runner.flush()
  assert.deepEqual(value.news, [])
  assert.equal(value.error, '/data/news.json の形式が正しくありません')
  assert.equal(value.loading, false)
})

/** 最初の取得だけは自動で返し、そのあとの取得は calls に積んで手で返す */
function manualTimetableFetch(t) {
  const calls = []
  const state = { auto: true, calls }
  globals(t, {
    localStorage: storage(), navigator: { onLine: true },
    fetch: url => {
      if (state.auto) return Promise.resolve(response(url.includes('calendar_rules') ? weekdayRules() : structuredClone(timetable)))
      const pending = deferred(); calls.push({ url, ...pending }); return pending.promise
    },
  })
  return state
}

test('時刻表フック: 再取得のあいだも前回の失敗を消さず、取得に成功したときに消す', async t => {
  const fetches = manualTimetableFetch(t)
  const runner = createRunner(), { useTimetable } = loader(runner)('src/hooks/useTimetable.ts')
  runner.flush(() => useTimetable(dayjs('2026-10-15T07:00'))); await tick()
  fetches.auto = false
  const failed = runner.flush().refresh()
  fetches.calls[0].reject(new Error('offline'))
  assert.equal(await failed, false); await tick()
  assert.equal(runner.flush().error, 'offline')
  const retried = runner.flush().refresh()
  let value = runner.flush()
  assert.equal(value.refetching, true)
  assert.equal(value.error, 'offline', '再取得のあいだも失敗の帯を出したままにする')
  fetches.calls[1].resolve(cloneable(weekdayRules())); await tick()
  fetches.calls[2].resolve(cloneable(structuredClone(timetable)))
  assert.equal(await retried, true); await tick()
  value = runner.flush()
  assert.equal(value.error, null)
  assert.equal(value.refetching, false)
})

test('週間カレンダーの再取得失敗はloading行を残さず、再試行できる', async t => {
  const runner = createRunner(), calls = []
  globals(t, { fetch: () => { const pending = deferred(); calls.push(pending); return pending.promise } })
  const { useWeekTimetables } = loader(runner)('src/hooks/useWeekTimetables.ts')
  const hook = () => useWeekTimetables(dayjs('2026-10-15'), true, 1, true)
  runner.flush(hook)
  const rules = { default_rules: Object.fromEntries([0, 1, 2, 3, 4, 5, 6].map(day => [day, 'timetable_weekday'])), overrides: {} }
  calls[0].resolve(response(rules)); await tick()
  let value = runner.flush()
  assert.equal(value.days[0].status, 'loading')
  const retry = value.reload(); runner.flush()
  calls[2].reject(new Error('offline')); await retry; await tick()
  value = runner.flush()
  assert.equal(value.days.length, 0)
  assert.equal(value.loading, false)
  assert.equal(value.error, 'offline')
  calls[1].resolve(response(timetable)); await tick()
  assert.equal(runner.flush().days.length, 0, '旧本文の成功は失敗した新世代を上書きしない')
  const again = value.reload(); runner.flush()
  calls[3].resolve(response(rules)); await again; await tick(); runner.flush()
  calls[4].resolve(response(timetable)); await tick()
  assert.equal(runner.flush().days[0].status, 'ok')
})

function appHarness(t) {
  const runner = createRunner(), state = {
    now: dayjs('2026-10-15T07:00'), stale: false, refresh: async () => true,
    weekReloads: 0, newsReloads: 0, rejectRelated: false, pendingRelated: null,
    timetable, loading: false, error: null, isOnline: true, needRefresh: false, toasts: [], scrolls: [],
    push: { status: 'idle', endpoint: null }, reminders: { marked: new Set(), loadState: 'idle' }, updateServiceWorker() {},
  }
  globals(t, { window: { matchMedia: () => ({ matches: false }), setTimeout, clearTimeout, scrollTo: (x, y) => { state.scrolls.push([x, y]) } } })
  const componentNames = ['StatusCard', 'StatusBand', 'RouteToggle', 'NextBusCard', 'UpcomingList', 'FullTimetableSheet', 'BellIcon', 'EndOfServiceCard', 'SpecialScheduleCard', 'BottomTabBar', 'Sidebar', 'MapTab', 'MenuTab', 'NewsScreen', 'WeeklyScreen', 'SettingsScreen', 'HelpScreen', 'UpdateBanner']
  const mocks = {
    '@phosphor-icons/react': componentMocks['@phosphor-icons/react'],
    'virtual:pwa-register/react': { useRegisterSW: () => ({ needRefresh: [state.needRefresh], updateServiceWorker: state.updateServiceWorker }) },
    './hooks/useSettings': { useSettings: () => ({ settings: { defaultRoute: 'campus_to_station', fontSize: 'medium', theme: 'light' } }) },
    './hooks/useJSTClock': { useJSTClock: () => state.now },
    './hooks/useTimetable': { useTimetable: () => ({ timetable: state.timetable, tomorrowTimetable: null, loading: state.loading, refetching: false, error: state.error, stale: state.stale, fetchedAt: Date.now(), refresh: () => state.refresh() }) },
    './hooks/useOnlineStatus': { useOnlineStatus: () => state.isOnline },
    './hooks/usePushSubscription': { usePushSubscription: () => state.push },
    './hooks/useDepartureReminders': { useDepartureReminders: () => state.reminders },
    './hooks/useNews': { useNews: () => ({ news: [], readIds: new Set(), reload: async () => { state.newsReloads++; if (state.rejectRelated) throw new Error('news offline'); await state.pendingRelated } }) },
    './hooks/useWeekTimetables': { useWeekTimetables: () => ({ days: [], reload: async () => { state.weekReloads++; if (state.rejectRelated) throw new Error('week offline'); await state.pendingRelated } }) },
    './hooks/useNativeBounce': { useNativeBounce() {} },
    './hooks/useOverlayA11y': { setInert() {} },
    './hooks/usePressable': { usePressable: () => ({ pressHandlers: {} }) },
    './components/StatusParts': components,
    './components/Toast': { Toast: marker('Toast'), useToast: () => ({ toast: {}, showToast: message => { state.toasts.push(message) } }) },
    './components/DayBadge': { DayBadge: components.DayBadge, diagramTypeLabel: type => `label:${type}` },
    './components/MobilePwaGuide': { MobilePwaGuide: marker('MobilePwaGuide'), shouldShowMobilePwaGuide: () => false },
    ...Object.fromEntries(componentNames.map(name => [`./components/${name}`, { [name]: components[name] ?? marker(name) }])),
  }
  const { default: App } = loader(runner, mocks)('src/App.tsx')
  return { runner, App, state }
}

test('開いた全時刻表は日付変更・stale直後の描画から閉じる', t => {
  for (const change of [{ now: dayjs('2026-10-16T00:00') }, { stale: true }]) {
    const { runner, App, state } = appHarness(t)
    let tree = runner.renderOnce(App)
    findButton(tree, '全時刻表').props.onClick()
    tree = runner.renderOnce()
    assert.equal(walk(tree, n => n.type === components.FullTimetableSheet)[0].props.open, true)
    Object.assign(state, change)
    tree = runner.renderOnce()
    assert.equal(walk(tree, n => n.type === components.FullTimetableSheet)[0].props.open, false)
  }
})

test('ホーム更新成功で週間・お知らせも更新し、個別失敗を未処理rejectionにしない', async t => {
  const { runner, App, state } = appHarness(t)
  state.rejectRelated = true
  const tree = runner.renderOnce(App)
  walk(tree, n => n.type === 'button' && n.props['aria-label'] === '時刻データを更新')[0].props.onClick()
  await tick()
  assert.equal(state.weekReloads, 1)
  assert.equal(state.newsReloads, 1)
})

test('ホーム時刻表更新失敗では関連データの更新成功と取り違えない', async t => {
  const { runner, App, state } = appHarness(t)
  state.refresh = async () => false
  const tree = runner.renderOnce(App)
  walk(tree, n => n.type === 'button' && n.props['aria-label'] === '時刻データを更新')[0].props.onClick()
  await tick()
  assert.equal(state.weekReloads, 0)
  assert.equal(state.newsReloads, 0)
})

test('二次取得が応答しなくても主時刻表の更新後はボタンを再び操作できる', async t => {
  const { runner, App, state } = appHarness(t)
  const spinTimers = []
  globals(t, { window: { ...globalThis.window, setTimeout: callback => { spinTimers.push(callback); return 1 }, clearTimeout() {} } })
  state.pendingRelated = deferred().promise
  let tree = runner.renderOnce(App)
  const refreshButton = current => walk(current, n => n.type === 'button' && n.props['aria-label'] === '時刻データを更新')[0]
  refreshButton(tree).props.onClick()
  await tick()
  assert.equal(state.weekReloads, 1)
  assert.equal(state.newsReloads, 1)
  assert.equal(spinTimers.length, 1, '二次取得を待たずに主更新の終了処理へ進む')
  spinTimers[0]()
  tree = runner.renderOnce()
  assert.equal(refreshButton(tree).props.disabled, false)
})

test('更新の成功は「取得しました」と言い、「最新」とは言わない。設定のバージョン行は待機中の更新を見る', async t => {
  const { runner, App, state } = appHarness(t)
  state.needRefresh = true
  const tree = runner.renderOnce(App)
  // 起動から 5 秒以内はバナーではなく自動適用になるが、設定には待機中の更新として渡す
  assert.equal(walk(tree, n => n.type.name === 'SettingsScreen')[0].props.updateAvailable, true)
  walk(tree, n => n.type === 'button' && n.props['aria-label'] === '時刻データを更新')[0].props.onClick()
  await tick()
  assert.equal(state.toasts.at(-1), '✓ 時刻データを取得しました')
})

test('ホームの日付ピルの読み上げに、ダイヤ種別（DayBadge のラベル）が入る', t => {
  const { runner, App } = appHarness(t)
  const pill = walk(runner.renderOnce(App), n => n.type === 'button' && String(n.props['aria-label']).includes('週間ダイヤを開く'))[0]
  assert.equal(pill.props['aria-label'], '10月15日（木）label:weekday・週間ダイヤを開く')
})

test('データの状態の変化は、常にある 1 つの role="status" が読み上げる。帯・カードの見出しと同じ文にする', t => {
  const { runner, App, state } = appHarness(t)
  const load = loader(createRunner(), componentMocks)
  const { StatusBand } = load('src/components/StatusBand.tsx')
  const { StatusCard } = load('src/components/StatusCard.tsx')
  const normal = { timetable, error: null, stale: false, isOnline: true }
  for (const [change, headline, Shown] of [
    [{}, '', null],
    [{ isOnline: false }, 'オフラインです', StatusBand],
    [{ error: 'x' }, '時刻表を取得できませんでした', StatusBand],
    [{ stale: true }, '日付が変わりました', StatusCard],
    [{ error: 'x', timetable: null }, '時刻表を取得できませんでした', StatusCard],
    [{}, '', null],
  ]) {
    Object.assign(state, normal, change)
    const tree = runner.renderOnce(App)
    const live = walk(tree, n => n.props.role === 'status')
    assert.deepEqual(live.map(text), [headline], JSON.stringify(change))
    // 背面レイヤーの中に置くと、オーバーレイを開いている間は inert になって伝わらない
    const background = walk(tree, n => n.props.className === 'app-shell')
    assert.equal(walk(background, n => n.props.role === 'status').length, 0)
    const shown = walk(tree, n => n.type?.name === 'StatusBand' || n.type?.name === 'StatusCard')
    assert.equal(shown.length, Shown ? 1 : 0, JSON.stringify(change))
    if (Shown) assert.ok(text(Shown(shown[0].props)).includes(headline))
  }
})

test('マップタブ: 座標が届くまではバスタブと同じ読み込み中・取得失敗の表示を出し、stale のときは地図を出す', t => {
  const named = (tree, name) => walk(tree, n => n.type?.name === name)
  for (const [change, expected] of [
    [{ loading: true, timetable: null }, 'Spinner'],
    [{ error: 'offline', timetable: null }, 'StatusCard'],
    [{ stale: true }, 'MapTab'],
  ]) {
    const { runner, App, state } = appHarness(t)
    Object.assign(state, change)
    named(runner.renderOnce(App), 'BottomTabBar')[0].props.onChange('map')
    const tree = runner.renderOnce()
    for (const name of ['Spinner', 'StatusCard', 'MapTab']) {
      assert.equal(named(tree, name).length, name === expected ? 1 : 0, `${JSON.stringify(change)} で ${name}`)
    }
  }
})

test('タブを選ぶと文書の先頭へ戻す（前のタブのスクロール量を持ち越さない）', t => {
  // 下タブ（モバイル）とサイドバー（PC）のどちらから選んでも同じ
  for (const name of ['BottomTabBar', 'Sidebar']) {
    const { runner, App, state } = appHarness(t)
    const tabs = () => walk(runner.renderOnce(App), n => n.type?.name === name)[0]
    tabs().props.onChange('menu')
    assert.deepEqual(state.scrolls, [[0, 0]], name)
    assert.equal(tabs().props.active, 'menu', name)
    // 表示中のタブをもう一度押したときも先頭へ戻す
    tabs().props.onChange('menu')
    assert.deepEqual(state.scrolls, [[0, 0], [0, 0]], name)
  }
})

test('通知の件数と印は、当日の時刻表に実在する、これから出る便の予約だけを数える（発車の分は過ぎた便）', t => {
  for (const [time, marked, summary, expected] of [
    ['07:00', ['08:10', '23:59'], '本日 1 件設定中 ・ 10分前', ['08:10']],
    ['07:00', ['23:59'], '未設定', []],
    ['08:09', ['08:10', '08:20'], '本日 2 件設定中 ・ 10分前', ['08:10', '08:20']],
    ['08:10', ['08:10', '08:20'], '本日 1 件設定中 ・ 10分前', ['08:20']],
    ['08:10', ['08:10'], '未設定', []],
  ]) {
    const { runner, App, state } = appHarness(t)
    state.now = dayjs(`2026-10-15T${time}`)
    state.push = { status: 'subscribed', endpoint: 'https://push.example.test/subscription' }
    state.reminders = { marked: new Set(marked), loadState: 'ok', lead: 10 }
    const tree = runner.renderOnce(App)
    assert.ok(text(findButton(tree, '発車前に通知')).includes(summary), summary)
    assert.deepEqual([...walk(tree, n => n.type === components.FullTimetableSheet)[0].props.marked], expected)
  }
})

test('次のバスのカードはルートごとに作り直す（ゲージを前のルートの角度から動かさない）', t => {
  const { runner, App } = appHarness(t)
  const named = (tree, name) => walk(tree, n => n.type?.name === name)[0]
  let tree = runner.renderOnce(App)
  const before = named(tree, 'NextBusCard').key
  named(tree, 'RouteToggle').props.onChange('station_to_campus')
  tree = runner.renderOnce()
  assert.equal(named(tree, 'NextBusCard').props.next.entry.departure, '08:35')
  assert.notEqual(named(tree, 'NextBusCard').key, before)
})

test('待機中の SW: 起動から 5 秒以内は自動で 1 回だけ適用し、それ以降はバナーを出す。App は自分で waiting を探さない', t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 9, 14, 22, 0, 0) })
  for (const [elapsed, applied, banners] of [[4_999, 1, 0], [5_000, 0, 1]]) {
    const { runner, App, state } = appHarness(t)
    const updates = [], lookups = []
    state.updateServiceWorker = reload => { updates.push(reload) }
    globals(t, {
      window: { ...globalThis.window, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) },
      document: { visibilityState: 'visible', addEventListener() {}, removeEventListener() {}, documentElement: { classList: { toggle() {} }, style: { setProperty() {} } } },
      navigator: { serviceWorker: { addEventListener() {}, removeEventListener() {}, getRegistration: async () => { lookups.push(1) } } },
    })
    runner.flush(App)
    t.mock.timers.tick(elapsed)
    state.needRefresh = true
    const tree = runner.flush()
    assert.deepEqual(updates, Array(applied).fill(true))
    assert.equal(walk(tree, n => n.type?.name === 'UpdateBanner').length, banners)
    assert.equal(lookups.length, 0)
    runner.unmount()
  }
})

test('更新バナーの「更新」: SW に制御された画面は適用に任せ、制御されていない画面は自分で読み直す（両方はしない）', t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 9, 14, 22, 0, 0) })
  for (const [controller, expected] of [[{}, ['apply']], [null, ['reload']]]) {
    const { runner, App, state } = appHarness(t)
    const done = []
    state.updateServiceWorker = () => { done.push('apply') }
    globals(t, {
      window: { ...globalThis.window, location: { reload: () => { done.push('reload') } }, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) },
      document: { visibilityState: 'visible', addEventListener() {}, removeEventListener() {}, documentElement: { classList: { toggle() {} }, style: { setProperty() {} } } },
      navigator: { serviceWorker: { controller } },
    })
    runner.flush(App)
    t.mock.timers.tick(5_000)
    state.needRefresh = true
    walk(runner.flush(), n => n.type?.name === 'UpdateBanner')[0].props.onUpdate()
    assert.deepEqual(done, expected)
    runner.unmount()
  }
})

test('アプリの初期化: 1 段が失敗しても残りの段を行い、最後に必ず再読み込みする', async t => {
  const { runner, App } = appHarness(t)
  const done = []
  let reloaded = 0
  const errors = t.mock.method(console, 'error', () => {})
  globals(t, {
    window: { ...globalThis.window, confirm: () => true, location: { reload: () => { reloaded++ } }, caches: {} },
    navigator: { serviceWorker: { getRegistrations: async () => { throw new Error('denied') } } },
    localStorage: { clear: () => { done.push('localStorage') } },
    caches: { keys: async () => ['timetable-data'], delete: async key => { done.push(`caches:${key}`); return true } },
  })
  walk(runner.renderOnce(App), n => n.type?.name === 'BottomTabBar')[0].props.onChange('menu')
  await walk(runner.renderOnce(), n => n.type?.name === 'MenuTab')[0].props.onInitApp()
  assert.deepEqual(done, ['localStorage', 'caches:timetable-data'], 'SW の登録解除に失敗しても、後ろの 2 段を行う')
  assert.equal(reloaded, 1)
  assert.equal(errors.mock.callCount(), 1)
})

test('お知らせ詳細をEscapeで閉じても元の行へフォーカスを戻す', async t => {
  const runner = createRunner()
  let escape, restored = 0
  const row = { focus: () => restored++ }
  globals(t, { document: { activeElement: row, contains: node => node === row } })
  const mocks = {
    ...componentMocks,
    '../hooks/useOverlayA11y': { useOverlayA11y: (_open, options) => { escape = options.onEscape; return { current: null } }, setInert() {} },
  }
  const { NewsScreen } = loader(runner, mocks)('src/components/NewsScreen.tsx')
  let tree = runner.flush(NewsScreen, { open: true, onClose() {}, news: [{ id: 1, title: 'お知らせ' }], loading: false, error: null, readIds: new Set(), markAsRead() {}, reload: async () => {} })
  walk(tree, node => node.type.name === 'NewsListItem')[0].props.onOpen()
  runner.flush(); escape(); runner.flush()
  await new Promise(resolve => setTimeout(resolve, 5))
  assert.equal(restored, 1)
})

test('お知らせが 0 件のときは空の表示を出し、読み込み中・取得失敗・お知らせがあるときは出さない', () => {
  const runner = createRunner()
  const { NewsScreen } = loader(runner, componentMocks)('src/components/NewsScreen.tsx')
  const base = { open: true, onClose() {}, news: [], loading: false, error: null, readIds: new Set(), markAsRead() {}, reload: async () => {} }
  const showsEmpty = props => text(runner.flush(NewsScreen, { ...base, ...props })).includes('お知らせはありません')
  assert.equal(showsEmpty({}), true)
  assert.equal(showsEmpty({ loading: true }), false)
  assert.equal(showsEmpty({ error: '/data/news.json の取得に失敗しました (500)' }), false)
  assert.equal(showsEmpty({ news: [{ id: 1, title: 'お知らせ', tag: 'info', tagLabel: 'お知らせ', unread: false }] }), false)
})

test('文字を選んでコピーできるのは、お知らせ詳細の題と本文、エラー文だけ', () => {
  const selectable = tree => walk(tree, n => String(n.props.className ?? '').split(' ').includes('selectable'))
  const render = (file, name, props, expose) => {
    const runner = createRunner()
    return runner.flush(loader(runner, componentMocks, expose && { [file]: expose })(file)[name], props)
  }
  const news = 'src/components/NewsScreen.tsx'
  const [title, body, ...rest] = selectable(render(news, 'NewsDetail', { item: { title: '題', body: '<p>本文</p>', tag: 'info', tagLabel: '案内' }, onBack() {} }, '\nexports.NewsDetail = NewsDetail'))
  assert.deepEqual([title.type, text(title), body.props.dangerouslySetInnerHTML.__html, rest.length], ['h2', '題', '<p>本文</p>', 0])

  const base = { open: true, onClose() {}, news: [], loading: false, readIds: new Set() }
  assert.deepEqual(selectable(render(news, 'NewsScreen', { ...base, error: '取得の失敗' })).map(text), ['取得の失敗'])
  const card = { status: 'no-data', isOnline: true, fetchedAt: null, now: dayjs('2026-10-15T07:00'), refreshing: false, onRetry() {}, errorMessage: '取得の失敗' }
  assert.deepEqual(selectable(render('src/components/StatusCard.tsx', 'StatusCard', card)).map(text), ['取得の失敗'])
  assert.deepEqual(selectable(render('src/components/ReminderSection.tsx', 'ReminderSection', { status: 'idle', busy: false, error: 'オンの失敗' })).map(text), ['オンの失敗'])

  const runner = createRunner()
  const { FullTimetableSheet } = loader(runner, componentMocks)('src/components/FullTimetableSheet.tsx')
  findButton(runner.flush(FullTimetableSheet, { ...sheetProps(), reminderError: '保存の失敗' }), '通知を変更').props.onClick()
  assert.deepEqual(selectable(runner.flush()).map(text), ['保存の失敗'])
})

test('週間ダイヤの各行の読み上げに、ダイヤ種別（DayBadge のラベル）が入る', () => {
  const runner = createRunner()
  const load = loader(runner, componentMocks, { 'src/components/WeeklyScreen.tsx': '\nexports.WeekRow = WeekRow' })
  const { WeekRow } = load('src/components/WeeklyScreen.tsx')
  const tree = runner.flush(WeekRow, {
    day: { date: dayjs('2026-10-15'), dateKey: '2026-10-15', timetableId: 'timetable_weekday', diagramType: 'weekday', status: 'ok', timetable },
    route: 'campus_to_station', isToday: true, onSelect() {},
  })
  assert.equal(walk(tree, n => n.type === 'button')[0].props['aria-label'], '10月15日（木） 今日 label:weekday 2本')
})

test('エラー画面に、時刻表を取得できないときのカードと同じ 2 つのリンク（同じ URL・文言）を出す', () => {
  const links = tree => walk(tree, n => n.type === 'a').map(n => ({ href: n.props.href, text: text(n), target: n.props.target, rel: n.props.rel }))
  const runner = createRunner()
  // テストの react は hook だけを持つので、クラスの基底を足す
  runner.hooks.Component = class { constructor(props) { this.props = props } }
  const load = loader(runner, componentMocks)
  const { ErrorBoundary } = load('src/components/ErrorBoundary.tsx')
  const { StatusCard } = load('src/components/StatusCard.tsx')
  const card = runner.flush(StatusCard, { status: 'no-data', isOnline: true, fetchedAt: null, now: dayjs('2026-10-15T07:00'), refreshing: false, onRetry() {}, errorMessage: null })
  const expected = links(card)
  assert.equal(expected.length, 2)
  const boundary = new ErrorBoundary({ children: null })
  boundary.state = ErrorBoundary.getDerivedStateFromError()
  assert.deepEqual(links(boundary.render()), expected)
})

test('時計: 分の境界（00 秒 000）で更新し、発火のたびに次の境界へ合わせ直す', t => {
  // 2026-10-15 12:00:30.500 JST
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.UTC(2026, 9, 15, 3, 0, 30, 500) })
  globals(t, { document: { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} } })
  const runner = createRunner(), { useJSTClock } = loader(runner)('src/hooks/useJSTClock.ts')
  assert.equal(runner.flush(useJSTClock).format('HH:mm:ss.SSS'), '12:00:30.500')
  t.mock.timers.tick(29_499)
  assert.equal(runner.flush().format('HH:mm'), '12:00')
  t.mock.timers.tick(1)
  assert.equal(runner.flush().format('HH:mm:ss.SSS'), '12:01:00.000')
  t.mock.timers.tick(60_000)
  assert.equal(runner.flush().format('HH:mm:ss.SSS'), '12:02:00.000')
  runner.unmount()
})

test('案内文: 存在しない項目名を指さず、確かめていない「最新」を言わない', () => {
  const srcDir = path.join(root, 'src')
  const files = readdirSync(srcDir, { recursive: true }).filter(file => /\.(tsx?|css)$/.test(file))
  const containing = phrase => files.filter(file => readFileSync(path.join(srcDir, file), 'utf8').includes(phrase)).map(file => file.replaceAll('\\', '/'))
  // 「表示・通知オプション」はメニューの「設定」の副題で、項目名ではない
  assert.deepEqual(containing('表示・通知オプション'), ['components/MenuTab.tsx'])
  for (const phrase of ['最新の状態です', '最新の時刻データ', '更新データがあります']) assert.deepEqual(containing(phrase), [], phrase)
})

test('ヘルプの「オフラインで参照できる」日数が、Service Worker のデータキャッシュの保持期間と一致する', () => {
  const found = readFileSync(path.join(root, 'vite.config.ts'), 'utf8').match(/maxAgeSeconds: 60 \* 60 \* 24 \* (\d+)/)
  assert.ok(found, 'vite.config.ts から timetable-data の保持日数を取り出せる')
  assert.match(readFileSync(path.join(root, 'src/components/HelpScreen.tsx'), 'utf8'), new RegExp(`おおむね ${found[1]} 日のあいだ、オフラインでも参照できます`))
})

// Cloudflare Pages は、同じヘッダーを複数のルールが付けるとカンマで連結する（ルールの具体性では選ばない）。
// /* に Cache-Control を置くと /assets/* などの値と連結され、max-age が矛盾する（2026-11-02 に本番で確認）。
// HTML などは Pages の既定（public, max-age=0, must-revalidate）に任せる。
function parseHeadersFile(text) {
  const rules = []
  for (const line of text.split('\n')) {
    if (line.trim() === '' || line.trimStart().startsWith('#')) continue
    if (!/^\s/.test(line)) rules.push({ path: line.trim(), headers: [] })
    else rules.at(-1).headers.push(line.trim())
  }
  return rules
}

test('_headers: Cache-Control を複数のルールが重ねて付けない', () => {
  const rules = parseHeadersFile(readFileSync(path.join(root, 'public/_headers'), 'utf8'))
  const cacheRules = rules.filter(r => r.headers.some(h => /^cache-control:/i.test(h)))
  const catchAll = rules.find(r => r.path === '/*')
  assert.ok(catchAll, '/* のルールがある')
  assert.equal(catchAll.headers.some(h => /^cache-control:/i.test(h)), false, '/* に Cache-Control を置かない')
  // Cache-Control を持つルールのパスが互いに重ならない（/data/*.json は /data/timetables/ 配下にも一致する）
  const toRe = p => new RegExp('^' + p.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$')
  for (const a of cacheRules) {
    for (const b of cacheRules) {
      if (a === b) continue
      const sample = b.path.replace(/\*/g, 'x/y')
      assert.equal(toRe(a.path).test(sample), false, `${a.path} と ${b.path} が重なる`)
    }
  }
})

test('_headers: データ JSON は保存させず、アセットとアイコンは長期キャッシュする', () => {
  const rules = parseHeadersFile(readFileSync(path.join(root, 'public/_headers'), 'utf8'))
  const value = p => rules.find(r => r.path === p)?.headers.find(h => /^cache-control:/i.test(h))
  assert.match(value('/data/*.json') ?? '', /no-store/)
  assert.match(value('/assets/*') ?? '', /max-age=31536000, immutable/)
  assert.match(value('/icons/*') ?? '', /max-age=86400/)
})

// CSP Report-Only の script-src は、index.html のインライン script を SHA-256 で許可している。
// Git の中の index.html は LF（.gitattributes は eol=lf）。本番の配信も LF だった記録がある（MIGRATION.md、2026-11）。
// そのため、ハッシュは LF に揃えて計算する。
// index.html を直してハッシュを直し忘れると、本番の Report-Only がその script を違反として報告する。
test('_headers: CSP Report-Only の script-src のハッシュが、index.html のインライン script と過不足なく一致する', () => {
  const html = readFileSync(path.join(root, 'index.html'), 'utf8')
  const inline = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)]
    .map(m => `'sha256-${createHash('sha256').update(m[1].replace(/\r\n/g, '\n')).digest('base64')}'`)
  assert.ok(inline.length > 0, 'index.html にインライン script がある')
  const rules = parseHeadersFile(readFileSync(path.join(root, 'public/_headers'), 'utf8'))
  const csp = rules.find(r => r.path === '/*')?.headers.find(h => /^content-security-policy-report-only:/i.test(h)) ?? ''
  const scriptSrc = csp.split(';').map(part => part.trim()).find(part => part.startsWith('script-src ')) ?? ''
  const allowed = scriptSrc.split(/\s+/).filter(token => token.startsWith("'sha256-"))
  assert.deepEqual([...new Set(allowed)].sort(), [...new Set(inline)].sort())
})

// 404.html が無いと、Pages は無い /data/*.json にも index.html を 200 で返し、SW がそれを時刻表のキャッシュに入れうる（F036）。
test('無いパスは 404: 404.html があり、index.html へ流す規則は無く、プリキャッシュに入れず、CSP に触れない', () => {
  const html = readFileSync(path.join(root, 'public/404.html'), 'utf8').replace(/<!--[\s\S]*?-->/g, '')
  assert.doesNotMatch(html, /<script|<style|\sstyle=|\son\w+=/i)
  assert.match(html, /<a href="\/">/)
  const redirects = path.join(root, 'public/_redirects')
  const rules = existsSync(redirects) ? readFileSync(redirects, 'utf8').split('\n').filter(line => line.trim() && !line.trim().startsWith('#')) : []
  assert.deepEqual(rules, [])
  assert.match(readFileSync(path.join(root, 'vite.config.ts'), 'utf8'), /globIgnores: \[[^\]]*'404\.html'/)
})

// キャッシュ名と IndexedDB の名前・版は、ファイルをまたいで文字列だけで結ばれている。
// push-sw.js は import できず、vite.config.ts や push-sw.js を変えると SW の更新の案内が出るので、ソースを読んで比べる。
test('ファイルをまたぐ定数（データキャッシュ名、予約ミラーの IndexedDB の名前・ストア・キー・版）が一致する', () => {
  const source = file => readFileSync(path.join(root, file), 'utf8')
  /** 1 件だけ一致することを確かめて、その値を返す（取り出せなければ失敗させる） */
  const only = (file, re) => {
    const found = [...source(file).matchAll(re)].map(m => m[1])
    assert.equal(found.length, 1, `${file} から ${re} を 1 件だけ取り出せる（実際: ${JSON.stringify(found)}）`)
    return found[0]
  }
  const dataCache = only('src/hooks/useTimetable.ts', /^const DATA_CACHE = '([^']+)'/gm)
  assert.equal(only('vite.config.ts', /^\s*cacheName: '([^']+)'/gm), dataCache)
  assert.equal(only('public/push-sw.js', /^var DATA_CACHE = '([^']+)'/gm), dataCache)
  for (const name of ['IDB_NAME', 'IDB_STORE', 'IDB_KEY']) {
    assert.equal(
      only('public/push-sw.js', new RegExp(`^var ${name} = '([^']+)'`, 'gm')),
      only('src/utils/pushMirror.ts', new RegExp(`^const ${name} = '([^']+)'`, 'gm')),
      name,
    )
  }
  assert.equal(
    only('public/push-sw.js', /indexedDB\.open\(IDB_NAME, (\d+)\)/g),
    only('src/utils/pushMirror.ts', /^const IDB_VERSION = (\d+)$/gm),
  )
  assert.equal(only('src/utils/pushMirror.ts', /indexedDB\.open\(IDB_NAME, (\w+)\)/g), 'IDB_VERSION')
})
