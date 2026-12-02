import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    setupFiles: ['./tests/setup.ts'],
    // 真实 SQLite／密码哈希和 Bun 冷启动需要可预测的 CPU 配额与有限超时。
    maxWorkers: 4,
    testTimeout: 15000,
  },
});
