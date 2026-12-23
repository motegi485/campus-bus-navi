import { useCallback, useEffect, useRef, useState } from 'react'
import { UserMessageError, apiError, userMessage } from '../utils/apiError'
import { isIOS, isStandalone } from '../utils/platform'
import { clearPushMirror } from '../utils/pushMirror'

/**
 * 端末の購読（通知の根幹の許可）を扱うフック。
 *
 * 設定画面のトグルがこれを操作する。オンにすると通知許可を取り、push 購読を作り、
 * サーバへ登録する。**ここが有効になって初めて、時刻表から便ごとのリマインドを
 * 指定できる**（順序はサーバ側でも守られていて、未登録の端末からの指定は 409 になる）。
 *
 * 「どの便に何分前」は useDepartureReminders が扱う。ここは端末の登録だけ。
 *
 * 通知許可は**必ずユーザー操作を起点に**要求する（enable() を呼んだときだけ）。
 * iOS Safari のタブでは Notification / PushManager 自体が未定義のことがあるため、
 * すべての参照を typeof で守る。
 *
 * 購読の読み取りと解除には getRegistration() を使う。serviceWorker.ready は有効な SW が
 * できるまで解決も失敗もしないので、待つのは有効な SW が要る subscribe() の前だけにする。
 */

export type PushStatus =
  /** ブラウザが Web Push に対応していない */
  | 'unsupported'
  /** iOS で、ホーム画面に追加せずに開いている（この状態では絶対に届かない） */
  | 'ios-needs-install'
  /** 通知許可が拒否済み。端末かブラウザの設定から戻すしかない */
  | 'denied'
  /** 未購読 */
  | 'idle'
  /** 購読済み */
  | 'subscribed'

/** 有効な SW を待つ上限。達するのは SW の導入中か、登録に失敗しているとき */
const SW_READY_TIMEOUT_MS = 10_000

/** base64url の VAPID 公開鍵を、pushManager.subscribe が要求するバイト列に変換する */
function publicKeyToBytes(base64Url: string): Uint8Array<ArrayBuffer> {
  const normalized = base64Url.replace(/-/g, '+').replace(/_/g, '/')
  const binary = atob(normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '='))
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

function detectUnavailable(): Exclude<PushStatus, 'idle' | 'subscribed'> | null {
  if (typeof window === 'undefined') return 'unsupported'
  // iOS はホーム画面追加が先。タブのままでは Notification が無いことも多いので先に判定する
  if (isIOS() && !isStandalone()) return 'ios-needs-install'
  if (typeof Notification === 'undefined') return 'unsupported'
  if (!('serviceWorker' in navigator) || typeof PushManager === 'undefined') return 'unsupported'
  if (Notification.permission === 'denied') return 'denied'
  return null
}

function readPermission(): NotificationPermission {
  return typeof Notification === 'undefined' ? 'default' : Notification.permission
}

/** 有効な SW を上限つきで待つ。上限が無いと、SW の登録に失敗した端末で「処理中...」から戻らない */
function waitForServiceWorker(): Promise<ServiceWorkerRegistration> {
  let timer: ReturnType<typeof setTimeout>
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new UserMessageError('通知の準備ができませんでした。アプリを開き直してからもう一度お試しください')),
      SW_READY_TIMEOUT_MS
    )
  })
  return Promise.race([navigator.serviceWorker.ready, timeout]).finally(() => clearTimeout(timer))
}

export function usePushSubscription() {
  const [status, setStatus] = useState<PushStatus>('idle')
  const [endpoint, setEndpoint] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  /**
   * 最後に知った許可の値。オンの操作（enable）でも変わるので、state ではなく ref で持って
   * そのつど揃える。揃えないと、次に戻ったときに「変わった」「変わっていない」を取り違える
   */
  const permissionRef = useRef(readPermission())
  /** 購読の読み直しの回数。許可の値が変わるたびに増やして、下の effect を走らせる */
  const [checkCount, setCheckCount] = useState(0)
  /** enable / disable の処理中か。描画を待たずに読むため ref で持つ */
  const busyRef = useRef(false)

  // 端末の設定で許可を変えて戻ってきたことを拾う。値が同じなら何も起きない
  useEffect(() => {
    const onVisibilityChange = () => {
      const current = readPermission()
      if (document.visibilityState !== 'visible' || current === permissionRef.current) return
      permissionRef.current = current
      // 「通知が許可されませんでした」を、許可して戻ったあとまで残さない
      setError(null)
      setCheckCount(count => count + 1)
    }
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => document.removeEventListener('visibilitychange', onVisibilityChange)
  }, [])

  // 起動時と許可の値が変わったときに「いま購読しているか」を読むだけ。許可の要求は一切しない
  useEffect(() => {
    const unavailable = detectUnavailable()
    if (unavailable) {
      setStatus(unavailable)
      return
    }
    let cancelled = false
    navigator.serviceWorker.getRegistration()
      .then(registration => registration?.pushManager.getSubscription() ?? null)
      .then(existing => {
        // 処理中の端末の購読は途中の状態（サーバへの登録前・解除前）なので採らない。
        // 結果は enable / disable が自分で反映する
        if (cancelled || busyRef.current) return
        setEndpoint(existing?.endpoint ?? null)
        setStatus(existing ? 'subscribed' : 'idle')
      })
      .catch(() => {
        if (!cancelled && !busyRef.current) setStatus('idle')
      })
    return () => {
      cancelled = true
    }
  }, [checkCount])

  /** 通知をオンにする。ユーザーがトグルを押した文脈でのみ呼ぶこと */
  const enable = useCallback(async () => {
    setError(null)
    const unavailable = detectUnavailable()
    if (unavailable) {
      permissionRef.current = readPermission()
      setStatus(unavailable)
      return
    }

    busyRef.current = true
    setBusy(true)
    try {
      // iOS は許可要求が直接のユーザー操作に続く必要がある。
      // 鍵の通信待ちで操作の有効期間を失う前に要求する。
      const answer = await Notification.requestPermission()
      permissionRef.current = answer
      if (answer !== 'granted') {
        setStatus(answer === 'denied' ? 'denied' : 'idle')
        setError('通知が許可されませんでした')
        return
      }

      // 公開鍵はサーバから取る。フロントに焼き込まないので、鍵を差し替えても再ビルドが要らない
      const keyResponse = await fetch('/api/vapid-key')
      if (!keyResponse.ok) throw new Error('サーバから鍵を取得できませんでした')
      const { publicKey } = (await keyResponse.json()) as { publicKey?: string }
      if (!publicKey) throw new Error('サーバに鍵が設定されていません')

      const registration = await waitForServiceWorker()
      const created = await registration.pushManager.subscribe({
        // Chrome は必須。push を受けたら必ず通知を出すという約束（push-sw.js が守る）
        userVisibleOnly: true,
        applicationServerKey: publicKeyToBytes(publicKey),
      })

      const json = created.toJSON()
      let response: Response
      try {
        response = await fetch('/api/subscribe', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ endpoint: json.endpoint, p256dh: json.keys?.p256dh, auth: json.keys?.auth }),
        })
      } catch (e) {
        // 通信そのものが失敗した場合も、端末だけ購読済みの状態を残さない
        await created.unsubscribe().catch(() => undefined)
        throw e
      }
      if (!response.ok) {
        // サーバに登録できていないのに端末の購読だけ残ると、次回起動時に
        // getSubscription() が見つけて「通知オン」と表示し、D1 未登録を隠してしまう。
        // 作ったばかりの購読を巻き戻してから失敗させる
        await created.unsubscribe().catch(() => undefined)
        throw await apiError(response)
      }

      setEndpoint(created.endpoint)
      setStatus('subscribed')
    } catch (e) {
      setError(userMessage(e, '通知をオンにできませんでした。通信の状態を確認し、しばらくしてからもう一度お試しください'))
    } finally {
      busyRef.current = false
      setBusy(false)
    }
  }, [])

  /** 通知をオフにする。設定した便のリマインドもすべて消える（一括解除） */
  const disable = useCallback(async () => {
    setError(null)
    busyRef.current = true
    setBusy(true)
    try {
      const registration = await navigator.serviceWorker.getRegistration()
      const existing = await registration?.pushManager.getSubscription()
      if (existing) {
        // サーバの行を先に消す。端末側の解除だけだと D1 に失効した購読が残り、
        // 配信のたびに無駄なサブリクエストを使う
        const response = await fetch('/api/subscribe', {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ endpoint: existing.endpoint }),
        })
        // fetch は 4xx / 5xx では reject しない。ok を見ずに端末だけ解除すると、
        // 画面は「オフ」なのに D1 に購読とリマインドが残り、README の
        // 「購読情報と便の予約をサーバーから削除します」と食い違う
        if (!response.ok) throw await apiError(response)
        // 戻り値の false は「すでに無効」の意味（Push API の仕様）なので、成功と同じに扱う。失敗は例外で来る
        await existing.unsubscribe()
      }
      // サーバ側を消せたので、端末に写していた予約も残さない。IndexedDB の応答は待たない
      // （順番は pushMirror の待ち行列が守るので、後の保存に追い越されない）
      void clearPushMirror()
      setEndpoint(null)
      setStatus('idle')
    } catch (e) {
      setError(userMessage(e, '通知をオフにできませんでした。通信を確認して、もう一度お試しください'))
    } finally {
      busyRef.current = false
      setBusy(false)
    }
  }, [])

  return { status, endpoint, error, busy, enable, disable }
}
