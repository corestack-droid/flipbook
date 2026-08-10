import { launch, sleep } from "./curl-harness.mjs";
for (const [tag, url, w, h, dpr] of [
  ["fixture 1360x900 d1", "/b/qnss8zkv#page=30", 1360, 900, 1],
  ["yaaj 1470x840 d2", "/b/yaajsngj/edit#page=18", 1470, 840, 2],
]) {
  const b = await launch({ headless: true, width: w, height: h, dpr });
  await b.send("Page.navigate", { url: `http://localhost:3001${url}` });
  for (let i = 0; i < 60; i++) { await sleep(400); if (await b.evaluate("Boolean(window.flipbook)")) break; }
  await sleep(3600);
  const g = await b.evaluate(`(() => {
    const c = document.querySelector('.fb-book__gl');
    const r = c.getBoundingClientRect();
    const gl = c.getContext('webgl2');
    const ext = gl.getExtension('EXT_texture_filter_anisotropic');
    return { backing: c.width + 'x' + c.height, css: Math.round(r.width) + 'x' + Math.round(r.height),
             devicePerCss: (c.width / r.width).toFixed(3), dpr: devicePixelRatio,
             aniso: ext ? gl.getParameter(ext.MAX_TEXTURE_MAX_ANISOTROPY_EXT) : 'unsupported',
             maxTex: gl.getParameter(gl.MAX_TEXTURE_SIZE) };
  })()`);
  const pageDevice = parseInt(g.backing) / 2;
  console.log(`  ${tag}`);
  console.log(`    canvas backing ${g.backing}, CSS ${g.css}, device px per CSS px ${g.devicePerCss} (dpr ${g.dpr})`);
  console.log(`    one page occupies ${pageDevice.toFixed(0)} device px of backing store; texture is 1600 wide`);
  console.log(`    => texture minification ${(1600 / pageDevice).toFixed(2)}x, then the browser rescales the canvas by ${g.devicePerCss}`);
  console.log(`    max anisotropy available: ${g.aniso}`);

  // Count DOM writes during a turn.
  await b.evaluate(`(() => {
    window.__writes = 0;
    const el = document.querySelector('.fb-edges--right');
    const proto = el.style;
    let last = null;
    window.__poll = setInterval(() => {}, 1e9);
    const o = new MutationObserver(ms => { for (const m of ms) if (m.attributeName === 'style') window.__writes++; });
    o.observe(document.querySelector('.fb-edges--right'), { attributes: true });
    o.observe(document.querySelector('.fb-edges--left'), { attributes: true });
    window.__obs = o;
    return true;
  })()`);
  await b.evaluate(`[...document.querySelectorAll('button')].find(x => /next/i.test(x.getAttribute('aria-label')||'')).click()`);
  await sleep(2000);
  const writes = await b.evaluate("window.__writes");
  const frames = await b.evaluate("window.flipbook.curlState().frames");
  console.log(`    edge-stack style writes during one turn: ${writes}  (renderer drew ${frames} frames total)`);
  b.close();
}
