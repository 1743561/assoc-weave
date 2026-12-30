/**
 * Test-only fixture: stands in for the M1-05 `services/recall-service.mjs`
 * module while that service is still being built. It is loaded by the
 * recall bridge's lazy-discovery test, never by production code.
 */
export function createRecallService({ repository } = {}) {
  return {
    recall(request) {
      return {
        ok: true,
        hits: [
          {
            record: { id: 'fixture-record' },
            matchedWhy: 'fixture match',
          },
        ],
        gaps: ['fixture gap'],
        files: [
          {
            id: 'fixture-record',
            name: 'fixture-record',
            description: 'fixture title',
            content: `fixture body for ${String(request.query)}`,
          },
        ],
        errors: [],
      };
    },
    read(request) {
      if (request.id !== 'fixture-record') return null;
      return {
        ref: { id: 'fixture-record' },
        body: 'fixture body',
        title: 'fixture title',
      };
    },
    repository,
  };
}
