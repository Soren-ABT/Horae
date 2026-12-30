import { useLayoutEffect, useRef } from 'react';
import { t } from './i18n.js';
import { categoryLabel, categoryOrder, type Category } from './search-palette-types.js';
import { menuOwnsKey } from './ui/menu-navigation.js';

type Props = {
  category: Category;
  changeCategory: (value: Category) => void;
  focusQuery: () => void;
};

/** Uneven labels share a single line. Geometry uses the same CSS pixel space
 * as the scroller, unaffected by document zoom or the palette entrance. */
export function SearchCategories({ category, changeCategory, focusQuery }: Props) {
  const strip = useRef<HTMLDivElement>(null);
  const line = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const track = strip.current;
    const indicator = line.current;
    if (!track || !indicator) return;
    const active = track.querySelector<HTMLElement>('[aria-pressed=true]');
    if (!active) return;
    const sync = () => {
      const left = active.offsetLeft;
      const right = left + active.offsetWidth;
      indicator.style.transform = 'translateX(' + left + 'px) scaleX(' + active.offsetWidth + ')';
      if (left < track.scrollLeft) track.scrollLeft = left - 8;
      else if (right > track.scrollLeft + track.clientWidth)
        track.scrollLeft = right - track.clientWidth + 8;
    };
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(track);
    track.querySelectorAll('button').forEach((button) => observer.observe(button));
    return () => observer.disconnect();
  }, [category]);
  return (
    <div className="search-categories" role="group" aria-label={t('搜索分类')} ref={strip}>
      <span ref={line} className="search-category-indicator" aria-hidden="true" />
      {categoryOrder.map((value, index) => (
        <button
          type="button"
          key={value}
          tabIndex={category === value ? 0 : -1}
          aria-pressed={category === value}
          onClick={(event) => {
            changeCategory(value);
            if (event.detail) focusQuery();
          }}
          onKeyDown={(event) => {
            if (!menuOwnsKey(event)) return;
            const n = categoryOrder.length;
            const next =
              event.key === 'ArrowLeft'
                ? (index + n - 1) % n
                : event.key === 'ArrowRight'
                  ? (index + 1) % n
                  : event.key === 'Home'
                    ? 0
                    : event.key === 'End'
                      ? n - 1
                      : -1;
            const target = categoryOrder[next];
            if (!target) return;
            event.preventDefault();
            event.stopPropagation();
            changeCategory(target);
            strip.current?.querySelectorAll('button')[next]?.focus({ preventScroll: true });
          }}
        >
          {categoryLabel(value)}
        </button>
      ))}
    </div>
  );
}
