Use "the app threw an error" to diagnose CRX errors in the affected environment. Diagnosis alone stays read-only.

Identify the environment from the request, URL and deployment evidence. For staging or local errors inspect only the corresponding logs and revision, report missing evidence and stop. If uncertain, clarify the environment before any remote checks. Use the production steps below only for confirmed production incidents within scope.

Steps:
1. If Sentry MCP tools are available, search for unresolved issues in the last 7 days for the CRX Manager project
2. Check the last production deploys succeeded: `gh api "repos/croprxsolutions/CRX_Manager_V1.0/deployments?environment=Production%20%E2%80%93%20crx-manager-v1-0&per_page=3"`, then `.../deployments/<id>/statuses` (Vercel runtime logs need the Vercel dashboard; the connector is disconnected)
3. If Supabase MCP tools are available, check postgres and edge-function logs for errors

For each error found:
- Explain what it means in plain English (Mason has no coding experience)
- Identify the likely source file and line
- Suggest a specific fix
- Rate severity: LOW (cosmetic), MEDIUM (feature broken), HIGH (data at risk), CRITICAL (app down)

If no MCP tools are available, fall back to checking:
- `git log --oneline -10` for recent changes that might have introduced bugs
- Existing build, test and CI results for that revision. Report missing evidence. Only run a build or tests within a separately authorized task.

Present findings sorted by severity (CRITICAL first).

If a rollback looks appropriate, explain the recommendation. Only start the rollback workflow with separate authorization and all applicable approvals.
