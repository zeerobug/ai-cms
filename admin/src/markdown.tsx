import { useEffect, useId, useRef, useState, type KeyboardEvent, type RefObject } from "react";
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

/** How long typing must pause before the live preview re-renders. */
const LIVE_DELAY_MS = 150;

/**
 * Markdown editor: a toolbar, a preview and a character count around a plain textarea,
 * so forms read it by `name` and `form.reset()` works as usual. Don't wrap it in a <label>.
 * Prompts use the default Preview/Edit toggle and `MAX_PROMPT_LENGTH`. With `live`, the preview sits
 * next to the textarea and follows the typing (article bodies). Code that changes the textarea's value
 * itself should dispatch an `input` event so the count and preview follow.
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
  maxLength = MAX_PROMPT_LENGTH,
  live = false,
  inputRef,
  className,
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
  /** 0 = no limit. */
  maxLength?: number;
  /** Show a side-by-side preview that updates while typing, instead of the Preview/Edit toggle. */
  live?: boolean;
  /** Also receives the textarea, e.g. to insert text at the cursor. */
  inputRef?: RefObject<HTMLTextAreaElement | null>;
  /** Class of the textarea. */
  className?: string;
}) {
  const id = useId();
  const ref = useRef<HTMLTextAreaElement>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [length, setLength] = useState(defaultValue.length);
  // Live mode: the rendered body, and whether the preview pane is shown.
  const [liveHtml, setLiveHtml] = useState<string | null>(null);
  const [showLive, setShowLive] = useState(true);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const renders = useRef(0);

  const renderLive = () => {
    clearTimeout(timer.current);
    timer.current = setTimeout(async () => {
      const n = ++renders.current;
      const html = await toHtml(ref.current?.value ?? "");
      if (n === renders.current) setLiveHtml(html); // drop renders that finished out of order
    }, LIVE_DELAY_MS);
  };

  useEffect(() => {
    if (live && showLive) renderLive();
    return () => clearTimeout(timer.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live, showLive]);

  useEffect(() => {
    const form = ref.current?.form;
    const reset = () => {
      setPreview(null);
      setLength(defaultValue.length);
      // The form resets its fields after this event: render once they hold their default values.
      if (live) setTimeout(renderLive);
    };
    form?.addEventListener("reset", reset);
    return () => form?.removeEventListener("reset", reset);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [defaultValue, live]);

  const setRefs = (el: HTMLTextAreaElement | null) => {
    ref.current = el;
    if (inputRef) inputRef.current = el;
  };

  const changed = () => {
    const value = ref.current!.value;
    setLength(value.length);
    onChange?.(value);
    if (live && showLive) renderLive();
  };

  const apply = (before: string, after: string, perLine: boolean) => {
    const el = ref.current!;
    let { selectionStart: start, selectionEnd: end } = el;
    if (perLine) start = el.value.lastIndexOf("\n", start - 1) + 1;
    const selected = el.value.slice(start, end);
    const text = perLine ? selected.split("\n").map((l) => before + l).join("\n") : before + selected + after;
    if (maxLength && el.value.length - selected.length + text.length > maxLength) return;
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

  const textarea = (
    <textarea
      ref={setRefs}
      id={id}
      name={name}
      rows={rows}
      className={className}
      defaultValue={defaultValue}
      placeholder={placeholder}
      required={required}
      minLength={required ? 3 : undefined}
      maxLength={maxLength || undefined}
      hidden={preview !== null}
      onInput={changed}
      onKeyDown={onKeyDown}
      // A hidden field can't show why it's invalid: go back to editing.
      onInvalid={() => setPreview(null)}
    />
  );

  return (
    <div className={live ? "md-field md-live" : "md-field"}>
      <label htmlFor={id}>{label}</label>
      <div className="md-bar">
        {TOOLS.map(([text, title, before, after, perLine]) => (
          <button key={title} type="button" className="sm sec" title={title} aria-label={title} disabled={preview !== null} onClick={() => apply(before, after, perLine)}>
            {text}
          </button>
        ))}
        <span className="flex-1" />
        {live ? (
          <button type="button" className="sm sec" aria-pressed={showLive} onClick={() => setShowLive(!showLive)}>
            {showLive ? "Hide preview" : "Show preview"}
          </button>
        ) : (
          <button type="button" className="sm sec" aria-pressed={preview !== null} onClick={() => (preview === null ? showPreview() : setPreview(null))}>
            {preview === null ? "Preview" : "Edit"}
          </button>
        )}
      </div>
      {/* One wrapper either way, so hiding the live preview never remounts (and empties) the textarea. */}
      <div className={live && showLive ? "md-split" : undefined}>
        {textarea}
        {live && showLive && (
          <div className="md-preview" aria-label="Preview" dangerouslySetInnerHTML={{ __html: liveHtml || '<p class="muted">The preview appears here as you type.</p>' }} />
        )}
      </div>
      {preview !== null && <div className="md-preview" dangerouslySetInnerHTML={{ __html: preview || "<p>Nothing to preview.</p>" }} />}
      <div className="md-count">
        Markdown · {length.toLocaleString()}
        {maxLength ? ` / ${maxLength.toLocaleString()}` : " characters"}
      </div>
    </div>
  );
}
