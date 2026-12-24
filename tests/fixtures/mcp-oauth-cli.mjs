// The loopback fixture owns this private scratch directory, not a deployment.
import process from 'node:process';
import { main } from '../../scripts/mcp-oauth.mjs';

await main(() => process.argv[5]);
