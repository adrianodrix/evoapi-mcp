/** Lista opcional de faixas IPv4 (CIDR) que podem chamar /mcp. */
import type { NextFunction, Request, Response } from 'express';

function ipv4ToInt(ip: string): number | null {
  const m = ip.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  if (parts.some((p) => p > 255)) return null;
  return ((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3];
}

export function parseCidr(cidr: string): { base: number; mask: number } {
  const [ip, bitsRaw] = cidr.split('/');
  const base = ipv4ToInt(ip);
  const bits = bitsRaw === undefined ? 32 : Number(bitsRaw);
  if (base === null || !Number.isInteger(bits) || bits < 0 || bits > 32) {
    throw new Error(`Faixa de IP inválida em ALLOWED_IPS: ${cidr} (use IPv4, como 160.79.104.0/21)`);
  }
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return { base: (base & mask) >>> 0, mask };
}

export function ipAllowed(ip: string, ranges: Array<{ base: number; mask: number }>): boolean {
  const v4 = ip.startsWith('::ffff:') ? ip.slice(7) : ip;
  const n = ipv4ToInt(v4);
  if (n === null) return false;
  return ranges.some((r) => ((n & r.mask) >>> 0) === r.base);
}

export function ipAllowMiddleware(cidrs: string[]) {
  const ranges = cidrs.map(parseCidr);
  return (req: Request, res: Response, next: NextFunction) => {
    if (!ranges.length || ipAllowed(req.ip ?? '', ranges)) return next();
    res.status(403).json({ error: 'forbidden', error_description: 'IP de origem não permitido' });
  };
}
