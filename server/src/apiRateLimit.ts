import { WorkerEntrypoint } from 'cloudflare:workers'
import {
  checkApiRateLimit, decideApiRateLimit, readMutationUsage,
  type ApiRateLimitDecision, type ApiRateLimitEnv, type MutationUsage,
} from './apiRateLimitPolicy.js'

/** Pages の Service binding 専用。default export の公開 HTTP / Cron / DO には入口を足さない。 */
export class ApiRateLimiter extends WorkerEntrypoint<ApiRateLimitEnv> {
  /** 新 Pages 用。countsTowardDaily を省略した呼出しは、変更系なら日次に数える */
  checkDetailed(ip: string, isMutation: boolean, countsTowardDaily: boolean = isMutation): Promise<ApiRateLimitDecision> {
    return decideApiRateLimit(this.env, ip, isMutation, countsTowardDaily)
  }

  /**
   * 旧 Pages・ロールバック互換。ip・daily の超過はどちらも false。
   * 撤去の条件: 本番の Pages が checkDetailed を呼ぶ版（functions/api/_middleware.ts の decide）で、
   * それより古い Pages のデプロイへ戻す予定が無いこと。先に middleware の check へ戻る分岐を消し
   * （その分岐の撤去条件を参照）、その Pages の反映を確かめてから、ここと checkApiRateLimit を消す。
   */
  check(ip: string, isMutation: boolean): Promise<boolean> {
    return checkApiRateLimit(this.env, ip, isMutation)
  }

  /** /api/status 用。全利用者を合わせた変更系の当日の消費数 */
  mutationUsage(): Promise<MutationUsage> {
    return readMutationUsage(this.env)
  }
}
