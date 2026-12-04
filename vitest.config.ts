import { defineConfig } from "vitest/config";
import { cloudflareTest } from "@cloudflare/vitest-plugin";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          GOOGLE_CLIENT_ID: "test-client.apps.googleusercontent.com",
          GOOGLE_CLIENT_SECRET: "test-secret",
          ALLOWED_EMAILS: "me@example.com",
          TASKS_TIMEZONE: "UTC",
        },
      },
    }),
  ],
  test: {
    include: ["test-worker/**/*.test.ts"],
  },
});