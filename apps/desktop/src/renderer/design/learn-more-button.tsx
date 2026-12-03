/*
 * From Uiverse.io by cssbuttons-io - https://uiverse.io/cssbuttons-io/massive-mayfly-74
 * MIT License, Copyright (c) cssbuttons-io (cssbuttons.io)
 */
import type { ButtonHTMLAttributes } from 'react';
import './learn-more-button.css';

export function LearnMoreButton({
  type = 'button',
  className,
  children,
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      {...props}
      type={type}
      className={className ? 'hp-learn-more ' + className : 'hp-learn-more'}
    >
      <span className="hp-learn-more__circle" aria-hidden="true">
        <span className="hp-learn-more__arrow" />
      </span>
      <span className="hp-learn-more__label">{children}</span>
    </button>
  );
}
