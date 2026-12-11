YOUR TASK: build account settings, developer keys and referrals.

READ: docs/build/phase4/pages-common.md (binding), docs/ARCHITECTURE.md §6.4 (API keys) and §7, docs/INTERFACES.md §1, docs/build/phase2/e2.md (referral statistics), and the source of src/lib/auth (profile.ts updateProfile/getProfile, api-keys.ts, flows.ts updatePassword/deleteAccount, actions in src/app/(auth)/actions.ts), src/lib/email (preferences and unsubscribe), src/lib/limits (allowances), src/lib/referrals/stats.ts.

YOUR FILES
- src/app/(app)/settings/** (profile: name, what you create and for whom, focus, time zone; notifications: email categories; security: change password (current password required), sign out; developer keys: create with scopes read/write/research, label, shown once with copy, list with last used, revoke; an "extension key" shortcut that creates a key with the scopes the extension needs; usage: today's allowances; delete account with the exact consequences stated and the password check)
- src/app/(app)/referrals/** (the invite link with copy, visits, sign-ups, verified referrals, bonus earned and the cap, explained plainly)
- src/components/settings/**
- tests/e2e/settings.spec.ts
