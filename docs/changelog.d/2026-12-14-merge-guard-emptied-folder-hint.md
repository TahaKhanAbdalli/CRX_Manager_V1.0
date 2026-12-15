## 2026-12-14 - Merge guard says when it could not search other worktrees

When the session's own folder is emptied or is no longer a git checkout, the merge guard can only look in that one folder for a Sol review. It now says so beside the "no Sol review was found" refusal and explains how to check the folder, instead of sending the agent to run a new review. What counts as a valid review is unchanged.
