import type { openCodexDraft } from './codex-drafts';
import { discardDraftImages, imageLimit, importDraftImages, prepareUploadImages } from './codex-images';
import type { ProviderId } from './conversation-ref';
import { gateway } from './gateway';

export function providerImages(draft: ReturnType<typeof openCodexDraft>, origin: string, conversationId: string,
  provider: Exclude<ProviderId, 'codex'>) {
  const images = draft.get().images;
  async function upload() {
    if (!images?.length) return [];
    const prepared = await prepareUploadImages(origin, conversationId, images, provider);
    const paths: string[] = [];
    for (const { mime, dataUrl } of prepared) {
      if (draft.get().images !== images) throw Error('草稿已变化，请重新选择图片。');
      const result = await gateway.uploadAttachmentImage({ gateway: origin, mime, data: dataUrl.slice(dataUrl.indexOf(',') + 1) });
      paths.push(provider === 'claude' ? result.wslPath : result.path);
    }
    if (draft.get().images !== images) throw Error('草稿已变化，请重新选择图片。');
    return paths;
  }
  return {
    actions: {
      removeImage: draft.removeImage,
      async addImages(files: File[]) {
        const room = imageLimit(provider) - (draft.get().images?.length ?? 0);
        const imported = await importDraftImages(origin, conversationId, files, room, provider);
        if (!draft.addImages(imported)) {
          await discardDraftImages(imported);
          throw Error('草稿已变化，请重新选择图片。');
        }
      },
    },
    upload,
    async prompt(text: string) {
      const paths = await upload();
      return [text, ...paths.map(file => provider === 'claude'
        ? '[Uploaded image from phone, please inspect with Read tool: ' + file + ']'
        : '[已上传手机图片，请先用 read_file 查看图片内容: ' + file + ']')].filter(Boolean).join('\n\n');
    },
  };
}
