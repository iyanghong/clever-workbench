import { useEffect, useMemo, useRef, type ReactNode } from 'react';
import { common, createLowlight } from 'lowlight';

const highlighter = createLowlight(common);
const aliases: Record<string, string> = {
  js: 'javascript',
  ts: 'typescript',
  py: 'python',
  sh: 'bash',
  yml: 'yaml',
  html: 'xml',
  htm: 'xml',
  rb: 'ruby',
  cs: 'csharp',
};
function highlight(text: string, ext: string) {
  const language = aliases[ext] ?? ext;
  if (!highlighter.registered(language) || text.length > 120000) return text;
  try {
    const tree = highlighter.highlight(language, text);
    function render(nodes: typeof tree.children): ReactNode {
      return nodes.map((n, index) =>
        n.type === 'text' ? (
          n.value
        ) : n.type === 'element' ? (
          <span
            key={index}
            className={
              Array.isArray(n.properties.className) ? n.properties.className.join(' ') : undefined
            }
          >
            {render(n.children as typeof tree.children)}
          </span>
        ) : null,
      );
    }
    return render(tree.children);
  } catch {
    return text;
  }
}
export function TextEditor({
  extension,
  value,
  onChange,
  readOnly,
  line,
  flushRef,
}: {
  extension: string;
  value: string;
  onChange: (value: string) => void;
  readOnly: boolean;
  line?: number;
  flushRef: React.MutableRefObject<() => void>;
}) {
  const mirror = useRef<HTMLPreElement>(null),
    numbers = useRef<HTMLPreElement>(null),
    input = useRef<HTMLTextAreaElement>(null),
    composing = useRef(false);
  const content = useMemo(() => highlight(value, extension), [extension, value]);
  const count = value.split('\n').length;
  flushRef.current = () => {
    if (composing.current) throw Error('中文输入尚未完成，请先确认候选词。');
  };
  useEffect(() => {
    if (input.current && line) input.current.scrollTop = Math.max(0, line - 2) * 22;
  }, [line]);
  return (
    <div className="kb-code">
      <pre ref={numbers} aria-hidden="true">
        {count <= 50000 ? Array.from({ length: count }, (_, i) => i + 1).join('\n') : ''}
      </pre>
      <div>
        <pre aria-hidden="true" ref={mirror}>
          {content}
          {'\n'}
        </pre>
        <textarea
          value={value}
          ref={input}
          readOnly={readOnly}
          aria-label="纯文本内容"
          spellCheck={false}
          wrap="off"
          onCompositionStart={() => (composing.current = true)}
          onCompositionEnd={() => (composing.current = false)}
          onChange={(e) => onChange(e.target.value)}
          onScroll={(e) => {
            if (numbers.current) numbers.current.scrollTop = e.currentTarget.scrollTop;
            mirror.current?.scrollTo(e.currentTarget.scrollLeft, e.currentTarget.scrollTop);
          }}
        />
      </div>
    </div>
  );
}
