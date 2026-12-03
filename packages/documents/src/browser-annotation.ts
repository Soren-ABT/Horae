import { createHash } from 'node:crypto';
const signature = '%PDF-1.4\n%HoraeBrowserSelection1 ';
const maxBytes = 1_000_000;
/** A single JPEG is also a normal one-page PDF attachment for the document reader. */
export function annotationPdf(jpeg: Buffer, width: number, height: number) {
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 1 ||
    height < 1 ||
    width > 2000 ||
    height > 2000 ||
    jpeg.length > maxBytes
  )
    throw Error('批注选区超出范围');
  const chunks: Buffer[] = [];
  const offsets = [0];
  let size = 0;
  const append = (value: Buffer | string) => {
    const b = typeof value === 'string' ? Buffer.from(value, 'ascii') : value;
    chunks.push(b);
    size += b.length;
  };
  const object = (id: number, body: string) => {
    offsets[id] = size;
    append(id + ' 0 obj\n' + body + '\nendobj\n');
  };
  append(signature + width + ' ' + height + ' ' + jpeg.length + '\n');
  object(1, '<< /Type /Catalog /Pages 2 0 R >>');
  object(2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>');
  object(
    3,
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ' +
      width +
      ' ' +
      height +
      '] /Resources << /XObject << /Selection 4 0 R >> >> /Contents 5 0 R >>',
  );
  offsets[4] = size;
  append(
    '4 0 obj\n<< /Type /XObject /Subtype /Image /Width ' +
      width +
      ' /Height ' +
      height +
      ' /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ' +
      jpeg.length +
      ' >>\nstream\n',
  );
  append(jpeg);
  append('\nendstream\nendobj\n');
  const draw = 'q ' + width + ' 0 0 ' + height + ' 0 0 cm /Selection Do Q\n';
  object(5, '<< /Length ' + draw.length + ' >>\nstream\n' + draw + 'endstream');
  const xref = size;
  append('xref\n0 6\n0000000000 65535 f \n');
  for (const offset of offsets.slice(1)) append(String(offset).padStart(10, '0') + ' 00000 n \n');
  append('trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n' + xref + '\n%%EOF\n');
  return Buffer.concat(chunks);
}
export function annotationImage(pdf: Buffer) {
  const header = pdf.subarray(0, 900).toString('latin1');
  if (!header.startsWith(signature) || pdf.length > maxBytes + 2048) return null;
  const dimensions = /^(\d+) (\d+) (\d+)\n/.exec(header.slice(signature.length));
  const loc = header.indexOf('>>\nstream\n');
  if (!dimensions || loc < 0) return null;
  const [width, height, length] = dimensions.slice(1).map(Number) as [number, number, number];
  if (width < 1 || height < 1 || width > 2000 || height > 2000 || length < 4 || length > maxBytes)
    return null;
  const data = pdf.subarray(loc + 10, loc + 10 + length);
  if (
    data.length !== length ||
    data.readUInt16BE(0) !== 0xffd8 ||
    data.readUInt16BE(length - 2) !== 0xffd9
  )
    return null;
  return {
    artifactHash: createHash('sha256').update(data).digest('hex'),
    mimeType: 'image/jpeg' as const,
    width,
    height,
    data: data.toString('base64'),
  };
}
