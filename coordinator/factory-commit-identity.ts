// The one identity every factory-made commit carries: the `relomy-factory` GitHub App's bot user. The numeric id is
// the bot user's `gh api '/users/relomy-factory[bot]' --jq .id`; GitHub attributes noreply emails by it.
const BOT_NAME = "relomy-factory[bot]";
const BOT_USER_ID = 364615882;
const BOT_EMAIL = `${BOT_USER_ID}+${BOT_NAME}@users.noreply.github.com`;

export const FACTORY_COMMIT_IDENTITY = Object.freeze({
  name: BOT_NAME,
  email: BOT_EMAIL,
});

// Git environment that overrides any configured user, so an agent's commits are authored and committed as the bot.
export const FACTORY_COMMIT_ENV = Object.freeze({
  GIT_AUTHOR_NAME: BOT_NAME,
  GIT_AUTHOR_EMAIL: BOT_EMAIL,
  GIT_COMMITTER_NAME: BOT_NAME,
  GIT_COMMITTER_EMAIL: BOT_EMAIL,
});

// Claude Code settings (inline JSON for `--settings`) that blank the commit and pull request attribution, so no
// `Co-Authored-By` trailer is added.
export const NO_AI_ATTRIBUTION_SETTINGS = JSON.stringify({
  attribution: { commit: "", pr: "" },
});
