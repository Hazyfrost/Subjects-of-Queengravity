import { describe, it, expect } from 'vitest';
import { sanitizeSvg } from '../hub/iconResolver';

describe('sanitizeSvg color and mask preservation', () => {
  it('preserves fill="#fff" inside <mask> and brand colors for antigravity-color SVG in light theme', () => {
    const antigravitySvg =
      '<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">' +
      '<mask id="a" maskUnits="userSpaceOnUse"><path fill="#fff" d="M0 0h24v24H0z"/></mask>' +
      '<g mask="url(#a)">' +
      '<path fill="#4285F4" d="M2 2h10v10H2z"/>' +
      '<path fill="#EA4335" d="M12 2h10v10H12z"/>' +
      '</g></svg>';

    const light = sanitizeSvg(antigravitySvg, 'light');
    expect(light).toContain('<mask id="a" maskUnits="userSpaceOnUse"><path fill="#fff" d="M0 0h24v24H0z"/></mask>');
    expect(light).toContain('fill="#4285F4"');
    expect(light).toContain('fill="#EA4335"');
    expect(light).not.toContain('#18181b');
  });

  it('preserves luminance <mask>, <linearGradient>, and white details for workbuddy-color SVG in light and dark themes', () => {
    const workbuddySvg =
      '<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">' +
      '<defs><linearGradient id="wb-grad"><stop offset="0%" stop-color="#0052D9"/><stop offset="100%" stop-color="#266FE8"/></linearGradient></defs>' +
      '<mask id="wb-mask" style="mask-type:luminance"><path fill="#fff" d="M0 0h24v24H0z"/></mask>' +
      '<g mask="url(#wb-mask)">' +
      '<rect fill="url(#wb-grad)" width="24" height="24"/>' +
      '<circle cx="9" cy="12" r="2" fill="#fff"/>' +
      '<circle cx="15" cy="12" r="2" fill="#ffffff"/>' +
      '<path stroke="#000" d="M8 17h8"/>' +
      '</g></svg>';

    for (const theme of ['light', 'dark'] as const) {
      const out = sanitizeSvg(workbuddySvg, theme);
      expect(out).toContain('<mask id="wb-mask" style="mask-type:luminance"><path fill="#fff" d="M0 0h24v24H0z"/></mask>');
      expect(out).toContain('<linearGradient id="wb-grad">');
      expect(out).toContain('<circle cx="9" cy="12" r="2" fill="#fff"/>');
      expect(out).toContain('<circle cx="15" cy="12" r="2" fill="#ffffff"/>');
      expect(out).toContain('<path stroke="#000" d="M8 17h8"/>');
      expect(out).not.toContain('#18181b');
      expect(out).not.toContain('#f4f4f5');
    }
  });

  it('normalizes pure monochrome black SVG to DARK_FILL in dark theme', () => {
    const monoBlack =
      '<svg viewBox="0 0 24 24"><path fill="#000" d="M0 0h12v12H0z"/><path fill="#000000" d="M12 12h12v12H12z"/></svg>';

    const dark = sanitizeSvg(monoBlack, 'dark');
    expect(dark).toContain('fill="#f4f4f5"');
    expect(dark).not.toContain('#000');
  });

  it('normalizes pure monochrome white SVG to LIGHT_FILL in light theme while protecting <mask>', () => {
    const monoWhite =
      '<svg viewBox="0 0 24 24">' +
      '<mask id="m"><path fill="#fff" d="M0 0h24v24H0z"/></mask>' +
      '<g mask="url(#m)"><path fill="#fff" d="M4 4h16v16H4z"/></g>' +
      '</svg>';

    const light = sanitizeSvg(monoWhite, 'light');
    expect(light).toContain('<mask id="m"><path fill="#fff" d="M0 0h24v24H0z"/></mask>');
    expect(light).toContain('<g mask="url(#m)"><path fill="#18181b" d="M4 4h16v16H4z"/></g>');
  });
});
