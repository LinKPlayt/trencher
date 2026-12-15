import { encode } from 'uqr';

/**
 * A QR code of `text` as one SVG path (dark modules, runs merged), drawn on a `size` x `size` grid that includes a
 * quiet border. Made here, so a deposit address never goes to an outside QR service.
 */
export function qrPath(text: string): { size: number; d: string } {
  const { size, data } = encode(text, { ecc: 'M', border: 2 });
  let d = '';
  data.forEach((row, y) => {
    for (let x = 0; x < row.length; x++) {
      if (!row[x]) continue;
      let n = 1;
      while (row[x + n]) n++;
      d += `M${x} ${y}h${n}v1h-${n}z`;
      x += n - 1;
    }
  });
  return { size, d };
}
