#!/usr/bin/env node
/** The same as `memory-bank search`. */
import { ensureNativeAbi } from '../dist/node-abi.js';

ensureNativeAbi('search-conversations');
await import('../dist/search-cli.js');
