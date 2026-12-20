#!/usr/bin/env node
/**
 * The `pat-a-mat` command. Runs directly on Node: the TypeScript is stripped by
 * Node itself, with no build step.
 */
import { main } from "../src/cli.ts";

process.exitCode = await main(process.argv.slice(2));
