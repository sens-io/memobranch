# Obsidian and Agent memory exchange

These local operations use a two-step review. Run the same action first without approval. Review the full content, destination, classification and revision. Repeating it with the returned approval value authorizes this exact selection. Keep previews private. The local proof key may be initialized during preview.

## Obsidian

The obsidian export action takes a Wiki page key and --file pointing to a new Markdown file outside the memory vault. The library equivalent is obsidianNote(vault, { action: 'export', key, file }). Add the approval field after review. Existing files are never overwritten. The destination filesystem must support hard links for atomic publication. Paths with leading or trailing whitespace are rejected. If cleanupRequired contains a path, export succeeded but the temporary hard link still needs removal. Verify it points to the published file before removing it. Only public or internal compiled pages are eligible. Exported files are independent plaintext copies. Choose a trusted directory and check Obsidian sync settings first. Revocation cannot recall an exported copy.

Edit the note in Obsidian, retaining the first comment line. Generated evidence and related-page lists stay in MemoBranch. Use the return action with the same page key and file to review the full before and after text. The diff can be abbreviated. Leading and trailing whitespace and Windows line endings are normalized. A changed Wiki version requires a fresh export and manual reconciliation.

Confirming return captures the edited text as correction evidence under the original classification and invokes the configured Wiki model. Only include information appropriate for that classification. Evidence persists if planning fails. Review the returned plan and use the existing Wiki preview and apply operations separately. There is no automatic approval or background note overwrite.

## Agent migration

The migrate-agent action takes --file, optional --scope and --sensitivity and, after review, --approval. The library equivalent is migrateAgentFile(vault, { file, scope, sensitivity, approval }). Defaults are user and internal. Review sensitive conversations locally and select a suitable encrypted classification before saving.

Supported files include AGENTS.md, MEMORY.md, other Markdown, JSON arrays of role/content objects, a JSON object containing just messages, and JSONL with one such message per line. Supported roles are user, assistant, system, developer and tool. Only text content is accepted. Up to 10,000 messages and 1 MB per file, subject to vault limits. Each file becomes a single evidence record with a local file URI. Capture trims outer whitespace and preserves message order. No model, candidate creation or promotion runs. Retry the same selection to reuse identical evidence.

For a reviewed set of linked Wiki pages, see [Exchange selected Wiki pages](wiki-bundle.md).
