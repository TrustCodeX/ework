// Creates the bridge's organization identity on an e-work host and writes the
// profile, base64 encoded, for EWORK_BRIDGE_PROFILE. The file holds private
// keys: it is written with mode 600 and never printed.
//
//   npm run bridge-identity -- poc@eworkprotocol.org /path/to/profile.b64

import { writeFileSync } from 'node:fs';
import { EworkClient, makeDiscovery } from '../src/ework/client.ts';

const [handle, out] = process.argv.slice(2);
if (!handle || !out) {
  console.error('usage: npm run bridge-identity -- <handle> <out-file>');
  process.exit(2);
}
const discover = makeDiscovery();
const profile = await EworkClient.register(handle, discover, { kind: 'org', actorClass: 'system' });
const client = new EworkClient(profile, discover);
await client.openSession();
writeFileSync(out, Buffer.from(JSON.stringify(profile)).toString('base64'), { mode: 0o600 });
console.log(`registered ${profile.handle} as ${profile.did}, device ${profile.device}; session opened; profile written to ${out}`);
