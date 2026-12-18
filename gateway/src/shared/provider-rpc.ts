export type ProviderRpcName = 'antigravity' | 'claude';

export interface ProviderRpcErrorData {
  provider: ProviderRpcName;
  code: string;
  httpStatus: number;
  definite: boolean;
}

export const PROVIDER_RPC_ERROR_CODE = -32010;

export class ProviderRpcError extends Error {
  constructor(
    readonly provider: ProviderRpcName,
    readonly httpStatus: number,
    readonly code: string,
    message: string,
    readonly definite = true,
  ) {
    super(message);
    this.name = 'ProviderRpcError';
  }

  toWire(): { code: number; message: string; data: ProviderRpcErrorData } {
    return {
      code: PROVIDER_RPC_ERROR_CODE,
      message: this.message,
      data: {
        provider: this.provider,
        code: this.code,
        httpStatus: this.httpStatus,
        definite: this.definite,
      },
    };
  }
}

export function readProviderRpcErrorData(value: unknown): ProviderRpcErrorData | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const source = value as Record<string, unknown>;
  if ((source.provider !== 'antigravity' && source.provider !== 'claude') ||
    typeof source.code !== 'string' || !source.code ||
    typeof source.httpStatus !== 'number' || !Number.isInteger(source.httpStatus) ||
    typeof source.definite !== 'boolean') {
    return null;
  }
  return {
    provider: source.provider,
    code: source.code,
    httpStatus: source.httpStatus,
    definite: source.definite,
  };
}
