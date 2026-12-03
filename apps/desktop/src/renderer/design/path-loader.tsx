/*
 * From Uiverse.io by mobinkakei - https://uiverse.io/mobinkakei/proud-ladybug-46
 * MIT License, Copyright (c) Aaron Iker - https://codepen.io/aaroniker/pen/omvYNZ
 */
import './path-loader.css';

const shapes = {
  circle: <circle r="32" cy="40" cx="40" />,
  triangle: <polygon points="43 8 79 72 7 72" />,
  square: <rect height="64" width="64" y="8" x="8" />,
};

export function PathLoader({
  shape = 'circle',
  compact = false,
}: {
  shape?: keyof typeof shapes;
  compact?: boolean;
}) {
  return (
    <span
      className="hp-path-loader"
      data-shape={shape}
      data-compact={compact || undefined}
      aria-hidden="true"
    >
      <span className="hp-path-loader__track">
        <svg viewBox={shape === 'triangle' ? '0 0 86 80' : '0 0 80 80'}>{shapes[shape]}</svg>
      </span>
    </span>
  );
}
