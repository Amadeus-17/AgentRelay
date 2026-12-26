import { expect, it, vi } from 'vitest';
import { createCodexDrafts } from '../src/codex-drafts';
import { discardDraftImages, prepareUploadImages } from '../src/codex-images';
import { gateway } from '../src/gateway';
import { providerImages } from '../src/provider-images';

vi.mock('../src/gateway', () => ({ gateway: { uploadAttachmentImage: vi.fn() } }));
vi.mock('../src/codex-images', async original => ({
  ...await original<typeof import('../src/codex-images')>(),
  discardDraftImages: vi.fn(async () => {}),
  prepareUploadImages: vi.fn(async () => [{ mime: 'image/jpeg', name: 'private.jpg', dataUrl: 'data:image/jpeg;base64,/9j/' }]),
}));

const photo = { id: 'one', name: 'private.jpg', size: 3 };
const path = 'D:/mobile-uploads/one.jpg', wslPath = '/mnt/d/mobile-uploads/one.jpg';
it.each(['antigravity', 'claude', 'chatgpt'] as const)('scopes %s uploads, sends no original filename and removes only acknowledged images', async provider => {
  const draft = createCodexDrafts().open('gateway', 'thread', provider);
  draft.addImages([photo]);
  const photos = providerImages(draft, 'gateway', 'thread', provider);
  vi.mocked(gateway.uploadAttachmentImage).mockResolvedValueOnce({ path, wslPath });
  if (provider === 'chatgpt') expect(await photos.upload()).toEqual([path]);
  else if (provider === 'claude') expect(await photos.prompt('')).toBe('[Uploaded image from phone, please inspect with Read tool: ' + wslPath + ']');
  else expect(await photos.prompt('')).toBe('[已上传手机图片，请先用 read_file 查看图片内容: ' + path + ']');
  expect(prepareUploadImages).toHaveBeenLastCalledWith('gateway', 'thread', [photo], provider);
  expect(gateway.uploadAttachmentImage).toHaveBeenLastCalledWith({ gateway: 'gateway', mime: 'image/jpeg', data: '/9j/' });
  draft.addImages([{ ...photo, id: 'two' }]);
  draft.confirmImages(['one']);
  expect(draft.get().images?.map(i => i.id)).toEqual(['two']);
  expect(discardDraftImages).toHaveBeenLastCalledWith([photo], { gateway: 'gateway', conversationId: 'thread', provider });
});

it('retains a failed upload and cancels a prepared upload on unpair', async () => {
  const drafts = createCodexDrafts();
  const draft = drafts.open('gateway', 'thread', 'chatgpt');
  draft.addImages([photo]);
  const photos = providerImages(draft, 'gateway', 'thread', 'chatgpt');
  const upload = vi.mocked(gateway.uploadAttachmentImage).mockClear();
  upload.mockRejectedValueOnce(Error('offline'));
  await expect(photos.upload()).rejects.toThrow('offline');
  expect(draft.get().images).toEqual([photo]);
  const sending = photos.upload();
  drafts.clearOrigin('gateway');
  await expect(sending).rejects.toThrow();
  expect(upload).toHaveBeenCalledTimes(1);
});
