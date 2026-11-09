# Domain docs

Engineering skills consume this repo's domain documentation as follows.

## Before exploring

- Read root `GLOSSARY.md`, or `GLOSSARY-MAP.md` if present and the glossary for each relevant context it identifies.
- Read relevant decisions in `docs/adr/`. In a multi-context repo, also check `src/<context>/docs/adr/`.

If these files do not exist, proceed without flagging their absence. Create them when domain terms or decisions need to be recorded.

## Layout

This is a single-context repo. Keep the glossary at the root and decisions in `docs/adr/`; create either lazily when needed.

## Vocabulary and decisions

Use the glossary's defined terms in output. If a needed term is missing, reconsider the wording or record the gap. Surface conflicts with existing ADRs instead of silently overriding them.
