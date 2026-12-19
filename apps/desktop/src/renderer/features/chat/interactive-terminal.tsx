import { locale, t } from '../../i18n.js';
import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { useEffect, useRef, useState } from 'react';
import { connectTerminal, type TerminalNotice } from './terminal-connection.js';

export default function InteractiveTerminal({
  taskId,
  active,
}: {
  taskId: string;
  active: boolean;
}) {
  const container = useRef<HTMLDivElement>(null);
  const terminal = useRef<Terminal | null>(null);
  const [notice, setNotice] = useState<TerminalNotice | null>(null);
  const [attempt, setAttempt] = useState(0);
  const language = locale();
  useEffect(() => {
    Terminal.strings.promptLabel = t('终端输入');
    Terminal.strings.tooMuchOutput = t('输出内容过多，请浏览终端历史。');
    terminal.current?.textarea?.setAttribute('aria-label', Terminal.strings.promptLabel);
  }, [language]);

  useEffect(() => {
    const element = container.current;
    if (!element) return;
    const style = getComputedStyle(element);
    const shell = new Terminal({
      cursorStyle: 'bar',
      cursorBlink: true,
      fontFamily: style.getPropertyValue('--font-mono').trim(),
      lineHeight: 1.2,
      minimumContrastRatio: 4.5,
      screenReaderMode: true,
    });
    const fitter = new FitAddon();
    shell.loadAddon(fitter);
    const fit = () => {
      if (!element.clientWidth || !element.clientHeight) return;
      const size = fitter.proposeDimensions();
      if (size) shell.resize(Math.min(500, size.cols), Math.min(300, size.rows));
    };
    const applyAppearance = () => {
      shell.options.fontSize = parseFloat(style.getPropertyValue('--app-code-size')) || 13;
      shell.options.theme = {
        background: style.backgroundColor,
        foreground: style.color,
        cursor: style.color,
        selectionBackground: style.getPropertyValue('--accent-soft').trim(),
      };
      fit();
    };
    applyAppearance();
    // xterm creates its cursor, font and ANSI palette styles during open.
    // Authorize only these local styles before attaching the terminal to the document.
    const staging = document.createElement('div');
    shell.open(staging);
    const nonce = document.querySelector<HTMLMetaElement>(
      'meta[name="horae-terminal-style"]',
    )?.nonce;
    for (const sheet of staging.querySelectorAll('style')) sheet.nonce = nonce ?? '';
    element.append(...staging.childNodes);
    fit();
    terminal.current = shell;
    // Ctrl+C copies a selection and otherwise interrupts the shell.
    shell.attachCustomKeyEventHandler((event) => {
      if (event.defaultPrevented) return false;
      const copy = (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'c';
      return !(copy && shell.hasSelection());
    });
    const disconnect = connectTerminal(taskId, shell, setNotice);
    const bounds = new ResizeObserver(fit);
    bounds.observe(element);
    const appearance = new MutationObserver(applyAppearance);
    appearance.observe(document.documentElement, {
      attributes: true,
      attributeFilter: [
        'style',
        'data-color-scheme',
        'data-appearance',
        'data-prism-light',
        'data-prism-dark',
      ],
    });
    return () => {
      disconnect();
      bounds.disconnect();
      appearance.disconnect();
      terminal.current = null;
      shell.dispose();
    };
  }, [taskId, attempt]);

  useEffect(() => {
    if (active) terminal.current?.focus();
  }, [active, taskId, attempt]);

  return (
    <>
      <div className="terminal-viewport" ref={container} />
      {notice && (
        <div className="terminal-notice">
          <span role="status">{notice.message}</span>
          {notice.stopped && (
            <button
              type="button"
              className="text-button"
              onClick={() => {
                setNotice(null);
                setAttempt((n) => n + 1);
              }}
            >
              {t('重新打开终端')}
            </button>
          )}
        </div>
      )}
    </>
  );
}
