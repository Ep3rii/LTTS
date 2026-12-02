// Voz neural Piper: baixar (js/io/offline.js) e gerar WAV (js/tts/index.js synthesizeWav).
// Só no projeto desktop: baixa ~80 MB (modelo + dados do espeak-ng) e é o mesmo código nos outros.
import { expect, openApp, test } from "./helpers.js";

test.describe("Piper", () => {
  test.skip(({ browserName, isMobile }) => browserName !== "chromium" || isMobile, "pesado: só no desktop");
  test.describe.configure({ timeout: 300_000 });

  test("baixa a voz e gera WAV offline", async ({ page }) => {
    await openApp(page);
    const r = await page.evaluate(async () => {
      const base = document.baseURI;
      const offline = await import(new URL("./js/io/offline.js", base).href);
      const tts = await import(new URL("./js/tts/index.js", base).href);
      await offline.download("piper", {});
      const st = await offline.status();
      const piper = await tts.piperStatus();
      const t0 = performance.now();
      const wav = await tts.synthesizeWav("Olá! Esta é a voz neural do LTTS, em português do Brasil.", { speed: 1 });
      const ms = performance.now() - t0;
      const head = new Uint8Array(await wav.slice(0, 44).arrayBuffer());
      const dv = new DataView(head.buffer);
      const voices = await tts.listVoices();
      return {
        cached: st.piper.cached,
        installed: piper.installed,
        size: wav.size,
        type: wav.type,
        riff: String.fromCharCode(...head.slice(0, 4)),
        wave: String.fromCharCode(...head.slice(8, 12)),
        sampleRate: dv.getUint32(24, true),
        ms,
        piperVoice: voices.some((v) => v.engine === "piper" && v.installed),
      };
    });
    expect(r.cached).toBeTruthy();
    expect(r.installed).toBeTruthy();
    expect(r.riff).toBe("RIFF");
    expect(r.wave).toBe("WAVE");
    expect(r.sampleRate).toBe(22050);
    expect(r.size).toBeGreaterThan(22050 * 2); // > 1 s de áudio 16 bits mono
    expect(r.type).toMatch(/audio\/(wav|x-wav|wave)/);
    expect(r.piperVoice).toBeTruthy();
  });
});
