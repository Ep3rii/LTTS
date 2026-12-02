// Histórico local (IndexedDB): módulo js/io/history.js e aba Histórico.
import { expect, openApp, test } from "./helpers.js";

test("histórico salva, busca sem acento e apaga (módulo)", async ({ page }) => {
  await openApp(page);
  const r = await page.evaluate(async () => {
    const h = await import(new URL("./js/io/history.js", document.baseURI).href);
    await h.clearHistory();
    const a = await h.addReading({ source: "image", title: "Placa", text: "Atenção: área de ação", confidence: 91 });
    await h.addReading({ source: "pdf", title: "Outro", text: "Nada a ver aqui", confidence: 80 });
    const all = await h.listReadings();
    const found = await h.listReadings({ query: "ACAO" });
    const one = await h.getReading(a);
    const exported = JSON.parse(await (await h.exportHistory()).text());
    await h.deleteReading(a);
    const after = await h.listReadings();
    await h.clearHistory();
    const empty = await h.listReadings();
    return {
      all: all.length,
      found: found.map((x) => x.title),
      newestFirst: all[0].title,
      oneText: one.text,
      exportedIsArrayish: Array.isArray(exported) || Array.isArray(exported?.readings) || Array.isArray(exported?.items),
      after: after.length,
      empty: empty.length,
    };
  });
  expect(r.all).toBe(2);
  expect(r.found).toEqual(["Placa"]);
  expect(r.newestFirst).toBe("Outro");
  expect(r.oneText).toBe("Atenção: área de ação");
  expect(r.exportedIsArrayish).toBeTruthy();
  expect(r.after).toBe(1);
  expect(r.empty).toBe(0);
});
