/** The approved wording shown directly before every join and sign-in action. */
export const JOIN_NOTICE = {
  lead: "TWO is open only to adults aged 18 or older who live outside the EU/EEA and the UK. By joining or signing in, you agree to our ",
  terms: { label: "Terms of Use", href: "/terms" },
  and: " and ",
  privacy: { label: "Privacy Policy", href: "/privacy" },
  end: ".",
} as const;

export function joinNoticeMarkdown(absolute: (path: string) => string): string {
  const { lead, terms, and, privacy, end } = JOIN_NOTICE;
  return `${lead}[${terms.label}](${absolute(terms.href)})${and}[${privacy.label}](${absolute(privacy.href)})${end}`;
}
