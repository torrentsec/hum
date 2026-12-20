#!/usr/bin/env node
// Draws Hum's app icon and writes it to apps/web/public/icons/ (docs/SPEC.md §11):
// icon.svg (favicon and "any" icon), icon-192.png, icon-512.png, maskable-512.png
// and apple-touch-icon.png (180). One drawing; the PNGs are rendered by the
// preinstalled Chromium through Playwright, so run it where Playwright exists:
//
//   node tools/render-icons.mjs
//
// The art: two calm, curving lines on the dark map colour and one glowing dot
// gliding along the brighter line. Deliberately no ring and no bar (no roundel).
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const BG = '#0b0e13';

/** The drawing on a 512 × 512 canvas. */
const ART = `
  <defs>
    <radialGradient id="glow">
      <stop offset="0" stop-color="#fff4dc" stop-opacity="0.95"/>
      <stop offset="0.28" stop-color="#ffc469" stop-opacity="0.42"/>
      <stop offset="1" stop-color="#ffc469" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <g fill="none" stroke-linecap="round">
    <path d="M78 330 C 170 326 222 372 300 368 S 404 330 440 318" stroke="#8a63d2" stroke-width="18" opacity="0.55"/>
    <path d="M72 404 C 176 398 206 262 296 222 S 408 172 444 104" stroke="#3b93d6" stroke-width="22"/>
  </g>
  <circle cx="296" cy="222" r="104" fill="url(#glow)"/>
  <circle cx="296" cy="222" r="23" fill="#fff6e6"/>`;

/**
 * @param {{ rounded: boolean, scale: number }} o rounded: transparent corners (an "any"
 *   icon); scale: the drawing's size about the centre (maskable icons keep it in the
 *   central safe circle).
 */
export function iconSvg({ rounded, scale }) {
  const offset = (512 * (1 - scale)) / 2;
  const bg = rounded
    ? `<rect width="512" height="512" rx="116" fill="${BG}"/>`
    : `<rect width="512" height="512" fill="${BG}"/>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">${bg}<g transform="translate(${offset} ${offset}) scale(${scale})">${ART}</g></svg>\n`;
}

const isMain =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const out = fileURLToPath(new URL('../apps/web/public/icons/', import.meta.url));
  mkdirSync(out, { recursive: true });
  const any = iconSvg({ rounded: true, scale: 1 });
  writeFileSync(join(out, 'icon.svg'), any);

  const { chromium } = createRequire(import.meta.url)('playwright');
  const browser = await chromium.launch();
  const page = await browser.newPage();
  /** @param {string} svg @param {number} size @param {string} name */
  const render = async (svg, size, name) => {
    await page.setViewportSize({ width: size, height: size });
    await page.setContent(
      `<style>html,body{margin:0;background:transparent}svg{display:block;width:${size}px;height:${size}px}</style>${svg}`,
    );
    await page.screenshot({ path: join(out, name), omitBackground: true });
    console.info(`wrote ${name}`);
  };
  await render(any, 192, 'icon-192.png');
  await render(any, 512, 'icon-512.png');
  // Maskable: full bleed, the drawing inside the central 80 % circle.
  await render(iconSvg({ rounded: false, scale: 0.72 }), 512, 'maskable-512.png');
  // iOS rounds the corners itself and wants no transparency.
  await render(iconSvg({ rounded: false, scale: 0.86 }), 180, 'apple-touch-icon.png');
  await browser.close();
}
