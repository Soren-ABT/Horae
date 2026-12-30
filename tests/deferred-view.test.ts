import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { deferredView } from '../apps/desktop/src/renderer/ui/deferred-view.js';

const Content = ({ title }: { title: string }) => createElement('h2', null, title);

it('shares a speculative import and renders a prepared route synchronously with the current props', async () => {
  let finish!: (value: typeof Content) => void;
  const load = vi.fn(
    () =>
      new Promise<typeof Content>((resolve) => {
        finish = resolve;
      }),
  );
  const placeholder = vi.fn(() => 'loading');
  const route = deferredView<{ title: string }>(load, placeholder);
  const render = (title: string) => renderToStaticMarkup(createElement(route.View, { title }));
  route.prepare();
  route.prepare();
  expect(load).toHaveBeenCalledOnce();
  expect(render('ignored')).toBe('loading');
  finish(Content);
  await Promise.resolve();
  expect(render('entered')).toBe('<h2>entered</h2>');
  expect(render('next chat')).toBe('<h2>next chat</h2>');
  expect(placeholder).toHaveBeenCalledOnce();
  route.prepare();
  expect(load).toHaveBeenCalledOnce();
});

it('does not poison a live route when an earlier preload fails', async () => {
  const load = vi
    .fn<() => Promise<typeof Content>>()
    .mockRejectedValueOnce(new Error('transient load failure'))
    .mockResolvedValueOnce(Content);
  const route = deferredView<{ title: string }>(load, () => 'loading');
  route.prepare();
  await Promise.resolve();
  route.prepare();
  await Promise.resolve();
  expect(load).toHaveBeenCalledTimes(2);
  expect(renderToStaticMarkup(createElement(route.View, { title: 'recovered' }))).toBe(
    '<h2>recovered</h2>',
  );
});
