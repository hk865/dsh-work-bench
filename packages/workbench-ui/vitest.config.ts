import { defineConfig } from 'vitest/config';

// 隔离测试配置，避免 vitest 继承 vite.config.ts 中的 root: './src/web' 而漏扫 tests/
export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
  },
});
