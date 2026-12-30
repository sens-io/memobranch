# Exchange selected Wiki pages

Use a bundle to share a few approved pages with a Markdown reader and review edits back in the original vault. For a single Obsidian note or an agent transcript, see [note exchange](note-exchange.md).

**Previews and exports contain plaintext.** Check the contents, recipient, download folder and any file sync before confirming. Removing the original, expiring an import or withdrawing access cannot erase a copy. Keep previews out of shared logs. Preview may initialize the local proof key.

## Export and return in the Web console

1. In LLM Wiki, select 1–25 distinct active, approved, compiled pages. Only readable, current public or internal material is eligible, including its supporting pages. Read the proposed files and check the omitted link count. Confirm the ZIP download.
2. Unzip it into a new folder. Keep `index.md` and the original filenames. In each page, edit only the body between the closing YAML delimiter and `<!-- MemoBranch: retained context -->`. Keep the header, footer and final newline intact. Do not add information that needs a stricter classification.
3. Select the **entire set of Markdown files** including the index. Choose **比较回传内容** and review the full before and after text. Saving the edits records evidence and prepares a proposal. It does not approve the edits.
4. Review affected pages, citations, scope, expiry and existing summaries in the regular Wiki preview. Apply explicitly if correct. A declined or failed proposal leaves any already saved evidence in the vault. No model rewrites the edited bodies.

## Local clients

| Operation | Command-line arguments | Library |
| --- | --- | --- |
| Export | `bundle export` with page keys and `--directory` pointing to a new folder outside the vault | `wikiBundleDirectory` with `action: 'export'`, `keys` and `directory` |
| Return | `bundle return` with `--directory` pointing to the edited folder | `wikiBundleDirectory` with `action: 'return'` and `directory` |
| Review and publish | Save the confirmed return JSON outside the bundle. Supply that file to `wiki preview`, then `wiki apply` via `--file` | Inspect `plan` using `wikiPreview` and explicitly accept it with `wikiApply` |

First omit approval. Repeat the identical selection and destination with the preview's `approval` value (`--approval` in the CLI). Export never replaces an existing directory. The folder adapter expects regular files, with no nested folders, symbolic links or unrelated notes. For in-memory exchange use `wikiBundle`, omit `directory` and supply the returned filename-to-text map as `files` on return. Web exchange uses file contents only.

If a base page, its support, vault policy or the selected project's commit changes, export a new copy and reconcile your edits. Changing the reader, destination or edited content requires a new preview. An approver may see additional unrelated records. The proposal checks selected pages, their support and affected dependents without requiring identical unrelated catalogs. A restricted dependent missing newly returned evidence stays out of recall and is marked stale in lint. Review and correct it separately with an authorized account. A return is captured with the combined restrictions of its edited pages. When private dependents refer to each other, inspect the entire correction proposal before approval. Separate notes into different bundles when their audiences differ.

## File format and limits

The exporter follows [Open Knowledge Format 0.3](https://github.com/open-knowledge-format/open-knowledge-format/blob/main/SPEC.md) for the root index, Markdown concepts, provenance and relative links. MemoBranch accepts edits to its own exports in the originating vault. It does not import arbitrary OKF folders. MemoBranch extension fields preserve a proof, keys, revisions, conditions, uncertainty and classification. Sources carry identifiers and checksums. The exporter does not append raw evidence files or their storage locations. The page body itself may contain identifying text.

Generated navigation includes only selected pages. A local link inside the body must already refer to a selected, linked page. Include its target or review a correction separately. Use a fenced code block for indented code at the start. Close fences and comments. Return preview checks the 100,000 character page limit including generated citations and navigation before saving any evidence. If planning later fails after capture, retain the evidence ID in the error response. Retrying identical edits against the same base reuses their saved evidence. Use UTF-8 and at most 2,000,000 bytes for the Markdown files together. CRLF line endings are normalized. Vault evidence and transport limits can further restrict a return.

## 中文操作说明

在 Web 的 LLM Wiki 中选择 1 至 25 个已批准且仍然有效的公开或内部页面。预览全文和省略的关联页，确认后下载 ZIP。**预览和下载文件都有明文，撤回原文不会删除副本。**

解压后只改正文，首行代码请使用围栏代码块，确认已闭合，保留目录、文件名、页头、页尾和最后的换行。回到原资料库，选中包含 `index.md` 的全部 Markdown 文件，点击「比较回传内容」。核对原文与改文后，选择「保存证据并生成提案」。这时证据已保存，正式页面还没改。继续查看受影响的页面、来源和适用条件，确认后单独批准。若原文、依赖或绑定的项目提交已变，请重新导出并人工合并修改。
