/**
 * The word for an agent's published version. An agent is live only with a connected number
 * (it is then `live` or `paused`); a `draft` agent with a published version has nothing a
 * caller can reach, so its version is "published", never "live".
 */
export type VersionWord = 'live' | 'published';

export function versionWord(status: string): VersionWord {
  return status === 'draft' ? 'published' : 'live';
}
