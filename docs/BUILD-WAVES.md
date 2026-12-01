# Build waves (Dec 2026) — shared rules for all agents

Repo: C:\Users\kbarc\ChargeGuard (sandbox /sessions/hopeful-wonderful-mayer/mnt/ChargeGuard), branch `converge-greg-model`.
Read first: `docs/CONVERGE-GREG-MODEL.md`, and the audit `C:\Users\kbarc\OneDrive\Desktop\Converge\Converge_Greg_Model_Audit_Nov30.md`.
Greg's spec text: `C:\Users\kbarc\AppData\Roaming\Claude\local-agent-mode-sessions\24d202a0-ec6d-44b9-b2ea-d25172a20d83\1c2d515a-1f13-4f47-bc56-839558078a46\local_538333e4-3795-450e-bbbf-50e0d23fdc4d\outputs\` (`Output_Tabs_Rules_and_Reasoning.txt`, `Platform_Setup_Questionnaire.txt`); full build guide can be extracted from `...\uploads\Platform_Document_Set.zip` (python-docx) into a temp dir.

## Rules
- Only edit files you OWN (listed in your prompt). Other agents edit other files in the same working tree at the same time. Read anything.
- Each agent writes its own migration file `supabase-<topic>-migration.sql` (idempotent, valid Postgres, RLS like `supabase-greg-model-migration.sql`: org check is `org_id = (select u0.org_id from users u0 where u0.id = auth.uid())` OR org_members grant OR platform owner; there is NO `auth.user_org_id()` function in the live DB). Never edit another agent's migration. App code must degrade gracefully (clear message) if its migration hasn't run.
- Type-check: `node node_modules/typescript/bin/tsc --noEmit -p .` (long timeout). Fix errors in your files; ignore other agents' in-progress errors.
- Harnesses: `node node_modules/typescript/bin/tsc -p scripts/verify/tsconfig.json`, then `cd .verify-dist && node -r ./_alias.js scripts/verify/<name>.js`. Golden data: `C:\Users\kbarc\OneDrive\Desktop\Converge\golden-test-data\` (sandbox /sessions/hopeful-wonderful-mayer/mnt/Converge/golden-test-data). Keep run-scenarios and all other harnesses passing for code you own; add checks for what you build.
- No git commands. No dev server. `npm install <pkg>` is allowed ONLY for the outputs agent.
- UI copy: plain language, no em dashes, never the word "Greg" in on-screen text. Colors: neutrals/navy, brand blue #197FF9 only for actions, green done, amber attention, red errors.
- Be honest in reports: say what is real, what is a placeholder, what you could not verify.
