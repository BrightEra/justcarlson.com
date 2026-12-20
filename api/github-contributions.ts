import { fetchGitHubContributions } from "../src/utils/githubContributions.js";

const USERNAME = "justcarlson";

export async function GET(): Promise<Response> {
  const graph = await fetchGitHubContributions(USERNAME, { bypassCache: true });

  if (!graph) {
    return new Response(JSON.stringify({ error: "Unavailable" }), {
      status: 503,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
      },
    });
  }

  return new Response(JSON.stringify(graph), {
    status: 200,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "public, s-maxage=3600, stale-while-revalidate=86400",
    },
  });
}
