import { renderMarkdown } from "@/lib/format";

/**
 * The model's reply. The only place in the app that inserts HTML: renderMarkdown escapes the text
 * before it adds any markup, and links only to known sites. Nothing else may use dangerouslySetInnerHTML.
 */
export function Markdown({ text }: { text: string }) {
  return (
    <div
      className="[&_a]:underline [&_blockquote]:mb-2 [&_blockquote]:border-l-2 [&_blockquote]:border-hair [&_blockquote]:pl-3 [&_blockquote]:text-ink-2 [&_code]:rounded [&_code]:bg-well [&_code]:px-1 [&_code]:font-mono [&_code]:text-[13px] [&_h4]:mb-1 [&_h4]:text-[15px] [&_h4]:font-medium [&_hr]:my-3 [&_hr]:border-hair [&_li+li]:mt-1 [&_ol]:mb-2 [&_ol]:list-decimal [&_ol]:pl-5 [&_p]:mb-2 [&_pre]:mb-2 [&_pre]:overflow-x-auto [&_pre]:rounded-lg [&_pre]:border [&_pre]:border-hair [&_pre]:bg-ground [&_pre]:px-3 [&_pre]:py-2 [&_pre_code]:bg-transparent [&_pre_code]:p-0 [&_pre_code]:text-xs [&_strong]:font-semibold [&_ul]:mb-2 [&_ul]:list-disc [&_ul]:pl-5 [&>:first-child]:mt-0 [&>:last-child]:mb-0 [&_.link-blocked]:decoration-dotted [&_.link-domain]:text-xs [&_.link-domain]:text-ink-2"
      dangerouslySetInnerHTML={{ __html: renderMarkdown(text) }}
    />
  );
}
