# Impact analysis and history

Open Wiki in the local console, choose a center page and select 查看图谱. The left column lists supporting pages. The right column lists potential downstream effects of changing the center. Click a node to refocus. Each hop follows a link or a revision dependency. A page in a cycle can appear on both sides. Expand the edge list for exact directions and changed dependency revisions. An impact calls for review, not automatic invalidation.

The time slider selects an authorized version among the last 50 first-parent Git changes to the center page by exact commit. The local date field resolves a committer time using the existing dated snapshot reader. Historical results show only the requested page and its authorized support at that time. Return to the current view for incoming impact. A commit date does not establish when a fact was true. Revoked, inaccessible or expired support can prevent historical inspection.

The library exposes vault.wikiGraph with key and optionally at or commit. The CLI impact action accepts a key and optional --at. The graph excludes sensitive and secret documents. Current graphs reject results over 500 pages or 2,000 edges. Historical snapshots retain their 50-page bound. No model is called and no knowledge is modified.
