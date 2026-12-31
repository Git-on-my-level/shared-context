import { Problem } from './model.ts';

// A key can follow punctuation, an underscore ("backup_ghp_...") or a string escape ("\nghp_..."),
// but not the middle of a word or a base64 run.
const start = String.raw`(?:(?<![A-Za-z0-9])|(?<=\\[nrtbf]))`;
// Prefixes that also begin ordinary names (sc_provision_circle, xoxb-your-token-here) must be followed by
// a body that looks generated. Lookaheads are bounded so repeated prefixes cannot make a scan quadratic.
const mixedCase = String.raw`(?=[\w+/-]{0,80}[a-z])(?=[\w+/-]{0,80}[A-Z])`;
const generated = String.raw`(?:(?=[\w+/-]{0,80}[0-9])|${mixedCase})`;

const rules = ([
  ['anthropic_key', String.raw`sk-ant-${generated}[\w-]{20}`],
  ['openai_key', String.raw`sk-(?:(?:proj|svcacct|admin)-${generated}[\w-]{20}|[A-Za-z0-9]{20})`],
  ['stripe_key', '[sr]k_live_[A-Za-z0-9]{16}'],
  ['github_token', '(?:gh[opusr]_[A-Za-z0-9]{20}|github_pat_[A-Za-z0-9_]{20})'],
  // Hub tokens are exactly 43 random base64url characters (random() in crypto.ts). Requiring all 43 lets
  // ordinary names such as sc_UserPreferencesArchive pass.
  ['shared_context_token', String.raw`sc[br]?_${mixedCase}[\w-]{43}(?![A-Za-z0-9])`],
  ['webhook_secret', String.raw`whsec_${generated}[\w+/-]{16}`],
  ['google_api_key', String.raw`AIza[\w-]{30}`],
  ['aws_access_key', 'AKIA[0-9A-Z]{16}(?![A-Za-z0-9])'],
  ['slack_token', String.raw`xox[baprs]-${generated}[0-9A-Za-z-]{10}`],
  ['private_key', '-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----'],
] as const).map(([rule, pattern]) => ({
  rule,
  pattern: new RegExp((rule === 'private_key' ? '' : start) + pattern),
}));
export type SecretRule = (typeof rules)[number]['rule'];

/** The first credential rule matched by any string (or object key) in value, or undefined when it is clean. */
export function findSecret(value: unknown): SecretRule | undefined {
  const pending = [value];
  while (pending.length) {
    const item = pending.pop();
    if (typeof item === 'string') {
      const match = rules.find(({ pattern }) => pattern.test(item));
      if (match) return match.rule;
    } else if (Array.isArray(item)) {
      for (let i = item.length - 1; i >= 0; i--) pending.push(item[i]);
    } else if (item !== null && typeof item === 'object') {
      const entries = Object.entries(item);
      for (let i = entries.length - 1; i >= 0; i--) pending.push(entries[i][1], entries[i][0]);
    }
  }
}

/** Reject credentials before they reach storage. The error names the rule and never the matched text. */
export function assertNoSecrets(...values: unknown[]) {
  const rule = findSecret(values);
  if (rule)
    throw new Problem(400, 'Input appears to contain a credential (' + rule + '). Nothing was written. ' +
      'Remove it and store a reference to your secret store instead.', { code: 'secret_rejected', rule });
}
