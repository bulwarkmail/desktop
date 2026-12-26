/**
 * Shortcuts that come down from Files on Windows. Explorer reads a shortcut to draw its icon,
 * and signs in to the computer it names while doing so, before anyone opens it. One that names
 * another computer is held back; one to a folder or program on this computer, or to a website,
 * comes down like any file.
 *
 * The bytes are searched as text, in the encodings Windows keeps names in, and not taken apart
 * format by format: a .lnk can name a computer in half a dozen places.
 */

/** The webmail's list (lib/attachments/save-to-folder.ts), less the kinds that are programs and drivers. */
const SHORTCUTS = new Set([
  '.lnk', '.url', '.website', '.scf', '.library-ms', '.searchconnector-ms', '.search-ms', '.settingcontent-ms',
  '.appref-ms', '.theme', '.shs', '.pif', '.shb',
]);
/** Read for a folder's or a drive's icon. */
const SHORTCUT_FILES = new Set(['desktop.ini', 'autorun.inf']);

/** Larger than any real shortcut. One past it can't be looked through, and is held back too. */
export const MAX_SHORTCUT_BYTES = 1024 * 1024;

export function isShortcutName(name: string): boolean {
  const lower = name.toLowerCase();
  // Windows takes the last dot for the ending, also when the name starts with it.
  const base = lower.slice(lower.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  return SHORTCUT_FILES.has(base) || (dot >= 0 && SHORTCUTS.has(base.slice(dot)));
}

/** This computer under a network name, WSL's folders too. */
const HERE = /^(?:localhost|127(?:\.\d{1,3}){3}|wsl\$|wsl\.localhost)$/i;
const HOST = String.raw`([^\\/\s\u0000-\u001f"'<>|,;]{1,255})(?=[\\/\s\u0000"'<>|,;]|$)`;
/** `\\server\share`, with either slash. */
const SHARE = new RegExp(String.raw`(?:\\[\\/]|\/\\)${HOST}`, 'g');
/** `//server/share`. After a colon they are a web address's, and `cscript //NoLogo` names no share. */
const FORWARD_SHARE = /(?<![:/])\/\/(?!\/)([^\\/\s\u0000-\u001f"'<>|,;]{1,255})(?=[\\/])/g;
/** `file://server/share` and `file:////server/share`, not `file:///C:/folder`. */
const FILE_URL = new RegExp(String.raw`file:(?:[\\/]{2}|[\\/]{4,})(?![\\/])${HOST}`, 'gi');
/** A library's or search connector's place on the web, which Explorer opens as a folder. */
const WEB_FOLDER = new RegExp(String.raw`<(?:[\w.-]+:)?url(?:\s[^<>]*)?>\s*https?:\/\/${HOST}`, 'gi');

/**
 * Every way into Windows' device names, with either slash: `\\?\` and `\\.\`, the kernel's
 * `\??\`, `\DosDevices\` and `\GLOBAL??\`, and `\Device\` where a network redirector follows.
 * What follows the prefix is captured.
 */
const DEVICE = /(?:[\\/]{2}[?.]|[\\/]\?\?|[\\/](?:DosDevices|GLOBAL\?\?)(?=[\\/])|[\\/]Device(?=[\\/]+(?:Mup|\w*Redirector)))[\\/]+([^\u0000-\u001f"'<>|]+)/gi;
/** Of those, this computer's own: a drive, a volume, a portable device. */
const OWN_DEVICE = /^(?:[a-z]:|volume\{|(?:usb|swd|wpd)#)/i;
/** `..` in a `\\.\` path climbs out of the drive it starts at. */
const CLIMBS = /(?:^|[\\/])\.\.(?:[\\/]|$)/;

function leaves(device: string): boolean {
  if (CLIMBS.test(device)) return true;
  const share = /^UNC[\\/]+([^\\/\s]+)/i.exec(device);
  return share ? !HERE.test(share[1]) : !OWN_DEVICE.test(device);
}

/** A website's address, whose path may have two slashes in it. */
const WEB_ADDRESS = /https?:\/\/[^\s\u0000"'<>]*/gi;

function namesComputer(text: string): boolean {
  const places = text.replace(WEB_ADDRESS, ' ');
  for (const [pattern, where] of [[SHARE, places], [FORWARD_SHARE, places], [FILE_URL, places], [WEB_FOLDER, text]] as const) {
    for (const [, host] of where.matchAll(pattern)) {
      // `\\?\C:\folder` and `file://C:/folder` are this computer.
      if (host === '?' || host === '.' || /^[a-z][:|]$/i.test(host) || HERE.test(host)) continue;
      return true;
    }
  }
  return [...places.matchAll(DEVICE)].some(([, device]) => leaves(device));
}

/**
 * XML as its reader gets it (libraries and search connectors are XML): character references
 * resolved, and what may stand in the middle of a name taken out.
 */
function fromXml(text: string): string {
  return text
    .replace(/<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[|\]\]>/g, '')
    .replace(/&#(x[0-9a-f]+|\d+);/gi, (whole, code: string) => {
      const point = code[0] === 'x' || code[0] === 'X' ? parseInt(code.slice(1), 16) : Number(code);
      return point <= 0x10ffff ? String.fromCodePoint(point) : whole;
    });
}

/**
 * A document type, entities of its own, or something to fetch and apply: each brings in text
 * that isn't in the file, and no real shortcut has one. A namespace's address is only a name.
 */
const FROM_OUTSIDE = /<!(?:DOCTYPE|ENTITY)|<\?xml-stylesheet|schemaLocation\s*=|<(?:[\w.-]+:)?include\s[^<>]*href\s*=/i;

/** `file:%5C%5Cserver`: written the way a web address may be. */
function decoded(text: string): string {
  return text.replace(/%([2-7][0-9a-f])/gi, (_whole, hex: string) => String.fromCharCode(parseInt(hex, 16)));
}

const localPath = (text: string): boolean => /^[a-z]:\\/i.test(text);

/**
 * What a .lnk needs besides the search over its bytes.
 * - Its own strings (description, folders, arguments, icon), each with its length in front: that
 *   length can read as the colon of a web address, so they are looked at one by one too.
 * - Windows notes the share a target on a local drive is also reachable by, under the name of the
 *   computer the link was made on. The local path is what the link points to, so that note is
 *   left out of the search.
 */
function readLink(bytes: Buffer): { strings: string[]; rest: Buffer } {
  const strings: string[] = [];
  let rest = bytes;
  try {
    if (bytes.readUInt32LE(0) !== 0x4c) return { strings, rest };
    const flags = bytes.readUInt32LE(20);
    let at = 0x4c;
    if (flags & 0x1) at += 2 + bytes.readUInt16LE(at);
    if (flags & 0x2) {
      const info = bytes.subarray(at, at + bytes.readUInt32LE(at));
      at += info.length;
      const headerSize = info.readUInt32LE(4);
      const textAt = (offset: number, width: 1 | 2) => info.subarray(offset).toString(width === 2 ? 'utf16le' : 'latin1').split('\u0000', 1)[0];
      const local = (info.readUInt32LE(8) & 0x3) === 0x3 && localPath(textAt(info.readUInt32LE(16), 1)) && (headerSize < 0x24 || localPath(textAt(info.readUInt32LE(28), 2)));
      if (local) {
        const share = info.readUInt32LE(20);
        const from = info.byteOffset - bytes.byteOffset + share;
        rest = Buffer.from(bytes);
        rest.fill(0, from, Math.min(from + info.readUInt32LE(share), at));
      }
    }
    const width = flags & 0x80 ? 2 : 1;
    for (const flag of [0x4, 0x8, 0x10, 0x20, 0x40]) {
      if (!(flags & flag)) continue;
      const length = bytes.readUInt16LE(at) * width;
      strings.push(bytes.subarray(at + 2, at + 2 + length).toString(width === 2 ? 'utf16le' : 'latin1'));
      at += 2 + length;
    }
  } catch {
    // Cut short: what was read so far, and the search over the bytes.
  }
  return { strings, rest };
}

export function pointsElsewhere(data: Uint8Array): boolean {
  if (data.byteLength > MAX_SHORTCUT_BYTES) return true;
  const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  const { strings, rest } = readLink(bytes);
  if (strings.some(namesComputer)) return true;
  return [rest.toString('latin1'), rest.toString('utf16le'), rest.subarray(1).toString('utf16le')].some((text) => {
    if (FROM_OUTSIDE.test(text)) return true;
    const xml = fromXml(text);
    return [text, decoded(text), xml, decoded(xml)].some(namesComputer);
  });
}
