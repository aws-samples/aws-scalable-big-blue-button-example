// PRES-1: the presenter uploads the generated 3-page PDF (core/pdf.ts), BigBlueButton converts it, the presenter
// shares it and goes to slide 2; every viewer must show slide 2 of the new presentation within 60 s of the upload.
// PRES-3 (landing S1-04, only with features.officeConversion): the presenter uploads the generated one-slide PowerPoint
// file (core/pptx.ts), BigBlueButton converts it with Collabora, the presenter shares it; every viewer must show slide 1
// of the new presentation within 60 s of the upload.
// PRES-2: the presenter sends the current state with its annotations to the chat; the PDF behind the chat link must
// download and be larger than the upload (it carries the slides as pictures and the strokes of WB-1).
import type { Page } from 'playwright';
import { type CheckResult, result } from '../core/check.ts';
import { slidesPdf } from '../core/pdf.ts';
import { officeSlides } from '../core/pptx.ts';

export const SLIDES_NAME = 'acceptance-slides.pdf';
export const OFFICE_NAME = 'acceptance-office.pptx';
const PPTX = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
const LIMIT_MS = 60_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface SlideRef {
  presentation: string;
  page: number;
}

/** Pure: the presentation id and page of the slide picture the whiteboard shows (.../<presentation>/svg/<page>). */
export function slideRef(html: string): SlideRef | undefined {
  const m = html.match(/\/bigbluebutton\/presentation\/[^/"'\s]+\/[^/"'\s]+\/([^/"'\s]+)\/svg\/(\d+)/);
  return m ? { presentation: m[1], page: Number(m[2]) } : undefined;
}

const currentSlide = async (page: Page) => slideRef(await page.locator('[data-test=presentationContainer]').first().innerHTML().catch(() => ''));

/** Pure: every viewer shows page `want` (PRES-1: 2, PRES-3: 1) of a presentation other than the one before, in time. */
export function judgePresentation(viewers: { name: string; before?: SlideRef; after?: SlideRef }[], ms: number | undefined, want: 1 | 2 = 2): CheckResult {
  const problems: string[] = [];
  const m: Record<string, string | number | boolean> = { [`upload to slide ${want} ms`]: ms ?? 'not reached' };
  for (const v of viewers) {
    m[`${v.name} slide`] = v.after ? `page ${v.after.page}${v.after.presentation === v.before?.presentation ? ' of the old presentation' : ''}` : 'none';
    if (!v.after || v.after.page !== want || v.after.presentation === v.before?.presentation) problems.push(`${v.name} does not show slide ${want} of the uploaded presentation`);
  }
  if (ms === undefined || ms > LIMIT_MS) problems.push(`slide ${want} not on every viewer within ${LIMIT_MS} ms of the upload`);
  const [id, title] = want === 2 ? ['PRES-1', 'upload, convert and show a presentation'] : ['PRES-3', 'upload an office file, convert and show it'];
  return result(id, title, 'full', problems.length ? 'fail' : 'pass', problems.join('; ') || undefined, m);
}

async function openPresentations(presenter: Page, timeoutMs: number): Promise<void> {
  await presenter.locator('[data-test=mediaAreaButton]').click({ timeout: timeoutMs });
  await presenter.locator('[data-test=managePresentations]').click({ timeout: timeoutMs });
}

const ourItem = (presenter: Page, name = SLIDES_NAME) => presenter.locator('[data-test=presentationItem]').filter({ hasText: name }).first();

/** PRES-1 by default; PRES-3 with the office file, which ends on slide 1 (it has one). */
export async function presentationCheck(presenter: Page, viewers: { name: string; page: Page }[], timeoutMs = 30_000, office = false): Promise<{ check: CheckResult; uploadBytes: number }> {
  const file = office ? { name: OFFICE_NAME, mimeType: PPTX, buffer: officeSlides() } : { name: SLIDES_NAME, mimeType: 'application/pdf', buffer: slidesPdf(3) };
  const want = office ? 1 : 2;
  const before = await Promise.all(viewers.map((v) => currentSlide(v.page)));
  await openPresentations(presenter, timeoutMs);
  const t0 = Date.now();
  await presenter.locator('input[type=file][accept*="pdf"]').first().setInputFiles(file);
  // The new item is listed while it converts; selected, it enables Share once the conversion is done.
  await ourItem(presenter, file.name).click({ timeout: LIMIT_MS });
  const share = presenter.locator('[data-test=sharePresentationButton]').filter({ visible: true }).last();
  while (!(await share.isEnabled().catch(() => false)) && Date.now() - t0 < LIMIT_MS) await sleep(500);
  await share.click({ timeout: timeoutMs });
  await presenter.keyboard.press('Escape');
  // Slide 1 of the new presentation on the presenter, then the next slide; a click before the presenter's whiteboard
  // has the new presentation is lost, so it repeats while the presenter still shows page 1.
  while ((await currentSlide(presenter))?.presentation === before[0]?.presentation && Date.now() - t0 < LIMIT_MS) await sleep(500);
  let after: (SlideRef | undefined)[] = [];
  let ms: number | undefined;
  let clicked = 0;
  do {
    if (want === 2 && (await currentSlide(presenter))?.page === 1 && Date.now() - clicked > 3000) {
      await presenter.locator('[data-test=nextSlide]').click({ timeout: timeoutMs });
      clicked = Date.now();
    }
    after = await Promise.all(viewers.map((v) => currentSlide(v.page)));
    if (after.every((a, i) => a?.page === want && a.presentation !== before[i]?.presentation)) {
      ms = Date.now() - t0;
      break;
    }
    await sleep(500);
  } while (Date.now() - t0 < LIMIT_MS);
  return { check: judgePresentation(viewers.map((v, i) => ({ name: v.name, before: before[i], after: after[i] })), ms, want), uploadBytes: file.buffer.length };
}

/** Pure: the export link of the chat, read from its HTML; the client writes it relative to its host, with a query. */
export function exportLink(html: string, base: string): string | undefined {
  const href = html.match(/href="([^"]*\/annotated_slides\.pdf[^"]*)"/)?.[1];
  return href ? new URL(href.replace(/&amp;/g, '&'), base).href : undefined;
}

export function judgeExport(download: { status: number; type: string; bytes: number; magic: string } | undefined, uploadBytes: number, ms: number | undefined): CheckResult {
  const m: Record<string, string | number | boolean> = { 'upload bytes': uploadBytes, 'link ms': ms ?? 'no link' };
  const problems: string[] = [];
  if (!download) problems.push('no link to annotated_slides.pdf reached the chat within 120 s');
  else {
    Object.assign(m, { 'download status': download.status, 'download type': download.type, 'download bytes': download.bytes });
    if (download.status !== 200) problems.push(`the download answered HTTP ${download.status}`);
    if (download.magic !== '%PDF') problems.push('the download is not a PDF');
    if (download.bytes <= uploadBytes) problems.push(`the download has ${download.bytes} bytes, not more than the upload's ${uploadBytes}`);
  }
  return result('PRES-2', 'export the presentation with its annotations', 'full', problems.length ? 'fail' : 'pass', problems.join('; ') || undefined, m);
}

export async function exportCheck(presenter: Page, viewer: Page, uploadBytes: number, timeoutMs = 30_000): Promise<CheckResult> {
  await openPresentations(presenter, timeoutMs);
  await ourItem(presenter).locator('[data-test=presentationOptionsDownload]').click({ timeout: timeoutMs });
  const t0 = Date.now();
  // Every presentation of the list has its own menu in the page; only the opened one is visible.
  await presenter.locator('[data-test=sendCurrentStateDocument]').filter({ visible: true }).first().click({ timeout: timeoutMs }).finally(() => presenter.keyboard.press('Escape'));
  let link: string | undefined;
  while (!link && Date.now() - t0 < 120_000) {
    link = exportLink(await viewer.locator('[data-test=chatMessages]').innerHTML().catch(() => ''), viewer.url());
    if (!link) await sleep(1000);
  }
  if (!link) return judgeExport(undefined, uploadBytes, undefined);
  const ms = Date.now() - t0;
  const r = await viewer.context().request.get(link);
  const body = await r.body();
  return judgeExport({ status: r.status(), type: r.headers()['content-type'] ?? '', bytes: body.length, magic: body.subarray(0, 4).toString('latin1') }, uploadBytes, ms);
}
