import { isValidElement, memo, type ReactNode } from 'react';
import Markdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkBreaks from 'remark-breaks';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import { sideBrowserUrl } from '../../../../../../packages/contracts/src/side-browser.js';
import { openBrowserLink } from '../../use-browser-workspace.js';
import { toast } from '../../ui/toast.js';
import { CodeBlock } from './code-block.js';
import { ChatTable } from './chat-table.js';
import { rehypeTableColumns } from './chat-table-columns.js';

const components: Components = {
  a: ({ href, children }) =>
    href && sideBrowserUrl(href) ? (
      <a
        href={href}
        onContextMenu={(event) => {
          event.preventDefault();
          void window.horae
            .browserPage({ action: 'linkMenu', url: href })
            .catch((e) => toast({ title: '无法打开菜单', description: String(e), tone: 'error' }));
        }}
        onClick={(event) => {
          event.preventDefault();
          void openBrowserLink(href);
        }}
      >
        {children}
      </a>
    ) : (
      <span>{children}</span>
    ),
  img: ({ alt }) => <span className="inline-image-reference">{alt || '图片引用'}</span>,
  table: ChatTable,
  pre: ({ children }) => {
    const child = Array.isArray(children) ? children[0] : children;
    if (!isValidElement(child)) return <pre>{children}</pre>;
    const { className, children: code } = child.props as {
      className?: string;
      children?: ReactNode;
    };
    const language = /language-([\w-]+)/.exec(className ?? '')?.[1];
    return <CodeBlock code={String(code ?? '')} {...(language ? { language } : {})} />;
  },
};

/** Stable renderers keep selections, focus and horizontal offsets during incremental replies. */
export const ChatContent = memo(function ChatContent({ text, id }: { text: string; id?: string }) {
  if (text.length > 131072)
    return (
      <pre id={id} className="chat-content chat-prose">
        {text}
      </pre>
    );
  return (
    <div id={id} className="chat-content">
      <Markdown
        skipHtml
        remarkPlugins={[remarkGfm, remarkMath, remarkBreaks]}
        rehypePlugins={[
          rehypeTableColumns,
          [
            rehypeKatex,
            { output: 'mathml', trust: false, maxExpand: 1000, maxSize: 20, throwOnError: false },
          ],
        ]}
        components={components}
      >
        {text}
      </Markdown>
    </div>
  );
});
