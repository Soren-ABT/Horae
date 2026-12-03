import { useId } from 'react';

export const palettes = [
  ['#8ed08e', '#4fae6a'],
  ['#b9a2f5', '#8a6ce0'],
  ['#f2a1a1', '#d96767'],
  ['#8ec9f2', '#4b93cf'],
  ['#f2c37f', '#d29a4a'],
  ['#9cd6c8', '#4ca994'],
];

/** A deterministic flower mark, in the spirit of the reference agent glyphs. */
export function AgentMark({ seed, size = 18 }: { seed: string; size?: number }) {
  let hash = 0;
  for (let i = 0; i < seed.length; i++) hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  const [soft, strong] = palettes[hash % palettes.length]!;
  const id = useId();
  return (
    <svg className="agent-mark" width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
      <defs>
        <radialGradient id={id} cx="50%" cy="50%" r="50%">
          <stop offset="0%" stopColor={soft} />
          <stop offset="100%" stopColor={strong} />
        </radialGradient>
      </defs>
      <g fill={'url(#' + id + ')'}>
        {[0, 45, 90, 135].map((angle) => (
          <ellipse
            key={angle}
            cx="12"
            cy="12"
            rx="3.2"
            ry="8.2"
            transform={'rotate(' + angle + ' 12 12)'}
            opacity={angle % 90 === 0 ? 0.92 : 0.68}
          />
        ))}
      </g>
      <circle cx="12" cy="12" r="2.5" fill="#fff" opacity="0.92" />
    </svg>
  );
}
