// Bundle the browser client and copy local static assets after TypeScript compilation.
import { cpSync, mkdirSync } from "node:fs";
import { build } from "esbuild";

mkdirSync("dist/public", { recursive: true });
cpSync("public", "dist/public", { recursive: true });
await build({ entryPoints: ["src/client.ts"], bundle: true, format: "esm", platform: "browser", target: "es2022", outfile: "dist/public/client.js", minify: true });
