/** Colour arithmetic for the window's chrome. No Electron, so the tests can reach it. */

export interface ChromeColours {
  background: string;
  symbol: string;
  dark: boolean;
}

/** `#rgb`, `#rrggbb`, `rgb()` and `rgba()` to `#rrggbb`. Null for anything else. */
export function toHex(colour: unknown): string | null {
  if (typeof colour !== 'string') return null;
  const text = colour.trim().toLowerCase();
  let match = /^#([0-9a-f]{3})$/.exec(text);
  if (match) return `#${[...match[1]].map((c) => c + c).join('')}`;
  match = /^#([0-9a-f]{6})(?:[0-9a-f]{2})?$/.exec(text);
  if (match) return `#${match[1]}`;
  match = /^rgba?\(\s*(\d{1,3})[\s,]+(\d{1,3})[\s,]+(\d{1,3})(?:[\s,/]+[\d.]+%?)?\s*\)$/.exec(text);
  if (match) {
    const parts = match.slice(1, 4).map(Number);
    if (parts.some((n) => n > 255)) return null;
    return `#${parts.map((n) => n.toString(16).padStart(2, '0')).join('')}`;
  }
  return null;
}

export function isDarkColour(hex: string): boolean {
  const value = parseInt(hex.slice(1), 16);
  const r = (value >> 16) & 0xff;
  const g = (value >> 8) & 0xff;
  const b = value & 0xff;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b < 128;
}

type Rgba = [red: number, green: number, blue: number, alpha: number];

/** `#rrggbb[aa]`, `rgb()` and `rgba()` with its alpha. Null for anything else. */
function rgba(colour: string): Rgba | null {
  const text = colour.trim().toLowerCase();
  const hex = /^#([0-9a-f]{6})([0-9a-f]{2})?$/.exec(text);
  if (hex) {
    const value = parseInt(hex[1], 16);
    return [(value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff, hex[2] === undefined ? 1 : parseInt(hex[2], 16) / 255];
  }
  const parts = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*(?:,\s*([\d.]+)\s*)?\)$/.exec(text);
  if (!parts) return null;
  const channel = (part: string) => Math.min(255, Number(part));
  return [channel(parts[1]), channel(parts[2]), channel(parts[3]), parts[4] === undefined ? 1 : Math.min(1, Number(parts[4]))];
}

function over(top: Rgba, below: Rgba): Rgba {
  const mix = (index: 0 | 1 | 2) => top[index] * top[3] + below[index] * (1 - top[3]);
  return [mix(0), mix(1), mix(2), 1];
}

function luminance(colour: Rgba): number {
  const linear = (value: number) => (value / 255 <= 0.04045 ? value / 255 / 12.92 : ((value / 255 + 0.055) / 1.055) ** 2.4);
  return 0.2126 * linear(colour[0]) + 0.7152 * linear(colour[1]) + 0.0722 * linear(colour[2]);
}

export function isOpaque(colour: string): boolean {
  return rgba(colour)?.[3] === 1;
}

/**
 * How well a text reads on a colour, by WCAG: 1 (not at all) to 21. What either lets through
 * is taken from `card`, the opaque colour below both. 1 for what isn't a colour.
 */
export function contrastOf(text: string, on: string, card = on): number {
  const [front, middle, back] = [rgba(text), rgba(on), rgba(card)];
  if (!front || !middle || !back) return 1;
  const surface = over(middle, back);
  const [light, dark] = [luminance(over(front, surface)), luminance(surface)].sort((a, b) => b - a);
  return (light + 0.05) / (dark + 0.05);
}

/**
 * In a Windows contrast theme the page's own colours aren't what's on screen:
 * Chromium paints system colours over them. The caption buttons follow those.
 */
export function highContrastColours(window: string | null, text: string | null, dark: boolean): ChromeColours {
  const background = toHex(window) ?? (dark ? '#000000' : '#ffffff');
  return { background, symbol: toHex(text) ?? (isDarkColour(background) ? '#ffffff' : '#000000'), dark: isDarkColour(background) };
}

/** `RRGGBBAA` as Electron gives it, to `#rrggbb`. Null where the OS has none. */
export function accentHex(raw: unknown): string | null {
  return typeof raw === 'string' && /^[0-9a-f]{6}([0-9a-f]{2})?$/i.test(raw) ? `#${raw.slice(0, 6).toLowerCase()}` : null;
}

