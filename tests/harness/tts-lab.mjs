// Verificação real da voz Piper no navegador: node tests/harness/tts-lab.mjs
import { checker, launch, startServer } from "./_server.mjs";

const server = await startServer(Number(process.env.PORT || 8091));
const browser = await launch();
const page = await browser.newPage();
const errors = [];
page.on("console", (m) => {
  if (m.type() === "error") errors.push(`${m.text()} @ ${m.location()?.url}`);
});
page.on("pageerror", (e) => errors.push(String(e)));
page.on("response", (r) => {
  if (r.status() >= 400) errors.push(`HTTP ${r.status()} ${r.url()}`);
});
const ok = checker();
try {
  await page.goto(server.base + "__test__/tts-lab.html");
  await page.waitForFunction(() => window.labReady);
  await page.evaluate(() => window.lab.removePiper());
  const missing = await page.evaluate(() => window.lab.missingModel());
  ok(/baixada/.test(missing), `sem modelo -> erro pt-BR: "${missing}"`);

  const dl = await page.evaluate(() => window.lab.downloadPiper());
  ok(
    dl.st.cached && dl.last.loaded === dl.last.total,
    `download piper: ${dl.ms} ms, ${dl.events} eventos, ${dl.last.loaded}/${dl.last.total} bytes`,
  );

  for (const strategy of ["reuse", "recreate"]) {
    const m = await page.evaluate((s) => window.lab.measure(s), strategy);
    console.log(JSON.stringify(m));
    ok(m.runs.every((r) => r.chunks.length === 3), `${strategy}: 3 frases sintetizadas nas 2 execuções`);
  }
  // Volta ao padrão (reuse) para os testes seguintes.
  await page.evaluate(() => window.lab.measure("reuse", "Pronto."));

  const wav = await page.evaluate(() => window.lab.wav());
  console.log(JSON.stringify(wav));
  ok(
    wav.type === "audio/wav" &&
      wav.header.format === 1 &&
      wav.header.sampleRate === 22050 &&
      wav.header.channels === 1 &&
      wav.header.bitsPerSample === 16 &&
      wav.header.samples > 22050 &&
      wav.size === 44 + wav.header.dataBytes,
    "synthesizeWav: WAV PCM16 mono 22050 válido",
  );

  const sp = await page.evaluate(() => window.lab.speakPiper("Primeira frase curta. Segunda frase curta."));
  console.log(JSON.stringify(sp));
  ok(
    sp.events[0][0] === "start" && sp.events.at(-1)[0] === "end" && sp.events.at(-1)[1] === false && !sp.speaking,
    "speak (piper) completo: start -> sentences -> end",
  );

  const st = await page.evaluate(() => window.lab.stopTest());
  console.log(JSON.stringify(st));
  const stopAt = st.events.find((e) => e[0] === "stop-called")?.[1];
  const endEv = st.events.find((e) => e[0] === "end");
  ok(
    endEv && endEv[1] === true && endEv[2] - stopAt < 50 && !st.speakingAfter,
    `stop imediato (onEnd ${endEv?.[2] - stopAt} ms após stop)`,
  );

  const ps = await page.evaluate(() => window.lab.piperStatus());
  ok(ps.installed && ps.bytes > 90e6, `piperStatus: ${JSON.stringify(ps)}`);
  console.log((await page.evaluate(() => window.lab.voices())).join("\n"));
  ok(errors.length === 0, `sem erros de console ${errors.length ? JSON.stringify(errors) : ""}`);
} finally {
  await browser.close();
  server.close();
}
