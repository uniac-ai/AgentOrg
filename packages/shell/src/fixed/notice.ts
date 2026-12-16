// What a chat's own line ends with when its problem is one the plan's page can fix.

/** A direct link in every placement so the browser can identify the person's navigation. */
export const USAGE = {
  label: "Manage usage",
  link: {
    href: "https://chatgpt.com/settings/usage",
    target: "_blank",
    rel: "noopener noreferrer",
  },
} as const;

/** The way out of a problem, where the plan's page is one: for the plan's limit. */
export const fixOf = (problem: { code: string }) =>
  problem.code === "usage_limit" ? USAGE : undefined;
