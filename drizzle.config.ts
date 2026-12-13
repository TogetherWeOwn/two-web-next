import { defineConfig } from "drizzle-kit";

export default defineConfig({
  schema: [
    "./src/db/schema.ts",
    "./src/db/admin-schema.ts",
    "./src/db/dormant-schema.ts",
    "./src/db/catalog-schema.ts",
    "./src/db/game-extras-schema.ts",
  ],
  out: "./drizzle",
  dialect: "postgresql",
  dbCredentials: {
    url: process.env.DATABASE_URL!,
  },
});
