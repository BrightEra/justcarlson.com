export type ContributionLevel = 0 | 1 | 2 | 3 | 4;

export interface ContributionDay {
  date: string;
  level: ContributionLevel;
  col: number;
  row: number;
  label: string;
}

export interface ContributionMonthLabel {
  col: number;
  label: string;
}

export interface GitHubContributionGraph {
  username: string;
  totalLabel: string | null;
  weeks: number;
  days: ContributionDay[];
  months: ContributionMonthLabel[];
}

const MONTH_NAMES = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

const FULL_MONTH_NAMES = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
] as const;

const GRAPHQL_LEVEL_MAP: Record<string, ContributionLevel> = {
  NONE: 0,
  FIRST_QUARTILE: 1,
  SECOND_QUARTILE: 2,
  THIRD_QUARTILE: 3,
  FOURTH_QUARTILE: 4,
};

const DAY_MS = 24 * 60 * 60 * 1000;
const CACHE_TTL_MS = 15 * 60 * 1000;

const cache = new Map<
  string,
  { expiresAt: number; promise: Promise<GitHubContributionGraph | null> }
>();

function parseUtcDate(dateStr: string): Date {
  const [year, month, day] = dateStr.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day));
}

function getAttr(tag: string, name: string): string | null {
  const match = tag.match(new RegExp(`\\b${name}="([^"]+)"`));
  return match ? match[1] : null;
}

function formatAnonymizedDayLabel(dateStr: string, count: number): string {
  const d = parseUtcDate(dateStr);
  const month = FULL_MONTH_NAMES[d.getUTCMonth()];
  const day = d.getUTCDate();
  if (count <= 0) return `No contributions on ${month} ${day}.`;
  return `${count} ${count === 1 ? "contribution" : "contributions"} on ${month} ${day}.`;
}

function buildGraphFromDays(
  username: string,
  rawDays: Array<{ date: string; level: ContributionLevel; label: string }>,
  totalLabel: string | null
): GitHubContributionGraph | null {
  if (rawDays.length < 50) return null;

  rawDays.sort((a, b) => a.date.localeCompare(b.date));

  const firstDate = parseUtcDate(rawDays[0].date);
  const startSundayMs = firstDate.getTime() - firstDate.getUTCDay() * DAY_MS;

  let maxCol = 0;
  const days: ContributionDay[] = rawDays.map((day) => {
    const d = parseUtcDate(day.date);
    const diffDays = Math.round((d.getTime() - startSundayMs) / DAY_MS);
    const col = Math.floor(diffDays / 7);
    const row = d.getUTCDay();
    if (col > maxCol) maxCol = col;
    return {
      date: day.date,
      level: day.level,
      col,
      row,
      label: day.label,
    };
  });

  const weeks = maxCol + 1;

  const firstDayPerWeek = new Map<number, Date>();
  for (const day of days) {
    if (!firstDayPerWeek.has(day.col)) {
      firstDayPerWeek.set(day.col, parseUtcDate(day.date));
    }
  }

  const months: ContributionMonthLabel[] = [];
  let prevMonth = -1;
  for (let col = 0; col < weeks; col++) {
    const d = firstDayPerWeek.get(col);
    if (!d) continue;
    const month = d.getUTCMonth();
    if (month !== prevMonth) {
      if (months.length > 0 && col - months[months.length - 1].col < 3) {
        if (months.length === 1 && months[0].col === 0) {
          months[0] = { col, label: MONTH_NAMES[month] };
        }
      } else {
        months.push({ col, label: MONTH_NAMES[month] });
      }
      prevMonth = month;
    }
  }

  return {
    username,
    totalLabel,
    weeks,
    days,
    months,
  };
}

export function parseGitHubContributionsHtml(
  html: string,
  username: string
): GitHubContributionGraph | null {
  const tooltips = new Map<string, string>();
  const tooltipRegex = /<tool-tip\b([^>]*)>([\s\S]*?)<\/tool-tip>/g;
  for (const match of html.matchAll(tooltipRegex)) {
    const forId = getAttr(match[1], "for");
    if (forId) {
      tooltips.set(forId, match[2].replace(/\s+/g, " ").trim());
    }
  }

  const rawDays: Array<{ date: string; level: ContributionLevel; label: string }> = [];
  const cellRegex = /<td\b[^>]*\bdata-date="(\d{4}-\d{2}-\d{2})"[^>]*>/g;
  for (const match of html.matchAll(cellRegex)) {
    const tag = match[0];
    const date = match[1];
    const levelRaw = getAttr(tag, "data-level");
    if (levelRaw === null) continue;
    const levelNum = Number(levelRaw);
    if (!Number.isInteger(levelNum) || levelNum < 0 || levelNum > 4) continue;
    const id = getAttr(tag, "id");
    const label = (id && tooltips.get(id)) || `${date} (level ${levelNum})`;
    rawDays.push({
      date,
      level: levelNum as ContributionLevel,
      label,
    });
  }

  const totalMatch = html.match(/([\d,]+)\s+contributions?\s+in\s+the\s+last\s+year/i);
  const totalLabel = totalMatch ? `${totalMatch[1]} contributions · last 12 months` : null;

  return buildGraphFromDays(username, rawDays, totalLabel);
}

interface GraphQLCalendarResponse {
  data?: {
    user?: {
      contributionsCollection?: {
        contributionCalendar?: {
          totalContributions?: number;
          weeks?: Array<{
            contributionDays?: Array<{
              date?: string;
              contributionCount?: number;
              contributionLevel?: string;
            }>;
          }>;
        };
      };
    };
  };
}

/**
 * Fetches strictly anonymized daily counts & intensity levels via GitHub GraphQL
 * when a server-side GITHUB_TOKEN is configured. Never queries repo names or commit details.
 */
async function fetchGitHubContributionsGraphQL(
  username: string,
  token: string
): Promise<GitHubContributionGraph | null> {
  const query = `query($login: String!) {
    user(login: $login) {
      contributionsCollection {
        contributionCalendar {
          totalContributions
          weeks {
            contributionDays {
              date
              contributionCount
              contributionLevel
            }
          }
        }
      }
    }
  }`;

  try {
    const response = await fetch("https://api.github.com/graphql", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "User-Agent": "justcarlson.com",
      },
      body: JSON.stringify({ query, variables: { login: username } }),
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) return null;

    const payload = (await response.json()) as GraphQLCalendarResponse;
    const calendar = payload.data?.user?.contributionsCollection?.contributionCalendar;
    if (!calendar?.weeks) return null;

    const rawDays: Array<{ date: string; level: ContributionLevel; label: string }> = [];
    for (const week of calendar.weeks) {
      for (const day of week.contributionDays ?? []) {
        if (!day.date || typeof day.contributionCount !== "number") continue;
        const level = GRAPHQL_LEVEL_MAP[day.contributionLevel ?? ""];
        if (level === undefined) continue;
        rawDays.push({
          date: day.date,
          level,
          label: formatAnonymizedDayLabel(day.date, day.contributionCount),
        });
      }
    }

    const total = calendar.totalContributions;
    const totalLabel =
      typeof total === "number"
        ? `${total.toLocaleString("en-US")} contributions · last 12 months`
        : null;

    return buildGraphFromDays(username, rawDays, totalLabel);
  } catch {
    return null;
  }
}

async function fetchGitHubContributionsPublic(
  username: string
): Promise<GitHubContributionGraph | null> {
  try {
    const response = await fetch(
      `https://github.com/users/${encodeURIComponent(username)}/contributions`,
      {
        headers: {
          Accept: "text/html",
          "User-Agent": "justcarlson.com",
        },
        signal: AbortSignal.timeout(5000),
      }
    );
    if (!response.ok) return null;
    const html = await response.text();
    return parseGitHubContributionsHtml(html, username);
  } catch {
    return null;
  }
}

export async function fetchGitHubContributions(
  username: string,
  options?: { bypassCache?: boolean; token?: string }
): Promise<GitHubContributionGraph | null> {
  const token = options?.token ?? process.env.GITHUB_TOKEN?.trim() ?? "";
  const cacheKey = `${username}:${token ? "auth" : "public"}`;
  const now = Date.now();

  if (!options?.bypassCache) {
    const existing = cache.get(cacheKey);
    if (existing && existing.expiresAt > now) {
      return existing.promise;
    }
  }

  const promise = (async () => {
    if (token) {
      const fromGraphQL = await fetchGitHubContributionsGraphQL(username, token);
      if (fromGraphQL) return fromGraphQL;
    }
    return fetchGitHubContributionsPublic(username);
  })();

  if (!options?.bypassCache) {
    cache.set(cacheKey, { expiresAt: now + CACHE_TTL_MS, promise });
  }
  const result = await promise;
  if (!result) {
    cache.delete(cacheKey);
  }
  return result;
}
