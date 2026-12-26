import type { AntigravityImageAttachment } from './codex-images';
import type { CodexChannel } from './codex-channel';
import {
  gateway,
  type AntigravityControlAction,
  type AntigravityControlReceipt,
  type AntigravityCreateOperation,
  type AntigravityOperation,
  type AntigravitySendMode,
} from './gateway';
import type {
  ClaudeCreateInput,
  ClaudeOperation,
  ClaudeRespondInput,
  ClaudeSendInput,
} from '../../gateway/src/shared/claude';

type ProviderChannel = Pick<CodexChannel, 'supportsProviderRpc' | 'supportsAntigravityImageUpload' | 'providerRpc'>;
type AntigravityHttpApi = Pick<
  typeof gateway,
  | 'sendAntigravityMessage'
  | 'stopAntigravityNext'
  | 'createAntigravityConversation'
  | 'submitAntigravityControl'
  | 'getAntigravityOperation'
  | 'getAntigravityControlOperation'
  | 'uploadAntigravityImage'
>;
type ClaudeHttpApi = Pick<
  typeof gateway,
  | 'createClaudeConversation'
  | 'sendClaudeMessage'
  | 'stopClaudeConversation'
  | 'configureClaudeDesktop'
  | 'releaseClaudeConversation'
  | 'respondClaudeRequest'
  | 'getClaudeOperation'
>;

const uploadedImagesByOp = new Map<string, string[]>();
const MAX_UPLOADED_IMAGE_CACHE = 64;

function rememberUploadedImageIds(opId: string, imageIds: string[]) {
  uploadedImagesByOp.delete(opId);
  uploadedImagesByOp.set(opId, imageIds);
  while (uploadedImagesByOp.size > MAX_UPLOADED_IMAGE_CACHE) {
    const oldest = uploadedImagesByOp.keys().next().value;
    if (oldest !== undefined) uploadedImagesByOp.delete(oldest);
    else break;
  }
}

export function clearUploadedAntigravityImages(opId: string): void {
  uploadedImagesByOp.delete(opId);
}

export async function uploadAntigravityImagesForOp(
  origin: string,
  opId: string,
  images: readonly AntigravityImageAttachment[],
  uploader: Pick<typeof gateway, 'uploadAntigravityImage'> = gateway,
): Promise<string[]> {
  const cached = uploadedImagesByOp.get(opId);
  if (cached && cached.length === images.length) return cached;
  const imageIds = await Promise.all(
    images.map(async image => {
      const imageId = crypto.randomUUID();
      const uploaded = await uploader.uploadAntigravityImage({
        gateway: origin,
        imageId,
        mimeType: image.mimeType,
        data: image.data,
        ...(image.name ? { name: image.name } : {}),
      });
      return uploaded.imageId || imageId;
    }),
  );
  rememberUploadedImageIds(opId, imageIds);
  return imageIds;
}

function isImageExpiredError(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === 'image_expired';
}

export function createAntigravityTransport(
  channel?: ProviderChannel,
  httpApi: AntigravityHttpApi = gateway,
) {
  async function sendWithOptionalImages<T>(
    origin: string,
    opId: string,
    images: readonly AntigravityImageAttachment[] | undefined,
    dispatchWithImageIds: (imageIds?: string[]) => Promise<T>,
    fallbackHttp: () => Promise<T>,
  ): Promise<T> {
    if (!channel?.supportsProviderRpc()) return fallbackHttp();
    if (!images?.length) return dispatchWithImageIds(undefined);
    if (!channel.supportsAntigravityImageUpload()) return fallbackHttp();
    const imageIds = await uploadAntigravityImagesForOp(origin, opId, images, httpApi);
    try {
      return await dispatchWithImageIds(imageIds);
    } catch (error) {
      if (!isImageExpiredError(error)) throw error;
      clearUploadedAntigravityImages(opId);
      const refreshedIds = await uploadAntigravityImagesForOp(origin, opId, images, httpApi);
      return dispatchWithImageIds(refreshedIds);
    }
  }

  function getAntigravityOperation(input: { gateway: string; opId: string; projectId: string }): Promise<AntigravityCreateOperation>;
  function getAntigravityOperation(input: { gateway: string; opId: string }): Promise<AntigravityOperation>;
  function getAntigravityOperation(input: { gateway: string; opId: string; projectId?: string }): Promise<AntigravityOperation | AntigravityCreateOperation> {
    if (!channel?.supportsProviderRpc()) {
      return input.projectId !== undefined
        ? httpApi.getAntigravityOperation({ gateway: input.gateway, opId: input.opId, projectId: input.projectId })
        : httpApi.getAntigravityOperation({ gateway: input.gateway, opId: input.opId });
    }
    return channel.providerRpc<AntigravityOperation | AntigravityCreateOperation>(
      'antigravity',
      'provider/antigravity/operation/get',
      { opId: input.opId },
      false,
    );
  }

  return {
    async updateAntigravityQueue(input: {
      conversationId: string; targetOpId: string; opId: string; action: 'cancel' | 'send_now';
    }) {
      if (!channel?.supportsProviderRpc()) throw new Error('连接状态已变化。');
      const response = await channel.providerRpc<typeof input & {
        status: 'applied' | 'failed' | 'unknown' | 'state_changed'; code?: string;
      }>('antigravity', 'provider/antigravity/queue/update', input, true);
      if (response?.opId !== input.opId || response.targetOpId !== input.targetOpId ||
          response.conversationId !== input.conversationId || response.action !== input.action || response.status === 'unknown') {
        throw new Error('排队操作结果未确认。');
      }
      return response;
    },
    sendAntigravityMessage(input: {
      gateway: string;
      conversationId: string;
      opId: string;
      mode: AntigravitySendMode;
      revision: string;
      text: string;
      images?: AntigravityImageAttachment[];
    }): Promise<AntigravityOperation> {
      return sendWithOptionalImages(
        input.gateway,
        input.opId,
        input.images,
        imageIds => channel!.providerRpc<AntigravityOperation>(
          'antigravity',
          'provider/antigravity/send',
          {
            conversationId: input.conversationId,
            opId: input.opId,
            mode: input.mode,
            revision: input.revision,
            text: input.text,
            ...(imageIds?.length ? { imageIds } : {}),
          },
          true,
        ),
        () => httpApi.sendAntigravityMessage(input),
      );
    },

    stopAntigravityNext(input: {
      gateway: string;
      conversationId: string;
      opId: string;
      revision: string;
    }): Promise<AntigravityOperation> {
      if (!channel?.supportsProviderRpc()) return httpApi.stopAntigravityNext(input);
      return channel.providerRpc<AntigravityOperation>(
        'antigravity',
        'provider/antigravity/stopNext',
        {
          conversationId: input.conversationId,
          opId: input.opId,
          revision: input.revision,
        },
        true,
      );
    },

    createAntigravityConversation(input: {
      gateway: string;
      projectId: string;
      opId: string;
      text: string;
      model?: string;
    }): Promise<AntigravityCreateOperation> {
      if (!channel?.supportsProviderRpc()) return httpApi.createAntigravityConversation(input);
      return channel.providerRpc<AntigravityCreateOperation>(
        'antigravity',
        'provider/antigravity/create',
        {
          projectId: input.projectId,
          opId: input.opId,
          text: input.text,
          ...(input.model !== undefined ? { model: input.model } : {}),
        },
        true,
      );
    },

    submitAntigravityControl(input: AntigravityControlAction & {
      gateway: string;
      conversationId: string;
      opId: string;
      revision: string;
      stateVersion?: string;
    }): Promise<AntigravityControlReceipt> {
      const images = input.action === 'send_model' ? input.images : undefined;
      return sendWithOptionalImages(
        input.gateway,
        input.opId,
        images,
        imageIds => {
          const params: Record<string, unknown> = {
            conversationId: input.conversationId,
            opId: input.opId,
            revision: input.revision,
            action: input.action,
            ...(input.stateVersion !== undefined ? { stateVersion: input.stateVersion } : {}),
          };
          if (input.action === 'send_model') {
            params.model = input.model;
            params.text = input.text;
            if (imageIds?.length) params.imageIds = imageIds;
          } else if (input.action === 'respond') {
            params.requestId = input.requestId;
            params.result = input.result;
          }
          return channel!.providerRpc<AntigravityControlReceipt>(
            'antigravity',
            'provider/antigravity/control/submit',
            params,
            true,
          );
        },
        () => httpApi.submitAntigravityControl(input),
      );
    },

    getAntigravityOperation,

    getAntigravityControlOperation(input: {
      gateway: string;
      conversationId: string;
      opId: string;
      action: AntigravityControlAction['action'];
    }): Promise<AntigravityControlReceipt> {
      if (!channel?.supportsProviderRpc()) return httpApi.getAntigravityControlOperation(input);
      return channel.providerRpc<AntigravityControlReceipt>(
        'antigravity',
        'provider/antigravity/control/operation/get',
        {
          conversationId: input.conversationId,
          opId: input.opId,
          action: input.action,
        },
        false,
      );
    },
  };
}

export function createClaudeTransport(
  channel?: Pick<CodexChannel, 'supportsProviderRpc' | 'providerRpc'>,
  httpApi: ClaudeHttpApi = gateway,
) {
  return {
    createClaudeConversation(input: ClaudeCreateInput & { gateway: string }): Promise<ClaudeOperation> {
      if (!channel?.supportsProviderRpc()) return httpApi.createClaudeConversation(input);
      const { gateway: _origin, ...params } = input;
      return channel.providerRpc<ClaudeOperation>('claude', 'provider/claude/create', params, true);
    },

    sendClaudeMessage(input: ClaudeSendInput & { gateway: string; conversationId: string }): Promise<ClaudeOperation> {
      if (input.images?.length || !channel?.supportsProviderRpc()) return httpApi.sendClaudeMessage(input);
      const { gateway: _origin, ...params } = input;
      return channel.providerRpc<ClaudeOperation>('claude', 'provider/claude/send', params, true);
    },

    configureClaudeDesktop(input: Parameters<ClaudeHttpApi['configureClaudeDesktop']>[0]): Promise<ClaudeOperation> {
      if (!channel?.supportsProviderRpc()) return httpApi.configureClaudeDesktop(input);
      const { gateway: _origin, ...params } = input;
      return channel.providerRpc<ClaudeOperation>('claude', 'provider/claude/desktop', params, true);
    },
    stopClaudeConversation(input: {
      desktopBinding?: string;
      desktopTurn?: string;
      cliTurn?: string;
      gateway: string;
      conversationId: string;
      opId: string;
      runtimeKey?: string;
    }): Promise<ClaudeOperation> {
      if (!channel?.supportsProviderRpc()) return httpApi.stopClaudeConversation(input);
      const { gateway: _origin, ...params } = input;
      return channel.providerRpc<ClaudeOperation>('claude', 'provider/claude/stop', params, true);
    },

    releaseClaudeConversation(input: {
      gateway: string;
      conversationId: string;
      opId: string;
      runtimeKey?: string;
    }): Promise<ClaudeOperation> {
      if (!channel?.supportsProviderRpc()) return httpApi.releaseClaudeConversation(input);
      const { gateway: _origin, ...params } = input;
      return channel.providerRpc<ClaudeOperation>('claude', 'provider/claude/release', params, true);
    },

    respondClaudeRequest(input: ClaudeRespondInput & { gateway: string; conversationId: string }): Promise<ClaudeOperation> {
      if (!channel?.supportsProviderRpc()) return httpApi.respondClaudeRequest(input);
      const { gateway: _origin, ...params } = input;
      return channel.providerRpc<ClaudeOperation>('claude', 'provider/claude/respond', params, true);
    },

    getClaudeOperation(input: { gateway: string; opId: string }): Promise<ClaudeOperation> {
      if (!channel?.supportsProviderRpc()) return httpApi.getClaudeOperation(input);
      return channel.providerRpc<ClaudeOperation>('claude', 'provider/claude/operation/get', { opId: input.opId }, false);
    },
  };
}
