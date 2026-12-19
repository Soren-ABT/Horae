import type { IconName } from './icons.js';

/** Match the declared type before falling back to the name, including in search results. */
export function fileIcon(name: string, mediaType?: string): IconName {
  if (
    mediaType === 'application/vnd.openxmlformats-officedocument.presentationml.presentation' ||
    mediaType === 'application/vnd.ms-powerpoint'
  )
    return 'slides';
  if (
    mediaType === 'text/csv' ||
    mediaType === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  )
    return 'table';
  if (mediaType === 'application/pdf') return 'pdf';
  if (mediaType === 'text/markdown') return 'markdown';
  if (mediaType?.startsWith('image/')) return 'images';
  const ext = name.toLowerCase().split(/[\\/]/).at(-1)?.split('.').slice(1).at(-1);
  if (!ext) return mediaType === 'text/plain' ? 'file-text' : 'file';
  if (ext === 'pdf') return 'pdf';
  if (/^(pptx?|odp|key)$/.test(ext)) return 'slides';
  if (/^(md|markdown|mdx)$/.test(ext)) return 'markdown';
  if (/^(png|jpg|jpeg|gif|svg|webp|avif|bmp)$/.test(ext)) return 'images';
  if (/^(tex|bib|sty)$/.test(ext)) return 'latex';
  if (/^(csv|tsv|xlsx?|ods)$/.test(ext)) return 'table';
  if (/^(txt|rtf|docx?|odt|log)$/.test(ext)) return 'file-text';
  if (
    /^([cm]?[jt]sx?|html?|css|json|ya?ml|xml|py|ipynb|rs|go|c|cc|cpp|h|hpp|java|vue|sql|sh|ps1|toml|m)$/.test(
      ext,
    )
  )
    return 'code-file';
  return mediaType === 'text/plain' ? 'file-text' : 'file';
}
