import { t } from '../../i18n.js';
import { Fragment, isValidElement, memo, useState, type ReactNode } from 'react';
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
import { createMarkdownBatcher, rehypeStreamingTail } from './streaming-markdown.js';
import { remarkOpenCodeFence } from './open-code-fence.js';

const components: Components = {
  a: ({ href, children }) =>
    href && sideBrowserUrl(href) ? (
      <a
        href={href}
        onContextMenu={(event) => {
          event.preventDefault();
          void window.horae
            .browserPage({ action: 'linkMenu', url: href })
            .catch((e) =>
              toast({ title: t('无法打开菜单'), description: String(e), tone: 'error' }),
            );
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
  img: ({ alt }) => <span className="inline-image-reference">{alt || t('图片引用')}</span>,
  table: ChatTable,
  pre: ({ children }) => {
    const child = Array.isArray(children) ? children[0] : children;
    if (!isValidElement(child)) return <pre>{children}</pre>;
    const { className, children: code } = child.props as {
      className?: string;
      children?: ReactNode;
    };
    const language = /language-([\w+#.-]+)/.exec(className ?? '')?.[1];
    return <CodeBlock code={String(code ?? '')} {...(language ? { language } : {})} />;
  },
};

const MarkdownBatch = memo(function MarkdownBatch({ text, live }: { text: string; live: boolean }) {
  return (
    <Markdown
      skipHtml
      remarkPlugins={[remarkGfm, remarkMath, remarkBreaks, ...(live ? [remarkOpenCodeFence] : [])]}
      rehypePlugins={[
        ...(live ? [rehypeStreamingTail] : []),
        [rehypeTableColumns, { streaming: live }],
        [
          rehypeKatex,
          { output: 'mathml', trust: false, maxExpand: 1000, maxSize: 20, throwOnError: false },
        ],
      ]}
      components={components}
    >
      {text}
    </Markdown>
  );
});

/** Keep the same block boundaries at handoff so code folds, table scroll and focus survive. */
export const ChatContent = memo(function ChatContent({
  text,
  id,
  streaming = false,
}: {
  text: string;
  id?: string;
  streaming?: boolean;
}) {
  const [batch] = useState(() => (streaming ? createMarkdownBatcher() : null));
  if (text.length > 131072)
    return (
      <div id={id} className="chat-content chat-prose">
        {text}
      </div>
    );
  const batches = batch ? batch(text) : [text];
  return (
    <div id={id} className="chat-content">
      {batches.map((batch, index) => (
        <Fragment key={index}>
          {index > 0 && '\n'}
          <MarkdownBatch text={batch} live={streaming && index === batches.length - 1} />
        </Fragment>
      ))}
    </div>
  );
});
