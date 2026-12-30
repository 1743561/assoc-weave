/**
 * Shared JSDoc typedefs. This file has no runtime exports.
 *
 * @typedef {'curiosity' | 'anchor'} Entry
 * @typedef {'fresh' | 'cooling' | 'dormant'} CuriosityState
 * @typedef {'owner_directive' | 'owner_confirm' | 'commitment' | 'safety' | 'key_date' | 'preference'} AnchorKind
 * @typedef {'explore' | 'self_recall'} TouchVia
 * @typedef {'world_look' | 'ambient_event' | 'conversation_mention' | 'tool_output' | 'read_snippet'} EncounterSourceKind
 * @typedef {string | number | Date} TimeInput
 *
 * @typedef {Object} WriteGateResult
 * @property {boolean} ok
 * @property {string} [code]
 *
 * @typedef {Object} MemoryRecord
 * @property {string} id
 * @property {'episodic' | 'semantic' | 'procedural' | 'prospective'} [kind]
 * @property {Entry} entry
 * @property {string} gist
 * @property {string} [herWords]
 * @property {string} [state] active | provisional | disputed | ...
 * @property {number} [confidence]
 * @property {number} [importance]
 * @property {number} [storageStrength]
 * @property {number} [retrievalStrength]
 * @property {string[]} [evidenceIds]
 * @property {string} [validFrom] write time by default
 * @property {string | null} [validTo]
 * @property {string | null} [expiresAt]
 * @property {CuriosityState} [curiosityState]
 * @property {string} [lastTouchedAt]
 * @property {number} [touchCount]
 * @property {TouchVia[]} [touchKinds]
 * @property {string | null} [downgradedAt]
 * @property {string} [createdAt]
 * @property {string} [updatedAt]
 * @property {string | null} [anchorKind]
 * @property {string | null} [anchorSourceRef]
 * @property {boolean} [ownerConfirmed]
 * @property {string | null} [reviewAt]
 *
 * @typedef {Object} Touch
 * @property {string} [recordId]
 * @property {'explore' | 'self_recall'} via
 * @property {boolean} success
 * @property {'self_report' | 'instrumented'} [attestation]
 * @property {string} [at] provider time only
 * @property {string} [sourceRef] required when success is true
 * @property {string} [inquiryId]
 * @property {string} [evidenceId]
 * @property {string} [questionId]
 * @property {string} opKey required idempotency key (non-blank)
 *
 * @typedef {Object} Encounter
 * @property {string} id
 * @property {string} occurredAt
 * @property {EncounterSourceKind} sourceKind
 * @property {string} sourceRef
 * @property {string} observedCue
 * @property {string | null} contextSnippet
 * @property {string[]} entityKeys
 * @property {{unfamiliarity: number, surprise: number, partialFamiliarity: number, learnability: number, cost: number}} noveltySignal
 * @property {'noticed' | 'sparked' | 'ignored' | 'expired'} state
 * @property {string} ttlAt
 * @property {string} createdAt
 * @property {string} updatedAt
 *
 * @typedef {Object} OpenQuestionSeed
 * @property {string} id
 * @property {'encounter'} origin
 * @property {string} originEncounterId
 * @property {string} herWords
 * @property {'open'} state
 */

export {};
