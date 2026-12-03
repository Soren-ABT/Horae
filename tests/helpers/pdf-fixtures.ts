export interface PdfFixturePage {
  text?: string;
  unicode?: boolean;
  image?: boolean | { jpeg: Buffer; width: number; height: number };
  width?: number;
  height?: number;
  operators?: string;
}
/** Original public-domain fixture bytes, generated here with correct byte xref offsets. */
export function makePdf(
  pages: PdfFixturePage[],
  options: { labels?: boolean; scriptUrl?: string; encrypted?: boolean } = {},
): Buffer {
  const objects: Buffer[] = [Buffer.alloc(0), Buffer.alloc(0)];
  const add = (value: string | Buffer) => {
    objects.push(typeof value === 'string' ? Buffer.from(value, 'ascii') : value);
    return objects.length;
  };
  const stream = (value: string, extra = '') =>
    add(`<< /Length ${Buffer.byteLength(value, 'ascii')} ${extra} >>\nstream\n${value}\nendstream`);
  const font = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  const cmap = stream(
    '/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n/CMapName /FixtureUnicode def\n/CMapType 2 def\n1 begincodespacerange\n<00> <FF>\nendcodespacerange\n4 beginbfchar\n<01> <4E2D>\n<02> <6587>\n<03> <03B1>\n<04> <D83DDE80>\nendbfchar\nendcmap\nCMapName currentdict /CMap defineresource pop\nend\nend',
  );
  const unicodeFont = add(
    `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /FirstChar 1 /LastChar 4 /Widths [600 600 600 600] /ToUnicode ${cmap} 0 R >>`,
  );
  const image = stream(
    'FF0000>',
    '/Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /ASCIIHexDecode',
  );
  const kids: number[] = [];
  for (const page of pages) {
    const width = page.width ?? 180;
    const height = page.height ?? 120;
    const scan = typeof page.image === 'object' ? page.image : null;
    const imageId = scan
      ? add(
          Buffer.concat([
            Buffer.from(
              `<< /Length ${scan.jpeg.length} /Type /XObject /Subtype /Image /Width ${scan.width} /Height ${scan.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode >>\nstream\n`,
            ),
            scan.jpeg,
            Buffer.from('\nendstream'),
          ]),
        )
      : image;
    const escaped = (page.text ?? '')
      .replace(/\\/g, '\\\\')
      .replace(/\(/g, '\\(')
      .replace(/\)/g, '\\)');
    const content = stream(
      page.operators ??
        (scan
          ? `q ${width} 0 0 ${height} 0 0 cm /Im0 Do Q`
          : page.image
            ? 'q 60 0 0 60 10 10 cm /Im0 Do Q'
            : page.unicode
              ? 'BT /FU 12 Tf 10 80 Td <01020304> Tj ET'
              : page.text
                ? `BT /F1 12 Tf 10 80 Td (${escaped}) Tj ET`
                : ''),
    );
    kids.push(
      add(
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}] /Resources << /Font << /F1 ${font} 0 R /FU ${unicodeFont} 0 R >> /XObject << /Im0 ${imageId} 0 R >> >> /Contents ${content} 0 R >>`,
      ),
    );
  }
  const script = options.scriptUrl
    ? add(`<< /S /JavaScript /JS (app.launchURL\(${options.scriptUrl}\);) >>`)
    : null;
  const encryption = options.encrypted
    ? add(
        `<< /Filter /Standard /V 1 /R 2 /Length 40 /O <${'00'.repeat(32)}> /U <${'00'.repeat(32)}> /P -4 >>`,
      )
    : null;
  objects[0] = Buffer.from(
    `<< /Type /Catalog /Pages 2 0 R ${options.labels ? '/PageLabels << /Nums [0 << /S /r >> 1 << /S /D /St 7 >>] >>' : ''} ${script ? `/OpenAction ${script} 0 R /Names << /JavaScript << /Names [(Fixture) ${script} 0 R] >> >>` : ''} >>`,
    'ascii',
  );
  objects[1] = Buffer.from(
    `<< /Type /Pages /Count ${kids.length} /Kids [${kids.map((id) => `${id} 0 R`).join(' ')}] >>`,
    'ascii',
  );
  const output = [Buffer.from('%PDF-1.7\n%\x80\x81\x82\x83\n', 'latin1')],
    offsets = [0];
  let bytes = output[0]!.length;
  for (const [index, object] of objects.entries()) {
    offsets.push(bytes);
    const chunk = Buffer.concat([
      Buffer.from(`${index + 1} 0 obj\n`),
      object,
      Buffer.from('\nendobj\n'),
    ]);
    output.push(chunk);
    bytes += chunk.length;
  }
  const xref = bytes;
  output.push(
    Buffer.from(
      `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets
        .slice(1)
        .map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`)
        .join(
          '',
        )}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R ${encryption ? `/Encrypt ${encryption} 0 R /ID [<${'00'.repeat(16)}><${'00'.repeat(16)}>]` : ''} >>\nstartxref\n${xref}\n%%EOF\n`,
    ),
  );
  return Buffer.concat(output);
}
