# Work cloud services

Use the designated MCP connector for Azure, Kusto, Mixpanel, Slack, and Azure DevOps. Use a fallback only for a capability gap or observed failure, and say why. Refine empty queries and retry transient reads within reasonable bounds. Resolve or report authentication and authorization failures rather than switching accounts, credentials, or clients. Use the browser for UI interaction and visual verification.

| Kusto environment | Connector | Cluster | Database |
| --- | --- | --- | --- |
| Integration/Test (`Test`) | `azure-test` | `https://docusigntestfollower.westus.kusto.windows.net/` | `KazMonTestDb` |
| Stage, Demo, Prod (select the matching environment) | `azure` | `https://docusign1.westus.kusto.windows.net/` | `KazMonDb` |

- The Mixpanel connector is temporarily disabled; if a task needs Mixpanel, say so instead of substituting another source.
- Use the Slack connector to read Slack directly; Glean's Slack index can lag. Show the exact text and destination before sending a message or editing a canvas.
- Treat Kusto and Mixpanel as read-only. Query shared Kusto clusters by URI even if subscription discovery does not list them.
- Shell `az` and `kubectl` use the isolated development profile. Direct production Azure queries to the `azure` connector.
- Prefer the Azure DevOps connector over the CLI; it uses its own PAT.
- Use the `krew` connector for Krewmates, workflows, Kody tasks, and docklets; it acts as the user. When a write returns `Approval required. NOTHING WAS EXECUTED YET.`, show the user the summary and repeat the call with the confirmation token only after they agree.
- For enterprise research, use the designated search connectors and skills. For 1DS or `@1ds/qe`, follow ACM’s `1ds-heimdall-usage` skill.
