import { Artist } from '../models/types';

/** Strip submitter uid/email and rejectedReason (admin-only; a rejected artist's id/slug is still publicly readable) */
export function toPublicArtist<T extends Artist>(
  artist: T
): Omit<T, 'createdBy' | 'createdByEmail' | 'rejectedReason'> {
  const {
    createdBy: _createdBy, // eslint-disable-line @typescript-eslint/no-unused-vars
    createdByEmail: _createdByEmail, // eslint-disable-line @typescript-eslint/no-unused-vars
    rejectedReason: _rejectedReason, // eslint-disable-line @typescript-eslint/no-unused-vars
    ...publicArtist
  } = artist;
  return publicArtist;
}

export function toPublicArtists<T extends Artist>(
  artists: T[]
): Omit<T, 'createdBy' | 'createdByEmail' | 'rejectedReason'>[] {
  return artists.map(toPublicArtist);
}
