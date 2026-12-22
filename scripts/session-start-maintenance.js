#!/usr/bin/env node
// Housekeeping of the index, set off by the start of a session (src/maintenance.ts). Each start is a line in logs/maintenance.jsonl.
import { runMaintenance } from '../dist/maintenance.js';
import { ensureNativeAbi } from '../dist/node-abi.js';

ensureNativeAbi('session-start-maintenance');
runMaintenance();
