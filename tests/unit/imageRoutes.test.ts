import request from 'supertest';

const mockDeleteImage = jest.fn();

jest.mock('../../src/services/imageService', () => ({
  ImageService: jest.fn().mockImplementation(() => ({ deleteImage: mockDeleteImage })),
}));

jest.mock('../../src/config/firebase', () => ({
  hasFirebaseConfig: true,
  auth: { verifyIdToken: jest.fn(() => Promise.resolve({ uid: 'anon-user' })) },
  db: {
    collection: jest.fn(() => ({
      doc: () => ({ get: () => Promise.resolve({ data: () => ({}) }) }),
    })),
    getAll: jest.fn(),
  },
}));

import app from '../../src/app';

// Any signed-in user (anonymous included) could delete arbitrary R2 objects through this route
describe('DELETE /api/images/delete', () => {
  it('is not exposed, even with a valid token', async () => {
    const res = await request(app)
      .delete('/api/images/delete')
      .set('Authorization', 'Bearer token')
      .send({ imageUrl: 'https://cdn.stellar-zone.com/images/poster.jpg' });

    expect(res.status).toBe(404);
    expect(mockDeleteImage).not.toHaveBeenCalled();
  });
});
