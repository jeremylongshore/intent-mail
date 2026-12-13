type Request = { mimeType: string; bytes: Uint8Array; maxPages: number; maxCharacters: number };
type Result = { status: 'indexed' | 'unsupported' | 'encrypted' | 'failed'; text?: string; diagnostic?: string };

function extractText(bytes: Uint8Array, maxCharacters: number): string {
  const decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  if (decoded.includes('\0')) throw new TypeError('Binary content');
  if (decoded.length > maxCharacters) throw Object.assign(new Error('Text limit'), { code: 'TEXT_LIMIT' });
  return decoded.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim();
}

async function extractPdf(bytes: Uint8Array, maxPages: number, maxCharacters: number): Promise<Result> {
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const loading = getDocument({ data: Uint8Array.from(bytes), useSystemFonts: false,
    disableFontFace: true, disableAutoFetch: true, stopAtErrors: true, verbosity: 0 });
  try {
    const document = await loading.promise;
    if (document.numPages > maxPages) return { status: 'failed', diagnostic: 'PDF_PAGE_LIMIT' };
    const pages: string[] = []; let size = 0;
    for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber++) {
      const page = await document.getPage(pageNumber);
      const content = await page.getTextContent();
      const text = content.items.map(item => 'str' in item ? item.str : '').join(' ');
      page.cleanup(); size += text.length;
      if (size > maxCharacters) return { status: 'failed', diagnostic: 'PDF_TEXT_LIMIT' };
      pages.push(text);
    }
    const text = pages.join('\n').trim();
    return text ? { status: 'indexed', text } : { status: 'failed', diagnostic: 'PDF_NO_TEXT' };
  } catch (error) {
    if (error instanceof Error && /password|encrypted/i.test(`${error.name} ${error.message}`)) return { status: 'encrypted' };
    return { status: 'failed', diagnostic: 'PDF_PARSE_FAILED' };
  } finally {
    await loading.destroy().catch(() => undefined);
  }
}

async function handle(request: Request): Promise<Result> {
  if (!request || !(request.bytes instanceof Uint8Array)) return { status: 'failed' };
  if (request.mimeType === 'text/plain' || request.mimeType === 'text/csv') {
    try { const text = extractText(request.bytes, request.maxCharacters); return text ? { status: 'indexed', text } : { status: 'failed' }; }
    catch { return { status: 'failed' }; }
  }
  if (request.mimeType === 'application/pdf') return extractPdf(request.bytes, request.maxPages, request.maxCharacters);
  return { status: 'unsupported' };
}

// This module is only executed as an isolated child process.
process.on('message', async (request: Request) => {
  try { process.send?.(await handle(request)); }
  catch { process.send?.({ status: 'failed', diagnostic: 'EXTRACTOR_FAILED' } satisfies Result); }
  finally { process.disconnect?.(); }
});

