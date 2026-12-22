# Feedback and optional adaptive recall

Use the library's recordFeedback(memoryId, expectedRevision, outcome) or the CLI feedback action with the memory ID, helpful or harmful outcome and --expected-revision. Review permission is required. Read the current revision first. A rating updates the ordinary memory's revision and Git history. Concurrent ratings against one revision cannot both commit. Recheck the current record after an uncertain write.

Supply adaptive: true to recall or select --adaptive on the recall command. The default order stays available. The adaptive path requests up to the configured maximum results, filters for eligible records, reorders them and then applies the requested count and existing context budgets. Wiki pages keep their original scores. Search and explain continue to describe baseline retrieval.

Ordinary memories use a smoothed net rating factor between 0.6 and 1.4. The age multiplier falls from 1 toward 0.6. Its half-life in days is 30 times (1 + confidence + log2(1 + helpful ratings)). Age starts at the last explicit rating or the validation date. These are tunable design assumptions in the implementation, not measured relevance improvements. Reads never count as positive ratings. Disabling adaptive recall restores baseline scoring without deleting content or ratings.
