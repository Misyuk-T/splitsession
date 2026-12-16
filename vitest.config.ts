import { defineConfig } from "vitest/config";

export default defineConfig({
  // Unit tests run the Full edition (src/env.d.ts).
  define: {
    __OWL__: process.env.FACET_EDITION === "owl",
    __FULL__: true,
    __CDP__: true,
    __TEST_NM_HIDDEN__: false,
    __EXTRA_COPY_IDS__: [],
  },
  test: {
    environment: "node",
    include: ["src/**/*.test.ts", "bridge/**/*.test.ts"],
  },
});
