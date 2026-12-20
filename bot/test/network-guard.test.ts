/**
 * テストの通信ガード（test/setup.ts を vitest.config.ts の setupFiles で読み込む）が効いていることを固定する。
 * setupFiles の指定が消えると、素の fetch が実通信に出るか別のエラーになり、このテストが落ちる。
 * 実際に通信は起きない（ガードがあれば fetch はすぐ reject される）。
 */
import { describe, expect, it } from 'vitest'

describe('テストの通信ガード', () => {
  it('スタブしていない fetch は、ガードのエラーで reject される', async () => {
    await expect(fetch('https://example.com')).rejects.toThrow(
      'テスト中の実通信は禁止されています（fetch: https://example.com）',
    )
  })
})
