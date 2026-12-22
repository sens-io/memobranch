# Feedback and optional adaptive recall

Use the library's recordFeedback(memoryId, expectedRevision, outcome) or the CLI feedback action with the memory ID, helpful or harmful outcome and --expected-revision. Review permission is required. Read the current revision first. A rating updates the ordinary memory's revision and Git history. Concurrent ratings against one revision cannot both commit. Recheck the current record after an uncertain write.

Supply adaptive: true to recall or select --adaptive on the recall command. The default order stays available. The adaptive path requests up to the configured maximum results, filters for eligible records, reorders them and then applies the requested count and existing context budgets. Wiki pages keep their original scores. Search and explain continue to describe baseline retrieval.

Ordinary memories use a smoothed net rating factor between 0.6 and 1.4. The age multiplier falls from 1 toward 0.6. Its half-life in days is 30 times (1 + confidence + log2(1 + helpful ratings)). Age starts at the last helpful rating or the validation date. These are tunable design assumptions in the implementation, not measured relevance improvements. Reads never count as positive ratings. Disabling adaptive recall restores baseline scoring without deleting content or ratings.

## Periodic review reminders

Enable --suggestions on serve to print a JSON notice on startup and on each scheduled or watched maintenance cycle. Counts cover only the first authorized page before expiry processing. If hasMore is true, use the suggestions command with pagination for the remaining items. No IDs, keys or statements are sent to stdout by this notice or exposed on the health endpoint. The service needs read access in addition to maintenance rights. A failed suggestion read interrupts that cycle. Existing expiry and sync policies still apply. The optional second argument to MaintenanceService is a best-effort notice callback. Maintenance does not wait for delivery or retry failed callbacks.
