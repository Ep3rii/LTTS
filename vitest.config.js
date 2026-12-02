// Testes unitários dos módulos puros (web/js/core). Uso: npm test
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/unit/**/*.test.js"],
    environment: "node",
    testTimeout: 20_000,
  },
});
