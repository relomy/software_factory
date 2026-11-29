// The only Seatbelt permission browser validation adds. Chromium's parent and helper processes meet through a Mach
// service named after the parent's pid, so the rule is a name prefix. It holds sandbox-wide for matching names, which
// is why it goes on a review-only sandbox and never on the shared model sandbox (ADR 0012).
export const CHROMIUM_RENDEZVOUS_RULE =
  '(allow mach-register mach-lookup (global-name-prefix "org.chromium.Chromium.MachPortRendezvousServer."))';
