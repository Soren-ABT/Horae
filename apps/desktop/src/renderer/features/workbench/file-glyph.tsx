export function FileGlyph({ path, size = 16 }: { path: string; size?: number }) {
  const name = path.split('/').at(-1) ?? path;
  const ext = name.includes('.') ? name.split('.').at(-1)!.toLowerCase() : '';
  const tone: Record<string, string> = {
    ts: 'ts',
    tsx: 'ts',
    js: 'js',
    jsx: 'js',
    css: 'css',
    scss: 'css',
    md: 'md',
    mdx: 'md',
    json: 'json',
    html: 'html',
    py: 'py',
    rs: 'rs',
    go: 'go',
    sql: 'sql',
    yml: 'yaml',
    yaml: 'yaml',
    png: 'img',
    jpg: 'img',
    jpeg: 'img',
    svg: 'img',
    pdf: 'pdf',
    txt: 'txt',
  };
  const cls = tone[ext] ?? 'file';
  const label =
    ext === 'tsx' || ext === 'ts'
      ? 'TS'
      : ext === 'js' || ext === 'jsx'
        ? 'JS'
        : ext === 'css'
          ? '#'
          : ext === 'md'
            ? 'M'
            : ext === 'json'
              ? '{}'
              : ext === 'txt'
                ? 'T'
                : ext === 'pdf'
                  ? 'P'
                  : ext.slice(0, 1).toUpperCase();
  return (
    <span
      className={'file-glyph is-' + cls}
      style={{ width: size, height: size, fontSize: Math.max(7, Math.round(size * 0.46)) }}
      aria-hidden="true"
    >
      {label}
    </span>
  );
}
