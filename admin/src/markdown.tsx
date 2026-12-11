import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { MAX_PROMPT_LENGTH } from "../../src/ai/limits";

/** Renders with the same safe, escaping renderer as articles; loaded on the first preview. */
async function toHtml(markdown: string) {
  const { markdownToBlocks, renderBlocks } = await import("../../src/content/blocks");
  return renderBlocks(markdownToBlocks(markdown));
}

/** [button, name, text before the selection or at each line start, text after, per line?] */
const TOOLS: [string, string, string, string, boolean][] = [
  ["B", "Bold", "**", "**", false],
  ["I", "Italic", "*", "*", false],
  ["H", "Heading", "## ", "", true],
  ["• List", "Bulleted list", "- ", "", true],
  ["1. List", "Numbered list", "1. ", "", true],
  ["Link", "Link", "[", "](https://)", false],
  ["Code", "Code", "`", "`", false],
];

/**
 * Markdown editor for prompts: a toolbar, a preview and a character count around a plain textarea,
 * so forms read it by `name` and `form.reset()` works as usual. Don't wrap it in a <label>.
 */
export function MarkdownField({
  label,
  name,
  defaultValue = "",
  placeholder,
  required = false,
  rows = 8,
  onChange,
  onSubmit,
}: {
  label: React.ReactNode;
  name?: string;
  defaultValue?: string;
  placeholder?: string;
  required?: boolean;
  rows?: number;
  onChange?: (value: string) => void;
  /** Ctrl/Cmd+Enter. Without it, the surrounding form is submitted. */
  onSubmit?: () => void;
}) {
  const id = useId();
  const ref = useRef<HTMLTextAreaElement>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [length, setLength] = useState(defaultValue.length);

  useEffect(() => {
    const form = ref.current?.form;
    const reset = () => {
      setPreview(null);
      setLength(defaultValue.length);
    };
    form?.addEventListener("reset", reset);
    return () => form?.removeEventListener("reset", reset);
  }, [defaultValue]);

  const changed = () => {
    const value = ref.current!.value;
    setLength(value.length);
    onChange?.(value);
  };

  const apply = (before: string, after: string, perLine: boolean) => {
    const el = ref.current!;
    let { selectionStart: start, selectionEnd: end } = el;
    if (perLine) start = el.value.lastIndexOf("\n", start - 1) + 1;
    const selected = el.value.slice(start, end);
    const text = perLine ? selected.split("\n").map((l) => before + l).join("\n") : before + selected + after;
    if (el.value.length - selected.length + text.length > MAX_PROMPT_LENGTH) return;
    el.setRangeText(text, start, end, "end");
    // Leave the cursor inside the marks when nothing was selected.
    if (!perLine && !selected) el.setSelectionRange(start + before.length, start + before.length);
    el.focus();
    changed();
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (!(e.ctrlKey || e.metaKey)) return;
    const tool = e.key === "b" ? TOOLS[0] : e.key === "i" ? TOOLS[1] : null;
    if (tool) apply(tool[2], tool[3], tool[4]);
    else if (e.key === "Enter") onSubmit ? onSubmit() : e.currentTarget.form?.requestSubmit();
    else return;
    e.preventDefault();
  };

  const showPreview = async () => setPreview(await toHtml(ref.current!.value));

  return (
    <div className="md-field">
      <label htmlFor={id}>{label}</label>
      <div className="md-bar">
        {TOOLS.map(([text, title, before, after, perLine]) => (
          <button key={title} type="button" className="sm sec" title={title} aria-label={title} disabled={preview !== null} onClick={() => apply(before, after, perLine)}>
            {text}
          </button>
        ))}
        <span className="flex-1" />
        <button type="button" className="sm sec" aria-pressed={preview !== null} onClick={() => (preview === null ? showPreview() : setPreview(null))}>
          {preview === null ? "Preview" : "Edit"}
        </button>
      </div>
      <textarea
        ref={ref}
        id={id}
        name={name}
        rows={rows}
        defaultValue={defaultValue}
        placeholder={placeholder}
        required={required}
        minLength={required ? 3 : undefined}
        maxLength={MAX_PROMPT_LENGTH}
        hidden={preview !== null}
        onInput={changed}
        onKeyDown={onKeyDown}
        // A hidden field can't show why it's invalid: go back to editing.
        onInvalid={() => setPreview(null)}
      />
      {preview !== null && <div className="md-preview" dangerouslySetInnerHTML={{ __html: preview || "<p>Nothing to preview.</p>" }} />}
      <div className="md-count">
        Markdown · {length.toLocaleString()} / {MAX_PROMPT_LENGTH.toLocaleString()}
      </div>
    </div>
  );
}
