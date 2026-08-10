/**
 * Does `generateMipmap` average an sRGB texture in linear light, or in encoded bytes?
 *
 *   npm run curl:mipcheck
 *
 * One number, and the whole case for building mip levels by hand rests on it: a 2x2 texture, half
 * black and half white, generated down to 1x1, read straight back out of level 1.
 *
 *   188  averaged in linear light — 50% linear light is sRGB 188, which is correct
 *   128  averaged in encoded bytes — the arithmetic error, worth two thirds of a stop per level
 *
 * Level 1 is read by attaching it to a framebuffer, which is the only way to see a mip level's
 * stored bytes in WebGL — there is no `getTexImage`.
 *
 * **Why this is a committed script and not a scratch file.** It was written after a hand-built
 * linear-light mip chain had already been implemented, tested and measured, to explain why that
 * chain kept losing to the driver's. The answer was 188: the driver was already correct and there
 * had never been anything to fix. The chain came back out — it is kept whole in
 * `patches/linear-mip-chain.patch` — and this stayed, because those two together are the insurance
 * at almost no cost. Run this on any driver whose page textures look wrong in the midtones. If it
 * ever reports 128, `git apply` the patch; until then the chain is 4.9kb and a Worker spent on a
 * case measured absent.
 *
 * Run it *before* building anything that assumes the answer. That is the general lesson and it was
 * learned the expensive way round.
 */
import { launch } from "./curl-harness.mjs";

const browser = await launch({ headless: !process.argv.includes("--window") });

const result = await browser.evaluate(`(() => {
  const gl = document.createElement('canvas').getContext('webgl2');
  if (!gl) return { error: 'no webgl2' };

  const read = (internalFormat, name) => {
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    // Black and white on the diagonal, so every 2x2 box averages to exactly half coverage.
    const pixels = new Uint8Array([
      0, 0, 0, 255,   255, 255, 255, 255,
      255, 255, 255, 255,   0, 0, 0, 255,
    ]);
    gl.texImage2D(gl.TEXTURE_2D, 0, internalFormat, 2, 2, 0, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAX_LEVEL, 1000);
    gl.generateMipmap(gl.TEXTURE_2D);

    const fb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 1);
    const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
    if (status !== gl.FRAMEBUFFER_COMPLETE) return { name, error: 'incomplete ' + status };
    const out = new Uint8Array(4);
    gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, out);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.deleteFramebuffer(fb);
    gl.deleteTexture(tex);
    return { name, value: out[0], error: gl.getError() || null };
  };

  const debug = gl.getExtension('WEBGL_debug_renderer_info');
  return {
    renderer: debug ? gl.getParameter(debug.UNMASKED_RENDERER_WEBGL) : 'unknown',
    srgb: read(gl.SRGB8_ALPHA8, 'SRGB8_ALPHA8'),
    linear: read(gl.RGBA8, 'RGBA8'),
  };
})()`);

console.log(`
  renderer   ${result.renderer}

  level 1 of a black/white 2x2 checker, as stored:

    SRGB8_ALPHA8   ${JSON.stringify(result.srgb)}
    RGBA8          ${JSON.stringify(result.linear)}

  188 => generateMipmap decoded to linear, averaged, re-encoded  (correct)
  128 => generateMipmap averaged the encoded bytes              (the assumed bug)
`);

browser.close();
