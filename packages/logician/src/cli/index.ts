#!/usr/bin/env bun
import { loadHomeEnv } from "./environment.ts";

// Color-sensitive dependencies must load after the environment is ready.
if (!process.env.FORCE_COLOR) process.env.FORCE_COLOR = "3";
loadHomeEnv();

const { main } = await import("./main.ts");
await main();
