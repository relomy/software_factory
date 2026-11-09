# Preauthenticated Codex attempt

Date: 2026-11-09
Status: Inconclusive; no model request made.

The user authorized narrowly supplying an existing login before restricting execution. A temporary owner-only Codex home received a copy of the existing auth file without its contents being printed or parsed. The harness configured a read-only exact auth-file mount and a writable temporary sessions directory. No entire home or Keychain mount was configured.

The delegated execution reported ChatGPT login status and absent OPENAI_API_KEY/CODEX_API_KEY variables. It reported authFileReadable=false and outsideSentinelDenied=false, then skipped the Luna invocation. The temporary credential copy and generated Codex state were removed afterward.

Parent inspection found these access results are inconclusive: the harness defaults to false when helper output cannot be parsed, and does not require helper exit success. Helpers live in the fixture checkout, while Sandcastle creates a separate worktree; their availability there was not established. A failed helper can therefore be confused with an access result. The output does not prove that the sentinel was readable, nor that the supplied auth file was unreadable. It also does not establish the credential source used by login status. The earlier independent native sentinel probe remains separate evidence.

No subscription-authenticated Luna task, billing fallback, Docker installation, or credential-store modification occurred. The attempt does not establish that preauthentication fails.

Before retrying, make helper availability explicit, validate exit status and structured output, and report probe errors separately from denied access. Then repeat the bounded login/access probes and invoke exactly gpt-6-luna only if all gates pass. Do not broaden credentials based on this inconclusive result.
