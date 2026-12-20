import { defineConfig } from 'vitest/config';

// テストは実ネットワークへ出さない。共通のガードを setup で入れる。
export default defineConfig({
  test: {
    setupFiles: ['test/setup.ts'],
  },
});
