import { describe, it, expect, vi } from 'vitest';
import {
  createIconResolver,
  sanitizeSvg,
  isSafePublicHost,
  resolvePresetIconUrls,
} from '../hub/iconResolver';

type FetchArgs = [string, { signal?: AbortSignal }?];

function svgResponse(body: string) {
  return {
    ok: true,
    headers: new Map([['content-type', 'image/svg+xml']]) as unknown as Headers,
    arrayBuffer: async () => new TextEncoder().encode(body).buffer,
  } as unknown as Response;
}

function pngResponse(bytes = new Uint8Array([1, 2, 3])) {
  return {
    ok: true,
    headers: new Map([['content-type', 'image/png']]) as unknown as Headers,
    arrayBuffer: async () => bytes.buffer,
  } as unknown as Response;
}

function notFound() {
  return { ok: false, headers: new Map() as unknown as Headers } as unknown as Response;
}

function makeFetch(handler: (url: string) => Response | Promise<Response>) {
  return vi.fn(async (url: string) => handler(url)) as unknown as typeof fetch;
}

describe('iconResolver', () => {
  it('falls back from npmmirror to jsdelivr for preset deepseek', async () => {
    const calls: string[] = [];
    const fetchFn = makeFetch((url) => {
      calls.push(url);
      return url.includes('npmmirror') ? notFound() : svgResponse('<svg><rect/></svg>');
    });
    const resolver = createIconResolver({ fetchFn });
    const dataUrl = await resolver.resolve('deepseek');
    expect(dataUrl).toMatch(/^data:image\/svg\+xml;base64,/);
    expect(calls[0]).toBe(resolvePresetIconUrls('deepseek-color')[0]);
    expect(calls[1]).toBe(resolvePresetIconUrls('deepseek-color')[1]);
  });

  it('uses getAppIcon for overview and falls back online when it fails', async () => {
    const getAppIcon = vi.fn(async () => 'data:image/png;base64,AAAA');
    const r1 = createIconResolver({ fetchFn: makeFetch(() => notFound()), getAppIcon });
    expect(await r1.resolve('overview')).toBe('data:image/png;base64,AAAA');

    const getAppIcon2 = vi.fn(async () => null);
    const fetchFn = makeFetch((url) =>
      url.includes('antigravity.google') ? pngResponse() : notFound(),
    );
    const r2 = createIconResolver({ fetchFn, getAppIcon: getAppIcon2 });
    expect(await r2.resolve('antigravity')).toMatch(/^data:image\/png;base64,/);
  });

  it('sanitizes SVG payloads', async () => {
    const dirty =
      '<svg><script>alert(1)</script><foreignObject><b>x</b></foreignObject>' +
      '<rect onclick="evil()" href="https://evil.com/x" xlink:href="#ok"/>' +
      '<a href="javascript:alert(1)"/></svg>';
    const fetchFn = makeFetch(() => svgResponse(dirty));
    const resolver = createIconResolver({ fetchFn });
    const dataUrl = (await resolver.resolve('openai')) as string;
    const decoded = Buffer.from(dataUrl.split(',')[1], 'base64').toString('utf8');
    expect(decoded).not.toMatch(/<script/i);
    expect(decoded).not.toMatch(/foreignObject/i);
    expect(decoded).not.toMatch(/onclick/i);
    expect(decoded).not.toMatch(/javascript:/i);
    expect(decoded).not.toMatch(/https:\/\/evil\.com/);
    expect(decoded).toContain('xlink:href="#ok"');
  });

  it('sanitizeSvg strips dangerous constructs directly', () => {
    const out = sanitizeSvg('<svg onload="x()"><script>1</script><a href="http://e.com"/></svg>');
    expect(out).not.toMatch(/onload/);
    expect(out).not.toMatch(/<script/);
    expect(out).not.toMatch(/http:\/\/e\.com/);
  });

  it('blocks SSRF hosts and non-https endpoints', async () => {
    expect(isSafePublicHost('localhost')).toBe(false);
    expect(isSafePublicHost('127.0.0.1')).toBe(false);
    expect(isSafePublicHost('10.0.0.5')).toBe(false);
    expect(isSafePublicHost('192.168.1.1')).toBe(false);
    expect(isSafePublicHost('example.com')).toBe(true);

    const fetchFn = makeFetch(() => pngResponse());
    const resolver = createIconResolver({ fetchFn });
    expect(await resolver.resolve('custom', 'http://example.com')).toBeNull();
    expect(await resolver.resolve('custom', 'https://127.0.0.1')).toBeNull();
    expect(await resolver.resolve('custom', 'https://10.1.2.3')).toBeNull();
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('rejects disallowed MIME types and oversized payloads', async () => {
    const badMime = makeFetch(
      () =>
        ({
          ok: true,
          headers: new Map([['content-type', 'text/html']]) as unknown as Headers,
          arrayBuffer: async () => new ArrayBuffer(4),
        }) as unknown as Response,
    );
    expect(await createIconResolver({ fetchFn: badMime }).resolve('deepseek')).toBeNull();

    const big = new Uint8Array(70000);
    const bigFetch = makeFetch(() => pngResponse(big));
    expect(await createIconResolver({ fetchFn: bigFetch }).resolve('deepseek')).toBeNull();
  });

  it('caches results with TTL and dedupes in-flight requests', async () => {
    let now = 1000;
    const fetchFn = makeFetch(() => pngResponse());
    const resolver = createIconResolver({
      fetchFn,
      now: () => now,
      successTtlMs: 500,
    });
    const [a, b] = await Promise.all([resolver.resolve('openai'), resolver.resolve('openai')]);
    expect(a).toBe(b);
    expect(fetchFn).toHaveBeenCalledTimes(1);

    await resolver.resolve('openai');
    expect(fetchFn).toHaveBeenCalledTimes(1);

    now += 1000;
    await resolver.resolve('openai');
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it('clearCache resets cached entries', async () => {
    const fetchFn = makeFetch(() => pngResponse());
    const resolver = createIconResolver({ fetchFn });
    await resolver.resolve('openai');
    resolver.clearCache();
    await resolver.resolve('openai');
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it('rewrites currentColor per theme, sizes to 100%, and caches per theme', async () => {
    const dark = sanitizeSvg('<svg viewBox="0 0 24 24"><path fill="currentColor" d="M0 0"/></svg>', 'dark');
    expect(dark).toContain('#f4f4f5');
    expect(dark).not.toContain('currentColor');
    expect(dark).toContain('width="100%"');
    expect(dark).toContain('height="100%"');

    const light = sanitizeSvg('<svg viewBox="0 0 24 24"><path fill="currentColor" d="M0 0"/></svg>', 'light');
    expect(light).toContain('#18181b');
    expect(light).not.toContain('currentColor');
    expect(light).toContain('width="100%"');
    expect(light).toContain('height="100%"');

    const fetchFn = makeFetch(() => svgResponse('<svg><path fill="currentColor"/></svg>'));
    const resolver = createIconResolver({ fetchFn });
    const lightUrl = await resolver.resolve('ollama', undefined, 'light');
    const darkUrl = await resolver.resolve('ollama', undefined, 'dark');
    expect(lightUrl).toBeTruthy();
    expect(darkUrl).toBeTruthy();
    expect(lightUrl).not.toBe(darkUrl);
    expect(fetchFn).toHaveBeenCalledTimes(2);

    // Same theme is served from cache.
    expect(await resolver.resolve('ollama', undefined, 'light')).toBe(lightUrl);
    expect(await resolver.resolve('ollama', undefined, 'dark')).toBe(darkUrl);
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });
});

