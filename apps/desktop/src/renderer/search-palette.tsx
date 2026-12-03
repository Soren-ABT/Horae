import { useSearchPaletteController } from './search-palette-controller.js';
import { SearchPaletteView } from './search-palette-view.js';
import type { SearchPaletteProps } from './search-palette-types.js';
import './search-palette.css';

export type { SearchPaletteProps } from './search-palette-types.js';

export function SearchPalette(props: SearchPaletteProps) {
  return props.open ? <OpenSearchPalette {...props} /> : null;
}

function OpenSearchPalette(props: SearchPaletteProps) {
  return <SearchPaletteView {...useSearchPaletteController(props)} />;
}
