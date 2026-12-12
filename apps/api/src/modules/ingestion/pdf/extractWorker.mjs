// PDF extraction worker thread (PLAN.md §10 step 2). Runs pdfjs-dist on one PDF and posts back
// raw per-page data: text items, the text-rendering-mode runs needed to drop invisible text, and
// whether the page draws an image. All interpretation (lines, tables, classification) happens in
// the TypeScript caller, where it is unit-tested.
//
// Plain JavaScript on purpose: worker threads are not transformed by tsx or Vitest, so this file
// must run as-is under Node. It imports nothing from the application.
//
// Protocol: receives { data: Uint8Array, maxPages: number } once; posts exactly one message:
//   { ok: true, numPages, pages: RawPage[] }
//   { ok: false, code: 'pdf_encrypted' | 'pdf_unreadable' | 'too_many_pages', numPages? }
import { parentPort } from 'node:worker_threads';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

const require = createRequire(import.meta.url);
const pdfjsRoot = dirname(require.resolve('pdfjs-dist/package.json'));
const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
const { OPS } = pdfjs;

// Ops that draw an image (PLAN.md §10, V13). Image masks are how many bilevel scans are drawn.
const IMAGE_OPS = new Set([
  OPS.paintImageXObject,
  OPS.paintImageXObjectRepeat,
  OPS.paintInlineImageXObject,
  OPS.paintInlineImageXObjectGroup,
  OPS.paintImageMaskXObject,
  OPS.paintImageMaskXObjectGroup,
  OPS.paintImageMaskXObjectRepeat,
  OPS.paintSolidColorImageMask,
]);
const TEXT_OPS = new Set([
  OPS.showText,
  OPS.showSpacedText,
  OPS.nextLineShowText,
  OPS.nextLineSetSpacingShowText,
]);
// Text rendering modes that paint nothing: 3 (invisible) and 7 (add to clip path only).
const INVISIBLE_MODES = new Set([3, 7]);

/** Unicode text of a show-text operator's arguments (glyph objects; numbers are spacing). */
function glyphText(args) {
  let out = '';
  for (const arg of args ?? []) {
    if (!Array.isArray(arg)) continue;
    for (const g of arg) {
      if (g && typeof g === 'object' && typeof g.unicode === 'string') out += g.unicode;
    }
  }
  return out;
}

/**
 * Walks the operator list once: counts image-drawing ops and, if any text is drawn in an invisible
 * rendering mode, returns the page's drawn text as runs of [text, visible]. Returns runs = null
 * when every glyph is visible (the common case), so nothing needs aligning.
 */
function scanOperators(opList) {
  const { fnArray, argsArray } = opList;
  let imageOps = 0;
  let mode = 0;
  const stack = [];
  const runs = [];
  let sawInvisible = false;
  for (let i = 0; i < fnArray.length; i++) {
    const fn = fnArray[i];
    if (IMAGE_OPS.has(fn)) imageOps++;
    else if (fn === OPS.save) stack.push(mode);
    else if (fn === OPS.restore) mode = stack.length ? stack.pop() : mode;
    else if (fn === OPS.setTextRenderingMode) mode = argsArray[i]?.[0] ?? 0;
    else if (TEXT_OPS.has(fn)) {
      const text = glyphText(argsArray[i]);
      if (!text) continue;
      const visible = !INVISIBLE_MODES.has(mode);
      if (!visible) sawInvisible = true;
      const last = runs[runs.length - 1];
      if (last && last[1] === visible) last[0] += text;
      else runs.push([text, visible]);
    }
  }
  return { imageOps, runs: sawInvisible ? runs : null };
}

async function extractPage(doc, pageNumber) {
  const page = await doc.getPage(pageNumber);
  try {
    const [view, content, opList] = [
      page.view,
      // Normalisation (NFKC, ligatures) is applied by the caller after alignment, so the item text
      // matches the glyphs in the operator list.
      await page.getTextContent({ disableNormalization: true, includeMarkedContent: false }),
      await page.getOperatorList(),
    ];
    const items = [];
    for (const it of content.items) {
      if (typeof it.str !== 'string' || it.str.length === 0) continue;
      const t = it.transform;
      items.push([it.str, t[0], t[1], t[2], t[3], t[4], t[5], it.width, it.height]);
    }
    const { imageOps, runs } = scanOperators(opList);
    return {
      page: pageNumber,
      width: Math.abs(view[2] - view[0]),
      height: Math.abs(view[3] - view[1]),
      rotate: page.rotate ?? 0,
      items,
      runs,
      imageOps,
      error: false,
    };
  } finally {
    page.cleanup();
  }
}

function errorCode(err) {
  const name = err && typeof err === 'object' ? err.name : '';
  if (name === 'PasswordException') return 'pdf_encrypted';
  return 'pdf_unreadable';
}

parentPort.once('message', async ({ data, maxPages }) => {
  let task;
  try {
    task = pdfjs.getDocument({
      data,
      // Hardening: no eval of font programs, no font loading into a DOM, no system fonts, no
      // network (the data is passed in), no XFA, no scripting.
      isEvalSupported: false,
      disableFontFace: true,
      useSystemFonts: false,
      enableXfa: false,
      stopAtErrors: false,
      verbosity: 0,
      standardFontDataUrl: join(pdfjsRoot, 'standard_fonts') + '/',
      cMapUrl: join(pdfjsRoot, 'cmaps') + '/',
      cMapPacked: true,
    });
    let doc;
    try {
      doc = await task.promise;
    } catch (err) {
      parentPort.postMessage({ ok: false, code: errorCode(err) });
      return;
    }
    const numPages = doc.numPages;
    if (numPages > maxPages) {
      parentPort.postMessage({ ok: false, code: 'too_many_pages', numPages });
      return;
    }
    const pages = [];
    for (let n = 1; n <= numPages; n++) {
      try {
        pages.push(await extractPage(doc, n));
      } catch {
        // One damaged page does not fail the document; it is reported as unreadable.
        pages.push({
          page: n,
          width: 0,
          height: 0,
          rotate: 0,
          items: [],
          runs: null,
          imageOps: 0,
          error: true,
        });
      }
    }
    parentPort.postMessage({ ok: true, numPages, pages });
  } catch (err) {
    parentPort.postMessage({ ok: false, code: errorCode(err) });
  } finally {
    await task?.destroy().catch(() => undefined);
  }
});
