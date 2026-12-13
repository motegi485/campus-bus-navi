import { useState, useEffect } from 'react'
import dayjs from 'dayjs'
import utc from 'dayjs/plugin/utc'
import timezone from 'dayjs/plugin/timezone'

dayjs.extend(utc)
dayjs.extend(timezone)

const JST = 'Asia/Tokyo'

/**
 * 1分ごとに更新されるJSTのdayjsオブジェクトを返す
 * カウントダウンは分のみ表示のため秒更新は不要
 */
export function useJSTClock(): dayjs.Dayjs {
  const [now, setNow] = useState(() => dayjs().tz(JST))

  useEffect(() => {
    let timeoutId: ReturnType<typeof setTimeout>

    // 次の分の境界（00 秒）にタイマーを仕掛ける。setInterval は使わず、発火のたびに
    // 境界を計算し直す（間隔の積み重ねでずれていかないように。ミリ秒も含めて合わせる）。
    // JST と UTC の差は時間の単位なので、エポックの分の境界は JST の分の境界と一致する。
    // 少し早く発火して同じ分に 2 回 setNow しても害は無い
    const syncTimer = () => {
      // 念のためセット済みのタイマーをクリア
      clearTimeout(timeoutId)
      timeoutId = setTimeout(() => {
        setNow(dayjs().tz(JST))
        syncTimer()
      }, 60_000 - (Date.now() % 60_000))
    }

    // 1. 初回マウント時にタイマーを同期してスタート
    syncTimer()

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        // 2. 復帰した瞬間に時刻を最新化
        setNow(dayjs().tz(JST))
        // 3. 次の00秒に向けたタイマーを「再計算」して仕掛け直す
        syncTimer()
      }
    }
    
    document.addEventListener('visibilitychange', handleVisibilityChange)

    return () => {
      clearTimeout(timeoutId)
      document.removeEventListener('visibilitychange', handleVisibilityChange)
    }
  }, [])

  return now
}