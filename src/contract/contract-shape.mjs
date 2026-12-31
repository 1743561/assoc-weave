/**
 * Frozen snapshot of the fishMemory public contract as shipped by
 * `@ssamurias/dsh-fish` 1.4.7 (`lib/memory-contract.js` + the consumer
 * adapter's checks in `lib/memory-provider.js`).
 *
 * This is a contract-probe expectation, not a second implementation of fish.
 * `test/contract.test.mjs` compares it with the real module when available
 * and with `fixtures/contract-vector.json`.
 */

export const MEMORY_PROTOCOL_SNAPSHOT = 'dsh.memory-integration';
export const MEMORY_VERSION_SNAPSHOT = 1;
export const MEMORY_DIRECTORY_SNAPSHOT = 'fishMemory';

export const CAPABILITIES_SNAPSHOT = Object.freeze([
  'managed-library',
  'session-binding',
  'factual-policy',
  'recall',
  'read',
  'write',
  'update',
  'projection',
  'human-inbound',
  'consolidation',
  'disconnect',
  'portable-transfer',
]);

/** Methods fish 1.4.7 checks on the handle returned by `registerConsumer`. */
export const HANDLE_METHODS = Object.freeze([
  'status',
  'bindSession',
  'releaseSession',
  'recall',
  'read',
  'write',
  'update',
  'project',
  'ingest',
  'consolidate',
  'dispose',
]);

/** Methods fish 1.4.7 checks on `handle.transfer`. */
export const TRANSFER_METHODS = Object.freeze([
  'freeze',
  'exportSnapshot',
  'backup',
  'stage',
  'removeSource',
  'activate',
]);

/**
 * Data fields the 1.4.7 consumer descriptor is known to carry. Only the
 * functions are checked for `typeof === 'function'`; the rest are checked for
 * presence by the stub.
 */
export const DESCRIPTOR_DATA_KEYS = Object.freeze([
  'protocol',
  'versionRange',
  'id',
  'label',
  'version',
  'ownerId',
  'requires',
]);

export const DESCRIPTOR_FUNCTIONS = Object.freeze([
  'isEnabled',
  'isPaused',
  'setEnabled',
  'ownsSession',
  'sessions',
  'requestConnection',
  'transferStatus',
  'sessionContext',
  'beforeMemoryStep',
  'contextForStep',
  'sanitizeMemory',
  'acceptHuman',
]);

export const DESCRIPTOR_KEYS = Object.freeze([
  ...DESCRIPTOR_DATA_KEYS,
  ...DESCRIPTOR_FUNCTIONS,
]);

/** Representative channel ids fish 1.4.7 can hand to a provider. */
export const CHANNEL_ID_EXAMPLES = Object.freeze([
  'owner:desk',
  'group:g1',
  'private:p1',
  'session:s1',
]);

export const OWNER_DESK_CHANNEL = 'owner:desk';
