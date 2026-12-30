# Maintenance and saved questions · 维护待办与常用问题

A new document is evidence to inspect. It never approves a fact or replaces an answer by itself.

## Review a change

1. Bind the [Git project](project-memory.md). Open **维护待办** in the local workbench. Refresh after switching branches. No scheduler, checkout, network fetch or model is needed to read the list.
2. Each group lists the changed source, directly and indirectly affected memory records and pages, and active subscriptions. Git compares committed files. Named file, web and external URN sources use the newest locally recorded version within the same scope and sensitivity. These suggestions do not prove a statement false.
3. For a missing file, verify the name or restore it. For an unimported version, [sync](source-sync.md) first. Compare the two authorized copies. Open either original when the bounded difference view omits long lines.
4. Prepare a Wiki draft now or place it in [compilation jobs](wiki-jobs.md) for an explicit start. A checkout change invalidates queued maintenance work. A draft requires separate review. You can [test its effects](project-checks.md) before applying it. Ordinary facts still use their own [version review](project-memory.md).
5. Defer or dismiss the reviewed change for yourself. A different affected set or new source version needs a fresh decision. Retry restores a deferred or dismissed reminder. These actions do not mark the underlying information current.

When a change affects more than one file that is still supported by individual approved paragraphs, check the additional sources before starting. The Web view and the group's `additional` list show their paths and evidence IDs. This includes dependencies through other summaries. For example, the host guide can refer to an older network summary. If only a paragraph of the network guide still matches, also check the current network guide before preparing the new draft. If a required file has no current evidence, the group lists its path in `awaiting`. Sync those files first. Preparing or queuing this group passes the listed current texts together. Identical pending source sets reuse one job. Retrying a cancelled or failed item returns an existing active job if it already covers the same inputs for that actor and project revision. The job number and status appear after retry, even from a filtered list. A worker stopping after cancellation or one that already exited cannot take a retry. Unrelated partial references cannot support a new claim.

## Maintain an answer

File and approve a Wiki query or comparison. In its document details choose **订阅此问题**. The list includes the last approved page, question, citation revisions, unresolved issues and conflicts. A pause removes the question from reminders. Resume it or remove the subscription without deleting the page.

After the dependencies change, first approve updated support. If the current summaries cover only a paragraph, use the source group to review the full document before refreshing the answer. **生成新答案草稿** runs a new query. It must cite current support for every affected group. Approval creates a separate answer page. Repeated drafts compete for the same next page. An earlier draft can still win until one is approved. The subscription follows its approved revision and the previous page stays available for inspection. Revoking that page never restores an older answer. Unavailable pages expose only an opaque removal handle. Review generated analysis as such, never as new raw evidence.

## Interfaces

Use `MemoryVault.projectImpact`, POST `/api/inbox` or the CLI's `inbox list` and `inbox --file` with an action document. The SDK exports the strict `impactAction` schema. Values in angle brackets below stand for fields from the current list.

| Action | Required fields beyond `action` |
| --- | --- |
| `list` | None |
| `diff` | Group `id` and `version`, one old evidence ID as `source` |
| `prepare`, `enqueue`, `dismiss`, `retry` | Group `id` and `version`, `confirm: true` |
| `defer` | Same plus `hours` from 1 through 720 |
| `watch` | Approved `pageId` and `revision`, `confirm: true` |
| `refresh`, `remove` | Subscription `id` and `version`, `confirm: true` |
| `pause` | Same plus boolean `paused` |

```json
{"action":"diff","id":"<group id>","version":"<group version>","source":"<old evidence id>"}
```

Reading and comparing require read permission. Other operations also require write permission. Review is a separate permission. Maintenance uses public and internal authorized records only. Preferences, job state and subscriptions require `AMEM_MASTER_KEY`. The inbox stores encrypted references in `.amem/project-inbox` outside Git for this local actor, project and access selection. It holds at most 100 subscriptions and 500 decisions per inbox. It does not subscribe other users.

## 中文操作

在「版本核对」确认项目后打开「维护待办」。同一来源的变化会列出普通记忆、Wiki 页面和常用问题。对比需要两份已导入证据。Git 只看已提交文件，外部资料只按本机记录时间比较，不会自动拉取。延期、驳回、恢复处理只改变自己的提醒。审核普通记忆仍在「版本核对」中进行。

多个文件共同支持一条记录，且旧版本只有个别段落仍然适用时，待办会列出需要同时核对的最新全文。如果主机指南引用了网络配置摘要，而该摘要只核对过旧版网络配置的一个段落，待办也会列出需要复核的网络配置全文。请先导入缺失的最新版本，再确认生成草稿或加入队列。重试已取消或失败的任务时，如果同一操作者在该项目版本下已有相同来源和访问范围的任务，会显示已有任务的编号和状态。正在取消或执行进程已退出的任务不会被复用。无关的旧段落不会作为新结论的依据。

在已批准的问答或比较页里选择「订阅此问题」。依据变化后，先批准新资料对应的知识页，再生成新答案草稿。可在批准前运行「记忆测试」。加入队列、启动编译、批准应用是独立操作。暂停或取消订阅会保留旧答案，撤回后不可再从维护列表读取正文。
