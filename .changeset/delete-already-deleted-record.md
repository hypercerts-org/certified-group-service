---
'group-service': patch
---

Deleting a record that is already gone now succeeds for members instead of failing with 403.

**Affects:** End users, Client app developers

A missing record has no author entry in CGS, so the delete counted as deleting someone else's record, which needs admin. A member's retry or double click was therefore refused. When a member deletes a record they did not write, CGS now asks the group's PDS whether it still exists. If it is gone, the delete succeeds without changing anything, as it does at the PDS, and the audit entry is `deleteOwnRecord` with `alreadyDeleted: true`. If it exists, deleting it still needs admin. Non-members, and API keys without the collection's `delete` scope, are refused before the lookup. Admins' deletes are unchanged.

Apps that read a record back after a 403 to tell "already deleted" from "not allowed" no longer need to.
