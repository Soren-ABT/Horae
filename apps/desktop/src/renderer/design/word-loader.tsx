/*
 * From Uiverse.io by kennyotsu - https://uiverse.io/kennyotsu/fresh-lizard-20
 * MIT License, Copyright (c) kennyotsu (kotsu)
 */
import './word-loader.css';

export function WordLoader({
  label,
  words,
}: {
  label: string;
  words: readonly [string, string, string, string];
}) {
  return (
    <span className="hp-word-loader" aria-hidden="true">
      <span>{label}</span>
      <span className="hp-word-loader__words">
        {[...words, words[0]].map((word, index) => (
          <span key={index} className="hp-word-loader__word">
            {word}
          </span>
        ))}
      </span>
    </span>
  );
}
