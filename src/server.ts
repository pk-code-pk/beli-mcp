import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { BeliClient } from "./client.js";
import { registerTools, writesEnabled } from "./tools.js";

export const VERSION = "0.1.0";

export function createServer(beli = new BeliClient()): { server: McpServer; tools: string[] } {
  const server = new McpServer(
    { name: "beli", version: VERSION },
    {
      instructions:
        "Unofficial access to the user's Beli account (restaurant rankings app). Scores are 0-10. " +
        "Category codes: RES restaurants (default), BAR, COFFEE, BAKERY, DESSERT. " +
        "For 'where should I eat' questions prefer friends_top_picks or plan_group_meal; use place_info for one place. " +
        "For what's hot in a city use popular_in_city (city as \"City, ST\"; list_cities finds the form). " +
        "Beli's curated Top-N lists: browse_lists then read_list (published-list ids). User guides: get_guides then read_guide (guide ids; the two id kinds differ). " +
        "For one place, dish_recommendations says what to order and place_score_distribution shows whether it's loved or divisive. " +
        "Tools that read many friends' lists are slow (about 1s per friend), so name specific friends when you can." +
        (writesEnabled() ? "" : " This server is read-only: writes are disabled."),
    },
  );
  const tools = registerTools(server, beli);

  server.registerPrompt(
    "where_to_eat",
    {
      description: "Find somewhere to eat using your Beli friends' rankings.",
      argsSchema: {
        city: z.string().describe("City or neighborhood"),
        cuisine: z.string().optional().describe("Cuisine, if any"),
        friends: z.string().optional().describe("Comma-separated friends you're eating with"),
      },
    },
    ({ city, cuisine, friends }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: friends
              ? `I'm eating with ${friends} in ${city}${cuisine ? `, feeling ${cuisine}` : ""}. Use plan_group_meal to suggest 3 places and say why each fits the group.`
              : `Where should I eat in ${city}${cuisine ? ` (${cuisine})` : ""}? Use friends_top_picks and my Want to Try list, and suggest 3 places I haven't been to, with which friends love them.`,
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    "taste_report",
    {
      description: "Summarise your Beli taste: favourite cuisines, cities, and top places.",
      argsSchema: {},
    },
    () => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: "Use get_taste_stats and get_rankings to write a short, fun report on my Beli taste: top cuisines, best-rated cities, my top 10 places, and any patterns.",
          },
        },
      ],
    }),
  );

  return { server, tools };
}

export async function serveStdio(): Promise<void> {
  const { server } = createServer();
  await server.connect(new StdioServerTransport());
  process.stderr.write(`beli-mcp ${VERSION} running on stdio${writesEnabled() ? " (writes enabled)" : ""}\n`);
}
