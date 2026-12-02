// Testes E2E (Playwright). Uso: npm run test:e2e
// CI: usa os navegadores do Playwright (npx playwright install --with-deps chromium webkit).
// Local sem os navegadores do Playwright: LTTS_E2E_CHANNEL=msedge npm run test:e2e
//   -> projetos Chromium usam o Edge instalado; o projeto WebKit é pulado se não estiver instalado.
import { existsSync } from "node:fs";
import { defineConfig, devices, webkit } from "@playwright/test";

const PORT = 8090;
const channel = process.env.LTTS_E2E_CHANNEL || undefined;
const CI = !!process.env.CI;

function webkitInstalled() {
  try {
    return existsSync(webkit.executablePath());
  } catch {
    return false;
  }
}

// Câmera falsa (padrão de teste do Chromium) e permissões sem diálogo.
const fakeMedia = ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"];

const projects = [
  {
    name: "desktop",
    use: { ...devices["Desktop Chrome"], channel, launchOptions: { args: fakeMedia } },
  },
  {
    name: "pixel",
    use: {
      ...devices["Pixel 7"],
      browserName: "chromium",
      channel,
      permissions: ["camera"],
      launchOptions: { args: fakeMedia },
    },
  },
];
if (CI || !channel || webkitInstalled()) {
  projects.push({ name: "iphone", use: { ...devices["iPhone 14"], browserName: "webkit" } });
} else {
  console.warn("[playwright] WebKit não instalado: projeto 'iphone' pulado (npx playwright install webkit).");
}

export default defineConfig({
  testDir: "tests/e2e",
  timeout: 120_000, // OCR/Piper carregam modelos grandes na 1ª vez
  expect: { timeout: 30_000 },
  fullyParallel: false,
  workers: 2,
  retries: CI ? 1 : 0,
  forbidOnly: CI,
  // "github": cada falha vira uma anotação pública na execução do Actions (sem precisar de login).
  reporter: CI ? [["github"], ["list"], ["html", { open: "never" }]] : [["list"]],
  use: {
    baseURL: `http://127.0.0.1:${PORT}/LTTS/`,
    locale: "pt-BR",
    timezoneId: "America/Sao_Paulo",
    serviceWorkers: "allow",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects,
  webServer: {
    command: `node scripts/serve.mjs --port ${PORT}`,
    url: `http://127.0.0.1:${PORT}/LTTS/manifest.webmanifest`,
    reuseExistingServer: !CI,
    timeout: 30_000,
  },
});
