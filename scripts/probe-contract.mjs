/**
 * Read-only M0 contract probe.
 *
 * Prints the real fish memory contract summary plus the M0 stub's
 * compatibility result. It only reads the contract module through a file
 * URL; it never writes a file and never touches a real fishMemory service.
 *
 * Run from the sandbox root:
 *   node scripts/probe-contract.mjs
 */

import {
  fishMemoryContractCandidates,
  loadAssociativeMemoryContract,
} from '../src/contract/fish-contract-loader.mjs';
import { createProviderStub } from '../src/contract/provider-stub.mjs';
import { createFakeAssociativeMemoryService } from '../src/contract/fake-associative-memory-service.mjs';

const loaded = await loadAssociativeMemoryContract();
const allowMissingContract = process.env.M0_ALLOW_MISSING_CONTRACT === '1';

if (!loaded) {
  console.error(
    'M0 contract gate: real fish memory contract module is missing: node_modules/@ssamurias/dsh-fish/lib/memory-contract.js',
  );
  console.error('Looked for memory-contract.js at:');
  for (const candidate of fishMemoryContractCandidates()) console.error(`  - ${candidate}`);
  console.error('No real module was imported; no file was written and no real service was touched.');
  if (allowMissingContract) {
    console.error('M0_ALLOW_MISSING_CONTRACT=1: degraded skip route explicitly allowed (exit 0).');
  } else {
    console.error(
      'Set M0_ALLOW_MISSING_CONTRACT=1 only to explicitly allow the degraded skip route.',
    );
    process.exitCode = 1;
  }
} else {
  const contract = loaded.module;
  console.log(`contract module: ${loaded.path}`);
  console.log(`protocol: ${contract.MEMORY_PROTOCOL}`);
  console.log(`version: ${contract.MEMORY_VERSION}`);
  console.log(`directory: ${contract.MEMORY_DIRECTORY}`);
  console.log(`dailyViewVersion: ${contract.DAILY_VIEW_VERSION}`);
  console.log(
    `capabilities (${contract.MEMORY_CAPABILITIES.length}): ${contract.MEMORY_CAPABILITIES.join(', ')}`,
  );

  const stub = createProviderStub();
  console.log(`providerId(stub.manifest): ${contract.providerId(stub.manifest)}`);
  console.log(`compatibleProvider(stub): ${contract.compatibleProvider(stub)}`);

  const service = await createFakeAssociativeMemoryService({ loaded });
  const unregister = service.registerProvider(stub);
  const handle = service.connect('associative-memory-m0');
  const handleMethods = Object.keys(handle).filter((name) => typeof handle[name] === 'function');
  const transferMethods = Object.keys(handle.transfer).filter(
    (name) => typeof handle.transfer[name] === 'function',
  );
  console.log(`stub handle methods (${handleMethods.length}): ${handleMethods.join(', ')}`);
  console.log(`stub transfer methods (${transferMethods.length}): ${transferMethods.join(', ')}`);
  console.log(`stub status(): ${JSON.stringify(handle.status())}`);
  unregister();
  console.log(`unregistered; stub disposed: ${stub.__debug().disposed}`);
  console.log(
    'shape-only probe: no real fishMemory service, profile config, fish data or provider registration was used.',
  );
}
