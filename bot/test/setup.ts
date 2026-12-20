// テスト全体の共通設定: 素の fetch による実通信を禁じる。
// 各テストの vi.stubGlobal / vi.spyOn / 引数で渡す fetch はこのガードを上書きするので、そのまま動く。
const blockedFetch = (input: unknown): Promise<Response> => {
  const target =
    typeof input === 'string' ? input : input instanceof URL ? input.href : String((input as { url?: string })?.url ?? input);
  return Promise.reject(
    new Error(`テスト中の実通信は禁止されています（fetch: ${target}）。テスト内で fetch をスタブしてください。`),
  );
};

globalThis.fetch = blockedFetch as typeof fetch;
