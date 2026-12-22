#!/usr/bin/env node
// Install what is missing in the given folder. src/deps-heal.ts starts it; the lock keeps it and the wrapper of the server apart.
import { npm } from '../dist/npm.js';

process.exitCode = await npm(process.argv[2], 'install', 'a dependency is missing', console.error) ? 0 : 1;
